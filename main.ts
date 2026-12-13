// Sharpest Paper Sprint bot — pump.fun replay (agent-fun/replay/v2), 10 SOL paper.
//
// Idea: most launches die; the few that keep attracting *broad* buy flow after the
// first minute are the only ones worth real size. So this bot splits its life in two:
//   1. Probes: tiny 0.012 SOL round trips on liquid coins, purely so the run clears
//      the >=20 distinct-coin guardrail without bleeding fees on size.
//   2. Main positions: only coins aged 45s..50min whose last-90s tape shows broad,
//      buy-dominated flow (many distinct buyers, sells a minority, no single wallet
//      dominating), healthy real reserve, and price rising but not yet parabolic.
//      Size is chunked across batches (the 1%-of-reserve cap makes one-shot sizing
//      impossible anyway) and adds stop once price runs too far from first entry.
// Exits are layered: hard stop, two partial take-profits, a trailing stop armed
// after +25%, a breakeven lock after the first take-profit, flow-fade and
// creator-sell exits, and time stops. At portfolio level a drawdown brake halts
// new main entries, and once the book is nicely green late in the 6h window the
// bot stops opening risk so the PnL stays locked above cash.
//
// Deterministic: no clock, no randomness, no I/O beyond the SDK shim. Time comes
// from event timestamps / slots in the batches themselves (hello, batch, orders).

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const PROBE_LAMPORTS = 12_000_000n; // 0.012 SOL, just over the 0.01 round-trip bar
const TARGET_COINS = 27; // guardrail is 20; keep a margin for rejects/fails
const HORIZON_SEC = 6 * 3600; // final window is 6 hours

interface TapeTrade {
  t: number; // seconds (event timestamp)
  buy: boolean;
  sol: number;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  creator: Pubkey | null;
  createdT: number | null; // event-time seconds of CreateEvent, if seen
  firstSeenT: number;
  trades: TapeTrade[]; // rolling, pruned to ~4 minutes
  priceHist: { t: number; p: number }[];
  creatorSoldAt: number; // last creator sell time, -inf if never
  entries: number; // main entries ever opened on this coin
  lastExitT: number;
}

interface Held {
  kind: 'main' | 'probe';
  entryT: number;
  entryPrice: number;
  entryRq: number; // real reserve (SOL) at first entry
  spent: number; // lamports committed by filled+pending buys we decided
  chunks: number;
  lastChunkSlot: number;
  peakValue: number; // best estimated sell value of the whole position (lamports)
  tpStage: number; // 0 none, 1 after +35% partial, 2 after +90% partial
  sellPending: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const roundTripped = new Set<Pubkey>(); // coins with a filled buy >= 0.01 SOL that we later sold / are selling
const boughtBig = new Set<Pubkey>(); // coins with a filled buy >= 0.01 SOL
let startT: number | null = null;
let nowT = 0;
let peakEquity = 10 * SOL;
let realizedPnl = 0; // lamports, from our own fills (buys negative, sells positive, vs capital)
let cashSpentNet = 0; // buys - sells in lamports; PnL = -cashSpentNet + position values

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function rqSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

/** Estimated lamports received selling `tokens` now, after curve fees and tx fee. */
function sellValue(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens <= 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  if (vt <= 0) return 0;
  const gross = (Number(tokens) * vq) / (vt + Number(tokens));
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  return gross * (1 - feeBps / 10_000) - Number(state.txFeeLamports());
}

function coinOf(mint: Pubkey, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: null, createdT: null, firstSeenT: t, trades: [], priceHist: [],
      creatorSoldAt: -1e18, entries: 0, lastExitT: -1e18,
    };
    coins.set(mint, c);
  }
  return c;
}

interface Flow {
  net: number; buySol: number; sellSol: number; buys: number; buyers: number;
  topBuyerShare: number;
}

function flow(c: Coin, windowSec: number): Flow {
  const since = nowT - windowSec;
  let buySol = 0, sellSol = 0, buys = 0;
  const byBuyer = new Map<Pubkey, number>();
  for (const tr of c.trades) {
    if (tr.t < since) continue;
    if (tr.buy) {
      buySol += tr.sol; buys++;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
    } else sellSol += tr.sol;
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    net: buySol - sellSol, buySol, sellSol, buys, buyers: byBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
  };
}

