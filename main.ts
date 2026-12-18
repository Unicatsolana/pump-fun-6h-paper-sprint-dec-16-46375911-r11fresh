// Concentrated confirmed-flow compounding bot for pumpfun-replay (agent-fun/replay/v2).
//
// Structure, in one line: far fewer, far larger positions than a spray bot.
// Capital only goes into mints whose recent authored flow is already confirmed
// (net buy pressure from many distinct buyers, price rising, real reserve deep
// enough that the 1%-of-reserve order cap still allows real size), size
// compounds with equity, winners get pyramided in chunks, and exits are
// chunked sells on trailing stop / flow reversal. Breadth is kept only at the
// level the guardrail needs: at least 20 round trips of at least 0.01 SOL,
// secured early with small probes, then concentration takes over.
//
// Deterministic: no clock, no randomness, no network. Every decision is a pure
// function of the hello/batch stream, so two executions emit identical orders.

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface MintState {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  lastTradeSlot: number;
  // Bonding-curve state from the latest event/mark (SOL-denominated floats).
  virtualSol: number;
  virtualToken: number; // token base units as float (only ratios matter)
  realSol: number;
  price: number; // virtualSol / virtualToken, SOL per token base unit
  complete: boolean;
  // Decayed flow aggregates (half-life FLOW_HALF_LIFE slots).
  flowSlot: number; // slot the decayed aggregates were last updated to
  buySol: number;
  sellSol: number;
  buyCount: number;
  sellCount: number;
  buyers: Map<string, number>; // user -> last buy slot (pruned lazily)
  lastBigSellSlot: number;
  creatorSold: boolean;
  // Sparse price checkpoints for momentum: [slot, price], ascending.
  checkpoints: Array<[number, number]>;
  peakPrice: number;
}

interface PositionState {
  mint: string;
  tokenAmount: bigint;
  costLamports: bigint;
  entrySlot: number;
  peakPrice: number;
  adds: number;
  lastAddSlot: number;
  partialTaken: number; // how many profit-taking tranches already sold
  exiting: boolean;
}

const LAMPORTS_PER_SOL = 1_000_000_000;
const FLOW_HALF_LIFE = 90; // slots; ~36s at 400ms/slot
const CHECKPOINT_GAP = 25; // slots between price checkpoints per mint
const MAX_CHECKPOINTS = 40;
const STALE_SLOTS = 6000; // forget unheld mints idle this long
const MAX_TRACKED_MINTS = 4000;

// Concentration shape.
const MAX_CONCURRENT = 3; // concentrated book, well under the cap of 5
const TARGET_EXPOSURE = 0.88; // fraction of equity deployed at most
const TOP_POSITION_SHARE = 0.5; // best mint may take half of equity
const SECOND_POSITION_SHARE = 0.3;
const THIRD_POSITION_SHARE = 0.18;
const PROBE_SHARE = 0.06; // first entry into a mint, before pyramiding
const MIN_REAL_SOL = 7; // below this the 1% order cap makes size meaningless
const MIN_ORDER_SOL = 0.02; // guardrail round trip is 0.01 SOL; stay above it
const CHUNK_RESERVE_BPS = 92; // chunk = 0.92% of real reserve (cap is 100bps)
const MAX_CHUNKS_PER_MINT_BATCH = 6;
const BUY_SLIPPAGE_BPS = 1400;
const SELL_SLIPPAGE_BPS = 1800;

// Entry confirmation thresholds (confirmed flow, not anticipation).
const MIN_DISTINCT_BUYERS = 6;
const MIN_BUY_DOMINANCE = 0.68; // buySol / (buySol + sellSol), decayed
const MIN_NET_FLOW_SOL = 1.2; // decayed net buy flow
const MIN_MOMENTUM = 0.04; // price up at least 4% over the lookback
const MAX_MOMENTUM = 2.2; // already up 220% in lookback: too extended to chase
const MOMENTUM_LOOKBACK = 300; // slots

