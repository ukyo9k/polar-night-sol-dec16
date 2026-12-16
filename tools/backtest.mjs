// Local replay harness for the bars-replay/v1 protocol (docker grade-local
// is not available on this machine). It spawns a bot (node <bot>/main.ts),
// feeds it a window of the kit's dev dataset, and simulates fills the way
// the SDK documents the market model:
//   - orders decided on bar k fill at bar k+1's open
//   - fee 10 bps, slippage 5 bps adverse, constant-product impact a/D per hop
//   - a buy's notional includes its fee; sell proceeds do not fund same-reply buys
//   - positions flatten at the last close (fee + slippage + impact applied)
// Usage: node tools/backtest.mjs <kitDir> <botDir> [startBar] [barCount] [--twice]
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const [kitDir, botDir, startArg, countArg, twiceArg] = process.argv.slice(2);
const start = Number(startArg ?? 0);
const count = Number(countArg ?? 72);

const manifest = JSON.parse(readFileSync(`${kitDir}/dataset/manifest.json`, 'utf8'));
const symbols = manifest.symbols.map((s) => ({
  symbol: s.symbol, mint: s.mint, price_scale: s.price_scale, qty_scale: s.qty_scale,
}));
const barsBySymbol = new Map();
for (const s of manifest.symbols) {
  const lines = gunzipSync(readFileSync(`${kitDir}/dataset/${s.file}`)).toString().trim().split('\n');
  let all = lines.map((l) => JSON.parse(l));
  if (process.env.MIRROR === '1') {
    // Synthetic rally: mirror log prices around the first close (vol preserved).
    const p0 = Number(BigInt(all[0].c));
    all = all.map((b) => {
      const inv = (raw) => String(Math.round(p0 * p0 / Number(BigInt(raw))));
      return { ...b, o: inv(b.o), h: inv(b.l), l: inv(b.h), c: inv(b.c) };
    });
  }
  if (process.env.SCALE) {
    const k = Number(process.env.SCALE);
    const p0 = Number(BigInt(all[0].c));
    const sc = (raw) => String(Math.round(p0 * Math.pow(Number(BigInt(raw)) / p0, k)));
    all = all.map((b) => ({ ...b, o: sc(b.o), h: sc(b.h), l: sc(b.l), c: sc(b.c) }));
  }
  barsBySymbol.set(s.symbol, all.slice(start, start + count));
}
const nBars = Math.min(...[...barsBySymbol.values()].map((b) => b.length));
const CAPITAL = 10_000_000_000n; // 10,000 USDC in micro units
const FEE_BPS = 10, SLIP_BPS = 5;

const price = (sym, raw) => Number(BigInt(raw)) / 10 ** symbols.find((s) => s.symbol === sym).price_scale;
const qtyScale = (sym) => symbols.find((s) => s.symbol === sym).qty_scale;

