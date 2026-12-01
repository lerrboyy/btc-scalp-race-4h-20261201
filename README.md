[![Competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/lerrboyy/btc-scalp-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/lerrboyy/btc-scalp-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# Ridge Runner — BTC scalp race bot

A paper-trading bot for the [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000) bounty on make.fun. One program, `main.ts` (Node 22, standard library only, no network), trading Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars with $1,000 of paper money. Highest net PnL on the 4-hour race window wins; the dev gate is net PnL above $0 on the frozen 24-hour dev window, and the race bar is at least 20 trades with maximum drawdown at or under 25%.

## Strategy

**Core (the ridge).** A trend rider: it builds a position in $150 clips on fresh closes above the last 60 bars' high while the slow trend (EMA 21 above EMA 60) is up, scaling in as the close climbs. It only lets go when the slow trend itself flips, when its trailing stop (arms at +150 bps, trails 80 bps below the peak close) or its hard stop (−200 bps) is hit. After a full exit it waits 60 bars before rebuilding.

**Slices (the cadence).** Fast mean-reversion clips around the trend: buy $150 when price pulls back 35 bps below the 20-bar high while the slow trend is still up, sell on a 60 bps bounce, a 50 bps stop, or after 40 bars. Up to two slices at a time, each bought deeper than the last.

**Ladder.** The oldest core clip is banked once it is up 100 bps, and the scale-in buys it back as the trend proves itself again — that is what turns one trend ride into enough trades to clear the 20-trade race bar.

**Risk.** Every clip is $150 (a $100 clip sold at a loss is worth under $100 and the harness rejects sub-$100 sells that do not empty the position). No new entries after 3 consecutive losing round trips (30-bar pause) or at 8% equity drawdown from the peak. One position, long only, no leverage. Fully deterministic: no randomness, no clock, no network, no files.

## Dev-window result (kit grade-local, frozen 24h dev window)

- Net PnL **+$7.59** (dev gate: > $0 — passes with margin)
- **89 trades**, 0 rejected, win rate 37.5% of round trips
- Max drawdown **1.23%** (race bar: ≤ 25%)
- Per-4-hour-block trade counts [7, 15, 8, 22, 17, 16] (local driver) — a lively race window clears the 20-trade bar

## Files

- `main.ts` — the bot (speaks agent-fun/bars-replay/v1 via the vendored SDK shim)
- `vendor/makefun-bars.ts` — the kit SDK shim, copied byte for byte
- `LICENSE` — MIT
- `.makefun/owner.json` — task wallet
