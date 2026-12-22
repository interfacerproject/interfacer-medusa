# Payments and after-sale (release 4ku.1 / 4ku.2)

Real payments through **Stripe Connect direct charges**: the buyer pays the
**seller directly**, on the seller's own Stripe account, and Interfacer's
**commission** is deducted by Stripe as an application fee. Plus the
after-sale services: **cancellations, returns and refunds**. Beads:
`interfacer-gui-4ku.1`, `interfacer-gui-4ku.2`.

Without `STRIPE_SECRET_KEY` nothing changes: the marketplace keeps Medusa's
system (test) provider, as in the pilot. After-sale requests, cancellations
and refunds work in both modes.

## The money model (owner decision, 2026-11-26)

```
buyer ──card──▶ seller's own Stripe account ──payout──▶ seller's bank
                        │
                        └── application fee (commission) ──▶ Interfacer's Stripe account
```

- **The seller is the merchant of record.** Each seller or maker opens a
  **Standard** Stripe account (their own, full account) on Stripe's hosted
  onboarding; identity, bank account and tax details never pass through
  Interfacer. They see their sales, refunds, disputes and payouts in their own
  Stripe dashboard, pay Stripe's processing fees and handle disputes.
  The account is created through **Accounts v2** (`POST /v2/core/accounts`:
  full dashboard, Stripe collects the requirements, fees and losses on the
  seller, merchant configuration): Stripe refuses v1 account creation for new
  Connect platforms. It is then read, linked and charged with the v1 API.
- **Commission.** `INTERFACER_PLATFORM_FEE_BPS` (basis points, 800 = 8 %)
  plus an optional `INTERFACER_PLATFORM_FEE_FIXED_CENTS`, rounded to the cent,
  never above the price. It is the PaymentIntent's `application_fee_amount`:
  Stripe moves it to Interfacer when the payment is captured. Sellers **sign**
  the terms in force (`commerce.payouts.onboard`, with `terms_version`);
  checkout **freezes** them on the order (`order.metadata.interfacer_settlement`).
  A later change never touches an existing order; sellers sign again before
  they can sell.
- **When the buyer is charged.** The payment is **authorized** at checkout.
  - **Products: captured at the signed delivery.** Until then nothing is
    charged; a cancellation only releases the authorization. Stripe releases
    an uncaptured authorization after **7 days**: an order not delivered by
    then is canceled automatically and its unit is for sale again. The seller
    sees the "deliver by" date.
  - **Builds and services sold on their own: captured as soon as the order
    exists** (production, or the day booked, may be further away than an
    authorization lasts). A cancellation before the milestone refunds them in
    full.
- **Refunds give the commission back** in proportion (`refund_application_fee`):
  a full refund returns all of it, a 5.00 refund on a 19.95 sale 0.40 of the
  1.60. The refund is made on the seller's account (their balance pays it).

### Guarantees (and where they are enforced)

| Guarantee | Where |
|---|---|
| The buyer is never asked to pay a seller who cannot be paid (no account, onboarding unfinished, terms not signed) | `/market/store/payment`, the pre-payment check in `/market/store/prepare`, the build acceptance; again at completion (`checkoutSettlement`) |
| The seller's account and the commission are computed by the server, never by the client | sessions for `pp_stripe_stripe` only via `/market/store/payment`; the native `POST /store/payment-collections/:id/payment-sessions` refuses that provider (`use_market_payment_route`); the provider refuses a session without the marketplace's terms |
| The cart is completed only with an authorized PaymentIntent on **that** seller's account, for **that** total and **that** commission, manual capture | checkout middleware `verifyStripePayment` (also avoids the Medusa 2.10.3 reservation leak, [interfacer-medusa#5](https://github.com/interfacerproject/interfacer-medusa/issues/5)) |
| With Stripe on, an order cannot be completed with the test provider | the same check; completion hook `requireMarketPaymentSessions`; the region only offers `pp_stripe_stripe` |
| A product is charged only when the seller signs its delivery; never while a cancellation request waits | `assertMilestoneAllowed` captures under the order's settlement lock |
| A build is produced only once paid | `produceBuild` requires the captured payment |

