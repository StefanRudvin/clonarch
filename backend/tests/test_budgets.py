"""Tests for monthly category budgets, non-essential/essential classification, pacing, spotlight items, and reconciliation."""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from datetime import date
from pathlib import Path

os.environ.setdefault("CLONARCH_DATA_DIR", tempfile.mkdtemp(prefix="clonarch-budget-test-"))

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import clonarch.main as main

REPO_ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def isolated_budget_app(tmp_path, monkeypatch):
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


def test_smart_essential_defaults_roundtrip_and_validation(isolated_budget_app):
    client, headers, sessions, _ = isolated_budget_app

    # Add custom categories (including Tithing and Coffee) plus an archived category.
    with sessions() as db:
        tithing = main.Category(name="Tithing", archived=False)
        coffee = main.Category(name="Coffee", archived=False)
        archived_cat = main.Category(name="Legacy Archived", archived=True)
        db.add_all([tithing, coffee, archived_cat])
        db.commit()
        archived_id = archived_cat.id

    initial = client.get("/api/v1/budgets")
    assert initial.status_code == 200
    by_name = {item["category_name"]: item for item in initial.json()["data"]}
    assert "Legacy Archived" not in by_name

    for ess_name in ("Groceries", "Housing", "Utilities", "Insurance", "Transport", "Health", "Home maintenance", "Tithing"):
        assert by_name[ess_name]["is_essential"] is True
        assert by_name[ess_name]["monthly_budget_minor"] is None
    for non_ess_name in ("Dining", "Coffee", "Shopping", "Subscriptions", "Travel", "Other"):
        assert by_name[non_ess_name]["is_essential"] is False
        assert by_name[non_ess_name]["monthly_budget_minor"] is None

    # Missing CSRF or foreign Origin on PUT /api/v1/budgets is rejected with 403.
    no_csrf = client.put("/api/v1/budgets", headers={"Origin": "http://192.168.105.10:8787"}, json={"items": []})
    assert no_csrf.status_code == 403
    bad_origin = client.put(
        "/api/v1/budgets",
        headers={"Origin": "https://evil.example", "X-CSRF-Token": headers["X-CSRF-Token"]},
        json={"items": []},
    )
    assert bad_origin.status_code == 403

    dining_id = by_name["Dining"]["category_id"]
    subs_id = by_name["Subscriptions"]["category_id"]
    groc_id = by_name["Groceries"]["category_id"]

    # Validation failures: float, zero, negative, duplicate category_id, unknown category, archived category.
    for bad_payload in (
        {"items": [{"category_id": dining_id, "is_essential": False, "monthly_budget_minor": 500.5}]},
        {"items": [{"category_id": dining_id, "is_essential": False, "monthly_budget_minor": 0}]},
        {"items": [{"category_id": dining_id, "is_essential": False, "monthly_budget_minor": -100}]},
        {"items": [{"category_id": dining_id, "is_essential": "no", "monthly_budget_minor": 5000}]},
        {
            "items": [
                {"category_id": dining_id, "is_essential": False, "monthly_budget_minor": 50000},
                {"category_id": dining_id, "is_essential": True, "monthly_budget_minor": 40000},
            ]
        },
        {"items": [{"category_id": "unknown-cat-id", "is_essential": False, "monthly_budget_minor": 10000}]},
        {"items": [{"category_id": archived_id, "is_essential": False, "monthly_budget_minor": 10000}]},
    ):
        res = client.put("/api/v1/budgets", headers=headers, json=bad_payload)
        assert res.status_code == 422, f"Expected 422 for {bad_payload}, got {res.status_code}: {res.text}"

    # Valid save: set Dining $500, flip Subscriptions to Essential with $120 budget, set Groceries $800.
    saved = client.put(
        "/api/v1/budgets",
        headers=headers,
        json={
            "items": [
                {"category_id": dining_id, "is_essential": False, "monthly_budget_minor": 50000},
                {"category_id": subs_id, "is_essential": True, "monthly_budget_minor": 12000},
                {"category_id": groc_id, "is_essential": True, "monthly_budget_minor": 80000},
            ]
        },
    )
    assert saved.status_code == 200
    after_save = {item["category_id"]: item for item in saved.json()["data"]}
    assert after_save[dining_id]["monthly_budget_minor"] == 50000
    assert after_save[dining_id]["is_essential"] is False
    assert after_save[subs_id]["monthly_budget_minor"] == 12000
    assert after_save[subs_id]["is_essential"] is True
    assert after_save[groc_id]["monthly_budget_minor"] == 80000

    # Clear Dining preset while preserving Subscriptions custom is_essential=True with null budget.
    cleared = client.put(
        "/api/v1/budgets",
        headers=headers,
        json={
            "items": [
                {"category_id": dining_id, "is_essential": False, "monthly_budget_minor": None},
                {"category_id": subs_id, "is_essential": True, "monthly_budget_minor": None},
            ]
        },
    )
    assert cleared.status_code == 200
    after_clear = {item["category_id"]: item for item in cleared.json()["data"]}
    assert after_clear[dining_id]["monthly_budget_minor"] is None
    assert after_clear[subs_id]["monthly_budget_minor"] is None
    assert after_clear[subs_id]["is_essential"] is True
    assert after_clear[groc_id]["monthly_budget_minor"] == 80000