// Exit shape.
const HARD_STOP = -0.26; // vs average entry price
const TRAIL_ARM = 0.35; // trailing stop arms after +35% from entry
const TRAIL_GIVEBACK = 0.2; // sell when price falls 20% below position peak
const TIME_STOP_SLOTS = 2600; // no progress for this long: free the slot
const PROFIT_TRANCHES: Array<[number, number]> = [
  [0.9, 0.3], // at +90%, sell 30% of the position
  [2.0, 0.3], // at +200%, sell another 30%
  [4.0, 0.25], // at +400%, sell another 25%; the rest rides the trail
];

// Breadth guardrail: >= 20 round trips >= 0.01 SOL, drawdown <= 50%.
const GUARDRAIL_ROUND_TRIPS = 20;
const BREADTH_DEADLINE_SLOTS = 16000; // secure breadth well inside any window
const DRAWDOWN_BRAKE = 0.32; // past this drawdown, halve new size
const DRAWDOWN_HALT = 0.42; // past this, only breadth-minimum probes

let capitalLamports = 10 * LAMPORTS_PER_SOL;
let maxOpenPositions = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let startSlot = -1;
let orderCounter = 0;

const mints = new Map<string, MintState>();
const positions = new Map<string, PositionState>();
const pending = new Map<string, { mint: string; side: string; slot: number }>();
const roundTripMints = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const soldMints = new Set<string>(); // mints with any filled sell
let peakEquitySol = 10;
let cashSol = 10;

function solOf(lamports: string): number {
  return Number(BigInt(lamports)) / LAMPORTS_PER_SOL;
}

function lamportsOf(sol: number): bigint {
  return BigInt(Math.floor(sol * LAMPORTS_PER_SOL));
}

function decayFactor(fromSlot: number, toSlot: number): number {
  if (toSlot <= fromSlot) return 1;
  return Math.pow(0.5, (toSlot - fromSlot) / FLOW_HALF_LIFE);
}

function getMint(mint: string, slot: number): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint,
      firstSlot: slot,
      lastSlot: slot,
      lastTradeSlot: slot,
      virtualSol: 0,
      virtualToken: 0,
      realSol: 0,
      price: 0,
      complete: false,
      flowSlot: slot,
      buySol: 0,
      sellSol: 0,
      buyCount: 0,
      sellCount: 0,
      buyers: new Map(),
      lastBigSellSlot: -1,
      creatorSold: false,
      checkpoints: [],
      peakPrice: 0,
    };
    mints.set(mint, m);
  }
  return m;
}

function decayFlow(m: MintState, slot: number): void {
  const f = decayFactor(m.flowSlot, slot);
  if (f < 1) {
    m.buySol *= f;
    m.sellSol *= f;
    m.buyCount *= f;
    m.sellCount *= f;
    m.flowSlot = slot;
  }
}

function notePrice(m: MintState, slot: number): void {
  if (m.virtualSol > 0 && m.virtualToken > 0) {
    m.price = m.virtualSol / m.virtualToken;
    if (m.price > m.peakPrice) m.peakPrice = m.price;
    const last = m.checkpoints[m.checkpoints.length - 1];
    if (!last || slot - last[0] >= CHECKPOINT_GAP) {
      m.checkpoints.push([slot, m.price]);
      if (m.checkpoints.length > MAX_CHECKPOINTS) m.checkpoints.shift();
    }
  }
}

function momentum(m: MintState, slot: number): number {
  // Price change vs the checkpoint closest to MOMENTUM_LOOKBACK slots ago.
  if (m.price <= 0 || m.checkpoints.length === 0) return 0;
  const target = slot - MOMENTUM_LOOKBACK;
  let base = m.checkpoints[0];
  for (const cp of m.checkpoints) {
    if (cp[0] <= target) base = cp;
    else break;
  }
  if (base[1] <= 0) return 0;
  return m.price / base[1] - 1;
}

function distinctRecentBuyers(m: MintState, slot: number): number {
  let n = 0;
  for (const [user, s] of m.buyers) {
    if (slot - s <= FLOW_HALF_LIFE * 4) n++;
    else m.buyers.delete(user);
  }
  return n;
}

