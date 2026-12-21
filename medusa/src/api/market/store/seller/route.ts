// Seller console data for the AUTHENTICATED, Zenflows-verified Person only: their
// live listings, catalog entries, the orders placed on them and each order's
// receipt + durable Zenflows sync state. Nothing here signs or writes.
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { allowMarketStorefront } from "../../../market-guard"
import { buyerScene } from "../../../../storefront/dev"
import { INTERFACER_MODULE } from "../../../../modules/interfacer"
import type InterfacerService from "../../../../modules/interfacer/service"
import { withSync } from "../../../../modules/interfacer/zenflows-outbox"
import { openCasesFor } from "../../../../modules/interfacer/aftersale"
import { readListingsStock } from "../../../../modules/interfacer/listing-stock"
import { AUTHORIZATION_DAYS, STRIPE_PROVIDER_ID } from "../../../../modules/interfacer/settlement"
import { buyerDetails, type AddressRecord } from "../../../../modules/interfacer/business-buyer"

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  if (!allowMarketStorefront(req, res)) return
  res.setHeader("Cache-Control", "no-store")
  const person = (await buyerScene(req)).buyer_person_id
  const integration = req.scope.resolve<InterfacerService>(INTERFACER_MODULE)
  const bindings = await integration.listListingBindings({ seller_agent_id: person }, { take: 500 })
  // Units on sale (available), paid but not yet handed over (reserved); null
  // until checkout setup. Delivered units leave the stock, so sold = orders.
  const stock = await readListingsStock(req.scope, bindings.map(b => b.id))
  const listings = bindings.map(b => ({ ...b, stock: stock.get(b.id) ?? null }))
  const catalog = await integration.listCatalogEntries({ owner_agent_id: person }, { take: 500, order: { revision: "ASC" } })
  const quotes = await integration.listBuildQuotes({ provider_person_id: person }, { take: 500 })
  const offers = quotes.length ? await integration.listBuildOffers({ quote_id: quotes.map(q => q.id) }, { take: 500 }) : []
  const sold = new Map<string, Record<string, unknown>>([
    ...listings.map(b => [b.medusa_variant_id, { kind: "stock", listing_id: b.id, resource_id: b.catalog_resource_id }] as const),
    ...offers.map(o => {
      const q = quotes.find(x => x.id === o.quote_id)!
      return [o.medusa_variant_id, { kind: "build", quote_id: q.id, design_id: q.design_id, service_id: q.service_id,
        quantity: q.quantity, total_eur: q.total_price_cents / 100 }] as const
    }),
  ])
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const orders: Record<string, unknown>[] = []
  for (let skip = 0; sold.size; skip += 100) {
    const { data } = await query.graph({ entity: "order", pagination: { skip, take: 100 },
      fields: ["id", "status", "created_at", "metadata", "summary.*", "items.variant_id", "items.quantity", "payment_collections.payments.captured_at",
        "payment_collections.payments.canceled_at", "payment_collections.payments.provider_id",
        "shipping_address.*", "billing_address.*"] })
    for (const order of data) {
      const ref = order.items?.length === 1 ? sold.get(order.items[0]?.variant_id ?? "") : undefined
      if (!ref) continue
      const payments = order.payment_collections?.flatMap((c: any) => c?.payments ?? []) ?? []
      const captured = payments.some((p: any) => p?.captured_at)
      // Stripe stock orders are only authorized until the delivery captures them.
      const authorized = !captured && payments.some((p: any) => p?.provider_id === STRIPE_PROVIDER_ID && !p?.canceled_at)
      const authorization = authorized ? { capture_by: new Date(new Date(order.created_at as any).getTime() +
        AUTHORIZATION_DAYS * 86_400_000).toISOString() } : {}
      // What the buyer paid: the VAT treatment's charged amount (the net under
      // reverse charge, gui #1008); before it existed, a build's quoted total or
      // the order summary (Medusa 2.10's graph `total` is not computed here).
      const vat = ((order as any).metadata?.interfacer_vat ?? null) as { charged_cents?: number } | null
      const total_eur = typeof vat?.charged_cents === "number" ? vat.charged_cents / 100
        : typeof ref.total_eur === "number" ? ref.total_eur
        : Number((order as any).summary?.current_order_total ?? 0)
      // A stock order is one line of k units; a build carries its quoted pieces.
      const quantity = ref.kind === "stock" ? Number(order.items?.[0]?.quantity ?? 1) : ref.quantity
      orders.push({ id: order.id, status: order.status, created_at: order.created_at, captured,
        paid: captured || authorized, ...authorization, ...ref, quantity, total_eur,
        buyer: buyerDetails(order.shipping_address as AddressRecord, order.billing_address as AddressRecord), vat })
    }
    if (data.length < 100) break
  }
  const ids = orders.map(o => o.id as string)
  const receipts = ids.length ? await integration.listReaReceipts({ order_id: ids }, { take: ids.length }) : []
  const syncs = ids.length ? await integration.listZenflowsSyncs({ order_id: ids }, { take: ids.length }) : []
  const cases = await openCasesFor(req.scope, person)
  // What has gone back to buyers, so the seller's earnings are net of it.
  const refunds = ids.length ? await integration.listRefunds({ order_id: ids, status: "done" }, { take: null }) : []
  for (const order of orders) {
    order.refunded_eur = refunds.filter((r: any) => r.order_id === order.id).reduce((sum: number, r: any) => sum + r.amount_cents, 0) / 100
    const receipt = receipts.find(r => r.order_id === order.id)
    order.receipt = receipt ? withSync(receipt, syncs.find(s => s.order_id === order.id) as any) : null
    order.open_case = cases.find(c => c.order_id === order.id) ?? null
  }
  res.json({ person, listings, catalog, orders, cases })
}