def test_budget_report_reconciles_actual_and_normalized_and_spotlights_items(isolated_budget_app, monkeypatch):
    client, headers, sessions, _ = isolated_budget_app
    monkeypatch.setattr(main, "household_today", lambda: date(2026, 12, 21))

    accounts = client.get("/api/v1/accounts").json()["data"]
    card = next(a for a in accounts if a["kind"] == "credit_card")
    checking = next(a for a in accounts if a["kind"] == "checking")
    cats = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}

    # Configure preset budgets:
    # Non-essential: Dining = $500, Shopping = $300 (Travel left unbudgeted; Subscriptions left unbudgeted)
    # Essential: Groceries = $800 (Utilities left unbudgeted)
    put_res = client.put(
        "/api/v1/budgets",
        headers=headers,
        json={
            "items": [
                {"category_id": cats["Dining"], "is_essential": False, "monthly_budget_minor": 50000},
                {"category_id": cats["Shopping"], "is_essential": False, "monthly_budget_minor": 30000},
                {"category_id": cats["Groceries"], "is_essential": True, "monthly_budget_minor": 80000},
            ]
        },
    )
    assert put_res.status_code == 200

    # Prior months activity: Oct 2026 and Nov 2026 have data; Sept 2026 is empty (skipped in 3-mo avg).
    prior_txs = [
        # Oct 2026: Dining $400, Travel $100 (non-essential = $500), Groceries $700
        {"account_id": card["id"], "purchase_date": "2026-10-10", "description": "OCT BISTRO", "amount_minor": -40000, "kind": "expense", "spend_type": "regular", "category_id": cats["Dining"]},
        {"account_id": card["id"], "purchase_date": "2026-10-14", "description": "OCT HOTEL", "amount_minor": -10000, "kind": "expense", "spend_type": "regular", "category_id": cats["Travel"]},
        {"account_id": card["id"], "purchase_date": "2026-10-18", "description": "OCT GROCER", "amount_minor": -70000, "kind": "expense", "spend_type": "regular", "category_id": cats["Groceries"]},
        # Nov 2026: Dining $600, Shopping $200 (non-essential = $800), Groceries $900
        {"account_id": card["id"], "purchase_date": "2026-11-05", "description": "NOV STEAKHOUSE", "amount_minor": -60000, "kind": "expense", "spend_type": "regular", "category_id": cats["Dining"]},
        {"account_id": card["id"], "purchase_date": "2026-11-12", "description": "NOV APPAREL", "amount_minor": -20000, "kind": "expense", "spend_type": "regular", "category_id": cats["Shopping"]},
        {"account_id": card["id"], "purchase_date": "2026-11-20", "description": "NOV GROCER", "amount_minor": -90000, "kind": "expense", "spend_type": "regular", "category_id": cats["Groceries"]},
    ]
    for p in prior_txs:
        assert client.post("/api/v1/transactions", headers=headers, json=p).status_code == 201

    # Also add an off-month Nov 2026 annual exceptional insurance bill ($1,200 spread 12 months Nov 2026 -> Nov 2027 = $100/mo)
    annual_ins = client.post(
        "/api/v1/transactions",
        headers=headers,
        json={
            "account_id": card["id"],
            "purchase_date": "2026-11-01",
            "description": "ANNUAL HOME POLICY",
            "amount_minor": -120000,
            "kind": "expense",
            "spend_type": "exceptional",
            "category_id": cats["Insurance"],
        },
    ).json()["data"]["id"]
    assert client.put(
        f"/api/v1/transactions/{annual_ins}/allocation",
        headers=headers,
        json={"start_month": "2026-11", "end_month_exclusive": "2027-11"},
    ).status_code == 200

    # Dec 2026 activity:
    dec_txs = [
        # Dining: $320 regular
        {"account_id": card["id"], "purchase_date": "2026-12-04", "description": "LOCAL TRATTORIA", "amount_minor": -7000, "kind": "expense", "spend_type": "regular", "category_id": cats["Dining"]},
        {"account_id": card["id"], "purchase_date": "2026-12-12", "description": "ANNIVERSARY DINNER", "amount_minor": -25000, "kind": "expense", "spend_type": "regular", "category_id": cats["Dining"]},
        # Shopping: $50 expense + $80 refund = -$30 net refund!
        {"account_id": card["id"], "purchase_date": "2026-12-06", "description": "JACKET SHOP", "amount_minor": -5000, "kind": "expense", "spend_type": "regular", "category_id": cats["Shopping"]},
        {"account_id": card["id"], "purchase_date": "2026-12-08", "description": "JACKET RETURN", "amount_minor": 8000, "kind": "refund", "spend_type": "regular", "category_id": cats["Shopping"]},
        # Subscriptions (unbudgeted non-essential): $249.99 (just under $250 threshold)
        {"account_id": card["id"], "purchase_date": "2026-12-09", "description": "ANNUAL CLOUD SUITE", "amount_minor": -24999, "kind": "expense", "spend_type": "regular", "category_id": cats["Subscriptions"]},
        # Uncategorized regular: $310.00 (large regular >= $250!)
        {"account_id": card["id"], "purchase_date": "2026-12-15", "description": "MYSTERY ELECTRONICS", "amount_minor": -31000, "kind": "expense", "spend_type": "regular"},
        # Groceries (budgeted essential): $420.00 (large regular >= $250, essential)
        {"account_id": card["id"], "purchase_date": "2026-12-11", "description": "COSTCO WHOLESALE", "amount_minor": -42000, "kind": "expense", "spend_type": "regular", "category_id": cats["Groceries"]},
        # Utilities (unbudgeted essential): $140.00
        {"account_id": card["id"], "purchase_date": "2026-12-14", "description": "POWER UTILITY", "amount_minor": -14000, "kind": "expense", "spend_type": "regular", "category_id": cats["Utilities"]},
        # Exceptional purchases in Dec 2026: $1,150 laptop + $280 medical clinic
        {"account_id": card["id"], "purchase_date": "2026-12-16", "description": "MICRO CENTER LAPTOP", "amount_minor": -115000, "kind": "expense", "spend_type": "exceptional", "category_id": cats["Shopping"]},
        {"account_id": card["id"], "purchase_date": "2026-12-07", "description": "ANKLE FOOT CLINIC", "amount_minor": -28000, "kind": "expense", "spend_type": "exceptional", "category_id": cats["Health"]},
        # Non-spending rows that MUST NOT enter budget totals:
        {"account_id": checking["id"], "purchase_date": "2026-12-15", "posted_date": "2026-12-15", "description": "EMPLOYER PAYROLL", "amount_minor": 400000, "kind": "income", "spend_type": "regular"},
        {"account_id": checking["id"], "purchase_date": "2026-12-18", "posted_date": "2026-12-18", "description": "BANK APY INTEREST", "amount_minor": 1800, "kind": "interest", "spend_type": "regular"},
        {"account_id": checking["id"], "purchase_date": "2026-12-19", "description": "CARD AUTOPAY", "amount_minor": -95000, "kind": "transfer", "spend_type": "regular"},
    ]
    created_dec_ids = {}
    for p in dec_txs:
        r = client.post("/api/v1/transactions", headers=headers, json=p)
        assert r.status_code == 201
        created_dec_ids[p["description"]] = r.json()["data"]["id"]

    # Add a soft-deleted manual row, a pending Plaid-like row, and a manual_recurring $600 schedule (excluded from large_regular_items).
    to_delete_id = client.post(
        "/api/v1/transactions",
        headers=headers,
        json={"account_id": card["id"], "purchase_date": "2026-12-10", "description": "DELETED MISTAKE", "amount_minor": -50000, "kind": "expense", "spend_type": "regular", "category_id": cats["Dining"]},
    ).json()["data"]["id"]
    assert client.delete(f"/api/v1/transactions/{to_delete_id}", headers=headers).status_code == 204

    rec_res = client.post(
        "/api/v1/recurring-expenses",
        headers={**headers, "Idempotency-Key": "11111111-2222-4333-8444-555555555555"},
        json={
            "account_id": card["id"],
            "amount_minor": -60000,
            "description": "MONTHLY DAYCARE",
            "category_id": cats["Housing"],
            "spend_type": "regular",
            "start_date": "2026-12-01",
        },
    )
    assert rec_res.status_code == 201

    with sessions() as db:
        archived_cat = main.Category(name="Old Hobby", archived=True)
        db.add(archived_cat)
        db.flush()
        db.add(
            main.CategoryBudget(category_id=archived_cat.id, is_essential=False, monthly_budget_minor=99999)
        )
        db.add(
            main.Transaction(
                account_id=card["id"],
                amount_minor=-2500,
                purchase_date=date(2026, 12, 3),
                description="OLD HOBBY CHARGE",
                kind="expense",
                spend_type="regular",
                category_id=archived_cat.id,
                source="manual",
                status="posted",
            )
        )
        db.add(
            main.Transaction(
                account_id=card["id"],
                amount_minor=-99900,
                purchase_date=date(2026, 12, 20),
                description="PENDING HOTEL AUTH",
                kind="expense",
                spend_type="regular",
                category_id=cats["Travel"],
                source="plaid",
                status="pending",
            )
        )
        db.commit()

    # 1. Verify ACTUAL basis report and exact reconciliation with /api/v1/reports/monthly.
    monthly_actual = client.get("/api/v1/reports/monthly?month=2026-12&basis=actual").json()["data"]["actual"]
    budget_actual = client.get("/api/v1/reports/budget?month=2026-12&basis=actual").json()["data"]

    assert budget_actual["pace"] == {
        "state": "current",
        "day_of_month": 21,
        "days_in_month": 31,
        "elapsed_ratio_bps": (21 * 10000) // 31,
    }

    summary = budget_actual["summary"]
    assert summary["has_budgets"] is True
    assert summary["budgeted_count"] == 3  # Archived category budget is ignored!
    assert summary["total_budget_minor"] == 50000 + 30000 + 80000
    assert summary["non_essential_budget_minor"] == 50000 + 30000
    assert summary["non_essential_budgeted_spent_minor"] == 32000 - 3000  # Dining $320 + Shopping -$30
    assert summary["non_essential_unbudgeted_spent_minor"] == 24999 + 31000 + 2500  # Subs + Uncat + Archived
    assert summary["non_essential_total_spent_minor"] == summary["non_essential_budgeted_spent_minor"] + summary["non_essential_unbudgeted_spent_minor"]
    assert summary["uncategorized_regular_spent_minor"] == 31000

    assert summary["essential_budget_minor"] == 80000
    assert summary["essential_budgeted_spent_minor"] == 42000
    assert summary["essential_unbudgeted_spent_minor"] == 14000 + 60000  # Utilities + Daycare recurring
    assert summary["essential_total_spent_minor"] == 42000 + 14000 + 60000

    # Exact reconciliation to /reports/monthly!
    assert summary["regular_total_spent_minor"] == monthly_actual["regular_minor"]
    assert summary["exceptional_total_spent_minor"] == monthly_actual["exceptional_minor"]
    assert summary["overall_total_spent_minor"] == monthly_actual["total_expense_minor"]

    # 3-month prior averages (Oct & Nov active -> N=2; Sept empty -> skipped):
    # Oct non-essential = $500, Nov non-essential = $800 -> avg = $650 (65000)
    assert summary["non_essential_3mo_avg_minor"] == 65000
    cat_by_name = {c["category_name"]: c for c in budget_actual["categories"]}
    assert cat_by_name["Dining"]["prior_3mo_regular_avg_minor"] == 50000  # ($400 + $600) / 2
    assert cat_by_name["Groceries"]["prior_3mo_regular_avg_minor"] == 80000  # ($700 + $900) / 2
    assert cat_by_name["Shopping"]["regular_spent_minor"] == -3000  # Net refund preserved
    assert cat_by_name["Shopping"]["exceptional_spent_minor"] == 115000

    # Exceptional spotlight items in Actual basis: Laptop ($1,150) then Clinic ($280).
    assert [i["description"] for i in budget_actual["exceptional_items"]] == [
        "MICRO CENTER LAPTOP",
        "ANKLE FOOT CLINIC",
    ]
    assert [i["contribution_minor"] for i in budget_actual["exceptional_items"]] == [115000, 28000]

    # Large regular items ($250+): Non-essential/Uncategorized first ($310 Mystery, $250 Anniversary Dinner),
    # then Essential ($420 Costco). Excludes $249.99 Cloud Suite and $600 manual_recurring Daycare!
    assert [i["description"] for i in budget_actual["large_regular_items"]] == [
        "MYSTERY ELECTRONICS",
        "ANNIVERSARY DINNER",
        "COSTCO WHOLESALE",
    ]

    # 2. Verify NORMALIZED (Smoothed) basis report includes off-month Nov annual policy ($100 share) and reconciles!
    monthly_norm = client.get("/api/v1/reports/monthly?month=2026-12&basis=normalized").json()["data"]["normalized"]
    budget_norm = client.get("/api/v1/reports/budget?month=2026-12&basis=normalized").json()["data"]
    assert budget_norm["summary"]["regular_total_spent_minor"] == monthly_norm["regular_minor"]
    assert budget_norm["summary"]["exceptional_total_spent_minor"] == monthly_norm["exceptional_minor"]
    assert budget_norm["summary"]["overall_total_spent_minor"] == monthly_norm["total_expense_minor"]
    assert [i["description"] for i in budget_norm["exceptional_items"]] == [
        "MICRO CENTER LAPTOP",
        "ANKLE FOOT CLINIC",
        "ANNUAL HOME POLICY",
    ]
    assert budget_norm["exceptional_items"][2]["contribution_minor"] == 10000

    # 3. Verify past and leap-year future month pacing states.
    past_pace = client.get("/api/v1/reports/budget?month=2026-11").json()["data"]["pace"]
    assert past_pace == {"state": "past", "day_of_month": 30, "days_in_month": 30, "elapsed_ratio_bps": 10000}

    leap_future_pace = client.get("/api/v1/reports/budget?month=2028-02").json()["data"]["pace"]
    assert leap_future_pace == {"state": "future", "day_of_month": None, "days_in_month": 29, "elapsed_ratio_bps": 0}


