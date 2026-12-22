#!/usr/bin/env python3
"""Multi-unit stock listing: the seller sets how many units are on sale (signed,
idempotent), restocks and withdraws unsold units without touching reserved ones;
a buyer buys k units in one line; concurrent checkouts cannot oversell; the
delivery hands over and records exactly k units. Real HTTP, real signatures."""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from importlib import import_module
from urllib.parse import urlencode

p2 = import_module("p2-probe")
signer = import_module("signed-requests")
serve = import_module("server-lifecycle").serve
INTRUDER = "01JTESTPERSON00000000000099"


def level(item_id):
    return p2.sql(f"SELECT stocked_quantity || '|' || reserved_quantity FROM inventory_level "
                  f"WHERE inventory_item_id='{item_id}' AND deleted_at IS NULL")


def listing(context, tag):
    resource = json.loads((p2.root / "docs/fixtures/economic-resource.json").read_text())
    dpp = json.loads((p2.root / "docs/fixtures/dpp.json").read_text())
    resource["id"] += f"-stock-{tag}-" + p2.run
    dpp["ProductID"] = resource["id"]
    dpp["ID"] += f"-stock-{tag}-" + p2.run
    created = p2.post("/dev/interfacer/listings", {"resource": resource, "dpp": dpp,
                      "actingPersonId": resource["primaryAccountable"]["id"]}, expected=201)
    lid = created["binding"]["id"]
    p2.post(f"/dev/interfacer/listings/{lid}/publish", {"priceEUR": 19.95})
    return lid, created["variant_id"], created["binding"]


def stock(lid, body, expected=200):
    return p2.post(f"/dev/interfacer/listings/{lid}/stock", body, expected=expected)


def store_available(context, product_id):
    query = urlencode({"region_id": context["region_id"], "id[]": product_id,
                       "fields": "id,variants.id,variants.manage_inventory,variants.inventory_quantity"})
    body, _ = p2.curl("/store/products?" + query, *p2.key)
    return body["products"][0]["variants"][0]["inventory_quantity"]


