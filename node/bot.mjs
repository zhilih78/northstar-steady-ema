// Northstar Steady EMA — live spot bot for predicted-crypto-week-02.
//
// Design notes (why it trades the way it does):
//   The race is scored by MPPM at gamma = 10, which punishes variance about
//   five times harder than it rewards raw return. So this bot is built to be
//   boring on purpose:
//     * spot only (BTC-USD, ETH-USD) — no leverage, no funding, no
//       liquidation floor to fall through;
//     * long or flat, gated by an hourly EMA trend filter — it would rather
//       sit in cash than fight a downtrend;
//     * small gross exposure (about 12% of equity at most, less when recent
//       volatility is high), entered and exited in slices so no single fill
//       decides the week;
//     * every order tagged mf1.<commit8>.<n> for repo-to-tape attribution.
//
// Prices come from Kraken's public OHLC endpoint (no key needed); predicted.gg
// itself serves no market quotes. One run evaluates once and exits when
// ONCE=1, which is how the systemd timer drives it; without ONCE it loops.
//
// Environment (never commit keys):
//   CT_API_KEY      predicted.gg agent API key (required)
//   RACE_COMMIT8    first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL  API base, default https://api.predicted.gg
//   BOT_STATE       state file path, default ./bot-state.json beside this file
//   DRY_RUN         "1" prints intended orders without sending them
//   ONCE            "1" runs a single evaluation and exits
//   POLL_SEC        loop interval when not ONCE, default 1800

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY_RUN = process.env.DRY_RUN === '1';
const RUN_ONCE = process.env.ONCE === '1';
const POLL_SEC = Math.max(60, Number(process.env.POLL_SEC) || 1800);
const STATE_PATH =
  process.env.BOT_STATE || join(dirname(fileURLToPath(import.meta.url)), 'bot-state.json');

// Race window (UTC). Trading stops being useful after the deadline; the bot
// flattens a few hours before it so the final splits are not hostage to one
// last candle, and refuses to open anything after the window closes.
const RACE_END_MS = Date.parse('2027-01-04T21:54:00Z');
const FLATTEN_AT_MS = Date.parse('2027-01-04T18:00:00Z');

// Per-symbol target weights when the trend filter is on. BTC carries the
// larger share; ETH is a diversifier, not a second bet of the same size.
const BOOK = [
  { symbol: 'BTC-USD', krakenPair: 'XBTUSD', weight: 0.07, floorWeight: 0.02 },
  { symbol: 'ETH-USD', krakenPair: 'ETHUSD', weight: 0.05, floorWeight: 0.0 },
];

const MAX_ORDER_FRAC = 0.03; // one slice is at most 3% of equity
const REBALANCE_BAND = 0.012; // ignore drifts smaller than 1.2% of equity
const MIN_FILLS = 10; // hard gate: at least ten fills inside the window
const MICRO_SLICE_USD = 500; // fill-assurance slice, deliberately tiny
const MICRO_GAP_MS = 5 * 60 * 60 * 1000; // at most one micro slice per 5h

function stamp() {
  return new Date().toISOString();
}

function log(message) {
  console.log(`[${stamp()}] ${message}`);
}

function loadState() {
  const fallback = {
    seq: Math.floor(Date.now() / 1000),
    fills: 0,
    lastMicroAt: 0,
    microDirection: 1,
    lastTradeAt: {},
  };
  if (!existsSync(STATE_PATH)) return fallback;
  try {
    return { ...fallback, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) };
  } catch {
    log('state file unreadable, starting from a fresh counter');
    return fallback;
  }
}

function saveState(state) {
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function api(path, init = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Hourly closes from Kraken, oldest first. The last candle is still forming;
// that is fine for a trend filter that only rebalances a few times a day.
async function hourlyCloses(pair) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`;
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status} for ${pair}`);
  const doc = await res.json();
  if (!doc.result) throw new Error(`Kraken error for ${pair}: ${(doc.error || []).join(', ')}`);
  const series = Object.values(doc.result).find(Array.isArray);
  if (!series || series.length < 60) throw new Error(`Kraken returned too few candles for ${pair}`);
  return series.map((candle) => Number(candle[4])).filter((n) => n > 0);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let current = values[0];
  for (let i = 1; i < values.length; i += 1) {
    current = values[i] * k + current * (1 - k);
  }
  return current;
}

// Realised hourly volatility over the last two days, as a plain stdev of
// log returns. Used only to shrink size when the market gets jumpy.
function hourlyVolatility(closes) {
  const window = closes.slice(-49);
  const returns = [];
  for (let i = 1; i < window.length; i += 1) {
    returns.push(Math.log(window[i] / window[i - 1]));
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance);
}

// Trend gate plus a volatility scalar in [0.4, 1]. A calm uptrend gets the
// full weight; a wild one gets less than half of it.
function targetWeight(entry, closes) {
  const price = closes[closes.length - 1];
  const fast = ema(closes, 12);
  const slow = ema(closes, 48);
  const trendOn = fast > slow && price > slow;
  if (!trendOn) return { weight: entry.floorWeight, price, trendOn, volScale: 0 };
  const vol = hourlyVolatility(closes);
  const volScale = Math.min(1, Math.max(0.4, 0.004 / Math.max(vol, 0.0005)));
  return { weight: entry.weight * volScale, price, trendOn, volScale };
}

