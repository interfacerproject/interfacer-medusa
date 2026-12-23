import assert from "node:assert/strict"
import { test } from "node:test"
import { sellerAdmins, sellerApprovalRequired } from "../modules/interfacer/deployment"
import { latestApprovals, mayRequest, readDecision, readRequest } from "../modules/interfacer/seller-approval"

test("administrators come from the deployment; a pilot always requires approval", () => {
  assert.deepEqual(sellerAdmins({ INTERFACER_SELLER_ADMINS: " A, B ,," }), ["A", "B"])
  assert.equal(sellerApprovalRequired({}), false)
  assert.equal(sellerApprovalRequired({ INTERFACER_SELLER_ADMINS: "A" }), true)
  assert.equal(sellerApprovalRequired({ INTERFACER_DEPLOYMENT: "pilot" }), true)
})

test("a request carries exactly a message", () => {
  assert.deepEqual(readRequest({ message: " I make lamps " }), { message: "I make lamps" })
  assert.deepEqual(readRequest({ message: "" }), { message: "" })
  for (const body of [undefined, [], {}, { message: 1 }, { message: "x".repeat(1001) }, { message: "", status: "approved" }])
    assert.throws(() => readRequest(body), /invalid_seller_approval/)
})

test("a decision names the revision it answers, and a rejection says why", () => {
  const ok = { person_id: "P", revision: 1, decision: "approve", reason: "" }
  assert.deepEqual(readDecision(ok), { person_id: "P", revision: 1, status: "approved", reason: "" })
  assert.equal(readDecision({ ...ok, decision: "reject", reason: "No address" }).status, "rejected")
  assert.throws(() => readDecision({ ...ok, decision: "reject", reason: "  " }), /seller_reject_reason_required/)
  for (const bad of [{ ...ok, decision: "maybe" }, { ...ok, revision: "1" }, { ...ok, person_id: "" }, { ...ok, extra: 1 }])
    assert.throws(() => readDecision(bad), /invalid_seller_approval/)
})

test("the highest revision is in force; only someone new or turned down may ask", () => {
  const rows = [{ person_id: "A", revision: 2 }, { person_id: "B", revision: 1 }, { person_id: "A", revision: 10 }]
  assert.deepEqual(latestApprovals(rows).map(r => r.revision).sort(), [1, 10])
  assert.deepEqual([null, "rejected", "pending", "approved"].map(s => mayRequest(s ? { status: s as any } : null)),
    [true, true, false, false])
})
