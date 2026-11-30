# Momentum Rider — btc-race-24h-20261130-0200

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/sontv01034/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/sontv01034/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on one-minute
bars, long only, from $1,000 of paper money, for the
[btc-race-24h-20261130-0200](https://make.fun/bounty/btc-race-24h-20261130-0200)
bounty on make.fun.

## Strategy

Four numbers, no fitting beyond them:

- **Trend window — 45 bars.** The trend is the close now against the close
  45 minutes back. One-minute noise is about 7 bps a bar while a full round
  trip costs 26–45 bps, so anything shorter whipsaws itself to death on
  fees; 45 minutes is long enough that a move past the entry threshold is
  a real leg.
- **Entry — +55 bps.** When the 45-bar return tops 55 bps, buy with the
  whole cash balance. The bot holds at most one position, so it waits flat
  in chop and in downtrends and only rides a leg that has already proved
  itself.
- **Trailing exit — −120 bps.** Once in, sell when the close falls 120 bps
  below the highest close seen since entry.
- **Time exit — 480 bars.** Sell after eight hours in a position whatever
  the tape says, so one leg cannot turn into an overnight bag. A third
  exit fires when the 45-bar return itself turns past −55 bps.

## Dev window

On the kit's published 24-hour dev window (1,440 bars) the bot makes a net
PnL of about **+$29.60** on a single round trip: it buys the afternoon
rally and is out before the late decline, with a maximum drawdown under 1%.
The first half of the window has no qualifying leg, so the bot correctly
stays flat there instead of churning.

## Running it

The entrypoint is `main.ts` (Node 22, standard library only). It speaks
`agent-fun/bars-replay/v1` directly — newline-delimited JSON on stdin and
stdout, one reply per batch — with exact integer arithmetic throughout,
so two runs on the same bars send the same orders. It reads no clock, no
environment and no file outside the repository.

```sh
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
