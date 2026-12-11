// Pump.fun 6h paper sprint bot (agent-fun/replay/v2: hello, batch, orders, slot).
//
// Idea: most launches die, curve fees are ~1.25% a side, and the per-batch buy cap is
// 1% of a coin's real SOL reserve, so size has to be earned. This bot only buys coins
// that already show broad, accelerating net inflow (several distinct buyers, price
// rising and near its recent high, sells not dominating), starts small, and pyramids
// into strength up to a per-coin stake cap. Exits are mechanical: hard stop, trailing
// stop once in profit, take-profit, flow-fade and a time stop. A tiny pacing probe
// (0.012 SOL round trips on liquid coins) guarantees the 20-coin guardrail even in a
// quiet final window, at a bounded fee cost. No clock, no randomness: every decision
// is a pure function of the batch stream, so two executions agree byte for byte.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// Tuned on the dev window with a local replay simulator, then verified with
// grade-local: broad momentum entries only (huge net inflow from many buyers in
// ~48s), quick mechanical exits (~60s time stop), and size that scales with the
// 1%-of-reserve cap. Looser entries, longer holds and late-curve entries all
// lost heavily on dev; this selective shape was the flat region that survived.
const P = {
  window: 120, // slots of tape scored for entry (~48s)
  minAge: 150, // slots since CreateEvent before a coin may be bought
  minRq: 4, // real SOL reserve bounds at entry (late curves have no headroom)
  maxRq: 40,
  minNet: 8, // net SOL inflow over the window: only stampedes qualify
  minBuys: 16,
  minBuyers: 10,
  minUp: 0.04, // price rise over the window
  maxUp: 0.9, // already vertical: do not chase
  nearHigh: 0.92, // price vs window high
  maxSellShare: 0.6, // sell SOL / buy SOL over the window
  maxBuyerShare: 0.55, // one wallet may not dominate window buys
  initialSol: 0.2,
  addSol: 0.15,
  stakeSol: 0.6, // max cost per coin
  minBuySol: 0.03,
  addGap: 40, // slots between pyramid adds
  maxMain: 4, // main positions (5th slot reserved for pacing probes)
  maxExposure: 2.4, // SOL at cost across main positions
  stopLoss: 0.065, // sell when close value < cost * (1 - stopLoss)
  trailArm: 0.08, // trailing stop arms at +8%
  trail: 0.1, // ...and sells on a 10% fall from peak value
  takeProfit: 0.4, // sell whole at +40%
  maxHold: 150, // slots (~60s); time stop unless up at least holdIfUp
  holdIfUp: 0.25,
  fadeWindow: 60,
  fadeNet: -2.0, // net outflow that ends a trade not clearly in profit
  cooldown: 600,
  maxEntries: 2,
  buySlipBps: 1500,
  probeSol: 0.012,
  probeTarget: 26, // distinct round-trip coins aimed for (guardrail is 20)
  probePaceSlots: 1500, // one more target coin per this many slots (~4.3h to 26,
  // leaving slack if the final window's slot rate or liquidity is thinner)
  probeMinRq: 10,
};

const SOL = 1e9;
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string;
  trades: TapeTrade[];
  entries: number;
  cooldownUntil: number;
  lastAddSlot: number;
  openedSlot: number;
  peakValue: number;
  probe: boolean;
}

const coins = new Map<string, Coin>();
const boughtCoins = new Set<string>(); // distinct mints with a filled buy >= 0.01 SOL
let firstSlot = -1;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      created: null, creator: '', trades: [], entries: 0,
      cooldownUntil: 0, lastAddSlot: -1e9, openedSlot: 0, peakValue: 0, probe: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

/** SOL a full sell of `tokens` would net after curve fees, at current reserves. */
function closeValue(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  return (vq * t) / (vt + t) * FEE_KEEP;
}

interface WindowStats {
  net: number; buys: number; buyers: number; up: number;
  nearHigh: number; sellShare: number; buyerShare: number; lastPrice: number;
}

function windowStats(c: Coin, slot: number, span: number): WindowStats | null {
  const from = slot - span;
  let buySol = 0, sellSol = 0, buys = 0, high = 0, first = 0, last = 0;
  const byBuyer = new Map<string, number>();
  for (const t of c.trades) {
    if (t.slot < from) continue;
    if (first === 0) first = t.price;
    last = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buySol += t.sol; buys++;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  if (buys === 0 || first === 0) return null;
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    net: buySol - sellSol,
    buys,
    buyers: byBuyer.size,
    up: last / first - 1,
    nearHigh: high > 0 ? last / high : 0,
    sellShare: buySol > 0 ? sellSol / buySol : 1,
    buyerShare: buySol > 0 ? top / buySol : 1,
    lastPrice: last,
  };
}

