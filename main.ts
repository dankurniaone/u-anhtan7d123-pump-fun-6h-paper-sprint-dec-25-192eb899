// Dip-buying bot for the pump.fun bonding-curve paper replay.
//
// Idea, in plain terms: do not chase launches. A coin first has to run (peak
// at least 1.65x where its tape window started), fall back to 45-78% of that
// peak, and then show fresh buyers returning: several distinct wallets, net
// SOL inflow, buys taking most of the recent flow, and a creator who has not
// sold. One entry per coin, near-minimum size, mechanical exits. Round-trip
// fees run about 2.5% all in, so a flat coin is a losing coin: positions
// leave on a stop, a trailing give-back, a hard take, staleness, or a clock.
// If strict entries fall behind the pace the 20-coin round-trip bar needs,
// minimum-size probes on weaker dips fill the gap rather than fail the bar.
//
// Everything below is a pure function of the hello and batch lines on stdin.
// No clock, no randomness, no network, no files. The same batches always give
// the same orders, which the replay requires (it runs the bot twice and
// compares the action logs byte for byte).

const SOL = 1_000_000_000;

// Entry shape. Slots run about 0.4s, so 250 slots is roughly 100 seconds.
const MIN_AGE_SLOTS = 100;         // probes may look earlier; strict entries need 250
const STRICT_AGE_SLOTS = 250;
const MAX_AGE_SLOTS = 60_000;      // up to ~6.6 hours old
const TAPE_SLOTS = 2_400;          // lookback window for the run and the dip
const RECENT_SLOTS = 300;          // fresh flow must confirm buyers are back
const MIN_TRADES = 16;
const MIN_BUYERS = 4;              // distinct recent buyers
const MIN_NET_INFLOW = 0.12 * SOL; // recent buys minus sells, lamports
const MIN_BUY_SHARE = 0.60;        // recent buy SOL / (buy SOL + sell SOL)
const MIN_RUN = 1.65;              // peak vs window start: it really ran
const DIP_LOW = 0.45;              // now vs peak: down at least 22%...
const DIP_HIGH = 0.78;             // ...but not collapsed past -55%
const MIN_REAL_QUOTE = 1.8 * SOL;  // cap (1% of real reserve) must clear 0.018
const STAKE = 0.013 * SOL;         // near the 0.01 guardrail floor: the 20-copy
                                   // stress median was -0.034 SOL at 0.025 size
                                   // with 18 of 20 copies losing, so size is the
                                   // first thing to cut when the edge is unproven
const MIN_STAKE = 0.012 * SOL;     // guardrail round trip is 0.01; keep margin
const QUIET_SLOTS = 90;            // last trade must be this fresh

// Exit shape, measured on estimated sell value against recorded cost.
// Dev-window evidence: momentum entries lost every way they were tried
// (second-wave breadth -0.076 SOL over 78 round trips, stricter and letting
// winners run -0.160 over 52, early breadth -0.085 over 30, mature liquid
// curves -0.036 over 11 and short of the guardrail). The strict dip made
// +0.031 over 27 on the dev window, but 20 rebuilt stress copies had a
// -0.034 median with 18 losing, so that win is mostly this window's coins.
// Hence near-minimum size, a -12% stop, and a wide trailing exit: lose
// slowly if the edge is not real, keep the upside if a bounce runs.
const TAKE_PROFIT = 1.50;
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.35;            // trailing stop arms after +35% seen
const TRAIL_GIVEBACK = 0.18;       // and fires 18 points below the best mark
const MAX_HOLD_SLOTS = 9_000;      // ~60 min for the bounce to show
const STALE_SLOTS = 1_200;         // no trades for ~8 min: leave

const MAX_ENTRIES = 30;            // fee discipline: cap total round trips
const EQUITY_FLOOR = 9.25 * SOL;   // below this, only guardrail probes
const PROBE_STAKE = 0.013 * SOL;
const GUARDRAIL_COINS = 24;        // bar is 20; aim a little past it
const SLIPPAGE_BPS = 900;

type Tape = { slot: number; buy: boolean; sol: number; user: string; price: number };
type Curve = {
  created: number; creator: string; complete: boolean;
  vTok: number; vQuote: number; realQuote: number;
  tape: Tape[]; lastTradeSlot: number; creatorSold: boolean;
};
type Held = { tokens: bigint; cost: number; since: number; best: number };

const curves = new Map<string, Curve>();
const held = new Map<string, Held>();
const pending = new Map<string, { side: string; mint: string; slot: number }>();
const everBought = new Set<string>();
const roundTripped = new Set<string>();
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let cash = 10 * SOL;
let txFee = 57_174;
let orderSeq = 0;
let entries = 0;
let startSlot = -1;

function priceOf(c: Curve): number {
  return c.vTok > 0 ? c.vQuote / c.vTok : 0;
}

function freshCurve(created: number, creator: string): Curve {
  return {
    created, creator, complete: false, vTok: 0, vQuote: 0, realQuote: 0,
    tape: [], lastTradeSlot: -1, creatorSold: false,
  };
}

