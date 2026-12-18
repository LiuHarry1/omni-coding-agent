from __future__ import annotations

import asyncio
import json
from decimal import Decimal
from unittest.mock import AsyncMock, Mock

from app.routers.stats import desktop_breakdown


def test_desktop_breakdown_serializes_mysql_sums():
    # SQLite returns ints for SUM(integer), but MySQL returns Decimal.
    usage = Mock()
    usage.mappings.return_value = [{
        "key": "anonymous", "calls": 1, "cost_usd": Decimal("0.1234567"),
        "input_tokens": Decimal(3), "output_tokens": Decimal(4), "total_tokens": Decimal(7),
    }]
    db = Mock()
    db.execute = AsyncMock(side_effect=[usage, [("anonymous", 2)]])

    rows = asyncio.run(desktop_breakdown(db, "user"))
    [row] = json.loads(json.dumps(rows))
    assert row == {
        "key": "anonymous", "calls": 1, "questions": 2, "cost_usd": 0.123457,
        "input_tokens": 3, "output_tokens": 4, "total_tokens": 7,
    }


def test_dashboard_renders_with_data(client):
    client.post(
        "/v1/usage",
        json={
            "user_email": "alice@co.com",
            "session_id": "s1",
            "model": "gpt-4o",
            "input_tokens": 1000,
            "output_tokens": 500,
            "ts": "2026-01-01T10:00:00Z",
        },
    )
    r = client.get("/dashboard")
    assert r.status_code == 200
    assert "text/html" in r.headers["content-type"]
    body = r.text
    # Server-embedded data + the user row should be present.
    assert "Coding Agent Analytics" in body
    assert "alice@co.com" in body
    assert "__DATA__" not in body  # placeholder was substituted


def test_dashboard_empty_ok(client):
    r = client.get("/dashboard")
    assert r.status_code == 200
    assert "Coding Agent Analytics" in r.text
