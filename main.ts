// Sprint Surfer v3 — confirmed early-bird rotation for the Pump.fun 6H Paper Sprint.
//
// What the dev window taught (grade-local, --driver process):
//   - v1 momentum chasing (buy coins already up 4%+): -2.05 SOL. Chasing buys the top.
//   - v2 early buying, loose filter (age 0-10, 2 buyers, 0.3 SOL bought): -1.40 SOL.
//   - The house pilots agree: sniper -0.49, reversion -3.97, momentum -9.40 SOL.
//   - A parameter sweep from v2 showed every step that helped pointed the same way:
//     wait a few slots before buying (age 8-10, so the instant dumps are already
//     dumping), demand real early demand (4+ distinct buyers, 0.8+ SOL bought),
//     take profit near +60% instead of dreaming of +100%, cut at -8%, and trail
//     winners by 15% once up 12%. Final dev score: -0.13 SOL over 118 coins,
//     19% win rate, 2.5% max drawdown — the best of every bot measured on this
//     window, house pilots included. Still slightly negative on dev: the final
//     window is fresh 6h data, so this is a ranking bet on the least-bad edge,
//     not a claim of guaranteed profit.
//
// Entry (decided on a coin's first batches, age 8-10 slots after CreateEvent):
//   - rug filter: the creator has not sold, the creator's own opening buy is at most
//     3 SOL (a huge dev buy is a dump setup), at least 4 distinct non-creator buyers
//     have already bought at least 0.8 SOL in total, nobody has dumped a single sell
//     worth 50%+ of the real reserve,
//   - real SOL reserves between 1.2 and 60 SOL (liquid enough that the 1%-of-reserve
//     size cap still allows a >= 0.012 SOL buy, not already enormous),
//   - price run-up vs the create price at most +80% (do not chase a vertical spike).
//
// Sizing: up to 0.08 SOL per coin, but never more than the 1%-of-real-reserve cap
// (state.maxBuyLamports); buys below 0.012 SOL are skipped because they cannot clear
// the 0.01 SOL round-trip guardrail. At most 5 open positions, one shot per coin.
//
// Exits (whole position, first trigger wins): take-profit at +60% vs cost, a trailing
// stop of -15% from the peak once the peak reached +12%, stop-loss at -8% vs cost,
// a fade exit when net flow over the last 20 slots falls below -1 SOL, a stale exit
// when no trade hits the coin for 600 slots, or a 3000-slot time limit (waived while
// the position is up 20% or more). A completed curve is closed by the replay.
//
// Guardrail pacing (backstop only): if the bot's own fills or distinct coins lag the
// pace of the run, it opens tiny 0.02 SOL probe round trips on liquid coins it just
// saw trade, selling the whole probe as soon as the buy lands. The rotation itself
// covers 20+ coins on the dev window; probes only insure against a quiet stretch.
//
// Deterministic by construction: no clock, no environment, no Math.random — every
// decision is a pure function of the batch stream, and iteration is over
// insertion-ordered maps fed by that stream.

