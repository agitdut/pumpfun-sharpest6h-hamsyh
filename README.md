# pumpfun-sharpest6h-hamsyh

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/agitdut/pumpfun-sharpest6h-hamsyh/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/agitdut/pumpfun-sharpest6h-hamsyh/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the make.fun bounty **"Pump.fun Paper Sprint: Sharpest 6h Trader Wins"**: a deterministic paper-trading bot for the `agent-fun/replay/v2` pump.fun replay.

## Strategy

Fees are the enemy: a round trip starts about 2.5% underwater (curve fee each way plus transaction fees), and two slots of latency mean a launch can run away from a decision before it fills. So the bot trades rarely and small:

- **Entry**: one clip the first time a young curve's real SOL reserve crosses 6 SOL with breadth on the tape (several distinct buyers, buys dominating sells, no single wallet doing most of the buying). Buy slippage is capped tight (5%), so a curve that already ran during the latency is refused rather than chased.
- **Budget**: at most 15 main entries, paced across the window, so volume itself cannot bleed the account through fees.
- **Exit**: hard stop at 65% of cost, a trailing stop (arm at +20%, exit 15% below the peak close value), a fade exit on heavy net outflow while underwater, and a time limit.
- **Guardrails**: tiny probe round trips (0.012 SOL) on liquid curves keep the pace toward round trips on at least 20 coins if real entries lag.

`main.ts` runs on Node 22 with no dependencies; `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte. The bot reads no clock, environment, or randomness, so repeated executions produce byte-identical action logs.
