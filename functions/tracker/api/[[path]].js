// Tracker API. Only reachable after the password check in functions/tracker/_middleware.js.
//
//   GET  /tracker/api/state                    -> { state, history }
//   GET  /tracker/api/prices?s=..&from=..     -> daily closes since a date (rebuilds value over time)
//   PUT  /tracker/api/state                    -> save holdings, SIPs, watchlist, trades and booked P&L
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

const LIMITS = { holdings: 300, sips: 100, watchlist: 200, trades: 5000, booked: 1000, historyDays: 3650, symbols: 150 };
const QUOTE_TTL = 120; // seconds a price is cached at the edge
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });

const EMPTY_STATE = { holdings: [], sips: [], watchlist: [], trades: [], booked: [], updatedAt: null };

// ---------- validation ----------
const str = (v, max = 80) => String(v ?? "").trim().slice(0, max);
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};
const signed = (v) => {
  const n = Number(v);
  return v !== null && v !== "" && v !== undefined && Number.isFinite(n) ? n : null;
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
    since: isoDate(r.since),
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

// One executed order from a broker's order book.
function cleanTrade(r) {
  const ex = exchange(r.exchange);
  const t = ticker(r.ticker);
  const side = r.side === "Sell" ? "Sell" : r.side === "Buy" ? "Buy" : null;
  if (!ex || !t || !side || !isoDate(r.date)) return null;
  return { id: id(r.id), date: isoDate(r.date), exchange: ex, ticker: t, side, qty: num(r.qty), price: num(r.price), charges: num(r.charges) };
}

// A sale whose profit or loss is booked. Either priced (sell vs buy average, less charges)
// or a lump amount taken from a broker statement.
function cleanBooked(r) {
  const ex = exchange(r.exchange);
  const t = ticker(r.ticker);
  if (!ex || !t) return null;
  const buyAvg = signed(r.buyAvg);
  return {
    id: id(r.id),
    exchange: ex,
    ticker: t,
    date: isoDate(r.date),
    qty: num(r.qty),
    sellPrice: num(r.sellPrice),
    buyAvg: buyAvg !== null && buyAvg >= 0 ? buyAvg : null,
    charges: num(r.charges),
    amount: signed(r.amount),
    source: ["trade", "statement", "manual"].includes(r.source) ? r.source : "manual",
    note: str(r.note, 200),
  };
}

function cleanState(body) {
  const list = (v, fn, max) => (Array.isArray(v) ? v.slice(0, max).map(fn).filter(Boolean) : []);
  return {
    holdings: list(body.holdings, cleanStock, LIMITS.holdings),
    sips: list(body.sips, cleanSip, LIMITS.sips),
    watchlist: list(body.watchlist, cleanStock, LIMITS.watchlist),
    trades: list(body.trades, cleanTrade, LIMITS.trades),
    booked: list(body.booked, cleanBooked, LIMITS.booked),
    updatedAt: new Date().toISOString(),
  };
}

// ---------- quotes ----------
// Yahoo's "spark" endpoint returns up to 20 symbols per request, so a full refresh costs a
// handful of outbound requests (Cloudflare's free plan allows 50 per page load). Any symbol
// spark misses gets one try on the single-symbol "chart" endpoint.
const YAHOO_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json,text/plain,*/*",
  "Accept-Language": "en-US,en;q=0.9",
};
const SPARK_BATCH = 20;
const CHART_RETRIES = 6;

function yahooSymbol(key) {
  if (key === "FX:USDINR") return "USDINR=X";
  const [ex, t] = key.split(":");
  const e = EXCHANGES[ex];
  if (!e || !t) return null;
  return e.suffix ? t + e.suffix : t.replace(/\./g, "-"); // Yahoo writes BRK.B as BRK-B
}

const cacheKeyFor = (sym) => new Request(`https://tracker-quote-cache.internal/q/${encodeURIComponent(sym)}`);
async function cacheGet(sym) {
  try {
    const hit = await caches.default.match(cacheKeyFor(sym));
    return hit ? hit.json() : null;
  } catch {
    return null;
  }
}
async function cachePut(sym, quote) {
  try {
    await caches.default.put(cacheKeyFor(sym), new Response(JSON.stringify(quote), { headers: { "Cache-Control": `max-age=${QUOTE_TTL}` } }));
  } catch {
    /* caching is best effort */
  }
}

async function yahooGet(path, diag) {
  try {
    const r = await fetch(`https://query1.finance.yahoo.com${path}`, { headers: YAHOO_HEADERS });
    if (!r.ok) {
      diag.push(`${path.split("?")[0]} -> HTTP ${r.status}`);
      return null;
    }
    return await r.json();
  } catch (e) {
    diag.push(`${path.split("?")[0]} -> ${String(e && e.message ? e.message : e).slice(0, 80)}`);
    return null;
  }
}

