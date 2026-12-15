"""Server-rendered HTML dashboard.

Renders summary cards, a daily tokens/cost time series, per-model cost
breakdown, and a per-user leaderboard. Data is queried server-side (reusing
the stats functions) and embedded into the page, so the browser needs no API
key and there are no CORS concerns. Charts are drawn with Chart.js (CDN); if
the CDN is unreachable the tables still render.

Auth: when `ANALYTICS_QUERY_API_KEY` is set, the page requires a matching
`?key=` query parameter (browsers can't easily send custom headers on a
navigation).
"""
from __future__ import annotations

import json

from fastapi import APIRouter, HTTPException, Query, status
from fastapi.responses import HTMLResponse
from sqlalchemy import func, select

from ..config import get_settings
from ..database import AsyncSessionLocal
from ..models import Event
from ..schemas import ClientType
from . import stats

router = APIRouter(tags=["dashboard"])


async def _collect_data(client_type: ClientType, version: str | None) -> dict:
    async with AsyncSessionLocal() as db:
        filters = dict(client_type=client_type, version=version)
        summary = await stats.summary(db=db, **filters)
        daily = await stats.grouped_usage(db=db, group_by="day", limit=365, **filters)
        by_model = await stats.grouped_usage(db=db, group_by="model", limit=50, **filters)
        if client_type == "desktop":
            # Use the existing leaderboard for versions. Count questions separately
            # so a multi-step turn still counts once, even with no usage record.
            versions = await stats.grouped_usage(db=db, group_by="version", limit=1000, client_type="desktop")
            counts = select(Event.app_version, func.count()).where(
                Event.client_type == "desktop", Event.type == stats.USER_QUESTION_EVENT
            ).group_by(Event.app_version)
            rows = {v.key: v.model_dump() for v in versions}
            for key, n in await db.execute(counts):
                rows.setdefault(key, {"key": key})["questions"] = n
            leaderboard = list(rows.values())
        else:
            users = await stats.per_user(db=db, limit=50)
            questions = await stats.questions_per_user(db=db, limit=50)
            q_by_user = {q.user_email: q.questions for q in questions}
            leaderboard = [
                {**u.model_dump(), "questions": q_by_user.get(u.key, 0)} for u in users
            ]
        return {
            **filters,
            "summary": summary.model_dump(),
            "daily": [r.model_dump() for r in daily],
            "by_model": [r.model_dump() for r in by_model],
            "leaderboard": leaderboard,
        }


@router.get("/dashboard", response_class=HTMLResponse)
async def dashboard(key: str | None = Query(default=None), client_type: ClientType = "cloud",
                    version: str | None = None) -> HTMLResponse:
    expected = get_settings().query_api_key
    if expected and key != expected:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Append ?key=<ANALYTICS_QUERY_API_KEY> to view the dashboard",
        )
    data = await _collect_data(client_type, version if client_type == "desktop" else None)
    html = _PAGE.replace("__DATA__", json.dumps(data).replace("<", "\\u003c"))
    return HTMLResponse(content=html)


_PAGE = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Coding Agent Analytics</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<style>
  :root { color-scheme: light dark; --bg:#0b0d12; --card:#161a22; --fg:#e8ecf3; --mut:#93a0b4; --acc:#6aa3ff; --line:#222836; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--fg); }
  header { padding:20px 28px; border-bottom:1px solid var(--line); display:flex; align-items:baseline; gap:16px; }
  header h1 { font-size:18px; margin:0; font-weight:650; }
  header .sub { color:var(--mut); font-size:13px; }
  header { flex-wrap:wrap; }
  select { background:var(--card); color:var(--fg); border:1px solid var(--line); border-radius:6px; padding:6px; }
  main { padding:24px 28px; max-width:1200px; margin:0 auto; }
  .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:14px; margin-bottom:24px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px 18px; }
  .card .label { color:var(--mut); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  .card .value { font-size:24px; font-weight:680; margin-top:6px; }
  .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:18px; margin-bottom:24px; }
  @media (max-width:860px){ .grid2 { grid-template-columns:1fr; } }
  .panel { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px; }
  .panel h2 { font-size:14px; margin:0 0 14px; font-weight:600; color:var(--fg); }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); }
  th { color:var(--mut); font-weight:550; }
  td.num,th.num { text-align:right; font-variant-numeric:tabular-nums; }
  .empty { color:var(--mut); padding:24px; text-align:center; }
  footer { color:var(--mut); font-size:12px; padding:16px 28px; }
  a { color:var(--acc); }
</style>
</head>
<body>
<header>
  <h1>Coding Agent Analytics</h1>
  <select id="client" aria-label="Client"><option value="cloud">Cloud</option><option value="desktop">Desktop</option></select>
  <select id="version" aria-label="Version" hidden><option value="">All versions</option></select>
  <span class="sub" id="sub"></span>
