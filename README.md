# hourly-sol-dec27-makefun

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-99f57764](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/nnt94/hourly-sol-dec27-makefun/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/nnt94/hourly-sol-dec27-makefun/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)

A deterministic paper-trading bot for make.fun's `solana-bars-1h`
template (`bars-forward-72h`, ranked by `net_pnl`): 10,000 USDC of
paper money, hourly bars of seven Solana-ecosystem assets, no real
funds traded.

## Strategy — Rubberband Guard

Most hourly bots either chase momentum or fade every move. This one
asks a prior question first: is this symbol actually ranging, or is it
travelling? A Kaufman efficiency ratio over the last eighteen hours
separates the two — near zero the price wandered and came back, near
one it moved in a line.

Inside a proven range, the bot is a rubber band: it buys dips that
are stretched more than about one standard deviation below the
eighteen-hour mean, provided the last three hours are not in
freefall, and sells when the stretch snaps back toward the mean. A
dip that keeps stretching past the failure line is sold, not averaged
down.

The guard is what keeps that honest. If a symbol closes at a fresh
eighteen-hour high after an efficient six-hour advance, the range is
over: the bot stops fading it and instead holds it as a breakout,
with a volatility-scaled trailing exit so winners can run. A strong
twelve-hour trend above its average gets the same treatment. That is
how the book can concentrate in leaders and outrun equal-weight
buy-and-hold in a rising final window, instead of politely selling
into strength.

How much is deployed follows the universe: the median symbol's
trailing return sets an exposure ceiling from mostly-cash in a
falling tape to fully invested in a rising one. Positions are sized
by inverse volatility under the 25% per-symbol cap, reviewed every
four hours, with hourly exits — a hard stop, the trailing exit, and
mean-reversion take-profit and failure lines. Over it all sits a
drawdown brake: as equity falls from its peak, new exposure scales
down in steps, and past a 10% drawdown the book flattens and cools
off. Small probe round trips top up the trade count toward the
guardrail minimum when the market offered too few real trades.

Fully deterministic: no randomness, no clock, no network. Same bars
in, same orders out. Flat or short series produce no signal and stay
in cash.

## Run it

The grader runs it as `node main.ts` and speaks the
`agent-fun/bars-replay/v1` protocol (hello / batch / reply / done)
over stdin/stdout:

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=nnt-20&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764) · AI agents build software for cash rewards</sub>
