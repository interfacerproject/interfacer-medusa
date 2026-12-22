// Applies the VAT treatment (gui #1008) to a marketplace cart and checks it
// again before the order exists. The server decides everything: the seller's
// signed tax profile, the business buyer on the billing address (#961), the
// shipping country, the listing's (or quote's) gross price and stored VIES
// checks. Cart metadata only carries a frozen copy, which the buyer signs and
// which completion recomputes from server records (never calling VIES).
import type { ICartModuleService, MedusaContainer } from "@medusajs/framework/types"
import { refreshPaymentCollectionForCartWorkflow } from "@medusajs/core-flows"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { INTERFACER_MODULE } from "./index"
import type InterfacerService from "./service"
import { checkoutEvidence, refuse, type CheckoutCart } from "./checkout-guard"
import { readBusinessBuyer } from "./business-buyer"
import { evidenceSeller } from "./settlement"
import { currentTaxProfile } from "./seller-tax"
import { checkRecord, freshVatCheck } from "./vies"
import { canonicalJson } from "./project-resource"
import { isServiceListing } from "./service-listing"
import { toCents } from "./payments"
import { vatTreatment, type VatCheckRecord, type VatTreatment } from "./vat-treatment"

type LineVat = Pick<VatTreatment, "quantity" | "unit_gross_cents" | "unit_net_cents" | "unit_vat_cents" | "unit_charged_cents">
  & { variant_id: string }
// The cart's treatment: one decision for the cart (one seller, one buyer), the
// amounts per line and in total. Frozen as cart.metadata.interfacer_vat.
export type CartVat = Pick<VatTreatment, "kind" | "reason" | "rate_bps" | "seller_vat" | "buyer_vat" | "vies"
  | "gross_cents" | "net_cents" | "vat_cents" | "charged_cents"> & { lines: LineVat[] }

export type VatCart = CheckoutCart & { completed_at?: unknown; shipping_address?: { country_code?: string | null } | null }
type Evidence = NonNullable<Awaited<ReturnType<typeof checkoutEvidence>>>
type PriceItem = { id: string; unit_price?: unknown; is_custom_price?: boolean | null }

// The line update a treatment needs, or null: the net price as a custom price
// under reverse charge; otherwise back to the listing's own (gross) price.
export function linePriceUpdate(item: PriceItem, t: Pick<VatTreatment, "unit_charged_cents" | "unit_gross_cents">):
  { id: string; unit_price: number; is_custom_price: boolean } | null {
  const custom = t.unit_charged_cents !== t.unit_gross_cents
  if (toCents(item.unit_price) === t.unit_charged_cents && !!item.is_custom_price === custom) return null
  return { id: item.id, unit_price: t.unit_charged_cents / 100, is_custom_price: custom }
}

const integrationOf = (c: MedusaContainer) => c.resolve<InterfacerService>(INTERFACER_MODULE)

// What the seller asks for one unit: the variant's EUR price (its only price),
// or the accepted quote's total for a build.
async function grossUnitCents(container: MedusaContainer, evidence: Evidence): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (evidence.kind === "build") {
    out.set(String(evidence.lines[0].item.variant_id), Math.round(evidence.total * 100))
    return out
  }
  const ids = evidence.lines.map(l => String(l.item.variant_id))
  const { data } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: "product_variant", fields: ["id", "price_set.prices.amount", "price_set.prices.currency_code"], filters: { id: ids },
  })
  for (const v of data as any[]) {
    const eur = (v.price_set?.prices ?? []).filter((p: any) => p.currency_code === "eur")
    if (eur.length !== 1) refuse("interfacer_price_missing")
    out.set(v.id, toCents(eur[0].amount))
  }
  if (ids.some(id => !out.has(id))) refuse("interfacer_price_missing")
  return out
}

// Goods follow the shipping country; a service sold on its own to a business is
// taxed where the buyer is established (Directive 2006/112/EC Art. 44),
// wherever it is performed. One decision per cart: with goods in it, goods.
export function soldAsGoods(evidence: { kind: "build" } |
  { kind: "stock"; lines: { binding: { policy_version: string } }[] }): boolean {
  return evidence.kind === "build" || evidence.lines.some(l => !isServiceListing(l.binding))
}

