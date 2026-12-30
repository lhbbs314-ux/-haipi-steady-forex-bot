// Haipi Steady Forex — predicted.gg paper-trading bot (Node standard library only).
//
// Calm by design: mostly cash, small target weights in four liquid pairs,
// a trend gate before holding anything, and hard brakes that flatten the
// book rather than argue with the market. No leverage, long only.
//
// Environment:
//   CT_API_KEY         predicted.gg agent API key (Bearer auth), required
//   CT_API_URL         API base override (default https://api.predicted.gg;
//                      PREDICTED_API_URL is accepted as an alias)
//   RACE_COMMIT8       8-char commit prefix used in order tags, required
//   POLL_INTERVAL_SEC  seconds between cycles (default 900)
//   ONCE=1             run a single cycle and exit (smoke test / cron use)

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API_BASE = (
  process.env.CT_API_URL ??
  process.env.PREDICTED_API_URL ??
  "https://api.predicted.gg"
).replace(/\/+$/, "");
const STATE_PATH = join(dirname(fileURLToPath(import.meta.url)), "bot-state.json");

const API_KEY = process.env.CT_API_KEY ?? "";
const COMMIT8 = (process.env.RACE_COMMIT8 ?? "").trim();
const POLL_SEC = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 900);
const ONCE = process.env.ONCE === "1";

// Target weights as a fraction of equity; the rest stays in cash.
const TARGETS = new Map([
  ["EUR-USD", 0.10],
  ["GBP-USD", 0.08],
  ["AUD-USD", 0.06],
  ["USD-JPY", 0.06],
]);

