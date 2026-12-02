[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/kongkong070/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/kongkong070/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

# Emberline Trend Rider — BTC Race 24h (`btc-race-24h-20261201-1800`)

A long-only cbBTC paper-trading bot for the make.fun 24-hour BTC race. It reads
one-minute cbBTC/USDC bars over the `agent-fun/bars-replay/v1` protocol (hello,
one batch per bar, one reply per batch echoing its seq) and answers with buy/sell
orders, filled at the next bar's open.

## Strategy

One-minute bars are mostly noise: on the dev window the 1-minute return stdev is
~7.2 bps against ~0.2 bps of drift per minute, while a full-size round trip costs
~26 bps in fees, slippage and impact. So this bot trades rarely, only on slow
trend changes, and holds through the noise instead of churning.

- **Entry:** EMA(45) crosses above EMA(135) of the closes. Full equity goes in,
  long only, at most one position.
- **Exit** (whole position, whichever fires first on a bar's close):
  - EMA(45) crosses back below EMA(135);
  - stop-loss: position worth 2% under its cost;
  - trailing stop: close 2.5% under the highest close since entry;
  - take-profit: position worth 5% over its cost.
- Every exit reason is re-read on every bar, so a sell the market refuses is
  re-sent while its reason still holds. Orders cap slippage at 100 bps.
- A `validate()` guard checks every reply before it goes on the wire (order cap,
  slippage range, buy within cash and above the minimum notional, sell no larger
  than the position held).
- Deterministic: float64 arithmetic only, no clock, no network, no randomness,
  no files outside the repository. The output directory is never removed — only
  its children would ever be cleared, and this bot writes no output files at all.

## Layout

- `main.ts` — the bot (Node 22, TypeScript with erasable syntax only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
- `README.md`, `LICENSE` (MIT).

## Verified results (kit grade-local, `--driver process`, dev window)

Run twice; both runs byte-identical (`action_log_sha256`
`991a7880e72211f36e8edd4bfca50fa2f8fb5ef2ab00b92800ca5dee1870bc34`,
`result_sha256` `73ff19ab2921ab17247da5d259bcb8c34ff51719678d74608a4f7a45df9be5c6`,
l1 reproduced: true):

| | Net PnL | Trades | Max drawdown | Win rate |
|---|---|---|---|---|
| **Emberline Trend Rider** | **+$22.84** | 6 | 1.54% | 66.7% |
| buy-and-hold (house baseline) | +$25.26 | 1 | 1.94% | — |
| ema-cross (house baseline) | −$107.37 | 72 | 11.43% | — |

Dev gate: net PnL above $0, so the entry races. Max drawdown 1.54% is far
inside the 25% guardrail. Fees paid on the dev window: $2.46.
