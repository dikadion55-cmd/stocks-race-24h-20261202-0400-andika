# stocks-race-24h-20261202-0400-andika

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/dikadion55-cmd/stocks-race-24h-20261202-0400-andika/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/dikadion55-cmd/stocks-race-24h-20261202-0400-andika/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A slow RSI / Bollinger mean-reversion bot for make.fun's tokenized-stocks race (NVDAX, QQQX, SPYX, TSLAX on Solana DEX prices). It holds a core equal-weight position of 22.5% of equity per symbol and tilts to 35% (overweight) when RSI ≤ 30 with the close under the lower Bollinger band, or trims to 10% (underweight) when RSI ≥ 70 with the close over the upper band, exiting back to the core at the mid-band or the RSI exit level. State changes are spaced at least 240 bars apart, the book rebalances every 120 bars, and a 1.5% stop-loss sells a whole position. Long only, $1,000 USDC start, deterministic — no clock, no network, no randomness.

## Run it

```sh
node main.ts
```

---

Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards
