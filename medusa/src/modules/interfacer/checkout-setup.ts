// Guarded local merchant seed: local collection (no carrier). A new listing
// starts with one unit on sale; listing-stock.ts sets how many after that.
// Live mode: Zenflows-registered keys only; standalone: fixture keyring.
import { verifyCommerceOperation } from "./zenflows-person"
import type { MedusaContainer, IInventoryService } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, MedusaError, Modules } from "@medusajs/framework/utils"
import { createInventoryItemsWorkflow, createInventoryLevelsWorkflow, updateProductVariantsWorkflow,
} from "@medusajs/medusa/core-flows"
import { seedCommerce } from "./commerce-context"
import { ensureRegionPaymentProvider } from "./settlement"
import { requireCommerceMode } from "./deployment"
import { requireApprovedSeller } from "./seller-approval"
import { INTERFACER_MODULE } from "./index"
import { listingSku, sellableOnhand, STOCK_LOCK } from "./listing-stock"
import type InterfacerService from "./service"

export async function setupCheckout(container: MedusaContainer, listingId: string, auth?: unknown) {
  requireCommerceMode()
  const integration = container.resolve<InterfacerService>(INTERFACER_MODULE)
  const [binding] = await integration.listListingBindings({ id: listingId })
  if (!binding) throw new MedusaError(MedusaError.Types.NOT_FOUND, "listing_not_found")
  await verifyCommerceOperation(auth, "commerce.listing.checkout.setup", { listing_id: listingId }, binding.seller_agent_id)
  await requireApprovedSeller(container, binding.seller_agent_id)
  const context = await seedCommerce(container)
  return integration.withProjectionLock(STOCK_LOCK, async () => {
    const inventory = container.resolve<IInventoryService>(Modules.INVENTORY)
    const query = container.resolve(ContainerRegistrationKeys.QUERY)
    const payment_provider_id = await ensureRegionPaymentProvider(container, context.region_id)
    const sku = listingSku(binding.id)
    let [item] = await inventory.listInventoryItems({ sku })
    if (!item) {
      const { result } = await createInventoryItemsWorkflow(container).run({ input: { items: [{
        sku, title: "Interfacer local collection", requires_shipping: false,
      }] } })
      item = result[0]
    }
    const [level] = await inventory.listInventoryLevels({
      inventory_item_id: item.id, location_id: context.stock_location_id,
    })
    // NEVER replenish on retry: sold/reserved stock stays sold/reserved. Only the
    // seller's signed stock operation (listing-stock.ts) changes the quantity.
    if (!level) {
      // The first unit on sale must be one the seller holds (live listing).
      const sellable = await sellableOnhand(container, binding)
      if (sellable !== null && sellable < 1)
        throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "stock_exceeds_onhand: at most 0 can be on sale")
      await createInventoryLevelsWorkflow(container).run({ input: { inventory_levels: [{
        inventory_item_id: item.id, location_id: context.stock_location_id, stocked_quantity: 1,
      }] } })
    }
    const { data: links } = await query.graph({
      entity: "product_variant_inventory_item", fields: ["variant_id", "inventory_item_id", "required_quantity"],
      filters: { variant_id: binding.medusa_variant_id },
    })
    if (links.some(l => l.inventory_item_id !== item.id || l.required_quantity !== 1)) {
      throw new Error("reconciliation_required: unexpected inventory links")
    }
    if (!links.length) await container.resolve(ContainerRegistrationKeys.LINK).create({
      [Modules.PRODUCT]: { variant_id: binding.medusa_variant_id },
      [Modules.INVENTORY]: { inventory_item_id: item.id },
      data: { required_quantity: 1 },
    })
    await updateProductVariantsWorkflow(container).run({ input: { product_variants: [{
      id: binding.medusa_variant_id, manage_inventory: true, allow_backorder: false,
    }] } })
    return { ...context, inventory_item_id: item.id, payment_provider_id }
  })
}