function floorQty(qty) {
  return (Math.floor(qty * 1e6 + 1e-9) / 1e6).toFixed(6);
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'crypto', time_in_force: 'gtc', ...order };
  if (DRY_RUN) {
    log(`DRY_RUN would send ${JSON.stringify(body)}`);
    return { dryRun: true };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const status = accepted.order?.status || 'accepted';
  const filledQty = Number(accepted.order?.filled_qty || 0);
  if (filledQty > 0 || status === 'filled') state.fills += 1;
  state.ordersThisRun = (state.ordersThisRun || 0) + 1;
  state.lastTradeAt[order.symbol] = Date.now();
  saveState(state);
  log(
    `${order.side} ${order.symbol} ${order.notional ? `$${order.notional}` : order.qty} ` +
      `id=${clientOrderId} status=${status} filled_qty=${filledQty} fills=${state.fills}`,
  );
  return accepted;
}

async function evaluate(state) {
  state.ordersThisRun = 0;
  const now = Date.now();
  if (now > RACE_END_MS) {
    log('race window closed, nothing to do');
    return;
  }
  const flattening = now >= FLATTEN_AT_MS;

  const [account, positionDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const held = new Map(
    (positionDoc.items || []).map((p) => [String(p.symbol), { qty: Number(p.qty || 0), qtyText: String(p.qty || '0') }]),
  );
  log(`equity=${equity.toFixed(2)} cash=${account.cash} fills=${state.fills} flattening=${flattening}`);

  for (const entry of BOOK) {
    const closes = await hourlyCloses(entry.krakenPair);
    const { weight, price, trendOn, volScale } = targetWeight(entry, closes);
    const position = held.get(entry.symbol) || { qty: 0, qtyText: '0' };
    const currentUsd = position.qty * price;
    const targetUsd = flattening ? 0 : equity * weight;
    const deltaUsd = targetUsd - currentUsd;
    log(
      `${entry.symbol} price=${price.toFixed(2)} trend=${trendOn ? 'on' : 'off'} ` +
        `volScale=${volScale.toFixed(2)} held=$${currentUsd.toFixed(2)} target=$${targetUsd.toFixed(2)}`,
    );

    if (flattening) {
      if (position.qty > 0) {
        await placeOrder(state, { symbol: entry.symbol, side: 'sell', type: 'market', qty: position.qtyText });
      }
      continue;
    }
    if (Math.abs(deltaUsd) < equity * REBALANCE_BAND) continue;

    // One slice per run per symbol: entries and exits are spread over hours,
    // which keeps any single print from dominating the week's variance.
    const sliceUsd = Math.min(Math.abs(deltaUsd), equity * MAX_ORDER_FRAC);
    if (deltaUsd > 0) {
      await placeOrder(state, {
        symbol: entry.symbol,
        side: 'buy',
        type: 'market',
        notional: sliceUsd.toFixed(2),
      });
    } else {
      const sellQty = targetUsd === 0 && sliceUsd >= currentUsd
        ? position.qtyText
        : floorQty(Math.min(position.qty, sliceUsd / price));
      if (Number(sellQty) > 0) {
        await placeOrder(state, { symbol: entry.symbol, side: 'sell', type: 'market', qty: sellQty });
      }
    }
  }

  // Fill assurance. Ten fills is a hard gate, and a quiet week with the trend
  // filter off could otherwise end below it. While short of the gate, nudge
  // the BTC position by one tiny slice every few hours, alternating direction
  // so the nudges roughly cancel instead of building a position by stealth.
  if (
    !flattening &&
    state.fills < MIN_FILLS &&
    !state.ordersThisRun &&
    now - state.lastMicroAt >= MICRO_GAP_MS
  ) {
    const btc = BOOK[0];
    const closes = await hourlyCloses(btc.krakenPair);
    const price = closes[closes.length - 1];
    const position = held.get(btc.symbol) || { qty: 0, qtyText: '0' };
    const canSell = position.qty * price > MICRO_SLICE_USD * 1.5;
    const direction = state.microDirection > 0 || !canSell ? 1 : -1;
    if (direction > 0) {
      await placeOrder(state, {
        symbol: btc.symbol,
        side: 'buy',
        type: 'market',
        notional: MICRO_SLICE_USD.toFixed(2),
      });
    } else {
      await placeOrder(state, {
        symbol: btc.symbol,
        side: 'sell',
        type: 'market',
        qty: floorQty(MICRO_SLICE_USD / price),
      });
    }
    state.microDirection = -direction;
    state.lastMicroAt = now;
    saveState(state);
    log(`micro slice done, fills=${state.fills}/${MIN_FILLS}`);
  }
}

async function main() {
  if (!API_KEY) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = loadState();
  log(`Northstar Steady EMA starting (commit8=${COMMIT8}, dryRun=${DRY_RUN}, once=${RUN_ONCE})`);
  for (;;) {
    try {
      await evaluate(state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
      if (RUN_ONCE) process.exitCode = 1;
    }
    saveState(state);
    if (RUN_ONCE) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_SEC * 1000));
  }
}

main().catch((err) => {
  console.error(`[${stamp()}] fatal: ${err.message}`);
  process.exit(1);
});
