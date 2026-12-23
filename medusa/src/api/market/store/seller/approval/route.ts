// May the signed-in person sell? GET: where they stand. POST: body = the signed
// params {message} (commerce.seller.approval.request): they ask to.
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { allowMarketRequest, allowMarketStorefront } from "../../../../market-guard"
import { buyerScene } from "../../../../../storefront/dev"
import { authFromHeader, AUTH_HEADER } from "../../../../../modules/interfacer/signed-envelope"
import { requestSellerApproval, sellerApprovalView } from "../../../../../modules/interfacer/seller-approval"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketStorefront(req, res)) return
  res.setHeader("Cache-Control", "no-store")
  res.json(await sellerApprovalView(req.scope, (await buyerScene(req)).buyer_person_id))
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketRequest(req, res)) return
  res.setHeader("Cache-Control", "no-store")
  res.json(await requestSellerApproval(req.scope, req.body, authFromHeader(req.headers[AUTH_HEADER])))
}
