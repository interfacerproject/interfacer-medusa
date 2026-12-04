import { test } from "node:test"
import assert from "node:assert/strict"
import { clampedStock, onhandAllowance, pendingTransfers, validateAvailable, MAX_AVAILABLE } from "../modules/interfacer/listing-stock"
import { isUnitCount } from "../modules/interfacer/checkout-guard"

test("units on sale: a whole number from 0 to MAX_AVAILABLE, nothing else", () => {
  for (const ok of [0, 1, 7, MAX_AVAILABLE]) assert.doesNotThrow(() => validateAvailable(ok))
  for (const bad of [-1, 1.5, MAX_AVAILABLE + 1, "3", null, undefined, NaN, Infinity])
    assert.throws(() => validateAvailable(bad), /invalid_quantity/)
})

test("units bought or delivered: a whole number of at least one", () => {
  for (const ok of [1, 2, "3", 10]) assert.equal(isUnitCount(ok), true)
  for (const bad of [0, -1, 1.5, "x", null]) assert.equal(isUnitCount(bad), false)
})

test("pending transfers: units of THIS resource handed over in Medusa and not yet on the ledger", async () => {
  const rows = [
    { order_id: "o1", status: "pending", transfer_event_id: null, payload: { source_resource_id: "R", quantity: 2 } },
    { order_id: "o2", status: "blocked", transfer_event_id: null, payload: { source_resource_id: "R", quantity: 1 } },
    // Its transfer landed: Zenflows on-hand already counts it.
    { order_id: "o3", status: "pending", transfer_event_id: "ev", payload: { source_resource_id: "R", quantity: 5 } },
    { order_id: "o4", status: "pending", transfer_event_id: null, payload: { source_resource_id: "OTHER", quantity: 9 } },
    // A fixture stand-in (no source resource) never draws on a seller's resource.
    { order_id: "o5", status: "pending", transfer_event_id: null, payload: { quantity: 4 } },
  ]
  const asked: unknown[] = []
  const integration = { listZenflowsSyncs: async (filter: unknown) => { asked.push(filter); return rows } } as any
  assert.equal(await pendingTransfers(integration, "R"), 3)
  // The order being delivered does not count against itself.
  assert.equal(await pendingTransfers(integration, "R", "o1"), 1)
  assert.deepEqual(asked[0], { status: ["pending", "blocked"] })
})

test("checkout allowance (#969): what the seller still holds minus what is already promised", () => {
  // Fixture listing: no ledger, no bound.
  assert.equal(onhandAllowance(null, 3), null)
  // Holds 5, 2 paid and not delivered yet: 3 more can be bought.
  assert.equal(onhandAllowance(5, 2), 3)
  // Moved 3 away after listing 5 with 2 promised: nothing left to sell.
  assert.equal(onhandAllowance(2, 2), 0)
  // Holds fewer than already promised (delivery will refuse those): never negative.
  assert.equal(onhandAllowance(1, 2), 0)
})

test("units no longer held go off sale: lowered to reserved + allowance, never raised", () => {
  // 5 on sale (2 reserved), the seller now holds 3: 1 more can be sold -> stocked 3.
  assert.equal(clampedStock(5, 2, 1), 3)
  // Nothing left: only the promised units stay stocked.
  assert.equal(clampedStock(5, 2, 0), 2)
  // Already within what is held: unchanged, and a larger allowance never raises it.
  assert.equal(clampedStock(4, 1, 3), 4)
  assert.equal(clampedStock(4, 1, 9), 4)
})
