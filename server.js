import "dotenv/config";
import express from "express";
import fetch from "node-fetch";

const app = express();

/* ================== CONFIG ================== */
function requiredEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error("Missing required env var: " + name);
  return v;
}

const PORT = Number(process.env.PORT || 8787);

const RIOT_API_KEY = requiredEnv("RIOT_API_KEY");
const RIOT_GAME_NAME = requiredEnv("RIOT_GAME_NAME");
const RIOT_TAG_LINE = requiredEnv("RIOT_TAG_LINE");
const RIOT_REGIONAL_ROUTING = requiredEnv("RIOT_REGIONAL_ROUTING"); // europe

const POLL_SECONDS = Number(process.env.POLL_SECONDS || 180);
const MAX_TODAY_MATCHES = Number(process.env.MAX_TODAY_MATCHES || 20);

const QUEUE_IDS = (process.env.QUEUE_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => Number(s))
  .filter((n) => Number.isFinite(n));

/* ================== HTTP ================== */
function riotHeaders() {
  return { "X-Riot-Token": RIOT_API_KEY };
}

async function httpGetJson(url, headers = {}) {
  const r = await fetch(url, { headers });
  const text = await r.text().catch(() => "");
  if (!r.ok) throw new Error("HTTP " + r.status + " for " + url + ": " + text.slice(0, 250));
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw new Error("Invalid JSON from " + url + ": " + text.slice(0, 250));
  }
}

async function riotGet(url) {
  return httpGetJson(url, riotHeaders());
}

/* ================== RIOT API ================== */
async function getAccountByRiotId() {
  return riotGet(
    "https://" +
      RIOT_REGIONAL_ROUTING +
      ".api.riotgames.com/riot/account/v1/accounts/by-riot-id/" +
      encodeURIComponent(RIOT_GAME_NAME) +
      "/" +
      encodeURIComponent(RIOT_TAG_LINE)
  );
}

async function getMatchIdsByPuuidToday(puuid, startTimeUnixSeconds, count = 20) {
  return riotGet(
    "https://" +
      RIOT_REGIONAL_ROUTING +
      ".api.riotgames.com/lol/match/v5/matches/by-puuid/" +
      encodeURIComponent(puuid) +
      "/ids?start=0&count=" +
      count +
      "&startTime=" +
      startTimeUnixSeconds
  );
}

async function getMatch(matchId) {
  return riotGet(
    "https://" +
      RIOT_REGIONAL_ROUTING +
      ".api.riotgames.com/lol/match/v5/matches/" +
      encodeURIComponent(matchId)
  );
}

/* ================== TIME HELPERS ================== */
function warsawMidnightMs(now = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Warsaw",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(now);
  const y = Number(parts.find((p) => p.type === "year")?.value);
  const m = Number(parts.find((p) => p.type === "month")?.value);
  const d = Number(parts.find((p) => p.type === "day")?.value);

  const utcMid = Date.UTC(y, m - 1, d, 0, 0, 0);

  const hourFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Warsaw",
    hour: "2-digit",
    hour12: false,
  });
  const hourInWarsaw = Number(hourFmt.format(new Date(utcMid)));

  return utcMid - hourInWarsaw * 60 * 60 * 1000;
}

function shouldIncludeQueue(queueId) {
  if (!QUEUE_IDS.length) return true;
  return QUEUE_IDS.includes(queueId);
}

function extractParticipant(match, puuid) {
  const info = match?.info;
  const p = info?.participants?.find((x) => x.puuid === puuid);
  if (!p) return null;
  return {
    win: !!p.win,
    queueId: typeof info?.queueId === "number" ? info.queueId : null,
  };
}

/* ================== CACHE + LOCK ================== */
let CACHE = { updatedAt: 0, data: null, error: null };
let refreshing = false;

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isRateLimitError(err) {
  return typeof err?.message === "string" && err.message.includes("HTTP 429");
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;

  try {
    const account = await getAccountByRiotId();
    if (!account?.puuid) throw new Error("Account lookup failed (no puuid).");

    const midnightMs = warsawMidnightMs(new Date());
    const startTimeUnixSeconds = Math.floor(midnightMs / 1000);

    const ids = await getMatchIdsByPuuidToday(account.puuid, startTimeUnixSeconds, MAX_TODAY_MATCHES);

    let wins = 0;
    let losses = 0;

    for (const id of (ids || []).slice(0, MAX_TODAY_MATCHES)) {
      try {
        const match = await getMatch(id);
        const p = extractParticipant(match, account.puuid);
        if (!p) continue;

        if (!shouldIncludeQueue(p.queueId)) continue;

        if (p.win) wins++;
        else losses++;
      } catch (e) {
        if (isRateLimitError(e)) break;
      }
      await sleep(80);
    }

    CACHE.data = {
      updatedAt: Date.now(),
      today: { wins, losses },
      meta: {
        timezone: "Europe/Warsaw",
        startTimeUnixSeconds,
        queueIdsFilter: QUEUE_IDS,
        maxTodayMatches: MAX_TODAY_MATCHES,
      },
    };
    CACHE.error = null;
    CACHE.updatedAt = Date.now();
  } catch (e) {
    if (isRateLimitError(e)) {
      CACHE.error = "Rate limit exceeded (429).";
      CACHE.updatedAt = Date.now();
    } else {
      CACHE.error = String(e?.message || e);
      CACHE.updatedAt = Date.now();
    }
  } finally {
    refreshing = false;
  }
}

