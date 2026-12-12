"""Tier 1 backend end-to-end acceptance tests.

Each test runs against a fresh isolated SQLite database and empty secrets directory,
exercising realistic multi-step household workflows across endpoints and helper scripts.
"""
from __future__ import annotations

import importlib.util
import json
import os
import stat
import subprocess
import sys
import tempfile
from datetime import date
from decimal import Decimal
from io import BytesIO
from pathlib import Path

os.environ.setdefault("CLONARCH_DATA_DIR", tempfile.mkdtemp(prefix="clonarch-at-"))

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

import clonarch.main as main

REPO_ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def isolated_household(tmp_path, monkeypatch):
    data_dir = tmp_path / "var"
    data_dir.mkdir(mode=0o700)
    secrets_dir = tmp_path / "secrets"
    secrets_dir.mkdir(mode=0o700)
    db_file = data_dir / "clonarch.sqlite3"

    engine = create_engine(f"sqlite:///{db_file}", connect_args={"check_same_thread": False, "timeout": 20})
    main.configure_sqlite_engine(engine)
    sessions = sessionmaker(engine, expire_on_commit=False)

    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "SessionLocal", sessions)
    monkeypatch.setenv("CLONARCH_SECRETS_DIR", str(secrets_dir))
    monkeypatch.setenv("CLONARCH_DATA_DIR", str(data_dir))
    main.csrf_sessions.clear()

    with TestClient(main.app, base_url="http://192.168.105.10:8787") as client:
        ctx = client.get("/api/v1/context")
        assert ctx.status_code == 200
        headers = {"Origin": "http://192.168.105.10:8787", "X-CSRF-Token": ctx.headers["x-csrf-token"]}
        yield client, headers, sessions, tmp_path


def test_at_monthly_workflow_manual_categorize_rule_suggestion_and_report_reconciliation(isolated_household):
    client, headers, _, _ = isolated_household
    accounts = client.get("/api/v1/accounts").json()["data"]
    card = next(a for a in accounts if a["kind"] == "credit_card")
    checking = next(a for a in accounts if a["kind"] == "checking")
    categories = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}
    groceries_id = categories["Groceries"]
    travel_id = categories["Travel"]

    # Record a realistic month: two uncategorized grocery runs, one exceptional flight,
    # one grocery refund, one paycheck, one interest payment, and one card-payment transfer.
    txs = [
        {"account_id": card["id"], "purchase_date": "2026-08-03", "description": "TRADER JOES #104", "amount_minor": -8500, "kind": "expense", "spend_type": "regular"},
        {"account_id": card["id"], "purchase_date": "2026-08-18", "description": "TRADER JOES #209", "amount_minor": -6500, "kind": "expense", "spend_type": "regular"},
        {"account_id": card["id"], "purchase_date": "2026-08-20", "description": "TRADER JOES #209 RETURN", "amount_minor": 1000, "kind": "refund", "spend_type": "regular"},
        {"account_id": card["id"], "purchase_date": "2026-08-10", "description": "DELTA AIR LINES", "amount_minor": -45000, "kind": "expense", "spend_type": "exceptional", "category_id": travel_id},
        {"account_id": checking["id"], "purchase_date": "2026-08-15", "posted_date": "2026-08-15", "description": "ACME PAYROLL", "amount_minor": 350000, "kind": "income", "spend_type": "regular"},
        {"account_id": checking["id"], "purchase_date": "2026-08-28", "posted_date": "2026-08-28", "description": "SAVINGS INTEREST", "amount_minor": 1250, "kind": "interest", "spend_type": "regular"},
        {"account_id": checking["id"], "purchase_date": "2026-08-25", "description": "CHASE CARD AUTOPAY", "amount_minor": -50000, "kind": "transfer", "spend_type": "regular"},
    ]
    created_ids = []
    for payload in txs:
        res = client.post("/api/v1/transactions", headers=headers, json=payload)
        assert res.status_code == 201, res.text
        created_ids.append(res.json()["data"]["id"])

    # Manually categorize the first Trader Joe's purchase -> enters local rule review queue.
    patch_res = client.patch(
        f"/api/v1/transactions/{created_ids[0]}",
        headers=headers,
        json={"category_id": groceries_id},
    )
    assert patch_res.status_code == 200
    suggestions = client.get("/api/v1/rules/suggestions").json()["data"]
    assert any(s["transaction_id"] == created_ids[0] for s in suggestions)
    tj_suggestion = next(s for s in suggestions if s["transaction_id"] == created_ids[0])
    assert tj_suggestion["suggested_pattern"] == r".*trader\s+joes\s+\#\d+.*"

    # Accept the suggested rule -> auto-applies to the second Trader Joe's purchase & refund!
    create_rule = client.post(
        f"/api/v1/rules/suggestions/{created_ids[0]}/create",
        headers=headers,
        json={
            "name": "Trader Joe's",
            "pattern": tj_suggestion["suggested_pattern"],
            "category_id": groceries_id,
            "spend_type": "regular",
            "kind": None,
        },
    )
    assert create_rule.status_code == 201, create_rule.text
    assert create_rule.json()["data"]["changed"] >= 2

    # Verify monthly report, trends report, and drill-down items all reconcile to the exact cent.
    # Regular spending = 8500 + 6500 - 1000 = 14000; Exceptional = 45000; Total = 59000.
    monthly = client.get("/api/v1/reports/monthly?month=2026-08").json()["data"]["actual"]
    assert monthly["regular_minor"] == 14000
    assert monthly["exceptional_minor"] == 45000
    assert monthly["total_expense_minor"] == 59000
    assert monthly["income_minor"] == 350000
    assert monthly["recorded_surplus_minor"] == 350000 - 59000

    trends = client.get("/api/v1/reports/trends?end_month=2026-08&months=3&basis=actual").json()["data"]
    aug = next(m for m in trends["months"] if m["month"] == "2026-08")
    assert aug["regular_expense_minor"] == 15000
    assert aug["regular_refund_minor"] == 1000
    assert aug["exceptional_expense_minor"] == 45000
    assert aug["income_minor"] == 350000
    assert aug["interest_minor"] == 1250
    assert aug["transfer_out_minor"] == 50000

    groc_items = client.get(
        f"/api/v1/reports/trends/items?month=2026-08&category_id={groceries_id}&basis=actual&regular=true&exceptional=true&refunds=true"
    ).json()["data"]
    assert groc_items["total"] == 3
    assert groc_items["total_contribution_minor"] == 14000

    groc_no_refunds = client.get(
        f"/api/v1/reports/trends/items?month=2026-08&category_id={groceries_id}&basis=actual&regular=true&exceptional=true&refunds=false"
    ).json()["data"]
    assert groc_no_refunds["total"] == 2
    assert groc_no_refunds["total_contribution_minor"] == 15000


