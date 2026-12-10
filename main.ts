// Dip-Proof Rider — entry for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`. All trading logic lives in strategy.ts
// (DipProofRider); this entrypoint only wires the strategy into the kit SDK
// shim vendored at vendor/agentfun-bot.ts and hands it the batch loop.

import { runBot } from './vendor/agentfun-bot.ts';
import { DipProofRider } from './strategy.ts';

// One rider instance carries the whole run: its per-mint feature maps and
// position metadata are the strategy's memory across batches.
const rider = new DipProofRider();

// runBot owns the wire protocol: it folds each batch into BotState, calls
// rider.onBatch for the orders decided on that slot, and writes exactly one
// reply per batch until the final account arrives.
await runBot(rider);