function noteReserves(c: Curve, e: any): void {
  c.vTok = Number(e.virtual_token_reserves ?? c.vTok);
  c.vQuote = Number(e.virtual_quote_reserves ?? c.vQuote);
  if (e.real_quote_reserves !== undefined) c.realQuote = Number(e.real_quote_reserves);
}

function applyEvent(e: any): void {
  const mint = String(e.mint);
  if (e.event === "CreateEvent") {
    const c = freshCurve(Number(e.slot), String(e.creator ?? e.user ?? ""));
    noteReserves(c, e);
    c.realQuote = 0;
    curves.set(mint, c);
    return;
  }
  let c = curves.get(mint);
  if (!c) {
    c = freshCurve(-1, "");
    curves.set(mint, c);
  }
  if (e.event === "CompleteEvent") {
    c.complete = true;
    return;
  }
  if (e.event !== "TradeEvent") return;
  noteReserves(c, e);
  const slot = Number(e.slot);
  c.lastTradeSlot = slot;
  const user = String(e.user ?? "");
  if (!e.is_buy && c.creator && user === c.creator) c.creatorSold = true;
  c.tape.push({
    slot, buy: Boolean(e.is_buy),
    sol: Number(e.quote_amount ?? e.sol_amount ?? 0),
    user, price: priceOf(c),
  });
  // Keep the tape bounded; entries only read the last TAPE_SLOTS anyway.
  while (c.tape.length > 0 && c.tape[0].slot < slot - TAPE_SLOTS - 50) c.tape.shift();
  if (c.tape.length > 400) c.tape.splice(0, c.tape.length - 400);
}

function applyBatch(batch: any): void {
  const slot = Number(batch.slot);
  if (startSlot < 0) startSlot = slot;
  for (const f of batch.fills ?? []) {
    const p = pending.get(String(f.client_id));
    pending.delete(String(f.client_id));
    if (!p) continue;
    if (f.status === "filled" && p.side === "buy") {
      everBought.add(p.mint);
      if (!held.has(p.mint)) held.set(p.mint, { tokens: 0n, cost: 0, since: slot, best: -1 });
    }
    if (f.status === "filled" && p.side === "sell") roundTripped.add(p.mint);
  }
  cash = Number(batch.account?.cash_lamports ?? cash);
  const seen = new Set<string>();
  for (const pos of batch.account?.positions ?? []) {
    const mint = String(pos.mint);
    const tokens = BigInt(pos.token_amount);
    if (tokens <= 0n) continue;
    seen.add(mint);
    const h = held.get(mint) ?? { tokens: 0n, cost: 0, since: slot, best: -1 };
    h.tokens = tokens;
    h.cost = Number(pos.cost_lamports);
    held.set(mint, h);
  }
  for (const mint of [...held.keys()]) {
    if (!seen.has(mint) && ![...pending.values()].some((p) => p.mint === mint && p.side === "buy")) {
      held.delete(mint);
    }
  }
  for (const m of batch.marks ?? []) {
    let c = curves.get(String(m.mint));
    if (!c) {
      c = freshCurve(-1, "");
      curves.set(String(m.mint), c);
    }
    noteReserves(c, m);
  }
  for (const e of batch.events ?? []) applyEvent(e);
}

function equityEstimate(): number {
  let total = cash;
  for (const [mint, h] of held) {
    const c = curves.get(mint);
    if (c) total += Number(h.tokens) * priceOf(c) * 0.987;
  }
  return total;
}

function pendingCount(side: string): number {
  let n = 0;
  for (const p of pending.values()) if (p.side === side) n += 1;
  return n;
}

