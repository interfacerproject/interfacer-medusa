// Live mode: Zenflows-registered keys only; standalone: fixture keyring.
import { verifyCommerceOperation } from "./zenflows-person"
import type { IFulfillmentModuleService, MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, MedusaError, Modules } from "@medusajs/framework/utils"
import { createOrderFulfillmentWorkflow, markOrderFulfillmentAsDeliveredWorkflow } from "@medusajs/medusa/core-flows"
import { seedCommerce } from "./commerce-context"
import { requireCommerceMode } from "./deployment"
import { LIVE_POLICY } from "./live-listing"
import { resourceStockLock, sellableOnhand } from "./listing-stock"
import { isUnitCount } from "./checkout-guard"
import { INTERFACER_MODULE } from "./index"
import type InterfacerService from "./service"
import { assertMilestoneAllowed } from "./settlement"
import { assertMilestoneMappable, enqueueMilestone, resumeMilestone, runZenflowsSyncSafely, withSync, type MilestoneInput } from "./zenflows-outbox"
import { zenflowsConfig } from "./zenflows-event"
import { readInstance, readResource } from "./zenflows-registry"
import { isServiceListing } from "./service-listing"

function refuse(reason: string): never {
  throw new MedusaError(MedusaError.Types.NOT_ALLOWED, reason)
}

type DeliveryOrder = {
  id: string; status: string; customer_id: string | null
  items: { id: string; product_id: string | null; variant_id: string | null; quantity: number;
    requires_shipping: boolean; detail?: { delivered_quantity: number } }[]
  fulfillments?: { id: string; canceled_at: string | null; delivered_at: string | null;
    items: { line_item_id: string; quantity: number }[] }[]
}

async function readOrder(container: MedusaContainer, id: string): Promise<DeliveryOrder> {
  const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: "order", filters: { id }, fields: [
      "id", "status", "customer_id", "items.*", "items.detail.*",
      "fulfillments.id", "fulfillments.delivered_at", "fulfillments.canceled_at",
      "fulfillments.items.line_item_id", "fulfillments.items.quantity",
    ],
  })
  if (!order) throw new MedusaError(MedusaError.Types.NOT_FOUND, "order_not_found")
  return order as DeliveryOrder
}

async function receiptFacts(container: MedusaContainer, order: Awaited<ReturnType<typeof readOrder>>) {
  // One receipt per order has a singular resource/provider. Do not silently pick
  // the first line of a mixed/multi-resource order. Broader orders need a new model.
  if (order.status === "canceled") refuse("interfacer_order_canceled")
  if (order.items?.length !== 1) refuse("interfacer_single_resource_order_required")
  const line = order.items[0]
  // All k units of the line are handed over together (no partial delivery).
  if (!isUnitCount(line.quantity)) refuse("interfacer_whole_units_required")
  const integration = container.resolve<InterfacerService>(INTERFACER_MODULE)
  const [binding] = await integration.listListingBindings({ medusa_variant_id: line.variant_id ?? "" })
  if (!binding || binding.medusa_product_id !== line.product_id) refuse("interfacer_binding_missing")
  if (!order.customer_id) refuse("interfacer_bound_customer_required")
  const [identity] = await integration.listIdentityLinks({ customer_id: order.customer_id })
  if (!identity) refuse("interfacer_bound_customer_required")
  return { line, binding, identity }
}

