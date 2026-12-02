// The seller sets how many units of their listing are on sale (signed).
import { authFromHeader, AUTH_HEADER } from "../../../../../modules/interfacer/signed-envelope"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { allowMarketRequest } from "../../../../market-guard"
import { setListingStock } from "../../../../../modules/interfacer/listing-stock"

export async function OPTIONS(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketRequest(req, res)) return
  res.status(204).end()
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketRequest(req, res)) return
  const body = req.body as { available?: unknown } | null
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => key !== "available")) {
    res.status(400).json({ reason: "invalid_body: expected only available" })
    return
  }
  try {
    res.json(await setListingStock(req.scope, req.params.id, body.available, authFromHeader(req.headers[AUTH_HEADER])))
  } catch (error) {
    const reason = error instanceof Error ? error.message : ""
    const statuses: Record<string, number> = {
      invalid_quantity: 400, listing_not_found: 404, checkout_setup_required: 409, stock_exceeds_onhand: 409,
      listing_resource_unavailable: 409, catalog_owner_required: 403, local_fixture_mode_required: 403,
    }
    const status = statuses[reason.split(":")[0]]
    if (!status) throw error
    res.status(status).json({ reason })
  }
}
