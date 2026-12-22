# Reverse charge (gui #1008) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Charge the net price to an EU business buyer of a VAT-registered seller in another EU country (reverse charge), record the VAT treatment of every marketplace order, and show it to buyer and seller.

**Architecture:** A pure `vatTreatment()` decides the treatment from the seller's signed tax profile, the business buyer (#961), the shipping country and stored VIES checks. `applyVatTreatment()` runs it on a cart, sets the line's custom unit price (net under reverse charge) and freezes the result in `cart.metadata.interfacer_vat`; it runs from a new `/market/store/vat` route, from the Stripe payment route and from checkout signing prep. The buyer signs it; the completion middleware/hook recompute it from server records (never calling VIES) and refuse any difference.

**Tech Stack:** Medusa 2.10.3 (TypeScript, MikroORM models via `model.define`), node:test unit tests (`npm run test:unit`), Python end-to-end probe with the local Stripe stand-in (`npm run test:payments`), Next.js GUI (`interfacer-gui`).

**Spec:** `docs/superpowers/specs/2026-12-21-reverse-charge-design.md`

## Global Constraints

- Repos/branches: `interfacer-medusa` and `interfacer-gui`, branch `feat/1008-reverse-charge` from `staging` (worktrees `interfacer-medusa-rc`, `interfacer-gui-rc`). PRs into `staging`; the GUI PR is not merged before the user reviews it.
- One VAT rate per seller, integer basis points `1..2700`.
- Commission unchanged: `platformFee(cart.total)` (what the buyer pays).
- VIES never blocks a purchase: unavailable/invalid ⇒ `vat_included` at the gross price, with a reason.
- Never trust client-supplied price, rate or treatment; cart metadata is a frozen copy, never authority.
- Net per unit = `Math.round(gross_unit_cents * 10000 / (10000 + rate_bps))`; VAT per unit = gross − net; totals = per unit × quantity.
- XI (Northern Ireland) is never eligible for reverse charge in this version.
- Goods (stock listings, builds): reverse charge needs `vatPrefix(shipping country) === buyer VAT prefix`. Services: no shipping condition (none sold yet; medusa #12 open).
- VIES check reuse window: 24 h for a definite answer (`valid` true/false); an unavailable answer is never reused.
- Signed op name: `commerce.seller.tax_profile`; params exactly `{ vat_registered, vat_number, vat_rate_bps }`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Buyer removes the VAT number (or changes shipping country) after a net price was set ⇒ the next apply restores the gross price (custom price cleared), and an old frozen copy is refused at completion. Test in Task 5 (probe) and Task 4 (unit, price decision).
2. Quantity changed after apply ⇒ completion refuses `interfacer_vat_treatment_changed` unless re-applied; checkout prep re-applies, so the GUI flow still succeeds. Test in Task 5 (probe).
3. Seller edits the tax profile between payment and completion ⇒ completion refuses (treatment recomputed from the latest profile). Test in Task 5 (probe).
4. A forged frozen copy (client sets `metadata.interfacer_vat` claiming reverse charge, or pointing at someone else's VIES check) ⇒ refused. Test in Task 4 (unit on `verifyVatTreatment`) and Task 5 (probe).
5. VIES down, slow (timeout) or returning an error for the requester ⇒ gross price, reason `vies_unavailable` / `seller_vies_invalid`, checkout continues. Test in Task 2 (client parsing) and Task 1 (treatment).

---

## Part A — Medusa (`interfacer-medusa-rc`)

### Task 1: Pure VAT treatment

**Files:**
- Create: `medusa/src/modules/interfacer/vat-treatment.ts`
- Test: `medusa/src/tests/vat-treatment.test.ts`

**Interfaces:**
- Consumes: `vatPrefix` from `business-buyer.ts`.
- Produces:
  ```ts
  export type VatKind = "none" | "vat_included" | "reverse_charge"
  export type VatReason = "seller_not_registered" | "private_buyer" | "same_country" | "xi" | "shipping_country"
    | "vies_unavailable" | "seller_vies_invalid" | "buyer_vies_invalid"
  export type SellerTaxProfile = { vat_registered: boolean; vat_number: string | null; vat_rate_bps: number | null }
  export type VatCheckRecord = { id: string; vat_number: string; requester_vat: string | null
    valid: boolean | null; request_identifier: string | null; checked_at: string }
  export type VatInput = { profile: SellerTaxProfile | null; buyer_vat: string | null; shipping_country: string | null
    goods: boolean; seller_check: VatCheckRecord | null; buyer_check: VatCheckRecord | null
    gross_unit_cents: number; quantity: number }
  export type VatTreatment = { kind: VatKind; reason: VatReason | null; rate_bps: number | null
    seller_vat: string | null; buyer_vat: string | null
    vies: { seller_check_id: string | null; buyer_check_id: string | null; request_identifier: string | null; checked_at: string | null } | null
    quantity: number; unit_gross_cents: number; unit_net_cents: number; unit_vat_cents: number; unit_charged_cents: number
    gross_cents: number; net_cents: number; vat_cents: number; charged_cents: number }
  export function netUnitCents(gross_unit_cents: number, rate_bps: number): number
  export function vatTreatment(input: VatInput): VatTreatment
  ```

Decision order (first match wins): no profile / not registered ⇒ `none` + `seller_not_registered` (net = gross, VAT 0, no rate); no buyer VAT ⇒ `vat_included` + `private_buyer`; same prefix ⇒ `same_country`; either prefix `XI` ⇒ `xi`; goods and shipping prefix ≠ buyer prefix ⇒ `shipping_country`; seller check missing, for another number, or `valid === null` ⇒ `vies_unavailable`; seller check `valid === false` ⇒ `seller_vies_invalid`; buyer check missing, for another number/requester, or `valid === null` ⇒ `vies_unavailable`; buyer `valid === false` ⇒ `buyer_vies_invalid`; else `reverse_charge` (reason null). All non-`none` kinds carry `rate_bps`, both VATs (buyer VAT null for private) and net/VAT split; `vies` is set whenever a check was consulted.

- [ ] **Step 1: Write the failing tests** — `vat-treatment.test.ts`:
  - `netUnitCents(12200, 2200) === 10000`, `netUnitCents(1995, 2200) === 1635`, `netUnitCents(100, 400) === 96`.
  - private buyer of IT seller (22%), gross 1995 ×2 ⇒ `{kind:"vat_included", reason:"private_buyer", unit_net_cents:1635, unit_vat_cents:360, charged_cents:3990, vat_cents:720}`.
  - IT seller, DE buyer `DE123456789`, shipping `de`, both checks valid ⇒ `{kind:"reverse_charge", reason:null, unit_charged_cents:1635, charged_cents:3270, vies.buyer_check_id:"vc2"}`.
  - same as above but shipping `it` ⇒ `shipping_country`, charged = gross; with `goods:false` ⇒ `reverse_charge`.
  - IT buyer ⇒ `same_country`; buyer `XI…` ⇒ `xi`; seller check `valid:null` ⇒ `vies_unavailable`; seller check `valid:false` ⇒ `seller_vies_invalid`; buyer check `valid:false` ⇒ `buyer_vies_invalid`; buyer check for `DE999999999` ⇒ `vies_unavailable`; buyer check with `requester_vat` ≠ seller VAT ⇒ `vies_unavailable`.
  - no profile ⇒ `{kind:"none", reason:"seller_not_registered", rate_bps:null, vat_cents:0, charged_cents:gross×qty}`.
- [ ] **Step 2: Run** `npm run test:unit` — expect FAIL (module not found).
- [ ] **Step 3: Implement** `vat-treatment.ts` (pure, no Medusa imports besides `vatPrefix`).
- [ ] **Step 4: Run** `npm run test:unit` — expect all PASS.
- [ ] **Step 5: Commit** `feat(vat): pure VAT treatment for marketplace carts (gui #1008)`.

### Task 2: Models, migration and VIES client

**Files:**
- Create: `medusa/src/modules/interfacer/models/vat.ts`, `medusa/src/modules/interfacer/migrations/Migration20261221120000.ts`, `medusa/src/modules/interfacer/vies.ts`
- Modify: `medusa/src/modules/interfacer/service.ts` (register models), `scripts/stripe-stub.cjs` (VIES stand-in)
- Test: `medusa/src/tests/vies.test.ts`

**Interfaces:**
- Produces:
  - Model `SellerTaxProfile` → table `interfacer_seller_tax_profile` (id prefix `ifstp`), **append-only** (each signed change is a row; current = latest `signed_at` for `person_id`): `person_id`, `vat_registered` bool, `vat_number` text null, `vat_rate_bps` int null, `seller_check_id` text null, `authorization` json (the signed envelope), `signed_at` datetime. Check constraint: registered ⇔ number and rate not null; rate between 1 and 2700.
  - Model `VatCheck` → table `interfacer_vat_check` (prefix `ifvc`): `vat_number`, `requester_vat` null, `valid` bool null, `status` text, `request_identifier` text null, `checked_at` datetime. Index `(vat_number, requester_vat, checked_at)`.
  - Service methods (generated): `listSellerTaxProfiles`, `createSellerTaxProfiles`, `listVatChecks`, `createVatChecks`, `retrieveVatCheck`.
  - `vies.ts`:
    ```ts
    export type ViesAnswer = { valid: boolean | null; request_identifier: string | null; status: string }
    export function viesSettings(): { enabled: boolean; base_url: string }   // INTERFACER_VIES=off, INTERFACER_VIES_URL (default https://ec.europa.eu/taxation_customs/vies/rest-api)
    export async function askVies(vat: string, requester: string | null, opts?: { fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<ViesAnswer>
    export async function freshVatCheck(container: MedusaContainer, vat: string, requester: string | null, now?: Date): Promise<VatCheckRecord>
    ```
    `askVies` never throws: network error/timeout (5000 ms)/non-2xx/error body ⇒ `{valid:null, status:<error code or "unreachable">}`; disabled ⇒ `{valid:null, status:"disabled"}`. `freshVatCheck` reuses a stored check with `valid !== null` younger than 24 h for the same `(vat, requester)`, else asks and stores a new row.

- [ ] **Step 1: Verify the VIES REST schema** — fetch `https://ec.europa.eu/assets/taxud/vow-information/swagger_publicVAT.yaml` (or the VIES technical page) and note the `check-vat-number` request (`countryCode`, `vatNumber`, `requesterMemberStateCode`, `requesterNumber`) and response (`valid`, `requestIdentifier`, error shape `errorWrappers[].error`) in a comment at the top of `vies.ts`. Adjust names below if the schema differs.
- [ ] **Step 2: Write the failing tests** — `vies.test.ts` with an injected `fetchImpl`:
  - valid body `{valid:true, requestIdentifier:"WAPIAAAAZ1"}` ⇒ `{valid:true, request_identifier:"WAPIAAAAZ1", status:"ok"}`; request body splits `DE123456789` into `countryCode:"DE", vatNumber:"123456789"` and requester `IT12345678901` into `IT`/`12345678901`.
  - `{valid:false}` ⇒ `valid:false`.
  - `{actionSucceed:false, errorWrappers:[{error:"MS_UNAVAILABLE"}]}` ⇒ `{valid:null, status:"MS_UNAVAILABLE"}`; `INVALID_REQUESTER_INFO` likewise.
  - fetch rejects ⇒ `{valid:null, status:"unreachable"}`; never-resolving fetch with `timeoutMs:50` ⇒ `valid:null`.
  - `INTERFACER_VIES=off` ⇒ `{valid:null, status:"disabled"}` and fetch not called.
- [ ] **Step 3: Run** `npm run test:unit` — expect FAIL.
- [ ] **Step 4: Implement** models, migration (style of `Migration20261126120000.ts`, soft-delete columns and `deleted_at` index), service registration, `vies.ts`.
- [ ] **Step 5: Add the VIES stand-in** to `scripts/stripe-stub.cjs`: `POST /vies/check-vat-number` answering valid for numbers ending in an even digit, invalid for odd, `MS_UNAVAILABLE` for numbers starting `DE999`, returning `requestIdentifier: "WAPI" + counter`; and `POST /__test/vies {down:true|false}` to simulate an outage.
- [ ] **Step 6: Run** `npm run test:unit` and `cd medusa && npx tsc --noEmit` — expect PASS / no errors.
- [ ] **Step 7: Commit** `feat(vat): seller tax profile and VIES check records, VIES client (gui #1008)`.

### Task 3: Seller tax profile (signed)

**Files:**
- Create: `medusa/src/modules/interfacer/seller-tax.ts`, `medusa/src/api/market/store/seller/tax-profile/route.ts`
- Modify: `medusa/src/api/middlewares.ts` (GET needs `storefront` + `authenticate("customer", ["bearer"])`, mirroring `/market/store/payouts`)
- Test: `medusa/src/tests/seller-tax.test.ts`

**Interfaces:**
- Consumes: `vatProblem`, `vatPrefix` (business-buyer), `verifyCommerceOperation`, `freshVatCheck`, models from Task 2.
- Produces:
  ```ts
  export const TAX_PROFILE_OP = "commerce.seller.tax_profile"
  export function readTaxProfileParams(body: unknown): { params: SellerTaxProfile } | { problem: "invalid_tax_profile" | "vat_number_invalid" | "vat_rate_invalid" }
  export async function currentTaxProfile(container: MedusaContainer, person: string): Promise<(SellerTaxProfile & { seller_check_id: string | null; signed_at: Date }) | null>
  export async function saveTaxProfile(container: MedusaContainer, body: unknown, auth: unknown): Promise<TaxProfileView>
  export async function taxProfileView(container: MedusaContainer, person: string): Promise<TaxProfileView>
  export type TaxProfileView = { profile: (SellerTaxProfile & { signed_at: string; vies: { valid: boolean | null; checked_at: string; request_identifier: string | null } | null }) | null }
  ```
  Routes: `GET /market/store/seller/tax-profile` (signed-in person via `buyerScene`) → `taxProfileView`; `POST` (body = signed params, `x-interfacer-auth`) → `saveTaxProfile`.

- [ ] **Step 1: Write the failing tests** — `readTaxProfileParams`:
  - `{vat_registered:false, vat_number:null, vat_rate_bps:null}` ⇒ params.
  - `{vat_registered:true, vat_number:"IT12345678901", vat_rate_bps:2200}` ⇒ params.
  - extra key, missing key, `vat_registered:"yes"` ⇒ `invalid_tax_profile`; registered with `vat_number:null` or `"IT123"` or lower case ⇒ `vat_number_invalid`; rate `0`, `2701`, `22.5`, `null` when registered ⇒ `vat_rate_invalid`; not registered with a number or a rate ⇒ `invalid_tax_profile`.
- [ ] **Step 2: Run** `npm run test:unit` — FAIL.
- [ ] **Step 3: Implement** `seller-tax.ts` and the route. `saveTaxProfile`: validate (400 `invalid_data` with the problem), `verifyCommerceOperation(auth, TAX_PROFILE_OP, params, envelope.person_id)`, check the seller's own number with `freshVatCheck(vat, null)` (best effort, never blocks), append a row with the envelope as `authorization`, return the view.
- [ ] **Step 4: Run** `npm run test:unit` and `npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(vat): sellers sign their VAT registration and rate (gui #1008)`.

### Task 4: Apply and verify the treatment at checkout

**Files:**
- Create: `medusa/src/modules/interfacer/checkout-vat.ts`, `medusa/src/api/market/store/vat/route.ts`
- Modify: `signed-envelope.ts` (`checkoutOperationParams` adds `vat`), `settlement.ts` (`createMarketPaymentSession` applies first; return `vat`), `storefront/dev.ts` (checkout prep applies first, retrieves cart with `shipping_address` and `metadata`), `api/middlewares.ts` (`prepareCheckout`: verify treatment; route entry for `/market/store/vat` like `/market/store/payment`), `workflows/hooks/interfacer-checkout.ts` (verify treatment), `build-checkout.ts` (fixed-price checks use the treatment's charged amount)
- Test: `medusa/src/tests/checkout-vat.test.ts`, extend `medusa/src/tests/business-buyer.test.ts` (signed params)

**Interfaces:**
- Consumes: Tasks 1–3; `checkoutEvidence`, `evidenceSeller`, `readBusinessBuyer`.
- Produces:
  ```ts
  export async function applyVatTreatment(container: MedusaContainer, cartId: string, customerId: string): Promise<VatTreatment | null>
  export async function verifyVatTreatment(container: MedusaContainer, cart: VatCart, evidence: Evidence): Promise<VatTreatment>  // throws refuse("interfacer_vat_treatment_changed")
  export function linePriceUpdate(item: { id: string; unit_price: unknown; is_custom_price?: boolean | null }, t: VatTreatment): { id: string; unit_price: number; is_custom_price: boolean } | null
  ```
  - Gross per unit: stock ⇒ the variant's single EUR price (`product_variant.price_set.prices`); build ⇒ `quote.total_price_cents`. `goods = true` for both kinds.
  - `applyVatTreatment` (under `withProjectionLock("interfacer-vat:" + cartId)`): returns null for a non-marketplace cart; refuses `buyer_cart_required` if the customer differs; looks up seller check (`freshVatCheck(profile.vat_number, null)`) and buyer check (`freshVatCheck(buyer_vat, profile.vat_number)`) only when the earlier rules leave reverse charge possible; computes; writes the line price via `cartModule.updateLineItems` (net ⇒ `{unit_price: net/100, is_custom_price: true}`; otherwise, when the line is custom-priced or priced differently ⇒ `{unit_price: gross/100, is_custom_price: false}`); writes `metadata.interfacer_vat` via `cartModule.updateCarts`.
  - `verifyVatTreatment`: loads the latest profile and the checks named in the frozen copy (`vies.seller_check_id`, `vies.buyer_check_id`; ids that do not exist ⇒ treated as missing), recomputes with the cart's current billing/shipping/quantity/variant price, and refuses unless canonical JSON equals `cart.metadata.interfacer_vat` and every line's `unit_price × 100 === unit_charged_cents`. Never calls VIES.
  - `checkoutOperationParams(cart, purchase)` adds `vat: cart.metadata?.interfacer_vat ?? null`.
  - `POST /market/store/vat {cartId}` → `{ vat: VatTreatment | null, amount_cents }`; `createMarketPaymentSession` response adds `vat`.

- [ ] **Step 1: Write the failing tests** (`checkout-vat.test.ts`, pure parts):
  - `linePriceUpdate({id:"i", unit_price:19.95, is_custom_price:false}, rc)` ⇒ `{id:"i", unit_price:16.35, is_custom_price:true}`; same item already at 16.35 custom ⇒ null; custom 16.35 with a `vat_included` treatment ⇒ `{unit_price:19.95, is_custom_price:false}`; non-custom 19.95 with `vat_included` ⇒ null.
  - `checkoutOperationParams` with `metadata.interfacer_vat = rc` includes `vat: rc`; without ⇒ `vat: null` (extend existing signed-params test).
- [ ] **Step 2: Run** `npm run test:unit` — FAIL.
- [ ] **Step 3: Implement** `checkout-vat.ts` and the route; wire `createMarketPaymentSession` (apply, then re-read the cart, then total), checkout prep in `storefront/dev.ts` (apply before `retrieveCart`), `prepareCheckout` (after signature: `verifyVatTreatment`), the validate hook (`verifyVatTreatment` after evidence), `build-checkout.ts` (`unit_price`/total compare against `verifyVatTreatment` result instead of the quote gross; keep the zero tax line rule).
- [ ] **Step 4: Run** `npm run test:unit`, `npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(vat): net price under reverse charge, signed and rechecked at checkout (gui #1008)`.

### Task 5: Seller view, end-to-end probe, docs

**Files:**
- Modify: `medusa/src/api/market/store/seller/route.ts` (each order adds `vat: order.metadata?.interfacer_vat ?? null`; add `"metadata"` to fields), `scripts/payments-probe.py` (new section), `docs/payments-and-aftersale.md` (VAT section), `.env.template` or deploy docs if they list env vars (`INTERFACER_VIES`, `INTERFACER_VIES_URL`)
- Test: `scripts/payments-probe.py`

- [ ] **Step 1: Write the probe section** (`print("N. VAT: ...")`), with `INTERFACER_VIES_URL=STUB + "/vies"`, seller `SELLER` (IT):
  - seller signs `{vat_registered:true, vat_number:"IT12345678902", vat_rate_bps:2200}`; GET returns it with `vies.valid == True`; a bad rate is refused `vat_rate_invalid`.
  - private buyer, unit 1995 ⇒ `/market/store/vat` gives `vat_included`, `charged_cents == 1995`, `vat_cents == 360`; PaymentIntent amount 1995.
  - business buyer DE `DE123456784` shipping `de` ⇒ `reverse_charge`, `charged_cents == 1635`; PaymentIntent amount 1635, fee `round(1635×0.08) == 131`; order completes; `order.metadata.interfacer_vat.kind == "reverse_charge"`; seller route shows it with `request_identifier`.
  - Review Focus 1: same cart, billing reset to private ⇒ `/market/store/vat` gives `vat_included` and the line is back at 19.95.
  - Review Focus 2: quantity changed after apply, complete without re-signing ⇒ refused `interfacer_vat_treatment_changed`.
  - Review Focus 3: seller re-signs rate 1000 after payment ⇒ completion refused `interfacer_vat_treatment_changed`.
  - Review Focus 4: client writes `metadata.interfacer_vat` with `kind:"reverse_charge"` via `POST /store/carts/:id` ⇒ completion refused.
  - Review Focus 5: `/__test/vies {down:true}` ⇒ `vat_included`, reason `vies_unavailable`, checkout completes at 1995.
  - shipping `it` with DE VAT ⇒ `shipping_country`.
- [ ] **Step 2: Run** `npm run test:payments` — expect the new section to FAIL before the seller-route change.
- [ ] **Step 3: Implement** the seller route change and docs.
- [ ] **Step 4: Run** `npm run test:unit`, `npx tsc --noEmit`, `npm run test:payments` — all PASS. Also `npm run test:p6b` (signed params changed shape) — PASS.
- [ ] **Step 5: Commit** `feat(vat): seller sees the VAT treatment; end-to-end probe (gui #1008)`; push and open PR into `staging` (body: summary, decisions, test evidence, link #1008, #942).

## Part B — GUI (`interfacer-gui-rc`)

### Task 6: Client and types

**Files:** Modify `lib/market/client.ts`, `lib/market/types.ts`; Create `lib/market/vat-summary.ts`; Test `lib/market/__tests__/vat-summary.test.ts` (follow the existing `test:market` layout).

**Interfaces:**
- `type VatTreatment` (mirror of Task 1), `type TaxProfileView` (Task 3).
- client: `vatTreatment(cartId): Promise<Result<{ vat: VatTreatment | null; amount_cents: number }>>`, `taxProfile(): Promise<Result<TaxProfileView>>`, `saveTaxProfile(p: SellerTaxProfile): Promise<Result<TaxProfileView>>` (via `ownerSigned(url, "commerce.seller.tax_profile", p, p)`); `preparePayment` and the test-provider branch of `purchase` call `vatTreatment` after the line is set; `MarketPaymentSession` gains `vat`.
- `vat-summary.ts`: `summaryRows(t: VatTreatment | null): { key: string; cents?: number; rate_bps?: number }[]` (none ⇒ only total; vat_included ⇒ total + "of which VAT"; reverse_charge ⇒ net total + reverse charge note; business buyer with reason ⇒ note key per reason) and `invoiceWording(t, locale)` (IT goods: "Operazione non imponibile art. 41 DL 331/1993 – inversione contabile"; EN: "Intra-community supply, VAT reverse charged (art. 138 Directive 2006/112/EC)").
- Steps: failing tests for `summaryRows` per kind/reason and `invoiceWording`; implement; `npm run test:market`; commit.

### Task 7: Screens and i18n

**Files:** `pages/market/checkout.tsx` (summary rows), the payouts/selling page (tax profile form: switch, VAT number, rate select with the country's standard + reduced rates and "other"), `pages/market/orders/[id].tsx` / seller order view (treatment, rate, net/VAT/gross, VIES consultation, invoice wording), `public/locales/{en,it,de,fr}/common.json`.
- Steps: implement; `npm run test:market`, `npx tsc --noEmit`, lint; Playwright screenshots with the mocked market (as for #961) of: checkout private / reverse charge / VIES unavailable, tax profile form, seller order; commit; push; PR into `staging` — **not merged before the user's review**.
