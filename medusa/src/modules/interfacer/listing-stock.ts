// How many units of a stock listing are on sale. The seller signs the number
// they want AVAILABLE now ({listing_id, available}): restocking and withdrawing
// unsold units are the same operation, and a retry sets the same number again
// instead of adding twice. Reserved units (paid, not yet delivered) are never
// touched. Medusa owns the allocation; for a live listing it is bounded by the
// seller's Zenflows on-hand quantity, re-read here and never copied.
import { verifyCommerceOperation } from "./zenflows-person"
import type { IInventoryService, MedusaContainer } from "@medusajs/framework/types"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import { updateInventoryLevelsWorkflow } from "@medusajs/medusa/core-flows"
import { seedCommerce } from "./commerce-context"
import { requireCommerceMode } from "./deployment"
import { requireApprovedSeller } from "./seller-approval"
import { LIVE_POLICY } from "./live-listing"
import { isServiceListing, requireServiceSeller } from "./service-listing"
import { readResource } from "./zenflows-registry"
import { INTERFACER_MODULE } from "./index"
import type InterfacerService from "./service"

export const MAX_AVAILABLE = 10_000
// Same lock as checkout setup: the level it creates and the one changed here
// are the same row.
export const STOCK_LOCK = "interfacer-checkout-setup-v1"

// What can be sold or handed over of ONE resource. Lock order, to stay
// deadlock-free: STOCK_LOCK before this one (stock edits), a delivery's order
// lock before this one; never the other way round.
export function resourceStockLock(resourceId: string) {
  return "interfacer-resource-stock-v1:" + resourceId
}

export type ListingStock = { stocked: number; reserved: number; available: number }

type Binding = Awaited<ReturnType<InterfacerService["listListingBindings"]>>[number]

function refuse(reason: string): never {
  throw new MedusaError(MedusaError.Types.NOT_ALLOWED, reason)
}

export function validateAvailable(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_AVAILABLE) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA,
      `invalid_quantity: available must be a whole number from 0 to ${MAX_AVAILABLE}`)
  }
}

export function listingSku(listingId: string) {
  return "interfacer-" + listingId
}

// The listing's single inventory level at the marketplace's stock location,
// or null before checkout setup created it.
export async function readListingLevel(container: MedusaContainer, listingId: string, locationId?: string) {
  const inventory = container.resolve<IInventoryService>(Modules.INVENTORY)
  const [item] = await inventory.listInventoryItems({ sku: listingSku(listingId) })
  if (!item) return null
  const location_id = locationId ?? (await seedCommerce(container)).stock_location_id
  const [level] = await inventory.listInventoryLevels({ inventory_item_id: item.id, location_id })
  if (!level) return null
  const stocked = Number(level.stocked_quantity), reserved = Number(level.reserved_quantity)
  return { item, level, stock: { stocked, reserved, available: Math.max(0, stocked - reserved) } as ListingStock }
}

// Units of this resource already handed over in Medusa whose Zenflows transfer
// has not landed yet: Zenflows on-hand still counts them.
export async function pendingTransfers(integration: InterfacerService, resourceId: string, exceptOrderId?: string) {
  const rows = await integration.listZenflowsSyncs({ status: ["pending", "blocked"] }, { take: null })
  return rows
    .filter(r => !r.transfer_event_id && r.order_id !== exceptOrderId &&
      (r.payload as Record<string, unknown> | null)?.source_resource_id === resourceId)
    .reduce((sum, r) => sum + Number((r.payload as Record<string, unknown>).quantity ?? 0), 0)
}

// What the seller can still sell of a LIVE listing's resource: its Zenflows
// on-hand minus what Medusa has already promised or handed over. Fixture
// listings have no ledger to bound them: only MAX_AVAILABLE applies.
// A service listing has no units on hand: its bookings are bounded only by
// what the seller opens (MAX_AVAILABLE), while they are still accountable.
export async function sellableOnhand(container: MedusaContainer, binding: Binding, exceptOrderId?: string) {
  if (isServiceListing(binding)) {
    await requireServiceSeller(binding)
    return null
  }
  if (binding.policy_version !== LIVE_POLICY) return null
  const resource = await readResource(binding.catalog_resource_id)
  if (!resource) refuse("listing_resource_unavailable")
  // Zenflows' transfer requires the seller to still be accountable and custodian.
  if (resource.accountable !== binding.seller_agent_id || resource.custodian !== binding.seller_agent_id)
    refuse("catalog_owner_required")
  const integration = container.resolve<InterfacerService>(INTERFACER_MODULE)
  const pending = await pendingTransfers(integration, binding.catalog_resource_id, exceptOrderId)
  return Math.max(0, Math.floor(Math.min(resource.onhand, resource.accounting) - pending))
}

// How many more units a buyer may take: what the seller still holds in
// Zenflows minus what Medusa has already promised (reserved = paid, not yet
// delivered, still on hand). null = no ledger bound (fixture listing).
export function onhandAllowance(sellable: number | null, reserved: number): number | null {
  if (sellable === null) return null
  return Math.max(0, sellable - reserved)
}

