import assert from "node:assert/strict"
import { test } from "node:test"
import { assertServiceSeller, isServiceListing, SERVICE_POLICY } from "../modules/interfacer/service-listing"
import { LIVE_POLICY } from "../modules/interfacer/live-listing"
import { assertMilestoneMappable, syncPayloadFor, type MilestoneInput } from "../modules/interfacer/zenflows-outbox"

const SELLER = "06GSELLER0000000000000000A"

test("a service listing is told apart from a product listing by its policy", () => {
  assert.equal(isServiceListing({ policy_version: SERVICE_POLICY }), true)
  assert.equal(isServiceListing({ policy_version: LIVE_POLICY }), false)
})

test("only the accountable Person may sell a service; custody and on-hand do not matter", () => {
  assert.doesNotThrow(() => assertServiceSeller({ accountable: SELLER, accountableType: "Person" }, SELLER))
  assert.throws(() => assertServiceSeller(null, SELLER), /listing_resource_unavailable/)
  assert.throws(() => assertServiceSeller({ accountable: "06GOTHER00000000000000000A", accountableType: "Person" }, SELLER),
    /catalog_owner_required/)
  assert.throws(() => assertServiceSeller({ accountable: SELLER, accountableType: "Organization" }, SELLER),
    /catalog_owner_required/)
})

const service: MilestoneInput = {
  action: "deliverService", quantity: 2, has_point_in_time: new Date("2026-12-14T10:00:00Z"),
  note: "interfacer-marketplace deliverService order=o1", resource_name: "Interfacer listing s1",
  resource_tracking_id: "s1", provider: SELLER, receiver: "06GBUYER00000000000000000A", unit: "unit-one",
  resource_conforms_to: "spec-service",
}
const cfg = { url: "http://zenflows.test/api" }

test("a delivered service maps to a deliverService payload carrying the service spec", () => {
  const p = syncPayloadFor(service, cfg)
  assert.equal(p.action, "deliverService")
  assert.equal(p.resource_conforms_to, "spec-service")
  assert.equal(p.source_resource_id, undefined)
})

test("a delivered service that Zenflows cannot record is refused, never kept local-only", () => {
  assert.throws(() => assertMilestoneMappable(service, null), /zenflows_mapping_required/)
  assert.throws(() => assertMilestoneMappable({ ...service, resource_conforms_to: undefined }, cfg),
    /zenflows_service_spec_required/)
  assert.throws(() => assertMilestoneMappable({ ...service, receiver: undefined }, cfg), /zenflows_agents_required/)
  assert.doesNotThrow(() => assertMilestoneMappable(service, cfg))
})
