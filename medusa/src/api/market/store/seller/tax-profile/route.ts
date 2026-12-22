// The seller's VAT registration and rate (gui #1008).
// GET: the signed-in person's profile in force. POST: body = the signed params
// {vat_registered, vat_number, vat_rate_bps} (commerce.seller.tax_profile).
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { allowMarketRequest, allowMarketStorefront } from "../../../../market-guard"
import { buyerScene } from "../../../../../storefront/dev"
import { authFromHeader, AUTH_HEADER } from "../../../../../modules/interfacer/signed-envelope"
import { saveTaxProfile, taxProfileView } from "../../../../../modules/interfacer/seller-tax"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketStorefront(req, res)) return
  res.setHeader("Cache-Control", "no-store")
  res.json(await taxProfileView(req.scope, (await buyerScene(req)).buyer_person_id))
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketRequest(req, res)) return
  res.setHeader("Cache-Control", "no-store")
  res.json(await saveTaxProfile(req.scope, req.body, authFromHeader(req.headers[AUTH_HEADER])))
}
