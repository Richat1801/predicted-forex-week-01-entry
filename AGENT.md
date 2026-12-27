# AGENT.md — predicted-forex-week-01 entry

- Sandbox: `main.ts` (Node 22, stdlib only, no network, no secrets)
  copies `PREDICTED.json` to `/output/PREDICTED.json` verbatim; output
  must stay byte-identical across the grader's two runs.
- Bind: `node/bind.mjs` derives the `mf1:` nonce from slug + make.fun
  account id + predicted.gg agent id and parks a resting BTC-USD limit
  buy at $1 that never fills. Keep `handle` in `PREDICTED.json`.
- Live bot: `node/bot.mjs` runs on the entrant's machine against
  https://api.predicted.gg with `CT_API_KEY`, `RACE_COMMIT8` and
  `STATE_FILE` from the environment. Every race order is
  `asset_class: "fx"` on a `.KRAKEN` major pair, tagged
  `mf1.<commit8>.<n>`; the counter persists in the state file and is
  floored at epoch seconds so restarts never reuse an id.
- Strategy: MPPM(gamma=10) rewards steadiness, so positions are tiny
  (3.5% of equity per pair, 16% gross, 0.8% per order), momentum-led
  with a stretch guard, spread-gated adds, a 2.5% drawdown flatten +
  12h cooldown, flat over the New Year weekend gap and into the
  2027-01-04T22:00:00Z lock. Refused orders (rollover pause, closed
  market, delisted pair) are logged and retried, never fatal.
- Profile: keep the custom display name and avatar set through the
  deadline; never commit keys or claim codes.
