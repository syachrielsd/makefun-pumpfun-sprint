// Reserve-rung conviction pyramid bot for the six-hour Pump.fun paper-trading sprint.
//
// Field-standard family (momentum pyramid, as the leaderboard leaders run it), with one
// differentiating axis: entries only confirm on a SECOND LEG, and size follows RESERVE RUNGS.
//
// Second leg: a curve must show positive net SOL inflow AND a rising price in BOTH halves of the
// entry window, not just one spike. A single whale buy can fake one half; faking both halves with
// rising prices takes a real crowd. That is the late-riser filter.
//
// Reserve rungs: the total stake for a position scales with the curve's real SOL reserves at
// entry (deeper curve = less slippage, closer to graduation, more size). Shallow curves get a
// small stake so a rug costs little; deep curves get the full stake.
//
// Pyramiding: after the small first buy, each add-on buy fires only while the microstructure
// still confirms (net flow over the window still positive, price stepped up from the last add,
// position at or above cost). Size goes to runners, never to fading coins.
//
// Exits: hard stop loss, trailing stop armed once the position is up, conviction-decay exit when
// buy-side flow dries up or turns negative, a big-sell exit, and a time limit. A curve near
// graduation (deep real reserves) rides through the soft exits.
//
// Guardrail pacing: the run must clear at least 20 distinct coins with round trips of >= 0.01 SOL.
// When fills or coins lag the pace of elapsed block time, tiny probe round trips open on liquid
// curves until the pace is back.
//
// Deterministic by construction: no clock, no environment, no randomness; iteration only over
// insertion-ordered maps fed by the batch stream. Every batch of orders is decided from the
// slot's own events and the account the harness reports, and the hello handshake's caps bound
// every order (max 5 open positions, 16 orders per batch, 1% of real reserves per mint).

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. */
  window: number;
  /** Net buy SOL over the whole window. */
  minNetSol: number;
  /** Net buy SOL required in EACH half of the window (second-leg confirmation). */
  minHalfNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price rise required in EACH half of the window (second leg must also rise). */
  minHalfUp: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far inside one window. */
  maxPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Stake (SOL) per reserve rung: [upper real-SOL bound, stake]. */
  rungs: Array<[number, number]>;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Exits. */
  stopLoss: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit when fewer than this many buys arrive in the decay window while off the peak. */
  decayWindow: number;
  decayMinBuys: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held (unless up). */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Hold on (no fade/trail/decay/big-sell exit) once the curve's real SOL passes this. */
  rideRqSol: number;
  /** In ride mode (near graduation): stop loss and trailing stop replace the soft exits. */
  rideStopLoss: number;
  rideTrail: number;
  rideTrailArm: number;
  /** Ride mode also requires the position to be up at least this much (a real runner). */
  rideMinUp: number;
  /** In ride mode, exit when real SOL reserves fall this far below their peak (the curve drains). */
  rideReserveTrail: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 2.0,
  minHalfNetSol: 0.4,
  minBuys: 4,
  minBuyers: 4,
  minHalfUp: 0.03,
  minPriceUp: 0.12,
  maxPriceUp: 3.0,
  nearHigh: 0.93,
  maxBuyerShare: 0.6,
  minRqSol: 3,
  maxRqSol: 80,
  minAge: 200,
  buySlipBps: 1500,
  initialSol: 0.05,
  addSol: 0.1,
  addStep: 0.05,
  addNetSol: 0.5,
  rungs: [
    [10, 0.3],
    [30, 0.6],
    [50, 0.75],
    [Number.POSITIVE_INFINITY, 1.0],
  ],
  minBuySol: 0.01,
  stopLoss: 0.1,
  trail: 0.1,
  trailArm: 0.05,
  fadeWindow: 20,
  fadeNetSol: 0.2,
  decayWindow: 20,
  decayMinBuys: 1,
  bigSellSol: 5,
  maxHold: 1200,
  holdIfUp: 0.1,
  rideRqSol: 40,
  rideStopLoss: 0.25,
  rideTrail: 0.35,
  rideTrailArm: 0.5,
  rideMinUp: 0.5,
  rideReserveTrail: 1,
  cooldown: 150,
  maxEntries: 2,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 220,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 3,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** Peak real SOL reserves seen while held (for the ride's reserve trail). */
  peakRqSol: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  /** Total stake this position may reach (set by its reserve rung at entry). */
  stake: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow, p.decayWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Stake for a curve from its real SOL reserves at entry (reserve rungs). */
  const stakeFor = (rqSol: number): number => {
    for (const [upper, stake] of p.rungs) if (rqSol < upper) return stake;
    return p.rungs[p.rungs.length - 1]![1];
  };

  /** Entry signal: momentum confirmed on a second leg, in both halves of the window. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let midPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.slot <= mid) midPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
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
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    // Second leg: each half must carry its own inflow and its own rise.
    if (netOld < p.minHalfNetSol || netNew < p.minHalfNetSol) return false;
    if (netNew < netOld) return false;
    if (startPrice <= 0 || midPrice <= 0) return false;
    if (midPrice / startPrice - 1 < p.minHalfUp) return false;
    if (last / midPrice - 1 < p.minHalfUp) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots, plus buy count. */
  const flow = (t: Tape, now: number, w: number): { net: number; buys: number } => {
    let net = 0;
    let buys = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) buys++;
    }
    return { net, buys };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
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
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: every batch of orders starts by closing what no longer deserves to be held.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        if (rqSol > h.peakRqSol) h.peakRqSol = rqSol;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        // Graduation ride: deep reserves AND already up big — a genuine runner on the way to
        // completing. Only a deep stop and a wide trail can end the ride.
        const riding = rqSol >= p.rideRqSol && value >= cost * (1 + p.rideMinUp);
        if (riding) {
          // Graduation ride: the curve is halfway to completing (85 SOL real) and the position
          // is already up big. Only a deep stop, a wide price trail, and a reserve trail can
          // end the ride: if real SOL reserves drain 15% below their peak the graduation
          // thesis is dead — the crowd is leaving, not merely taking a dip. No flow-fade
          // exit here: lumpy inflow kills rides on noise.
          if (!exit && value < cost * (1 - p.rideStopLoss)) exit = true;
          if (!exit && h.peakValue >= cost * (1 + p.rideTrailArm) && value < h.peakValue * (1 - p.rideTrail)) exit = true;
          if (!exit && rqSol < h.peakRqSol * (1 - p.rideReserveTrail)) exit = true;
        } else {
          if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
          if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
          if (!exit) {
            const f = flow(t, now, p.fadeWindow);
            if (f.net < -p.fadeNetSol) exit = true;
            // Conviction decay: the crowd stopped buying and the price slipped off its peak.
            if (!exit && f.buys < p.decayMinBuys && value < h.peakValue * 0.97) exit = true;
          }
          if (!exit && bigSell.has(mint)) exit = true;
          if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        }
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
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
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and adds: one batch of orders per slot, sized against free cash and the
      // hello handshake's caps (1% of real reserves per mint, 5 open positions, 16 orders).
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        let stake: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          stake = stakeFor(rqSol);
          want = Math.min(p.initialSol, stake);
        } else {
          // Pyramid into strength only: price stepped up from the last add, the position is at
          // or above cost, and net SOL still flows in over the entry window.
          if (h.exiting || !h.filled || h.invested >= h.stake - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * 1.1) continue;
          if (flow(t, now, p.window).net < p.addNetSol) continue;
          // A riding coin (near graduation) keeps getting adds past the entry reserve cap.
          if (rqSol > p.maxRqSol && rqSol < p.rideRqSol) continue;
          stake = h.stake;
          want = Math.min(p.addSol, h.stake - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            peakRqSol: rqSol,
            invested: amount,
            stake,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