await refresh();
setInterval(refresh, POLL_SECONDS * 1000);

/* ================== ROUTES ================== */
app.get("/", (_req, res) => res.redirect("/widget"));

app.get("/widget.json", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: !!CACHE.data && !CACHE.error, error: CACHE.error, ...CACHE.data });
});

app.get("/widget", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html>
<html lang="pl">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Dzisiejszy bilans gier</title>

<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Sora:wght@500;600;700;800&family=Inter:wght@500;600;700;800&display=swap" rel="stylesheet">

<style>
  :root{
    --txt: rgba(255,255,255,0.90);
    --muted: rgba(255,255,255,0.58);

    /* premium blacks */
    --glass: rgba(12, 12, 14, 0.38);
    --glass2: rgba(12, 12, 14, 0.18);
    --stroke: rgba(255,255,255,0.10);

    /* WIN/LOSE */
    --winA: rgba(20, 200, 105, 0.92);
    --winB: rgba(10, 140, 80, 0.92);

    --lossA: rgba(255, 70, 70, 0.92);
    --lossB: rgba(150, 20, 20, 0.92);

    --shadow: 0 18px 50px rgba(0,0,0,0.55);
  }

  html,body{
    margin:0;
    background: transparent;
    font-family: Inter, system-ui, Segoe UI, Arial;
  }

  /* bez ramki tła: tylko “content row”, ale premium */
  .row{
    display:inline-flex;
    align-items:center;
    gap:12px;
    padding:0;
    margin:0;
  }

  .title{
    font-family: Sora, Inter, system-ui, Segoe UI, Arial;
    font-size: 12px;
    letter-spacing: .18em;
    text-transform: uppercase;
    color: var(--muted);
    white-space: nowrap;
    position: relative;
    top: 0.5px;
  }

  .boxes{
    display:inline-flex;
    align-items:center;
    gap:8px;
  }

  /* ładniejsze “kwadraty”: szkło + bevel + gradient + glow */
  .pill{
    width: 40px;
    height: 30px;
    border-radius: 9px;
    display:flex;
    align-items:center;
    justify-content:center;

    font-family: Sora, Inter, system-ui, Segoe UI, Arial;
    font-weight: 800;
    font-size: 16px;
    line-height: 1;

    background:
      linear-gradient(180deg, rgba(255,255,255,0.10), rgba(255,255,255,0.02)),
      linear-gradient(180deg, var(--glass), var(--glass2));
    box-shadow:
      inset 0 1px 0 rgba(255,255,255,0.10),
      inset 0 -1px 0 rgba(0,0,0,0.55),
      0 10px 30px rgba(0,0,0,0.45);
    border: 1px solid var(--stroke);
    position: relative;
    overflow: hidden;
  }

  .pill:before{
    content:"";
    position:absolute;
    inset:-40px -10px auto -10px;
    height: 60px;
    background: radial-gradient(circle at 20% 30%, rgba(255,255,255,0.16), transparent 55%);
    opacity: .55;
    pointer-events:none;
  }

  .pill.win{
    color: rgba(225,255,240,0.98);
    border-color: rgba(40,255,160,0.24);
    box-shadow:
      inset 0 1px 0 rgba(255,255,255,0.10),
      inset 0 -1px 0 rgba(0,0,0,0.55),
      0 10px 30px rgba(0,0,0,0.45),
      0 0 22px rgba(20, 200, 105, 0.18);
  }

  .pill.win .accent{
    background: linear-gradient(90deg, var(--winA), var(--winB));
  }

  .pill.loss{
    color: rgba(255,235,235,0.98);
    border-color: rgba(255,70,70,0.22);
    box-shadow:
      inset 0 1px 0 rgba(255,255,255,0.10),
      inset 0 -1px 0 rgba(0,0,0,0.55),
      0 10px 30px rgba(0,0,0,0.45),
      0 0 22px rgba(255, 70, 70, 0.14);
  }

  .pill.loss .accent{
    background: linear-gradient(90deg, var(--lossA), var(--lossB));
  }

  /* cienka kreska u dołu jako “akcent” jak w UI LoL */
  .accent{
    position:absolute;
    left: 8px;
    right: 8px;
    bottom: 5px;
    height: 3px;
    border-radius: 999px;
    opacity: .95;
    filter: blur(0.1px);
  }

  /* opcjonalny błąd */
  .err{
    margin-left: 10px;
    font-size: 10px;
    color: rgba(255,160,160,0.95);
    white-space: nowrap;
    font-family: Inter, system-ui, Segoe UI, Arial;
  }
</style>
</head>
<body>
  <div class="row">
    <div class="title">DZISIEJSZY BILANS GIER</div>

    <div class="boxes">
      <div class="pill win"><span id="w">0</span><div class="accent"></div></div>
      <div class="pill loss"><span id="l">0</span><div class="accent"></div></div>
    </div>

    <div class="err" id="err"></div>
  </div>

<script>
  const POLL_MS = 30000;

  async function tick(){
    const d = await (await fetch("/widget.json", {cache:"no-store"})).json();
    document.getElementById("err").textContent = d.ok ? "" : (d.error || "Błąd");
    document.getElementById("w").textContent = String(d.today?.wins ?? 0);
    document.getElementById("l").textContent = String(d.today?.losses ?? 0);
  }

  tick();
  setInterval(tick, POLL_MS);
</script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log("OK: http://127.0.0.1:" + PORT + "/widget");
  console.log("JSON: http://127.0.0.1:" + PORT + "/widget.json");
});