async function runOnce() {
  const child = spawn('node', [`${botDir}/main.ts`], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = '';
  const replies = [];
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      replies.push(line);
      const w = waiters.shift(); if (w) w(JSON.parse(line));
    }
  });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  const nextReply = () => new Promise((resolve) => {
    if (replies.length > sent) resolve(JSON.parse(replies[sent]));
    else waiters.push(resolve);
  });
  let sent = 0;

  send({
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1', symbols,
    capital: { quote: 'USDC', quote_scale: 6, quote_units: CAPITAL.toString() },
    bar_interval: '1h', first_close_ms: barsBySymbol.get(symbols[0].symbol)[0].t,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: FEE_BPS, slippage_bps: SLIP_BPS, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  });

  let cash = Number(CAPITAL) / 1e6;
  const positions = new Map(); // symbol -> units (float)
  let pending = []; // orders decided last bar, fill at this bar's open
  let trades = 0, feesPaid = 0;
  const equityCurve = [];
  const fillsLog = [];

  const valueAt = (sym, units, rawPrice) => units * price(sym, rawPrice);
  const account = (barIdx) => {
    let equity = cash;
    const pos = [];
    for (const [sym, units] of positions) {
      if (units <= 0) continue;
      const bar = barsBySymbol.get(sym)[barIdx];
      equity += valueAt(sym, units, bar.c);
      pos.push({ symbol: sym, qty: String(Math.floor(units * 10 ** qtyScale(sym))), cost_quote_units: '0' });
    }
    return {
      cash_quote_units: String(Math.max(0, Math.floor(cash * 1e6))),
      positions: pos,
      equity_quote_units: String(Math.max(0, Math.floor(equity * 1e6))),
    };
  };

  for (let k = 0; k < nBars; k++) {
    // Fill pending orders at this bar's open.
    const fills = [];
    for (const order of pending) {
      const bar = barsBySymbol.get(order.symbol)[k];
      const open = price(order.symbol, bar.o);
      const depthUsd = bar.o_depth.reduce((acc, d) => acc + 1 / (Number(BigInt(d)) / 1e6), 0); // sum 1/D
      if (order.side === 'buy') {
        const notional = Number(BigInt(order.notional_quote_units)) / 1e6;
        if (notional > cash + 1e-9) { fills.push({ ...order, status: 'rejected', reason: 'insufficient_cash' }); continue; }
        const fee = notional * FEE_BPS / 10000;
        const impact = (notional - fee) * depthUsd;
        const fillPrice = open * (1 + SLIP_BPS / 10000) * (1 + impact);
        const units = (notional - fee) / fillPrice;
        cash -= notional; feesPaid += fee; trades++;
        positions.set(order.symbol, (positions.get(order.symbol) ?? 0) + units);
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: k - 1, fill_bar: k, price: bar.o, qty: String(Math.floor(units * 10 ** qtyScale(order.symbol))), notional_quote_units: order.notional_quote_units, fee_quote_units: String(Math.floor(fee * 1e6)) });
        fillsLog.push(`bar${k} BUY ${order.symbol} $${notional.toFixed(0)} @${fillPrice.toPrecision(6)}`);
      } else {
        const held = positions.get(order.symbol) ?? 0;
        const units = Math.min(held, Number(BigInt(order.qty)) / 10 ** qtyScale(order.symbol));
        if (units <= 0) { fills.push({ ...order, status: 'rejected', reason: 'insufficient_position' }); continue; }
        const grossAtOpen = units * open;
        const impact = grossAtOpen * depthUsd;
        const gross = grossAtOpen * (1 - SLIP_BPS / 10000) / (1 + impact);
        const fee = gross * FEE_BPS / 10000;
        cash += gross - fee; feesPaid += fee; trades++;
        positions.set(order.symbol, held - units);
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: k - 1, fill_bar: k, price: bar.o, qty: order.qty, notional_quote_units: String(Math.floor(gross * 1e6)), fee_quote_units: String(Math.floor(fee * 1e6)) });
        fillsLog.push(`bar${k} SELL ${order.symbol} $${gross.toFixed(0)} @${open.toPrecision(6)}`);
      }
    }
    pending = [];
    const bars = symbols.map((s) => ({ symbol: s.symbol, ...barsBySymbol.get(s.symbol)[k] }));
    send({ type: 'batch', seq: k, t: bars[0].t, bars, fills, account: account(k) });
    sent++;
    const reply = await nextReply();
    if (reply.seq !== k) throw new Error(`reply seq ${reply.seq} != ${k}`);
    if (k < nBars - 1) pending = reply.orders;
    // Mark equity at close for drawdown.
    let equity = cash;
    for (const [sym, units] of positions) equity += valueAt(sym, units, barsBySymbol.get(sym)[k].c);
    equityCurve.push(equity);
  }
  // Flatten at last close.
  for (const [sym, units] of positions) {
    if (units <= 0 || units * price(sym, barsBySymbol.get(sym)[nBars - 1].c) < 1) continue;
    const bar = barsBySymbol.get(sym)[nBars - 1];
    const close = price(sym, bar.c);
    const depthUsd = bar.c_depth.reduce((acc, d) => acc + 1 / (Number(BigInt(d)) / 1e6), 0);
    const grossAtClose = units * close;
    const gross = grossAtClose * (1 - SLIP_BPS / 10000) / (1 + grossAtClose * depthUsd);
    const fee = gross * FEE_BPS / 10000;
    cash += gross - fee; feesPaid += fee; trades++;
    fillsLog.push(`end FLATTEN ${sym} $${gross.toFixed(0)}`);
  }
  send({ type: 'done', seq: nBars, reason: 'end_of_data', account: { cash_quote_units: String(Math.floor(cash * 1e6)), positions: [], equity_quote_units: String(Math.floor(cash * 1e6)) } });
  child.stdin.end();
  await new Promise((resolve) => child.on('exit', resolve));

  let peak = -Infinity, maxDd = 0;
  for (const e of equityCurve) { peak = Math.max(peak, e); maxDd = Math.max(maxDd, 1 - e / peak); }
  return {
    pnl: cash - Number(CAPITAL) / 1e6, finalCash: cash, trades, feesPaid, maxDd,
    replyHash: createHash('sha256').update(replies.join('\n')).digest('hex').slice(0, 16),
    fillsLog,
  };
}

const first = await runOnce();
console.log(JSON.stringify({ bot: botDir, start, bars: nBars, pnl_usd: +first.pnl.toFixed(2), return_pct: +(first.pnl / 100).toFixed(3), trades: first.trades, fees_usd: +first.feesPaid.toFixed(2), max_drawdown_pct: +(first.maxDd * 100).toFixed(2), reply_hash: first.replyHash }, null, 1));
if (process.env.VERBOSE) console.log(first.fillsLog.join('\n'));
if (twiceArg === '--twice') {
  const second = await runOnce();
  console.log('deterministic:', first.replyHash === second.replyHash, second.replyHash);
}
