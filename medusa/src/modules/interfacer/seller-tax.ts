// A seller's VAT registration and the one VAT rate their prices include (gui
// #1008), signed by them (commerce.seller.tax_profile). Every change is a new
// row: the profile in force is the latest, earlier ones stay as the record.
import type { MedusaContainer } from "@medusajs/framework/types"
import { MedusaError } from "@medusajs/framework/utils"
import { INTERFACER_MODULE } from "./index"
import type InterfacerService from "./service"
import { vatProblem } from "./business-buyer"
import { verifyCommerceOperation } from "./zenflows-person"
import { freshVatCheck } from "./vies"
import type { SellerTaxProfile } from "./vat-treatment"

export const TAX_PROFILE_OP = "commerce.seller.tax_profile"
const KEYS = "vat_number,vat_rate_bps,vat_registered"

export type TaxProfileProblem = "invalid_tax_profile" | "vat_number_invalid" | "vat_rate_invalid"
export type TaxProfileView = { profile: (SellerTaxProfile & { signed_at: string
  vies: { valid: boolean | null; checked_at: string; request_identifier: string | null } | null }) | null }

export function readTaxProfileParams(body: unknown): { params: SellerTaxProfile } | { problem: TaxProfileProblem } {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(",") !== KEYS)
    return { problem: "invalid_tax_profile" }
  const b = body as Record<string, unknown>
  if (typeof b.vat_registered !== "boolean") return { problem: "invalid_tax_profile" }
  if (!b.vat_registered) {
    if (b.vat_number !== null || b.vat_rate_bps !== null) return { problem: "invalid_tax_profile" }
    return { params: { vat_registered: false, vat_number: null, vat_rate_bps: null } }
  }
  const vat = b.vat_number
  if (typeof vat !== "string" || vatProblem(vat, vat.slice(0, 2)) !== null) return { problem: "vat_number_invalid" }
  const rate = b.vat_rate_bps
  if (typeof rate !== "number" || !Number.isInteger(rate) || rate < 1 || rate > 2700) return { problem: "vat_rate_invalid" }
  return { params: { vat_registered: true, vat_number: vat, vat_rate_bps: rate } }
}

const integrationOf = (container: MedusaContainer) => container.resolve<InterfacerService>(INTERFACER_MODULE)

export async function currentTaxProfile(container: MedusaContainer, person: string):
  Promise<(SellerTaxProfile & { seller_check_id: string | null; signed_at: Date }) | null> {
  const [row] = await integrationOf(container).listSellerTaxProfiles({ person_id: person },
    { order: { signed_at: "DESC", created_at: "DESC" }, take: 1 })
  if (!row) return null
  return { vat_registered: row.vat_registered, vat_number: row.vat_number ?? null, vat_rate_bps: row.vat_rate_bps ?? null,
    seller_check_id: row.seller_check_id ?? null, signed_at: new Date(row.signed_at as any) }
}

export async function taxProfileView(container: MedusaContainer, person: string): Promise<TaxProfileView> {
  const profile = await currentTaxProfile(container, person)
  if (!profile) return { profile: null }
  const check = profile.seller_check_id
    ? (await integrationOf(container).listVatChecks({ id: profile.seller_check_id }, { take: 1 }))[0] : undefined
  return { profile: { vat_registered: profile.vat_registered, vat_number: profile.vat_number,
    vat_rate_bps: profile.vat_rate_bps, signed_at: profile.signed_at.toISOString(),
    vies: check ? { valid: check.valid ?? null, checked_at: new Date(check.checked_at as any).toISOString(),
      request_identifier: check.request_identifier ?? null } : null } }
}

// The seller signs their profile. Their own number is checked on VIES, best
// effort: the answer is kept (checkout asks again when it is old or missing),
// it never stops them from saving.
export async function saveTaxProfile(container: MedusaContainer, body: unknown, auth: unknown): Promise<TaxProfileView> {
  const read = readTaxProfileParams(body)
  if ("problem" in read) throw new MedusaError(MedusaError.Types.INVALID_DATA, read.problem)
  const person = (auth as { envelope?: { person_id?: unknown } } | undefined)?.envelope?.person_id
  if (typeof person !== "string") throw new MedusaError(MedusaError.Types.INVALID_DATA, "invalid_tax_profile")
  await verifyCommerceOperation(auth, TAX_PROFILE_OP, read.params, person)
  const integration = integrationOf(container)
  await integration.withProjectionLock("interfacer-seller-tax:" + person, async () => {
    const check = read.params.vat_number ? await freshVatCheck(container, read.params.vat_number, null) : null
    await integration.createSellerTaxProfiles({ person_id: person, ...read.params, seller_check_id: check?.id ?? null,
      authorization: auth as Record<string, unknown>, signed_at: new Date() } as any)
  })
  return taxProfileView(container, person)
}