## After-sale services

Every step is a signed operation of the person who takes it; Medusa checks
that person is the order's buyer or seller.

| Step | Who | Signed op and params | Effect |
|---|---|---|---|
| Ask to cancel | buyer | `commerce.order.case.open` `{order_id, kind: "cancellation", reason}` | only before the milestone; the seller must answer before delivering (`aftersale_cancellation_pending`) |
| Ask to return | buyer | same, `kind: "return"` | only after the milestone, within `INTERFACER_RETURN_WINDOW_DAYS` (default 14); never for a service sold on its own (`return_not_for_services`): the seller can still refund it |
| Withdraw | buyer | `commerce.order.case.withdraw` `{order_id, case_id}` | while requested (or an accepted return) |
| Accept / decline | seller | `commerce.order.case.respond` `{order_id, case_id, decision, note}` | declining needs a note. **Accepting a cancellation cancels the order natively** (the unit is for sale again): a product's authorization is released (nothing was charged), a build or a service is refunded in full |
| Item received back | seller | `commerce.order.case.returned` `{order_id, case_id, refund_cents, note}` | the physical-return fact (`returned_at`) and the refund; a partial refund needs a note |
| Refund | seller | `commerce.order.refund` `{order_id, amount_cents, reason}` | a goodwill/partial refund of a charged order |

One open case per order (database constraint). Refunds are native Medusa
refunds (a refund credit line, then `refundPaymentWorkflow`, which refunds on
the seller's Stripe account), tagged `interfacer:<refund id>` so an interrupted
refund is resumed, never repeated. The physical return and the financial
refund stay separate rows, as `interfacer-gui-4ku.2` asks.

## API

All under `/market`, through the GUI proxy. Reads need the person's Medusa
session; writes carry the person's signature (the body is the signed params).

| Route | |
|---|---|
| `GET /market/store/config` | adds `payments: {provider, provider_id, publishable_key, live, terms, return_window_days, charges: "direct", capture, authorization_days}` |
| `POST /market/store/payment` `{cartId}` | the buyer's session: `{client_secret, stripe_account, amount_cents, vat}`; Stripe.js is initialized with `stripe_account` |
| `POST /market/store/vat` `{cartId}` | applies the cart's VAT treatment (see below) and returns `{vat, amount_cents}`; any provider |
| `GET`/`POST /market/store/seller/tax-profile` | the seller's VAT profile; `POST` = `commerce.seller.tax_profile` `{vat_registered, vat_number, vat_rate_bps}` |
| `POST /market/store/capture` | the buyer's signed capture step: builds and services are captured, products answer `{captured: false, capture_at: "delivery"}` |
| `GET /market/store/payouts` | the seller's account status (live from Stripe), the terms in force and signed, `dashboard_url` |
| `POST /market/store/payouts/onboard` | `commerce.payouts.onboard`: creates the Standard account once, returns a fresh onboarding link until it can take payments |
| `GET /market/orders/:id/aftersale` | cases, refunds, `captured`, what the caller may do now |
| `POST /market/orders/:id/cases` and `…/cases/:case/{withdraw,respond,returned}` | the steps above |
| `POST /market/orders/:id/refunds` | seller refund |
| `GET /market/store/seller` | each order has `vat` (the treatment, or null for older orders) and `total_eur` = what the buyer paid; also `paid`, `capture_by` (products), `refunded_eur` (refunds done) and `open_case`; plus `cases` |
| `POST /hooks/payment/stripe_stripe` | Medusa's payment webhook (a **Connect** endpoint); in a pilot only via the GUI relay `/api/market-hooks/stripe` |

## VAT and reverse charge (gui #1008)

The seller is the merchant of record: Interfacer computes the amount, records
why, and shows the seller what to write on their invoice. Design:
`docs/superpowers/specs/2026-12-21-reverse-charge-design.md`.

- A seller signs a tax profile (append-only, the latest is in force): not
  VAT-registered, or registered with an EU VAT number and **one rate** their
  prices include (1–2700 bps). Their number is checked on VIES when they sign.
- Every marketplace cart gets a treatment (`cart.metadata.interfacer_vat`,
  copied to the order), applied by `/market/store/vat`, by the payment route
  and before the buyer signs:
  - `none`: the seller is not registered;
  - `vat_included`: the price includes VAT at the seller's rate (private
    buyers, and business buyers who do not qualify: `reason` says why —
    `same_country`, `xi`, `shipping_country`, `vies_unavailable`,
    `seller_vies_invalid`, `buyer_vies_invalid`);
  - `reverse_charge`: an EU business in another EU country, goods shipped to
    that country, both numbers valid on VIES (asked as the seller, so the
    answer has a consultation number): the line becomes the **net** price.
