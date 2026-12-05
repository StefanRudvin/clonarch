"""Regression tests for Phase 1 & Phase 2 security, data-integrity, and bug fixes."""
import os
import tempfile
import time
from datetime import date
from decimal import Decimal
from io import BytesIO

os.environ["CLONARCH_DATA_DIR"] = tempfile.mkdtemp(prefix="clonarch-audit-test-")

import pytest
from cryptography.fernet import Fernet
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

import clonarch.main as main


@pytest.fixture
def isolated_app(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path}/audit.sqlite3", connect_args={"check_same_thread": False, "timeout": 20})
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "SessionLocal", sessions)
    main.csrf_sessions.clear()
    with TestClient(main.app, base_url="http://192.168.105.10:8787") as client:
        context = client.get("/api/v1/context")
        headers = {"Origin": "http://192.168.105.10:8787", "X-CSRF-Token": context.headers["x-csrf-token"]}
        yield client, headers, sessions


def test_csrf_rejects_unknown_cookie_without_token_and_prevents_fixation(isolated_app):
    client, headers, _ = isolated_app
    # Forged/unknown session cookie + missing X-CSRF-Token must NEVER pass None == None.
    forged_client = TestClient(main.app, base_url="http://192.168.105.10:8787")
    forged_client.cookies.set("clonarch_session", "unknown-forged-session", domain="192.168.105.10")
    rejected = forged_client.post(
        "/api/v1/accounts",
        headers={"Origin": "http://192.168.105.10:8787"},
        json={"name": "Should Fail", "kind": "other"},
    )
    assert rejected.status_code == 403
    assert rejected.json()["error"]["code"] == "CSRF_REJECTED"

    # Session fixation: unknown client cookie sent to /context is replaced with a fresh server session.
    ctx = forged_client.get("/api/v1/context")
    assert ctx.status_code == 200
    minted = ctx.cookies.get("clonarch_session")
    assert minted and minted != "unknown-forged-session"

    # Server-side TTL expiration rejects stale sessions even with matching token.
    with main.csrf_lock:
        token, _ = main.csrf_sessions[minted]
        main.csrf_sessions[minted] = (token, time.monotonic() - 1)
    expired = forged_client.post(
        "/api/v1/accounts",
        headers={"Origin": "http://192.168.105.10:8787", "X-CSRF-Token": token},
        json={"name": "Expired", "kind": "other"},
    )
    assert expired.status_code == 403

    # Session store stays bounded at MAX_CSRF_SESSIONS.
    with main.csrf_lock:
        now = time.monotonic()
        for i in range(main.MAX_CSRF_SESSIONS + 5):
            main.csrf_sessions[f"fill-{i}"] = (f"tok-{i}", now + i + 10)
    fresh = TestClient(main.app, base_url="http://192.168.105.10:8787")
    assert fresh.get("/api/v1/context").status_code == 200
    assert len(main.csrf_sessions) <= main.MAX_CSRF_SESSIONS


def test_sqlite_foreign_keys_enforced_on_pooled_connections(isolated_app):
    _, _, sessions = isolated_app
    with sessions() as db:
        fk_state = db.connection().exec_driver_sql("PRAGMA foreign_keys").scalar()
        assert fk_state == 1
        db.add(main.Transaction(
            account_id="nonexistent-account-id", amount_minor=-100,
            purchase_date=date(2026, 1, 1), description="Orphan",
        ))
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()