def test_rule_backup_privacy_and_openapi_export(isolated_budget_app, monkeypatch):
    client, headers, _, tmp_path = isolated_budget_app
    cats = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}
    dining_id = cats["Dining"]

    # Save a private $777.77 monthly budget on Dining and a rule referencing Dining.
    assert client.put(
        "/api/v1/budgets",
        headers=headers,
        json={"items": [{"category_id": dining_id, "is_essential": False, "monthly_budget_minor": 77777}]},
    ).status_code == 200
    assert client.post(
        "/api/v1/rules",
        headers=headers,
        json={"name": "Cafe Rule", "pattern": r".*cafe.*", "category_id": dining_id, "spend_type": "regular", "priority": 50},
    ).status_code == 201

    # Run scripts/backup-rules.py -> must NOT contain 77777 or monthly_budget_minor!
    spec = importlib.util.spec_from_file_location("backup_rules_budget_check", REPO_ROOT / "scripts" / "backup-rules.py")
    assert spec and spec.loader
    backup_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(backup_mod)
    monkeypatch.setattr(backup_mod, "ROOT", tmp_path)
    backup_mod.main()

    backups = list((tmp_path / "var" / "backups").glob("rules-*.json"))
    assert len(backups) == 1
    raw_text = backups[0].read_text(encoding="utf-8")
    assert "77777" not in raw_text
    assert "monthly_budget_minor" not in raw_text
    snapshot = json.loads(raw_text)
    assert set(snapshot["categories"][0].keys()) == {"id", "name", "archived"}

    # Verify OpenAPI schema & export-openapi.py include new typed schemas.
    schema = main.app.openapi()
    assert "/api/v1/budgets" in schema["paths"]
    assert "/api/v1/reports/budget" in schema["paths"]
    for model_name in ("CategoryBudgetOut", "BudgetReportOut", "BudgetSummaryOut", "BudgetCategoryRowOut"):
        assert model_name in schema["components"]["schemas"]

    proc = subprocess.run(
        [sys.executable, str(REPO_ROOT / "scripts" / "export-openapi.py")],
        capture_output=True,
        text=True,
        check=True,
    )
    exported = json.loads(proc.stdout)
    assert "/api/v1/budgets" in exported["paths"]
    assert "/api/v1/reports/budget" in exported["paths"]
