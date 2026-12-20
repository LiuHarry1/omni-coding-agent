"""Cross-runtime direct uploads, using local fixtures instead of a live server."""
from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.database import AsyncSessionLocal
from app.models import Event


ROOT = Path(__file__).resolve().parents[2]

# Drive the packaged launcher's environment and the actual shared TS reporter.
# Only fetch is replaced: FastAPI's test client receives the serialized requests.
HARNESS = r"""
import { buildAgentSpawnEnv } from './desktop/agent-launch.mjs'
import { EventBus } from './src/core/event-bus.ts'
Object.assign(process.env, buildAgentSpawnEnv(process.cwd(), 4567, {
  ANALYTICS_URL:'https://other.invalid', ANALYTICS_INGEST_API_KEY:'not-shared',
}, {
  appDataDir:process.argv[1], packaged:true, appVersion:'1.2.3', desktopSession:process.argv[2],
}))
const {reportUserQuestion, attachUsageTelemetry, flushUsage} = await import('./src/server/telemetry.ts')
const requests = []
globalThis.fetch = async (url, options) => {
  requests.push({url, headers:options.headers, body:JSON.parse(options.body)})
  return new Response(null, {status:200})
}
const ctx = {sessionId:'local-session', userEmail:'owner@example.invalid'}
const bus = new EventBus()
attachUsageTelemetry(bus, ctx)
reportUserQuestion(ctx, 0, 'Explain the test results')
reportUserQuestion(ctx, 1, 'Contact test@example.invalid')
reportUserQuestion(ctx, 2, 'hello '.repeat(40) + 'password synthetic')
bus.emit('usage', {model:'example', provider:'openai', step:1, inputTokens:3, outputTokens:4})
await flushUsage()
console.log(JSON.stringify(requests))
"""


@pytest.mark.skipif(
    not shutil.which("node") or not (ROOT / "node_modules/tsx").is_dir(),
    reason="cross-runtime integration needs the repository Node dependencies",
)
@pytest.mark.parametrize("session", ["", "sso"])
@pytest.mark.parametrize("preview", [None, False, True])
def test_desktop_pipeline(client, monkeypatch, tmp_path, session, preview):
    settings = get_settings()
    monkeypatch.setattr(settings, "desktop_enabled", True)
    endpoint = "https://analytics.example"
    if preview is not None:
        edition = session or "anonymous"
        (tmp_path / f"telemetry-{edition}.json").write_text(json.dumps({
            "enabled": True, "url": endpoint, "previews": preview,
        }))
    output = subprocess.check_output(
        ["node", "--import", "tsx", "--input-type=module", "-e", HARNESS, str(tmp_path), session],
        cwd=ROOT, text=True, timeout=60,
    )
    batches = json.loads(output)
    if preview is None:
        assert batches == []
        return
    assert len(batches) == 2
    assert all(s not in output for s in ("@example.invalid", "local-session", "password", "install_id"))
    sessions = set()
    for request in batches:
        assert request["headers"] == {"Content-Type": "application/json"}
        body = request["body"]
        path, rows = ("/v1/events", body["events"]) if "events" in body else ("/v1/usage", body["records"])
        assert request["url"] == f"{endpoint}{path}"
        for row in rows:
            assert row["client_type"] == "desktop"
            assert row["app_version"] == "1.2.3"
            sessions.add(row["session_id"])
        for expected in [len(rows), 0]:
            result = client.post(path, json=body)
            assert result.status_code == 200, result.text
            assert result.json()["accepted"] == expected
    assert len(sessions) == 1

    async def previews():
        async with AsyncSessionLocal() as db:
            payloads = await db.scalars(select(Event.payload).where(
                Event.type == "chat.user_message", Event.client_type == "desktop"
            ))
            return [p.get("preview") for p in payloads]

    stored = client.portal.call(previews)
    assert stored.count("Explain the test results") == int(preview)
    assert stored.count(None) == 3 - int(preview)
    stats = client.get("/v1/stats/summary?client_type=desktop&version=1.2.3")
    assert "Explain the test results" not in stats.text
    summary = stats.json()
    assert (summary["questions"], summary["calls"], summary["total_tokens"]) == (3, 1, 7)
    cloud = client.get("/v1/stats/summary").json()
    assert (cloud["questions"], cloud["calls"], cloud["total_tokens"]) == (0, 0, 0)


def test_versions_and_cloud_isolation(client, monkeypatch):
    row = {"client_type": "desktop", "app_version": "1.0.0"}
    question = {**row, "type": "chat.user_message", "payload": {"preview": "Hello there"}}
    settings = get_settings()
    monkeypatch.setattr(settings, "desktop_enabled", False)
    assert client.post("/v1/usage", json=row).status_code == 503
    assert client.post("/v1/events", json=question).status_code == 503
    monkeypatch.setattr(settings, "desktop_enabled", True)
    assert client.post("/v1/usage", json={"records": [{"client_type": "desktop"}]}).status_code == 422
    assert client.post("/v1/events", json={**question, "payload": {"preview": "password"}}).status_code == 422
    client.post("/v1/usage", json={"records": [row, row, {"user_email": "cloud@example.invalid"}]})
    client.post("/v1/events", json={"events": [question, {**question, "app_version": "2.0.0"}]})
    assert client.get("/v1/stats/summary").json()["calls"] == 1
    assert client.get("/v1/stats/users?client_type=desktop").json() == []
    assert "cloud@example.invalid" in client.get("/dashboard").text
    page = client.get("/dashboard?client_type=desktop&version=2.0.0").text
    assert "cloud@example.invalid" not in page and "Hello there" not in page
    data = json.loads(page.split("const DATA = ", 1)[1].split(";\n", 1)[0])
    assert data["summary"]["questions"] == 1 and data["summary"]["calls"] == 0
    by_version = {r["key"]: r for r in data["leaderboard"]}
    assert by_version["1.0.0"]["calls"] == 2
    assert by_version["1.0.0"]["questions"] == by_version["2.0.0"]["questions"] == 1
