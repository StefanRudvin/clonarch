"""Tests for source-preserving purchase_date overrides, Plaid sync locks, and mortgage migration."""
from __future__ import annotations

import importlib.util
import os
import sqlite3
import stat
import tempfile
import uuid
from datetime import date
from decimal import Decimal
from pathlib import Path

os.environ["CLONARCH_DATA_DIR"] = tempfile.mkdtemp(prefix="clonarch-date-override-test-")

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

import clonarch.main as main

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts" / "normalize-mortgage-dates.py"

spec = importlib.util.spec_from_file_location("normalize_mortgage_dates", SCRIPT_PATH)
assert spec and spec.loader
mortgage_script = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mortgage_script)


@pytest.fixture
def isolated_app(tmp_path, monkeypatch):
    engine = create_engine(
        f"sqlite:///{tmp_path}/date_overrides.sqlite3",
        connect_args={"check_same_thread": False, "timeout": 20},
    )
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "SessionLocal", sessions)
    main.csrf_sessions.clear()
    with TestClient(main.app, base_url="http://192.168.105.10:8787") as client:
        context = client.get("/api/v1/context")
        headers = {
            "Origin": "http://192.168.105.10:8787",
            "X-CSRF-Token": context.headers["x-csrf-token"],
        }
        yield client, headers, sessions