- VIES never blocks a purchase (no answer ⇒ the gross price). Definite answers
  are reused for 24 h (`interfacer_vat_check`); a reverse charge completes on
  answers at most 8 days old (24 h + the 7-day authorization), else it is
  asked again.
- A new price also updates the cart's payment collection, so a payment opened
  for the old amount is replaced by one for the new amount.
- A build is produced at the price its treatment charged: the quote, or its
  net under reverse charge.
- The buyer signs the treatment (`vat` in `commerce.order.authorize`);
  completion recomputes it from the profile, the named VIES checks and the
  current prices and refuses any difference (`interfacer_vat_treatment_changed`).
  A cart with no treatment (never asked for one, or opened before it existed)
  completes only for a seller without VAT; otherwise
  `interfacer_vat_treatment_required`.
- The commission is unchanged: a percentage of what the buyer pays.

## Configuration

| Variable | |
|---|---|
| `STRIPE_SECRET_KEY` | the platform's key; turns real payments on. `sk_test_…` (or a restricted key). In a pilot, a live key also needs `INTERFACER_LIVE_PAYMENTS=true` |
| `STRIPE_PUBLISHABLE_KEY` | the platform's `pk_test_…`/`pk_live_…`, same mode as the secret key; sent to browsers |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` of the Connect webhook endpoint below |
| `INTERFACER_GUI_URL` | the GUI's public URL; Stripe sends sellers back to `/market/selling` |
| `INTERFACER_PLATFORM_FEE_BPS`, `INTERFACER_PLATFORM_FEE_FIXED_CENTS` | the commission (0–5000 bps, 0–10000 cents) |
| `INTERFACER_SELLER_TERMS_VERSION` | bump it whenever the commission or terms change: sellers sign again |
| `INTERFACER_RETURN_WINDOW_DAYS` | days after the milestone a return may be asked (0–90, default 14) |
| `STRIPE_API_BASE` | tests only (the local Stripe stand-in); refused in production |
| `INTERFACER_VIES` | `off` disables VIES checks (no reverse charge then); default on |
| `INTERFACER_VIES_URL` | VIES REST base URL; default `https://ec.europa.eu/taxation_customs/vies/rest-api` (tests: the stand-in) |

Medusa refuses to start with a half-configured Stripe (`payment_config_invalid: …`).

### Stripe dashboard, once

1. Connect → set up the platform for **Standard** accounts, in the countries
   the marketplace serves (AT, BE, DE, DK, ES, FI, FR, GR, IE, IT, NL, PL, PT, SE).
