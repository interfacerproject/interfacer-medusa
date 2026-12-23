// Selling needs the approval of an Interfacer administrator. The person asks
// (commerce.seller.approval.request), an administrator answers
// (commerce.seller.approval.decide); both sign with their own wallet.
// Administrators are the Person ids in INTERFACER_SELLER_ADMINS: a deployment
// setting, never something the API can change.
//
// Until approved (or once an approval is withdrawn) a person cannot put
// anything on sale and nobody can check out from them. Taking things off sale,
// and handling orders already placed, always stays possible.
import type { MedusaContainer } from "@medusajs/framework/types"
import { MedusaError } from "@medusajs/framework/utils"
import { INTERFACER_MODULE } from "./index"
import type InterfacerService from "./service"
import { requireCommerceMode, sellerAdmins, sellerApprovalRequired } from "./deployment"
import { readZenflowsPerson, verifyCommerceOperation } from "./zenflows-person"
import { liveMode } from "./zenflows-registry"

export const APPROVAL_REQUEST_OP = "commerce.seller.approval.request"
export const APPROVAL_DECIDE_OP = "commerce.seller.approval.decide"
const MAX_NOTE = 1000

export type ApprovalStatus = "pending" | "approved" | "rejected"
export type ApprovalRow = { person_id: string; revision: number; status: ApprovalStatus; note: string | null
  person_name: string | null; actor_person_id: string | null; created_at: Date | string }

function invalid(reason: string): never {
  throw new MedusaError(MedusaError.Types.INVALID_DATA, reason)
}
function refuse(reason: string): never {
  throw new MedusaError(MedusaError.Types.NOT_ALLOWED, reason)
}
const integrationOf = (container: MedusaContainer) => container.resolve<InterfacerService>(INTERFACER_MODULE)

function exactKeys(body: unknown, keys: string): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(",") !== keys)
    invalid("invalid_seller_approval")
  return body as Record<string, unknown>
}
function readNote(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_NOTE) invalid("invalid_seller_approval")
  return value.trim()
}

export function readRequest(body: unknown) {
  return { message: readNote(exactKeys(body, "message").message) }
}

export function readDecision(body: unknown) {
  const b = exactKeys(body, "decision,person_id,reason,revision")
  if (typeof b.person_id !== "string" || !b.person_id || !Number.isSafeInteger(b.revision) ||
      (b.decision !== "approve" && b.decision !== "reject")) invalid("invalid_seller_approval")
  const reason = readNote(b.reason)
  if (b.decision === "reject" && !reason) invalid("seller_reject_reason_required")
  return { person_id: b.person_id, revision: b.revision as number,
    status: (b.decision === "approve" ? "approved" : "rejected") as ApprovalStatus, reason }
}

// A request is new only for someone who never asked, or was turned down.
export const mayRequest = (current: Pick<ApprovalRow, "status"> | null) => !current || current.status === "rejected"

export function latestApprovals<T extends Pick<ApprovalRow, "person_id" | "revision">>(rows: T[]): T[] {
  const latest = new Map<string, T>()
  for (const row of rows) {
    const seen = latest.get(row.person_id)
    if (!seen || row.revision > seen.revision) latest.set(row.person_id, row)
  }
  return [...latest.values()]
}

async function currentApproval(integration: InterfacerService, person: string): Promise<ApprovalRow | null> {
  const [row] = await integration.listSellerApprovals({ person_id: person }, { order: { revision: "DESC" }, take: 1 })
  return (row as unknown as ApprovalRow) ?? null
}

// The one gate: called wherever something goes on sale, and at every checkout.
export async function requireApprovedSeller(container: MedusaContainer, person: string) {
  if (!sellerApprovalRequired()) return
  if ((await currentApproval(integrationOf(container), person))?.status !== "approved") refuse("seller_not_approved")
}