def test_at_annual_bill_and_refund_allocation_lifecycle_across_year_boundary(isolated_household):
    client, headers, _, _ = isolated_household
    card = next(a for a in client.get("/api/v1/accounts").json()["data"] if a["kind"] == "credit_card")
    categories = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}
    insurance_id = next(iter(categories.values()))

    # Create a $1,000.00 annual bill in Nov 2026 and a $100.00 refund in Nov 2026.
    bill_id = client.post(
        "/api/v1/transactions",
        headers=headers,
        json={
            "account_id": card["id"],
            "purchase_date": "2026-11-12",
            "description": "ANNUAL HOME INSURANCE",
            "amount_minor": -100000,
            "kind": "expense",
            "spend_type": "exceptional",
            "category_id": insurance_id,
        },
    ).json()["data"]["id"]
    refund_id = client.post(
        "/api/v1/transactions",
        headers=headers,
        json={
            "account_id": card["id"],
            "purchase_date": "2026-11-20",
            "description": "INSURANCE REBATE",
            "amount_minor": 10000,
            "kind": "refund",
            "spend_type": "exceptional",
            "category_id": insurance_id,
        },
    ).json()["data"]["id"]

    # Spread bill over 3 months across year boundary (Nov 2026, Dec 2026, Jan 2027): [33334, 33333, 33333]
    put_bill = client.put(
        f"/api/v1/transactions/{bill_id}/allocation",
        headers=headers,
        json={"start_month": "2026-11", "end_month_exclusive": "2027-02"},
    )
    assert put_bill.status_code == 200
    assert put_bill.json()["data"]["monthly_minor"] == [33334, 33333, 33333]

    # Spread refund over 2 months (Dec 2026, Jan 2027): [-5000, -5000] contribution (5000 refund each)
    put_refund = client.put(
        f"/api/v1/transactions/{refund_id}/allocation",
        headers=headers,
        json={"start_month": "2026-12", "end_month_exclusive": "2027-02"},
    )
    assert put_refund.status_code == 200

    # Check Jan 2027 (outside purchase month!) in monthly report, trends, and drill-down items.
    jan_monthly = client.get("/api/v1/reports/monthly?month=2027-01").json()["data"]
    assert jan_monthly["actual"]["total_expense_minor"] == 0
    assert jan_monthly["normalized"]["exceptional_minor"] == 33333 - 5000

    trends_norm = client.get("/api/v1/reports/trends?end_month=2027-01&months=3&basis=normalized").json()["data"]
    by_month = {m["month"]: m for m in trends_norm["months"]}
    assert by_month["2026-11"]["exceptional_expense_minor"] == 33334
    assert by_month["2026-11"]["exceptional_refund_minor"] == 0
    assert by_month["2026-12"]["exceptional_expense_minor"] == 33333
    assert by_month["2026-12"]["exceptional_refund_minor"] == 5000
    assert by_month["2027-01"]["exceptional_expense_minor"] == 33333
    assert by_month["2027-01"]["exceptional_refund_minor"] == 5000

    jan_items = client.get(
        f"/api/v1/reports/trends/items?month=2027-01&category_id={insurance_id}&basis=normalized"
    ).json()["data"]
    assert jan_items["total"] == 2
    assert jan_items["total_contribution_minor"] == 28333

    # Remove bill spread -> Jan 2027 normalized now reflects only the -$50.00 refund share.
    del_bill = client.delete(f"/api/v1/transactions/{bill_id}/allocation", headers=headers)
    assert del_bill.status_code == 200
    jan_after = client.get("/api/v1/reports/monthly?month=2027-01").json()["data"]
    assert jan_after["normalized"]["exceptional_minor"] == -5000
    nov_after = client.get("/api/v1/reports/monthly?month=2026-11").json()["data"]
    assert nov_after["normalized"]["exceptional_minor"] == 100000


