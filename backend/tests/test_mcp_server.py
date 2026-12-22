"""Synthetic tests for scripts/clonarch-mcp.py stdio MCP server.

Verifies MCP JSON-RPC 2.0 protocol framing, read-only SQLite enforcement,
Plaid token non-exposure, outlier/recurring heuristics, and exact-cent
reconciliation against Clonarch's FastAPI reporting routes.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import uuid
from datetime import datetime
from pathlib import Path

os.environ.setdefault("CLONARCH_DATA_DIR", tempfile.mkdtemp(prefix="clonarch-mcp-test-"))

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import clonarch.main as main

REPO_ROOT = Path(__file__).resolve().parents[2]
MCP_SCRIPT = REPO_ROOT / "scripts" / "clonarch-mcp.py"


def _load_mcp_module():
    spec = importlib.util.spec_from_file_location("clonarch_mcp", MCP_SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


mcp_mod = _load_mcp_module()


@pytest.fixture
def synthetic_ledger(tmp_path, monkeypatch):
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
    monkeypatch.setenv("CLONARCH_TIMEZONE", "America/New_York")
    main.csrf_sessions.clear()

    with TestClient(main.app, base_url="http://192.168.105.10:8787") as client:
        ctx = client.get("/api/v1/context")
        assert ctx.status_code == 200
        headers = {"Origin": "http://192.168.105.10:8787", "X-CSRF-Token": ctx.headers["x-csrf-token"]}

        accounts = client.get("/api/v1/accounts").json()["data"]
        card = next(a for a in accounts if a["kind"] == "credit_card")
        checking = next(a for a in accounts if a["kind"] == "checking")
        categories = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}

        # 3 baseline months (2026-08, 2026-09, 2026-10) + target month (2026-11).
        # Earlier months (2026-05..2026-07) are intentionally empty to test active-month baseline filtering.
        baseline_txs = [
            # Steady subscription across all 4 months ($15.99/mo)
            {"account_id": card["id"], "purchase_date": "2026-08-05", "description": "NETFLIX.COM 8005551212", "amount_minor": -1599, "kind": "expense", "spend_type": "regular", "category_id": categories["Subscriptions"]},
            {"account_id": card["id"], "purchase_date": "2026-09-05", "description": "NETFLIX.COM 8005559999", "amount_minor": -1599, "kind": "expense", "spend_type": "regular", "category_id": categories["Subscriptions"]},
            {"account_id": card["id"], "purchase_date": "2026-10-05", "description": "NETFLIX.COM 8005553333", "amount_minor": -1599, "kind": "expense", "spend_type": "regular", "category_id": categories["Subscriptions"]},
            {"account_id": card["id"], "purchase_date": "2026-11-05", "description": "NETFLIX.COM 8005554444", "amount_minor": -1599, "kind": "expense", "spend_type": "regular", "category_id": categories["Subscriptions"]},
            # Normal groceries (~$200/mo) across store numbers
            {"account_id": card["id"], "purchase_date": "2026-08-12", "description": "TRADER JOES #104", "amount_minor": -20000, "kind": "expense", "spend_type": "regular", "category_id": categories["Groceries"]},
            {"account_id": card["id"], "purchase_date": "2026-09-12", "description": "TRADER JOES #209", "amount_minor": -21000, "kind": "expense", "spend_type": "regular", "category_id": categories["Groceries"]},
            {"account_id": card["id"], "purchase_date": "2026-10-12", "description": "TRADER JOES #104", "amount_minor": -19000, "kind": "expense", "spend_type": "regular", "category_id": categories["Groceries"]},
            {"account_id": card["id"], "purchase_date": "2026-11-12", "description": "TRADER JOES #315", "amount_minor": -20500, "kind": "expense", "spend_type": "regular", "category_id": categories["Groceries"]},
            # Normal dining ($40-$50/mo in Aug-Oct), then a huge $320 dining spike + frequent Cava runs in Nov
            {"account_id": card["id"], "purchase_date": "2026-08-18", "description": "TST* CAVA 0142", "amount_minor": -4000, "kind": "expense", "spend_type": "regular", "category_id": categories["Dining"]},
            {"account_id": card["id"], "purchase_date": "2026-09-18", "description": "TST* CAVA 0188", "amount_minor": -5000, "kind": "expense", "spend_type": "regular", "category_id": categories["Dining"]},
            {"account_id": card["id"], "purchase_date": "2026-10-18", "description": "TST* CAVA 0142", "amount_minor": -4500, "kind": "expense", "spend_type": "regular", "category_id": categories["Dining"]},
            {"account_id": card["id"], "purchase_date": "2026-11-04", "description": "TST* CAVA 0142", "amount_minor": -1800, "kind": "expense", "spend_type": "regular", "category_id": categories["Dining"]},
            {"account_id": card["id"], "purchase_date": "2026-11-14", "description": "STEAKHOUSE PRIME NYC", "amount_minor": -32000, "kind": "expense", "spend_type": "regular", "category_id": categories["Dining"]},
            # Refund in Nov groceries
            {"account_id": card["id"], "purchase_date": "2026-11-15", "description": "TRADER JOES #315 RETURN", "amount_minor": 1500, "kind": "refund", "spend_type": "regular", "category_id": categories["Groceries"]},
            # Exceptional travel purchase in Nov ($600) + uncategorized expense ($75)
            {"account_id": card["id"], "purchase_date": "2026-11-20", "description": "DELTA AIR LINES", "amount_minor": -60000, "kind": "expense", "spend_type": "exceptional", "category_id": categories["Travel"], "event": "Thanksgiving"},
            {"account_id": card["id"], "purchase_date": "2026-11-22", "description": "MYSTERY HARDWARE LLC", "amount_minor": -7500, "kind": "expense", "spend_type": "regular"},
            # Paycheck authorized Oct 31, posted Nov 1 -> counts as Nov income!
            {"account_id": checking["id"], "purchase_date": "2026-10-31", "posted_date": "2026-11-01", "description": "ACME PAYROLL", "amount_minor": 450000, "kind": "income", "spend_type": "regular"},
            # Interest and transfer in Nov -> excluded from spending and income
            {"account_id": checking["id"], "purchase_date": "2026-11-28", "posted_date": "2026-11-28", "description": "SAVINGS INTEREST", "amount_minor": 1425, "kind": "interest", "spend_type": "regular"},
            {"account_id": checking["id"], "purchase_date": "2026-11-25", "description": "CHASE AUTOPAY", "amount_minor": -120000, "kind": "transfer", "spend_type": "regular"},
        ]
        for payload in baseline_txs:
            res = client.post("/api/v1/transactions", headers=headers, json=payload)
            assert res.status_code == 201, res.text

        # Annual insurance bill purchased in 2026-10 ($1,200.00) spread across 12 months (2026-10..2027-10 -> $100/mo)
        ins_res = client.post(
            "/api/v1/transactions",
            headers=headers,
            json={
                "account_id": card["id"],
                "purchase_date": "2026-10-10",
                "description": "ANNUAL HOME INSURANCE",
                "amount_minor": -120000,
                "kind": "expense",
                "spend_type": "regular",
                "category_id": categories["Insurance"],
            },
        )
        assert ins_res.status_code == 201
        ins_id = ins_res.json()["data"]["id"]
        alloc_res = client.put(
            f"/api/v1/transactions/{ins_id}/allocation",
            headers=headers,
            json={"start_month": "2026-10", "end_month_exclusive": "2027-10"},
        )
        assert alloc_res.status_code == 200

        # Deleted manual row -> must never enter MCP reports
        del_res = client.post(
            "/api/v1/transactions",
            headers=headers,
            json={
                "account_id": card["id"],
                "purchase_date": "2026-11-09",
                "description": "ACCIDENTAL DUPLICATE ENTRY",
                "amount_minor": -99999,
                "kind": "expense",
                "spend_type": "regular",
            },
        )
        assert del_res.status_code == 201
        assert client.delete(f"/api/v1/transactions/{del_res.json()['data']['id']}", headers=headers).status_code == 204

        # Active manual recurring schedule (start in future or current so we verify template visibility)
        rec_res = client.post(
            "/api/v1/recurring-expenses",
            headers={**headers, "Idempotency-Key": str(uuid.uuid4())},
            json={
                "account_id": checking["id"],
                "amount_minor": -8500,
                "description": "LOCAL GYM MEMBERSHIP",
                "category_id": categories["Health"],
                "spend_type": "regular",
                "start_date": "2026-11-01",
            },
        )
        assert rec_res.status_code == 201

        # Seed a pending Plaid row and a PlaidConnection with a fake encrypted secret to test redaction & exclusion.
        with sessions() as db:
            db.add(
                main.Transaction(
                    account_id=card["id"],
                    amount_minor=-55500,
                    purchase_date=datetime(2026, 11, 29).date(),
                    description="PENDING HOTEL HOLD",
                    kind="expense",
                    spend_type="regular",
                    source="plaid",
                    status="pending",
                )
            )
            db.add(
                main.PlaidConnection(
                    item_id="item-synthetic-1",
                    institution_name="Chase",
                    access_token_encrypted="SUPER_SECRET_ENCRYPTED_TOKEN_DO_NOT_LEAK",
                    cursor="SECRET_SYNC_CURSOR_VALUE",
                    update_status="HISTORICAL_UPDATE_COMPLETE",
                    state="active",
                    last_success_at=datetime(2026, 11, 30, 12, 0, 0),
                )
            )
            db.commit()

        yield client, headers, db_file, data_dir, categories


def test_mcp_spending_summary_reconciles_to_exact_cent_with_rest_reports(synthetic_ledger):
    client, _, db_file, _, _ = synthetic_ledger

    rest_monthly = client.get("/api/v1/reports/monthly?month=2026-11").json()["data"]
    rest_trends_act = client.get("/api/v1/reports/trends?end_month=2026-11&months=6&basis=actual").json()["data"]
    rest_trends_nrm = client.get("/api/v1/reports/trends?end_month=2026-11&months=6&basis=normalized").json()["data"]

    summary = mcp_mod.invoke_tool(
        "spending_summary",
        {"month": "2026-11", "basis": "both", "baseline_months": 6},
        db_path=db_file,
    )

    # Exact reconciliation on actual totals
    act = summary["totals"]["actual"]
    assert act["regular"]["minor"] == rest_monthly["actual"]["regular_minor"]
    assert act["exceptional"]["minor"] == rest_monthly["actual"]["exceptional_minor"]
    assert act["total_spending"]["minor"] == rest_monthly["actual"]["total_expense_minor"]
    assert act["income"]["minor"] == rest_monthly["actual"]["income_minor"] == 450000
    assert act["recorded_surplus"]["minor"] == rest_monthly["actual"]["recorded_surplus_minor"]
    assert act["excluded_interest"]["minor"] == 1425
    assert act["excluded_transfers_out"]["minor"] == 120000

    # Exact reconciliation on normalized (smoothed) totals (includes $100/mo from Oct insurance bill!)
    nrm = summary["totals"]["normalized"]
    assert nrm["regular"]["minor"] == rest_monthly["normalized"]["regular_minor"]
    assert nrm["exceptional"]["minor"] == rest_monthly["normalized"]["exceptional_minor"]
    assert nrm["total_spending"]["minor"] == rest_monthly["normalized"]["total_expense_minor"]
    assert nrm["total_spending"]["minor"] == act["total_spending"]["minor"] + 10000

    # Exact category-level reconciliation against /api/v1/reports/monthly
    rest_by_cat = {row["category_id"]: row for row in rest_monthly["by_category"]}
    mcp_by_cat = {row["category_id"]: row for row in summary["by_category"]}
    for cat_id, rest_cat in rest_by_cat.items():
        assert mcp_by_cat[cat_id]["actual_minor"] == rest_cat["actual_minor"]
        assert mcp_by_cat[cat_id]["normalized_minor"] == rest_cat["normalized_minor"]

    # Exact multi-month trend reconciliation against /api/v1/reports/trends
    for rest_act_pt, rest_nrm_pt in zip(rest_trends_act["months"], rest_trends_nrm["months"]):
        m = rest_act_pt["month"]
        mcp_pt = next(p for p in summary["monthly_trend"] if p["month"] == m)
        expected_act = (
            rest_act_pt["regular_expense_minor"]
            - rest_act_pt["regular_refund_minor"]
            + rest_act_pt["exceptional_expense_minor"]
            - rest_act_pt["exceptional_refund_minor"]
        )
        expected_nrm = (
            rest_nrm_pt["regular_expense_minor"]
            - rest_nrm_pt["regular_refund_minor"]
            + rest_nrm_pt["exceptional_expense_minor"]
            - rest_nrm_pt["exceptional_refund_minor"]
        )
        assert mcp_pt["actual_total_spending_minor"] == expected_act
        assert mcp_pt["normalized_total_spending_minor"] == expected_nrm
        assert mcp_pt["income_minor"] == rest_act_pt["income_minor"]

    # Empty pre-history months (2026-05..2026-07) must be excluded from active baseline averages
    assert summary["baseline_comparison"]["active_prior_months_used"] == ["2026-08", "2026-09", "2026-10"]


def test_mcp_find_outliers_and_merchant_recurring_breakdown(synthetic_ledger):
    _, _, db_file, _, _ = synthetic_ledger

    outliers = mcp_mod.invoke_tool(
        "find_outliers",
        {"month": "2026-11", "basis": "normalized", "baseline_months": 6},
        db_path=db_file,
    )
    spike_cats = [s["category"] for s in outliers["category_spikes"]]
    assert "Dining" in spike_cats
    dining_spike = next(s for s in outliers["category_spikes"] if s["category"] == "Dining")
    assert dining_spike["top_drivers"][0]["description"] == "STEAKHOUSE PRIME NYC"

    # Largest regular transaction flags Steakhouse vs typical Dining ticket & unallocated >=$300 signal
    top_reg = outliers["largest_regular_transactions"][0]
    assert top_reg["description"] == "STEAKHOUSE PRIME NYC"
    assert len(top_reg["outlier_signals"]) >= 1

    # Exceptional transactions separated cleanly
    assert len(outliers["exceptional_transactions"]) == 1
    assert outliers["exceptional_transactions"][0]["description"] == "DELTA AIR LINES"

    # New merchant detected
    new_merchants = {m["merchant"]: m for m in outliers["new_or_surging_merchants"]}
    assert "STEAKHOUSE PRIME NYC" in new_merchants
    assert new_merchants["STEAKHOUSE PRIME NYC"]["status"] == "new_in_window"

    # Merchant & recurring breakdown groups store-numbered Trader Joe's and Cava, and detects Netflix
    merch = mcp_mod.invoke_tool(
        "merchant_and_recurring_breakdown",
        {"end_month": "2026-11", "months": 4, "spend_type": "regular"},
        db_path=db_file,
    )
    assert any(s["description"] == "LOCAL GYM MEMBERSHIP" for s in merch["active_manual_recurring_schedules"])

    top_by_spend = {m["merchant"].upper(): m for m in merch["top_merchants_by_spend"]}
    assert "TRADER JOES" in top_by_spend
    assert top_by_spend["TRADER JOES"]["expense_count"] == 4
    assert top_by_spend["TRADER JOES"]["refund_count"] == 1
    # 20000 + 21000 + 19000 + 20500 - 1500 = 79000 ($790.00)
    assert top_by_spend["TRADER JOES"]["net_spending"]["minor"] == 79000

    recurring_names = [m["merchant"].upper() for m in merch["detected_recurring_merchants"]]
    assert any("NETFLIX" in name for name in recurring_names)

    freq_names = {m["merchant"].upper(): m for m in merch["high_frequency_merchants"]}
    assert "CAVA" in freq_names
    assert freq_names["CAVA"]["expense_count"] == 4


def test_mcp_search_hygiene_readonly_and_secret_safety(synthetic_ledger):
    _, _, db_file, _, _ = synthetic_ledger

    # Regex search across months with min_amount_usd
    res = mcp_mod.invoke_tool(
        "search_transactions",
        {"query": r"trader\s+joes|steakhouse", "mode": "regex", "min_amount_usd": 195.50},
        db_path=db_file,
    )
    assert res["total_matches"] == 4  # Three TJ >= $200 + Steakhouse $320 (excludes $190 TJ and $15 refund)
    assert res["matching_totals"]["net_spending"]["minor"] == 20000 + 21000 + 20500 + 32000

    # Invalid RE2 lookahead returns ToolInputError
    with pytest.raises(mcp_mod.ToolInputError):
        mcp_mod.invoke_tool("search_transactions", {"query": "(?=bad)", "mode": "regex"}, db_path=db_file)

    # Hygiene report checks uncategorized, pending exclusions, and never leaks encrypted Plaid tokens/cursors
    hygiene = mcp_mod.invoke_tool("ledger_health_and_hygiene", {}, db_path=db_file)
    serialized = json.dumps(hygiene)
    assert "SUPER_SECRET_ENCRYPTED_TOKEN_DO_NOT_LEAK" not in serialized
    assert "SECRET_SYNC_CURSOR_VALUE" not in serialized
    assert hygiene["plaid_connections"][0]["institution_name"] == "Chase"
    assert hygiene["transaction_counts"]["pending_excluded_from_settled_totals"] == 1
    assert hygiene["transaction_counts"]["deleted_manual"] == 1
    assert hygiene["classification_hygiene"]["uncategorized_all_time"]["count"] == 1
    assert hygiene["classification_hygiene"]["uncategorized_all_time"]["net_spending"]["minor"] == 7500

    # Read-only SQLite connection physically blocks writes
    conn = mcp_mod.open_readonly_db(db_file)
    try:
        with pytest.raises(sqlite3.OperationalError):
            conn.execute("DELETE FROM transactions")
    finally:
        conn.close()


def test_mcp_stdio_subprocess_jsonrpc_and_content_length_framing(synthetic_ledger):
    _, _, db_file, data_dir, _ = synthetic_ledger

    env = {
        **os.environ,
        "CLONARCH_DATA_DIR": str(data_dir),
        "CLONARCH_TIMEZONE": "America/New_York",
    }
    requests = [
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "pytest"}},
        },
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "spending_summary", "arguments": {"month": "2026-11", "basis": "normalized"}},
        },
        {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {"name": "spending_summary", "arguments": {"month": "not-a-month"}},
        },
        {"jsonrpc": "2.0", "id": 5, "method": "unknown/method"},
    ]
    stdin_bytes = "".join(json.dumps(r) + "\n" for r in requests).encode("utf-8")

    proc = subprocess.run(
        [sys.executable, str(MCP_SCRIPT)],
        input=stdin_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        timeout=15,
        check=True,
    )
    lines = [json.loads(line) for line in proc.stdout.decode("utf-8").splitlines() if line.strip()]
    # 5 requests with id -> 5 responses (notification produces no response)
    assert [msg["id"] for msg in lines] == [1, 2, 3, 4, 5]
    assert lines[0]["result"]["protocolVersion"] == "2025-03-26"
    assert lines[0]["result"]["serverInfo"]["name"] == "clonarch"

    tools = lines[1]["result"]["tools"]
    assert {t["name"] for t in tools} == {
        "spending_summary",
        "find_outliers",
        "merchant_and_recurring_breakdown",
        "search_transactions",
        "ledger_health_and_hygiene",
    }
    # Ensure all schema property types are scalar strings for strict FunctionDeclaration compatibility
    for tool in tools:
        for prop in tool["inputSchema"]["properties"].values():
            assert isinstance(prop["type"], str)

    assert lines[2]["result"]["isError"] is False
    summary_payload = json.loads(lines[2]["result"]["content"][0]["text"])
    assert summary_payload["month"] == "2026-11"

    assert lines[3]["result"]["isError"] is True
    assert "YYYY-MM" in lines[3]["result"]["content"][0]["text"]
    assert lines[4]["error"]["code"] == -32601

    # Also verify Content-Length framing round-trip in-memory
    ping_body = json.dumps({"jsonrpc": "2.0", "id": 99, "method": "ping"}).encode("utf-8")
    framed_in = io.BytesIO(f"Content-Length: {len(ping_body)}\r\n\r\n".encode("ascii") + ping_body)
    framed_out = io.BytesIO()
    mcp_mod.serve_stdio(db_path=db_file, stdin=framed_in, stdout=framed_out)
    raw_reply = framed_out.getvalue()
    assert raw_reply.startswith(b"Content-Length: ")
    _, body = raw_reply.split(b"\r\n\r\n", 1)
    assert json.loads(body.decode("utf-8")) == {"jsonrpc": "2.0", "id": 99, "result": {}}
