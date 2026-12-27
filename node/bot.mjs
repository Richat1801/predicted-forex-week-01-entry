// Calm Carry FX — live forex bot for predicted-forex-week-01.
//
// Scoring is annualized MPPM at gamma=10 over five forex trading days,
// which punishes variance far more than it rewards raw return. So this
// bot trades like the measure wants: many small, diversified positions
// in major pairs, sized as a tiny fraction of equity, nudged toward a
// slow momentum target in tranches, flattened before the New Year
// weekend gap and before the final lock. One bad day should cost basis
// points, never the race; a liquidation would floor the score at -100,
// so gross exposure stays in the teens of percent of equity, nowhere
// near the 5-10% margin that could ever threaten it.
//
// Prices come from Kraken's public API (predicted.gg serves no quotes);
// orders go only to predicted.gg with asset_class "fx", each tagged
// client_order_id mf1.<commit8>.<n> with a persisted, restart-safe
// counter. Market-closed and rollover refusals are logged and retried
// next cycle — the loop never crashes on a refused order.
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key
//   RACE_COMMIT8      first 8 hex chars of the submitted commit SHA
//   STATE_FILE        optional state path (counter, peak equity, cooldown)
//   POLL_SEC          optional seconds between cycles, default 120
//   PREDICTED_API_URL optional API base, default https://api.predicted.gg
//   ONCE=1            run a single cycle and exit (smoke test)

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---- strategy constants -------------------------------------------------
const PAIRS = ['EUR-USD', 'GBP-USD', 'AUD-USD', 'USD-CAD', 'USD-CHF']; // all .KRAKEN
const MAX_PAIR_FRAC = 0.035;    // target cap per pair: 3.5% of equity
const MAX_GROSS_FRAC = 0.16;    // hard gross cap across all pairs
const TRANCHE_FRAC = 0.008;     // max one order: 0.8% of equity (venue cap 25%)
const DEADBAND_FRAC = 0.0035;   // ignore target gaps under 0.35% of equity
const MAX_SPREAD_FRAC = 0.0006; // do not add exposure through a >6bp spread
const DRAWDOWN_STOP = 0.025;    // flatten + cool down after -2.5% from peak
const COOLDOWN_MS = 12 * 3600_000;
const WEEKEND_FLAT_FROM = Date.parse('2026-12-31T19:00:00Z'); // Thu 2pm NY
const WEEKEND_FLAT_UNTIL = Date.parse('2027-01-03T22:00:00Z'); // Sun 5pm NY reopen
const FINAL_NO_ADD_FROM = Date.parse('2027-01-04T18:00:00Z');
const FINAL_FLAT_FROM = Date.parse('2027-01-04T20:00:00Z');   // lock 22:00Z
const RACE_END = Date.parse('2027-01-04T22:00:00Z');

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

// ---- persistent state ---------------------------------------------------
function loadState(path) {
  const fallback = { seq: 0, peakEquity: 0, cooldownUntil: 0, orders: 0, fills: 0 };
  if (!path || !existsSync(path)) return fallback;
  try {
    return { ...fallback, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return fallback;
  }
}

function saveState(path, state) {
  if (!path) return;
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path); // atomic: a crash mid-write never corrupts state
}