// Named manual pickup option is only an internal input to the fulfillment
// workflow. No shipping charge/method is added to the already-paid P2 order.
async function localCollectionOption(container: MedusaContainer) {
  const integration = container.resolve<InterfacerService>(INTERFACER_MODULE)
  return integration.withProjectionLock("interfacer-local-collection-option-v1", async () => {
    const fulfillment = container.resolve<IFulfillmentModuleService>(Modules.FULFILLMENT)
    const name = "Interfacer local collection P3"
    let [option] = await fulfillment.listShippingOptions({ name })
    if (!option) {
      let [profile] = await fulfillment.listShippingProfiles({ name })
      if (!profile) profile = await fulfillment.createShippingProfiles({ name, type: "default" })
      let [set] = await fulfillment.listFulfillmentSets({ name })
      if (!set) set = await fulfillment.createFulfillmentSets({ name, type: "pickup" })
      let [zone] = await fulfillment.listServiceZones({ fulfillment_set: { id: set.id } })
      if (!zone) zone = await fulfillment.createServiceZones({ name, fulfillment_set_id: set.id })
      option = await fulfillment.createShippingOptions({
        name, price_type: "flat", service_zone_id: zone.id, shipping_profile_id: profile.id,
        provider_id: "manual_manual", type: { label: "Local collection", description: "Local demo pickup", code: "interfacer-pickup" },
        data: { id: "manual-fulfillment" },
      })
    }
    if (option.provider_id !== "manual_manual") refuse("interfacer_collection_option_changed")
    return option
  })
}

