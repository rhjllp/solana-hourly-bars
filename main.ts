// Free Solana Hourly Bars Sprint — paper-trading bot, no real funds.
// Idea: over a 72-hour forward window, hourly crypto trends persist for
// half a day at a time but reverse hard. So this bot holds only the two
// strongest symbols by trailing 12-hour return, only while that return
// is positive, rebalances every 12 bars, and cuts any position whose
// trailing 6-hour return falls below -8% between rebalances. Sitting in
// cash when nothing trends is how it tries to beat buy-and-hold: it
// gives up some upside to dodge the drawdown that sinks a held basket.
// Guardrails need at least 8 trades: 12-hour rebalances over 72 hours
// with two slots rotate often enough, and the stop adds exits.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

// Revision note: 12-bar trend with a 6-bar stop, rather than a 24-bar
// hold, because a 72-hour window punishes slow exits more than churn.
const TREND_BARS = 12;
const STOP_BARS = 6;
const STOP_RETURN_BPS = -800n; // -8% over STOP_BARS exits early
const MAX_HELD = 2;
const MAX_SLIPPAGE_BPS = 10_000;

/** Latest close per symbol for every batch seen, indexed by seq. */
const closes = new Map<string, (bigint | null)[]>();
let nextRebalance = TREND_BARS;
let queuedBuys: string[] | null = null;

const slots = (state: BarsState) =>
  Math.min(MAX_HELD, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);

/** Trailing return in bps as a comparable pair, or null without both closes. */
function trailing(symbol: string, seq: number, bars: number): { now: bigint; then: bigint } | null {
  const series = closes.get(symbol);
  if (!series) return null;
  const now = series[seq];
  const then = series[seq - bars];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return { now, then };
}

function isPositive(r: { now: bigint; then: bigint }): boolean {
  return r.now > r.then;
}

function breachedStop(symbol: string, seq: number): boolean {
  const r = trailing(symbol, seq, STOP_BARS);
  if (!r) return false;
  // now/then - 1 < STOP_RETURN_BPS/10000, cross-multiplied exactly.
  return (r.now - r.then) * BPS < STOP_RETURN_BPS * r.then;
}

/** Top symbols by 12h return, positive trend only, strongest first. */
function leaders(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = trailing(symbol, seq, TREND_BARS);
    if (r && isPositive(r)) ranked.push({ symbol, now: r.now, then: r.then });
  }
  ranked.sort((a, b) => {
    const left = a.now * b.then;
    const right = b.now * a.then;
    return left > right ? -1 : left < right ? 1 : 0;
  });
  return ranked.slice(0, slots(state)).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const room = slots(state) - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(room, 0));
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({
    side: 'buy',
    symbol,
    notional_quote_units: slice,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(TREND_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      series.push(state.close(symbol));
      closes.set(symbol, series);
    }

    // Buys queued after a rebalance's sells: proceeds are in cash now.
    if (queuedBuys !== null) {
      const orders = buys(state, queuedBuys);
      queuedBuys = null;
      return orders;
    }

    // Stop-loss between rebalances.
    const stopped: OrderInput[] = [...state.positions]
      .filter(([symbol]) => breachedStop(symbol, batch.seq))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (stopped.length > 0 && batch.seq < nextRebalance) return stopped;

    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + TREND_BARS;

    const want = leaders(state, batch.seq);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (sells.length === 0) return buys(state, want);
    queuedBuys = want;
    return sells;
  },
});
