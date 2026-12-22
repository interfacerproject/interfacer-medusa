// Body = {cartId}. The VAT treatment of the buyer's marketplace cart (gui
// #1008): applied (prices set, frozen on the cart) and returned, with the total
// the buyer will pay. Called by the GUI before paying, with any provider.
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { allowMarketStorefront } from "../../../market-guard"
import { buyerScene, strictBody } from "../../../../storefront/dev"
import { applyVatTreatment } from "../../../../modules/interfacer/checkout-vat"
import { toCents } from "../../../../modules/interfacer/payments"

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketStorefront(req, res)) return
  res.setHeader("Cache-Control", "no-store")
  const scene = await buyerScene(req), b = strictBody(req, ["cartId"])
  const vat = await applyVatTreatment(req.scope, b.cartId, scene.customer_id)
  const { data: [cart] } = await req.scope.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: "cart", fields: ["id", "total"], filters: { id: b.cartId } })
  res.json({ vat, amount_cents: toCents(cart?.total) })
}
