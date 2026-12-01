// $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot.
//
// Entrypoint the grader runs (`node /bot/main.ts`). All of the trading logic
// lives in strategy.ts; this file only wires it to the replay harness through
// the vendored SDK shim.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