def test_patch_purchase_date_preserves_source_survives_plaid_and_rules_and_reconciles_reports(
    isolated_app, monkeypatch
):
    client, headers, sessions = isolated_app
    fernet = Fernet(Fernet.generate_key())
    monkeypatch.setattr(main, "plaid_configuration", lambda: ({"environment": "production"}, fernet))

    categories = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}
    housing_id = categories["Housing"]

    # Create a Housing rule matching UWM ACH PPD so rule ingestion and Re-apply all rules touch it.
    rule_res = client.post(
        "/api/v1/rules",
        headers=headers,
        json={
            "name": "UWM Mortgage",
            "pattern": r"^uwm\s+ach\s+ppd\s+id:\s+\d+$",
            "category_id": housing_id,
            "spend_type": "regular",
            "kind": "expense",
            "priority": 100,
        },
    )
    assert rule_res.status_code == 201

    with sessions() as db:
        checking = main.Account(name="Chase Checking", owner="Owner", kind="checking")
        db.add(checking)
        db.flush()
        conn = main.PlaidConnection(
            item_id="date-lock-item", access_token_encrypted=fernet.encrypt(b"tok").decode()
        )
        db.add(conn)
        db.flush()
        db.add(
            main.PlaidAccountLink(
                connection_id=conn.id, external_account_id="ext-chk", account_id=checking.id
            )
        )
        db.commit()

        # Sync 1: May 1 payment + Saturday May 30 pre-authorized payment that posted Monday June 1.
        monkeypatch.setattr(
            main,
            "plaid_api",
            lambda _ep, _p: {
                "added": [
                    {
                        "transaction_id": "plaid-may",
                        "account_id": "ext-chk",
                        "amount": Decimal("2900.00"),
                        "iso_currency_code": "USD",
                        "name": "UWM ACH PPD ID: 2782750395",
                        "merchant_name": "UWM",
                        "authorized_date": "2026-05-01",
                        "date": "2026-05-01",
                        "pending": False,
                    },
                    {
                        "transaction_id": "plaid-june-preauth",
                        "account_id": "ext-chk",
                        "amount": Decimal("2900.00"),
                        "iso_currency_code": "USD",
                        "name": "UWM ACH PPD ID: 2782750395",
                        "merchant_name": "UWM",
                        "authorized_date": "2026-05-30",
                        "date": "2026-06-01",
                        "pending": False,
                    },
                ],
                "modified": [],
                "removed": [],
                "next_cursor": "c1",
                "has_more": False,
            },
        )
        res1 = main.sync_plaid_connection(conn, db)
        assert res1["added"] == 2
        june_tx_id = db.scalar(
            select(main.PlaidTransactionSource.transaction_id).where(
                main.PlaidTransactionSource.external_transaction_id == "plaid-june-preauth"
            )
        )
        assert june_tx_id is not None

    # Before date override: May has $5,800, June has $0.
    may_before = client.get("/api/v1/reports/monthly?month=2026-05").json()["data"]
    june_before = client.get("/api/v1/reports/monthly?month=2026-06").json()["data"]
    assert may_before["actual"]["regular_minor"] == 580000
    assert june_before["actual"]["regular_minor"] == 0

    # Validation checks: null purchase_date or combining purchase_date + reset_purchase_date returns 422.
    bad_null = client.patch(
        f"/api/v1/transactions/{june_tx_id}",
        headers=headers,
        json={"purchase_date": None},
    )
    assert bad_null.status_code == 422
    bad_both = client.patch(
        f"/api/v1/transactions/{june_tx_id}",
        headers=headers,
        json={"purchase_date": "2026-06-01", "reset_purchase_date": True},
    )
    assert bad_both.status_code == 422

    # Override June payment's purchase_date from 2026-05-30 -> 2026-06-01.
    patched = client.patch(
        f"/api/v1/transactions/{june_tx_id}",
        headers=headers,
        json={"purchase_date": "2026-06-01"},
    )
    assert patched.status_code == 200
    body = patched.json()["data"]
    assert body["purchase_date"] == "2026-06-01"
    assert body["source_purchase_date"] == "2026-05-30"
    assert body["posted_date"] == "2026-06-01"
    assert body["date_locked"] is True
    assert body["date_provenance"] == "user"

    # Date-only edits must NOT enqueue a spurious rule suggestion in /api/v1/rules/suggestions.
    suggestions = client.get("/api/v1/rules/suggestions").json()["data"]
    assert not any(s["transaction_id"] == june_tx_id for s in suggestions)

    # Clicking "Re-apply all rules" must preserve date_locked and the 2026-06-01 purchase_date.
    apply_res = client.post("/api/v1/rules/apply", headers=headers)
    assert apply_res.status_code == 200

    # Plaid subsequently sends a modified event with the old authorized_date (2026-05-30).
    with sessions() as db:
        conn = db.scalar(
            select(main.PlaidConnection).where(main.PlaidConnection.item_id == "date-lock-item")
        )
        assert conn is not None
        monkeypatch.setattr(
            main,
            "plaid_api",
            lambda _ep, _p: {
                "added": [],
                "modified": [
                    {
                        "transaction_id": "plaid-june-preauth",
                        "account_id": "ext-chk",
                        "amount": Decimal("2900.00"),
                        "iso_currency_code": "USD",
                        "name": "UWM ACH PPD ID: 2782750395",
                        "merchant_name": "United Wholesale Mortgage",
                        "authorized_date": "2026-05-30",
                        "date": "2026-06-01",
                        "pending": False,
                    }
                ],
                "removed": [],
                "next_cursor": "c2",
                "has_more": False,
            },
        )
        res2 = main.sync_plaid_connection(conn, db)
        assert res2["modified"] == 1

    # Verify May and June each have exactly $2,900 across monthly report, Trends, and Trend items.
    may_after = client.get("/api/v1/reports/monthly?month=2026-05").json()["data"]
    june_after = client.get("/api/v1/reports/monthly?month=2026-06").json()["data"]
    assert may_after["actual"]["regular_minor"] == 290000
    assert june_after["actual"]["regular_minor"] == 290000

    trends = client.get("/api/v1/reports/trends?end_month=2026-06&months=2&basis=actual").json()["data"]
    months_map = {m["month"]: m["regular_expense_minor"] for m in trends["months"]}
    assert months_map == {"2026-05": 290000, "2026-06": 290000}

    june_items = client.get(
        f"/api/v1/reports/trends/items?month=2026-06&category_id={housing_id}&basis=actual"
    ).json()["data"]
    assert june_items["total"] == 1
    assert june_items["total_contribution_minor"] == 290000
    assert june_items["items"][0]["id"] == june_tx_id
    assert june_items["items"][0]["merchant"] == "United Wholesale Mortgage"
    assert june_items["items"][0]["purchase_date"] == "2026-06-01"
    assert june_items["items"][0]["source_purchase_date"] == "2026-05-30"
    assert june_items["items"][0]["date_locked"] is True

    # Resetting to bank date restores 2026-05-30 and unlocks future Plaid updates.
    reset_res = client.patch(
        f"/api/v1/transactions/{june_tx_id}",
        headers=headers,
        json={"reset_purchase_date": True},
    )
    assert reset_res.status_code == 200
    reset_body = reset_res.json()["data"]
    assert reset_body["purchase_date"] == "2026-05-30"
    assert reset_body["date_locked"] is False
    assert reset_body["date_provenance"] == "purchase_date"