// ---- predicted.gg API ---------------------------------------------------
async function api(base, key, path, init = {}) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// ---- Kraken public prices ------------------------------------------------
async function kraken(pathAndQuery) {
  const res = await fetch(`https://api.kraken.com/0/public/${pathAndQuery}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = await res.json();
  if (!doc.result) throw new Error(`Kraken error: ${(doc.error ?? []).join(', ') || 'no result'}`);
  return doc.result;
}

/** Mid + spread fraction per pair, one Ticker call for the whole basket. */
async function fetchQuotes() {
  const query = PAIRS.map((p) => p.replace('-', '')).join(',');
  const result = await kraken(`Ticker?assetVersion=1&pair=${query}`);
  const quotes = new Map();
  for (const pair of PAIRS) {
    const t = result[pair.replace('-', '/')];
    const ask = Number(t?.a?.[0]);
    const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0 && ask >= bid) {
      const mid = (ask + bid) / 2;
      quotes.set(pair, { mid, spreadFrac: (ask - bid) / mid });
    }
  }
  return quotes;
}

/** Hourly closes (oldest first) for the momentum signal. */
async function fetchHourlyCloses(pair) {
  const result = await kraken(`OHLC?assetVersion=1&pair=${pair.replace('-', '')}&interval=60`);
  const rows = result[pair.replace('-', '/')] ?? Object.values(result)[0] ?? [];
  return rows.map((r) => Number(r[4])).filter((c) => c > 0);
}

// ---- signal ---------------------------------------------------------------
function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

/**
 * Momentum score in [-1, 1]: mostly the trailing 24h return, partly the
 * 6h-vs-24h EMA gap, each squashed with tanh so a single jump cannot
 * demand a full position. A stretched price (|z| > 2.2 vs its 48h mean)
 * halves the score — calm carry does not chase.
 */
function momentumScore(closes) {
  if (closes.length < 30) return 0;
  const last = closes[closes.length - 1];
  const dayAgo = closes[closes.length - 25] ?? closes[0];
  const ret24 = last / dayAgo - 1;
  const emaGap = ema(closes.slice(-48), 6) / ema(closes.slice(-48), 24) - 1;
  let score = 0.6 * Math.tanh(ret24 / 0.004) + 0.4 * Math.tanh(emaGap / 0.002);
  const window = closes.slice(-48);
  const mean = window.reduce((a, b) => a + b, 0) / window.length;
  const sd = Math.sqrt(window.reduce((a, b) => a + (b - mean) ** 2, 0) / window.length);
  if (sd > 0 && Math.abs((last - mean) / sd) > 2.2) score *= 0.5;
  return Math.max(-1, Math.min(1, score));
}

/** USD value of one unit of base currency at the given mid price. */
function unitUsd(pair, mid) {
  const [base, quote] = pair.split('-');
  if (quote === 'USD') return mid;
  if (base === 'USD') return 1;
  throw new Error(`${pair} has no USD side`);
}

/** Floor a quantity to 2 decimals (Kraken fx qty_increment is far finer). */
function floorQty(qty) {
  return Math.floor(qty * 100 + 1e-9) / 100;
}

/** Signed position quantity in base units, tolerating either API shape. */
function signedQty(position) {
  if (!position) return 0;
  const qty = Number(position.qty ?? position.quantity ?? 0);
  if (!Number.isFinite(qty) || qty === 0) return 0;
  if (qty < 0) return qty;
  const side = String(position.side ?? position.direction ?? '').toLowerCase();
  return side.startsWith('short') || side === 'sell' ? -qty : qty;
}

function inRolloverPause(now) {
  // Daily pause 4:55-5:15pm New York = 21:55-22:15 UTC in winter.
  // Orders sent then are refused, so the bot simply waits a cycle
  // instead of burning tagged order ids on known refusals.
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return mins >= 21 * 60 + 55 && mins < 22 * 60 + 15;
}

// ---- one trading cycle ----------------------------------------------------
async function cycle(ctx) {
  const now = Date.now();
  if (now >= RACE_END) {
    log('race window over; standing down');
    return false;
  }

  const [account, posDoc, instDoc] = await Promise.all([
    api(ctx.base, ctx.key, '/v1/account'),
    api(ctx.base, ctx.key, '/v1/positions'),
    api(ctx.base, ctx.key, '/v1/instruments?asset_class=fx&limit=50'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  ctx.state.peakEquity = Math.max(ctx.state.peakEquity, equity);

  const tradable = new Map(
    (instDoc.items ?? [])
      .filter((i) => i.asset_class === 'fx' && !i.close_only)
      .map((i) => [String(i.symbol), i]),
  );
  const positions = new Map((posDoc.items ?? []).map((p) => [String(p.symbol), p]));

  const drawdown = ctx.state.peakEquity > 0 ? 1 - equity / ctx.state.peakEquity : 0;
  if (drawdown > DRAWDOWN_STOP && now >= ctx.state.cooldownUntil) {
    ctx.state.cooldownUntil = now + COOLDOWN_MS;
    log(`drawdown ${(drawdown * 100).toFixed(2)}% from peak: flattening, cooldown 12h`);
  }
  const flattening =
    now < ctx.state.cooldownUntil ||
    (now >= WEEKEND_FLAT_FROM && now < WEEKEND_FLAT_UNTIL) ||
    now >= FINAL_FLAT_FROM;
  const noAdd = flattening || now >= FINAL_NO_ADD_FROM;

  const quotes = await fetchQuotes();
  let grossFrac = 0;
  const plan = [];

  for (const pair of PAIRS) {
    const symbol = `${pair}.KRAKEN`;
    const quote = quotes.get(pair);
    if (!quote || !tradable.has(symbol)) {
      log(`${symbol} skipped: ${!quote ? 'no quote' : 'not in fx list'}`);
      continue;
    }
    const unit = unitUsd(pair, quote.mid);
    const held = signedQty(positions.get(symbol));
    const heldFrac = (held * unit) / equity;
    grossFrac += Math.abs(heldFrac);

    let targetFrac = 0;
    if (!flattening) {
      const closes = await fetchHourlyCloses(pair).catch((err) => {
        log(`${symbol} history failed (${err.message}); target 0 this cycle`);
        return [];
      });
      targetFrac = momentumScore(closes) * MAX_PAIR_FRAC;
    }
    plan.push({ pair, symbol, quote, unit, held, heldFrac, targetFrac });
  }

  // Gross cap: scale every target down together rather than dropping pairs.
  const targetGross = plan.reduce((a, p) => a + Math.abs(p.targetFrac), 0);
  if (targetGross > MAX_GROSS_FRAC) {
    const scale = MAX_GROSS_FRAC / targetGross;
    for (const p of plan) p.targetFrac *= scale;
  }

  log(
    `equity=$${equity.toFixed(2)} gross=${(grossFrac * 100).toFixed(2)}% ` +
      `mode=${flattening ? 'flatten' : noAdd ? 'no-add' : 'trade'} ` +
      plan.map((p) => `${p.pair} held=${(p.heldFrac * 100).toFixed(2)}% tgt=${(p.targetFrac * 100).toFixed(2)}%`).join(' '),
  );

  if (inRolloverPause(new Date(now))) {
    log('rollover pause; holding orders until next cycle');
    saveState(ctx.stateFile, ctx.state);
    return true;
  }

  for (const p of plan) {
    const deltaFrac = p.targetFrac - p.heldFrac;
    if (Math.abs(deltaFrac) < DEADBAND_FRAC && !(flattening && p.held !== 0)) continue;
    const adding = Math.abs(p.targetFrac) > Math.abs(p.heldFrac) && Math.sign(deltaFrac) === Math.sign(p.targetFrac || deltaFrac);
    if (noAdd && adding) continue;
    if (adding && p.quote.spreadFrac > MAX_SPREAD_FRAC) {
      log(`${p.symbol} add skipped: spread ${(p.quote.spreadFrac * 10000).toFixed(1)}bp too wide`);
      continue;
    }

    const trancheFrac = Math.sign(deltaFrac) * Math.min(Math.abs(deltaFrac), TRANCHE_FRAC);
    let qty = floorQty(Math.abs(trancheFrac * equity) / p.unit);
    const minQty = Number(tradable.get(p.symbol)?.min_qty ?? 0);
    // Closing the last of a position may need the exact held quantity.
    if (flattening && Math.abs(p.held) > 0 && qty >= Math.abs(p.held) * 0.98) {
      qty = Math.abs(p.held);
    }
    if (!(qty > 0) || qty < minQty) continue;

    ctx.state.seq = Math.max(ctx.state.seq + 1, Math.floor(now / 1000));
    const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
    const order = {
      client_order_id: clientOrderId,
      symbol: p.symbol,
      asset_class: 'fx',
      side: trancheFrac > 0 ? 'buy' : 'sell',
      type: 'market',
      qty: String(qty),
      time_in_force: 'gtc',
    };
    try {
      const accepted = await api(ctx.base, ctx.key, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(order),
      });
      ctx.state.orders += 1;
      const status = accepted.order?.status ?? 'accepted';
      const filled = accepted.order?.filled_qty ?? accepted.order?.filledQty ?? '';
      if (String(status).toLowerCase().includes('fill') || Number(filled) > 0) ctx.state.fills += 1;
      log(
        `${order.side} ${qty} ${p.symbol} @~${p.quote.mid} id=${clientOrderId} ` +
          `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? '?'} status=${status} filled=${filled}`,
      );
    } catch (err) {
      // Refused (market closed, rollover, pair delisted): log, keep going.
      log(`${p.symbol} order refused: ${err.message}`);
    }
    saveState(ctx.stateFile, ctx.state);
  }

  saveState(ctx.stateFile, ctx.state);
  return true;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const key = need('CT_API_KEY');
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const stateFile = process.env.STATE_FILE?.trim() || null;
  const pollSec = Math.max(30, Number(process.env.POLL_SEC) || 120);
  const ctx = { base, key, commit8, stateFile, state: loadState(stateFile) };
  log(`Calm Carry FX starting: pairs=${PAIRS.join(',')} commit8=${commit8} poll=${pollSec}s seq=${ctx.state.seq}`);

  while (true) {
    let keepGoing = true;
    try {
      keepGoing = await cycle(ctx);
    } catch (err) {
      log(`cycle error (retrying next poll): ${err.message}`);
    }
    if (!keepGoing || process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
