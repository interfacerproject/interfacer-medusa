// A business buyer (gui #961): company name, EU VAT number and billing address,
// kept on the cart's native billing address (`company`, `metadata.vat_number`)
// and copied by Medusa onto the order. The seller is the merchant of record:
// they check the number and issue the invoice. Here only its FORMAT is checked
// (per country prefix); nothing changes the price (no reverse charge).

// Official VIES formats, without the country prefix. Greece is "EL", Northern
// Ireland "XI".
const VAT_FORMATS: Record<string, RegExp> = {
  AT: /^U\d{8}$/,
  BE: /^[01]\d{9}$/,
  BG: /^\d{9,10}$/,
  CY: /^\d{8}[A-Z]$/,
  CZ: /^\d{8,10}$/,
  DE: /^\d{9}$/,
  DK: /^\d{8}$/,
  EE: /^\d{9}$/,
  EL: /^\d{9}$/,
  ES: /^[A-Z0-9]\d{7}[A-Z0-9]$/,
  FI: /^\d{8}$/,
  FR: /^[A-HJ-NP-Z0-9]{2}\d{9}$/,
  HR: /^\d{11}$/,
  HU: /^\d{8}$/,
  IE: /^(\d{7}[A-W][A-I]?|\d[A-Z+*]\d{5}[A-W])$/,
  IT: /^\d{11}$/,
  LT: /^(\d{9}|\d{12})$/,
  LU: /^\d{8}$/,
  LV: /^\d{11}$/,
  MT: /^\d{8}$/,
  NL: /^\d{9}B\d{2}$/,
  PL: /^\d{10}$/,
  PT: /^\d{9}$/,
  RO: /^\d{2,10}$/,
  SE: /^\d{10}01$/,
  SI: /^\d{8}$/,
  SK: /^\d{10}$/,
  XI: /^(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/,
}

const COMPANY_MAX = 200

// The VAT prefix of an address country (ISO 3166 alpha-2, any case).
export function vatPrefix(country: string): string {
  const c = country.trim().toUpperCase()
  return c === "GR" ? "EL" : c
}

// The canonical form: upper case, no spaces, dots or dashes, prefixed with the
// billing country's VAT prefix when the buyer typed the digits only.
export function normalizeVat(raw: string, country: string): string {
  const v = raw.toUpperCase().replace(/[\s.\-]/g, "").replace(/^GR(?=\d)/, "EL")
  return /^[A-Z]{2}/.test(v) && v.slice(0, 2) in VAT_FORMATS ? v : vatPrefix(country) + v
}

export type VatProblem = "vat_number_required" | "vat_number_invalid" | "vat_country_mismatch"

// A canonical VAT number for this billing country, or the reason it is not one.
export function vatProblem(vat: string, country: string): VatProblem | null {
  if (!vat) return "vat_number_required"
  const prefix = vat.slice(0, 2)
  const format = VAT_FORMATS[prefix]
  if (!format || vat !== normalizeVat(vat, country) || !format.test(vat.slice(2))) return "vat_number_invalid"
  if (prefix !== vatPrefix(country)) return "vat_country_mismatch"
  return null
}

export type BusinessBuyer = {
  company: string; vat_number: string
  first_name: string; last_name: string; address_1: string; postal_code: string; city: string; country_code: string
}

export type AddressLike = {
  company?: string | null; first_name?: string | null; last_name?: string | null; address_1?: string | null
  postal_code?: string | null; city?: string | null; country_code?: string | null
  metadata?: Record<string, unknown> | null
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "")

// Reads a billing address: null when it carries no business details (a private
// buyer), the business buyer when they are complete and well formed, otherwise
// the reason to refuse, which the buyer can act on.
export function readBusinessBuyer(address: AddressLike | null | undefined):
  { buyer: BusinessBuyer | null } | { problem: string } {
  if (!address) return { buyer: null }
  const company = text(address.company)
  const rawVat = address.metadata?.vat_number
  if (rawVat !== undefined && rawVat !== null && typeof rawVat !== "string") return { problem: "vat_number_invalid" }
  const vat = text(rawVat)
  if (!company && !vat) return { buyer: null }
  if (!company) return { problem: "company_name_required" }
  if (company.length > COMPANY_MAX || /[\u0000-\u001f\u007f]/.test(company)) return { problem: "company_name_invalid" }
  const buyer: BusinessBuyer = {
    company, vat_number: vat,
    first_name: text(address.first_name), last_name: text(address.last_name), address_1: text(address.address_1),
    postal_code: text(address.postal_code), city: text(address.city), country_code: text(address.country_code).toLowerCase(),
  }
  if (!buyer.address_1 || !buyer.postal_code || !buyer.city || !buyer.country_code) return { problem: "billing_address_required" }
  const problem = vatProblem(vat, buyer.country_code)
  return problem ? { problem } : { buyer }
}

// What the seller needs to ship and invoice: the delivery address and, for a
// business buyer, the company, VAT number and billing address (the seller is
// the merchant of record: they check the number and issue the invoice).
export type AddressRecord = Record<string, unknown> | null | undefined
const field = (a: AddressRecord, k: string) => (typeof a?.[k] === "string" ? (a[k] as string) : "")
export function buyerDetails(shipping: AddressRecord, billing: AddressRecord) {
  const business = readBusinessBuyer(billing as AddressLike)
  return {
    delivery: shipping ? Object.fromEntries(["first_name", "last_name", "address_1", "postal_code", "city", "country_code", "phone"]
      .map(k => [k, field(shipping, k)])) : null,
    business: "buyer" in business ? business.buyer : null,
  }
}