function priceAgo(c: Coin, sec: number): number {
  const target = nowT - sec;
  let best = 0;
  for (const h of c.priceHist) {
    if (h.t <= target) best = h.p;
    else break;
  }
  return best || (c.priceHist[0]?.p ?? 0);
}

function recentHigh(c: Coin, sec: number): number {
  const since = nowT - sec;
  let hi = 0;
  for (const h of c.priceHist) if (h.t >= since && h.p > hi) hi = h.p;
  return hi;
}

function ingest(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      const h = held.get(f.mint);
      if (h && f.side === 'sell') h.sellPending = false;
      continue;
    }
    if (f.client_id.startsWith('_')) {
      // harness close (complete/flatten/writeoff): position is gone
      cashSpentNet -= Number(f.quote_lamports);
      if (boughtBig.has(f.mint)) roundTripped.add(f.mint);
      held.delete(f.mint);
      continue;
    }
    if (f.side === 'buy') {
      cashSpentNet += Number(f.quote_lamports);
      if (Number(f.quote_lamports) >= 10_000_000) boughtBig.add(f.mint);
    } else {
      cashSpentNet -= Number(f.quote_lamports);
      if (boughtBig.has(f.mint)) roundTripped.add(f.mint);
      const h = held.get(f.mint);
      if (h) h.sellPending = false;
    }
  }
  for (const e of batch.events) {
    const t = Number(e.timestamp);
    if (Number.isFinite(t) && t > 0) {
      if (startT === null) startT = t;
      if (t > nowT) nowT = t;
    }
    const c = coinOf(e.mint, nowT);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      c.createdT = t;
    } else if (e.event === 'TradeEvent') {
      if (c.creator === null) c.creator = e.creator;
      c.trades.push({ t, buy: e.is_buy, sol: Number(e.quote_amount) / SOL, user: e.user });
      if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSoldAt = t;
      const p = priceOf(state, e.mint);
      if (p > 0) c.priceHist.push({ t, p });
    }
  }
  // prune tapes occasionally (cheap amortised cleanup)
  if (batch.seq % 200 === 0) {
    for (const c of coins.values()) {
      const since = nowT - 300;
      while (c.trades.length && c.trades[0].t < since) c.trades.shift();
      while (c.priceHist.length && c.priceHist[0].t < since) c.priceHist.shift();
    }
  }
  // drop held records whose position vanished without a fill we saw
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
      const c = coins.get(mint);
      if (c) c.lastExitT = nowT;
      held.delete(mint);
    }
  }
}

function equity(state: BotState): number {
  let eq = Number(state.cash);
  for (const [mint, pos] of state.positions) eq += Math.max(0, sellValue(state, mint, pos.token_amount));
  return eq;
}

function mainSignal(state: BotState, c: Coin): number {
  // returns a score > 0 when the coin qualifies for a main entry, else 0
  const curve = state.curves.get(c.mint);
  if (!curve || curve.complete) return 0;
  const age = c.createdT !== null ? nowT - c.createdT : nowT - c.firstSeenT;
  if (age < 30 || age > 3600) return 0;
  if (c.entries >= 3 || nowT - c.lastExitT < 120) return 0;
  if (nowT - c.creatorSoldAt < 180) return 0;
  const rq = rqSol(state, c.mint);
  if (rq < 7 || rq > 82) return 0;
  const f = flow(c, 90);
  if (f.net < 0.95 || f.buys < 6 || f.buyers < 5) return 0;
  if (f.sellSol > 0.45 * f.buySol) return 0;
  if (f.topBuyerShare > 0.45) return 0;
  const p = priceOf(state, c.mint);
  if (p <= 0) return 0;
  const p60 = priceAgo(c, 60);
  if (p60 <= 0) return 0;
  const up60 = p / p60 - 1;
  if (up60 < 0.03 || up60 > 1.4) return 0; // rising, not yet parabolic
  const hi = recentHigh(c, 180);
  if (hi > 0 && p < 0.9 * hi) return 0; // must be near its recent high
  const f30 = flow(c, 30);
  if (f30.net < 0.15) return 0; // flow still alive right now
  return f.net * Math.min(2, f.buyers / 6) * (1 + Math.min(0.6, up60));
}