async function sparkBatch(symbols, diag) {
  const data = await yahooGet(`/v8/finance/spark?symbols=${symbols.map(encodeURIComponent).join(",")}&range=1d&interval=1d`, diag);
  const out = {};
  if (!data || typeof data !== "object") return out;
  for (const sym of symbols) {
    const d = data[sym];
    const closes = d && Array.isArray(d.close) ? d.close.filter((v) => Number.isFinite(v)) : [];
    const price = closes.length ? closes[closes.length - 1] : Number.isFinite(d && d.fulldayPrice) ? d.fulldayPrice : null;
    if (price == null) continue;
    const ts = d.timestamp && d.timestamp.length ? d.timestamp[d.timestamp.length - 1] : null;
    out[sym] = {
      price,
      prevClose: Number.isFinite(d.chartPreviousClose) ? d.chartPreviousClose : Number.isFinite(d.previousClose) ? d.previousClose : null,
      currency: null,
      name: null,
      time: ts ? new Date(ts * 1000).toISOString() : null,
    };
  }
  return out;
}

async function chartOne(sym, diag) {
  const data = await yahooGet(`/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=1d`, diag);
  const meta = data && data.chart && data.chart.result && data.chart.result[0] && data.chart.result[0].meta;
  if (!meta || !Number.isFinite(meta.regularMarketPrice)) return null;
  return {
    price: meta.regularMarketPrice,
    prevClose: Number.isFinite(meta.chartPreviousClose) ? meta.chartPreviousClose : Number.isFinite(meta.previousClose) ? meta.previousClose : null,
    currency: meta.currency || null,
    name: meta.longName || meta.shortName || null,
    time: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
  };
}

// keys like "NSE:TCS" or "FX:USDINR" -> { key: quote|null }, plus notes on what failed
async function getQuotes(env, keys, { withNames = false } = {}) {
  const diag = [];
  const result = {};
  if (env.TRACKER_MOCK_QUOTES === "1") {
    const all = JSON.parse(env.TRACKER_MOCK_DATA || "{}"); // local testing only
    for (const k of keys) result[k] = all[k] || null;
    return { result, diag };
  }
  const symOf = Object.fromEntries(keys.map((k) => [k, yahooSymbol(k)]).filter(([, s]) => s));
  const bySym = {};
  const missing = [];
  await Promise.all(
    Object.values(symOf).map(async (sym) => {
      const hit = withNames ? null : await cacheGet(sym);
      if (hit) bySym[sym] = hit;
      else missing.push(sym);
    })
  );
  if (withNames) {
    // a lookup wants the company name, which only the chart endpoint gives
    for (const sym of missing) bySym[sym] = await chartOne(sym, diag);
  } else {
    for (let i = 0; i < missing.length; i += SPARK_BATCH) Object.assign(bySym, await sparkBatch(missing.slice(i, i + SPARK_BATCH), diag));
    const still = missing.filter((s) => !bySym[s]).slice(0, CHART_RETRIES);
    await Promise.all(still.map(async (s) => (bySym[s] = await chartOne(s, diag))));
  }
  await Promise.all(missing.filter((s) => bySym[s]).map((s) => cachePut(s, bySym[s])));
  for (const k of keys) result[k] = symOf[k] ? bySym[symOf[k]] || null : null;
  // Some Indian stocks trade only on BSE: try that listing for NSE keys with no price.
  const noPrice = keys.filter((k) => k.startsWith("NSE:") && !result[k]);
  if (noPrice.length && !withNames) {
    const alt = Object.fromEntries(noPrice.map((k) => [k, yahooSymbol("BSE:" + k.slice(4))]));
    const vals = Object.values(alt);
    const got = {};
    for (let i = 0; i < vals.length; i += SPARK_BATCH) Object.assign(got, await sparkBatch(vals.slice(i, i + SPARK_BATCH), diag));
    for (const k of noPrice) if (got[alt[k]]) { result[k] = got[alt[k]]; await cachePut(symOf[k], got[alt[k]]); }
  }
  return { result, diag };
}

async function handleQuotes(url, env) {
  const keys = [...new Set(str(url.searchParams.get("s"), 6000).split(",").map((s) => s.trim()).filter(Boolean))]
    .map((k) => {
      const [ex, t] = k.split(":");
      return exchange(ex) && ticker(t) ? `${exchange(ex)}:${ticker(t)}` : null;
    })
    .filter(Boolean)
    .slice(0, LIMITS.symbols);
  const wantFx = url.searchParams.get("fx") !== "0";
  const { result, diag } = await getQuotes(env, wantFx ? [...keys, "FX:USDINR"] : keys);
  const fx = result["FX:USDINR"];
  delete result["FX:USDINR"];
  return json({ quotes: result, fx: fx ? { rate: fx.price, prevClose: fx.prevClose, time: fx.time } : null, diag: diag.slice(0, 5), at: new Date().toISOString() });
}