// What the signed-in person sees about themselves. `admins` is who their
// request is announced to (the GUI sends the notice as the person).
export async function sellerApprovalView(container: MedusaContainer, person: string) {
  const row = await currentApproval(integrationOf(container), person)
  return { required: sellerApprovalRequired(), status: row?.status ?? "none", note: row?.note ?? null,
    updated_at: row ? new Date(row.created_at).toISOString() : null,
    is_admin: sellerAdmins().includes(person), admins: sellerAdmins() }
}

function signerOf(auth: unknown): string {
  const person = (auth as { envelope?: { person_id?: unknown } } | undefined)?.envelope?.person_id
  if (typeof person !== "string") invalid("invalid_seller_approval")
  return person
}

const approvalLock = (person: string) => "interfacer-seller-approval:" + person

async function append(integration: InterfacerService, current: ApprovalRow | null, person: string,
  row: { status: ApprovalStatus; note: string; person_name: string | null; actor_person_id: string }, auth: unknown) {
  const revision = (current?.revision ?? 0) + 1
  await integration.createSellerApprovals({ ...row, note: row.note || null, person_id: person, revision,
    entry_key: `${person}:${revision}`, authorization: auth as Record<string, unknown> } as any)
}

// The person asks to sell. Asking again while pending or approved changes nothing.
export async function requestSellerApproval(container: MedusaContainer, body: unknown, auth: unknown) {
  requireCommerceMode()
  const { message } = readRequest(body)
  const person = signerOf(auth)
  await verifyCommerceOperation(auth, APPROVAL_REQUEST_OP, body, person)
  const person_name = liveMode() ? (await readZenflowsPerson(person)).name : null
  const integration = integrationOf(container)
  const created = await integration.withProjectionLock(approvalLock(person), async () => {
    const current = await currentApproval(integration, person)
    if (!mayRequest(current)) return false
    await append(integration, current, person,
      { status: "pending", note: message, person_name, actor_person_id: person }, auth)
    return true
  })
  return { created, ...await sellerApprovalView(container, person) }
}

export function requireSellerAdmin(person: string) {
  if (!sellerAdmins().includes(person)) refuse("seller_admin_required")
}

const adminView = (r: ApprovalRow) => ({ person_id: r.person_id, person_name: r.person_name, status: r.status,
  revision: r.revision, note: r.note, actor_person_id: r.actor_person_id, updated_at: new Date(r.created_at).toISOString() })

// Administrators only: everyone's current state, the longest-waiting request first.
export async function listSellerApprovals(container: MedusaContainer, admin: string) {
  requireSellerAdmin(admin)
  const rows = await integrationOf(container).listSellerApprovals({}, { take: null }) as unknown as ApprovalRow[]
  const views = latestApprovals(rows).map(adminView)
  const byDate = (a: typeof views[number], b: typeof views[number]) => a.updated_at < b.updated_at ? -1 : 1
  return [...views.filter(v => v.status === "pending").sort(byDate),
    ...views.filter(v => v.status !== "pending").sort((a, b) => byDate(b, a))]
}

// The administrator answers the revision they saw: anything that changed since
// (another administrator's answer, a new request) refuses instead of overwriting.
export async function decideSellerApproval(container: MedusaContainer, body: unknown, auth: unknown) {
  requireCommerceMode()
  const { person_id, revision, status, reason } = readDecision(body)
  const admin = signerOf(auth)
  await verifyCommerceOperation(auth, APPROVAL_DECIDE_OP, body, admin)
  requireSellerAdmin(admin)
  const integration = integrationOf(container)
  return integration.withProjectionLock(approvalLock(person_id), async () => {
    const current = await currentApproval(integration, person_id)
    if (!current) refuse("seller_approval_not_requested")
    if (current.revision !== revision || current.status === status) refuse("seller_approval_changed")
    await append(integration, current, person_id,
      { status, note: reason, person_name: current.person_name, actor_person_id: admin }, auth)
    return { approval: adminView((await currentApproval(integration, person_id))!) }
  })
}
