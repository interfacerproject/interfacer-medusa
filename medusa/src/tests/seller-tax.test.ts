import assert from "node:assert/strict"
import { test } from "node:test"
import { readTaxProfileParams } from "../modules/interfacer/seller-tax"

const REG = { vat_registered: true, vat_number: "IT12345678901", vat_rate_bps: 2200 }
const NOT = { vat_registered: false, vat_number: null, vat_rate_bps: null }
const problem = (body: unknown) => {
  const r = readTaxProfileParams(body)
  return "problem" in r ? r.problem : null
}

test("a seller's tax profile: registered with number and rate, or not registered with neither", () => {
  assert.deepEqual(readTaxProfileParams(NOT), { params: NOT })
  assert.deepEqual(readTaxProfileParams(REG), { params: REG })
  assert.deepEqual(readTaxProfileParams({ ...REG, vat_number: "EL123456789", vat_rate_bps: 2700 }),
    { params: { ...REG, vat_number: "EL123456789", vat_rate_bps: 2700 } })
})

test("the shape is exact", () => {
  assert.equal(problem(undefined), "invalid_tax_profile")
  assert.equal(problem([]), "invalid_tax_profile")
  assert.equal(problem({ ...REG, extra: 1 }), "invalid_tax_profile")
  assert.equal(problem({ vat_registered: true, vat_number: "IT12345678901" }), "invalid_tax_profile")
  assert.equal(problem({ ...REG, vat_registered: "yes" }), "invalid_tax_profile")
  assert.equal(problem({ ...NOT, vat_number: "IT12345678901" }), "invalid_tax_profile")
  assert.equal(problem({ ...NOT, vat_rate_bps: 2200 }), "invalid_tax_profile")
})

test("a registered seller's number must be a canonical EU VAT number", () => {
  assert.equal(problem({ ...REG, vat_number: null }), "vat_number_invalid")
  assert.equal(problem({ ...REG, vat_number: "IT123" }), "vat_number_invalid")
  assert.equal(problem({ ...REG, vat_number: "it12345678901" }), "vat_number_invalid")
  assert.equal(problem({ ...REG, vat_number: "12345678901" }), "vat_number_invalid")
  assert.equal(problem({ ...REG, vat_number: 12345678901 }), "vat_number_invalid")
})

test("the rate is a whole number of basis points, 1 to 2700", () => {
  for (const rate of [0, 2701, 22.5, -1, null, "2200"])
    assert.equal(problem({ ...REG, vat_rate_bps: rate }), "vat_rate_invalid", String(rate))
  assert.equal(problem({ ...REG, vat_rate_bps: 1 }), null)
})
