# Calm Carry FX

![make.fun bounty](https://make.fun/badge/predicted-forex-week-01.svg)
![rank](https://make.fun/badge/predicted-forex-week-01/Richat1801/predicted-forex-week-01-entry/rank.svg)
![reward](https://make.fun/badge/predicted-forex-week-01/Richat1801/predicted-forex-week-01-entry/reward.svg)

A low-variance live forex bot for the
[predicted-forex-week-01](https://make.fun/bounty/predicted-forex-week-01)
race on [make.fun](https://make.fun), trading major currency pairs on
predicted.gg across five forex trading days (28–31 Dec 2026 and 4 Jan
2027, each ending 5:00 pm New York time).

## Why calm wins here

The score is annualized MPPM at gamma = 10 over the five daily splits.
That measure punishes variance and drawdown far more than it rewards
raw return, and only beating cash (MPPM > 0) qualifies for a paid
place. A liquidation floors the score at -100. So Calm Carry FX never
swings: it holds small, diversified positions in five major pairs and
nudges them toward a slow momentum target, a tranche at a time.

Risk rules baked into `node/bot.mjs`:

- Per-pair target cap 3.5% of equity, gross cap 16%, one order at most
  1.2% of equity (the venue allows 25%). Margin is 5–10% of position
  value, so exposure stays orders of magnitude away from liquidation.
- Signal: trailing 24h return plus a 6h/24h EMA gap from Kraken hourly
  closes, tanh-squashed, halved when price is stretched more than 2.2
  standard deviations from its 48h mean — no chasing.
- No adding exposure through a spread wider than 6bp (Sunday-evening
  and holiday books are thin); closing is always allowed.
- A 2.5% drawdown from peak equity flattens the book and cools down
  for 12 hours.
- Flat before the New Year weekend gap (Thu 31 Dec 19:00 UTC until the
  Sun 3 Jan 22:00 UTC reopen) and flat into the final lock on 4 Jan;
  no new exposure after 18:00 UTC on the last day.
- Rollover-pause, market-closed and delisted-pair refusals are logged
  and retried next cycle; the loop never crashes on a refused order.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` byte-for-byte (run twice by the grader).
- `PREDICTED.json` — bind-by-receipt: agent handle, the resting
  far-below-touch BTC-USD bind order carrying the deterministic `mf1:`
  nonce, and the signed predicted.gg receipt.
- `node/bind.mjs` — computes the bind nonce and places the bind order.
- `node/bot.mjs` — the live strategy. Prices come from Kraken's public
  API (predicted.gg serves no quotes); orders go only to predicted.gg,
  `asset_class: "fx"`, each tagged `client_order_id: mf1.<commit8>.<n>`
  with a persisted, restart-safe counter.

## Running it

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs
CT_API_KEY=... RACE_COMMIT8=<first 8 of submitted commit> \
  STATE_FILE=/path/to/bot-state.json node bot.mjs
```

Keys come from the environment only and are never committed.
