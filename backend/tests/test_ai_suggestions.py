"""Tests for AI rule suggestions inbox and automatic history application."""
import os
import tempfile
from datetime import date

os.environ["CLONARCH_DATA_DIR"] = tempfile.mkdtemp(prefix="clonarch-ai-sug-test-")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import clonarch.main as main


@pytest.fixture
def sug_app(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path}/ai_sug.sqlite3", connect_args={"check_same_thread": False, "timeout": 20})
    sessions = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(main, "engine", engine)
    monkeypatch.setattr(main, "SessionLocal", sessions)
    main.csrf_sessions.clear()
    with TestClient(main.app, base_url="http://192.168.105.10:8787") as client:
        ctx = client.get("/api/v1/context")
        headers = {"Origin": "http://192.168.105.10:8787", "X-CSRF-Token": ctx.headers["x-csrf-token"]}
        account = client.get("/api/v1/accounts").json()["data"][0]
        cats = {c["name"]: c["id"] for c in client.get("/api/v1/categories").json()["data"]}
        yield client, headers, sessions, account["id"], cats


def test_ai_suggestion_lifecycle_dedupe_approve_autoapply_and_fk_safe_rule_delete(sug_app):
    client, headers, sessions, account_id, cats = sug_app
    with sessions() as db:
        t1 = main.Transaction(
            account_id=account_id, amount_minor=-3100, purchase_date=date(2026, 11, 11),
            description="SMCWLH MUSEUM", merchant="Smcwlh Museum", kind="expense", status="posted", source="plaid",
        )
        t2 = main.Transaction(
            account_id=account_id, amount_minor=-3500, purchase_date=date(2026, 10, 29),
            description="RUNWAY PRO PLAN", merchant="Runway", kind="expense", status="posted", source="plaid",
        )
        t_rec = main.Transaction(
            account_id=account_id, amount_minor=-1000, purchase_date=date(2026, 11, 1),
            description="SMCWLH MUSEUM MONTHLY", kind="expense", status="posted", source="manual_recurring", rule_locked=True,
        )
        db.add_all([t1, t2, t_rec])
        db.commit()
        t1_id, t2_id, t_rec_id = t1.id, t2.id, t_rec.id

    # Submit proposal
    created = client.post("/api/v1/ai-suggestions", headers=headers, json={
        "name": "SMCWLH Museum",
        "pattern": r".*smcwlh\s+museum.*",
        "category_id": cats["Other"],
        "spend_type": "regular",
        "rationale": "Southern Museum of Civil War & Locomotive History in Kennesaw, GA.",
        "confidence": "high",
        "sample_transaction_ids": [t1_id],
        "source_model": "test-agent",
    })
    assert created.status_code == 201, created.text
    sug = created.json()["data"]
    assert sug["match_uncategorized_count"] == 1
    assert sug["conflict_count"] == 0
    assert len(sug["sample_transactions"]) == 1 and sug["sample_transactions"][0]["id"] == t1_id

    # Duplicate pending pattern rejected with 409
    dup = client.post("/api/v1/ai-suggestions", headers=headers, json={
        "name": "Dup Museum", "pattern": r".*SMCWLH\s+MUSEUM.*", "category_id": cats["Other"],
    })
    assert dup.status_code == 409

    # Approve while changing category to Travel & spend_type to exceptional -> auto-applies to history!
    approved = client.post(f"/api/v1/ai-suggestions/{sug['id']}/approve", headers=headers, json={
        "category_id": cats["Travel"], "spend_type": "exceptional",
    })
    assert approved.status_code == 201, approved.text
    assert approved.json()["data"]["changed"] == 1
    rule_id = approved.json()["data"]["rule_id"]

    with sessions() as db:
        assert db.get(main.Transaction, t1_id).category_id == cats["Travel"]
        assert db.get(main.Transaction, t1_id).spend_type == "exceptional"
        # Manual recurring transaction remains protected
        assert db.get(main.Transaction, t_rec_id).category_id is None

    # Pending list is now empty; re-approving returns 409; same pattern blocked as active rule (409)
    assert client.get("/api/v1/ai-suggestions").json()["data"] == []
    assert client.post(f"/api/v1/ai-suggestions/{sug['id']}/approve", headers=headers, json={}).status_code == 409
    assert client.post("/api/v1/ai-suggestions", headers=headers, json={
        "name": "Again", "pattern": r".*smcwlh\s+museum.*", "category_id": cats["Travel"],
    }).status_code == 409

    # Deleting the created rule succeeds cleanly even with PRAGMA foreign_keys=ON
    assert client.delete(f"/api/v1/rules/{rule_id}", headers=headers).status_code == 200

    # Dismissing blocks future re-suggestion of the same pattern
    s2 = client.post("/api/v1/ai-suggestions", headers=headers, json={
        "name": "Runway", "pattern": r".*runway\s+pro\s+plan.*", "category_id": cats["Subscriptions"],
        "sample_transaction_ids": [t2_id],
    }).json()["data"]
    assert client.post(f"/api/v1/ai-suggestions/{s2['id']}/dismiss", headers=headers, json={}).status_code == 200
    assert client.post("/api/v1/ai-suggestions", headers=headers, json={
        "name": "Runway again", "pattern": r".*runway\s+pro\s+plan.*", "category_id": cats["Subscriptions"],
    }).status_code == 409


