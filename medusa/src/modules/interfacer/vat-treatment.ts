// The VAT treatment of a marketplace cart (gui #1008). Pure: the caller loads
// the seller's signed tax profile, the business buyer (#961), the shipping
// country and the stored VIES checks; nothing here calls VIES or Medusa.
//
// - none: the seller is not VAT-registered; the price carries no VAT.
// - vat_included: the seller's price includes VAT at their rate (the buyer
//   pays it): private buyers, and business buyers who do not qualify.
// - reverse_charge: an EU business in another EU country, both VAT numbers
//   valid on VIES (and, for goods, shipped to the buyer's VAT country): the
//   buyer pays the net price and accounts for the VAT themselves.
import { vatPrefix } from "./business-buyer"

export type VatKind = "none" | "vat_included" | "reverse_charge"
export type VatReason = "seller_not_registered" | "private_buyer" | "same_country" | "xi" | "shipping_country"
  | "vies_unavailable" | "seller_vies_invalid" | "buyer_vies_invalid"
export type SellerTaxProfile = { vat_registered: boolean; vat_number: string | null; vat_rate_bps: number | null }
export type VatCheckRecord = { id: string; vat_number: string; requester_vat: string | null
  valid: boolean | null; request_identifier: string | null; checked_at: string }
export type VatInput = { profile: SellerTaxProfile | null; buyer_vat: string | null; shipping_country: string | null
  goods: boolean; seller_check: VatCheckRecord | null; buyer_check: VatCheckRecord | null
  gross_unit_cents: number; quantity: number }
export type VatTreatment = { kind: VatKind; reason: VatReason | null; rate_bps: number | null
  seller_vat: string | null; buyer_vat: string | null
  vies: { seller_check_id: string | null; buyer_check_id: string | null; request_identifier: string | null
    checked_at: string | null } | null
  quantity: number; unit_gross_cents: number; unit_net_cents: number; unit_vat_cents: number; unit_charged_cents: number
  gross_cents: number; net_cents: number; vat_cents: number; charged_cents: number }

// Gross / (1 + rate), to the cent: the price without the VAT it includes.
export function netUnitCents(gross_unit_cents: number, rate_bps: number): number {
  return Math.round(gross_unit_cents * 10_000 / (10_000 + rate_bps))
}

// Which check answered for this number (and, for the buyer, asked as this
// seller): anything else counts as no answer.
function answer(check: VatCheckRecord | null, vat: string, requester: string | null): boolean | null {
  if (!check || check.vat_number !== vat || check.requester_vat !== requester) return null
  return check.valid
}

export function vatTreatment(input: VatInput): VatTreatment {
  const { profile, quantity } = input
  const gross = input.gross_unit_cents
  const registered = !!(profile?.vat_registered && profile.vat_number && profile.vat_rate_bps)
  const amounts = (kind: VatKind, net: number) => {
    const charged = kind === "reverse_charge" ? net : gross
    return { quantity, unit_gross_cents: gross, unit_net_cents: net, unit_vat_cents: gross - net, unit_charged_cents: charged,
      gross_cents: gross * quantity, net_cents: net * quantity, vat_cents: (gross - net) * quantity,
      charged_cents: charged * quantity }
  }
  if (!registered) return { kind: "none", reason: "seller_not_registered", rate_bps: null, seller_vat: null,
    buyer_vat: null, vies: null, ...amounts("none", gross) }

  const rate = profile!.vat_rate_bps!, seller = profile!.vat_number!, buyer = input.buyer_vat
  const net = netUnitCents(gross, rate)
  const result = (kind: VatKind, reason: VatReason | null, consulted = false): VatTreatment => ({
    kind, reason, rate_bps: rate, seller_vat: seller, buyer_vat: buyer,
    vies: consulted ? {
      seller_check_id: input.seller_check?.id ?? null, buyer_check_id: input.buyer_check?.id ?? null,
      request_identifier: input.buyer_check?.request_identifier ?? null, checked_at: input.buyer_check?.checked_at ?? null,
    } : null,
    ...amounts(kind, net),
  })
  if (!buyer) return result("vat_included", "private_buyer")
  const sellerPrefix = seller.slice(0, 2), buyerPrefix = buyer.slice(0, 2)
  if (sellerPrefix === buyerPrefix) return result("vat_included", "same_country")
  if (sellerPrefix === "XI" || buyerPrefix === "XI") return result("vat_included", "xi")
  if (input.goods && (!input.shipping_country || vatPrefix(input.shipping_country) !== buyerPrefix))
    return result("vat_included", "shipping_country")
  const sellerValid = answer(input.seller_check, seller, null)
  if (sellerValid === null) return result("vat_included", "vies_unavailable", true)
  if (!sellerValid) return result("vat_included", "seller_vies_invalid", true)
  const buyerValid = answer(input.buyer_check, buyer, seller)
  if (buyerValid === null) return result("vat_included", "vies_unavailable", true)
  if (!buyerValid) return result("vat_included", "buyer_vies_invalid", true)
  return result("reverse_charge", null, true)
}

// What the buyer paid for an order, before any refund: the treatment's charged
// amount; before treatments existed, a build's quoted total or the order as it
// was placed. Not summary.current_order_total: refunds are already off it.
export function orderedEur(order: { metadata?: Record<string, any> | null; summary?: Record<string, any> | null }, quoted_eur?: unknown): number {
  const charged = order.metadata?.interfacer_vat?.charged_cents
  if (typeof charged === "number") return charged / 100
  return typeof quoted_eur === "number" ? quoted_eur : Number(order.summary?.original_order_total ?? 0)
}