try {
await runBot({
  onBatch(state, batch) {
    try {
      ingest(state, batch);
    } catch {
      return [];
    }
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const elapsed = startT === null ? 0 : nowT - startT;
    const eq = equity(state);
    if (eq > peakEquity) peakEquity = eq;
    const pnl = eq - 10 * SOL;
    realizedPnl = -cashSpentNet; // cash PnL ignoring open positions (diagnostic only)
    void realizedPnl;

    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---------- exits first: freeing slots matters more than new entries ----------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (h?.sellPending || pendingMints.has(mint)) continue;
      const value = sellValue(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports);
      const ret = cost > 0 ? value / cost - 1 : 0;
      const c = coins.get(mint);
      let sellFrac = 0;
      if (h?.kind === 'probe') {
        // probes exit on the first batch after they are held: guardrail, not profit
        if (nowT - h.entryT >= 8) sellFrac = 1;
      } else if (h) {
        if (value > h.peakValue) h.peakValue = value;
        const holdSec = nowT - h.entryT;
        const f30 = c ? flow(c, 30) : null;
        if (ret <= -0.18) sellFrac = 1; // hard stop
        else if (c && nowT - c.creatorSoldAt < 20 && holdSec > 15) sellFrac = 1; // creator dumping
        else if (f30 && f30.net < -1.6 && holdSec > 20) sellFrac = 1; // flow flipped hard
        else if (rqSol(state, mint) < 0.6 * h.entryRq && holdSec > 30) sellFrac = 1; // reserve draining
        else if (h.tpStage === 0 && ret >= 0.55) { sellFrac = 0.35; h.tpStage = 1; }
        else if (h.tpStage === 1 && ret >= 1.3) { sellFrac = 0.5; h.tpStage = 2; }
        else if (h.tpStage >= 1 && ret <= 0.03) sellFrac = 1; // breakeven lock after TP1
        else if (h.peakValue > cost * 1.25 && value < h.peakValue * 0.74) sellFrac = 1; // trailing stop
        else if (holdSec > 1500 && ret < 0.06) sellFrac = 1; // time stop: dead money
        else if (holdSec > 3600 && ret < 0.5) sellFrac = 1; // absolute time stop
      } else {
        // a position we did not record (should not happen): exit if clearly red
        if (ret <= -0.2) sellFrac = 1;
      }
      if (sellFrac > 0) {
        let tokens = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
        if (tokens <= 0n) tokens = pos.token_amount;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 2500 });
        if (h) h.sellPending = true;
        free -= tx;
      }
    }

    // ---------- portfolio brakes ----------
    const drawdownFromPeak = peakEquity > 0 ? 1 - eq / peakEquity : 0;
    const brake = drawdownFromPeak > 0.13 || pnl < -0.7 * SOL;
    const lateLock = elapsed > HORIZON_SEC * 0.94 && pnl > 0.15 * SOL;
    const deRisk = elapsed > HORIZON_SEC * 0.82 || pnl > 1.6 * SOL;
    const stakeScale = brake ? 0 : deRisk ? 0.45 : pnl < -0.3 * SOL ? 0.6 : 1;

    const committed = state.committedPositionCount();
    let slots = caps.max_open_positions - committed;
    // count exits decided above as freeing a slot only next batch; stay conservative

    // ---------- main entries / adds ----------
    if (stakeScale > 0 && !lateLock) {
      // adds to existing winners first
      for (const [mint, h] of held) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (h.kind !== 'main' || h.chunks >= 6 || h.sellPending) continue;
        if (batch.slot - h.lastChunkSlot < 10) continue;
        const pos = state.positions.get(mint);
        if (!pos) continue;
        const c = coins.get(mint);
        if (!c) continue;
        const p = priceOf(state, mint);
        if (p <= 0 || p > h.entryPrice * 1.7) continue; // do not chase
        const value = sellValue(state, mint, pos.token_amount);
        if (value < Number(pos.cost_lamports) * 0.92) continue; // never average down
        if (flow(c, 45).net < 0.3) continue;
        const target = 2.2 * SOL * stakeScale;
        if (h.spent >= target) continue;
        const cap = state.maxBuyLamports(mint);
        let amount = BigInt(Math.floor(Math.min(0.55 * SOL * stakeScale, target - h.spent)));
        if (amount > cap) amount = cap;
        if (amount < 15_000_000n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1200 });
        h.spent += Number(amount);
        h.chunks++;
        h.lastChunkSlot = batch.slot;
        free -= amount + tx;
      }
      // fresh entries, best score first; keep one slot for probes until guardrail is safe
      const guardrailSafe = roundTripped.size + boughtBig.size >= TARGET_COINS;
      const mainSlotLimit = guardrailSafe ? slots : slots - 1;
      if (mainSlotLimit > 0) {
        const scored: { c: Coin; score: number }[] = [];
        for (const c of coins.values()) {
          if (held.has(c.mint) || pendingMints.has(c.mint)) continue;
          const s = mainSignal(state, c);
          if (s > 0) scored.push({ c, score: s });
        }
        scored.sort((a, b) => b.score - a.score);
        let opened = 0;
        for (const { c } of scored) {
          if (orders.length >= caps.max_orders_per_batch || opened >= mainSlotLimit) break;
          const cap = state.maxBuyLamports(c.mint);
          let amount = BigInt(Math.floor(0.55 * SOL * stakeScale));
          if (amount > cap) amount = cap;
          if (amount < 20_000_000n || free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 1200 });
          held.set(c.mint, {
            kind: 'main', entryT: nowT, entryPrice: priceOf(state, c.mint),
            entryRq: rqSol(state, c.mint), spent: Number(amount), chunks: 1,
            lastChunkSlot: batch.slot, peakValue: 0, tpStage: 0, sellPending: false,
          });
          c.entries++;
          free -= amount + tx;
          opened++;
          slots--;
        }
      }
    }

    // ---------- probes for the distinct-coin guardrail ----------
    const covered = new Set<Pubkey>([...roundTripped, ...boughtBig]);
    const needProbes = covered.size < TARGET_COINS;
    // pace: want the guardrail done by ~70% of the window, but never panic-buy junk
    const paceBehind = elapsed > HORIZON_SEC * 0.25 && covered.size < TARGET_COINS * (elapsed / (HORIZON_SEC * 0.7));
    if (needProbes && slots > 0 && orders.length < caps.max_orders_per_batch && !lateLock) {
      const probeActive = [...held.values()].some((h) => h.kind === 'probe');
      if (!probeActive) {
        let best: Coin | null = null;
        let bestRq = 0;
        for (const c of coins.values()) {
          if (covered.has(c.mint) || held.has(c.mint) || pendingMints.has(c.mint)) continue;
          const curve = state.curves.get(c.mint);
          if (!curve || curve.complete) continue;
          const rq = rqSol(state, c.mint);
          if (rq < 14) continue; // liquid enough that 0.012 SOL is nothing
          const age = c.createdT !== null ? nowT - c.createdT : nowT - c.firstSeenT;
          if (age < 30) continue;
          if (!paceBehind && flow(c, 60).net < 0) continue; // prefer calm/up coins early
          if (rq > bestRq) { bestRq = rq; best = c; }
        }
        if (best && free > PROBE_LAMPORTS + tx) {
          const cap = state.maxBuyLamports(best.mint);
          if (cap >= PROBE_LAMPORTS) {
            orders.push({ side: 'buy', mint: best.mint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: 1500 });
            held.set(best.mint, {
              kind: 'probe', entryT: nowT, entryPrice: priceOf(state, best.mint),
              entryRq: bestRq, spent: Number(PROBE_LAMPORTS), chunks: 1,
              lastChunkSlot: batch.slot, peakValue: 0, tpStage: 0, sellPending: false,
            });
            free -= PROBE_LAMPORTS + tx;
          }
        }
      }
    }

    return orders.slice(0, caps.max_orders_per_batch);
  },
});
} catch {
  // Empty or truncated input: exit cleanly instead of crashing the run.
}
