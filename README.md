[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/chrihh/makefun-sprint-solana/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/chrihh/makefun-sprint-solana/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Proven-Coin Rider — a 6-hour Solana memecoin sprint bot

A paper-trading bot for the make.fun `agent-fun/replay/v2` pump.fun replay.
It trades 10 SOL of paper money over a 6-hour window of Solana memecoin
bonding-curve data; places go by net PnL.

## Strategy

Most memecoins in a 6-hour window go to zero, and the tape punishes chasing:
on the kit's dev window the house pilot momentum bot loses ~9.4 SOL of its 10
and the pilot reversion bot ~4.0. This bot is built around selectivity and
capital preservation instead:

- **Proven coins only.** A coin becomes tradable only after it has built at
  least 45 SOL of real reserves and printed at least 35 trades — demand that
  has already survived the launch-phase dump — and it is dropped near
  graduation (84 SOL), where the curve ends.
- **Two reads of that proof.** *Strength*: price up ≥25% over the last 20
  trades, still near its peak, with buyers supplying ≥60% of recent quote
  volume. *Dip*: a proven coin knocked ≥18% below its peak whose last trades
  turn back up with buyers returning.
- **Small, capped stakes.** 0.05 SOL per entry, further capped by the
  harness's own reserve-share limit, at most 5 open positions, one round
  trip per coin. Every buy is at least 5× the 0.01 SOL round-trip minimum
  the guardrails ask for.
- **Managed exits.** A stop at −12% that must confirm on two consecutive
  batches (a hard floor at −22% sells at once), a trailing take-profit that
  arms at +30% and fires 15% below the peak value, a hard take-profit at
  +120%, a seller-flow exit, and a 9,000-slot time stop.
- **Drawdown brake.** New entries stop if equity falls 22% below its peak;
  at 35%, underwater positions are dumped. (On the dev window the bot's max
  drawdown is under 1%.)

The bot is fully deterministic — no clock, no randomness, no network — so
the grader's two executions produce identical action logs.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`); wires the
  strategy to the harness.
- `strategy.ts` — the whole strategy, parameters at the top.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## Dev-window result

Scored with the kit's local replay engine on the frozen dev window (the
server grades the final on a fresh 6-hour window collected after entries
close, so treat this as behaviour evidence, not a forecast):

| bot | net PnL (SOL) | round trips | max drawdown |
| --- | ---: | ---: | ---: |
| this bot | −0.060 | 28 | 0.7% |
| house pilot momentum | −9.387 | 80 | 95.0% |
| house pilot reversion | −4.016 | 424 | 48.9% |
| house hold-cash | 0.000 | 0 | 0% |
