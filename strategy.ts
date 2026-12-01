// Strategy: "proven-coin rider" for the pump.fun replay.
//
// Most memecoins in a 6-hour window go to zero, and the tape punishes chasing:
// on the dev window, naive momentum and reversion bots lose most of the
// bankroll. What survives is selectivity. This bot only trades coins that
// have already proven deep demand (large real SOL reserves), and it can read
// that proof two ways: strength (price trending up, buyers dominating) or a
// dip (a proven coin knocked down from its peak with buyers coming back).
// Every position is managed with a confirmed stop, a trailing take-profit
// and a time stop, so losers stay small and runners pay for them; a drawdown
// brake stops new entries once the run gives back too much from its peak.
//
// Deterministic by construction: no clock, no randomness, no iteration over
// unordered state; every decision is a pure function of the batches seen.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

export interface Params {
  /** How entries are chosen: ride strength, buy the dip in a proven coin, or either. */
  entryMode: 'strength' | 'dip' | 'both';
  /** Real SOL reserves a coin must hold before it can be entered (lamports). */
  minReserve: bigint;
  /** ...and no more than this: past graduation the curve is done. */
  maxReserve: bigint;
  /** Trades the coin must have printed before it can be entered. */
  minTrades: number;
  /** Lookback (trades) for the momentum and flow reads. */
  lookback: number;
  /** strength: price must be at least this far above its price `lookback` trades ago (percent). */
  momentumPct: number;
  /** strength: price must be within this fraction of its peak (percent below peak allowed). */
  peakSlackPct: number;
  /** dip: price must be at least this far below its peak (percent)... */
  dipPct: number;
  /** dip: ...while the last few trades turn back up at least this much (percent). */
  dipTurnPct: number;
  /** Buyers must supply at least this share of the lookback quote volume (percent). */
  flowBuyPct: number;
  /** Target stake per entry (lamports); the reserve cap usually binds first. */
  stake: bigint;
  /** Smallest reserve cap worth taking (lamports). */
  minCap: bigint;
  /** Sell when value falls to this fraction of cost (percent), confirmed `stopConfirm` batches in a row... */
  stopPct: number;
  /** ...unless it falls to this hard floor (percent), which sells at once. */
  hardStopPct: number;
  stopConfirm: number;
  /** Trailing stop arms at this gain (percent over cost)... */
  trailArmPct: number;
  /** ...and fires when value falls this far below its peak (percent). */
  trailDropPct: number;
  /** Hard take-profit: sell at this gain (percent over cost) whatever the tape says. */
  hardTakePct: number;
  /** Sell whatever is still held after this many slots. */
  timeStopSlots: number;
  /** If recent flow turns this seller-heavy while the position is not clearly winning, exit. */
  flowExitSellPct: number;
  /** Drawdown from peak equity at which new entries stop (percent). */
  brakePct: number;
  /** Drawdown at which underwater positions are dumped outright (percent). */
  panicPct: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  /** New entries per batch at most (exits are never throttled). */
  maxEntriesPerBatch: number;
}

export const DEFAULT_PARAMS: Params = {
  entryMode: 'both',
  minReserve: 45n * SOL,
  maxReserve: 84n * SOL,
  minTrades: 35,
  lookback: 20,
  momentumPct: 25,
  peakSlackPct: 15,
  dipPct: 18,
  dipTurnPct: 2,
  flowBuyPct: 60,
  stake: 50_000_000n,
  minCap: 30_000_000n,
  stopPct: 88,
  hardStopPct: 78,
  stopConfirm: 2,
  trailArmPct: 30,
  trailDropPct: 15,
  hardTakePct: 120,
  timeStopSlots: 9_000,
  flowExitSellPct: 78,
  brakePct: 22,
  panicPct: 35,
  buySlippageBps: 1_500,
  sellSlippageBps: 2_500,
  maxEntriesPerBatch: 3,
};

interface Tape {
  /** Ring of recent trade prices (quote per token, float), oldest first. */
  prices: number[];
  /** Quote volume of the trades in `prices`, split by side, same order. */
  buyQuote: number[];
  sellQuote: number[];
  trades: number;
  peakPrice: number;
  createdSlot: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  belowStop: number;
}