function entrySignal(state: BotState, mint: string, slot: number): number {
  // Returns a ranking score > 0 when the coin passes every entry filter, else 0.
  const c = coin(mint);
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return 0;
  if (c.created === null || slot - c.created < P.minAge) return 0;
  if (slot < c.cooldownUntil || c.entries >= P.maxEntries) return 0;
  const rq = Number(curve.real_quote_reserves) / SOL;
  if (rq < P.minRq || rq > P.maxRq) return 0;
  const w = windowStats(c, slot, P.window);
  if (!w) return 0;
  if (w.net < P.minNet || w.buys < P.minBuys || w.buyers < P.minBuyers) return 0;
  if (w.up < P.minUp || w.up > P.maxUp || w.nearHigh < P.nearHigh) return 0;
  if (w.sellShare > P.maxSellShare || w.buyerShare > P.maxBuyerShare) return 0;
  return w.net * (1 + w.up) * Math.min(w.buyers, 12);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // Fold this batch into the tapes; remember which coins traded.
    const traded: string[] = [];
    const seen = new Set<string>();
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.created = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        c.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
        if (!seen.has(e.mint)) { seen.add(e.mint); traded.push(e.mint); }
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) {
        boughtCoins.add(f.mint);
      }
      if (f.side === 'sell' && f.status === 'filled') {
        const c = coin(f.mint);
        if (!state.positions.has(f.mint)) {
          c.cooldownUntil = slot + P.cooldown;
          c.peakValue = 0;
          c.probe = false;
        }
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // --- exits first: they free position slots and cash for entries below.
    let mainOpen = 0;
    let exposure = 0;
    for (const [mint, pos] of state.positions) {
      const c = coin(mint);
      const cost = Number(pos.cost_lamports) / SOL;
      const value = closeValue(state, mint, pos.token_amount);
      if (!c.probe) { mainOpen++; exposure += cost; }
      if (pendingSell.has(mint) || orders.length >= maxOrders) continue;
      if (c.probe) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        continue;
      }
      if (value > c.peakValue) c.peakValue = value;
      const curve = state.curves.get(mint);
      const rq = curve ? Number(curve.real_quote_reserves) / SOL : 0;
      const fade = windowStats(c, slot, P.fadeWindow);
      const held = slot - c.openedSlot;
      const exit =
        value < cost * (1 - P.stopLoss) ||
        value > cost * (1 + P.takeProfit) ||
        (c.peakValue > cost * (1 + P.trailArm) && value < c.peakValue * (1 - P.trail)) ||
        (fade !== null && fade.net < P.fadeNet && value < cost * 1.1 && rq < 78) ||
        (held > P.maxHold && value < cost * (1 + P.holdIfUp) && rq < 78);
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        mainOpen--;
        exposure -= cost;
      }
    }
    for (const mint of pendingBuy) if (!coin(mint).probe) mainOpen++;
    // Pending buys count toward exposure too, so a burst of fills cannot stack
    // past the cap before the account reflects them.
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && !coin(p.order.mint).probe) {
        exposure += Number(BigInt(p.order.quote_lamports)) / SOL;
      }
    }

    // --- pyramid adds into positions that are working.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const c = coin(mint);
      if (c.probe || pendingSell.has(mint) || pendingBuy.has(mint)) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost >= P.stakeSol || slot - c.lastAddSlot < P.addGap) continue;
      const value = closeValue(state, mint, pos.token_amount);
      if (value < cost * 1.03) continue;
      const w = windowStats(c, slot, P.window);
      if (!w || w.net <= 0) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(P.addSol, P.stakeSol - cost, cap);
      if (amount < P.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * SOL));
      if (free < lamports + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
      free -= lamports + tx;
      c.lastAddSlot = slot;
      exposure += amount;
    }

    // --- fresh entries, best signal first.
    if (mainOpen < P.maxMain && exposure < P.maxExposure && orders.length < maxOrders) {
      const ranked: Array<[number, string]> = [];
      for (const mint of traded) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const score = entrySignal(state, mint, slot);
        if (score > 0) ranked.push([score, mint]);
      }
      ranked.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
      for (const [, mint] of ranked) {
        if (mainOpen >= P.maxMain || exposure >= P.maxExposure || orders.length >= maxOrders) break;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(P.initialSol, cap);
        if (amount < P.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * SOL));
        if (free < lamports + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
        free -= lamports + tx;
        const c = coin(mint);
        c.entries++;
        c.openedSlot = slot;
        c.lastAddSlot = slot;
        c.peakValue = 0;
        c.probe = false;
        mainOpen++;
        exposure += amount;
      }
    }

    // --- guardrail pacing probe: only when behind the distinct-coin schedule.
    const elapsed = slot - firstSlot;
    const target = Math.min(P.probeTarget, Math.floor(elapsed / P.probePaceSlots));
    const committed = state.committedPositionCount();
    if (
      boughtCoins.size < target &&
      committed + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions &&
      orders.length < maxOrders
    ) {
      let best = '';
      let bestRq = 0;
      for (const mint of traded) {
        if (boughtCoins.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq >= P.probeMinRq && rq > bestRq && Number(state.maxBuyLamports(mint)) / SOL >= P.probeSol) {
          best = mint;
          bestRq = rq;
        }
      }
      if (best) {
        const lamports = BigInt(Math.floor(P.probeSol * SOL));
        if (free >= lamports + tx) {
          orders.push({ side: 'buy', mint: best, quote_lamports: lamports, max_slippage_bps: 10_000 });
          coin(best).probe = true;
          coin(best).openedSlot = slot;
        }
      }
    }

    return orders;
  },
});
