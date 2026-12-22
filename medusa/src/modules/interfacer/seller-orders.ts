// What a seller's order list reads of each Medusa order. The addresses are
// asked for field by field and the quantity through the line's detail: in a
// paginated order query Medusa 2.10 drops `shipping_address.*` and
// `billing_address.*`, and `items.quantity` alone comes back empty.
const ADDRESS = ["first_name", "last_name", "company", "address_1", "postal_code", "city", "country_code", "phone",
  "metadata"]

export const SELLER_ORDER_FIELDS = [
  "id", "status", "created_at", "metadata", "summary.*",
  "items.variant_id", "items.quantity", "items.detail.quantity",
  "payment_collections.payments.captured_at", "payment_collections.payments.canceled_at",
  "payment_collections.payments.provider_id",
  ...ADDRESS.map(f => "shipping_address." + f), ...ADDRESS.map(f => "billing_address." + f),
]