def checks():
    context = p2.post("/dev/interfacer/commerce")
    p2.key[:] = ["-H", "x-publishable-api-key: " + context["publishable_key"]]

    # Before checkout setup there is no inventory level to set.
    early, _, _ = listing(context, "early")
    assert stock(early, {"available": 2}, expected=409)["reason"] == "checkout_setup_required"

    lid, variant, binding = listing(context, "main")
    setup = p2.post(f"/dev/interfacer/listings/{lid}/checkout")
    item = setup["inventory_item_id"]
    assert level(item) == "1|0"
    for bad in [{"available": -1}, {"available": 1.5}, {"available": "3"}, {"available": 10001},
                {"available": 3, "priceEUR": 1}, {}]:
        stock(lid, bad, expected=400)
    assert level(item) == "1|0"
    # Unsigned, and signed by someone who is not the seller: refused, unchanged.
    body, code = p2.curl(f"/dev/interfacer/listings/{lid}/stock", "-H", "Content-Type: application/json",
                         "-X", "POST", "--data", json.dumps({"available": 5}), expected=None, auto_sign=False)
    assert code == 400 and body["message"] == "authorization_denied", body
    signer.seed_person(INTRUDER)
    forged = signer.header(signer.sign("commerce.listing.stock", {"listing_id": lid, "available": 5}, INTRUDER))
    body, code = p2.curl(f"/dev/interfacer/listings/{lid}/stock", *forged, "-H", "Content-Type: application/json",
                         "-X", "POST", "--data", json.dumps({"available": 5}), expected=None, auto_sign=False)
    assert code == 400 and body["message"] == "authorization_denied", body
    assert level(item) == "1|0"
    p2.note("PASS STOCK GUARDS: setup required first; whole numbers 0..10000 only; unsigned and non-seller signatures refused.")

    first = stock(lid, {"available": 3})
    assert (first["stocked"], first["reserved"], first["available"], first["changed"]) == (3, 0, 3, True)
    again = stock(lid, {"available": 3})
    assert (again["stocked"], again["available"], again["changed"]) == (3, 3, False)
    assert level(item) == "3|0"
    assert store_available(context, binding["medusa_product_id"]) == 3
    # Checkout setup retried after a restock never resets the quantity.
    p2.post(f"/dev/interfacer/listings/{lid}/checkout")
    assert level(item) == "3|0"
    p2.note("PASS SET AVAILABLE: 3 units on sale; a retry changes nothing; Store API shows 3; setup retry keeps 3.")

    buyer, buyer_auth = p2.register("stock-buyer")
    p2.post("/dev/interfacer/identity", {"customerId": buyer["id"], "personId": "stock-person-" + p2.run})
    fields = "id,customer_id,total,items.id,items.quantity,items.unit_price"

    def cart(quantity, expected=200):
        cid = p2.post("/store/carts?" + urlencode({"fields": fields}), {
            "region_id": context["region_id"], "sales_channel_id": context["sales_channel_id"],
            "email": buyer["email"], "shipping_address": {"first_name": "Local", "last_name": "Test",
            "address_1": "Teststrasse 1", "city": "Berlin", "postal_code": "10115", "country_code": "de"},
        }, auth=buyer_auth)["cart"]["id"]
        p2.post(f"/store/carts/{cid}/customer", auth=buyer_auth)
        added = p2.post(f"/store/carts/{cid}/line-items?" + urlencode({"fields": fields}),
                        {"variant_id": variant, "quantity": quantity}, auth=buyer_auth, expected=expected)
        if expected != 200:
            return None
        assert added["cart"]["items"][0]["quantity"] == quantity
        collection = p2.post("/store/payment-collections", {"cart_id": cid}, auth=buyer_auth)["payment_collection"]
        p2.post(f"/store/payment-collections/{collection['id']}/payment-sessions",
                {"provider_id": setup["payment_provider_id"]}, auth=buyer_auth)
        return cid

    assert cart(4, expected=400) is None
    p2.note("PASS MORE THAN AVAILABLE: a line of 4 units with 3 on sale is refused by Medusa's inventory.")

    complete_fields = "+items.quantity,+items.unit_price,+metadata"
    def complete(cid):
        return p2.curl(f"/store/carts/{cid}/complete?" + urlencode({"fields": complete_fields}), *p2.key,
                       *buyer_auth, "-X", "POST", expected=None)
    carts = [cart(2), cart(2)]
    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(complete, carts))
    wins = [body for body, code in outcomes if code == 200 and body.get("type") == "order"]
    assert len(wins) == 1 and sorted(code for _, code in outcomes) == [200, 400], outcomes
    loser = next(body for body, code in outcomes if code == 400)
    assert "inventory" in loser["message"].lower() or "stock" in loser["message"].lower(), loser
    order = wins[0]["order"]
    line = order["items"][0]
    assert line["quantity"] == 2 and line["unit_price"] == 19.95 and order["total"] == 39.9
    assert level(item) == "3|2"
    assert store_available(context, binding["medusa_product_id"]) == 1
    p2.note(f"PASS BUY 2 OF 3, NO OVERSELL: two concurrent 2-unit checkouts => one order ({order['id']}, EUR 39.90), "
            "one inventory refusal; stocked=3 reserved=2; Store API shows 1.")

    withdrawn = stock(lid, {"available": 0})
    assert (withdrawn["stocked"], withdrawn["reserved"], withdrawn["available"]) == (2, 2, 0)
    assert level(item) == "2|2" and store_available(context, binding["medusa_product_id"]) == 0
    assert cart(1, expected=400) is None
    restocked = stock(lid, {"available": 4})
    assert (restocked["stocked"], restocked["reserved"], restocked["available"]) == (6, 2, 4)
    assert level(item) == "6|2" and store_available(context, binding["medusa_product_id"]) == 4
    p2.note("PASS WITHDRAW + RESTOCK: available 0 keeps the 2 reserved units (stocked=2); available 4 => stocked=6 reserved=2.")

    # A single line per listing: two lines of the same listing are one purchase of 2.
    second = cart(1)
    p2.post(f"/store/carts/{second}/line-items", {"variant_id": variant, "quantity": 1,
            "metadata": {"split": "line"}}, auth=buyer_auth, expected=None)
    lines = json.loads(p2.sql(f"SELECT coalesce(json_agg(quantity), '[]') FROM cart_line_item "
                              f"WHERE cart_id='{second}' AND deleted_at IS NULL"))
    if len(lines) > 1:
        refused, code = complete(second)
        assert code == 400 and refused["message"] == "interfacer_single_line_per_listing_required", refused
        p2.note("PASS ONE LINE PER LISTING: two lines of the same listing refused at checkout.")
    else:
        p2.note(f"PASS ONE LINE PER LISTING: Medusa merged the second add into one line ({lines}).")

    path = f"/dev/interfacer/orders/{order['id']}/deliver"
    delivered = p2.post(path, expected=201)
    receipt = delivered["receipt"]
    assert receipt["quantity"] == 2 and receipt["action"] == "transfer"
    assert receipt["resource_id"] == binding["catalog_resource_id"]
    assert p2.post(path) == {"created": False, "receipt": receipt}
    detail = p2.sql(f"SELECT d.delivered_quantity FROM order_item d JOIN order_line_item l ON l.id = d.item_id "
                    f"WHERE l.id = '{line['id']}' AND d.deleted_at IS NULL ORDER BY d.version DESC LIMIT 1")
    assert int(float(detail)) == 2, detail
    assert level(item) == "4|0" and store_available(context, binding["medusa_product_id"]) == 4
    p2.note("PASS DELIVER 2: one fulfillment of 2 units, delivered_quantity=2, receipt transfer quantity=2; "
            "stock 6|2 -> 4|0 (the 4 still on sale untouched); retry returns the same receipt.")


try:
    command = ["./node_modules/.bin/medusa", "develop", "--host", "127.0.0.1", "--port", "9000", "--no-types"]
    serve(command, os.environ.copy(), "stock-server.log", checks, cwd=p2.root / "medusa")
    p2.note("ALL STOCK CHECKS PASSED; server session stopped via per-PID signals.")
finally:
    (p2.root / ".tmp/stock-transcript.md").write_text("\n".join(p2.transcript))
