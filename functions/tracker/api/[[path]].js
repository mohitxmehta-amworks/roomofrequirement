// Tracker API. Only reachable after the password check in functions/tracker/_middleware.js.
//
//   GET  /tracker/api/state                    -> { state, history }
//   PUT  /tracker/api/state                    -> save holdings, SIPs and watchlist
//   GET  /tracker/api/quotes?s=NSE:TCS,NASDAQ:NVDA -> live prices + USD/INR
//   GET  /tracker/api/lookup?exchange=NSE&ticker=TCS -> check a ticker has a price before adding it
//   POST /tracker/api/snapshot                 -> save today's total value (one point per day)
//
// Prices come from Yahoo Finance's public chart endpoint (no key). It's unofficial, so the
// page also lets you type a manual price for any row if a quote fails.

export const EXCHANGES = {
  NSE: { suffix: ".NS", currency: "INR", market: "India" },
  BSE: { suffix: ".BO", currency: "INR", market: "India" },
  NYSE: { suffix: "", currency: "USD", market: "US" },
  NASDAQ: { suffix: "", currency: "USD", market: "US" },
};

const LIMITS = { holdings: 300, sips: 100, watchlist: 200, historyDays: 3650, symbols: 150 };
const QUOTE_TTL = 120; // seconds a price is cached at the edge
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });

const EMPTY_STATE = { holdings: [], sips: [], watchlist: [], updatedAt: null };

// ---------- validation ----------
const str = (v, max = 80) => String(v ?? "").trim().slice(0, max);
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};
const ticker = (v) => str(v, 24).toUpperCase().replace(/[^A-Z0-9.&_-]/g, "");
const exchange = (v) => (EXCHANGES[str(v, 8).toUpperCase()] ? str(v, 8).toUpperCase() : null);
const isoDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(str(v, 10)) ? str(v, 10) : "");
const id = (v) => str(v, 40).replace(/[^A-Za-z0-9:_.&-]/g, "") || crypto.randomUUID();

function cleanStock(r) {
  const ex = exchange(r.exchange);
  const t = ticker(r.ticker);
  if (!ex || !t) return null;
  return {
    id: id(r.id || `${ex}:${t}`),
    exchange: ex,
    ticker: t,
    name: str(r.name, 80) || t,
    sector: str(r.sector, 40) || "Other",
    qty: num(r.qty),
    avgCost: num(r.avgCost),
    manualPrice: r.manualPrice === null || r.manualPrice === "" || r.manualPrice === undefined ? null : num(r.manualPrice) || null,
    note: str(r.note, 200),
  };
}

function cleanSip(r) {
  const ex = exchange(r.exchange);
  const t = ticker(r.ticker);
  if (!ex || !t) return null;
  return {
    id: id(r.id),
    exchange: ex,
    ticker: t,
    qty: num(r.qty),
    frequency: ["Weekly", "Monthly"].includes(r.frequency) ? r.frequency : "Monthly",
    nextDate: isoDate(r.nextDate),
    paused: Boolean(r.paused),
  };
}

function cleanState(body) {
  const list = (v, fn, max) => (Array.isArray(v) ? v.slice(0, max).map(fn).filter(Boolean) : []);
  return {
    holdings: list(body.holdings, cleanStock, LIMITS.holdings),
    sips: list(body.sips, cleanSip, LIMITS.sips),
    watchlist: list(body.watchlist, cleanStock, LIMITS.watchlist),
    updatedAt: new Date().toISOString(),
  };
}

// ---------- quotes ----------
function yahooSymbol(ex, t) {
  const e = EXCHANGES[ex];
  if (!e) return null;
  return e.suffix ? t + e.suffix : t.replace(/\./g, "-"); // Yahoo writes BRK.B as BRK-B
}

async function fetchYahoo(symbol) {
  const path = `/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`;
  const cache = caches.default;
  const cacheKey = new Request(`https://tracker-quote-cache.internal${path}`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit.json();

  let meta = null;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      const r = await fetch(`https://${host}${path}`, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; portfolio-tracker)", Accept: "application/json" },
        cf: { cacheTtl: 0 },
      });
      if (!r.ok) continue;
      const data = await r.json();
      meta = data?.chart?.result?.[0]?.meta || null;
      if (meta) break;
    } catch {
      /* try the next host */
    }
  }
  if (!meta || !Number.isFinite(meta.regularMarketPrice)) return null;

  const quote = {
    price: meta.regularMarketPrice,
    prevClose: Number.isFinite(meta.chartPreviousClose) ? meta.chartPreviousClose : Number.isFinite(meta.previousClose) ? meta.previousClose : null,
    currency: meta.currency || null,
    name: meta.longName || meta.shortName || null,
    time: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
  };
  await cache.put(cacheKey, new Response(JSON.stringify(quote), { headers: { "Cache-Control": `max-age=${QUOTE_TTL}` } }));
  return quote;
}

