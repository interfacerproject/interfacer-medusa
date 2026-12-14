import assert from "node:assert/strict"
import { test } from "node:test"
import { buyerDetails, normalizeVat, readBusinessBuyer, vatProblem } from "../modules/interfacer/business-buyer"
import { checkoutOperationParams } from "../modules/interfacer/signed-envelope"
import { canonicalOperation } from "../modules/interfacer/envelope-canonical"
import { businessBuyerChecked } from "../api/middlewares"

const BILLING = {
  first_name: "Ada", last_name: "Rossi", company: "Officina Rossi S.r.l.", address_1: "Via Roma 1",
  postal_code: "00100", city: "Roma", country_code: "it", metadata: { vat_number: "IT12345678901" },
}

test("VAT numbers are normalized: upper case, no separators, the billing country's prefix when missing", () => {
  assert.equal(normalizeVat("it 123.456.789-01", "it"), "IT12345678901")
  assert.equal(normalizeVat("12345678901", "it"), "IT12345678901")
  assert.equal(normalizeVat("123456789b01", "nl"), "NL123456789B01")
  assert.equal(normalizeVat("U12345678", "at"), "ATU12345678")
  assert.equal(normalizeVat("B1234567C", "es"), "ESB1234567C")
  // Greece: the VAT prefix is EL, not GR.
  assert.equal(normalizeVat("123456789", "gr"), "EL123456789")
  assert.equal(normalizeVat("GR123456789", "gr"), "EL123456789")
})

test("each EU format is checked against the billing country", () => {
  for (const [vat, country] of [["IT12345678901", "it"], ["DE123456789", "de"], ["FR12345678901", "fr"],
    ["FRAB123456789", "fr"], ["NL123456789B01", "nl"], ["ATU12345678", "at"], ["BE0123456789", "be"],
    ["EL123456789", "gr"], ["ESB1234567C", "es"], ["IE1234567T", "ie"], ["IE1234567WA", "ie"], ["SE123456789001", "se"],
    ["PL1234567890", "pl"], ["PT123456789", "pt"], ["DK12345678", "dk"], ["FI12345678", "fi"]])
    assert.equal(vatProblem(vat, country), null, vat)
  assert.equal(vatProblem("", "it"), "vat_number_required")
  assert.equal(vatProblem("IT1234567890", "it"), "vat_number_invalid") // 10 digits
  assert.equal(vatProblem("NL123456789", "nl"), "vat_number_invalid") // no B01
  assert.equal(vatProblem("BE2123456789", "be"), "vat_number_invalid")
  assert.equal(vatProblem("SE123456789012", "se"), "vat_number_invalid") // must end in 01
  assert.equal(vatProblem("it12345678901", "it"), "vat_number_invalid") // not canonical
  assert.equal(vatProblem("IT 12345678901", "it"), "vat_number_invalid")
  assert.equal(vatProblem("XX12345678901", "it"), "vat_number_invalid")
  assert.equal(vatProblem("DE123456789", "it"), "vat_country_mismatch")
})

test("a billing address without company or VAT number is a private buyer", () => {
  assert.deepEqual(readBusinessBuyer(undefined), { buyer: null })
  assert.deepEqual(readBusinessBuyer(null), { buyer: null })
  assert.deepEqual(readBusinessBuyer({ ...BILLING, company: " ", metadata: {} }), { buyer: null })
})

test("a business buyer has a company, a well-formed VAT number and a full billing address", () => {
  assert.deepEqual(readBusinessBuyer({ ...BILLING, company: "  Officina Rossi S.r.l. " }), { buyer: {
    company: "Officina Rossi S.r.l.", vat_number: "IT12345678901", first_name: "Ada", last_name: "Rossi",
    address_1: "Via Roma 1", postal_code: "00100", city: "Roma", country_code: "it",
  } })
  assert.deepEqual(readBusinessBuyer({ ...BILLING, company: "" }), { problem: "company_name_required" })
  assert.deepEqual(readBusinessBuyer({ ...BILLING, company: "x".repeat(201) }), { problem: "company_name_invalid" })
  assert.deepEqual(readBusinessBuyer({ ...BILLING, company: "Evil\nCo" }), { problem: "company_name_invalid" })
  assert.deepEqual(readBusinessBuyer({ ...BILLING, metadata: {} }), { problem: "vat_number_required" })
  assert.deepEqual(readBusinessBuyer({ ...BILLING, metadata: { vat_number: 12345678901 } }), { problem: "vat_number_invalid" })
  assert.deepEqual(readBusinessBuyer({ ...BILLING, metadata: { vat_number: "IT123" } }), { problem: "vat_number_invalid" })
  assert.deepEqual(readBusinessBuyer({ ...BILLING, country_code: "de" }), { problem: "vat_country_mismatch" })
  assert.deepEqual(readBusinessBuyer({ ...BILLING, city: "" }), { problem: "billing_address_required" })
})

test("the buyer signs the business details with the order; a private buyer signs null", () => {
  const cart = { id: "cart_1", currency_code: "eur", items: [{ variant_id: "v1", quantity: 2, unit_price: 10 }] }
  const priv = checkoutOperationParams(cart, { buyer_person_id: "p" })
  assert.equal(priv.business, null)
  const biz = checkoutOperationParams({ ...cart, billing_address: BILLING }, { buyer_person_id: "p" })
  assert.equal(biz.business?.vat_number, "IT12345678901")
  // Changing any of them after signing changes the signed operation.
  const changed = checkoutOperationParams({ ...cart, billing_address: { ...BILLING, company: "Other S.r.l." } }, { buyer_person_id: "p" })
  assert.notEqual(canonicalOperation(changed), canonicalOperation(biz))
  assert.notEqual(canonicalOperation(priv), canonicalOperation(biz))
  assert.throws(() => checkoutOperationParams({ ...cart, billing_address: { ...BILLING, metadata: { vat_number: "IT1" } } }, {}),
    /vat_number_invalid/)
})

test("carts refuse malformed business details before any payment", () => {
  const run = (body: unknown) => {
    let status = 0, json: any, passed = false
    const res = { status(s: number) { status = s; return this }, json(j: unknown) { json = j } }
    businessBuyerChecked({ body } as any, res as any, () => { passed = true })
    return { status, json, passed }
  }
  assert.equal(run({ email: "a@b.c" }).passed, true)
  assert.equal(run({ billing_address: BILLING }).passed, true)
  assert.equal(run({ billing_address: "addr_123" }).passed, true) // a saved address: checked at checkout
  const bad = run({ billing_address: { ...BILLING, metadata: { vat_number: "IT 1234" } } })
  assert.equal(bad.passed, false)
  assert.equal(bad.status, 400)
  assert.equal(bad.json.reason, "vat_number_invalid")
})

test("the seller gets the delivery address and the business details, nothing else", () => {
  const shipping = { ...BILLING, company: null, metadata: { internal: "x" }, phone: "+39 06 1234", id: "addr_1", customer_id: "cus_1" }
  const details = buyerDetails(shipping, BILLING)
  assert.deepEqual(details.delivery, { first_name: "Ada", last_name: "Rossi", address_1: "Via Roma 1", postal_code: "00100",
    city: "Roma", country_code: "it", phone: "+39 06 1234" })
  assert.equal(details.business?.company, "Officina Rossi S.r.l.")
  assert.deepEqual(buyerDetails(null, null), { delivery: null, business: null })
  // A malformed stored address is not shown as a business.
  assert.equal(buyerDetails(shipping, { ...BILLING, metadata: { vat_number: "nope" } }).business, null)
})