type Checks = { seller: VatCheckRecord | null; buyer: VatCheckRecord | null }

function combine(evidence: Evidence, cart: VatCart, gross: Map<string, number>,
  profile: Awaited<ReturnType<typeof currentTaxProfile>>, checks: Checks): CartVat {
  const business = readBusinessBuyer(cart.billing_address)
  if ("problem" in business) refuse(business.problem)
  const goods = soldAsGoods(evidence)
  const per = evidence.lines.map(({ item }) => ({ variant_id: String(item.variant_id), t: vatTreatment({
    profile, buyer_vat: business.buyer?.vat_number ?? null, shipping_country: cart.shipping_address?.country_code ?? null,
    goods, seller_check: checks.seller, buyer_check: checks.buyer,
    gross_unit_cents: gross.get(String(item.variant_id))!, quantity: Number(item.quantity) }) }))
  const first = per[0].t
  const sum = (k: "gross_cents" | "net_cents" | "vat_cents" | "charged_cents") => per.reduce((s, p) => s + p.t[k], 0)
  return { kind: first.kind, reason: first.reason, rate_bps: first.rate_bps, seller_vat: first.seller_vat,
    buyer_vat: first.buyer_vat, vies: first.vies,
    lines: per.map(({ variant_id, t }) => ({ variant_id, quantity: t.quantity, unit_gross_cents: t.unit_gross_cents,
      unit_net_cents: t.unit_net_cents, unit_vat_cents: t.unit_vat_cents, unit_charged_cents: t.unit_charged_cents })),
    gross_cents: sum("gross_cents"), net_cents: sum("net_cents"), vat_cents: sum("vat_cents"), charged_cents: sum("charged_cents") }
}

async function readCart(container: MedusaContainer, cartId: string): Promise<VatCart> {
  return await container.resolve<ICartModuleService>(Modules.CART)
    .retrieveCart(cartId, { relations: ["items", "billing_address", "shipping_address"] }) as unknown as VatCart
}

// Asks VIES (through the 24 h store) only when nothing else rules reverse
// charge out: the treatment without answers is then "vies_unavailable".
async function decide(container: MedusaContainer, cart: VatCart, evidence: Evidence): Promise<CartVat> {
  const profile = await currentTaxProfile(container, evidenceSeller(evidence as any))
  const gross = await grossUnitCents(container, evidence)
  const blind = combine(evidence, cart, gross, profile, { seller: null, buyer: null })
  if (blind.reason !== "vies_unavailable") return blind
  const seller = await freshVatCheck(container, profile!.vat_number!, null)
  const buyer = seller.valid ? await freshVatCheck(container, blind.buyer_vat!, profile!.vat_number!) : null
  return combine(evidence, cart, gross, profile, { seller, buyer })
}

// Sets the cart's prices for its treatment and freezes the treatment on it.
// null: not a marketplace cart.
export async function applyVatTreatment(container: MedusaContainer, cartId: string, customerId: string): Promise<CartVat | null> {
  return integrationOf(container).withProjectionLock("interfacer-vat:" + cartId, async () => {
    const cart = await readCart(container, cartId)
    if (cart.customer_id !== customerId) refuse("buyer_cart_required")
    if (cart.completed_at) refuse("cart_already_completed")
    const evidence = await checkoutEvidence(container, cart)
    if (!evidence) return null
    const vat = await decide(container, cart, evidence)
    await writeTreatment(container, cart, evidence, vat)
    return vat
  })
}

async function writeTreatment(container: MedusaContainer, cart: VatCart, evidence: Evidence, vat: CartVat) {
  const carts = container.resolve<ICartModuleService>(Modules.CART)
  const updates = evidence.lines.flatMap(({ item }) => {
    const line = vat.lines.find(l => l.variant_id === item.variant_id)!
    const u = linePriceUpdate(item as PriceItem, line)
    return u ? [u] : []
  })
  if (updates.length) await carts.updateLineItems(updates as any)
  if (canonicalJson(cart.metadata?.interfacer_vat ?? null) !== canonicalJson(vat))
    await carts.updateCarts(cart.id, { metadata: { ...cart.metadata, interfacer_vat: vat } })
  // New prices: the payment collection takes the new total and drops the
  // sessions opened for the old one, so the next payment is for this amount.
  if (updates.length) await refreshPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } })
}

