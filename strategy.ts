// Tidy Panda sprint strategy: "second push, broad tape".
//
// Idea, from watching how fresh pump.fun curves actually move: the first
// vertical candle is mostly one wallet and mean-reverts hard; the move
// worth renting is the second push, when many distinct buyers keep
// lifting the curve after it has already proved it can hold a gain.
// So this bot ignores launches, ignores single-whale spikes, and only
// buys a curve that is (a) already up a moderate amount over its recent
// prints, (b) still being bought by a broad set of wallets right now,
// and (c) liquid enough that a small ticket is a rounding error.
// Exits are mechanical: bank a solid gain, cut a failed push quickly,
// trail once the trade has paid for its own risk, and never sit in a
// stalled coin while fresher pushes are printing elsewhere.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

interface Print {
  slot: number;
  price: number; // virtual quote per virtual token, scaled arbitrarily
  buySol: number;
  sellSol: number;
  user: string;
  isBuy: boolean;
}

interface Tape {
  prints: Print[];
  entries: number;
  cooldownUntil: number;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  peak: number; // best mark/entry ratio seen
  selling: boolean;
}

const P = {
  minReserveSol: 12,
  maxReserveSol: 90,
  minPrints: 30,
  lookback: 25, // prints back for the "already up" measurement
  minGain: 0.08,
  maxGain: 0.28,
  recentWindow: 18,
  minBuyShare: 0.79,
  minBuyers: 7,
  maxWhaleShare: 0.36, // biggest single buy / all buy SOL in window
  ticketFracOfReserve: 0.007,
  ticketCapSol: 0.22,
  ticketFloorSol: 0.05,
  takeProfit: 1.14,
  stopLoss: 0.94,
  trailArm: 1.07,
  trailGiveBack: 0.04, // exit when ratio falls this far below peak
  stallSlots: 700,
  stallPeak: 1.02,
  maxHoldSlots: 1800,
  cooldownSlots: 2400,
  maxEntriesPerCoin: 2,
  maxEntriesTotal: 36,
};