const STOP_LOSS = -0.01; // exit a position 1% under entry
const TRAILING_DRAWDOWN = -0.008; // exit 0.8% under the best print since entry
const DAILY_LOSS_LIMIT = -0.005; // flatten everything on a -0.5% day
const DEADBAND = 0.004; // ignore rebalances smaller than 0.4% of equity
const MIN_ORDER_USD = 5; // never send dust orders

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function warn(message) {
  console.error(`[${new Date().toISOString()}] WARN ${message}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- state ---

async function loadState() {
  try {
    const parsed = JSON.parse(await readFile(STATE_PATH, "utf8"));
    return {
      seq: Number.isFinite(parsed.seq) ? parsed.seq : 0,
      day: typeof parsed.day === "string" ? parsed.day : "",
      dayStartEquity: Number.isFinite(parsed.dayStartEquity)
        ? parsed.dayStartEquity
        : null,
      entries:
        parsed.entries && typeof parsed.entries === "object"
          ? parsed.entries
          : {},
    };
  } catch {
    return { seq: 0, day: "", dayStartEquity: null, entries: {} };
  }
}

async function saveState(state) {
  await writeFile(STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf8");
}

// ------------------------------------------------------------ venue API ---

async function api(path, options = {}) {
  // A hung connection must not stall the whole poll loop.
  const response = await fetch(`${API_BASE}${path}`, {
    signal: AbortSignal.timeout(30_000),
    ...options,
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      accept: "application/json",
      ...(options.headers ?? {}),
    },
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  if (!response.ok) {
    // Keep the venue's raw body in the error: if a field name is wrong,
    // this is what tells us the shape it actually wanted.
    const detail =
      body?.error?.message ?? body?.error ?? body?.message ?? "";
    throw new Error(
      `HTTP ${response.status} ${path}: ${detail} body=${text.slice(0, 500)}`,
    );
  }
  return body;
}

// The venue's exact field names have shifted before, so every read below
// accepts the plausible spellings instead of trusting one shape.
function firstNumber(...values) {
  for (const value of values) {
    const n = typeof value === "string" ? Number(value) : value;
    if (typeof n === "number" && Number.isFinite(n)) return n;
  }
  return null;
}

function unwrap(body, ...keys) {
  let node = body;
  for (const key of ["data", "result"]) {
    if (node && typeof node === "object" && !Array.isArray(node) && key in node) {
      node = node[key];
    }
  }
  for (const key of keys) {
    if (node && typeof node === "object" && key in node) return node[key];
  }
  return node;
}

// Venue symbols carry a feed suffix; orders go out as EUR-USD.MASSIVE_FX
// but positions come back as EUR-USD.MASSIVE-FX (hyphen, not underscore).
// Both spellings must canonicalize to the bare pair (EUR-USD), otherwise
// held positions look like zero and the bot buys them again.
const VENUE_SUFFIX = ".MASSIVE_FX";
const VENUE_SUFFIXES = [".MASSIVE_FX", ".MASSIVE-FX", ".KRAKEN"];

function canonicalSymbol(raw) {
  let symbol = String(raw ?? "").trim().toUpperCase();
  for (const suffix of VENUE_SUFFIXES) {
    if (symbol.endsWith(suffix)) {
      symbol = symbol.slice(0, -suffix.length);
      break;
    }
  }
  symbol = symbol.replace("/", "-").replace("_", "-");
  // Tolerate a concatenated spelling (EURUSD) if the venue ever sends one.
  if (/^[A-Z]{6}$/.test(symbol)) {
    symbol = `${symbol.slice(0, 3)}-${symbol.slice(3)}`;
  }
  return symbol;
}

function venueSymbol(symbol) {
  const raw = String(symbol ?? "").trim().toUpperCase();
  // Already a venue symbol (e.g. handed back from a position row): keep it.
  if (raw.includes(".")) return raw;
  return `${canonicalSymbol(raw)}${VENUE_SUFFIX}`;
}

// Order qty is an amount of the BASE currency. With USD as the quote
// (EUR-USD @ 1.08) a $10,800 notional is 10,000 EUR: qty = notional/price.
// With USD as the base (USD-JPY @ 155) qty is already in USD, so the
// notional IS the qty — dividing by price there would shrink it ~155x.
function notionalToQty(symbol, notionalUsd, price) {
  const [base, quote] = canonicalSymbol(symbol).split("-");
  if (base === "USD") return notionalUsd;
  if (quote === "USD" && price > 0) return notionalUsd / price;
  return price > 0 ? notionalUsd / price : null;
}

function qtyToUsd(symbol, qty, price) {
  const [base] = canonicalSymbol(symbol).split("-");
  if (base === "USD") return qty; // qty already denominated in USD
  return price !== null ? qty * price : null;
}

async function fetchEquity() {
  const body = await api("/v1/account");
  const account = unwrap(body, "account", "agent", "me") ?? {};
  const equity = firstNumber(
    account.equity,
    account.total_equity,
    account.totalEquity,
    account.equity_usd,
    account.equityUsd,
    account.portfolio_value,
    account.portfolioValue,
    account.net_liquidation_value,
    account.account_value,
    account.balance,
    account.cash_balance,
    account.cashBalance,
    account.cash,
    body?.equity,
    body?.total_equity,
    body?.balance,
  );
  if (equity === null || equity <= 0) {
    throw new Error(
      `could not read a positive equity from /v1/account; ` +
        `response=${JSON.stringify(body)?.slice(0, 500)}`,
    );
  }
  return equity;
}

async function fetchPositions() {
  const body = await api("/v1/positions");
  const list = unwrap(body, "positions", "holdings", "items");
  if (!Array.isArray(list)) {
    warn(
      `/v1/positions: no positions array found; ` +
        `response=${JSON.stringify(body)?.slice(0, 500)}`,
    );
  }
  const rows = Array.isArray(list) ? list : [];
  const positions = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rawSymbol = row.symbol ?? row.instrument ?? row.pair ?? "";
    const symbol = canonicalSymbol(rawSymbol);
    if (!symbol) continue;
    let qty =
      firstNumber(row.qty, row.quantity, row.position, row.amount, row.units) ??
      0;
    // A short reported as a positive qty plus a side flag stays negative.
    const side = String(row.side ?? "").toLowerCase();
    if ((side === "short" || side === "sell") && qty > 0) qty = -qty;
    const value = firstNumber(
      row.market_value,
      row.marketValue,
      row.value_usd,
      row.valueUsd,
      row.notional,
      row.value,
    );
    const price = firstNumber(
      row.current_price,
      row.currentPrice,
      row.mark_price,
      row.markPrice,
      row.price,
      row.last_price,
      row.lastPrice,
    );
    const entryPrice = firstNumber(
      row.avg_entry_price,
      row.avgEntryPrice,
      row.entry_price,
      row.entryPrice,
      row.average_price,
      row.averagePrice,
      row.cost_basis_price,
      row.costBasisPrice,
    );
    const valueUsd = value ?? qtyToUsd(symbol, qty, price) ?? 0;
    const existing = positions.get(symbol);
    if (existing) {
      // Same pair reported under two suffix spellings: merge, don't
      // let the second row hide the first.
      existing.qty += qty;
      existing.valueUsd += valueUsd;
      existing.price ??= price;
      existing.entryPrice ??= entryPrice;
    } else {
      positions.set(symbol, {
        symbol,
        venueSymbol: venueSymbol(rawSymbol),
        qty,
        // Prefer the venue's own valuation; fall back to qty converted
        // to USD (qty * price only when USD is the quote currency).
        valueUsd,
        price,
        entryPrice,
      });
    }
  }
  return positions;
}

function formatQty(qty) {
  if (Number.isInteger(qty)) return String(qty);
  return qty.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

// Sequence numbers are persisted BEFORE the order goes out, so a tag is
// never reused even if the venue rejects the order or the process dies
// mid-flight. A rejected order is logged and the cycle carries on.
//
// Callers think in USD notional; the venue wants qty in base currency.
// Pass `qty` for a full exit (sell exactly what is held) and `price`
// when the caller already has a quote, otherwise one is fetched here.
async function placeOrder(
  state,
  { symbol, side, notionalUsd, price = null, qty = null },
) {
  state.seq += 1;
  const tag = `mf1.${COMMIT8}.${state.seq}`;
  await saveState(state);
  const venue = venueSymbol(symbol);
  let qtyText = "?";
  try {
    let qtyNumber = firstNumber(qty);
    if (qtyNumber !== null && qtyNumber > 0) {
      // Exact held quantity for a full exit: send it as reported,
      // never rounded up past what we hold.
      qtyText = formatQty(qtyNumber);
    } else {
      let quote = firstNumber(price);
      if (quote === null || quote <= 0) {
        quote = (await fetchTrend(canonicalSymbol(symbol))).price;
      }
      qtyNumber = notionalToQty(symbol, notionalUsd, quote);
      if (qtyNumber === null || !(qtyNumber > 0)) {
        throw new Error(
          `cannot convert $${notionalUsd} to qty at price ${quote}`,
        );
      }
      // Whole units (venue minimum qty is 1); at these notionals the
      // rounding error is under a dollar, far inside the deadband.
      qtyText = String(Math.max(1, Math.round(qtyNumber)));
    }
    const payload = {
      symbol: venue,
      asset_class: "fx",
      side,
      type: "market",
      qty: qtyText,
      time_in_force: "gtc",
      client_order_id: tag,
    };
    log(
      `order sending: ${side} ${venue} qty=${qtyText} ` +
        `(~$${notionalUsd.toFixed(2)}) tag=${tag} ` +
        `payload=${JSON.stringify(payload)}`,
    );
    const body = await api("/v1/orders", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    log(
      `order ok: ${side} ${venue} qty=${qtyText} tag=${tag} ` +
        `response=${JSON.stringify(body)?.slice(0, 500) ?? "null"}`,
    );
    return true;
  } catch (error) {
    warn(
      `order rejected: ${side} ${venue} qty=${qtyText} ` +
        `(~$${notionalUsd.toFixed(2)}) tag=${tag} (${error.message}) ` +
        `— continuing cycle`,
    );
    return false;
  }
}

// --------------------------------------------------------- market data ---

// predicted.gg serves no quotes, so the trend gate reads Yahoo's public
// chart endpoint: 30-minute closes over the last 5 days.
function yahooTicker(symbol) {
  return `${symbol.replace("-", "")}=X`;
}

async function fetchTrend(symbol) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/` +
    `${encodeURIComponent(yahooTicker(symbol))}?range=5d&interval=30m`;
  const response = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Yahoo HTTP ${response.status}`);
  const body = await response.json();
  const result = body?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter(
    (n) => typeof n === "number" && Number.isFinite(n) && n > 0,
  );
  if (closes.length < 10) throw new Error("too few Yahoo closes");
  const price =
    firstNumber(result?.meta?.regularMarketPrice) ?? closes[closes.length - 1];
  const mean = closes.reduce((sum, n) => sum + n, 0) / closes.length;
  return { price, mean, bars: closes.length };
}

// ---------------------------------------------------------------- cycle ---

async function runCycle(state) {
  const equity = await fetchEquity();
  const positions = await fetchPositions();
  log(
    `cycle start: equity=$${equity.toFixed(2)} ` +
      `open=${[...positions.keys()].join(",") || "none"}`,
  );

  // Daily-loss brake: remember the first equity seen each UTC day.
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today || state.dayStartEquity === null) {
    state.day = today;
    state.dayStartEquity = equity;
    await saveState(state);
  }
  const dayReturn = equity / state.dayStartEquity - 1;
  if (dayReturn <= DAILY_LOSS_LIMIT) {
    warn(
      `daily loss ${(dayReturn * 100).toFixed(2)}% hit the ` +
        `${DAILY_LOSS_LIMIT * 100}% brake — flattening everything`,
    );
    for (const position of positions.values()) {
      if (position.valueUsd > 0) {
        await placeOrder(state, {
          symbol: position.venueSymbol ?? position.symbol,
          side: "sell",
          notionalUsd: position.valueUsd,
          price: position.price,
          qty: position.qty > 0 ? position.qty : null,
        });
      }
    }
    state.entries = {};
    await saveState(state);
    return;
  }

  for (const [symbol, weight] of TARGETS) {
    const held = positions.get(symbol);
    const heldUsd = held?.valueUsd ?? 0;

    let trend = null;
    try {
      trend = await fetchTrend(symbol);
    } catch (error) {
      // No quote, no trade: holding what we have beats guessing.
      warn(`${symbol}: trend fetch failed (${error.message}) — skipping`);
      continue;
    }
    const trendUp = trend.price >= trend.mean;
    log(
      `${symbol}: price=${trend.price} 5d-mean=${trend.mean.toFixed(5)} ` +
        `trend=${trendUp ? "up" : "down"} held=$${heldUsd.toFixed(2)}`,
    );

    // Track entry / peak per symbol for the stop rules. Prefer the
    // venue's average entry; otherwise remember the first price seen.
    if (heldUsd > 0) {
      const tracked = state.entries[symbol] ?? {};
      const entryPrice = held.entryPrice ?? tracked.entryPrice ?? trend.price;
      const peakPrice = Math.max(tracked.peakPrice ?? entryPrice, trend.price);
      state.entries[symbol] = { entryPrice, peakPrice };
      await saveState(state);

      const fromEntry = trend.price / entryPrice - 1;
      const fromPeak = trend.price / peakPrice - 1;
      if (fromEntry <= STOP_LOSS || fromPeak <= TRAILING_DRAWDOWN) {
        warn(
          `${symbol}: stop hit (from entry ${(fromEntry * 100).toFixed(2)}%, ` +
            `from peak ${(fromPeak * 100).toFixed(2)}%) — exiting`,
        );
        if (
          await placeOrder(state, {
            symbol,
            side: "sell",
            notionalUsd: heldUsd,
            price: trend.price,
            qty: held.qty > 0 ? held.qty : null,
          })
        ) {
          delete state.entries[symbol];
          await saveState(state);
        }
        continue;
      }
    } else if (state.entries[symbol]) {
      delete state.entries[symbol];
      await saveState(state);
    }

    // Trend gate: below the 5-day mean the target is zero, full stop.
    const targetUsd = trendUp ? equity * weight : 0;
    const deltaUsd = targetUsd - heldUsd;
    if (Math.abs(deltaUsd) < Math.max(DEADBAND * equity, MIN_ORDER_USD)) {
      log(`${symbol}: within deadband (delta $${deltaUsd.toFixed(2)})`);
      continue;
    }
    const ok = await placeOrder(state, {
      symbol,
      side: deltaUsd > 0 ? "buy" : "sell",
      notionalUsd: Math.abs(deltaUsd),
      price: trend.price,
      // Trend gate to zero means exit fully: sell the exact held qty.
      qty:
        targetUsd === 0 && held && held.qty > 0 ? held.qty : null,
    });
    if (ok && deltaUsd > 0 && !state.entries[symbol]) {
      state.entries[symbol] = {
        entryPrice: trend.price,
        peakPrice: trend.price,
      };
      await saveState(state);
    }
    if (ok && targetUsd === 0) {
      delete state.entries[symbol];
      await saveState(state);
    }
  }
  log("cycle done");
}

async function main() {
  if (!API_KEY) throw new Error("CT_API_KEY is not set");
  if (!/^[0-9a-f]{8}$/i.test(COMMIT8)) {
    throw new Error("RACE_COMMIT8 must be the 8-character commit prefix");
  }
  const state = await loadState();
  log(
    `starting: commit8=${COMMIT8} poll=${POLL_SEC}s once=${ONCE} ` +
      `next seq=${state.seq + 1}`,
  );
  for (;;) {
    try {
      await runCycle(state);
    } catch (error) {
      // A failed cycle (network, venue hiccup) must not kill the bot.
      warn(`cycle failed: ${error.message}`);
      if (ONCE) process.exitCode = 1;
    }
    if (ONCE) break;
    await sleep(POLL_SEC * 1000);
  }
  log("exiting");
}

main().catch((error) => {
  warn(`fatal: ${error.message}`);
  process.exitCode = 1;
});