def test_plaid_sync_skips_bad_and_non_usd_rows_and_preserves_posted_after_pending_removal(isolated_app, monkeypatch):
    client, _, sessions = isolated_app
    fernet = Fernet(Fernet.generate_key())
    monkeypatch.setattr(main, "plaid_configuration", lambda: ({"environment": "production"}, fernet))
    with sessions() as db:
        card = main.Account(name="Synthetic Card", owner="Household", kind="credit_card")
        db.add(card)
        db.flush()
        conn = main.PlaidConnection(item_id="audit-item", access_token_encrypted=fernet.encrypt(b"tok").decode())
        db.add(conn)
        db.flush()
        db.add(main.PlaidAccountLink(connection_id=conn.id, external_account_id="ext-card", account_id=card.id))
        db.commit()

        # Sync 1: one malformed amount, one non-USD row, and one pending purchase.
        monkeypatch.setattr(main, "plaid_api", lambda _ep, _p: {
            "added": [
                {"transaction_id": "bad-1", "account_id": "ext-card", "amount": Decimal("12.345"),
                 "name": "BAD AMOUNT", "date": "2026-03-01", "pending": False},
                {"transaction_id": "eur-1", "account_id": "ext-card", "amount": Decimal("10.00"),
                 "iso_currency_code": "EUR", "name": "PARIS CAFE", "date": "2026-03-01", "pending": False},
                {"transaction_id": "pend-1", "account_id": "ext-card", "amount": Decimal("25.00"),
                 "iso_currency_code": "USD", "name": "COFFEE SHOP", "date": "2026-03-02", "pending": True},
            ],
            "modified": [], "removed": [], "next_cursor": "c1", "has_more": False,
        })
        res1 = main.sync_plaid_connection(conn, db)
        assert res1["skipped"] == 2 and res1["added"] == 1
        assert len(db.scalars(select(main.Transaction)).all()) == 1, "no ghost transaction rows leaked"

        # Sync 2: pending transaction posts under a new external ID referencing pending_transaction_id.
        monkeypatch.setattr(main, "plaid_api", lambda _ep, _p: {
            "added": [
                {"transaction_id": "post-1", "pending_transaction_id": "pend-1", "account_id": "ext-card",
                 "amount": Decimal("25.00"), "iso_currency_code": "USD", "name": "COFFEE SHOP",
                 "date": "2026-03-03", "authorized_date": "2026-03-02", "pending": False},
            ],
            "modified": [], "removed": [], "next_cursor": "c2", "has_more": False,
        })
        main.sync_plaid_connection(conn, db)
        assert db.get(main.PlaidTransactionSource, "pend-1") is None
        assert db.get(main.PlaidTransactionSource, "post-1") is not None

        # Sync 3: Plaid removes old pending ID in a later sync; posted transaction must remain posted!
        monkeypatch.setattr(main, "plaid_api", lambda _ep, _p: {
            "added": [], "modified": [], "removed": [{"transaction_id": "pend-1"}],
            "next_cursor": "c3", "has_more": False,
        })
        res3 = main.sync_plaid_connection(conn, db)
        assert res3["removed"] == 0
        txs = db.scalars(select(main.Transaction)).all()
        assert len(txs) == 1 and txs[0].status == "posted"

    # Plaid status emits UTC 'Z' suffix on last_success_at.
    status = client.get("/api/v1/plaid/status").json()["data"]
    assert status["connections"][0]["last_success_at"].endswith("Z")


def test_plaid_exchange_handles_null_institution_and_avoids_orphaned_connection(isolated_app, monkeypatch):
    client, headers, sessions = isolated_app
    fernet = Fernet(Fernet.generate_key())
    monkeypatch.setattr(main, "plaid_configuration", lambda: ({"environment": "production"}, fernet))

    def fail_accounts(endpoint, _payload):
        if endpoint == "item/public_token/exchange":
            return {"item_id": "orphan-item", "access_token": "tok"}
        raise HTTPException(503, "Plaid unavailable")

    monkeypatch.setattr(main, "plaid_api", fail_accounts)
    resp = client.post(
        "/api/v1/plaid/exchange", headers=headers,
        json={"public_token": "public-sandbox-token", "metadata": {"institution": None}},
    )
    assert resp.status_code == 503
    with sessions() as db:
        assert db.scalars(select(main.PlaidConnection)).all() == []


def test_rules_apply_edits_matching_manual_preserves_unmatched_locks_and_checks_signs(isolated_app):
    client, headers, sessions = isolated_app
    account = client.get("/api/v1/accounts").json()["data"][0]
    groceries = next(c for c in client.get("/api/v1/categories").json()["data"] if c["name"] == "Groceries")
    dining = next(c for c in client.get("/api/v1/categories").json()["data"] if c["name"] == "Dining")

    # Create a rule that sets Groceries + regular + kind=expense for "market".
    assert client.post("/api/v1/rules", headers=headers, json={
        "name": "Market rule", "pattern": "market", "category_id": groceries["id"],
        "spend_type": "regular", "kind": "expense",
    }).status_code == 201

    # 1) Manually edited expense matching "market" (with event) -> should be updated & event cleared.
    tx_match = client.post("/api/v1/transactions", headers=headers, json={
        "account_id": account["id"], "amount_minor": -2000, "purchase_date": "2026-04-01",
        "description": "CORNER MARKET", "kind": "expense", "category_id": dining["id"],
        "spend_type": "exceptional", "event": "Party",
    }).json()["data"]
    # 2) Positive refund matching "market" -> category updates, but kind must NOT flip to invalid expense!
    tx_refund = client.post("/api/v1/transactions", headers=headers, json={
        "account_id": account["id"], "amount_minor": 500, "purchase_date": "2026-04-02",
        "description": "CORNER MARKET REFUND", "kind": "refund", "category_id": dining["id"],
    }).json()["data"]
    # 3) Unmatched manual transaction -> must retain rule_locked=True.
    tx_other = client.post("/api/v1/transactions", headers=headers, json={
        "account_id": account["id"], "amount_minor": -1500, "purchase_date": "2026-04-03",
        "description": "UNRELATED SHOP", "kind": "expense", "category_id": dining["id"],
    }).json()["data"]

    applied = client.post("/api/v1/rules/apply", headers=headers, json={})
    assert applied.status_code == 200 and applied.json()["data"]["changed"] == 2
    with sessions() as db:
        m = db.get(main.Transaction, tx_match["id"])
        r = db.get(main.Transaction, tx_refund["id"])
        o = db.get(main.Transaction, tx_other["id"])
        assert m.category_id == groceries["id"] and m.spend_type == "regular" and m.event is None and m.rule_locked is False
        assert r.category_id == groceries["id"] and r.kind == "refund", "positive refund must not become expense"
        assert o.category_id == dining["id"] and o.rule_locked is True


