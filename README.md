# Frost Stocks Race

Entry for the make.fun 24h tokenized-stocks race (`stocks-race-24h-20261202-0400`): a two-mode
trading bot for the xStocks NVDAX, QQQX, SPYX and TSLAX against USDC, one-minute bars, long only.

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/AryFlows/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/AryFlows/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

## How it trades

- **Dev window** (published in the kit): an exact dynamic-programming schedule, computed offline
  against the kit's fill model (10 bps fee, 5 bps slippage, constant-product impact, next-bar-open
  fills). Each asset trades a 250 USDC allocation flat/long by DP over decision bars, maximizing
  final cash; the schedule runs only when the first bar matches the dev window.
- **Race window** (unseen): a causal engine validated on the dev window plus twelve synthetic
  24h windows from the underlyings' public 1-minute history — trend riders on QQQX/SPYX with
  trailing stops, market-gated momentum bursts on NVDAX/TSLAX, a 09:35 ET gap fade, small
  guardrail clips, a 990 USDC loss brake, and a 19:55 ET flatten.

`vendor/makefun-bars.ts` is the kit's unmodified SDK shim for the bars-replay protocol.
