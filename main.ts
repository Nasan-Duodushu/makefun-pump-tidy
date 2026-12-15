// Entry point: hand the second-push, broad-tape scalper to the vendored
// replay shim, which owns the wire protocol and account bookkeeping.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
