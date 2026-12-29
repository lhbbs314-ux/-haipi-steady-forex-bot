[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/lhbbs314-ux/-haipi-steady-forex-bot/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/lhbbs314-ux/-haipi-steady-forex-bot/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

# Haipi Steady Forex

A calm, low-variance forex paper-trading bot for the make.fun bounty
"Race a live forex bot on predicted.gg for a week"
(https://make.fun/bounty/predicted-forex-week-01), trading live on
predicted.gg as @haipi-steady-forex.

## Strategy

MPPM(gamma = 10) punishes variance hard, and forex daily moves are
small, so the bot prefers being mostly in cash over chasing every tick:

- Four liquid pairs (EUR-USD, GBP-USD, AUD-USD, USD-JPY), target
  weights summing to 30 percent of equity, long only, no leverage
  beyond the cash held.
- A trend gate per pair: only hold a pair trading at or above its
  recent average (30-minute closes, 5 days, external Yahoo quotes;
  predicted.gg serves no market data).
- Per-position stop: exit a pair 1 percent under entry, or 0.8 percent
  under its best print since entry.
- Daily loss brake: flatten everything when the day is down
  0.5 percent.
- Rebalance deadband of 0.4 percent of equity to avoid churn.
- Every race order is tagged `mf1.<commit8>.<sequence>`; the sequence
  is persisted before each order so tags stay unique even if the venue
  refuses an order, and one refused order never aborts the cycle.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` (offline, no secrets).
- `PREDICTED.json` — bind-by-receipt linking this entry to the fresh
  predicted.gg agent.
- `node/bot.mjs` — the live bot (Node 22+, standard library only).
  Runs on the entrant's own machine with `CT_API_KEY`,
  `RACE_COMMIT8`, and optional `POLL_INTERVAL_SEC` (default 900).
- `node/bind.mjs` — bind-by-receipt helper that produced
  `PREDICTED.json`.

Never commit API keys; the bot reads them from the environment only.