def test_recurring_occurrence_date_override_does_not_duplicate_on_catch_up(isolated_app, monkeypatch):
    client, headers, _ = isolated_app
    monkeypatch.setattr(main, "household_today", lambda: date(2026, 6, 15))
    accounts = client.get("/api/v1/accounts").json()["data"]
    checking_id = next(a["id"] for a in accounts if a["kind"] == "checking")
    categories = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}

    created = client.post(
        "/api/v1/recurring-expenses",
        headers={**headers, "Idempotency-Key": str(uuid.uuid4())},
        json={
            "account_id": checking_id,
            "amount_minor": -15000,
            "description": "HOA Dues",
            "category_id": categories["Housing"],
            "spend_type": "regular",
            "start_date": "2026-06-01",
        },
    )
    assert created.status_code == 201
    txs = client.get("/api/v1/transactions?month=2026-06").json()["data"]
    assert len(txs) == 1

    # Adjusting the single occurrence's purchase_date must not cause catch_up_recurring() to regenerate it.
    patched = client.patch(
        f"/api/v1/transactions/{txs[0]['id']}",
        headers=headers,
        json={"purchase_date": "2026-06-03"},
    )
    assert patched.status_code == 200
    assert main.catch_up_recurring() == 0
    txs_after = client.get("/api/v1/transactions?month=2026-06").json()["data"]
    assert len(txs_after) == 1
    assert txs_after[0]["purchase_date"] == "2026-06-03"


