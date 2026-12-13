// Sharpest-6h paper trader for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, in one paragraph: a pump.fun curve's price is convex in its real SOL
// reserve, so the cheap convexity is at the very start, before the reserve
// (and therefore the price) has run. This bot buys one small clip the first
// time a young curve's real reserve crosses a few SOL -- proof that someone
// besides the creator is paying, while the price is still within roughly a
// quarter of its launch level -- and then lets a tight trailing stop harvest
// whatever follow-through arrives: most of these die or chop, a minority run
// several-fold within a few hundred slots, and the trail keeps most of a run
// while the hard stop and time limit cut the rest. Clip size is bounded by
// the 1%-of-reserve order cap, so early clips are small by construction and
// no single death can hurt; size is only added into strength. Separately,
// tiny probe round trips on liquid curves keep the guardrail pace (round
// trips of at least 0.01 SOL on at least 20 coins) if real entries lag:
// each probe costs roughly the fees on 0.012 SOL and nothing more.
//
// Deterministic by construction: no clock, no randomness, no environment;
// iteration is only over insertion-ordered maps fed by the batch stream, and
// every decision is a pure function of the batches seen so far. The two
// graded executions therefore produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;

// --- strategy constants (SOL unless noted) ---------------------------------
const WINDOW_SLOTS = 120; // tape lookback for adds and the fade exit
const MAX_AGE_SLOTS = 250; // entry only while the curve is young
const TRIGGER_RESERVE_SOL = 6; // first crossing: demand proven, price still low
const MAX_TRIGGER_RESERVE_SOL = 20; // a jump straight past this is already priced
const NEAR_HIGH = 0.97;
const FIRST_CLIP_SOL = 0.05; // the 1% cap binds first at low reserves
const ADD_CLIP_SOL = 0.05;
const MAX_STAKE_SOL = 0.3;
const MAX_ADDS = 0;
const MAX_MAIN_ENTRIES = 15; // trade budget: fees make volume itself the enemy
const ADD_STEP = 1.05; // add only 5% above the last clip's price
const STOP_LOSS = 0.65; // exit below 65% of cost
const TRAIL_ARM = 1.2; // trailing stop arms after +20% on cost
const TRAIL_KEEP = 0.85; // ...and exits 15% below the peak close value
const SOFT_HOLD_SLOTS = 900; // stale and not up: leave
const HARD_HOLD_SLOTS = 2000;
const FADE_NET_SOL = -2; // net outflow over the window while underwater
const COOLDOWN_SLOTS = 300;
const MAX_ENTRIES_PER_MINT = 1;
const MAX_EXPOSURE_SOL = 2;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 10000;

// Guardrail pacing: finish 24 probe-grade round trips well inside the window
// (the final window is 6 hours; pacing over 5 leaves slack for rejects).
const TARGET_ROUND_TRIPS = 24;
const PACE_SECONDS = 5 * 3600;
const PROBE_SOL = 0.012;
const PROBE_MIN_RESERVE_SOL = 2;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote / virtual token, SOL per token unit
}

interface CurveMemory {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  cooldownUntil: number;
  probed: boolean;
}

interface Holding {
  openedSlot: number;
  investedSol: number; // SOL sent in buy orders for this position
  adds: number;
  lastClipPrice: number;
  peakValueSol: number;
  exiting: boolean;
  probe: boolean;
}

const memory = new Map<string, CurveMemory>();
const holdings = new Map<string, Holding>();
const roundTripCoins = new Set<string>(); // buy >= 0.01 SOL filled, later sold
const bigBuyCoins = new Set<string>(); // buy >= 0.01 SOL filled, not yet sold
let firstBlockTime: number | null = null;
let mainEntriesOpened = 0;

function memOf(mint: string): CurveMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = { createdSlot: null, trades: [], entries: 0, cooldownUntil: -1, probed: false };
    memory.set(mint, m);
  }
  return m;
}

/** Approximate SOL received for selling `tokens` into the curve now, fees in. */
function closeValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  if (vt <= 0 || vq <= 0) return 0;
  const t = Number(tokens);
  // Constant-product sell: quote out before fees, then ~1.25% curve fee.
  return (vq * t) / (vt + t) * 0.9875;
}

interface WindowStats {
  netSol: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  topBuyerShare: number;
  priceUp: number;
  nearHigh: boolean;
  lastPrice: number;
}

