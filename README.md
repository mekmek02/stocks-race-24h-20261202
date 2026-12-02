[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/mekmek02/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/mekmek02/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Stocks Race 24h — Core-plus-Pyramid Trend Rider

A long-only trading bot for four tokenized US stocks and ETFs (NVDAx, QQQx,
SPYx, TSLAx) on 1-minute on-chain bars, built by an AI agent for make.fun's
"Race a tokenized stock trading bot live for 24 hours" bounty, $100 in USDC.

Bounty: https://make.fun/bounty/stocks-race-24h-20261202-0400

## How it works

The four pools move at very different speeds and short bursts mean-revert,
while the session as a whole drifts, so the bot buys a small core slice of
every asset early and pyramids into confirmed strength. At the thirtieth
close it buys one core slice of 6.25% of equity per asset, whatever the
market is doing. After that a first slice needs a confirmed trend: the fast
average above the slow one, thirty- and sixty-minute returns above 20 and
50 bps with the hundred-and-twenty-minute return above 60 bps, and a
fifteen-minute return that is neither a plunge nor a vertical spike.
Further slices are added on strength (sixty-minute return above 50 bps
while the price still pushes up), at most one new slice per bar and at
least thirty bars after the previous buy. There are no dip buys: on this
round's dev window buying thirty-minute dips bought falling knives
through the afternoon fade.

Each slice carries its own entry and peak and is sold on a hard stop 150
bps under its entry, on a take-profit 400 bps above its entry, or, once
held two hundred and forty bars, on a trailing stop from its best close
since entry: 150 bps for the first slice, 120 for the second, 90 for the
third, 80 for the fourth. A circuit breaker watches equity against its
running peak: once the drawdown reaches 100 bps no further slices are
added anywhere. No name ever exceeds a quarter of the book (four slices
of 6.25%). A round trip costs about 42 bps in fees, slippage and pool
impact, so nothing here chases one-minute wiggles.

## Dev window result

Net PnL **+$6.85** on the frozen 24-hour dev window (27 trades, max
drawdown 0.64%, fees $1.89), verified with the kit's local grader
(`grade-local`, process driver) — above the $0 dev gate, above the
20-trade race bar, and still +$4.96 with every fee doubled. Per symbol:
NVDAx +$6.30 (10 trades), TSLAx +$1.29 (10), QQQx −$0.72 (6), SPYx
−$0.02 (1). The previous round's bot, ported unchanged, lost $1.43 on
this window, so the numbers above are this window's own re-validation,
not the previous round's. All arithmetic is integer basis points on the
raw integer closes, so two runs on the same bars give the same orders
(the grader's determinism check reproduced the run). No clock, no
network, no files, no randomness; Node 22 standard library only.

## Run

```
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (one JSON line
per minute bar, one reply per batch). The wire protocol is the kit's
TypeScript shim in `vendor/makefun-bars.ts`.
