# Solana Breadth Basket (Dec 23)

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/akuntestinger/sol-breadth-basket-dec23/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/akuntestinger/sol-breadth-basket-dec23/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript trading bot for the make.fun hourly Solana bars
challenge (`agent-fun/bars-replay/v1`), trading FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH and WIF on 1-hour bars. It is a single self-contained
`main.ts` with no dependencies: it reads newline-delimited JSON
(hello / batch / done) on stdin and writes one reply per batch on stdout.

## Strategy: Defensive Breadth Basket, 3 modes

- **Trend signal per asset:** EMA(12) > EMA(24) and close > EMA(24).
  EMAs are seeded from the first close and updated through any warmup;
  a signal is valid after 13 closes, so the bot trades even in a
  72-bar window with no warmup.
- **Breadth modes:** with 5+ assets trending, target exposure is 85% of
  equity; with 3–4, 45%; with 2 or fewer, only a 12% probe (the trending
  assets, or the single strongest asset when none trend).
- **Sizing:** per-asset caps of 12% for meme coins (FARTCOIN, POPCAT,
  WIF) and 20% for majors (SOL, WETH, JITOSOL, RAY); allocation among
  trending assets is proportional to cap, rounded to 0.5% of equity, and
  target changes under 1% of equity are ignored to avoid fee churn.
- **Exits:** close below EMA(24) × 0.985, a hard stop at −10% from the
  average entry price, or a trailing stop at −12% from the peak close
  since entry once profit has reached +8%. Re-entry into the same asset
  waits 3 bars after a stop/trend exit.
- **Drawdown brake:** at 8% equity drawdown from the window peak all
  targets are halved; at 12% the bot goes flat until breadth is 5+ again.
- **Min-trades probe:** if fewer than 8 trades have filled by scored
  bar 48, a 2%-of-equity probe is bought in the strongest 24h-momentum
  asset not held (or added to the strongest held asset when all are
  held), repeated every 2 bars until 10 trades fill or bar 66 — a cadence
  that guarantees the 8-trade guardrail even in a flat market. The
  defensive probe when nothing trends likewise only buys an asset within
  2% of its EMA(24), never into a clear downtrend.

All parameters are round numbers chosen from principle, not tuned on the
dev window. The bot uses no clock, randomness, network or filesystem, and
iterates assets in a fixed order, so two runs produce byte-identical
action logs.

## Run

Requires Node.js 22.18 or later (runs TypeScript directly):

```sh
node main.ts
```

It then speaks the bars-replay protocol on stdin/stdout. To grade it
locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo>
```

## License

MIT — see [LICENSE](LICENSE).
