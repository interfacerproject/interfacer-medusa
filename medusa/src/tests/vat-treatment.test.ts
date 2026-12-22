import assert from "node:assert/strict"
import { test } from "node:test"
import { netUnitCents, orderedEur, vatTreatment, type VatCheckRecord, type VatInput } from "../modules/interfacer/vat-treatment"

const SELLER_VAT = "IT12345678901"
const BUYER_VAT = "DE123456789"
const sellerCheck: VatCheckRecord = { id: "vc1", vat_number: SELLER_VAT, requester_vat: null, valid: true,
  request_identifier: "WAPI1", checked_at: "2026-12-21T10:00:00.000Z" }
const buyerCheck: VatCheckRecord = { id: "vc2", vat_number: BUYER_VAT, requester_vat: SELLER_VAT, valid: true,
  request_identifier: "WAPI2", checked_at: "2026-12-21T10:01:00.000Z" }
const base: VatInput = {
  profile: { vat_registered: true, vat_number: SELLER_VAT, vat_rate_bps: 2200 },
  buyer_vat: BUYER_VAT, shipping_country: "de", goods: true,
  seller_check: sellerCheck, buyer_check: buyerCheck, gross_unit_cents: 1995, quantity: 2,
}

test("net price per unit: gross / (1 + rate), rounded to the cent", () => {
  assert.equal(netUnitCents(12200, 2200), 10000)
  assert.equal(netUnitCents(1995, 2200), 1635)
  assert.equal(netUnitCents(100, 400), 96)
})

test("a private buyer of a VAT-registered seller pays the gross price and sees the VAT included", () => {
  const t = vatTreatment({ ...base, buyer_vat: null, buyer_check: null, seller_check: null })
  assert.equal(t.kind, "vat_included")
  assert.equal(t.reason, "private_buyer")
  assert.equal(t.rate_bps, 2200)
  assert.equal(t.unit_net_cents, 1635)
  assert.equal(t.unit_vat_cents, 360)
  assert.equal(t.unit_charged_cents, 1995)
  assert.equal(t.charged_cents, 3990)
  assert.equal(t.vat_cents, 720)
  assert.equal(t.buyer_vat, null)
})

test("an EU business in another country, goods shipped there, both numbers valid on VIES: reverse charge", () => {
  const t = vatTreatment(base)
  assert.equal(t.kind, "reverse_charge")
  assert.equal(t.reason, null)
  assert.equal(t.unit_charged_cents, 1635)
  assert.equal(t.charged_cents, 3270)
  assert.equal(t.net_cents, 3270)
  assert.equal(t.gross_cents, 3990)
  assert.equal(t.seller_vat, SELLER_VAT)
  assert.equal(t.buyer_vat, BUYER_VAT)
  assert.deepEqual(t.vies, { seller_check_id: "vc1", buyer_check_id: "vc2", request_identifier: "WAPI2",
    checked_at: "2026-12-21T10:01:00.000Z" })
})

test("goods shipped elsewhere than the buyer's VAT country are charged VAT; services are not bound to shipping", () => {
  const goods = vatTreatment({ ...base, shipping_country: "it" })
  assert.equal(goods.kind, "vat_included")
  assert.equal(goods.reason, "shipping_country")
  assert.equal(goods.charged_cents, 3990)
  assert.equal(vatTreatment({ ...base, shipping_country: "it", goods: false }).kind, "reverse_charge")
})

test("each reason a business buyer still pays VAT", () => {
  const reason = (i: Partial<VatInput>) => {
    const t = vatTreatment({ ...base, ...i })
    assert.equal(t.kind, "vat_included")
    assert.equal(t.charged_cents, 3990)
    return t.reason
  }
  assert.equal(reason({ buyer_vat: "IT10987654321", shipping_country: "it",
    buyer_check: { ...buyerCheck, vat_number: "IT10987654321" } }), "same_country")
  assert.equal(reason({ buyer_vat: "XI123456789", shipping_country: "gb",
    buyer_check: { ...buyerCheck, vat_number: "XI123456789" } }), "xi")
  assert.equal(reason({ seller_check: { ...sellerCheck, valid: null } }), "vies_unavailable")
  assert.equal(reason({ seller_check: null }), "vies_unavailable")
  assert.equal(reason({ seller_check: { ...sellerCheck, vat_number: "IT10987654321" } }), "vies_unavailable")
  assert.equal(reason({ seller_check: { ...sellerCheck, valid: false } }), "seller_vies_invalid")
  assert.equal(reason({ buyer_check: { ...buyerCheck, valid: false } }), "buyer_vies_invalid")
  assert.equal(reason({ buyer_check: { ...buyerCheck, valid: null } }), "vies_unavailable")
  assert.equal(reason({ buyer_check: { ...buyerCheck, vat_number: "DE999999999" } }), "vies_unavailable")
  assert.equal(reason({ buyer_check: { ...buyerCheck, requester_vat: "IT10987654321" } }), "vies_unavailable")
  assert.equal(reason({ buyer_check: null }), "vies_unavailable")
})

test("a seller without a VAT registration (or without a profile) charges no VAT", () => {
  for (const profile of [null, { vat_registered: false, vat_number: null, vat_rate_bps: null }]) {
    const t = vatTreatment({ ...base, profile })
    assert.equal(t.kind, "none")
    assert.equal(t.reason, "seller_not_registered")
    assert.equal(t.rate_bps, null)
    assert.equal(t.vat_cents, 0)
    assert.equal(t.net_cents, 3990)
    assert.equal(t.charged_cents, 3990)
    assert.equal(t.vies, null)
  }
})

test("what the buyer paid does not shrink when the order is refunded", () => {
  // Medusa takes refunds off current_order_total; the seller's page subtracts them itself.
  const refunded = { current_order_total: 0, original_order_total: 64 }
  assert.equal(orderedEur({ summary: refunded }), 64)
  assert.equal(orderedEur({ summary: { current_order_total: 25, original_order_total: 30 } }, 30), 30)
  assert.equal(orderedEur({ metadata: { interfacer_vat: { charged_cents: 5378 } }, summary: refunded }), 53.78)
  assert.equal(orderedEur({}), 0)
})
