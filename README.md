# Pump.fun 6H Paper Sprint entry

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/dankurniaone/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/dankurniaone/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A paper-trading bot for the [make.fun bounty](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899). It places no real trades. The house replay feeds it recorded pump.fun bonding-curve batches on stdin and it answers with orders, twice, and the two runs have to match.

## What it does

It buys dips, not launches. A coin has to run first (peak at least 1.65x its tape-window start), fall back to 45-78% of that peak, and then show fresh buyers coming back in: at least 4 distinct recent buyers, net inflow of 0.12 SOL or more over the last 300 slots, and buys taking at least 60% of recent flow. The curve also needs 1.8 SOL of real reserve, the creator must not have sold, and each coin gets one entry at 0.013 SOL or the 1%-of-reserve cap, whichever is smaller. Size stays near the 0.01 guardrail floor on purpose. The stress copies below say the edge is unproven, and fees punish size without one.

Exits are mechanical: stop at -12%, a trailing stop that arms at +35% and fires 18 points under the best mark, a hard take at +150%, a 9,000-slot clock, or 1,200 slots with no trades. If strict entries fall behind the pace needed for the 20-coin round-trip bar, minimum-size probes (0.013 SOL) on weaker dips fill the gap. Total entries cap at 30.

Momentum versions of this bot lost money on the dev window. Chasing second waves and early breadth both bought local tops. The dip version is what shipped.

## Dev result, honestly

On the kit's practice window (a recorded 24h sample, not the final window, which is collected after the deadline and nobody has seen): net +0.0080 SOL, 54 fills, 27 round trips on 27 coins, max drawdown 0.17%, guardrails met, both executions identical. The top 3 coins made 56% of the gains; without them the same run is -0.0192 SOL. At the earlier 0.025 SOL size the dev window made +0.0313, but 20 rebuilt stress copies of that version had a median of -0.034 SOL, a 10th percentile of -0.053 and a 90th of -0.001, with 18 of 20 losing money and the dev score above every copy. That is why the shipped size is small. One window, small sample, no claim the final window behaves like either.

## Run it

`main.ts` is the whole bot, no dependencies, no network, no files, no clock, no randomness. The grader runs it as `node main.ts` and speaks newline JSON: a hello line, batch lines, a done line.