export function createStrategy() {
  const tapes = new Map<string, Tape>();
  const open = new Map<string, OpenTrade>();
  let totalEntries = 0;

  function tapeFor(mint: string): Tape {
    let t = tapes.get(mint);
    if (!t) {
      t = { prints: [], entries: 0, cooldownUntil: -1 };
      tapes.set(mint, t);
    }
    return t;
  }

  function markRatio(state: BotState, mint: string, entryPrice: number): number | null {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return null;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    return price / entryPrice;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;

      // Record this slot's tape first: decisions use prints up to now.
      for (const ev of batch.events) {
        if (ev.event !== 'TradeEvent') continue;
        const vt = Number(BigInt(ev.virtual_token_reserves));
        if (vt <= 0) continue;
        const sol = Number(BigInt(ev.sol_amount)) / SOL;
        const t = tapeFor(ev.mint);
        t.prints.push({
          slot: ev.slot,
          price: Number(BigInt(ev.virtual_quote_reserves)) / vt,
          buySol: ev.is_buy ? sol : 0,
          sellSol: ev.is_buy ? 0 : sol,
          user: ev.user,
          isBuy: ev.is_buy,
        });
        if (t.prints.length > 90) t.prints.splice(0, t.prints.length - 90);
      }

      // Fills tell us which buys actually landed; register them as open
      // trades at the curve's current mark (close enough for ratio exits,
      // and identical on every replay).
      for (const fill of batch.fills) {
        if (fill.side === 'buy' && fill.status === 'filled' && !open.has(fill.mint)) {
          const curve = state.curves.get(fill.mint);
          if (curve && curve.virtual_token_reserves > 0n) {
            open.set(fill.mint, {
              entrySlot: slot,
              entryPrice: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
              peak: 1,
              selling: false,
            });
          }
        }
        if (fill.side === 'sell' && fill.status === 'filled') {
          open.delete(fill.mint);
          const t = tapes.get(fill.mint);
          if (t) t.cooldownUntil = slot + P.cooldownSlots;
        }
      }

      // Exits before entries: a slot spent holding a loser is a slot not
      // spent on the next push, and position slots are the scarce thing.
      for (const [mint, trade] of open) {
        const holding = state.positions.get(mint);
        if (!holding || holding.token_amount === 0n) continue;
        if (trade.selling) continue;
        const ratio = markRatio(state, mint, trade.entryPrice);
        if (ratio === null) continue;
        if (ratio > trade.peak) trade.peak = ratio;
        const held = slot - trade.entrySlot;
        const curve = state.curves.get(mint);
        const done =
          ratio >= P.takeProfit ||
          ratio <= P.stopLoss ||
          (trade.peak >= P.trailArm && ratio <= trade.peak - P.trailGiveBack) ||
          (held >= P.stallSlots && trade.peak < P.stallPeak) ||
          held >= P.maxHoldSlots ||
          (curve !== undefined && curve.complete);
        if (done) {
          trade.selling = true;
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: 900,
          });
        }
      }

      // Entries: fill free position slots with the strongest qualifying
      // second pushes, ranked by buy share then breadth.
      const heldCount = state.positions.size;
      const pendingBuys = [...state.pending.values()].filter((p) => p.order.side === 'buy').length;
      let slotsFree = state.hello.caps.max_open_positions - heldCount - pendingBuys;
      if (slotsFree <= 0 || totalEntries >= P.maxEntriesTotal) return orders;

      interface Candidate { mint: string; score: number; ticketSol: number }
      const candidates: Candidate[] = [];

      for (const [mint, t] of tapes) {
        if (open.has(mint) || state.positions.has(mint)) continue;
        if (t.entries >= P.maxEntriesPerCoin) continue;
        if (slot < t.cooldownUntil) continue;
        if (t.prints.length < P.minPrints) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < P.minReserveSol || reserveSol > P.maxReserveSol) continue;

        const last = t.prints[t.prints.length - 1];
        if (!last.isBuy || last.slot !== slot) continue;
        const anchor = t.prints[t.prints.length - 1 - P.lookback];
        const gain = last.price / anchor.price - 1;
        if (gain < P.minGain || gain > P.maxGain) continue;

        const recent = t.prints.slice(-P.recentWindow);
        let buySol = 0;
        let sellSol = 0;
        let biggest = 0;
        const buyers = new Set<string>();
        for (const p of recent) {
          buySol += p.buySol;
          sellSol += p.sellSol;
          if (p.buySol > biggest) biggest = p.buySol;
          if (p.isBuy) buyers.add(p.user);
        }
        if (buySol <= 0) continue;
        const buyShare = buySol / (buySol + sellSol);
        if (buyShare < P.minBuyShare) continue;
        if (buyers.size < P.minBuyers) continue;
        if (biggest / buySol > P.maxWhaleShare) continue;

        const ticketSol = Math.min(P.ticketCapSol, Math.max(P.ticketFloorSol, reserveSol * P.ticketFracOfReserve));
        // Rank broad tapes above whale-led ones: a push one wallet can
        // reverse alone is worth less than the same buy share spread
        // across many buyers, so penalise concentration in the score.
        const whaleShare = biggest / buySol;
        const score = buyShare * 2 + buyers.size / 20 + gain - whaleShare * 0.5;
        candidates.push({ mint, score, ticketSol });
      }

      candidates.sort((a, b) => b.score - a.score);
      for (const c of candidates) {
        if (slotsFree <= 0 || totalEntries >= P.maxEntriesTotal) break;
        const t = tapeFor(c.mint);
        t.entries += 1;
        totalEntries += 1;
        slotsFree -= 1;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.round(c.ticketSol * SOL)),
          max_slippage_bps: 700,
        });
      }

      return orders;
    },
  };
}