const FEE_HAIR = 0.986; // value haircut approximating curve + tx fees on exit

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const entered = new Set<Pubkey>();
  let peakEquity = 0n;
  let braked = false;

  const priceOf = (vq: bigint, vt: bigint): number => (vt === 0n ? 0 : Number(vq) / Number(vt));

  /** What selling `tokens` of `mint` would fetch right now, before exit fees. */
  const sellQuote = (state: BotState, mint: Pubkey, tokens: bigint): bigint => {
    const c = state.curves.get(mint);
    if (c === undefined || tokens === 0n) return 0n;
    return (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
  };

  const equityOf = (state: BotState): bigint => {
    let e = state.freeCashLamports();
    for (const [mint, pos] of state.positions) {
      const q = sellQuote(state, mint, pos.token_amount);
      e += (q * 986n) / 1000n;
    }
    return e;
  };

  const recentFlow = (t: Tape, n: number): { buy: number; sell: number } => {
    let buy = 0;
    let sell = 0;
    const start = Math.max(0, t.buyQuote.length - n);
    for (let i = start; i < t.buyQuote.length; i++) {
      buy += t.buyQuote[i]!;
      sell += t.sellQuote[i]!;
    }
    return { buy, sell };
  };

  const dipSignal = (t: Tape): boolean => {
    const n = t.prices.length;
    const now = t.prices[n - 1]!;
    if (t.peakPrice <= 0 || now > t.peakPrice * (1 - params.dipPct / 100)) return false;
    const turnBase = t.prices[Math.max(0, n - 6)]!;
    if (turnBase <= 0 || ((now - turnBase) / turnBase) * 100 < params.dipTurnPct) return false;
    const f = recentFlow(t, 10);
    return f.buy + f.sell > 0 && (f.buy / (f.buy + f.sell)) * 100 >= params.flowBuyPct;
  };

  const strengthSignal = (t: Tape): boolean => {
    const n = t.prices.length;
    if (n < params.lookback) return false;
    const now = t.prices[n - 1]!;
    const then = t.prices[n - params.lookback]!;
    if (then <= 0 || ((now - then) / then) * 100 < params.momentumPct) return false;
    if (t.peakPrice > 0 && now < t.peakPrice * (1 - params.peakSlackPct / 100)) return false;
    const f = recentFlow(t, params.lookback);
    return f.buy + f.sell > 0 && (f.buy / (f.buy + f.sell)) * 100 >= params.flowBuyPct;
  };

  const entrySignal = (t: Tape): boolean => {
    if (params.entryMode === 'dip') return dipSignal(t);
    if (params.entryMode === 'strength') return strengthSignal(t);
    return strengthSignal(t) || dipSignal(t);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // ---- fold this batch's events into the tapes
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!tapes.has(e.mint)) {
            tapes.set(e.mint, { prices: [], buyQuote: [], sellQuote: [], trades: 0, peakPrice: 0, createdSlot: e.slot });
          }
        } else if (e.event === 'TradeEvent') {
          let t = tapes.get(e.mint);
          if (t === undefined) {
            t = { prices: [], buyQuote: [], sellQuote: [], trades: 0, peakPrice: 0, createdSlot: e.slot };
            tapes.set(e.mint, t);
          }
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          t.prices.push(p);
          const q = Number(BigInt(e.sol_amount)) / 1e9;
          t.buyQuote.push(e.is_buy ? q : 0);
          t.sellQuote.push(e.is_buy ? 0 : q);
          if (t.prices.length > 64) {
            t.prices.shift();
            t.buyQuote.shift();
            t.sellQuote.shift();
          }
          t.trades += 1;
          if (p > t.peakPrice) t.peakPrice = p;
        }
      }

      // ---- sync held bookkeeping with the account (fills, harness closes)
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }
      for (const mint of state.positions.keys()) {
        if (!held.has(mint)) held.set(mint, { entrySlot: state.slot, peakRatio: 1, belowStop: 0 });
      }

      // ---- drawdown brake
      const equity = equityOf(state);
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
      braked = dd * 100 >= params.brakePct;
      const panic = dd * 100 >= params.panicPct;

      const orders: OrderInput[] = [];
      const pendingMints = new Set<Pubkey>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);

      // ---- exits first: they free slots and stop losses
      for (const [mint, pos] of state.positions) {
        if (pendingMints.has(mint)) continue;
        const h = held.get(mint)!;
        const value = sellQuote(state, mint, pos.token_amount);
        const ratio = pos.cost_lamports === 0n ? 1 : (Number(value) / Number(pos.cost_lamports)) * FEE_HAIR;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        h.belowStop = ratio * 100 <= params.stopPct ? h.belowStop + 1 : 0;
        const curve = state.curves.get(mint);
        const t = tapes.get(mint);
        let exit = false;
        if (ratio * 100 <= params.hardStopPct) exit = true;
        else if (h.belowStop >= params.stopConfirm) exit = true;
        else if (ratio * 100 >= 100 + params.hardTakePct) exit = true;
        else if (h.peakRatio * 100 >= 100 + params.trailArmPct && ratio <= h.peakRatio * (1 - params.trailDropPct / 100)) exit = true;
        else if (state.slot - h.entrySlot >= params.timeStopSlots) exit = true;
        else if (panic && ratio < 1) exit = true;
        else if (t !== undefined && ratio < 1.03) {
          const f = recentFlow(t, 10);
          if (f.buy + f.sell > 0 && (f.sell / (f.buy + f.sell)) * 100 >= params.flowExitSellPct) exit = true;
        }
        if (exit && curve !== undefined && !curve.complete) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: params.sellSlippageBps });
          pendingMints.add(mint);
        }
      }

      // ---- entries
      if (!braked) {
        let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
        let free = state.freeCashLamports();
        const tx = state.txFeeLamports();
        let placed = 0;
        for (const e of batch.events) {
          if (placed >= params.maxEntriesPerBatch || slots <= 0) break;
          if (e.event !== 'TradeEvent') continue;
          const mint = e.mint;
          if (entered.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          const t = tapes.get(mint);
          if (curve === undefined || t === undefined || curve.complete) continue;
          const rq = curve.real_quote_reserves;
          if (rq < params.minReserve || rq > params.maxReserve) continue;
          if (t.trades < params.minTrades || t.prices.length < 10) continue;
          if (!entrySignal(t)) continue;
          const cap = state.maxBuyLamports(mint);
          if (cap < params.minCap) continue;
          const amount = cap < params.stake ? cap : params.stake;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: params.buySlippageBps });
          entered.add(mint);
          pendingMints.add(mint);
          free -= amount + tx;
          slots -= 1;
          placed += 1;
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