def test_at_plaid_modified_preserves_manual_locks_and_security_headers(isolated_household, monkeypatch):
    client, headers, sessions, _ = isolated_household
    categories = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}
    dining_id = categories.get("Dining") or next(iter(categories.values()))

    key = Fernet.generate_key()
    fernet = Fernet(key)
    monkeypatch.setattr(main, "plaid_configuration", lambda: ({"environment": "production"}, fernet))

    with sessions() as db:
        card = main.Account(name="AT Card", owner="Household", kind="credit_card")
        db.add(card)
        db.flush()
        conn = main.PlaidConnection(item_id="at-item-1", access_token_encrypted=fernet.encrypt(b"tok").decode())
        db.add(conn)
        db.flush()
        db.add(main.PlaidAccountLink(connection_id=conn.id, external_account_id="ext-card", account_id=card.id, mask="9999"))
        db.commit()

        # First sync adds a posted purchase.
        monkeypatch.setattr(
            main,
            "plaid_api",
            lambda endpoint, payload: {
                "added": [{
                    "transaction_id": "plaid-tx-1",
                    "account_id": "ext-card",
                    "amount": Decimal("42.50"),
                    "name": "BLUE BOTTLE CAFE",
                    "merchant_name": "Blue Bottle",
                    "date": "2026-09-10",
                    "authorized_date": "2026-09-09",
                    "pending": False,
                }],
                "modified": [],
                "removed": [],
                "next_cursor": "cur-1",
                "has_more": False,
                "transactions_update_status": "HISTORICAL_UPDATE_COMPLETE",
            },
        )
        first = main.sync_plaid_connection(conn, db)
        assert first["added"] == 1
        src = db.scalars(select(main.PlaidTransactionSource).where(main.PlaidTransactionSource.external_transaction_id == "plaid-tx-1")).one()
        tx_id = src.transaction_id

    # Owner manually edits category & spend type.
    patched = client.patch(
        f"/api/v1/transactions/{tx_id}",
        headers=headers,
        json={"category_id": dining_id, "spend_type": "exceptional"},
    )
    assert patched.status_code == 200

    # Plaid subsequently sends a modified payload (updated amount & merchant name).
    with sessions() as db:
        conn = db.scalars(select(main.PlaidConnection).where(main.PlaidConnection.item_id == "at-item-1")).one()
        monkeypatch.setattr(
            main,
            "plaid_api",
            lambda endpoint, payload: {
                "added": [],
                "modified": [{
                    "transaction_id": "plaid-tx-1",
                    "account_id": "ext-card",
                    "amount": Decimal("45.00"),
                    "name": "BLUE BOTTLE COFFEE CO",
                    "merchant_name": "Blue Bottle Coffee",
                    "date": "2026-09-10",
                    "authorized_date": "2026-09-09",
                    "pending": False,
                }],
                "removed": [],
                "next_cursor": "cur-2",
                "has_more": False,
                "transactions_update_status": "HISTORICAL_UPDATE_COMPLETE",
            },
        )
        second = main.sync_plaid_connection(conn, db)
        assert second["modified"] == 1
        updated = db.get(main.Transaction, tx_id)
        assert updated is not None
        assert updated.amount_minor == -4500
        assert updated.merchant == "Blue Bottle Coffee"
        # User's manual category & spend type MUST survive provider refresh!
        assert updated.category_id == dining_id
        assert updated.spend_type == "exceptional"
        assert updated.kind == "expense"

    # Imported Plaid transaction refuses manual deletion.
    refuse_del = client.delete(f"/api/v1/transactions/{tx_id}", headers=headers)
    assert refuse_del.status_code == 409

    # Verify security headers, foreign-Origin rejection, and SPA path-traversal safety.
    health = client.get("/api/v1/health/ready")
    assert health.status_code == 200
    assert health.headers["cache-control"] == "no-store"
    assert health.headers["x-content-type-options"] == "nosniff"
    assert health.headers["x-frame-options"] == "DENY"
    assert "default-src 'self'" in health.headers["content-security-policy"]

    bad_origin = client.post(
        "/api/v1/accounts",
        headers={"Origin": "https://evil.example", "X-CSRF-Token": headers["X-CSRF-Token"]},
        json={"name": "Rogue", "owner": "Owner", "kind": "checking"},
    )
    assert bad_origin.status_code == 403

    traversal = client.get("/../../.env")
    assert traversal.status_code != 200 or "CLONARCH" not in traversal.text