2. Branding (name, icon, colour) for the onboarding pages.
3. Developers → Webhooks → a **Connect** endpoint ("events on connected
   accounts") `https://<gui>/api/market-hooks/stripe`, events
   `payment_intent.amount_capturable_updated`, `payment_intent.succeeded`,
   `payment_intent.payment_failed`, `payment_intent.canceled`. Its signing
   secret is `STRIPE_WEBHOOK_SECRET`.
4. Payment methods: the Payment Element shows those the seller's account has
   enabled that support **manual capture** (cards and wallets; not SEPA debit).

## Operating it

- `docker compose exec medusa interfacer-medusa exec ./src/scripts/money-report.js`
  runs the money step once (finish interrupted refunds, cancel product orders
  whose authorization lapsed) and lists pending refunds and open cases. The
  scheduled job `interfacer-money` does the same every 5 minutes.
- Fees collected: Stripe dashboard → Connect → Collected fees.
- A seller who stays "to finish": Stripe still wants details
  (`requirements_due` in `GET /market/store/payouts`); they continue from
  *Selling → Getting paid*.
- Disputes (chargebacks) go to the seller's Stripe account; the application
  fee is not returned automatically on a dispute.

## Verification

- `npm run test:unit` (Medusa): commission arithmetic, configuration checks,
  case lifecycle, the direct-charge provider (intent on the seller's account
  with the fee, capture/cancel/refund on that account, refund gives the fee
  back, amounts as BigNumbers), the pre-completion check (amount, fee, account,
  capture method, status).
- `npm run test:payments`: **a real Medusa on a real Postgres** with Stripe
  replaced by `scripts/stripe-stub.cjs` (Stripe's HTTP API, encoding,
  `Stripe-Account` scoping, idempotency, application fees and their
  proportional refund). It drives: refusal before onboarding; a client-made
  Stripe session refused; onboarding of a Standard account with signed terms;
  an unconfirmed payment refused before any reservation; authorization on the
  seller's account with the 1.60 fee; nothing charged until delivery, then
  19.95 charged and 1.60 to Interfacer; return → full refund with the fee
  back; cancellation before delivery releases the authorization and frees the
  unit; a partial refund returns 0.40 of the fee; a build charged at order;
  a lapsed authorization cancels the order. At the end Interfacer keeps exactly
  the commission on what was not refunded and the sellers' balances match.
  Then VAT (gui #1008): the seller signs a profile; a private buyer pays 19.95
  with 3.60 VAT shown (a forged treatment changes nothing); a German business
  with goods shipped to Germany pays 16.35 (fee 1.31) with a VIES consultation
  number; turning private restores 19.95; a changed shipping country or seller
  rate after signing is refused; shipping to Italy charges VAT; VIES down
  charges VAT and the order completes; a buyer who turns private after
  opening a business payment gets a new payment for 19.95; a build for an
  Italian business from a German maker is charged its net (15.97) and
  produced. `PROBE_PORT` runs it when 9000 is busy.
  Docker by default; `PAYMENTS_PROBE_DB=external DATABASE_URL=…` uses an
  existing empty Postgres.
- GUI: `pnpm run test:market` (prepare → pay → capture at delivery, resume
  after a bank redirect, refused payment, after-sale signing; webhook relay).

**Not verified here:** a run against Stripe's real test mode (needs keys) and
the GUI in a browser with Stripe.js (needs a publishable key and a running
Zenflows). Do both on staging before turning real money on.

## Not in this slice (follow-ups)

- **Zenflows record of a return.** The returned item's transfer back to the
  seller is a fact signed by the seller in Medusa (`returned_at`), not yet a
  ValueFlows event: the buyer is the resource's custodian and would have to
  sign it with enforced authz.
- **Partial fulfillment** (a build lot delivered in parts).
- **Disputes**: an escalation path when a seller does not answer a request;
  the operator sees open cases in the money report (operator UI `4ku.8`).
- **Buyer confirmation of receipt** (`4ku.3`).
- Linking an **existing** Stripe account (OAuth) instead of opening a new one.
- Invoices and VAT: each seller invoices their own sales; Interfacer invoices
  its commission to sellers.
