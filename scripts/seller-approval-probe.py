#!/usr/bin/env python3
"""Sellers need an administrator's approval, through a REAL Medusa on a REAL
Postgres (the payments probe's harness, fixture identities, Stripe stand-in).
Database: as scripts/payments-probe.py."""
import importlib.util
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("payments_probe", ROOT / "scripts/payments-probe.py")
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
c, signed, refused, SELLER = p.c, p.signed, p.refused, p.SELLER
ADMIN = "seller-approval-admin"
REQUEST, DECIDE = "commerce.seller.approval.request", "commerce.seller.approval.decide"
MINE, ALL = "/market/store/seller/approval", "/market/store/seller-approvals"


def decide(revision, decision, reason="", by=ADMIN):
    return signed(ALL, {"person_id": SELLER, "revision": revision, "decision": decision, "reason": reason}, DECIDE, by)["approval"]


def run(env):
    subprocess.run(["node", "scripts/sign.cjs", "--seed-person", ADMIN], cwd=ROOT, env=env, check=True)
    onboard = lambda: signed("/market/store/payouts/onboard", {"country": "IT", **p.TERMS}, "commerce.payouts.onboard", SELLER)

    print("1. nobody asked yet: the seller cannot put anything on sale", flush=True)
    refused(c.bootstrap, "seller_not_approved")
    refused(onboard, "seller_not_approved")
    refused(lambda: decide(1, "approve"), "seller_approval_not_requested")

    print("2. they ask; asking twice is one request; only an administrator answers", flush=True)
    first = signed(MINE, {"message": "I make lamps"}, REQUEST, SELLER)
    assert first["created"] and first["status"] == "pending" and first["admins"] == [ADMIN], first
    assert not signed(MINE, {"message": "again"}, REQUEST, SELLER)["created"]
    refused(c.bootstrap, "seller_not_approved")
    refused(lambda: decide(1, "approve", by=SELLER), "seller_admin_required")
    refused(lambda: c.request(ALL, {"person_id": SELLER, "revision": 1, "decision": "approve", "reason": ""}), "invalid_seller_approval")
    # Signed by someone else than the envelope says it is for: another operation.
    refused(lambda: signed(ALL, {"person_id": SELLER, "revision": 1, "decision": "approve", "reason": ""}, REQUEST, ADMIN), "authorization_denied")

    print("3. turned down with a reason, asks again, approved: sells", flush=True)
    refused(lambda: decide(1, "reject"), "seller_reject_reason_required")
    assert decide(1, "reject", "Tell us more")["status"] == "rejected"
    refused(lambda: decide(1, "approve"), "seller_approval_changed")  # a stale screen
    refused(onboard, "seller_not_approved")
    assert signed(MINE, {"message": "Lamps from recycled PETG"}, REQUEST, SELLER)["created"]
    assert decide(3, "approve")["revision"] == 4
    account = onboard()["account_id"]
    p.stub(f"/__test/accounts/{account}/complete", {})
    onboard()
    scene = c.bootstrap()
    unit1, unit2, _ = scene["products"]
    buyer = p.StripeBuyer(scene)
    order, _ = buyer.buy(unit1)

    print("4. sessions: people see their own state; the list is for administrators", flush=True)
    mine = buyer.call(MINE)
    assert mine["status"] == "none" and mine["required"] and mine["is_admin"] is False, mine
    refused(lambda: buyer.call(ALL), "seller_admin_required")
    c.request(MINE, expected=401)
    c.request(ALL, expected=401)

    print("5. suspended: no new checkout, nothing back on sale; can withdraw and hand over paid orders", flush=True)
    cid = buyer.cart()
    buyer.call(f"/store/carts/{cid}/line-items", {"variant_id": unit2["variant_id"], "quantity": 1})
    pi, on = buyer.pay(cid)
    buyer.confirm(pi, on)
    proof = buyer.call("/dev/store/sign", {"action": "checkout", "cartId": cid})["header"]
    decide(4, "reject", "Complaints")
    refused(lambda: buyer.call(f"/store/carts/{cid}/complete", {}, signature=proof), "seller_not_approved")
    refused(lambda: buyer.call("/market/store/payment", {"cartId": cid}), "seller_not_approved")
    assert p.db_reserved(unit2) == 0
    lid = unit2["listing_id"]
    def set_stock(n):
        return c.request(f"/market/listings/{lid}/stock", {"available": n},
                         signature=c.sign("commerce.listing.stock", {"listing_id": lid, "available": n}, SELLER))
    refused(lambda: set_stock(3), "seller_not_approved")
    assert set_stock(0)["available"] == 0
    buyer.signed(f"/market/orders/{order['id']}/deliver", {}, {"action": "deliver", "orderId": order["id"]})
    print("SELLER APPROVAL PROBE PASSED", flush=True)


if __name__ == "__main__":
    os.environ["INTERFACER_SELLER_ADMINS"] = ADMIN
    p.run = run
    p.main()