def test_at_operational_scripts_backup_rules_and_list_uncategorized(isolated_household, monkeypatch):
    client, headers, _, tmp_path = isolated_household
    accounts = client.get("/api/v1/accounts").json()["data"]
    card = next(a for a in accounts if a["kind"] == "credit_card")
    categories = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}
    groceries_id = categories["Groceries"]

    # Create one rule and one recent uncategorized expense in the isolated DB.
    rule_res = client.post(
        "/api/v1/rules",
        headers=headers,
        json={"name": "Whole Foods", "pattern": r".*whole\s+foods.*", "category_id": groceries_id, "spend_type": "regular", "priority": 10},
    )
    assert rule_res.status_code == 201
    recent_date = date.today().isoformat()
    tx_res = client.post(
        "/api/v1/transactions",
        headers=headers,
        json={"account_id": card["id"], "purchase_date": recent_date, "description": "MYSTERY CORNER SHOP", "amount_minor": -2750, "kind": "expense", "spend_type": "regular"},
    )
    assert tx_res.status_code == 201

    # 1. Exercise scripts/backup-rules.py against the isolated tmp_path root.
    spec = importlib.util.spec_from_file_location("backup_rules_mod", REPO_ROOT / "scripts" / "backup-rules.py")
    assert spec and spec.loader
    backup_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(backup_mod)
    monkeypatch.setattr(backup_mod, "ROOT", tmp_path)
    backup_mod.main()

    backups = list((tmp_path / "var" / "backups").glob("rules-*.json"))
    assert len(backups) == 1
    mode = stat.S_IMODE(backups[0].stat().st_mode)
    assert (mode & 0o077) == 0, f"Backup file permissions too open: {oct(mode)}"
    snapshot = json.loads(backups[0].read_text(encoding="utf-8"))
    assert snapshot["format"] == "clonarch-rules"
    assert snapshot["version"] == 1
    assert len(snapshot["rules"]) == 1
    assert snapshot["rules"][0]["name"] == "Whole Foods"
    assert [c["id"] for c in snapshot["categories"]] == [groceries_id]

    # 2. Exercise scripts/submit-ai-suggestions.py --list-uncategorized against the isolated DB.
    env = os.environ.copy()
    env["CLONARCH_DATA_DIR"] = str(tmp_path / "var")
    proc = subprocess.run(
        [sys.executable, str(REPO_ROOT / "scripts" / "submit-ai-suggestions.py"), "--list-uncategorized", "--days", "30"],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )
    exported = json.loads(proc.stdout)
    assert exported["existing_rule_count"] == 1
    assert any(tx["description"] == "MYSTERY CORNER SHOP" for tx in exported["uncategorized_expenses"])
