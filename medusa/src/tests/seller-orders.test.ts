import assert from "node:assert/strict"
import { test } from "node:test"
import { SELLER_ORDER_FIELDS } from "../modules/interfacer/seller-orders"

// Medusa 2.10 answers without them otherwise: a paginated order query leaves
// out `shipping_address.*`, and `items.quantity` is only filled from the line's
// detail. The seller then saw no address, no company and one unit, always.
test("the seller's orders ask for the addresses by name and for the line's own quantity", () => {
  assert.deepEqual(SELLER_ORDER_FIELDS.filter(f => /_address\.\*$/.test(f)), [])
  for (const f of ["first_name", "last_name", "address_1", "postal_code", "city", "country_code", "phone"])
    assert.ok(SELLER_ORDER_FIELDS.includes("shipping_address." + f), f)
  for (const f of ["company", "metadata", "first_name", "last_name", "address_1", "postal_code", "city", "country_code"])
    assert.ok(SELLER_ORDER_FIELDS.includes("billing_address." + f), f)
  assert.ok(SELLER_ORDER_FIELDS.includes("items.detail.quantity"))
})
