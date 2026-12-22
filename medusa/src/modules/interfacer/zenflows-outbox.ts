// Medusa glue for the durable Zenflows milestone outbox (zenflows-sync.ts).
// Receipt + sync row commit together first; the executor then runs inline,
// from the scheduled job (restart recovery) or from an explicit retry, always
// under a per-row advisory lock.
import { MedusaError } from "@medusajs/framework/utils"
import type InterfacerService from "./service"
import { zenflowsConfig, zenflowsTransport, type ZenflowsConfig } from "./zenflows-event"
import {
  advanceSync, buildWrite, milestonePayloadHash, newSyncMarker, nextStep,
  type MilestonePayload, type SyncState, type SyncStep, type SyncStore,
} from "./zenflows-sync"
import { verifyZenflowsBody, zenflowsBody } from "./zenflows-signing"
import { readZenflowsPerson } from "./zenflows-person"

export type MilestoneInput = {
  action: "transfer" | "produce" | "deliverService"
  quantity: number
  has_point_in_time: Date
  note: string
  resource_name: string
  resource_tracking_id: string
  receiver?: string
  provider?: string
  unit?: string
  // Live stock: transfer the sold units of the seller's own Zenflows resource instead
  // of raising a stand-in; the destination is marked instead of the source.
  source_resource_id?: string
  // deliverService: the spec the service conforms to (a live service listing).
  resource_conforms_to?: string
}

// Deterministic from immutable receipt facts + the configured registry mapping:
// a retry of the same milestone must hash identically.
export function syncPayloadFor(input: MilestoneInput, cfg: ZenflowsConfig): MilestonePayload {
  const provider = input.provider ?? cfg.provider
  const receiver = input.receiver ?? cfg.receiver
  const unit = input.unit ?? cfg.unit
  if (!provider || !receiver) throw new Error("zenflows_agents_required")
  if (!unit) throw new Error("zenflows_unit_required")
  if (provider === receiver) throw new Error("zenflows_self_transfer_forbidden")
  if (!Number.isFinite(input.quantity) || input.quantity <= 0) throw new Error("zenflows_positive_quantity_required")
  if (input.action === "deliverService" && !input.resource_conforms_to) throw new Error("zenflows_service_spec_required")
  return { target: cfg.url, action: input.action, provider, receiver, unit, spec_name: "Product",
    quantity: input.quantity, has_point_in_time: input.has_point_in_time.toISOString(),
    resource_name: input.resource_name, resource_tracking_id: input.resource_tracking_id, note: input.note,
    ...(input.source_resource_id ? { source_resource_id: input.source_resource_id } : {}),
    ...(input.resource_conforms_to ? { resource_conforms_to: input.resource_conforms_to } : {}) }
}

export function assertSameSyncPayload(existing: { payload_hash: string }, candidate: MilestonePayload) {
  if (existing.payload_hash !== milestonePayloadHash(candidate))
    throw new MedusaError(MedusaError.Types.CONFLICT, "zenflows_sync_payload_conflict")
}

type SyncRow = Awaited<ReturnType<InterfacerService["retrieveZenflowsSync"]>>
function toState(row: SyncRow): SyncState {
  return { ...(row as any), payload: row.payload as unknown as MilestonePayload,
    inflight_at: row.inflight_at ? new Date(row.inflight_at as any) : null,
    next_attempt_at: new Date(row.next_attempt_at as any) }
}
function medusaStore(integration: InterfacerService): SyncStore {
  return {
    save: async (id, patch) => { await integration.updateZenflowsSyncs({ id, ...patch } as any) },
    // Receipts are immutable (DB trigger): the live handover id stays on the sync
    // row and is exposed on the receipt view by withSync().
    complete: async (id, patch) => {
      const row = await integration.retrieveZenflowsSync(id)
      if (!row.transfer_event_id) throw new Error("zenflows_sync_incomplete")
      await integration.updateZenflowsSyncs({ id, ...patch } as any)
    },
  }
}

