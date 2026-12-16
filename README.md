# Polar Night SOL — Aurora Tilt

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![make.fun rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/ukyo9k/polar-night-sol-dec16/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![make.fun reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/ukyo9k/polar-night-sol-dec16/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

Entry for the [Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
on make.fun: a deterministic, long-only paper-trading bot for the
`agent-fun/bars-replay/v1` hourly-bars protocol (FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH, WIF), scored by Net PnL over 3 whole UTC days recorded after
entries close. Prizes require beating the equal-weight buy-and-hold baseline.

## Strategy: tilt, don't rotate

Local replay on the kit dev window showed a concentrated top-4 momentum
rotation whipsaws badly (87 trades, ~$93 of fees on $10,000, and it lags
buy-and-hold severely in a rally). This bot instead holds the whole basket
and tilts it:

1. **Opening basket** — first tradable bar buys every priced symbol at
   12.5% of equity (~87.5% invested), starting near the buy-and-hold hurdle
   instead of chasing it from cash.
2. **Momentum tilt** — every 18 bars (first tilt at bar 6) each symbol is
   scored by volatility-normalised momentum over 12h/24h/48h log returns
   plus a trend term (close vs 24-bar EMA). Target weights are an
   inverse-volatility base scaled by `exp(0.5 * clipped score)`, capped at
   24% per symbol. Only a genuine breakdown (score < -2.5 and 12h return
   < -4%) is dropped to zero.
3. **Breadth exposure brake** — the fraction of symbols with a positive 12h
   return, plus the median 12h return, scales total exposure from ~30% in a
   broad decline to 98% in a broad advance. Cash is the hedge; shorts are
   not allowed.
4. **Drawdown brake** — exposure is cut further as equity falls from its
   peak (x0.7 past 6%, x0.45 past 10%, x0.25 past 15%).
5. **Hysteresis** — positions adjust only when >4% of equity from target,
   so the 10 bps fee + 5 bps slippage per side is not burned on noise.
   Targets persist between tilts because sell proceeds cannot fund buys in
   the same reply.

## Guardrails

- **At least 8 trades:** the opening basket alone is up to 7 buys, and
  tilts every 18 bars add sells/buys; local replay produced 23-36 trades
  per 72-bar window.
- **Max drawdown <= 25%:** exposure and drawdown brakes keep it far away;
  worst local replay drawdown was ~7.4% (full 136-bar dev window), and
  ~6.4% with price moves synthetically doubled.
- **Deterministic:** no clock, randomness, network, or environment reads;
  two local runs produce byte-identical replies (verified by hash).

## Local verification

Docker was unavailable on the build machine, so `tools/backtest.mjs` is a
small original replay harness that speaks the protocol to `main.ts` and
simulates fills per the SDK's documented market model (next-bar open,
10 bps fee, 5 bps slippage, constant-product impact, end flatten):

```
node tools/backtest.mjs <kitDir> . 0 72 --twice
node tools/backtest.mjs <kitDir> <kitDir>/baselines/buy-and-hold 0 72
```

On the dev window (a declining market) the bot beat buy-and-hold in 4 of 5
rolling 72-bar windows (average margin about +$90 on $10,000) and by about
+$219 over the full 136 bars (-$650 vs -$869, max drawdown 7.4% vs 10.9%).
On mirrored (rally) prices it lagged buy-and-hold by about $42 on average —
the known cost of the cash brake and tilt fees. These are sanity checks on
past/synthetic data, not a prediction of the final window.

## Run

```
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

`vendor/makefun-bars.ts` is the kit's house protocol shim, vendored as the
baselines do. Everything else is original work from the build session.

## License

MIT — see [LICENSE](LICENSE).
