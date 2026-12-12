"""Tests for mobile/Tailscale backend readiness (allowlists, HTTPS cookies, pagination, async Plaid sync jobs, OpenAPI)."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from datetime import date
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

os.environ["CLONARCH_DATA_DIR"] = tempfile.mkdtemp(prefix="clonarch-mobile-test-")

import pytest
from cryptography.fernet import Fernet
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

import clonarch.main as main


@pytest.fixture
def isolated_mobile_app(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path}/mobile.sqlite3", connect_args={"check_same_thread": False, "timeout": 20})
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "SessionLocal", sessions)
    main.csrf_sessions.clear()
    with main.sync_jobs_lock:
        main.sync_jobs.clear()
    with TestClient(main.app, base_url="http://192.168.105.10:8787") as client:
        ctx = client.get("/api/v1/context")
        headers = {"Origin": "http://192.168.105.10:8787", "X-CSRF-Token": ctx.headers["x-csrf-token"]}
        yield client, headers, sessions


def test_allowlist_parsers_enforce_exact_entries_and_reject_wildcards():
    hosts = main._parse_allowed_hosts(
        "clonarch.tailnet.ts.net, 100.64.0.10:8787",
        default_host="192.168.105.10",
        default_port=8787,
    )
    assert "clonarch.tailnet.ts.net" in hosts
    assert "100.64.0.10:8787" in hosts
    assert main._host_is_allowed("clonarch.tailnet.ts.net", hosts)
    assert main._host_is_allowed("clonarch.tailnet.ts.net:443", hosts)
    assert main._host_is_allowed("100.64.0.10:8787", hosts)
    assert not main._host_is_allowed("100.64.0.10:9999", hosts)
    assert not main._host_is_allowed("evil.example", hosts)
    assert not main._host_is_allowed("", hosts)

    for bad_host in ("*", "*.ts.net", "https://clonarch.ts.net", "a/b", "host name"):
        with pytest.raises(RuntimeError):
            main._parse_allowed_hosts(bad_host, default_host="192.168.105.10", default_port=8787)

    origins = main._parse_allowed_origins(
        "https://Clonarch.Tailnet.ts.net/ , http://100.64.0.10:8787",
        default_origin="http://192.168.105.10:8787",
    )
    assert "https://clonarch.tailnet.ts.net" in origins
    assert "http://100.64.0.10:8787" in origins
    assert "http://192.168.105.10:8787" in origins

    for bad_origin in ("*", "https://*.ts.net", "ftp://example.com", "https://example.com/path", "https://user@example.com"):
        with pytest.raises(RuntimeError):
            main._parse_allowed_origins(bad_origin, default_origin="http://192.168.105.10:8787")


def test_tailscale_host_origin_https_cookies_and_foreign_origin_blocking(isolated_mobile_app, monkeypatch):
    client, _, _ = isolated_mobile_app
    # Disallowed host returns JSON 400.
    bad_host_resp = client.get("/api/v1/health/ready", headers={"Host": "untrusted.example"})
    assert bad_host_resp.status_code == 400
    assert bad_host_resp.json()["error"]["code"] == "INVALID_HOST"
    assert bad_host_resp.headers["Cache-Control"] == "no-store"

    # Explicit foreign Origin on read is rejected.
    foreign_read = client.get("/api/v1/accounts", headers={"Origin": "https://evil.example"})
    assert foreign_read.status_code == 403
    assert foreign_read.json()["error"]["code"] == "FOREIGN_ORIGIN"

    # Plain HTTP context cookie is not marked Secure.
    http_ctx = client.get("/api/v1/context")
    assert http_ctx.status_code == 200
    assert "secure" not in http_ctx.headers.get("set-cookie", "").lower()

    # Configure Tailscale HTTPS hostname/origin and verify both reads, CSRF writes, and Secure cookie.
    monkeypatch.setattr(main, "ALLOWED_HOSTS", main.ALLOWED_HOSTS | {"clonarch.tailnet.ts.net"})
    monkeypatch.setattr(main, "ALLOWED_ORIGINS", main.ALLOWED_ORIGINS | {"https://clonarch.tailnet.ts.net"})
    with TestClient(main.app, base_url="https://clonarch.tailnet.ts.net") as ts_client:
        ts_ctx = ts_client.get("/api/v1/context")
        assert ts_ctx.status_code == 200
        assert "secure" in ts_ctx.headers.get("set-cookie", "").lower()
        ts_headers = {"Origin": "https://clonarch.tailnet.ts.net", "X-CSRF-Token": ts_ctx.headers["x-csrf-token"]}
        created = ts_client.post("/api/v1/accounts", headers=ts_headers, json={"name": "Tailscale Wallet", "kind": "cash"})
        assert created.status_code == 201, created.text
        assert created.json()["data"]["name"] == "Tailscale Wallet"

    # Loopback reverse proxy (e.g., tailscale serve) X-Forwarded-Proto=https sets Secure; non-loopback spoof does not.
    loopback_req = SimpleNamespace(
        url=SimpleNamespace(scheme="http"),
        client=SimpleNamespace(host="127.0.0.1"),
        headers={"x-forwarded-proto": "https"},
    )
    lan_spoof_req = SimpleNamespace(
        url=SimpleNamespace(scheme="http"),
        client=SimpleNamespace(host="192.168.105.50"),
        headers={"x-forwarded-proto": "https"},
    )
    assert main._is_https_request(loopback_req) is True
    assert main._is_https_request(lan_spoof_req) is False


def test_transactions_offset_pagination(isolated_mobile_app):
    client, headers, _ = isolated_mobile_app
    account = client.get("/api/v1/accounts").json()["data"][0]
    for day in range(1, 6):
        resp = client.post(
            "/api/v1/transactions",
            headers=headers,
            json={
                "account_id": account["id"],
                "amount_minor": -100 * day,
                "purchase_date": f"2026-06-0{day}",
                "description": f"Paged purchase {day}",
                "kind": "expense",
            },
        )
        assert resp.status_code == 201

    p1 = client.get("/api/v1/transactions?month=2026-06&limit=2&offset=0").json()["data"]
    p2 = client.get("/api/v1/transactions?month=2026-06&limit=2&offset=2").json()["data"]
    p3 = client.get("/api/v1/transactions?month=2026-06&limit=2&offset=4").json()["data"]
    assert [len(p1), len(p2), len(p3)] == [2, 2, 1]
    all_rows = p1 + p2 + p3
    assert [r["purchase_date"] for r in all_rows] == ["2026-06-05", "2026-06-04", "2026-06-03", "2026-06-02", "2026-06-01"]
    assert len({r["id"] for r in all_rows}) == 5
    assert client.get("/api/v1/transactions?offset=-1").status_code == 422


def test_async_plaid_sync_jobs_coalesce_succeed_and_handle_errors(isolated_mobile_app, monkeypatch):
    client, headers, sessions = isolated_mobile_app
    fernet = Fernet(Fernet.generate_key())
    monkeypatch.setattr(main, "plaid_configuration", lambda: ({"environment": "production"}, fernet))

    with sessions() as db:
        card = main.Account(name="Async Card", owner="Household", kind="credit_card")
        db.add(card)
        db.flush()
        conn1 = main.PlaidConnection(item_id="async-item-1", access_token_encrypted=fernet.encrypt(b"tok-1").decode())
        conn2 = main.PlaidConnection(item_id="async-item-2", access_token_encrypted=fernet.encrypt(b"tok-2").decode())
        db.add_all([conn1, conn2])
        db.flush()
        db.add(main.PlaidAccountLink(connection_id=conn1.id, external_account_id="ext-async-card", account_id=card.id))
        db.commit()
        conn1_id, conn2_id = conn1.id, conn2.id

    # Unknown connection -> 404; unknown job -> 404.
    assert client.post("/api/v1/plaid/missing-conn/sync-jobs", headers=headers, json={}).status_code == 404
    assert client.get("/api/v1/plaid/sync-jobs/missing-job").status_code == 404

    started = threading.Event()
    release = threading.Event()
    call_count = 0

    def slow_plaid_api(_endpoint, _payload):
        nonlocal call_count
        call_count += 1
        started.set()
        release.wait(timeout=5)
        return {
            "added": [
                {
                    "transaction_id": "async-tx-1",
                    "account_id": "ext-async-card",
                    "amount": Decimal("42.50"),
                    "iso_currency_code": "USD",
                    "name": "ASYNC COFFEE",
                    "date": "2026-07-10",
                    "authorized_date": "2026-07-09",
                    "pending": False,
                }
            ],
            "modified": [],
            "removed": [],
            "next_cursor": "async-cursor-1",
            "has_more": False,
            "transactions_update_status": "HISTORICAL_UPDATE_COMPLETE",
        }

    monkeypatch.setattr(main, "plaid_api", slow_plaid_api)

    job_resp = client.post(f"/api/v1/plaid/{conn1_id}/sync-jobs", headers=headers, json={})
    assert job_resp.status_code == 202, job_resp.text
    job = job_resp.json()["data"]
    assert job["state"] == "running" and job["connection_id"] == conn1_id
    assert started.wait(timeout=3)

    # Duplicate request for same connection coalesces onto the running job.
    coalesced = client.post(f"/api/v1/plaid/{conn1_id}/sync-jobs", headers=headers, json={})
    assert coalesced.status_code == 202
    assert coalesced.json()["data"]["id"] == job["id"]

    # Different connection while sync lock is held returns 409.
    conflict = client.post(f"/api/v1/plaid/{conn2_id}/sync-jobs", headers=headers, json={})
    assert conflict.status_code == 409

    release.set()
    final = None
    for _ in range(100):
        poll = client.get(f"/api/v1/plaid/sync-jobs/{job['id']}")
        assert poll.status_code == 200
        final = poll.json()["data"]
        if final["state"] != "running":
            break
        time.sleep(0.02)
    assert final and final["state"] == "succeeded"
    assert final["result"]["added"] == 1
    assert final["finished_at"].endswith("Z")
    assert call_count == 1

    # Failure path: records redacted error, sets connection state=error, and releases sync lock.
    def failing_plaid_api(_endpoint, _payload):
        raise HTTPException(503, "Plaid could not be reached; retry later")

    monkeypatch.setattr(main, "plaid_api", failing_plaid_api)
    fail_resp = client.post(f"/api/v1/plaid/{conn1_id}/sync-jobs", headers=headers, json={})
    assert fail_resp.status_code == 202
    fail_job_id = fail_resp.json()["data"]["id"]
    failed = None
    for _ in range(100):
        failed = client.get(f"/api/v1/plaid/sync-jobs/{fail_job_id}").json()["data"]
        if failed["state"] != "running":
            break
        time.sleep(0.02)
    assert failed and failed["state"] == "failed"
    assert failed["error"]["code"] == "HTTP_503"
    with sessions() as db:
        refreshed = db.get(main.PlaidConnection, conn1_id)
        assert refreshed.state == "error"
        assert "Plaid could not be reached" in (refreshed.last_error_code or "")
    # Lock was released cleanly.
    assert main.plaid_sync_lock.acquire(blocking=False)
    main.plaid_sync_lock.release()


def test_typed_openapi_schema_and_export_script():
    schema = main.app.openapi()
    paths = schema["paths"]
    assert "/{path}" not in paths
    assert "/api/v1/transactions" in paths
    assert "/api/v1/plaid/{connection_id}/sync-jobs" in paths
    assert "/api/v1/plaid/sync-jobs/{job_id}" in paths
    components = schema["components"]["schemas"]
    for expected in ("TransactionOut", "MonthlyReportOut", "TrendsReportOut", "PlaidSyncJobOut", "RecurringExpenseOut"):
        assert expected in components

    script = Path(__file__).resolve().parents[2] / "scripts" / "export-openapi.py"
    result = subprocess.run([sys.executable, str(script)], capture_output=True, text=True, check=True)
    exported = json.loads(result.stdout)
    assert exported["info"]["title"] == "Clonarch"
    assert "/api/v1/transactions" in exported["paths"]