// What stays on sale when the seller holds fewer units than Medusa offers:
// never more than reserved + allowance, never raised, reserved untouched.
export function clampedStock(stocked: number, reserved: number, allowance: number): number {
  return Math.min(stocked, reserved + allowance)
}

// Checkout of a LIVE stock listing: the seller must still hold the units in
// Zenflows (they may have used or moved them outside the marketplace since
// listing). Refuses before payment and again at completion, and takes the
// units the seller no longer holds off sale so the next buyer sees the truth.
export async function requireOnhandForCheckout(container: MedusaContainer,
  lines: { binding: Binding; quantity: unknown }[]) {
  for (const { binding, quantity } of lines) {
    const sellable = await sellableOnhand(container, binding)
    if (sellable === null) continue
    const current = await readListingLevel(container, binding.id)
    const allowance = onhandAllowance(sellable, current?.stock.reserved ?? 0)!
    if (Number(quantity) <= allowance) continue
    if (current) await lowerToOnhand(container, binding, allowance)
    refuse(`stock_exceeds_onhand: at most ${allowance} available`)
  }
}

async function lowerToOnhand(container: MedusaContainer, binding: Binding, allowance: number) {
  const integration = container.resolve<InterfacerService>(INTERFACER_MODULE)
  const { stock_location_id } = await seedCommerce(container)
  await integration.withProjectionLock(STOCK_LOCK, () => integration.withProjectionLock(
    resourceStockLock(binding.catalog_resource_id), async () => {
    const level = await readListingLevel(container, binding.id, stock_location_id)
    if (!level) return
    const stocked = clampedStock(level.stock.stocked, level.stock.reserved, allowance)
    if (stocked === level.stock.stocked) return
    await updateInventoryLevelsWorkflow(container).run({ input: { updates: [{
      inventory_item_id: level.item.id, location_id: stock_location_id, stocked_quantity: stocked,
    }] } })
  }))
}

// Stock of many listings at once (seller console): listing id -> stock, for
// listings whose checkout setup created their inventory level.
export async function readListingsStock(container: MedusaContainer, listingIds: string[]) {
  const out = new Map<string, ListingStock>()
  if (!listingIds.length) return out
  const inventory = container.resolve<IInventoryService>(Modules.INVENTORY)
  const items = await inventory.listInventoryItems({ sku: listingIds.map(listingSku) }, { take: null })
  if (!items.length) return out
  const { stock_location_id } = await seedCommerce(container)
  const levels = await inventory.listInventoryLevels(
    { inventory_item_id: items.map(i => i.id), location_id: stock_location_id }, { take: null })
  for (const item of items) {
    const level = levels.find(l => l.inventory_item_id === item.id)
    if (!level || !item.sku) continue
    const stocked = Number(level.stocked_quantity), reserved = Number(level.reserved_quantity)
    out.set(item.sku.slice("interfacer-".length), { stocked, reserved, available: Math.max(0, stocked - reserved) })
  }
  return out
}

export async function setListingStock(container: MedusaContainer, listingId: string, available: unknown, auth?: unknown) {
  requireCommerceMode()
  validateAvailable(available)
  const integration = container.resolve<InterfacerService>(INTERFACER_MODULE)
  const [binding] = await integration.listListingBindings({ id: listingId })
  if (!binding) throw new MedusaError(MedusaError.Types.NOT_FOUND, "listing_not_found")
  await verifyCommerceOperation(auth, "commerce.listing.stock", { listing_id: listingId, available }, binding.seller_agent_id)
  // Taking everything off sale is always possible.
  if (available > 0) await requireApprovedSeller(container, binding.seller_agent_id)
  const context = await seedCommerce(container)
  return integration.withProjectionLock(STOCK_LOCK, () => integration.withProjectionLock(
    resourceStockLock(binding.catalog_resource_id), async () => {
    const current = await readListingLevel(container, listingId, context.stock_location_id)
    if (!current) refuse("checkout_setup_required")
    const { reserved } = current.stock
    const stocked = reserved + available
    const onhand = await sellableOnhand(container, binding)
    // Reserved units are still on hand in Zenflows until delivered.
    if (onhand !== null && stocked > onhand) {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED,
        `stock_exceeds_onhand: at most ${Math.max(0, onhand - reserved)} can be on sale`)
    }
    if (stocked !== current.stock.stocked) {
      await updateInventoryLevelsWorkflow(container).run({ input: { updates: [{
        inventory_item_id: current.item.id, location_id: context.stock_location_id, stocked_quantity: stocked,
      }] } })
    }
    const after = await readListingLevel(container, listingId, context.stock_location_id)
    return {
      listing_id: listingId, changed: stocked !== current.stock.stocked,
      ...after!.stock, ...(onhand !== null ? { max_available: Math.max(0, onhand - after!.stock.reserved) } : {}),
    }
  }))
}