def _build_synthetic_legacy_mortgage_db(db_path: Path) -> None:
    """Create a pre-migration schema DB (without source_purchase_date/date_locked) with all 9 mortgage rows."""
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        PRAGMA foreign_keys=ON;
        CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT, owner TEXT, kind TEXT);
        CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT UNIQUE, archived BOOLEAN DEFAULT 0);
        CREATE TABLE rules (id TEXT PRIMARY KEY, name TEXT, pattern TEXT);
        CREATE TABLE transactions (
            id TEXT PRIMARY KEY,
            account_id TEXT REFERENCES accounts(id),
            amount_minor INTEGER NOT NULL,
            currency TEXT NOT NULL,
            purchase_date DATE NOT NULL,
            posted_date DATE,
            description TEXT NOT NULL,
            merchant TEXT,
            kind TEXT NOT NULL,
            category_id TEXT REFERENCES categories(id),
            spend_type TEXT NOT NULL,
            event TEXT,
            source TEXT NOT NULL,
            status TEXT NOT NULL,
            rule_locked BOOLEAN NOT NULL DEFAULT 0,
            rule_reviewed BOOLEAN NOT NULL DEFAULT 0
        );
        INSERT INTO accounts VALUES ('chk-1', 'Chase Checking', 'Owner', 'checking');
        INSERT INTO accounts VALUES ('amex-1', 'Amex Gold', 'Household', 'credit_card');
        INSERT INTO categories VALUES ('cat-housing', 'Housing', 0);
        INSERT INTO categories VALUES ('cat-maint', 'Home maintenance', 0);
        INSERT INTO rules VALUES ('r-1', 'Mortgage rule', '^uwm');
        """
    )
    mortgage_rows = [
        ("55a9d309-81ef-4edc-9bad-5a421c12f7ab", "2026-04-01", "2026-04-01", "UNITEDWHOLESALE LOAN PAYMT"),
        ("e80f45f9-2702-424d-b1a9-ef93c64d7faa", "2026-05-01", "2026-05-01", "UNITEDWHOLESALE LOAN PAYMT"),
        ("5845dc43-70b8-4a3e-bcec-d237e3309a1d", "2026-05-30", "2026-06-01", "UNITEDWHOLESALE LOAN PAYMT"),
        ("a6e1e967-99c0-40fe-a3b0-bebae05c69b1", "2026-07-08", "2026-07-08", "UWM ACH PPD ID: 2782750395"),
        ("433759f5-a81d-480a-8075-d5d0c7e94ecf", "2026-08-01", "2026-08-03", "UWM ACH PPD ID: 2782750395"),
        ("f7640ab8-7549-4352-9785-81399955a0a0", "2026-09-01", "2026-09-01", "UWM ACH PPD ID: 2782750395"),
        ("c25e90ce-9db6-419f-8f2e-5f61aa393160", "2026-10-01", "2026-10-01", "UWM ACH PPD ID: 2782750395"),
        ("a9af574b-11a6-42c5-92a0-b7b0058a5a10", "2026-10-31", "2026-11-02", "UWM ACH PPD ID: 2782750395"),
        ("d0c57fb8-0ac9-4e39-9179-8318d753fd61", "2026-12-01", "2026-12-01", "UWM ACH PPD ID: 2782750395"),
    ]
    for tx_id, p_date, post_date, desc in mortgage_rows:
        conn.execute(
            """
            INSERT INTO transactions VALUES (
                ?, 'chk-1', -290000, 'USD', ?, ?, ?, 'UWM', 'expense',
                'cat-housing', 'regular', NULL, 'plaid', 'posted', 0, 0
            )
            """,
            (tx_id, p_date, post_date, desc),
        )
    # Unrelated $2,900 Home maintenance row in May must stay untouched.
    conn.execute(
        """
        INSERT INTO transactions VALUES (
            '1c28784d-e205-412c-bbbb-a809f09d92c0', 'amex-1', -290000, 'USD',
            '2026-05-07', '2026-05-08', 'BREDA PEST', 'Breda Pest', 'expense',
            'cat-maint', 'exceptional', NULL, 'plaid', 'posted', 0, 1
        )
        """
    )
    conn.commit()
    conn.close()


def test_normalize_mortgage_dates_script_dry_run_apply_backup_and_idempotency(tmp_path):
    var_dir = tmp_path / "var"
    var_dir.mkdir(mode=0o700)
    db_path = var_dir / "clonarch.sqlite3"
    _build_synthetic_legacy_mortgage_db(db_path)

    # 1. Dry-run previews 2 updates without modifying the DB or creating backups.
    preview = mortgage_script.run(db_path, apply=False)
    assert preview["applied"] is False
    assert preview["rehearsed"] == 2
    assert preview["before_by_month"]["2026-05"] == 2
    assert preview["before_by_month"]["2026-06"] == 0
    assert preview["before_by_month"]["2026-10"] == 2
    assert preview["before_by_month"]["2026-11"] == 0
    assert all(count == 1 for count in preview["after_by_month"].values())
    assert not (var_dir / "backups").exists()

    # 2. Apply creates a mode-0600 backup, adds columns, and updates the 2 rows with date_locked=1.
    applied = mortgage_script.run(db_path, apply=True)
    assert applied["applied"] is True
    assert applied["updated"] == 2
    assert all(count == 1 for count in applied["after_by_month"].values())
    backup_file = Path(applied["backup_path"])
    assert backup_file.is_file()
    assert (stat.S_IMODE(backup_file.stat().st_mode) & 0o077) == 0

    with sqlite3.connect(db_path) as check_db:
        check_db.row_factory = sqlite3.Row
        june = check_db.execute(
            "SELECT purchase_date, source_purchase_date, posted_date, date_locked FROM transactions WHERE id = '5845dc43-70b8-4a3e-bcec-d237e3309a1d'"
        ).fetchone()
        assert tuple(june) == ("2026-06-01", "2026-05-30", "2026-06-01", 1)
        nov = check_db.execute(
            "SELECT purchase_date, source_purchase_date, posted_date, date_locked FROM transactions WHERE id = 'a9af574b-11a6-42c5-92a0-b7b0058a5a10'"
        ).fetchone()
        assert tuple(nov) == ("2026-11-01", "2026-10-31", "2026-11-02", 1)
        pest = check_db.execute(
            "SELECT purchase_date, date_locked FROM transactions WHERE id = '1c28784d-e205-412c-bbbb-a809f09d92c0'"
        ).fetchone()
        assert tuple(pest) == ("2026-05-07", 0)

    # 3. Re-running --apply is a safe idempotent no-op.
    rerun = mortgage_script.run(db_path, apply=True)
    assert rerun["applied"] is False
    assert rerun["updated"] == 0
    assert rerun["already_applied"] == 2


def test_normalize_mortgage_dates_script_refuses_unexpected_row_state(tmp_path):
    var_dir = tmp_path / "var"
    var_dir.mkdir(mode=0o700)
    db_path = var_dir / "clonarch.sqlite3"
    _build_synthetic_legacy_mortgage_db(db_path)

    with sqlite3.connect(db_path) as db:
        db.execute(
            "UPDATE transactions SET amount_minor = -300000 WHERE id = '5845dc43-70b8-4a3e-bcec-d237e3309a1d'"
        )
        db.commit()

    with pytest.raises(RuntimeError, match="differ from expected scope"):
        mortgage_script.run(db_path, apply=False)
