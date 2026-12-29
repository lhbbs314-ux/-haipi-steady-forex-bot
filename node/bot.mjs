// Haipi Steady Forex.
// Goal: a calm equity curve. MPPM(gamma=10) punishes variance hard, and
// forex daily moves are small, so this bot keeps total exposure near
// 30 percent of equity across four liquid pairs, long only, no leverage
// beyond the cash it holds. A trend gate per pair, a per-position stop,
// and a daily loss brake that flattens everything.
// Every order carries the race tag mf1.<commit8>.<sequence>.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const API_ROOT = (process.env.CT_API_URL || process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/$/, '');
const SECRET = process.env.CT_API_KEY || '';
const TAG = String(process.env.RACE_COMMIT8 || '').toLowerCase();
if (!SECRET) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(TAG)) throw new Error('RACE_COMMIT8 must be eight hex digits');

// venue symbol -> [yahoo symbol, target weight of equity]
const TARGETS = new Map([
  ['EUR-USD.MASSIVE_FX', ['EURUSD=X', 0.1]],
  ['GBP-USD.MASSIVE_FX', ['GBPUSD=X', 0.08]],
  ['AUD-USD.MASSIVE_FX', ['AUDUSD=X', 0.06]],
  ['USD-JPY.MASSIVE_FX', ['JPY=X', 0.06]],
]);
const POSITION_STOP = 0.99; // exit a pair that falls 1 percent under entry
const DAILY_BRAKE = 0.995; // flatten when the day is down 0.5 percent
const DEADBAND = 0.004; // ignore rebalances smaller than 0.4 percent of equity
const TRAILING_EXIT = 0.992; // also leave a pair 0.8 percent under its best print
const STATE_PATH = new URL('./bot-state.json', import.meta.url).pathname;

const memory = loadMemory();
function loadMemory() {
  const blank = { counter: 0, sessionDay: '', sessionEquity: 0, entryPrice: {}, peakPrice: {} };
  if (!existsSync(STATE_PATH)) return blank;
  try {
    return { ...blank, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) };
  } catch {
    return blank;
  }
}
function persist() {
  writeFileSync(STATE_PATH, JSON.stringify(memory, null, 2));
}
function stamp() {
  return new Date().toISOString();
}

async function callApi(route, options = {}) {
  const response = await fetch(API_ROOT + route, {
    method: options.method || 'GET',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: 'Bearer ' + SECRET,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(route + ' -> HTTP ' + response.status + ' ' + text.slice(0, 240));
  return text ? JSON.parse(text) : {};
}

async function quote(yahooSymbol) {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(yahooSymbol) + '?interval=30m&range=5d';
  const response = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!response.ok) throw new Error('quote ' + yahooSymbol + ' HTTP ' + response.status);
  const chart = (await response.json()).chart.result[0];
  const closes = chart.indicators.quote[0].close.filter((v) => typeof v === 'number' && v > 0);
  return { last: chart.meta.regularMarketPrice, closes };
}

function trendAllows(closes) {
  if (closes.length < 12) return true;
  const window = closes.slice(-48);
  const average = window.reduce((sum, v) => sum + v, 0) / window.length;
  const latest = closes[closes.length - 1];
  return latest >= average * 0.998;
}

async function placeOrder(fields) {
  memory.counter += 1;
  const clientOrderId = 'mf1.' + TAG + '.' + memory.counter;
  const payload = {
    client_order_id: clientOrderId,
    asset_class: 'fx',
    type: 'market',
    time_in_force: 'day',
    ...fields,
  };
  persist(); // consume the sequence even if the venue refuses, tags stay unique
  try {
    const result = await callApi('/v1/orders', { method: 'POST', body: payload });
    console.log(stamp(), fields.side, fields.symbol, fields.qty, clientOrderId, result.order?.status || 'sent');
    return result;
  } catch (error) {
    console.warn(stamp(), 'order refused', fields.side, fields.symbol, clientOrderId, error.message);
    return null;
  }
}

async function heldQuantities() {
  const listing = await callApi('/v1/positions');
  const held = new Map();
  for (const row of listing.items || []) held.set(String(row.symbol), Number(row.qty || 0));
  return held;
}

async function runCycle() {
  const account = await callApi('/v1/account');
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  const today = stamp().slice(0, 10);
  if (memory.sessionDay !== today) {
    memory.sessionDay = today;
    memory.sessionEquity = equity;
    persist();
  }
  const braking = memory.sessionEquity > 0 && equity < memory.sessionEquity * DAILY_BRAKE;
  const held = await heldQuantities();
  console.log(stamp(), 'equity', equity.toFixed(2), braking ? 'BRAKE' : 'normal');

  for (const [symbol, [yahooSymbol, weight]] of TARGETS) {
    const units = held.get(symbol) || 0;
    let last;
    let closes;
    try {
      ({ last, closes } = await quote(yahooSymbol));
    } catch (error) {
      console.warn(stamp(), symbol, error.message);
      continue;
    }
    // USD-JPY is quoted in yen; one unit is one dollar of base, so its
    // USD value per unit is 1. Other pairs: one unit is one unit of base
    // currency, worth `last` dollars.
    const usdPerUnit = symbol.startsWith('USD-') ? 1 : last;
    const entry = memory.entryPrice[symbol];
    if (units > 0) memory.peakPrice[symbol] = Math.max(memory.peakPrice[symbol] || 0, last);
    const stopped = units > 0 && entry && last < entry * POSITION_STOP;
    const trailed = units > 0 && memory.peakPrice[symbol] && last < memory.peakPrice[symbol] * TRAILING_EXIT;
    if (units > 0 && (braking || stopped || trailed)) {
      const sold = await placeOrder({ symbol, side: 'sell', qty: String(Math.floor(units)) });
      if (sold) { delete memory.entryPrice[symbol]; delete memory.peakPrice[symbol]; }
      persist();
      continue;
    }
    const wanted = braking || !trendAllows(closes) ? 0 : equity * weight;
    const gap = wanted - units * usdPerUnit;
    if (Math.abs(gap) < equity * DEADBAND) continue;
    if (gap > 0) {
      const buyUnits = Math.floor(gap / usdPerUnit);
      if (buyUnits >= 1) {
        const bought = await placeOrder({ symbol, side: 'buy', qty: String(buyUnits) });
        if (bought && !entry) memory.entryPrice[symbol] = last;
      }
    } else if (units > 0) {
      const sellUnits = Math.min(Math.floor(units), Math.floor(Math.abs(gap) / usdPerUnit));
      if (sellUnits >= 1) await placeOrder({ symbol, side: 'sell', qty: String(sellUnits) });
      if (wanted === 0) delete memory.entryPrice[symbol];
    }
    persist();
  }
}

const pauseSeconds = Math.max(60, Number(process.env.POLL_INTERVAL_SEC || 900));
console.log(stamp(), 'Haipi Steady Forex awake, tag', TAG, 'poll', pauseSeconds + 's');
for (;;) {
  try {
    await runCycle();
  } catch (error) {
    console.error(stamp(), 'cycle failed:', error.message);
  }
  if (process.env.ONCE === '1') break;
  await new Promise((resolve) => setTimeout(resolve, pauseSeconds * 1000));
}
