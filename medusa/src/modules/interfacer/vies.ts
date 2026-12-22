// VIES, the EU Commission's VAT number check (gui #1008). REST contract
// (swagger_publicVAT.yaml, "Vies on-the-Web Endpoint" 1.0.0):
//   POST {base}/check-vat-number
//   { countryCode, vatNumber, requesterMemberStateCode?, requesterNumber? }
//   200 → { valid: boolean, requestIdentifier?: string, ... } — requestIdentifier
//         (the consultation number) only when the requester is given;
//   error → { actionSucceed: false, errorWrappers: [{ error, message }] }
//         (e.g. MS_UNAVAILABLE, INVALID_REQUESTER_INFO).
// Never blocks a purchase: any failure is "no answer" (valid: null).
import type { MedusaContainer } from "@medusajs/framework/types"
import { INTERFACER_MODULE } from "./index"
import type InterfacerService from "./service"
import type { VatCheckRecord } from "./vat-treatment"

export type ViesAnswer = { valid: boolean | null; request_identifier: string | null; status: string }

const DEFAULT_URL = "https://ec.europa.eu/taxation_customs/vies/rest-api"
const REUSE_MS = 24 * 60 * 60 * 1000

export function viesSettings(): { enabled: boolean; base_url: string } {
  return { enabled: process.env.INTERFACER_VIES !== "off",
    base_url: (process.env.INTERFACER_VIES_URL || DEFAULT_URL).replace(/\/+$/, "") }
}

const none = (status: string): ViesAnswer => ({ valid: null, request_identifier: null, status })

export async function askVies(vat: string, requester: string | null,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<ViesAnswer> {
  const s = viesSettings()
  if (!s.enabled) return none("disabled")
  const body: Record<string, string> = { countryCode: vat.slice(0, 2), vatNumber: vat.slice(2) }
  if (requester) Object.assign(body, { requesterMemberStateCode: requester.slice(0, 2), requesterNumber: requester.slice(2) })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5000)
  try {
    const res = await (opts.fetchImpl ?? fetch)(s.base_url + "/check-vat-number", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body), signal: controller.signal,
    })
    let json: any = null
    try { json = await res.json() } catch { /* not JSON */ }
    const error = json?.actionSucceed === false ? json?.errorWrappers?.[0]?.error : undefined
    if (typeof error === "string" && error) return none(error)
    if (!res.ok) return none("http_" + res.status)
    if (typeof json?.valid !== "boolean") return none("malformed")
    return { valid: json.valid, status: "ok",
      request_identifier: typeof json.requestIdentifier === "string" && json.requestIdentifier ? json.requestIdentifier : null }
  } catch {
    return none("unreachable")
  } finally {
    clearTimeout(timer)
  }
}

export function checkRecord(row: { id: string; vat_number: string; requester_vat?: string | null; valid?: boolean | null
  request_identifier?: string | null; checked_at: Date | string }): VatCheckRecord {
  return { id: row.id, vat_number: row.vat_number, requester_vat: row.requester_vat ?? null, valid: row.valid ?? null,
    request_identifier: row.request_identifier ?? null, checked_at: new Date(row.checked_at).toISOString() }
}

// A definite VIES answer from the last 24 hours for this number (asked as this
// requester), or a new consultation, stored either way.
export async function freshVatCheck(container: MedusaContainer, vat: string, requester: string | null,
  now: Date = new Date()): Promise<VatCheckRecord> {
  const integration = container.resolve<InterfacerService>(INTERFACER_MODULE)
  const recent = await integration.listVatChecks(
    { vat_number: vat, requester_vat: requester, checked_at: { $gte: new Date(now.getTime() - REUSE_MS) } } as any,
    { order: { checked_at: "DESC" }, take: 20 })
  const reusable = recent.find(r => r.valid !== null && r.valid !== undefined)
  if (reusable) return checkRecord(reusable as any)
  const answer = await askVies(vat, requester)
  const row = await integration.createVatChecks({ vat_number: vat, requester_vat: requester, valid: answer.valid,
    status: answer.status, request_identifier: answer.request_identifier, checked_at: new Date() } as any)
  return checkRecord(row as any)
}