def test_approve_all_and_manual_rule_auto_apply_to_history(sug_app):
    client, headers, sessions, account_id, cats = sug_app
    with sessions() as db:
        a = main.Transaction(account_id=account_id, amount_minor=-1200, purchase_date=date(2026, 11, 1),
                             description="LOCAL CAFE", kind="expense", status="posted", source="plaid")
        b = main.Transaction(account_id=account_id, amount_minor=-4500, purchase_date=date(2026, 11, 2),
                             description="METRO PARKING", kind="expense", status="posted", source="plaid")
        c = main.Transaction(account_id=account_id, amount_minor=-9900, purchase_date=date(2026, 11, 3),
                             description="MANUAL RULE TARGET", kind="expense", status="posted", source="plaid")
        db.add_all([a, b, c])
        db.commit()
        a_id, b_id, c_id = a.id, b.id, c.id

    assert client.post("/api/v1/ai-suggestions", headers=headers, json={
        "name": "Local Cafe", "pattern": "local cafe", "category_id": cats["Dining"],
    }).status_code == 201
    assert client.post("/api/v1/ai-suggestions", headers=headers, json={
        "name": "Metro Parking", "pattern": "metro parking", "category_id": cats["Transport"],
    }).status_code == 201

    batch = client.post("/api/v1/ai-suggestions/approve-all", headers=headers, json={})
    assert batch.status_code == 200
    assert batch.json()["data"] == {"approved": 2, "changed": 2}
    with sessions() as db:
        assert db.get(main.Transaction, a_id).category_id == cats["Dining"]
        assert db.get(main.Transaction, b_id).category_id == cats["Transport"]

    # Manual rule creation also automatically applies to history!
    manual_rule = client.post("/api/v1/rules", headers=headers, json={
        "name": "Target", "pattern": "manual rule target", "category_id": cats["Shopping"], "spend_type": "regular",
    })
    assert manual_rule.status_code == 201
    assert manual_rule.json()["data"]["changed"] == 1
    with sessions() as db:
        assert db.get(main.Transaction, c_id).category_id == cats["Shopping"]

    # Editing an enabled rule also automatically applies to history!
    rule_id = manual_rule.json()["data"]["id"]
    edited = client.patch(f"/api/v1/rules/{rule_id}", headers=headers, json={"category_id": cats["Other"]})
    assert edited.status_code == 200 and edited.json()["data"]["changed"] == 1
    with sessions() as db:
        assert db.get(main.Transaction, c_id).category_id == cats["Other"]