function decide(batch: any): any[] {
  const slot = Number(batch.slot);
  const orders: any[] = [];
  const room = () => orders.length < caps.max_orders_per_batch;

  // Exits first: freeing a slot matters more than opening a new coin.
  for (const [mint, h] of held) {
    if (!room()) break;
    if (h.tokens <= 0n || h.cost <= 0) continue;
    if ([...pending.values()].some((p) => p.mint === mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const value = Number(h.tokens) * priceOf(c) * 0.987; // net of sell-side fees, roughly
    const pnl = value / h.cost - 1;
    if (pnl > h.best) h.best = pnl;
    const heldSlots = slot - h.since;
    const stale = c.lastTradeSlot > 0 && slot - c.lastTradeSlot > STALE_SLOTS;
    const trailHit = h.best >= TRAIL_ARM && pnl <= h.best - TRAIL_GIVEBACK;
    if (pnl >= TAKE_PROFIT || pnl <= STOP_LOSS || trailHit || heldSlots >= MAX_HOLD_SLOTS || stale) {
      orderSeq += 1;
      const id = `x${orderSeq}`;
      orders.push({
        side: "sell", client_id: id, mint,
        token_amount: h.tokens.toString(), max_slippage_bps: SLIPPAGE_BPS,
      });
      pending.set(id, { side: "sell", mint, slot });
    }
  }

  // Entries: rank this batch's touched coins by net inflow, best first, so a
  // busy slot spends its few position slots on the strongest tapes.
  const touched: string[] = [];
  const touchedSet = new Set<string>();
  for (const e of batch.events ?? []) {
    const mint = String(e.mint);
    if (!touchedSet.has(mint)) {
      touchedSet.add(mint);
      touched.push(mint);
    }
  }
  type Cand = { mint: string; score: number; stake: number };
  const cands: Cand[] = [];
  const equity = equityEstimate();
  const probing = equity < EQUITY_FLOOR;
  // Guardrail pace: the bar needs round trips on 20 coins. A 24h window is
  // roughly 400k slots; if strict entries are behind that pace, minimum-size
  // probes on merely-decent tapes fill the gap instead of failing the bar.
  const elapsed = startSlot >= 0 ? slot - startSlot : 0;
  const doneOrHeld = roundTripped.size + held.size + pendingCount("buy");
  const paceNeeded = elapsed > 320_000 ? 22 : elapsed > 240_000 ? 16 : elapsed > 120_000 ? 8 : 0;
  const behindPace = doneOrHeld < paceNeeded;
  for (const mint of touched) {
    if (everBought.has(mint) || held.has(mint)) continue;
    if ([...pending.values()].some((p) => p.mint === mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.created < 0 || c.creatorSold) continue;
    const age = slot - c.created;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (c.realQuote < MIN_REAL_QUOTE) continue;
    if (slot - c.lastTradeSlot > QUIET_SLOTS) continue;
    const cap = Math.floor((c.realQuote * caps.max_order_bps_of_real_reserve) / 10_000);
    const stake = Math.min(probing ? PROBE_STAKE : STAKE, cap);
    if (stake < MIN_STAKE) continue;
    let buySol = 0;
    let sellSol = 0;
    let trades = 0;
    const buyers = new Set<string>();
    let firstPrice = 0;
    let peakPrice = 0;
    for (const t of c.tape) {
      if (t.slot < slot - TAPE_SLOTS) continue;
      trades += 1;
      if (t.price > 0) {
        if (firstPrice === 0) firstPrice = t.price;
        if (t.price > peakPrice) peakPrice = t.price;
      }
      if (t.slot < slot - RECENT_SLOTS) continue;
      if (t.buy) {
        buySol += t.sol;
        if (t.user) buyers.add(t.user);
      } else {
        sellSol += t.sol;
      }
    }
    const net = buySol - sellSol;
    const now = priceOf(c);
    if (firstPrice <= 0 || peakPrice <= 0 || now <= 0) continue;
    const dip = now / peakPrice;
    const strict =
      age >= STRICT_AGE_SLOTS && trades >= MIN_TRADES && buyers.size >= MIN_BUYERS &&
      net >= MIN_NET_INFLOW && buySol + sellSol > 0 &&
      buySol / (buySol + sellSol) >= MIN_BUY_SHARE &&
      peakPrice / firstPrice >= MIN_RUN && dip >= DIP_LOW && dip <= DIP_HIGH;
    if (strict) {
      cands.push({ mint, score: net * Math.min(buyers.size, 20), stake });
      continue;
    }
    // Probe: only when behind guardrail pace, only minimum size, and still
    // needs a real dip with buyers returning. Score is tiny so strict
    // entries always take position slots first.
    const probeOk =
      behindPace && trades >= 10 && buyers.size >= 3 && net > 0 &&
      buySol + sellSol > 0 && buySol / (buySol + sellSol) >= 0.55 &&
      peakPrice / firstPrice >= 1.35 && dip >= 0.40 && dip <= 0.88;
    if (probeOk) {
      const probeStake = Math.min(PROBE_STAKE, cap);
      if (probeStake >= MIN_STAKE) {
        cands.push({ mint, score: net * 0.001, stake: probeStake });
      }
    }
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let openSlots = caps.max_open_positions - held.size - pendingCount("buy");
  let free = cash - pendingCount("buy") * (STAKE + txFee);
  for (const cand of cands) {
    if (!room() || openSlots <= 0) break;
    if (entries >= MAX_ENTRIES) break;
    if (probing && roundTripped.size + held.size >= GUARDRAIL_COINS) break;
    if (free < cand.stake + txFee) continue;
    orderSeq += 1;
    const id = `b${orderSeq}`;
    orders.push({
      side: "buy", client_id: id, mint: cand.mint,
      quote_lamports: String(cand.stake), max_slippage_bps: SLIPPAGE_BPS,
    });
    pending.set(id, { side: "buy", mint: cand.mint, slot });
    everBought.add(cand.mint);
    entries += 1;
    openSlots -= 1;
    free -= cand.stake + txFee;
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let cut = buffer.indexOf("\n");
  while (cut >= 0) {
    const line = buffer.slice(0, cut);
    buffer = buffer.slice(cut + 1);
    cut = buffer.indexOf("\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      caps = msg.caps;
      cash = Number(msg.capital.lamports);
      txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
    } else if (msg.type === "batch") {
      applyBatch(msg);
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
