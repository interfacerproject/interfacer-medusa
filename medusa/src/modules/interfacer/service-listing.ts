// LIVE listing of a seller's REAL Zenflows Service resource, sold on its own
// (not as the build of a design). The seller signs only {resource_id}; every
// listed fact is re-read from Zenflows. A service has no units on hand to move:
// the seller sets how many bookings are open (listing stock), and delivering an
// order records a deliverService event from the seller to the buyer.
import type { MedusaContainer } from "@medusajs/framework/types"
import { MedusaError } from "@medusajs/framework/utils"
import { requireCommerceMode } from "./deployment"
import { requireApprovedSeller } from "./seller-approval"
import { projectVerifiedResource } from "./project-resource"
import { verifyZenflowsOperation } from "./zenflows-person"
import { derivedDppReference, liveMode, readInstance, readResource } from "./zenflows-registry"
import type { SignedOperation } from "./signed-envelope"

export const SERVICE_POLICY = "zenflows-service-v1"
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/

type Binding = { policy_version: string }
export function isServiceListing(binding: Binding) {
  return binding.policy_version === SERVICE_POLICY
}

function refuse(reason: string): never {
  throw new MedusaError(MedusaError.Types.NOT_ALLOWED, reason)
}

type ServiceResource = { accountable: string; accountableType: string } | null

// The seller may sell a service only while they are accountable for it. No
// custody or on-hand rule: nothing of the resource itself moves on a sale.
export function assertServiceSeller(resource: ServiceResource, person: string) {
  if (!resource) refuse("listing_resource_unavailable")
  if (resource.accountableType !== "Person" || resource.accountable !== person) refuse("catalog_owner_required")
}

// The request body IS the signed params ({resource_id}); the signer is the seller.
export async function createServiceListing(container: MedusaContainer, body: unknown, auth: unknown) {
  requireCommerceMode()
  if (!liveMode()) refuse("listing_live_mode_required")
  const envelope = (auth as SignedOperation | undefined)?.envelope
  const person = envelope?.person_id
  const params = body as { resource_id?: unknown } | undefined
  if (typeof person !== "string" || !params || typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).join(",") !== "resource_id" || typeof params.resource_id !== "string" ||
      !ID.test(params.resource_id)) throw new MedusaError(MedusaError.Types.INVALID_DATA, "invalid_service_listing")
  await verifyZenflowsOperation(auth, "commerce.listing.service.create", params, person)
  await requireApprovedSeller(container, person)
  const [instance, resource] = await Promise.all([readInstance(), readResource(params.resource_id)])
  if (!resource) refuse("listing_resource_unavailable")
  if (resource.spec.id !== instance.specs.service.id) refuse("catalog_spec_mismatch")
  assertServiceSeller(resource, person)
  return projectVerifiedResource(container,
    { id: resource.id, name: resource.name, primaryAccountable: { id: person } },
    { ID: derivedDppReference(resource.id), ProductID: resource.id },
    person, { policy_version: SERVICE_POLICY, permission_epoch: SERVICE_POLICY, zenflows_unit_id: resource.unit })
}

// Checkout and delivery of a service listing: the seller must still be
// accountable for the service. Re-read on every check, never copied.
export async function requireServiceSeller(binding: { catalog_resource_id: string; seller_agent_id: string }) {
  assertServiceSeller(await readResource(binding.catalog_resource_id), binding.seller_agent_id)
}
