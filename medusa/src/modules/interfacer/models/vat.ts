import { model } from "@medusajs/framework/utils"

// A seller's VAT registration and the one rate their prices include (gui
// #1008), as they signed it (commerce.seller.tax_profile). Append-only: every
// signed change is a row, the current profile is the latest; the envelope is
// kept as the evidence of who declared what, and when.
export const SellerTaxProfile = model.define("interfacer_seller_tax_profile", {
  id: model.id({ prefix: "ifstp" }).primaryKey(),
  person_id: model.text().index(),
  vat_registered: model.boolean(),
  vat_number: model.text().nullable(),
  vat_rate_bps: model.number().nullable(),
  // The VIES check of the seller's own number made when they signed (best effort).
  seller_check_id: model.text().nullable(),
  authorization: model.json(),
  signed_at: model.dateTime(),
})

// One VIES consultation: a VAT number, asked as `requester_vat` (the seller,
// for a buyer's number: VIES then returns a consultation number for them).
// valid: true / false = VIES answered; null = no answer (status says why).
export const VatCheck = model.define("interfacer_vat_check", {
  id: model.id({ prefix: "ifvc" }).primaryKey(),
  vat_number: model.text(),
  requester_vat: model.text().nullable(),
  valid: model.boolean().nullable(),
  status: model.text(),
  request_identifier: model.text().nullable(),
  checked_at: model.dateTime(),
})