function handleEvent(ev: any, slot: number): void {
  if (!ev || typeof ev.mint !== "string") return;
  const m = getMint(ev.mint, slot);
  m.lastSlot = slot;
  if (ev.event === "CreateEvent") {
    m.virtualSol = solOf(ev.virtual_sol_reserves ?? "0");
    m.virtualToken = Number(BigInt(ev.virtual_token_reserves ?? "0"));
    m.realSol = 0;
    notePrice(m, slot);
    return;
  }
  if (ev.event === "CompleteEvent") {
    m.complete = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  m.lastTradeSlot = slot;
  m.virtualSol = solOf(ev.virtual_sol_reserves ?? "0");
  m.virtualToken = Number(BigInt(ev.virtual_token_reserves ?? "0"));
  m.realSol = solOf(ev.real_sol_reserves ?? "0");
  decayFlow(m, slot);
  const amount = solOf(ev.sol_amount ?? "0");
  if (ev.is_buy) {
    m.buySol += amount;
    m.buyCount += 1;
    if (typeof ev.user === "string") m.buyers.set(ev.user, slot);
  } else {
    m.sellSol += amount;
    m.sellCount += 1;
    if (amount >= Math.max(1.5, m.realSol * 0.04)) m.lastBigSellSlot = slot;
    if (ev.user && ev.creator && ev.user === ev.creator) m.creatorSold = true;
  }
  notePrice(m, slot);
}

function handleMark(mark: any, slot: number): void {
  if (!mark || typeof mark.mint !== "string") return;
  const m = getMint(mark.mint, slot);
  m.lastSlot = slot;
  m.virtualSol = solOf(mark.virtual_quote_reserves ?? "0");
  m.virtualToken = Number(BigInt(mark.virtual_token_reserves ?? "0"));
  m.realSol = solOf(mark.real_quote_reserves ?? "0");
  notePrice(m, slot);
}

function handleFills(fills: any[], slot: number): void {
  for (const f of fills) {
    pending.delete(f.client_id);
    if (f.status !== "filled") continue;
    if (f.side === "buy" && solOf(f.quote_lamports ?? "0") >= 0.01) {
      roundTripMints.add(f.mint);
    }
    if (f.side === "sell") soldMints.add(f.mint);
    void slot;
  }
}

function syncAccount(account: any, slot: number): void {
  cashSol = solOf(account?.cash_lamports ?? "0");
  const seen = new Set<string>();
  for (const p of account?.positions ?? []) {
    seen.add(p.mint);
    const existing = positions.get(p.mint);
    if (existing) {
      existing.tokenAmount = BigInt(p.token_amount);
      existing.costLamports = BigInt(p.cost_lamports);
    } else {
      positions.set(p.mint, {
        mint: p.mint,
        tokenAmount: BigInt(p.token_amount),
        costLamports: BigInt(p.cost_lamports),
        entrySlot: slot,
        peakPrice: mints.get(p.mint)?.price ?? 0,
        adds: 0,
        lastAddSlot: slot,
        partialTaken: 0,
        exiting: false,
      });
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint)) positions.delete(mint);
  }
}

function positionValueSol(pos: PositionState): number {
  const m = mints.get(pos.mint);
  if (!m || m.price <= 0) return Number(pos.costLamports) / LAMPORTS_PER_SOL;
  return Number(pos.tokenAmount) * m.price;
}

function equitySol(): number {
  let total = cashSol;
  for (const pos of positions.values()) total += positionValueSol(pos);
  return total;
}

function pendingFor(mint: string, side: string): number {
  let n = 0;
  for (const p of pending.values()) if (p.mint === mint && p.side === side) n++;
  return n;
}

function nextClientId(tag: string): string {
  orderCounter += 1;
  return `c${tag}-${orderCounter}`;
}

// ---- scoring: confirmed flow only -------------------------------------------

interface Candidate {
  mint: string;
  score: number;
  realSol: number;
  netFlow: number;
  dominance: number;
  buyers: number;
  momentum: number;
}

