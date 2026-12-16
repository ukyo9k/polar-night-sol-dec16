// Polar Night SOL Hourly Sprint entry: "aurora tilt".
//
// Designed for a 72-bar (3 UTC day) final window, long-only, with a
// buy-and-hold hurdle (equal-weight basket of all 7 symbols, fully invested
// from the first tradable bar). Local replay on the kit dev window showed a
// concentrated momentum rotation whipsaws (87 trades, heavy fees, and it
// lags badly when the market rallies), so this bot tilts instead of rotates:
//
//   1. Start near the hurdle. On the first tradable bar it buys every priced
//      symbol at 12.5% of equity (~87.5% invested), so a straight rally does
//      not leave it chasing buy-and-hold from cash, while a small cash buffer
//      remains for the first tilt.
//   2. Tilt by momentum. Every 18 bars (first tilt at bar 6) each symbol is
//      scored by volatility-normalised momentum over 12h/24h/48h log returns
//      plus a trend term (close vs its 24-bar EMA). Target weights are an
//      inverse-volatility base scaled by exp(0.5 * clipped score), capped at
//      24% per symbol (under the 25% weight cap). Only a symbol in a genuine
//      breakdown (score < -2.5 and 12h return < -4%) is dropped to zero.
//   3. Breadth sets exposure. The fraction of symbols with a positive 12h
//      return, plus the median 12h return, scales total exposure between
//      ~30% in a broad decline and 98% in a broad advance: cash is the hedge
//      when the whole complex falls (no shorts are allowed).
//   4. A drawdown brake cuts exposure further as equity falls from its peak
//      (x0.7 past 6%, x0.45 past 10%, x0.25 past 15%), keeping the 25%
//      max-drawdown guardrail far away.
//   5. Hysteresis: positions adjust only when more than 4% of equity from
//      target, so fees (10 bps + 5 bps slippage a side) are not burned on
//      noise. Sell proceeds cannot fund buys in the same reply, so targets
//      persist between tilts and a rotation sells one bar, buys the next.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Same bars in, same orders out, byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 18; // bars between target recomputations
const FIRST_REBALANCE = 6; // first tilt, once a few bars of history exist
const MAX_WEIGHT = 0.24; // per symbol, under the 2500 bps cap
const INITIAL_PER_SYMBOL = 0.125; // 7 symbols -> ~87.5% invested at the open
const HYSTERESIS = 0.04; // fraction of equity before we bother trading
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1000;

const closes = new Map<string, number[]>();
let targets = new Map<string, number>(); // symbol -> target weight of equity
let lastTargetBar = -1;
let peakEquity = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const info = state.symbols.get(symbol);
  const raw = state.close(symbol);
  if (info === undefined || raw === null) return null;
  return Number(raw) / 10 ** info.price_scale;
}

