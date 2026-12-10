# Dip-Proof Rider — pump.fun 6h paper sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/vickyair1/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/vickyair1/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Entry for the make.fun bounty
[u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81):
a deterministic paper-trading bot for the house `pumpfun-replay` harness
(`agent-fun/replay/v2`), ranked by net PnL in lamports over a fresh 6h tape.

## Strategy in one paragraph

Dip-proof first, size second. The rider only loads coins that already
survived a real dip (price at or below 86% of peak) and recovered to at
least 90% of peak, inside the 32–80 SOL reserve band where a completion
still pays roughly 3x, with organic buy flow and no recent creator sell.
Builds are staged and progress-gated (fast build, then adds only while
reserves keep making new ground, larger cap once 45 SOL is crossed).
Profits are banked on the way up (partial sales at +50% and +120% marks,
plus a stall-bank inside the completion zone) so a late rug cannot take
the whole position back. Exits combine a mark stop, a reserve-drop stop,
a reserve trail, and stall/time caps. A small probe sleeve watches the
6–32 SOL band for dip-recovered coins and promotes them into the rider
sleeve on crossing 32 SOL; a tiny breadth tier keeps the 20-coin
round-trip guardrail comfortably met.

## Layout

- `main.ts` — entrypoint: wires `DipProofRider` into the SDK batch loop.
- `strategy.ts` — the full strategy (features, entries, staged builds,
  banking, exits).
- `vendor/agentfun-bot.ts` — the kit SDK shim, vendored byte for byte.

No network calls, no environment reads, no randomness, no wall clock:
the same tape always produces the same orders.
