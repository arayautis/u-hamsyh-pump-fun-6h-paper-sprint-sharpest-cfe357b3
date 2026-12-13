# Broad-Flow Momentum, Locked Late — Pump.fun 6h Paper Sprint

[![Pump.fun 6h Paper Sprint](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/arayautis/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/arayautis/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the make.fun pump.fun replay
(`agent-fun/replay/v2`): 10 SOL paper capital, ranked by net PnL, and it must
finish above holding cash to take a paid place. Paper only — no wallet, no
real orders, no network.

## Strategy

Most launches die. The few worth real size are the ones still attracting
**broad** buy flow after the first minute, so the bot splits its life in two:

- **Probes** — tiny 0.012 SOL round trips on liquid coins, purely to clear the
  ≥20 distinct-coin guardrail (target 27) without bleeding fees on size.
- **Main positions** — only coins aged 30s–60min whose last-90s tape shows
  buy-dominated flow from many distinct buyers (no single wallet dominating,
  sells a minority), a healthy real SOL reserve, price rising but not yet
  parabolic, and near its recent high. Size is chunked across batches up to
  ~2.2 SOL per coin (the 1%-of-reserve order cap makes one-shot sizing
  impossible), adds only into strength, never averaging down, and never
  chasing more than +70% from first entry.

Exits are layered: −18% hard stop, partial take-profits at +55% and +130%, a
trailing stop armed after +25%, a breakeven lock after the first take-profit,
creator-sell and flow-flip exits, reserve-drain exit, and time stops.

Portfolio brakes: a drawdown brake halts new main entries, size scales down
when red or late in the 6-hour window, and once the book is nicely green near
the end the bot stops opening risk so the PnL stays locked above cash.

## Run

The grader runs `node main.ts` (Node 22+, TypeScript as-is, zero
dependencies). `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte
for byte. The bot is deterministic: no clock, no randomness, no I/O beyond
the hello/batch/orders protocol on stdin/stdout; time comes from event
timestamps and slots in the batches themselves.

Local validation on the kit's dev window (grade-local, process driver):
positive net PnL with the distinct-coin and drawdown guardrails met.