function scoreMint(m: MintState, slot: number, relaxed: boolean): Candidate | null {
  if (m.complete || m.price <= 0) return null;
  if (m.realSol < (relaxed ? 3.5 : MIN_REAL_SOL)) return null;
  if (slot - m.lastTradeSlot > 120) return null; // flow must be live now
  decayFlow(m, slot);
  const gross = m.buySol + m.sellSol;
  if (gross <= 0) return null;
  const dominance = m.buySol / gross;
  const netFlow = m.buySol - m.sellSol;
  const buyers = distinctRecentBuyers(m, slot);
  const mom = momentum(m, slot);
  if (dominance < (relaxed ? 0.58 : MIN_BUY_DOMINANCE)) return null;
  if (netFlow < (relaxed ? 0.45 : MIN_NET_FLOW_SOL)) return null;
  if (buyers < (relaxed ? 3 : MIN_DISTINCT_BUYERS)) return null;
  if (mom < (relaxed ? 0 : MIN_MOMENTUM) || mom > MAX_MOMENTUM) return null;
  if (m.creatorSold) return null;
  if (slot - m.lastBigSellSlot < 60) return null; // someone big just left
  // Score favours deep reserves (size can actually be deployed under the
  // 1%-of-reserve cap), strong net flow relative to reserve, many buyers.
  const flowRatio = netFlow / Math.max(m.realSol, 1);
  const score =
    Math.log10(1 + m.realSol) * 2.2 +
    Math.min(flowRatio, 0.6) * 6 +
    Math.min(buyers, 40) * 0.06 +
    Math.min(mom, 1.2) * 1.4 +
    dominance * 1.5;
  return { mint: m.mint, score, realSol: m.realSol, netFlow, dominance, buyers, momentum: mom };
}

