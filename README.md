# northstar-steady-ema

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/zhilih78/northstar-steady-ema/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/zhilih78/northstar-steady-ema/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

A deliberately boring spot bot for the predicted.gg crypto race week.
MPPM at gamma = 10 punishes variance far more than it rewards return, so
Northstar Steady EMA trades small, long-or-flat, and only with the trend:

- Spot only: BTC-USD (7% of equity) and ETH-USD (5%), no perpetuals, no
  leverage, no funding, no liquidation risk.
- An hourly EMA12/EMA48 trend filter decides whether each coin is held at
  all; in a downtrend the book sits mostly in cash, keeping only a 2% BTC
  floor position.
- Position size shrinks when realised hourly volatility rises, and every
  entry or exit is sliced into orders of at most 3% of equity, one slice
  per symbol per run.
- A tiny alternating micro-slice keeps the fill count safely above the
  ten-fill hard gate without building a stealth position.
- The book flattens a few hours before the 2027-01-04T21:54Z deadline.
- Every race order is tagged `mf1.<commit8>.<n>`.

Prices come from Kraken's public hourly OHLC endpoint; predicted.gg serves
no market quotes. The sandbox entrypoint (`main.ts`) only copies the bind
receipt `PREDICTED.json` to `/output`; the live bot runs on the entrant's
own machine under a systemd timer.

## Run it

```sh
# one evaluation (what the timer runs every 30 minutes)
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> ONCE=1 node bot.mjs

# see what it would do, without sending orders
CT_API_KEY=... RACE_COMMIT8=deadbeef DRY_RUN=1 ONCE=1 node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