function logReturn(series: number[], bars: number): number | null {
  if (series.length < 2) return null;
  const back = Math.min(bars, series.length - 1);
  const then = series[series.length - 1 - back]!;
  const now = series[series.length - 1]!;
  if (then <= 0 || now <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(series: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    rets.push(Math.log(series[i]! / series[i - 1]!));
  }
  if (rets.length < 2) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function ema(series: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = series[0]!;
  for (let i = 1; i < series.length; i++) value += k * (series[i]! - value);
  return value;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
  r12: number;
}

function scoreSymbols(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol);
    if (series === undefined || series.length < 3) continue;
    const r12 = logReturn(series, 12) ?? 0;
    const r24 = logReturn(series, 24) ?? r12;
    const r48 = logReturn(series, 48) ?? r24;
    const vol = hourlyVol(series);
    const trend = series[series.length - 1]! / ema(series, 24) - 1;
    // Momentum per unit of hourly volatility, plus a trend kicker. Horizons
    // are 12-48h: shorter ones whipsawed badly in local replay (87 trades).
    const momentum = (0.4 * r12 + 0.4 * r24 + 0.2 * r48) / vol;
    out.push({ symbol, score: momentum + 30 * trend, vol, r12 });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function exposureFor(scored: Scored[], equity: number): number {
  if (scored.length === 0) return 0;
  const breadth = scored.filter((s) => s.r12 > 0).length / scored.length;
  const sorted = [...scored].map((s) => s.r12).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  let exposure = 0.62 + 0.38 * breadth + 3 * median;
  if (median < -0.03) exposure = Math.min(exposure, 0.4);
  if (median > 0.02) exposure = Math.max(exposure, 0.85);
  // Drawdown brake: protect the 25% guardrail and the hurdle margin.
  if (peakEquity > 0 && equity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > 0.15) exposure *= 0.25;
    else if (drawdown > 0.1) exposure *= 0.45;
    else if (drawdown > 0.06) exposure *= 0.7;
  }
  return Math.max(0.3, Math.min(0.98, exposure));
}

function computeTargets(state: BarsState): void {
  const equity = Number(state.equity) / 1e6;
  const scored = scoreSymbols(state);
  targets = new Map();
  if (scored.length === 0) return;
  const exposure = exposureFor(scored, equity);
  // Tilt, don't rotate out: every symbol keeps a base weight (inverse-vol
  // raised to VEXP), scaled by exp(tilt * clipped score). Staying invested
  // in the whole basket keeps us near buy-and-hold in a rally, while the
  // tilt leans into strength and the exposure brake holds cash in a decline.
  // Only a symbol in a genuine breakdown (very negative score and 24h
  // return) is dropped to zero.
  const tilt = 0.5;
  const vexp = 0.5;
  const raw = scored.map((s) => {
    if (s.score < -2.5 && s.r12 < -0.04) return 0;
    const base = Math.pow(1 / s.vol, vexp);
    return base * Math.exp(tilt * Math.max(-2, Math.min(2, s.score)));
  });
  const total = raw.reduce((a, b) => a + b, 0);
  if (total <= 0) return;
  const weights = raw.map((r) => (exposure * r) / total);
  // Cap at MAX_WEIGHT, redistributing the excess to uncapped names.
  for (let pass = 0; pass < 3; pass++) {
    let excess = 0;
    for (let i = 0; i < weights.length; i++) {
      if (weights[i]! > MAX_WEIGHT) { excess += weights[i]! - MAX_WEIGHT; weights[i] = MAX_WEIGHT; }
    }
    if (excess <= 0) break;
    const room = weights.map((w, i) => (raw[i]! > 0 ? Math.max(0, MAX_WEIGHT - w) : 0));
    const roomTotal = room.reduce((a, b) => a + b, 0);
    if (roomTotal <= 0) break;
    for (let i = 0; i < weights.length; i++) weights[i] = weights[i]! + Math.min(room[i]!, (excess * room[i]!) / roomTotal);
  }
  scored.forEach((s, i) => { if (weights[i]! > 0.005) targets.set(s.symbol, weights[i]!); });
}

function ordersTowardTargets(state: BarsState): OrderInput[] {
  const equity = state.equity;
  if (equity === 0n) return [];
  const equityUsd = Number(equity) / 1e6;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];

  // Sells first: overweight or untargeted positions.
  for (const { symbol } of state.hello.symbols) {
    const position = state.positions.get(symbol);
    if (position === undefined || position.qty === 0n) continue;
    const value = state.value(symbol, position.qty);
    const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * equityUsd * 1e6));
    const excess = value - targetValue;
    if (excess <= 0n) continue;
    const fullExit = targetValue === 0n || value - excess < 5_000_000n;
    if (!fullExit && Number(excess) / 1e6 < HYSTERESIS * equityUsd) continue;
    const qty = fullExit ? position.qty : (position.qty * excess) / value;
    if (qty === 0n) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }

  // Buys with cash on hand only (this reply's sells settle next bar).
  let cashLeft = (state.cash * 995n) / 1000n;
  const buys: { symbol: string; amount: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const target = targets.get(symbol) ?? 0;
    if (target <= 0) continue;
    const position = state.positions.get(symbol);
    const value = position === undefined ? 0n : state.value(symbol, position.qty);
    const targetValue = BigInt(Math.floor(target * equityUsd * 1e6));
    const deficit = targetValue - value;
    if (deficit < minNotional) continue;
    if (value > 0n && Number(deficit) / 1e6 < HYSTERESIS * equityUsd) continue;
    const room = state.weightRoom(symbol);
    const amount = deficit < room ? deficit : room;
    if (amount >= minNotional) buys.push({ symbol, amount });
  }
  const wanted = buys.reduce((a, b) => a + b.amount, 0n);
  for (const buy of buys) {
    let amount = buy.amount;
    if (wanted > cashLeft && wanted > 0n) amount = (buy.amount * cashLeft) / wanted;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
      closes.set(bar.symbol, series);
    }
    const equityUsd = Number(state.equity) / 1e6;
    if (equityUsd > peakEquity) peakEquity = equityUsd;
    if (state.warmingUp) return [];

    const tradableBar = state.seq - state.warmupBars;
    if (tradableBar === 0) {
      // Opening basket: every priced symbol, ~91% invested in total.
      for (const { symbol } of state.hello.symbols) {
        if (priceOf(state, symbol) !== null) targets.set(symbol, INITIAL_PER_SYMBOL);
      }
      lastTargetBar = 0;
    } else if (tradableBar >= FIRST_REBALANCE && tradableBar - lastTargetBar >= (lastTargetBar === 0 ? FIRST_REBALANCE : REBALANCE_EVERY)) {
      computeTargets(state);
      lastTargetBar = tradableBar;
    }
    return ordersTowardTargets(state);
  },
});
