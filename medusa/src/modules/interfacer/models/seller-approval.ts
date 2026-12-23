import { model } from "@medusajs/framework/utils"

// Whether a Person may sell. Append-only: every request and every decision is a
// revision with the envelope its author signed; the highest one is in force.
// pending: the person asked. approved / rejected: an Interfacer administrator
// answered (rejecting an approved seller suspends them).
export const SellerApproval = model.define("interfacer_seller_approval", {
  id: model.id({ prefix: "ifsap" }).primaryKey(),
  person_id: model.text(),
  revision: model.number(),
  // person_id:revision, so two concurrent writers cannot both add a revision.
  entry_key: model.text().unique(),
  status: model.enum(["pending", "approved", "rejected"]),
  // The person's message (pending) or the administrator's reason.
  note: model.text().nullable(),
  person_name: model.text().nullable(),
  // Who signed this revision; null for sellers who predate approvals.
  actor_person_id: model.text().nullable(),
  authorization: model.json().nullable(),
})
