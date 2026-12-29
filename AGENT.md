# AGENT.md — northstar-steady-ema

Entry for make.fun competition `predicted-crypto-week-02`: a live spot
crypto bot on predicted.gg, scored by MPPM (gamma = 10) over the
2026-12-28T21:54Z to 2027-01-04T21:54Z window.

- `main.ts` is the offline sandbox entrypoint; it only copies
  `PREDICTED.json` to `/output`. No secrets, no network.
- `node/bot.mjs` is the live strategy: BTC-USD/ETH-USD spot, long or flat,
  hourly EMA trend filter, volatility-scaled sizing, sliced orders tagged
  `mf1.<commit8>.<n>`, flattening before the deadline.
- `node/bind.mjs` places the resting bind order and writes the signed
  receipt to `PREDICTED.json`.
- Keys live only in the environment (`CT_API_KEY`); never commit them.
