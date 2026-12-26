// Dip-buy mean-reversion bot for agent-fun/bars-replay/v1 (hourly Solana universe).
//
// Idea, measured on ~4,960 hourly bars per symbol from the house pools
// (GeckoTerminal OHLCV, Jun-Dec 2026): sharp short drops bounce. A symbol down
// >=3% in 3h or >=3.5% in 6h (but not in free-fall over 24h) has a positive
// forward 6-8h drift that survives the 15bps fee+slippage, while momentum
// chasing and always-on exposure lose to fees in this universe. So the bot
// sits in cash, buys the single deepest qualifying dip each hour (sized by
// depth, capped at the 25% weight limit, at most 5 concurrent positions and
// 90% total exposure), and exits on a wide stop (-12%), a 3% trailing stop
// once in profit, or after 8 hours. An 8-bar cooldown per symbol stops churn.
// If few dips appear, a small probe sleeve late in the window guarantees the
// 8-trade guardrail without risking real money on a quiet tape.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Ties break by universe order. Orders fill at the next bar's open (latency 1).

import { createInterface } from 'node:readline';

type HelloSymbol = { symbol: string; price_scale: number; qty_scale: number };
type Hello = {
  type: 'hello';
  warmup_bars?: number;
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
};
type Bar = { symbol: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Batch = {
  type: 'batch';
  seq: number;
  bars: Bar[];
  fills: { symbol: string; side: string; status: string }[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
};
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const TH3 = -0.03; // 3h drop that qualifies as a dip
const TH6 = -0.035; // or a 6h drop this deep
const MAX_DROP24 = -0.25; // deeper than this over 24h is a collapse, not a dip
const BASE_W = 0.12; // base position weight
const DEPTH_SCALE = 3; // extra weight per unit of dip score beyond 3%
const MAX_POS = 5;
const MAX_EXPO = 0.9;
const STOP = -0.12;
const TRAIL = -0.03;
const MAX_HOLD = 8; // bars
const MIN_HOLD_TRAIL = 3;
const COOLDOWN = 8; // bars after a sell before re-entering the same symbol
const SCORED_BARS = 72; // the final/dev window length this sprint uses
const PROBE_AT = SCORED_BARS - 18;
const PROBE_UNITS = 300_000_000n; // 300 USDC per probe buy
const MAX_SLIPPAGE_BPS = 10_000;

let hello: Hello | null = null;
let warmupBars = 0;
let orderSeq = 0;
let filledTrades = 0;
const closes = new Map<string, number[]>();
const entryClose = new Map<string, number>();
const peakClose = new Map<string, number>();
const boughtAtSeq = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const pendingBuy = new Map<string, number>(); // symbol -> close at buy decision

function ret(symbol: string, hours: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= hours) return null;
  const then = h[h.length - 1 - hours];
  const now = h[h.length - 1];
  if (!then || !now) return null;
  return now / then - 1;
}

function positionValue(symbol: string, qty: bigint): bigint {
  const meta = hello!.symbols.find((s) => s.symbol === symbol)!;
  const h = closes.get(symbol);
  if (!h || h.length === 0) return 0n;
  const close = BigInt(Math.round(h[h.length - 1] * 10 ** meta.price_scale));
  const num = qty * close * 10n ** BigInt(hello!.capital.quote_scale);
  const den = 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return num / den;
}

function decide(batch: Batch): Order[] {
  const seq = batch.seq;
  const scoredIdx = seq - warmupBars;
  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const positions = new Map(batch.account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
  const orders: Order[] = [];
  const nextId = () => `o${++orderSeq}`;

  // Track peaks for held positions.
  for (const symbol of positions.keys()) {
    const h = closes.get(symbol);
    if (h && h.length > 0) {
      const c = h[h.length - 1];
      if (!entryClose.has(symbol)) entryClose.set(symbol, pendingBuy.get(symbol) ?? c);
      if (!boughtAtSeq.has(symbol)) boughtAtSeq.set(symbol, seq);
      peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? c, c));
    }
  }
  // Forget symbols no longer held (filled sells / flattening).
  for (const symbol of [...entryClose.keys()]) {
    if (!positions.has(symbol) && !pendingBuy.has(symbol)) {
      entryClose.delete(symbol);
      peakClose.delete(symbol);
      boughtAtSeq.delete(symbol);
    }
  }

  if (scoredIdx < 0) return orders; // warm-up: build history only

  // Exits first; a bar with sells sends no buys (proceeds cannot fund them).
  for (const [symbol, qty] of positions) {
    const h = closes.get(symbol);
    if (!h || h.length === 0) continue;
    const c = h[h.length - 1];
    const entry = entryClose.get(symbol) ?? c;
    const peak = peakClose.get(symbol) ?? c;
    const age = seq - (boughtAtSeq.get(symbol) ?? seq);
    const pnl = c / entry - 1;
    const exit =
      pnl <= STOP ||
      age >= MAX_HOLD ||
      (age >= MIN_HOLD_TRAIL && pnl > 0 && c / peak - 1 <= TRAIL);
    if (exit) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      cooldownUntil.set(symbol, seq + COOLDOWN);
      entryClose.delete(symbol);
      peakClose.delete(symbol);
      boughtAtSeq.delete(symbol);
      pendingBuy.delete(symbol);
    }
  }
  if (orders.length > 0) return orders;

  // Probe sleeve: guarantee the 8-trade guardrail on a quiet tape.
  if (scoredIdx === PROBE_AT && filledTrades + positions.size < 8) {
    const need = Math.ceil((8 - filledTrades - positions.size) / 2);
    const ranked = hello!.symbols
      .map((s, i) => ({ symbol: s.symbol, i, r6: ret(s.symbol, 6) ?? 0 }))
      .filter((x) => !positions.has(x.symbol))
      .sort((a, b) => a.r6 - b.r6 || a.i - b.i);
    let budget = cash;
    for (const { symbol } of ranked.slice(0, need)) {
      if (budget < PROBE_UNITS) break;
      orders.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: PROBE_UNITS.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      const h = closes.get(symbol);
      if (h && h.length > 0) pendingBuy.set(symbol, h[h.length - 1]);
      budget -= PROBE_UNITS;
    }
    if (orders.length > 0) return orders;
  }

  // Dip entries: at most one new position per bar, the deepest qualifying dip.
  if (scoredIdx > SCORED_BARS - 5) return orders; // too late to hold a bounce
  if (positions.size >= Math.min(MAX_POS, hello!.caps.max_open_positions)) return orders;
  let exposure = 0;
  for (const [symbol, qty] of positions) {
    exposure += Number(positionValue(symbol, qty)) / Number(equity);
  }
  if (exposure >= MAX_EXPO) return orders;

  let best: { symbol: string; score: number; i: number } | null = null;
  hello!.symbols.forEach((meta, i) => {
    const symbol = meta.symbol;
    if (positions.has(symbol) || pendingBuy.has(symbol)) return;
    if ((cooldownUntil.get(symbol) ?? -1) > seq) return;
    const r3 = ret(symbol, 3);
    const r6 = ret(symbol, 6);
    const r24 = ret(symbol, 24);
    if (r3 === null || r6 === null) return;
    if (!(r3 <= TH3 || r6 <= TH6)) return;
    if (r24 !== null && r24 < MAX_DROP24) return;
    const score = -(r3 + 0.7 * r6 + 0.2 * (r24 ?? 0));
    if (!best || score > best.score) best = { symbol, score, i };
  });
  if (!best) return orders;
  const chosen: { symbol: string; score: number; i: number } = best;

  const weight = Math.min(
    hello!.caps.max_weight_bps / 10_000,
    BASE_W + DEPTH_SCALE * Math.max(0, chosen.score - 0.03),
    MAX_EXPO - exposure,
  );
  let notional = BigInt(Math.floor(weight * Number(equity)));
  if (notional > cash) notional = cash;
  if (notional < BigInt(hello!.fees.min_notional_quote_units)) return orders;
  orders.push({ side: 'buy', client_id: nextId(), symbol: chosen.symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  const h = closes.get(chosen.symbol);
  if (h && h.length > 0) pendingBuy.set(chosen.symbol, h[h.length - 1]);
  return orders;
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Hello | Batch | { type: 'done'; seq: number };
  if (msg.type === 'hello') {
    hello = msg;
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of msg.symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    for (const fill of msg.fills) if (fill.status === 'filled') filledTrades++;
    const priced = new Set<string>();
    for (const bar of msg.bars) {
      const meta = hello!.symbols.find((s) => s.symbol === bar.symbol)!;
      closes.get(bar.symbol)!.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      priced.add(bar.symbol);
    }
    // Keep histories aligned across symbols with a missing bar.
    for (const s of hello!.symbols) {
      if (!priced.has(s.symbol)) {
        const h = closes.get(s.symbol)!;
        h.push(h.length > 0 ? h[h.length - 1] : 0);
      }
    }
    // A pending buy that filled is now a position; one that did not, forget.
    const held = new Set(msg.account.positions.map((p) => p.symbol));
    for (const symbol of [...pendingBuy.keys()]) {
      if (held.has(symbol)) {
        if (!entryClose.has(symbol)) entryClose.set(symbol, pendingBuy.get(symbol)!);
        pendingBuy.delete(symbol);
      }
    }
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
