# Reverse charge for intra-EU B2B sales (gui #1008)

Status: design, 2026-12-21. Repos: `interfacer-medusa` (most of the work) and
`interfacer-gui`. Branch `feat/1008-reverse-charge` from `staging` in both.

## Intent

Since gui #961 a business buyer can enter company, VAT number and billing
address at checkout. The number is stored and signed, but the price never
changes. When a **VAT-registered seller** sells to a **business in another EU
country**, the buyer should pay the **net** price: no VAT is charged, the buyer
self-assesses it (reverse charge / intra-community supply). The seller is the
merchant of record (Stripe Connect direct charges) and issues the invoice;
Interfacer computes the right amount, records why, and tells the seller what to
write.

## Goals

- A seller can declare a **tax profile**, signed by them: VAT-registered or not;
  if registered, their EU VAT number and **one VAT rate** that their prices
  include (one rate per seller, decided by the user 2026-12-21).
- At checkout the server decides the **VAT treatment** of the cart:
  - `reverse_charge`: seller registered and their own VAT number valid on VIES
    ∧ buyer business with a VAT number that VIES says is valid ∧ buyer's VAT
    country ≠ seller's VAT country (both EU) ∧ **for goods** (stock listings
    and builds) the shipping country = the buyer's VAT country. Services
    (medusa #12) have no shipping condition. The line price becomes the net
    price.
  - `vat_included`: seller registered, any other buyer (private buyers too).
    Price unchanged; the VAT included is shown ("of which VAT x%").
  - `none`: seller not registered or no profile. Price unchanged, no VAT shown.
- The treatment (with rate, net, VAT, gross and the VIES consultation) is part
  of what the buyer signs, is checked again at completion, is copied to the
  order, and is shown to the seller with the invoice wording.
- Applies to every marketplace cart: stock listings and builds (quotes), and
  services once medusa #12 is merged.

## Non-goals

- Issuing invoices, SdI e-invoicing, Intrastat / EC sales lists.
- OSS or destination-country rates for consumers; per-listing rates.
- VAT on the platform's commission (#942).
- Stripe Tax (see Approaches).
- Changing the "incl. VAT" label on product pages and the buy panel.

## Anti-goals

- VIES must **never block a purchase**: when VIES is down, slow or says
  invalid, the buyer can still buy at the gross price (`vat_included`) and is
  told why.
- No client-supplied price, rate or treatment is ever trusted: everything is
  computed on the server from the seller's signed profile, the variant price
  and a server-side VIES record.
- A private buyer never pays a different price. (They do see the "of which VAT"
  row when the seller is registered, and their signed params carry the `vat`
  summary like everyone's, so order verification has one shape.)

## Constraints (how things work today)

- Prices are one gross EUR amount per listing (`priceEUR`, signed
  `commerce.listing.publish`) or per build quote (`total_price_cents`), stored as
  the variant's only price. Region `automatic_taxes: false`; no tax module use;
  build checkout refuses any non-zero tax line.
- Checkout flow (GUI `lib/market/client.ts`): cart with addresses (billing =
  business details, #961) → line added → `POST /market/store/payment`
  (`createMarketPaymentSession`, which reads `cart.total` and opens the
  PaymentIntent on the seller's account) → Stripe confirm → signed
  `commerce.order.authorize` (`checkoutOperationParams`: cart, purchase,
  business, items with `unit_price`) → `completeCartWorkflow` validate hook
  (`workflows/hooks/interfacer-checkout.ts`) → capture.
- Cart metadata is editable by the client (`POST /store/carts/:id`): it may
  carry copies, never authority (as `interfacer_settlement` today: a frozen
  copy compared with the server's recomputation).
- Medusa 2.10.3: a line item with `is_custom_price: true` keeps its
  `unit_price` through `refreshCartItemsWorkflow`; `updateLineItemInCartWorkflow`
  sets it when `update.unit_price` is given. The store API does not let a client
  set `unit_price`.
- Signed seller operations from the GUI use `ownerSigned(url, op, params)`: a new
  op needs no client SDK release.

## Decided

- One VAT rate per seller (user, 2026-12-21).
- Commission: unchanged, a percentage of what the buyer pays (net under
  reverse charge, gross otherwise). No fee code or terms change (user,
  2026-12-21).
- Own rule in Medusa, no Stripe Tax (user, 2026-12-21, see Approaches).
- Calls made by the designer, stated to the user: the treatment also applies
  with the test payment provider; goods need shipping country = buyer's VAT
  country; builds are goods, services are services; the seller's own VAT
  number must be VIES-valid; private buyers see the VAT row; all signed params
  carry `vat`.

## Approaches

1. **Own rule in Medusa, net price as a custom line price** (chosen). Medusa
   totals stay "what is charged"; the VAT breakdown is computed by our code and
   recorded. Small, consistent with the existing guards, refunds keep working on
   paid amounts. Medusa's own `tax_total` stays 0 (reports come from our
   record).
2. **Medusa tax module + custom tax provider, tax-inclusive prices.** Native tax
   lines, but with tax-inclusive prices a 0% rate does not lower the total, so
   reverse charge would still need a price change; plus tax regions for every
   country, automatic taxes, and loosening the build guards. More moving parts
   for the same result.
3. **Stripe Tax on each seller's account** (Tax Calculations API with
   `Stripe-Account`). Correct rates everywhere and reports, but reverse charge
   is applied on the number's format alone (no VIES), costs per transaction,
   each seller must enable it, and does not do Italian e-invoicing. Revisit for
   OSS / B2C destination rates.

## Design

### Seller tax profile (Medusa)

- New model `interfacer_seller_tax_profile`: `person_id` (unique),
  `vat_registered` (bool), `vat_number` (canonical, nullable), `vat_country`
  (VAT prefix, nullable), `vat_rate_bps` (int, nullable: 1–2700),
  `vies_valid` (bool, nullable), `vies_checked_at`, `signed_at`, the stored
  signed envelope (audit trail), timestamps. Changes create a new row version or
  keep the previous values in a history table: every change is traceable.
- Signed op `commerce.seller.tax_profile` with params
  `{ vat_registered, vat_number, vat_rate_bps }` at
  `POST /market/store/seller/tax-profile`; `GET` returns the current profile.
- Validation: if registered, `vat_number` must pass `vatProblem` (country =
  its own prefix) and rate must be an integer number of basis points in
  1..2700. VIES is called best-effort; its result is stored but does not block
  saving (the seller is responsible for their own number).
- Independent of the Stripe seller account (also works with the test provider).

### VIES client (Medusa)

- `vies.ts`: REST `check-vat-number` (EU Commission), timeout ~5 s, with the
  seller's VAT number as requester so the answer carries a consultation number
  (`requestIdentifier`) for the seller. Verify the request schema against the
  official Swagger file before coding.
- The seller's own number is checked too (at profile save and, if older than
  24 h, at checkout). If VIES rejects the seller's number (also as requester)
  or does not answer, the treatment is `vat_included` with the reason recorded:
  no retry without a requester.
- Results stored in a model `interfacer_vat_check` (buyer VAT, requester VAT,
  valid, request identifier, checked_at, raw status); a valid result is reused
  for 24 h; errors are not cached beyond a short retry window.
- Disabled by setting (`INTERFACER_VIES=off`) for tests and local dev, with a
  test double.

### Treatment (pure function)

`vatTreatment({ profile, business, vatCheck, gross_unit_cents, quantity })` →
`{ kind: "none" | "vat_included" | "reverse_charge", rate_bps?, seller_vat?,
buyer_vat?, vies?: { valid, request_identifier, checked_at } | { unavailable: true },
unit_gross_cents, unit_net_cents, unit_vat_cents, net_cents, vat_cents,
gross_cents, charged_cents }`.

- Net per unit = `round(gross × 10000 / (10000 + rate_bps))` cents; VAT =
  gross − net per unit; totals = per unit × quantity.
- `reverse_charge` charges `net`; the others charge `gross`.
- Reverse charge also requires the buyer's VAT country ≠ seller's VAT country;
  both must be EU prefixes (XI counts as EU for goods only: treat XI as not
  eligible in this first version — keep it simple and safe, charge VAT).
- Inputs also include the item kind (goods / service) and the shipping
  country; the summary records the reason when a business buyer of a
  registered seller does not get reverse charge (`same_country`,
  `shipping_country`, `buyer_vies_invalid`, `seller_vies_invalid`,
  `vies_unavailable`, `xi`).

### Checkout (Medusa)

- A new storefront route `POST /market/store/vat { cartId }` (buyer's cart,
  authenticated customer) applies the treatment and returns the summary. The
  GUI calls it in both payment modes (Stripe and the test provider) once the
  cart has its line and addresses, before paying.
  `createMarketPaymentSession` calls the same function again (idempotent), so
  a Stripe total is never read before the treatment is applied.
- The function, `applyVatTreatment(cartId)`: load the seller
  (`evidenceSeller`), the profile, the business buyer, run VIES if needed, and
  compute the treatment. Then set the line price:
  - `reverse_charge`: `updateLineItemInCartWorkflow` with `unit_price = net`
    (custom price).
  - otherwise: if the line has a custom price, reset it to the variant's
    price (`is_custom_price: false`, then refresh).
  - Freeze a copy of the treatment in `cart.metadata.interfacer_vat`.
  - The route returns the treatment summary with `amount_cents` (for the GUI).
- `checkoutOperationParams` adds `vat` (the treatment summary) to the signed
  params; the buyer signs net/VAT/gross and the kind.
- The validate hook recomputes the treatment from the profile, the stored VIES
  record and the variant price, and refuses (`interfacer_vat_treatment_changed`)
  unless it equals the frozen copy and every line's `unit_price` equals the
  treatment's charged unit price. Build checks compare against the treatment's
  charged amount instead of the quote's gross.
- The order keeps the frozen treatment (order metadata copied from the cart);
  the seller route (`/market/store/seller`) returns it with the buyer details.

### GUI

- Checkout: call `/market/store/vat` after the cart is filled, in both modes;
  show the summary before the buyer pays.
- Seller tax profile form (next to payouts onboarding on the selling page):
  "I'm VAT-registered" switch, VAT number, rate (preset list of the country's
  standard and reduced rates, plus other), signed with `ownerSigned`.
- Checkout summary: for `vat_included`, a "of which VAT x%" row; for
  `reverse_charge`, net total and a note "Reverse charge: VAT to be accounted
  for by the buyer"; when VIES was unavailable or invalid for a business
  buyer of a registered seller, a short note explaining why VAT is charged.
- Seller order page: treatment, rate, net/VAT/gross, VIES consultation number
  and date, and the invoice wording (EN + the seller's language: e.g. IT
  "Operazione non imponibile art. 41 DL 331/1993" for goods, "Inversione
  contabile" for services). The wording is guidance, pending #942.
- i18n it/de/fr/en.

### Tests

- Unit: `vatTreatment` (all kinds, rounding, quantity, same country, XI, VIES
  unavailable), profile validation, VIES client parsing (recorded responses).
- Integration (existing Medusa test style): payment session sets the net
  price under reverse charge and resets it when the buyer removes the VAT
  number; validate hook refuses a changed profile/price/treatment; build
  checkout with reverse charge.
- GUI: `test:market` unit tests for the summary and profile form helpers;
  Playwright screenshots against a mocked market.

## Left to the builder

- Exact model/migration shape and the history mechanism.
- Where exactly in the seller page the form sits; rate preset table content.
- Error reason names beyond those listed.
- Whether `interfacer_vat` is also mirrored to the Zenflows sale event (not
  required now).
