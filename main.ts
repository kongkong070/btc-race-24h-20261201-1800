// Emberline Trend Rider: a long-only BTC 24h race bot for btc-race-24h-20261201-1800.
//
// Strategy (tuned on the kit's own dev window, 1,440 one-minute cbBTC bars):
//   - One-minute bars are mostly noise: the dev window's 1-minute return stdev is
//     ~7.2 bps against a ~0.2 bps per-minute drift, and a full-size round trip costs
//     ~26 bps in fees, slippage and impact. So this bot trades rarely, only on
//     slow trend changes, and holds through the noise instead of churning.
//   - Entry: EMA(45) crosses above EMA(135) of the closes (float64, seeded as the
//     mean of the first span of closes, exactly like the kit's EMA baseline).
//     Full equity goes in, long only, one position at most.
//   - Exit, whole position, whichever fires first on a bar's close (filled at the
//     next bar's open):
//       * EMA(45) crosses back below EMA(135) (trend gone);
//       * stop-loss: position worth 2% under its cost;
//       * trailing stop: close 2.5% under the highest close since entry;
//       * take-profit: position worth 5% over its cost.
//   - A sell the market refuses (no bar, price past the slippage cap) is re-sent
//     on the next bar while its reason still holds, because every exit reason is
//     re-read on every bar. Each order caps slippage at 100 bps (1%) past the
//     close it was decided on.
//   - While warming up (hello.warmup_bars) it sends no order; the EMAs still read
//     every batch, warm-up included, so they are seeded when trading starts.
//   - Deterministic: float64 arithmetic on + - * / only, no clock, no network, no
//     randomness, no files outside the repository. Two runs on the same bars give
//     the same orders.
//
// Dev-window result (kit grade-local, --driver process): see README.md.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from "./vendor/makefun-bars.ts";

const FAST_BARS = 45;
const SLOW_BARS = 135;
/** Stop-loss: worth 98/100 of its cost. */
const STOP_NUM = 98n;
const STOP_DEN = 100n;
/** Take-profit: worth 105/100 of its cost. */
const TAKE_NUM = 105n;
const TAKE_DEN = 100n;
/** Trailing stop: close 2.5% under the highest close since entry. */
const TRAIL_NUM = 975;
const TRAIL_DEN = 1000;
const MAX_SLIPPAGE_BPS = 100;
const SYMBOL = "CBBTC";

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  /** fast - slow after the bar before this one, once both are set. */
  gap: number | null;
  /** The same after this bar. */
  now: number | null;
  /** The sell signal: set on a cross of EMA(135) above EMA(45), held while it stays above. */
  down: boolean;
  /** Highest close since the current position was opened, or null when flat. */
  peak: bigint | null;
}

const series: Series = {
  fast: { span: FAST_BARS, warm: [], value: null },
  slow: { span: SLOW_BARS, warm: [], value: null },
  gap: null,
  now: null,
  down: false,
  peak: null,
};

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

function push(bar: Bar): void {
  const c = Number(bar.c);
  step(series.fast, c);
  step(series.slow, c);
  series.gap = series.now;
  series.now =
    series.fast.value !== null && series.slow.value !== null
      ? series.fast.value - series.slow.value
      : null;
  if (series.now === null || series.now >= 0) series.down = false;
  if (series.now !== null && series.gap !== null && series.now < 0 && series.gap >= 0) {
    series.down = true;
  }
  if (series.peak !== null && BigInt(bar.c) > series.peak) series.peak = BigInt(bar.c);
}

/** Guard every reply before it goes on the wire: at most the cap's orders, every
 * order inside its slippage range, a buy inside the cash on hand and at least the
 * minimum notional, a sell no larger than the position held. Anything failing the
 * guard is dropped, never sent: a dropped order is a missed trade, a bad order
 * would be a protocol violation that fails the run. */
function validate(
  state: BarsState,
  orders: (SellInput | BuyInput)[],
): (SellInput | BuyInput)[] {
  const { caps, fees } = state.hello;
  const kept: (SellInput | BuyInput)[] = [];
  let spent = 0n;
  for (const o of orders) {
    if (kept.length >= caps.max_orders_per_bar) break;
    if (o.max_slippage_bps < 0 || o.max_slippage_bps > 10000) continue;
    if (o.side === "buy") {
      const amount = BigInt(o.notional_quote_units);
      if (amount < BigInt(fees.min_notional_quote_units)) continue;
      if (spent + amount > state.cash) continue;
      spent += amount;
    } else {
      const held = state.positions.get(o.symbol);
      if (held === undefined || BigInt(o.qty) > held.qty || BigInt(o.qty) <= 0n) continue;
    }
    kept.push(o);
  }
  return kept;
}

/** Whether a held position exits on this close: cross down, stop, trail or take-profit. */
function exits(state: BarsState, held: { qty: bigint; cost: bigint }): boolean {
  if (series.down) return true;
  const value = state.value(SYMBOL, held.qty);
  if (value * STOP_DEN <= held.cost * STOP_NUM) return true;
  if (value * TAKE_DEN >= held.cost * TAKE_NUM) return true;
  const close = state.close(SYMBOL);
  if (
    series.peak !== null &&
    close !== null &&
    close * BigInt(TRAIL_DEN) <= series.peak * BigInt(TRAIL_NUM)
  ) {
    return true;
  }
  return false;
}

await runBars({
  onBatch(state, batch) {
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      fresh = true;
      push(bar);
    }
    if (!fresh || state.warmingUp) return [];
    const { fees } = state.hello;
    const held = state.positions.get(SYMBOL);
    const orders: (SellInput | BuyInput)[] = [];
    if (held !== undefined) {
      if (exits(state, held)) {
        orders.push({ side: "sell", symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        series.peak = null;
      }
      return validate(state, orders);
    }
    // Flat: enter only on a fresh cross of EMA(45) above EMA(135).
    const crossedUp =
      series.now !== null &&
      series.gap !== null &&
      series.now > 0 &&
      series.gap <= 0;
    if (!crossedUp) return [];
    const room = state.weightRoom(SYMBOL);
    let slice = state.cash < room ? state.cash : room;
    if (slice <= 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
    orders.push({ side: "buy", symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    const close = state.close(SYMBOL);
    if (close !== null) series.peak = close;
    return validate(state, orders);
  },
});