// A live listing's handover moves the seller's REAL Zenflows resource: it must
// be recordable there (agents, unit, registry configured) or it does not
// happen. Called before anything is captured or handed over; a fixture
// milestone (no source resource) may still stay a local-only receipt. A
// delivered service is only ever live.
export function assertMilestoneMappable(input: MilestoneInput, cfg: ZenflowsConfig | null) {
  if (!input.source_resource_id && input.action !== "deliverService") return
  try { syncPayloadFor(input, requireConfig(cfg)) }
  catch (e) {
    if (e instanceof MedusaError) throw e
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "zenflows_mapping_required: " + (e as Error).message)
  }
}
function requireConfig(cfg: ZenflowsConfig | null): ZenflowsConfig {
  if (!cfg) throw new Error("zenflows_registry_not_configured")
  return cfg
}

// Creates the receipt and, when Zenflows is configured, its pending sync row in
// one transaction. An unmappable FIXTURE milestone (e.g. the anonymous fixture
// buyer without a configured receiver) stays a local-only receipt, as before;
// an unmappable live one is refused, never silently kept off the ledger.
export function newSyncRow(orderId: string, input: MilestoneInput, cfg: ZenflowsConfig | null) {
  assertMilestoneMappable(input, cfg)
  if (!cfg) return null
  let payload: MilestonePayload
  try { payload = syncPayloadFor(input, cfg) }
  catch (e) {
    console.warn("[interfacer] milestone not mappable to Zenflows; local receipt only:", (e as Error).message)
    return null
  }
  return { order_id: orderId, marker: newSyncMarker(), payload, payload_hash: milestonePayloadHash(payload),
    status: "pending" as const, attempts: 0, next_attempt_at: new Date() }
}
export async function enqueueMilestone(
  integration: InterfacerService, receipt: Record<string, unknown> & { order_id: string }, input: MilestoneInput,
  cfg: ZenflowsConfig | null = zenflowsConfig(),
) {
  return integration.createReceiptWithSync({ ...receipt, zenflows_event_id: null } as any,
    newSyncRow(receipt.order_id, input, cfg))
}

export async function runZenflowsSync(
  integration: InterfacerService, id: string, cfg: ZenflowsConfig | null = zenflowsConfig(),
  fetchImpl: typeof fetch = fetch,
): Promise<SyncState> {
  return integration.withProjectionLock("interfacer-zenflows-sync:" + id, async () => {
    const state = toState(await integration.retrieveZenflowsSync(id))
    // Unconfigured now: leave pending rows untouched rather than guessing a registry.
    if (state.status !== "pending" || !cfg) return state
    return advanceSync(state, { gql: zenflowsTransport(cfg, fetchImpl), store: medusaStore(integration), target: cfg.url,
      signedWrites: cfg.signedWrites })
  })
}

function relayRefuse(reason: string): never {
  throw new MedusaError(MedusaError.Types.NOT_ALLOWED, reason)
}

// Enforced authz, step 1: advance what needs no signature (reconciliation),
// then hand the provider the EXACT body of the next write to sign.
export async function nextWrite(integration: InterfacerService, id: string, cfg: ZenflowsConfig | null = zenflowsConfig(),
  fetchImpl: typeof fetch = fetch) {
  return integration.withProjectionLock("interfacer-zenflows-sync:" + id, async () => {
    let state = toState(await integration.retrieveZenflowsSync(id))
    if (!cfg || state.status !== "pending") return { sync: state }
    const gql = zenflowsTransport(cfg, fetchImpl)
    state = await advanceSync(state, { gql, store: medusaStore(integration), target: cfg.url, signedWrites: cfg.signedWrites })
    const step = nextStep(state)
    if (!cfg.signedWrites || state.status !== "pending" || state.inflight_step || !step) return { sync: state }
    const write = await buildWrite(state, step, gql)
    return { sync: state, step, body: zenflowsBody(write.query, write.variables) }
  })
}