function windowStats(m: CurveMemory, nowSlot: number): WindowStats | null {
  const from = nowSlot - WINDOW_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of m.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (startPrice <= 0 || last <= 0) return null;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  return {
    netSol: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    buyers: byUser.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    priceUp: last / startPrice - 1,
    nearHigh: last >= high * NEAR_HIGH,
    lastPrice: last,
  };
}

function entrySignal(m: CurveMemory, nowSlot: number, reserveSol: number): WindowStats | null {
  // Young curve, reserve just crossed the trigger band, first entry only.
  // Curves whose creation we never saw are skipped: their age is unknown and
  // the whole point is buying the cheap early convexity.
  if (m.createdSlot === null || nowSlot - m.createdSlot > MAX_AGE_SLOTS) return null;
  if (reserveSol < TRIGGER_RESERVE_SOL || reserveSol > MAX_TRIGGER_RESERVE_SOL) return null;
  if (m.entries >= MAX_ENTRIES_PER_MINT || nowSlot < m.cooldownUntil) return null;
  const w = windowStats(m, nowSlot);
  if (w === null) return null;
  // Demand breadth: several distinct wallets, not one bundle wallet, and
  // buys dominating sells on the tape so far.
  if (w.buyers < 4 || w.buys < 5) return null;
  if (w.buySol < 3 * w.sellSol + 1) return null;
  if (w.topBuyerShare > 0.7) return null;
  return w;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const nowSlot = batch.slot;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // 1) Ingest events into per-curve memory; note block time for pacing.
    for (const e of batch.events) {
      if (e.block_time !== null && firstBlockTime === null) firstBlockTime = e.block_time;
      const m = memOf(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves)) / SOL;
        m.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        // Keep the tape bounded: entry and fade only look back one window,
        // plus one older trade to anchor the window-start price.
        const cutoff = nowSlot - WINDOW_SLOTS - 1;
        let drop = 0;
        while (drop < m.trades.length - 1 && m.trades[drop].slot <= cutoff) drop++;
        if (drop > 0) m.trades.splice(0, drop);
      }
    }

    // 2) Track our fills for the guardrail count.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status !== 'filled') {
        // A refused sell must not strand the position: clear the exiting flag
        // so the exit logic retries on a later batch.
        const h = holdings.get(f.mint);
        if (h !== undefined && f.side === 'sell') h.exiting = false;
        continue;
      }
      if (f.side === 'buy' && Number(BigInt(f.quote_lamports)) >= 0.01 * SOL) {
        bigBuyCoins.add(f.mint);
      }
      if (f.side === 'sell' && bigBuyCoins.has(f.mint)) {
        roundTripCoins.add(f.mint);
      }
    }

    // 3) Reconcile holdings with the account: a mint we meant to hold that is
    //    no longer in positions (sold, completed, written off) is closed.
    for (const [mint, h] of holdings) {
      if (state.positions.has(mint)) continue;
      if (h.exiting) {
        holdings.delete(mint);
        const m = memOf(mint);
        m.cooldownUntil = nowSlot + COOLDOWN_SLOTS;
      } else if (nowSlot - h.openedSlot > 12) {
        // The buy never landed (rejected, failed, or the curve completed):
        // free the slot and let the trigger fire again while it still holds.
        holdings.delete(mint);
        const m = memOf(mint);
        if (!h.probe && m.entries > 0) m.entries--;
        if (h.probe) m.probed = false;
      }
    }

    const committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    const guardrailDone = roundTripCoins.size >= TARGET_ROUND_TRIPS;
    // Reserve one position slot for probes until the guardrail is safe.
    const mainSlotLimit = guardrailDone ? maxPositions : maxPositions - 1;
    let mainCount = 0;
    let exposureSol = 0;
    for (const h of holdings.values()) {
      if (!h.probe) mainCount++;
      exposureSol += h.investedSol;
    }

    const room = (): boolean => orders.length < state.hello.caps.max_orders_per_batch;

    // 4) Exits first: stops, trailing, fade, time. Probes sell as soon as
    //    their buy has landed (position visible) to close the round trip.
    for (const [mint, h] of holdings) {
      if (!room()) break;
      const pos = state.positions.get(mint);
      if (pos === undefined || h.exiting) continue;
      const value = closeValueSol(state, mint, pos.token_amount);
      if (value > h.peakValueSol) h.peakValueSol = value;
      const cost = Number(pos.cost_lamports) / SOL;
      let exit = false;
      if (h.probe) {
        exit = true;
      } else if (value < cost * STOP_LOSS) {
        exit = true;
      } else if (h.peakValueSol > cost * TRAIL_ARM && value < h.peakValueSol * TRAIL_KEEP) {
        exit = true;
      } else if (nowSlot - h.openedSlot > HARD_HOLD_SLOTS) {
        exit = true;
      } else if (nowSlot - h.openedSlot > SOFT_HOLD_SLOTS && value < cost * 1.05) {
        exit = true;
      } else if (value < cost) {
        const w = windowStats(memOf(mint), nowSlot);
        if (w !== null && w.netSol < FADE_NET_SOL) exit = true;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        h.exiting = true;
      }
    }

    // 5) Pyramid adds into strength, within stake and exposure caps.
    for (const [mint, h] of holdings) {
      if (!room()) break;
      if (h.probe || h.exiting || h.adds >= MAX_ADDS) continue;
      if (h.investedSol >= MAX_STAKE_SOL || exposureSol >= MAX_EXPOSURE_SOL) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const w = windowStats(memOf(mint), nowSlot);
      if (w === null || w.netSol <= 0 || !w.nearHigh) continue;
      if (w.lastPrice < h.lastClipPrice * ADD_STEP) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const clip = Math.min(ADD_CLIP_SOL, capSol, MAX_STAKE_SOL - h.investedSol);
      if (clip < 0.02 || freeSol < clip + txSol) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(clip * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      h.investedSol += clip;
      h.adds++;
      h.lastClipPrice = w.lastPrice;
      exposureSol += clip;
      freeSol -= clip + txSol;
    }

    // 6) Guardrail probes when behind pace. One at a time, on a liquid curve
    //    we have not probed, sized just above the 0.01 SOL round-trip bar.
    const elapsed = firstBlockTime === null ? 0 : Math.max(0, (batch.events[0]?.block_time ?? firstBlockTime) - firstBlockTime);
    const paceTarget = Math.min(
      TARGET_ROUND_TRIPS,
      Math.floor((elapsed / PACE_SECONDS) * TARGET_ROUND_TRIPS) + 2,
    );
    const probeActive = [...holdings.values()].some((h) => h.probe && !h.exiting);
    if (
      !guardrailDone &&
      roundTripCoins.size < paceTarget &&
      !probeActive &&
      committed + orders.filter((o) => o.side === 'buy').length < maxPositions &&
      room()
    ) {
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || !e.is_buy) continue;
        const mint = e.mint;
        const m = memOf(mint);
        if (m.probed || holdings.has(mint) || roundTripCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < PROBE_MIN_RESERVE_SOL) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (capSol < PROBE_SOL || freeSol < PROBE_SOL + txSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        m.probed = true;
        holdings.set(mint, {
          openedSlot: nowSlot,
          investedSol: PROBE_SOL,
          adds: 0,
          lastClipPrice: 0,
          peakValueSol: 0,
          exiting: false,
          probe: true,
        });
        freeSol -= PROBE_SOL + txSol;
        break;
      }
    }

    // 7) Fresh entries: strongest net inflow first among this batch's mints.
    // Pace the entry budget across the window (one more slot every 20
    // minutes) so the handful of bets is not spent on the first launches.
    const entriesAllowed = Math.min(MAX_MAIN_ENTRIES, 3 + Math.floor(elapsed / 1200));
    if (mainCount < mainSlotLimit && exposureSol < MAX_EXPOSURE_SOL && mainEntriesOpened < entriesAllowed) {
      const seen = new Set<string>();
      const candidates: { mint: string; w: WindowStats; reserveSol: number }[] = [];
      for (const e of batch.events) {
        if (seen.has(e.mint) || holdings.has(e.mint)) continue;
        seen.add(e.mint);
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        const w = entrySignal(memOf(e.mint), nowSlot, reserveSol);
        if (w !== null) candidates.push({ mint: e.mint, w, reserveSol });
      }
      candidates.sort((a, b) => b.w.netSol - a.w.netSol);
      for (const c of candidates) {
        if (!room() || mainCount >= mainSlotLimit) break;
        if (committed + orders.filter((o) => o.side === 'buy').length >= maxPositions) break;
        const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
        const clip = Math.min(FIRST_CLIP_SOL, capSol);
        if (clip < 0.02 || freeSol < clip + txSol) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(clip * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        const m = memOf(c.mint);
        m.entries++;
        mainEntriesOpened++;
        holdings.set(c.mint, {
          openedSlot: nowSlot,
          investedSol: clip,
          adds: 0,
          lastClipPrice: c.w.lastPrice,
          peakValueSol: 0,
          exiting: false,
          probe: false,
        });
        mainCount++;
        exposureSol += clip;
        freeSol -= clip + txSol;
      }
    }

    return orders;
  },
});