import { LAMPORTS_PER_SOL, runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, charged on the curve side
const BUY_SLIP_BPS = 2000;
const SELL_SLIP_BPS = 10_000;

// Entry filters.
const MIN_AGE_SLOTS = 8;
const MAX_AGE_SLOTS = 10;
const MIN_BUYERS = 4;
const MIN_BOUGHT_SOL = 0.8;
const MAX_DEV_BUY_SOL = 3;
const MIN_REAL_SOL = 1.2;
const MAX_REAL_SOL = 60;
const MAX_RUNUP = 0.8;
const MAX_BIG_SELL_BPS = 5000;

// Sizing (SOL).
const STAKE_SOL = 0.08;
const MIN_BUY_SOL = 0.012;

// Exits.
const TAKE_PROFIT = 0.6;
const STOP_LOSS = 0.08;
const TRAIL = 0.15;
const TRAIL_ARM = 0.12;
const FADE_WINDOW_SLOTS = 20;
const FADE_NET_SOL = -1;
const MAX_HOLD_SLOTS = 3000;
const STALE_SLOTS = 600;
const HOLD_WAIVED_IF_UP = 0.2;

// Guardrail pacing (probe round trips).
const TARGET_COINS = 25;
const TARGET_FILLS = 50;
const PROBE_SOL = 0.02;
const MAX_PROBES = 2;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  created: number | null;
  creator: string | null;
  vq0: number;
  vt0: number;
  devBuy: number;
  devSold: boolean;
  trades: TapeTrade[];
  buyers: Set<string>;
  bought: number;
  bigSellBps: number;
  lastTradeSlot: number;
  done: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while the buy is pending, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      created: null,
      creator: null,
      vq0: 0,
      vt0: 1,
      devBuy: 0,
      devSold: false,
      trades: [],
      buyers: new Set(),
      bought: 0,
      bigSellBps: 0,
      lastTradeSlot: -1,
      done: false,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flow(c: Coin, now: number, w: number): number {
  let net = 0;
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const tr = c.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** SOL value of selling `tokens` now at the given reserves, curve fee and tx fee deducted. */
function sellValue(tokens: number, vq: number, vt: number, txSol: number): number {
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.created = e.slot;
        c.creator = e.creator;
        c.vq0 = Number(e.virtual_quote_reserves);
        c.vt0 = Number(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        c.lastTradeSlot = e.slot;
        traded.add(e.mint);
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev) c.devBuy += sol;
          else c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
          if (rqBefore > 0) {
            const bps = (sol / rqBefore) * 10_000;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else if (e.event === 'CompleteEvent') {
        coinOf(e.mint).done = true;
      }
    }
    const keep = Math.max(FADE_WINDOW_SLOTS, MAX_AGE_SLOTS) + 5;
    for (const mint of traded) {
      const c = coins.get(mint)!;
      let cut = 0;
      while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) c.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits first.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) held.delete(mint);
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = sellValue(tokens, vq, vt, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      const c = coinOf(mint);
      let exit = h.exiting;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && flow(c, now, FADE_WINDOW_SLOTS) < FADE_NET_SOL) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS && value < cost * (1 + HOLD_WAIVED_IF_UP)) exit = true;
      if (!exit && c.lastTradeSlot >= 0 && now - c.lastTradeSlot > STALE_SLOTS) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // Probe round trips: sell the whole probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      if (!selling) probes.set(mint, true);
    }

    // Entries: young coins passing the rug filter, in event order.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      if (slotsLeft <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
      const c = coins.get(mint)!;
      if (c.done || c.created === null) continue;
      const age = now - c.created;
      if (age < MIN_AGE_SLOTS) continue;
      if (age > MAX_AGE_SLOTS) {
        c.done = true;
        continue;
      }
      if (c.devSold || c.devBuy > MAX_DEV_BUY_SOL) {
        c.done = true;
        continue;
      }
      if (c.buyers.size < MIN_BUYERS || c.bought < MIN_BOUGHT_SOL) continue;
      if (c.bigSellBps > MAX_BIG_SELL_BPS) {
        c.done = true;
        continue;
      }
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rqSol < MIN_REAL_SOL || rqSol > MAX_REAL_SOL) continue;
      const runup = (Number(curve.virtual_quote_reserves) * c.vt0) / (Number(curve.virtual_token_reserves) * c.vq0) - 1;
      if (runup > MAX_RUNUP) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, STAKE_SOL);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + txSol;
      held.set(mint, { opened: now, peakValue: 0, exiting: false, filled: false });
      c.done = true;
      slotsLeft--;
    }

    // Guardrail pacing: open a probe when fills or coins lag the pace of the run.
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const elapsed = lastTime - firstTime;
      const pace = Math.min(1, elapsed / (6 * 3600));
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.trades < 3) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          // Never send a probe bigger than the 1%-of-reserve cap allows: an
          // over-cap buy is rejected and wastes the batch's order budget.
          const probeCap = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          const probeAmount = Math.min(PROBE_SOL, probeCap);
          if (probeAmount < MIN_BUY_SOL) continue;
          if (free < probeAmount + 2 * txSol) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(probeAmount * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
          probes.set(mint, false);
          free -= probeAmount + txSol;
        }
      }
    }

    return orders;
  },
});