// Enforced authz, step 2: the provider's signature over that body. Medusa checks
// it is the current step's exact body and a valid signature by the provider's
// REGISTERED key, then relays it once (Zenflows re-verifies and authorizes).
// The signature is used for this one send and never stored.
export async function relaySignature(integration: InterfacerService, id: string, step: SyncStep, body: string,
  signature: string, cfg: ZenflowsConfig | null = zenflowsConfig(), fetchImpl: typeof fetch = fetch) {
  return integration.withProjectionLock("interfacer-zenflows-sync:" + id, async () => {
    const state = toState(await integration.retrieveZenflowsSync(id))
    if (state.status !== "pending") return { sync: state }
    if (!cfg?.signedWrites) relayRefuse("relay_not_enabled")
    if (state.inflight_step || nextStep(state) !== step) relayRefuse("relay_step_mismatch")
    const gql = zenflowsTransport(cfg, fetchImpl)
    const write = await buildWrite(state, step, gql)
    if (zenflowsBody(write.query, write.variables) !== body) relayRefuse("relay_body_mismatch")
    const provider = await readZenflowsPerson(state.payload.provider, cfg, fetchImpl)
    if (!verifyZenflowsBody(body, signature, provider.publicKey)) relayRefuse("relay_signature_invalid")
    return { sync: await advanceSync(state, { gql, store: medusaStore(integration), target: cfg.url, signedWrites: true,
      signatureFor: (st, b) => st === step && b === body
        ? { "zenflows-user": provider.user, "zenflows-sign": signature } : null }) }
  })
}

// Never fails the caller's milestone: the row stays durable and the job retries.
export async function runZenflowsSyncSafely(integration: InterfacerService, id: string) {
  try { return await runZenflowsSync(integration, id) }
  catch (e) {
    console.warn("[interfacer] zenflows sync deferred:", id, (e as Error).message)
    return toState(await integration.retrieveZenflowsSync(id))
  }
}

// The milestone retry path: same order, same facts, else a 409 conflict.
export async function resumeMilestone(integration: InterfacerService, receipt: { id: string; order_id: string },
  input: MilestoneInput, cfg: ZenflowsConfig | null = zenflowsConfig()) {
  const [sync] = await integration.listZenflowsSyncs({ order_id: receipt.order_id })
  if (!sync) return { receipt } // standalone, or a legacy pre-outbox local-only receipt
  if (cfg) {
    let candidate: MilestonePayload
    // A retry need not re-read the instance unit (Zenflows may be down): the
    // stored unit is the one this milestone was enqueued with.
    try { candidate = syncPayloadFor({ ...input, unit: input.unit ?? (sync.payload as MilestonePayload).unit }, cfg) }
    catch { throw new MedusaError(MedusaError.Types.CONFLICT, "zenflows_sync_payload_conflict") }
    assertSameSyncPayload(sync, candidate)
  }
  const state = await runZenflowsSyncSafely(integration, sync.id)
  return { receipt: withSync(await integration.retrieveReaReceipt(receipt.id), state) }
}

// Live receipts carry their sync state, and a done sync supplies the handover id
// (the immutable receipt row is never updated). Standalone receipts keep their
// exact historical shape: the P3/P5 harnesses compare responses for equality.
export function withSync<T extends { zenflows_event_id?: string | null }>(receipt: T, sync: Partial<SyncState> | null | undefined) {
  if (!sync) return receipt
  return { ...receipt, zenflows_event_id: receipt.zenflows_event_id ??
    (sync.status === "done" ? sync.transfer_event_id ?? null : null), zenflows_sync: syncView(sync) }
}

export async function runDueZenflowsSyncs(integration: InterfacerService, limit = 20): Promise<number> {
  const cfg = zenflowsConfig()
  if (!cfg) return 0
  const due = await integration.listZenflowsSyncs({ status: "pending", next_attempt_at: { $lte: new Date() } } as any,
    { take: limit, order: { next_attempt_at: "ASC" } })
  for (const row of due) {
    try { await runZenflowsSync(integration, row.id, cfg) }
    catch (e) { console.warn("[interfacer] zenflows sync retry failed:", row.id, (e as Error).message) }
  }
  return due.length
}

export function syncView(sync: Partial<SyncState> | null | undefined) {
  if (!sync) return null
  const { status, attempts, last_error, process_id, resource_id, creation_event_id, transfer_event_id,
    inflight_step, next_attempt_at } = sync
  return { id: (sync as { id?: string }).id, status, attempts, last_error, process_id, resource_id,
    creation_event_id, transfer_event_id, inflight_step, next_attempt_at }
}
