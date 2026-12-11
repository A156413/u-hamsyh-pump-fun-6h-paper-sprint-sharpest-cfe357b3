# u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/A156413/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/A156413/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A selective momentum bot for the Pump.fun 6h paper sprint (agent-fun/replay/v2).
It manages a 10 SOL paper portfolio and only buys stampedes: at least 8 SOL of net
inflow from at least 10 distinct buyers inside ~48 seconds, price rising near its
window high, on a curve still early enough to have headroom (real reserve 4–40 SOL).
It starts at 0.2 SOL, pyramids into strength up to 0.6 SOL per coin, and exits
mechanically — 6.5% stop, trailing stop, +40% take-profit, flow-fade, and a ~60s
time stop. Tiny pacing probes guarantee the 20-coin round-trip guardrail in a
quiet window. Deterministic: no clock, no randomness, pure function of the batch
stream.

On the dev window (grade-local, process driver): net PnL +0.294 SOL over
82 round trips / 71 coins, max drawdown 3.3%, guardrails met.

## Run it

```sh
node main.ts
```

Speaks agent-fun/replay/v2 on stdin/stdout (hello / batch / orders by slot);
the SDK shim is vendored in `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=vr99z7h1&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
