// Interfacer administrators (INTERFACER_SELLER_ADMINS) only.
// GET: every seller request and its state. POST: body = the signed params
// {person_id, revision, decision, reason} (commerce.seller.approval.decide).
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { allowMarketRequest, allowMarketStorefront } from "../../../market-guard"
import { buyerScene } from "../../../../storefront/dev"
import { authFromHeader, AUTH_HEADER } from "../../../../modules/interfacer/signed-envelope"
import { decideSellerApproval, listSellerApprovals } from "../../../../modules/interfacer/seller-approval"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketStorefront(req, res)) return
  res.setHeader("Cache-Control", "no-store")
  res.json({ approvals: await listSellerApprovals(req.scope, (await buyerScene(req)).buyer_person_id) })
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketRequest(req, res)) return
  res.setHeader("Cache-Control", "no-store")
  res.json(await decideSellerApproval(req.scope, req.body, authFromHeader(req.headers[AUTH_HEADER])))
}