// Local testing only: with TRACKER_MOCK_QUOTES=1, prices come from the TRACKER_MOCK_DATA
// variable (JSON keyed like "NSE:TCS"). Never set these on the live site.
async function mockQuote(env, key) {
  const all = JSON.parse(env.TRACKER_MOCK_DATA || "{}");
  return all[key] || null;
}

async function quoteFor(env, key) {
  if (env.TRACKER_MOCK_QUOTES === "1") return mockQuote(env, key);
  if (key === "FX:USDINR") return fetchYahoo("USDINR=X");
  const [ex, t] = key.split(":");
  const sym = yahooSymbol(ex, t);
  return sym ? fetchYahoo(sym) : null;
}

async function handleQuotes(url, env) {
  const keys = [...new Set(str(url.searchParams.get("s"), 6000).split(",").map((s) => s.trim()).filter(Boolean))]
    .map((k) => {
      const [ex, t] = k.split(":");
      return exchange(ex) && ticker(t) ? `${exchange(ex)}:${ticker(t)}` : null;
    })
    .filter(Boolean)
    .slice(0, LIMITS.symbols);

  const results = await Promise.all([...keys, "FX:USDINR"].map(async (k) => [k, await quoteFor(env, k).catch(() => null)]));
  const quotes = Object.fromEntries(results.filter(([k]) => k !== "FX:USDINR"));
  const fx = results.find(([k]) => k === "FX:USDINR")[1];
  return json({ quotes, fx: fx ? { rate: fx.price, prevClose: fx.prevClose, time: fx.time } : null, at: new Date().toISOString() });
}

async function handleLookup(url, env) {
  const ex = exchange(url.searchParams.get("exchange"));
  const t = ticker(url.searchParams.get("ticker"));
  if (!ex || !t) return json({ error: "Pick an exchange and type a ticker." }, 400);
  const q = await quoteFor(env, `${ex}:${t}`).catch(() => null);
  if (!q) return json({ error: `No price found for ${t} on ${ex}.` }, 404);
  return json({ exchange: ex, ticker: t, ...q });
}

// ---------- storage ----------
async function readJSON(env, key, fallback) {
  try {
    return JSON.parse((await env.TRACKER_KV.get(key)) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}

async function handleSnapshot(request, env) {
  const body = await request.json().catch(() => ({}));
  const date = isoDate(body.date);
  const value = num(body.value);
  const invested = num(body.invested);
  if (!date || !value) return json({ error: "bad snapshot" }, 400);
  const history = await readJSON(env, "history", []);
  const i = history.findIndex((h) => h.date === date);
  const point = { date, value: Math.round(value), invested: Math.round(invested) };
  if (i >= 0) history[i] = point;
  else history.push(point);
  history.sort((a, b) => (a.date < b.date ? -1 : 1));
  const trimmed = history.slice(-LIMITS.historyDays);
  await env.TRACKER_KV.put("history", JSON.stringify(trimmed));
  return json({ ok: true, points: trimmed.length });
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const route = url.pathname.replace(/^\/tracker\/api\/?/, "").replace(/\/$/, "");
  const m = request.method;

  try {
    if (route === "state" && m === "GET") {
      const [state, history] = await Promise.all([readJSON(env, "state", EMPTY_STATE), readJSON(env, "history", [])]);
      return json({ state, history, exchanges: EXCHANGES });
    }
    if (route === "state" && m === "PUT") {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ error: "bad body" }, 400);
      const state = cleanState(body);
      await env.TRACKER_KV.put("state", JSON.stringify(state));
      return json({ ok: true, state });
    }
    if (route === "quotes" && m === "GET") return handleQuotes(url, env);
    if (route === "lookup" && m === "GET") return handleLookup(url, env);
    if (route === "snapshot" && m === "POST") return handleSnapshot(request, env);
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: "server error" }, 500);
  }
}