// Guarded dev trigger, deliberately NOT a payment/order.placed subscriber.
// Retrying after delivery committed but before the receipt write resumes from
// persisted delivered_at; it does not deliver twice. Locks span workflow commits.
export async function deliverOrder(container: MedusaContainer, orderId: string, auth?: unknown) {
  requireCommerceMode()
  const integration = container.resolve<InterfacerService>(INTERFACER_MODULE)
  return integration.withProjectionLock("interfacer-delivery-v1:" + orderId, async () => {
    let order = await readOrder(container, orderId)
    const { line, binding, identity } = await receiptFacts(container, order)
    await verifyCommerceOperation(auth, "commerce.order.deliver", { order_id: orderId }, binding.seller_agent_id)
    if (line.requires_shipping) refuse("interfacer_local_collection_only")
    const [previousReceipt] = await integration.listReaReceipts({ order_id: orderId })
    const units = Number(line.quantity)
    // Live listing: the k units of the seller's REAL Zenflows resource move to the
    // buyer (no stand-in raise). Fixture listing: a per-listing stand-in.
    const live = binding.policy_version === LIVE_POLICY
    // A service sold on its own: nothing moves, the seller records that they
    // performed it for the buyer (deliverService), still only while accountable.
    const service = isServiceListing(binding)
    if ((live || service) && identity.zenflows_person_id === binding.seller_agent_id) refuse("self_purchase_forbidden")
    // Listings bound before the unit was stored on the binding take it from the
    // resource itself (the same unit its quantities are counted in).
    const unit = live ? binding.zenflows_unit_id ?? (await readResource(binding.catalog_resource_id))?.unit
      : service ? binding.zenflows_unit_id ?? undefined : undefined
    const serviceSpec = service ? (await readInstance()).specs.service.id : undefined
    const milestoneAt = (has_point_in_time: Date): MilestoneInput => service ? {
      action: "deliverService", quantity: units, has_point_in_time,
      note: `interfacer-marketplace deliverService order=${orderId} service=${binding.catalog_resource_id}`,
      resource_name: `Interfacer listing ${binding.catalog_resource_id}`,
      resource_tracking_id: binding.catalog_resource_id,
      receiver: identity.zenflows_person_id ?? undefined,
      provider: binding.seller_agent_id, unit, resource_conforms_to: serviceSpec,
    } : ({
      action: "transfer", quantity: units, has_point_in_time,
      note: `interfacer-marketplace transfer order=${orderId}`,
      resource_name: `Interfacer listing ${binding.catalog_resource_id}`,
      resource_tracking_id: binding.catalog_resource_id,
      receiver: identity.zenflows_person_id ?? undefined,
      ...(live ? { provider: binding.seller_agent_id, unit: unit ?? undefined,
        source_resource_id: binding.catalog_resource_id } : {}),
    })
    // From the on-hand check to the outbox row, nothing else may change what is
    // on sale or handed over of this resource (a stock edit, another delivery):
    // in between, neither Medusa's counts nor pendingTransfers include these
    // units (#971). The remote Zenflows write runs after the lock is released.
    const step = await integration.withProjectionLock(resourceStockLock(binding.catalog_resource_id), async () => {
      if (!previousReceipt) {
        // A live handover that Zenflows cannot record (no buyer Person, no unit,
        // no registry) is refused here, before the buyer's money is captured.
        assertMilestoneMappable(milestoneAt(new Date()), zenflowsConfig())
        // Zenflows does not stop a transfer from overdrawing the seller's resource:
        // the units must still be on hand (used or moved outside the marketplace?)
        // before anything is captured or handed over. A service: the seller must
        // still be accountable for it (checked there), no units to count.
        const onhand = await sellableOnhand(container, binding, orderId)
        if (onhand !== null && onhand < units) refuse("listing_resource_unavailable")
        // Stripe: the buyer's payment is captured here, as the item is handed over.
        await assertMilestoneAllowed(container, orderId, "stock")
      }
      let active = (order.fulfillments ?? []).filter(f => !f.canceled_at)
      if (active.length > 1) refuse("interfacer_fulfillment_reconciliation_required")
      if (!active.length) {
        const context = await seedCommerce(container)
        const option = await localCollectionOption(container)
        await createOrderFulfillmentWorkflow(container).run({ input: {
          order_id: orderId, location_id: context.stock_location_id, shipping_option_id: option.id,
          items: [{ id: line.id, quantity: units }], no_notification: true,
        } })
        order = await readOrder(container, orderId)
        active = (order.fulfillments ?? []).filter(f => !f.canceled_at)
      }
      const fulfillment = active[0]
      if (!fulfillment || fulfillment.items?.length !== 1 ||
          fulfillment.items[0].line_item_id !== line.id || Number(fulfillment.items[0].quantity) !== units) {
        refuse("interfacer_fulfillment_reconciliation_required")
      }
      // Pickup has no carrier shipment; 2.10.3 supports delivery directly after packing.
      if (!fulfillment.delivered_at) {
        await markOrderFulfillmentAsDeliveredWorkflow(container).run({ input: {
          orderId, fulfillmentId: fulfillment.id,
        } })
      }
      order = await readOrder(container, orderId)
      const delivered = order.fulfillments?.find(f => f.id === fulfillment.id && !f.canceled_at && f.delivered_at)
      // Delivered never exceeds (nor falls short of) what was purchased.
      if (!delivered || Number(order.items?.[0].detail?.delivered_quantity) !== units) {
        refuse("interfacer_delivery_required")
      }
      const [previous] = await integration.listReaReceipts({ order_id: orderId })
      const has_point_in_time = new Date(delivered.delivered_at!)
      const milestone = milestoneAt(has_point_in_time)
      if (previous) return { previous, milestone }
      // Durable outbox: receipt + pending Zenflows sync commit first, then the
      // live write runs (inline here, else the scheduled job). A failed or lost
      // remote step stays pending and is reconciled, never blindly replayed.
      return { enqueued: await enqueueMilestone(integration, {
        action: service ? "deliverService" : "transfer", provider_id: binding.seller_agent_id, receiver_id: identity.person_id,
        resource_id: binding.catalog_resource_id, dpp_id: binding.source_dpp_id,
        order_id: orderId, quantity: units, has_point_in_time,
      }, milestone) }
    })
    if ("previous" in step) return { created: false, ...await resumeMilestone(integration, step.previous!, step.milestone!) }
    const { receipt, sync } = step.enqueued!
    // Re-read after commit: the in-transaction DTO lacks DB-committed fields, and
    // retries/listings must see byte-identical receipts.
    if (!sync) return { created: true, receipt: await integration.retrieveReaReceipt(receipt.id) }
    const state = await runZenflowsSyncSafely(integration, sync.id)
    return { created: true, receipt: withSync(await integration.retrieveReaReceipt(receipt.id), state) }
  })
}