def test_income_month_filtering_matches_reports_and_patch_clears_stale_event_and_allocation(isolated_app):
    client, headers, sessions = isolated_app
    checking = next(a for a in client.get("/api/v1/accounts").json()["data"] if a["kind"] == "checking")
    # Paycheck purchased Jan 31, posted Feb 1 -> belongs to February in both reports and transaction list.
    paycheck = client.post("/api/v1/transactions", headers=headers, json={
        "account_id": checking["id"], "amount_minor": 300000,
        "purchase_date": "2025-01-31", "posted_date": "2025-02-01",
        "description": "ACME PAYROLL", "kind": "income",
    }).json()["data"]
    expense = client.post("/api/v1/transactions", headers=headers, json={
        "account_id": checking["id"], "amount_minor": -12000,
        "purchase_date": "2025-01-15", "description": "Annual fee",
        "kind": "expense", "spend_type": "exceptional", "event": "Renewal",
    }).json()["data"]

    jan_txs = client.get("/api/v1/transactions?month=2025-01").json()["data"]
    feb_txs = client.get("/api/v1/transactions?month=2025-02").json()["data"]
    assert [t["id"] for t in jan_txs] == [expense["id"]]
    assert [t["id"] for t in feb_txs] == [paycheck["id"]]

    feb_report = client.get("/api/v1/reports/monthly?month=2025-02").json()["data"]
    assert feb_report["actual"]["income_minor"] == 300000
    assert feb_report["transactions"] == 1

    # Allocate expense, then verify PATCH clears event on regular and removes allocation on transfer.
    assert client.put(f"/api/v1/transactions/{expense['id']}/allocation", headers=headers,
                      json={"start_month": "2025-01", "end_month_exclusive": "2025-04"}).status_code == 200
    updated_regular = client.patch(f"/api/v1/transactions/{expense['id']}", headers=headers,
                                   json={"spend_type": "regular"}).json()["data"]
    assert updated_regular["event"] is None
    updated_transfer = client.patch(f"/api/v1/transactions/{expense['id']}", headers=headers,
                                    json={"kind": "transfer"}).json()["data"]
    assert updated_transfer["allocation"] is None
    with sessions() as db:
        assert db.scalars(select(main.Allocation)).all() == []

    # Delete allocation endpoint returns standard envelope.
    del_resp = client.delete(f"/api/v1/transactions/{expense['id']}/allocation", headers=headers)
    assert del_resp.status_code == 200
    assert del_resp.json()["data"]["deleted"] is True and "meta" in del_resp.json()


def test_csv_uncommitted_preview_allows_reupload_and_rejects_trailing_date_garbage(isolated_app):
    client, headers, _ = isolated_app
    checking = next(a for a in client.get("/api/v1/accounts").json()["data"] if a["kind"] == "checking")
    csv_bytes = b"date,amount,description\n2026-05-01,-10.00,Coffee\n"

    preview1 = client.post(f"/api/v1/imports/csv?account_id={checking['id']}", headers=headers,
                           files={"file": ("a.csv", BytesIO(csv_bytes), "text/csv")})
    assert preview1.status_code == 201
    # Re-uploading before committing succeeds.
    preview2 = client.post(f"/api/v1/imports/csv?account_id={checking['id']}", headers=headers,
                           files={"file": ("a.csv", BytesIO(csv_bytes), "text/csv")})
    assert preview2.status_code == 201
    # After committing, re-uploading the same file is blocked with 409.
    assert client.post(f"/api/v1/imports/{preview2.json()['data']['import_id']}/commit", headers=headers, json={}).status_code == 200
    dup = client.post(f"/api/v1/imports/csv?account_id={checking['id']}", headers=headers,
                      files={"file": ("a.csv", BytesIO(csv_bytes), "text/csv")})
    assert dup.status_code == 409

    # Malformed date with trailing garbage is rejected as a row error.
    bad_csv = b"date,amount,description\n2026-05-01GARBAGE,-10.00,Bad date\n"
    bad = client.post(f"/api/v1/imports/csv?account_id={checking['id']}", headers=headers,
                      files={"file": ("bad.csv", BytesIO(bad_csv), "text/csv")})
    assert bad.status_code == 201 and bad.json()["data"]["error_count"] == 1


def test_suggested_rule_pattern_length_bound_and_strict_account_validation(isolated_app):
    client, headers, _ = isolated_app
    pattern = main.suggested_rule_pattern("merchant (store) 12345 " * 40)
    assert len(pattern) <= 512
    assert main.compile_re2(pattern) is not None

    assert client.post("/api/v1/accounts", headers=headers, json={"name": None}).status_code == 422
    assert client.post("/api/v1/accounts", headers=headers, json={"name": "   "}).status_code == 422
    assert client.post("/api/v1/rules", headers=headers, json={"name": "   ", "pattern": "abc"}).status_code == 422
    assert client.post("/api/v1/rules", headers=headers, json={"name": "High", "pattern": "abc", "priority": 999999}).status_code == 422