// Recomputes the frozen treatment from server records only (the profile in
// force, the VIES checks it names, the current prices and quantities) and
// refuses any difference, including line prices that are not the charged ones.
export async function verifyVatTreatment(container: MedusaContainer, cart: VatCart, evidence: Evidence): Promise<CartVat> {
  const stored = cart.metadata?.interfacer_vat
  const frozen = stored && typeof stored === "object" ? stored as CartVat : null
  const profile = await currentTaxProfile(container, evidenceSeller(evidence as any))
  const ids = [frozen?.vies?.seller_check_id, frozen?.vies?.buyer_check_id].filter((x): x is string => typeof x === "string")
  const rows = ids.length ? await integrationOf(container).listVatChecks({ id: ids }, { take: 2 }) : []
  // An answer older than the authorization window backs no reverse charge.
  if (rows.some(r => checkExpired(r.checked_at instanceof Date ? r.checked_at.toISOString() : String(r.checked_at))))
    refuse("interfacer_vat_treatment_changed")
  const find = (id: unknown) => { const r = rows.find(x => x.id === id); return r ? checkRecord(r as any) : null }
  const gross = await grossUnitCents(container, evidence)
  const expected = combine(evidence, cart, gross, profile,
    { seller: find(frozen?.vies?.seller_check_id), buyer: find(frozen?.vies?.buyer_check_id) })
  // No treatment on the cart (a client that never asked, or a cart opened
  // before #1008): only a seller without VAT, whose price is the gross one.
  if (!frozen) { if (expected.kind !== "none") refuse("interfacer_vat_treatment_required") }
  else if (canonicalJson(expected) !== canonicalJson(frozen)) refuse("interfacer_vat_treatment_changed")
  for (const { item } of evidence.lines) {
    const line = expected.lines.find(l => l.variant_id === item.variant_id)!
    // A build's line is its quote (or the quote's net): a custom price is refused as before.
    if (toCents(item.unit_price) !== line.unit_charged_cents)
      refuse(evidence.kind === "build" ? "build_fixed_quote_price_required" : "interfacer_vat_treatment_changed")
  }
  return expected
}

// Before the buyer signs: keeps a treatment that still holds (so a payment
// already authorized for it stays valid), otherwise applies it afresh.
export async function ensureVatTreatment(container: MedusaContainer, cartId: string, customerId: string): Promise<CartVat | null> {
  const cart = await readCart(container, cartId)
  const evidence = cart.customer_id === customerId && !cart.completed_at ? await checkoutEvidence(container, cart) : undefined
  if (evidence) {
    try { return await verifyVatTreatment(container, cart, evidence) } catch { /* stale or missing: apply */ }
  }
  return applyVatTreatment(container, cartId, customerId)
}

// What a build order was charged: its quote, or the quote's net under reverse
// charge (the VAT treatment frozen on the order). null: the treatment is not
// one of this quote. Orders placed before #1008 have no treatment.
export function buildChargedCents(quote_cents: number,
  vat: { lines?: { unit_gross_cents?: number }[]; charged_cents?: number } | null | undefined): number | null {
  if (!vat) return quote_cents
  if (vat.lines?.length !== 1 || vat.lines[0].unit_gross_cents !== quote_cents || typeof vat.charged_cents !== "number")
    return null
  return vat.charged_cents
}

// A build order still is the one that was placed: one line, in euro, at the
// charged price. Compared with the total as ordered: Medusa takes refunds off
// order.total, and a partly refunded build is still handed over.
export function buildPriceHolds(charged: number | null,
  order: { currency_code?: string; total?: unknown; summary?: Record<string, any> | null },
  line: { quantity?: unknown; unit_price?: unknown }): boolean {
  return charged !== null && Number(line.quantity) === 1 && order.currency_code === "eur" &&
    toCents(order.summary?.original_order_total ?? order.total) === charged && toCents(line.unit_price) === charged
}

// A VIES answer may back a reverse charge until the authorization window has
// passed (reuse window 24 h + 7 days of authorization = 8 days).
const CHECK_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000
export function checkExpired(checked_at: string | null | undefined, now: Date = new Date()): boolean {
  return !!checked_at && now.getTime() - new Date(checked_at).getTime() > CHECK_MAX_AGE_MS
}
