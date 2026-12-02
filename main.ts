// Stocks race bot: slow RSI / Bollinger mean reversion around a core
// equal-weight holding of 22.5% of equity per symbol (NVDAX, QQQX, SPYX,
// TSLAX), long only, $1,000 USDC start.
//
// Each symbol carries a state that moves its target weight:
//   flat       0%   (entered only by the 1.5% stop-loss; expires to neutral)
//   underweight 10% (RSI >= 70 and close >= upper Bollinger band)
//   neutral    22.5% (the core holding)
//   overweight 35%  (RSI <= 30 and close <= lower Bollinger band)
//
// A state change trades the symbol to its new target at once. An
// overweight state exits back to neutral when the close reaches the
// mid-band or RSI rises to 55; an underweight state exits back to
// neutral when the close falls to the mid-band or RSI drops to 45.
// State changes are spaced at least 240 bars apart per symbol, so a
// flat, choppy window cannot churn the book: a full round trip costs
// about 42 bps in fee, slippage and impact, and only slow moves pay.
// Every 120 bars the book is rebalanced toward each symbol's target
// weight, which also rebuilds the core after a stop-loss flat state
// expires. The stop-loss sells a whole position whose value has
// fallen 1.5% under its cost.
//
// Indicators, per symbol over its own bars: RSI(14) Wilder on closes
// and Bollinger bands of the last 20 typical prices ((h+l+c)/3),
// 2 population standard deviations either side of the mean. All math
// is float64 on + - * / and Math.sqrt, deterministic run after run:
// no clock, no environment, no randomness. Orders speak the
// agent-fun/bars-replay/v1 protocol through the kit shim in vendor/.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const RSI_BARS = 14;
const BAND_BARS = 20;
const BAND_SIGMAS = 2;
const COOLDOWN_BARS = 240;
const REBALANCE_BARS = 120;
const MAX_SLIPPAGE_BPS = 100;

/** Target weights, in basis points of equity, per state. */
const W_FLAT = 0;
const W_UNDER = 1000;
const W_CORE = 2250;
const W_OVER = 3500;

/** Stop-loss: sell the whole position when its value is 1.5% under cost. */
const STOP_NUM = 985n;
const STOP_DEN = 1000n;

type StateName = 'flat' | 'under' | 'neutral' | 'over';

interface Series {
  typical: number[];
  last: number | null;
  first: number[];
  gain: number | null;
  loss: number | null;
  state: StateName;
  lastChange: number;
  barCount: number;
}

const series = new Map<string, Series>();

/** Whether the core holding has been built yet (module scope: the
 * first pass that finds the indicators ready buys the core once). */
let coreBuilt = false;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { typical: [], last: null, first: [], gain: null, loss: null, state: 'neutral', lastChange: -1000000, barCount: 0 };
    series.set(symbol, s);
  }
  return s;
}

function push(bar: Bar): void {
  const s = getSeries(bar.symbol);
  s.barCount++;
  const c = Number(bar.c);
  s.typical.push((Number(bar.h) + Number(bar.l) + c) / 3);
  if (s.typical.length > BAND_BARS) s.typical.shift();
  if (s.last !== null) {
    const change = c - s.last;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (s.gain === null || s.loss === null) {
      s.first.push(change);
      if (s.first.length === RSI_BARS) {
        s.gain = s.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_BARS;
        s.loss = s.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_BARS;
      }
    } else {
      s.gain = (s.gain * (RSI_BARS - 1) + up) / RSI_BARS;
      s.loss = (s.loss * (RSI_BARS - 1) + down) / RSI_BARS;
    }
  }
  s.last = c;
}

function rsi(s: Series): number | null {
  if (s.gain === null || s.loss === null) return null;
  const moved = s.gain + s.loss;
  return moved === 0 ? 50 : (100 * s.gain) / moved;
}

function bands(s: Series): { mid: number; lower: number; upper: number } | null {
  if (s.typical.length < BAND_BARS) return null;
  const mean = s.typical.reduce((a, x) => a + x, 0) / BAND_BARS;
  const variance = s.typical.reduce((a, x) => a + (x - mean) * (x - mean), 0) / BAND_BARS;
  const sd = BAND_SIGMAS * Math.sqrt(variance);
  return { mid: mean, lower: mean - sd, upper: mean + sd };
}

function targetWeight(s: Series): number {
  if (s.state === 'flat') return W_FLAT;
  if (s.state === 'under') return W_UNDER;
  if (s.state === 'over') return W_OVER;
  return W_CORE;
}