async function handleLookup(url, env) {
  const ex = exchange(url.searchParams.get("exchange"));
  const t = ticker(url.searchParams.get("ticker"));
  if (!ex || !t) return json({ error: "Pick an exchange and type a ticker." }, 400);
  const { result, diag } = await getQuotes(env, [`${ex}:${t}`], { withNames: true });
  const q = result[`${ex}:${t}`];
  if (!q) return json({ error: `No price found for ${t} on ${ex}.${diag.length ? " (" + diag[0] + ")" : ""}` }, 404);
  return json({ exchange: ex, ticker: t, ...q });
}

// ---------- daily price history (for rebuilding value over time) ----------
// Daily closes since `from` for each key, plus USD/INR. Indian keys fall back to the BSE
// listing when the NSE one has no data. The whole answer is cached for six hours under one
// key, so a page load costs at most a few outbound requests.
const HISTORY_TTL = 6 * 3600;
const istDay = (ts) => new Date((ts + 19800) * 1000).toISOString().slice(0, 10);

async function sparkHistory(symbols, diag) {
  const data = await yahooGet(`/v8/finance/spark?symbols=${symbols.map(encodeURIComponent).join(",")}&range=2y&interval=1d`, diag);
  const out = {};
  if (!data || typeof data !== "object") return out;
  for (const sym of symbols) {
    const d = data[sym];
    if (!d || !Array.isArray(d.timestamp) || !Array.isArray(d.close)) continue;
    const pts = [];
    d.timestamp.forEach((ts, i) => { if (Number.isFinite(d.close[i])) pts.push([istDay(ts), Math.round(d.close[i] * 100) / 100]); });
    if (pts.length) out[sym] = pts;
  }
  return out;
}

function mockHistory(env, keys, from) {
  // local testing only: a gentle random walk ending at the mock quote
  const all = JSON.parse(env.TRACKER_MOCK_DATA || "{}");
  const series = {};
  const days = [];
  for (let t = Date.parse(from); t <= Date.now(); t += 864e5) { const d = new Date(t); if (d.getUTCDay() % 6) days.push(d.toISOString().slice(0, 10)); }
  for (const k of keys) {
    const q = k === "FX:USDINR" ? { price: 92 } : all[k];
    if (!q) continue;
    let p = q.price, seed = [...k].reduce((s, c) => s + c.charCodeAt(0), 0);
    const pts = [];
    for (let i = days.length - 1; i >= 0; i--) { pts.push([days[i], Math.round(p * 100) / 100]); seed = (seed * 9301 + 49297) % 233280; p = p / (1 + (seed / 233280 - 0.49) * 0.03); }
    series[k] = pts.reverse();
  }
  return series;
}

async function handlePrices(url, env) {
  const keys = [...new Set(str(url.searchParams.get("s"), 6000).split(",").map((s) => s.trim()).filter(Boolean))]
    .map((k) => { const [ex, t] = k.split(":"); return exchange(ex) && ticker(t) ? `${exchange(ex)}:${ticker(t)}` : null; })
    .filter(Boolean).slice(0, LIMITS.symbols);
  const from = isoDate(url.searchParams.get("from")) || new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
  const all = [...keys, "FX:USDINR"];
  if (env.TRACKER_MOCK_QUOTES === "1") return json({ series: mockHistory(env, all, from), diag: [] });

  const cacheKey = new Request(`https://tracker-quote-cache.internal/h/${encodeURIComponent(from + "|" + all.slice().sort().join(","))}`);
  try { const hit = await caches.default.match(cacheKey); if (hit) return json(await hit.json()); } catch {}

  const diag = [];
  const symOf = Object.fromEntries(all.map((k) => [k, yahooSymbol(k)]).filter(([, s]) => s));
  const syms = [...new Set(Object.values(symOf))];
  const bySym = {};
  for (let i = 0; i < syms.length; i += SPARK_BATCH) Object.assign(bySym, await sparkHistory(syms.slice(i, i + SPARK_BATCH), diag));
  // Indian stocks with no NSE history: try the BSE listing
  const retry = all.filter((k) => k.startsWith("NSE:") && !bySym[symOf[k]]);
  const alt = Object.fromEntries(retry.map((k) => [k, yahooSymbol("BSE:" + k.slice(4))]));
  const altVals = Object.values(alt);
  for (let i = 0; i < altVals.length; i += SPARK_BATCH) Object.assign(bySym, await sparkHistory(altVals.slice(i, i + SPARK_BATCH), diag));
  const series = {};
  for (const k of all) {
    const pts = bySym[symOf[k]] || (alt[k] && bySym[alt[k]]);
    if (pts) series[k] = pts.filter(([d]) => d >= from);
  }
  const body = { series, diag: diag.slice(0, 5) };
  if (Object.keys(series).length) {
    try { await caches.default.put(cacheKey, new Response(JSON.stringify(body), { headers: { "Cache-Control": `max-age=${HISTORY_TTL}` } })); } catch {}
  }
  return json(body);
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
    if (route === "prices" && m === "GET") return handlePrices(url, env);
    if (route === "snapshot" && m === "POST") return handleSnapshot(request, env);
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: "server error" }, 500);
  }
}
