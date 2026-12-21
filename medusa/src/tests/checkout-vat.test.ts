import assert from "node:assert/strict"
import { test } from "node:test"
import { linePriceUpdate } from "../modules/interfacer/checkout-vat"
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