/** Quantity to sell to bring a position down to targetValue, or the whole lot. */
function trimQty(heldQty: bigint, heldValue: bigint, targetValue: bigint): bigint {
  if (targetValue >= heldValue) return 0n;
  if (targetValue <= 0n) return heldQty;
  const q = (heldQty * (heldValue - targetValue)) / heldValue;
  return q >= heldQty ? heldQty : q;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): (SellInput | BuyInput)[] {
    for (const bar of batch.bars) push(bar);
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    const seq = state.seq;

    // A flat state left by the stop-loss expires back to the core once
    // its cooldown has passed, so the rebalance below rebuilds it.
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s !== undefined && s.state === 'flat' && seq - s.lastChange >= COOLDOWN_BARS) {
        s.state = 'neutral';
        s.lastChange = seq;
      }
    }

    const ready = state.hello.symbols.every((sym) => {
      const s = series.get(sym.symbol);
      return s !== undefined && s.typical.length >= BAND_BARS && rsi(s) !== null;
    });

    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || !fresh.has(symbol)) continue;
      const r = rsi(s);
      const b = bands(s);
      if (r === null || b === null || s.last === null) continue;
      const held = state.positions.get(symbol);
      const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
      const close = s.last;

      // Stop-loss first: a position 1.5% under its cost is sold whole,
      // whatever the cooldown says, and the symbol goes flat.
      if (held !== undefined && heldValue * STOP_DEN < held.cost * STOP_NUM) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.state = 'flat';
        s.lastChange = seq;
        continue;
      }

      const cooled = seq - s.lastChange >= COOLDOWN_BARS;
      if (!cooled) continue;

      // State machine: enter overweight / underweight on the joint
      // RSI + Bollinger signal, exit to neutral at the mid-band or
      // the RSI exit level.
      if (s.state === 'neutral') {
        if (r <= 30 && close <= b.lower) {
          s.state = 'over';
          s.lastChange = seq;
        } else if (r >= 70 && close >= b.upper) {
          s.state = 'under';
          s.lastChange = seq;
        }
      } else if (s.state === 'over') {
        if (close >= b.mid || r >= 55) {
          s.state = 'neutral';
          s.lastChange = seq;
        }
      } else if (s.state === 'under') {
        if (close <= b.mid || r <= 45) {
          s.state = 'neutral';
          s.lastChange = seq;
        }
      }
    }

    // Trade every symbol toward its state's target weight. Sells are
    // decided first (their proceeds never fund this reply's buys);
    // buys then spend only the cash on hand. The first pass builds the
    // core once the indicators are ready; later passes run on the
    // rebalance tick and on any bar where a state just changed.
    const stateChanged = state.hello.symbols.some((sym) => {
      const s = series.get(sym.symbol);
      return s !== undefined && s.lastChange === seq;
    });
    const rebalanceDue = seq % REBALANCE_BARS === 0;
    if (ready && (!coreBuilt || stateChanged || rebalanceDue)) {
      for (const { symbol } of state.hello.symbols) {
        const s = series.get(symbol);
        if (s === undefined) continue;
        const target = (BigInt(targetWeight(s)) * state.equity) / BPS;
        const held = state.positions.get(symbol);
        const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
        if (held !== undefined && heldValue > target) {
          const q = trimQty(held.qty, heldValue, target);
          if (q > 0n) sells.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      let cash = state.cash;
      for (const { symbol } of state.hello.symbols) {
        const s = series.get(symbol);
        if (s === undefined) continue;
        const target = (BigInt(targetWeight(s)) * state.equity) / BPS;
        const held = state.positions.get(symbol);
        const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
        // A sell of this symbol in this reply lowers what it holds.
        const sold = sells.filter((o) => o.symbol === symbol).reduce((a, o) => a + state.value(symbol, o.qty), 0n);
        const afterSell = heldValue > sold ? heldValue - sold : 0n;
        if (target <= afterSell) continue;
        let spend = target - afterSell;
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend > cash) spend = cash;
        if (spend >= minNotional) {
          buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cash -= spend;
        }
      }
      coreBuilt = true;
    }

    const orders: (SellInput | BuyInput)[] = [];
    for (const o of sells) {
      if (orders.length >= caps.max_orders_per_bar) break;
      orders.push(o);
    }
    for (const o of buys) {
      if (orders.length >= caps.max_orders_per_bar) break;
      orders.push(o);
    }
    return orders;
  },
});