function rankedCandidates(slot: number, relaxed: boolean): Candidate[] {
  const out: Candidate[] = [];
  for (const m of mints.values()) {
    if (positions.has(m.mint)) continue;
    const c = scoreMint(m, slot, relaxed);
    if (c) out.push(c);
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

// ---- order construction ------------------------------------------------------

function chunkCapSol(m: MintState): number {
  // Largest single order the harness accepts: maxOrderBps of real reserve.
  const cap = (m.realSol * Math.min(CHUNK_RESERVE_BPS, maxOrderBps)) / 10000;
  return cap;
}

function emitBuys(
  orders: Order[],
  m: MintState,
  targetSol: number,
  slot: number,
  budget: { left: number },
): number {
  // Deploy targetSol as chunks under the per-order reserve cap. Chunking is
  // what lets a concentrated position reach compounding size at all: one
  // order may only take 1% of the mint's real reserve.
  const cap = chunkCapSol(m);
  if (cap < MIN_ORDER_SOL) return 0;
  let remaining = Math.min(targetSol, cashSol * 0.97);
  let spent = 0;
  let chunks = 0;
  while (
    remaining >= MIN_ORDER_SOL &&
    chunks < MAX_CHUNKS_PER_MINT_BATCH &&
    orders.length < Math.min(maxOrdersPerBatch, budget.left)
  ) {
    const size = Math.min(cap, remaining);
    if (size < MIN_ORDER_SOL) break;
    const id = nextClientId("b");
    orders.push({
      side: "buy",
      client_id: id,
      mint: m.mint,
      quote_lamports: lamportsOf(size).toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { mint: m.mint, side: "buy", slot });
    spent += size;
    remaining -= size;
    chunks++;
  }
  cashSol -= spent; // local estimate until the next account snapshot
  return spent;
}

function emitSell(
  orders: Order[],
  pos: PositionState,
  fraction: number,
  slot: number,
  budget: { left: number },
): void {
  const m = mints.get(pos.mint);
  if (!m || m.price <= 0 || pos.tokenAmount <= 0n) return;
  const wantTokens = (pos.tokenAmount * BigInt(Math.floor(fraction * 10000))) / 10000n;
  if (wantTokens <= 0n) return;
  const capSol = Math.max(chunkCapSol(m), MIN_ORDER_SOL);
  const capTokens = BigInt(Math.floor(capSol / m.price));
  let remaining = wantTokens;
  let chunks = 0;
  while (
    remaining > 0n &&
    chunks < MAX_CHUNKS_PER_MINT_BATCH &&
    orders.length < Math.min(maxOrdersPerBatch, budget.left)
  ) {
    const size = remaining < capTokens ? remaining : capTokens;
    if (size <= 0n) break;
    const id = nextClientId("s");
    orders.push({
      side: "sell",
      client_id: id,
      mint: pos.mint,
      token_amount: size.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pending.set(id, { mint: pos.mint, side: "sell", slot });
    remaining -= size;
    chunks++;
  }
}

// ---- exits -------------------------------------------------------------------

function exitReason(pos: PositionState, slot: number): { fraction: number; full: boolean } | null {
  const m = mints.get(pos.mint);
  if (!m || m.price <= 0) return null;
  if (pos.peakPrice <= 0 || m.price > pos.peakPrice) pos.peakPrice = m.price;
  const costSol = Number(pos.costLamports) / LAMPORTS_PER_SOL;
  const valueSol = positionValueSol(pos);
  const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
  decayFlow(m, slot);
  const gross = m.buySol + m.sellSol;
  const dominance = gross > 0 ? m.buySol / gross : 0.5;

  if (m.complete) return { fraction: 1, full: true };
  if (pnl <= HARD_STOP) return { fraction: 1, full: true };
  // Flow flipped hard against us while we hold size: leave first, ask later.
  if (dominance < 0.34 && m.sellSol > Math.max(1.2, m.realSol * 0.05)) {
    return { fraction: 1, full: true };
  }
  if (slot - m.lastBigSellSlot < 30 && pnl < 0.15) return { fraction: 1, full: true };
  // Trailing stop on the runner.
  if (pnl >= TRAIL_ARM && pos.peakPrice > 0 && m.price <= pos.peakPrice * (1 - TRAIL_GIVEBACK)) {
    return { fraction: 1, full: true };
  }
  // Dead position: flow gone, price flat, slot is worth more elsewhere.
  if (slot - pos.entrySlot > TIME_STOP_SLOTS && pnl < 0.12 && dominance < 0.55) {
    return { fraction: 1, full: true };
  }
  // Profit tranches: bank part of a big move, keep the rest compounding.
  const tranche = PROFIT_TRANCHES[pos.partialTaken];
  if (tranche && pnl >= tranche[0]) {
    pos.partialTaken += 1;
    return { fraction: tranche[1], full: false };
  }
  return null;
}

// ---- main decision -----------------------------------------------------------

function decide(slot: number): Order[] {
  const orders: Order[] = [];
  const budget = { left: maxOrdersPerBatch };
  for (const [id, p] of pending) {
    if (slot - p.slot > 30) pending.delete(id); // fill never arrived; unblock
  }
  const equity = equitySol();
  if (equity > peakEquitySol) peakEquitySol = equity;
  const drawdown = peakEquitySol > 0 ? 1 - equity / peakEquitySol : 0;
  const sizeScale = drawdown >= DRAWDOWN_HALT ? 0 : drawdown >= DRAWDOWN_BRAKE ? 0.5 : 1;

  // 1) Exits first: freeing cash and slots beats any new entry.
  const held = [...positions.values()].sort((a, b) => (a.mint < b.mint ? -1 : 1));
  for (const pos of held) {
    if (pendingFor(pos.mint, "sell") > 0) continue;
    const exit = exitReason(pos, slot);
    if (exit) {
      if (exit.full) pos.exiting = true;
      emitSell(orders, pos, exit.fraction, slot, budget);
    }
  }

  // 2) Pyramid into held winners whose flow is still confirmed. This is the
  // compounding engine: equity that grew gets redeployed into the same mint
  // while authored flow keeps arriving, in reserve-capped chunks.
  const shares = [TOP_POSITION_SHARE, SECOND_POSITION_SHARE, THIRD_POSITION_SHARE];
  const byValue = held
    .filter((p) => !p.exiting)
    .sort((a, b) => positionValueSol(b) - positionValueSol(a) || (a.mint < b.mint ? -1 : 1));
  byValue.forEach((pos, rank) => {
    if (sizeScale === 0) return;
    if (slot - pos.lastAddSlot < 40) return;
    if (pendingFor(pos.mint, "buy") > 0) return;
    const m = mints.get(pos.mint);
    if (!m) return;
    const stillConfirmed = scoreMint({ ...m }, slot, false) !== null || heldFlowOk(m, slot);
    if (!stillConfirmed) return;
    const target = equity * (shares[rank] ?? THIRD_POSITION_SHARE) * sizeScale;
    const current = positionValueSol(pos);
    if (current >= target * 0.92) return;
    const deployed = equity - cashSol;
    const room = equity * TARGET_EXPOSURE - deployed;
    const add = Math.min(target - current, room);
    if (add < Math.max(MIN_ORDER_SOL * 2, equity * 0.015)) return;
    if (emitBuys(orders, m, add, slot, budget) > 0) {
      pos.adds += 1;
      pos.lastAddSlot = slot;
    }
  });

  // 3) New concentrated entries: at most MAX_CONCURRENT positions, best
  // confirmed flow first, probe size first and pyramid from there.
  const openCount = [...positions.values()].filter((p) => !p.exiting).length;
  const slotsFree = Math.min(MAX_CONCURRENT, maxOpenPositions) - openCount;
  const roundTrips = [...roundTripMints].filter((mint) => soldMints.has(mint)).length;
  const breadthUrgent =
    roundTrips + positions.size < GUARDRAIL_ROUND_TRIPS &&
    startSlot >= 0 &&
    slot - startSlot > BREADTH_DEADLINE_SLOTS;
  if (slotsFree > 0 && orders.length < maxOrdersPerBatch) {
    const candidates = rankedCandidates(slot, breadthUrgent);
    let opened = 0;
    for (const c of candidates) {
      if (opened >= slotsFree) break;
      if (pendingFor(c.mint, "buy") > 0) continue;
      const m = mints.get(c.mint);
      if (!m) continue;
      const deployed = equity - cashSol;
      const room = equity * TARGET_EXPOSURE - deployed;
      if (room < MIN_ORDER_SOL) break;
      let probe: number;
      if (breadthUrgent && sizeScale === 0) {
        probe = MIN_ORDER_SOL * 1.5; // guardrail minimum even in a drawdown
      } else if (sizeScale === 0) {
        break;
      } else {
        probe = Math.max(equity * PROBE_SHARE * sizeScale, MIN_ORDER_SOL * 2);
      }
      const size = Math.min(probe, room);
      if (emitBuys(orders, m, size, slot, budget) > 0) opened++;
    }
  }
  return orders;
}

function heldFlowOk(m: MintState, slot: number): boolean {
  // A held mint need not re-pass the full entry bar to earn an add; flow must
  // still be buy-dominant and live, price not collapsing from its peak.
  if (m.complete || m.price <= 0) return false;
  if (slot - m.lastTradeSlot > 120) return false;
  decayFlow(m, slot);
  const gross = m.buySol + m.sellSol;
  if (gross <= 0) return false;
  if (m.buySol / gross < 0.58) return false;
  if (m.buySol - m.sellSol < 0.5) return false;
  if (m.peakPrice > 0 && m.price < m.peakPrice * 0.82) return false;
  return true;
}

function prune(slot: number): void {
  if (mints.size <= MAX_TRACKED_MINTS) {
    // Still drop long-dead unheld mints occasionally to bound memory.
    if (slot % 500 !== 0) return;
  }
  for (const [mint, m] of mints) {
    if (positions.has(mint)) continue;
    if (slot - m.lastSlot > STALE_SLOTS) mints.delete(mint);
  }
  if (mints.size > MAX_TRACKED_MINTS) {
    const sorted = [...mints.values()]
      .filter((m) => !positions.has(m.mint))
      .sort((a, b) => a.lastSlot - b.lastSlot);
    for (const m of sorted) {
      if (mints.size <= MAX_TRACKED_MINTS) break;
      mints.delete(m.mint);
    }
  }
}

// ---- protocol loop: hello / batch / done in, one reply per batch out --------

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line.length > 0) handleLine(line);
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  const line = buffer.trim();
  if (line.length > 0) handleLine(line);
});

function handleLine(line: string): void {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    capitalLamports = Number(BigInt(msg.capital?.lamports ?? "10000000000"));
    cashSol = capitalLamports / LAMPORTS_PER_SOL;
    peakEquitySol = cashSol;
    maxOpenPositions = msg.caps?.max_open_positions ?? maxOpenPositions;
    maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? maxOrderBps;
    maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;
  const slot: number = msg.slot ?? 0;
  if (startSlot < 0) startSlot = slot;
  for (const ev of msg.events ?? []) handleEvent(ev, slot);
  for (const mark of msg.marks ?? []) handleMark(mark, slot);
  handleFills(msg.fills ?? [], slot);
  syncAccount(msg.account, slot);
  prune(slot);
  const orders = decide(slot);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
}