</header>
<main>
  <section class="cards" id="cards"></section>
  <section class="grid2">
    <div class="panel"><h2>Daily tokens &amp; cost</h2><canvas id="dailyChart" height="120"></canvas><div id="dailyEmpty"></div></div>
    <div class="panel"><h2>Cost by model</h2><canvas id="modelChart" height="120"></canvas><div id="modelEmpty"></div></div>
  </section>
  <section class="panel">
    <h2 id="ranking">Top users by cost</h2>
    <table id="usersTable"><thead><tr>
      <th>User</th><th class="num">Questions</th><th class="num">LLM calls</th><th class="num">Input</th><th class="num">Output</th><th class="num">Total tokens</th><th class="num">Cost (USD)</th>
    </tr></thead><tbody></tbody></table>
    <div id="usersEmpty"></div>
  </section>
</main>
<footer>Auto-refreshes every 30s · <a href="/docs">API docs</a></footer>

<script>
const DATA = __DATA__;
const desktop = DATA.client_type === "desktop";
const client = document.getElementById("client");
const version = document.getElementById("version");
client.value = DATA.client_type;
if (desktop) {
  document.getElementById("ranking").textContent = "Usage by version";
  document.querySelector("#usersTable th").textContent = "Version";
  version.hidden = false;
  const versions = new Set(DATA.leaderboard.map(row => row.key));
  if (DATA.version) versions.add(DATA.version);
  for (const key of versions) version.add(new Option(key, key));
  version.value = DATA.version || "";
}
client.onchange = version.onchange = event => {
  const url = new URL(location.href);
  url.searchParams.set("client_type", client.value);
  if (event.target === version && version.value) url.searchParams.set("version", version.value);
  else url.searchParams.delete("version");
  location.assign(url);
};
const nf = new Intl.NumberFormat();
const cf = (n) => "$" + Number(n).toFixed(4);

function renderCards() {
  const s = DATA.summary;
  const items = [
    ["Total cost", cf(s.cost_usd)],
    ["User questions", nf.format(s.questions ?? 0)],
    ["LLM calls", nf.format(s.calls)],
    ["Sessions", nf.format(s.sessions)],
    ...(desktop ? [] : [["Users", nf.format(s.users)]]),
    ["Input tokens", nf.format(s.input_tokens)],
    ["Output tokens", nf.format(s.output_tokens)],
    ["Total tokens", nf.format(s.total_tokens)],
  ];
  document.getElementById("cards").innerHTML = items.map(
    ([l, v]) => `<div class="card"><div class="label">${l}</div><div class="value">${v}</div></div>`
  ).join("");
  document.getElementById("sub").textContent = "generated " + new Date().toLocaleString();
}

function renderUsers() {
  const tb = document.querySelector("#usersTable tbody");
  const rows = DATA.leaderboard.filter(row => !DATA.version || row.key === DATA.version);
  if (!rows.length) { document.getElementById("usersEmpty").textContent = "No data yet."; return; }
  for (const u of rows) {
    const row = tb.insertRow();
    row.insertCell().textContent = u.key;
    for (const n of [u.questions, u.calls, u.input_tokens, u.output_tokens, u.total_tokens, u.cost_usd]) {
      const cell = row.insertCell();
      cell.className = "num";
      cell.textContent = cell.cellIndex === 6 ? cf(n ?? 0) : nf.format(n ?? 0);
    }
  }
}

function drawCharts() {
  if (typeof Chart === "undefined") return; // CDN blocked → tables only
  if (DATA.daily.length) {
    new Chart(document.getElementById("dailyChart"), {
      data: {
        labels: DATA.daily.map(d => d.key),
        datasets: [
          { type: "bar", label: "Total tokens", yAxisID: "y", data: DATA.daily.map(d => d.total_tokens), backgroundColor: "rgba(106,163,255,.5)" },
          { type: "line", label: "Cost (USD)", yAxisID: "y1", data: DATA.daily.map(d => d.cost_usd), borderColor: "#ffb86a", tension: .3 },
        ],
      },
      options: { responsive: true, scales: { y: { position: "left" }, y1: { position: "right", grid: { drawOnChartArea: false } } } },
    });
  } else { document.getElementById("dailyEmpty").innerHTML = '<div class="empty">No data yet.</div>'; }

  if (DATA.by_model.length) {
    new Chart(document.getElementById("modelChart"), {
      type: "bar",
      data: { labels: DATA.by_model.map(m => m.key), datasets: [{ label: "Cost (USD)", data: DATA.by_model.map(m => m.cost_usd), backgroundColor: "rgba(106,163,255,.6)" }] },
      options: { responsive: true, indexAxis: "y", plugins: { legend: { display: false } } },
    });
  } else { document.getElementById("modelEmpty").innerHTML = '<div class="empty">No data yet.</div>'; }
}

renderCards(); renderUsers(); drawCharts();
setTimeout(() => location.reload(), 30000);
</script>
</body>
</html>"""
