import assert from "node:assert/strict"
import { test } from "node:test"
import { buildChargedCents, buildPriceHolds, checkExpired, linePriceUpdate, soldAsGoods } from "../modules/interfacer/checkout-vat"
import { checkoutOperationParams } from "../modules/interfacer/signed-envelope"
import { canonicalOperation } from "../modules/interfacer/envelope-canonical"
import { vatTreatment, type VatInput } from "../modules/interfacer/vat-treatment"

const SELLER_VAT = "IT12345678902", BUYER_VAT = "DE123456784"
const input: VatInput = {
  profile: { vat_registered: true, vat_number: SELLER_VAT, vat_rate_bps: 2200 },
  buyer_vat: BUYER_VAT, shipping_country: "de", goods: true,
  seller_check: { id: "vc1", vat_number: SELLER_VAT, requester_vat: null, valid: true, request_identifier: null,
    checked_at: "2026-12-21T10:00:00.000Z" },
  buyer_check: { id: "vc2", vat_number: BUYER_VAT, requester_vat: SELLER_VAT, valid: true, request_identifier: "WAPI2",
    checked_at: "2026-12-21T10:01:00.000Z" },
  gross_unit_cents: 1995, quantity: 1,
}
const rc = vatTreatment(input)
const included = vatTreatment({ ...input, buyer_vat: null })

test("reverse charge sets the line's net price as a custom price", () => {
  assert.deepEqual(linePriceUpdate({ id: "i", unit_price: 19.95, is_custom_price: false }, rc),
    { id: "i", unit_price: 16.35, is_custom_price: true })
  assert.equal(linePriceUpdate({ id: "i", unit_price: 16.35, is_custom_price: true }, rc), null)
})

test("otherwise a custom (net) price goes back to the gross listing price", () => {
  assert.deepEqual(linePriceUpdate({ id: "i", unit_price: 16.35, is_custom_price: true }, included),
    { id: "i", unit_price: 19.95, is_custom_price: false })
  assert.deepEqual(linePriceUpdate({ id: "i", unit_price: 19.95, is_custom_price: true }, included),
    { id: "i", unit_price: 19.95, is_custom_price: false })
  assert.equal(linePriceUpdate({ id: "i", unit_price: 19.95, is_custom_price: false }, included), null)
})

test("the buyer signs the VAT treatment frozen on the cart (null when none was applied)", () => {
  const cart = { id: "cart_1", currency_code: "eur", items: [{ variant_id: "v1", quantity: 1, unit_price: 16.35 }] }
  assert.equal(checkoutOperationParams(cart, {}).vat, null)
  const signed = checkoutOperationParams({ ...cart, metadata: { interfacer_vat: rc } }, {})
  assert.deepEqual(signed.vat, rc)
  const other = checkoutOperationParams({ ...cart, metadata: { interfacer_vat: included } }, {})
  assert.notEqual(canonicalOperation(other), canonicalOperation(signed))
})

test("a build is paid what its VAT treatment charged: the quote, or its net under reverse charge", () => {
  const vat = (gross: number, charged: number) => ({ lines: [{ unit_gross_cents: gross }], charged_cents: charged })
  assert.equal(buildChargedCents(1900, null), 1900) // orders before #1008
  assert.equal(buildChargedCents(1900, vat(1900, 1557)), 1557)
  assert.equal(buildChargedCents(1900, vat(1900, 1900)), 1900)
  assert.equal(buildChargedCents(1900, vat(2500, 2049)), null) // a treatment of another price
  assert.equal(buildChargedCents(1900, { lines: [] }), null)
})

test("a build refunded in part before it is handed over is still the order that was placed", () => {
  // Medusa takes refunds off order.total; original_order_total stays what was ordered.
  const line = { quantity: 1, unit_price: 30 }
  const order = (total: number, original: number) =>
    ({ currency_code: "eur", total, summary: { current_order_total: total, original_order_total: original } })
  assert.equal(buildPriceHolds(3000, order(30, 30), line), true)
  assert.equal(buildPriceHolds(3000, order(25, 30), line), true)
  assert.equal(buildPriceHolds(3000, order(30, 28), line), false) // another price was ordered
  assert.equal(buildPriceHolds(3000, order(30, 30), { quantity: 1, unit_price: 28 }), false)
  assert.equal(buildPriceHolds(3000, order(30, 30), { quantity: 2, unit_price: 30 }), false)
  assert.equal(buildPriceHolds(3000, { ...order(30, 30), currency_code: "usd" }, line), false)
  assert.equal(buildPriceHolds(null, order(30, 30), line), false)
})

test("a VIES answer used for reverse charge expires: at completion, after the authorization window", () => {
  const now = new Date("2026-12-30T00:00:00.000Z")
  assert.equal(checkExpired("2026-12-22T00:00:01.000Z", now), false)
  assert.equal(checkExpired("2026-12-21T23:59:59.000Z", now), true) // older than 8 days
  assert.equal(checkExpired(null, now), false)
})

test("only a cart of services alone escapes the shipping rule of goods", () => {
  const service = { binding: { policy_version: "zenflows-service-v1" } }, product = { binding: { policy_version: "zenflows-live-v1" } }
  assert.equal(soldAsGoods({ kind: "stock", lines: [service] }), false)
  assert.equal(soldAsGoods({ kind: "stock", lines: [product] }), true)
  // One decision for the whole cart: with goods in it, the goods rule holds.
  assert.equal(soldAsGoods({ kind: "stock", lines: [service, product] }), true)
  // The build of a design delivers goods.
  assert.equal(soldAsGoods({ kind: "build" }), true)
})
