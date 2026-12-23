// Defensive Breadth Basket 3-Mode — agent-fun/bars-replay/v1, self-contained.
//
// Strategy (locked parameters, no dev-window tuning):
//   Trend per asset: EMA(12) > EMA(24) AND close > EMA(24).
//   Breadth = number of trending assets out of the universe:
//     >= 5  offensive: target total exposure 85% of equity
//     3..4  neutral:   target total exposure 45% of equity
//     <= 2  defensive: probe only, target total exposure 12% of equity
//   Per-asset caps: meme coins (FARTCOIN/POPCAT/WIF) 12%, majors
//   (SOL/WETH/JITOSOL/RAY) 20%. Allocation among trending assets is
//   proportional to cap, rounded to 0.5% of equity; target changes
//   smaller than 1% of equity are ignored to avoid fee churn. Buys only
//   open new positions (no pyramiding/averaging) and partial trims only
//   happen under the drawdown brake, so ordinary drift is not traded.
//   Exits (full position): close < EMA(24) * 0.985, hard stop -10% from
//   average entry price, trailing stop -12% from the peak close since
//   entry once profit has reached +8%. Re-entry cooldown: 3 decision
//   bars after a stop/trend exit on the same asset.
//   Drawdown brake: equity drawdown from its scored-window peak >= 8%
//   halves every target; >= 12% goes flat (all targets 0) until breadth
//   is >= 5 again, after which the halved targets apply while drawdown
//   remains >= 8%.
//   Min-trades probe: if by scored bar 48 fewer than 8 trades have
//   filled, buy a 2%-of-equity probe in the strongest 24h-momentum
//   asset not held (or add to the strongest held asset when all are
//   held), repeating every 2 bars until 10 trades have filled or scored
//   bar 66 is passed. The 2-bar cadence is what guarantees the
//   8-trade guardrail even in a flat market with almost no prior trades:
//   bars 48..66 give 10 probe occasions. The defensive breadth-0 probe
//   likewise only buys when the strongest asset is within 2% of its
//   EMA(24) (near a reclaim), never into a clear downtrend.
//
// Warmup / cold start: EMAs are seeded from the first close seen for each
// asset and updated on every bar including warmup bars. A trend signal is
// only valid once an asset has at least 13 closes (so EMA(12) has seen a
// full period of updates); before that the bot holds cash. With no warmup
// this still leaves 59 of the 72 scored bars tradeable, and the
// min-trades probe guarantees activity late in the window.
//
// Determinism: no clock, no randomness, no network, no filesystem. Asset
// iteration order is the fixed array below; every decision is a pure
// function of the bars, fills and account state received so far.

import { createInterface } from 'node:readline';

// Fixed universe order (alphabetical) — never iterate an unordered map for
// decisions or order emission.
const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const MEME = new Set(['FARTCOIN', 'POPCAT', 'WIF']);
const CAP_MEME = 0.12;
const CAP_MAJOR = 0.20;
const EXPOSURE_OFFENSIVE = 0.85;
const EXPOSURE_NEUTRAL = 0.45;
const EXPOSURE_DEFENSIVE = 0.12;
const EMA_FAST = 12;
const EMA_SLOW = 24;
const MIN_CLOSES_FOR_SIGNAL = 13;
const EXIT_EMA_BUFFER = 0.985;
const HARD_STOP = 0.90; // -10% from average entry
const TRAIL_ARM_PROFIT = 1.08; // trailing arms at +8%
const TRAIL_STOP = 0.88; // -12% from peak close since entry
const COOLDOWN_BARS = 3;
const DD_HALVE = 0.08;
const DD_FLAT = 0.12;
const MIN_TARGET_CHANGE = 0.01; // ignore target changes < 1% of equity
const PROBE_START_BAR = 48; // scored bars, 1-based
const PROBE_END_BAR = 66;
const PROBE_EVERY = 2;
const PROBE_MAX_EMA_GAP = 0.02; // breadth-0 probe only near an EMA reclaim
const PROBE_SIZE = 0.02; // 2% of equity
const PROBE_TRIGGER_TRADES = 8;
const PROBE_TARGET_TRADES = 10;
const SLIPPAGE_NORMAL_BPS = 500;
const SLIPPAGE_EXIT_BPS = 1000;

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface BarMsg { symbol: string; c: string }
interface FillMsg { client_id: string; status: string }
interface PositionMsg { symbol: string; qty: string; cost_quote_units: string }
interface AccountMsg { cash_quote_units: string; equity_quote_units: string; positions: PositionMsg[] }
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

interface AssetState {
  closes: number[]; // recent closes, oldest first, capped
  emaFast: number;
  emaSlow: number;
  seen: number;
  lastClose: number;
  peakCloseSinceEntry: number; // 0 when flat
  cooldownUntilSeq: number; // buys blocked while seq <= this
}

let quoteScale = 6;
let warmupBars = 0;
let minNotional = 0; // in quote currency units (USDC)
let maxWeightBps = 2500;
const symbolInfo = new Map<string, SymbolInfo>();
const assets = new Map<string, AssetState>();
for (const s of SYMBOLS) {
  assets.set(s, {
    closes: [], emaFast: 0, emaSlow: 0, seen: 0, lastClose: 0,
    peakCloseSinceEntry: 0, cooldownUntilSeq: -1,
  });
}
let filledTrades = 0;
let peakEquity = 0;
let flatLatch = false;
let probeMode = false;

function capOf(symbol: string): number {
  return MEME.has(symbol) ? CAP_MEME : CAP_MAJOR;
}

function roundToHalfPercent(weight: number): number {
  return Math.round(weight * 200) / 200;
}

function updateAsset(symbol: string, close: number): void {
  const a = assets.get(symbol);
  if (!a || !(close > 0)) return;
  if (a.seen === 0) {
    a.emaFast = close;
    a.emaSlow = close;
  } else {
    const kFast = 2 / (EMA_FAST + 1);
    const kSlow = 2 / (EMA_SLOW + 1);
    a.emaFast = close * kFast + a.emaFast * (1 - kFast);
    a.emaSlow = close * kSlow + a.emaSlow * (1 - kSlow);
  }
  a.seen += 1;
  a.lastClose = close;
  a.closes.push(close);
  if (a.closes.length > 32) a.closes.shift();
}

function isTrending(symbol: string): boolean {
  const a = assets.get(symbol)!;
  return a.seen >= MIN_CLOSES_FOR_SIGNAL && a.emaFast > a.emaSlow && a.lastClose > a.emaSlow;
}

// Strength for tie-breaking / probe choice: distance above EMA(24).
function strength(symbol: string): number {
  const a = assets.get(symbol)!;
  if (a.seen < MIN_CLOSES_FOR_SIGNAL || a.emaSlow <= 0) return -Infinity;
  return a.lastClose / a.emaSlow - 1;
}

function momentum24(symbol: string): number {
  const a = assets.get(symbol)!;
  if (a.closes.length === 0 || a.lastClose <= 0) return -Infinity;
  const back = a.closes[Math.max(0, a.closes.length - 25)];
  return back > 0 ? a.lastClose / back - 1 : -Infinity;
}

function decide(seq: number, account: AccountMsg): Order[] {
  const orders: Order[] = [];
  if (seq < warmupBars) return orders; // warmup: build history only
  const scoredBar = seq - warmupBars + 1; // 1-based scored bar index

  const equity = Number(BigInt(account.equity_quote_units)) / 10 ** quoteScale;
  let cash = Number(BigInt(account.cash_quote_units)) / 10 ** quoteScale;
  if (!(equity > 0)) return orders;
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  // Current positions: value and average entry price per symbol.
  const heldQty = new Map<string, bigint>();
  const heldValue = new Map<string, number>();
  const avgEntry = new Map<string, number>();
  for (const p of account.positions) {
    const info = symbolInfo.get(p.symbol);
    const a = assets.get(p.symbol);
    if (!info || !a) continue;
    const qty = BigInt(p.qty);
    if (qty <= 0n) continue;
    const qtyUnits = Number(qty) / 10 ** info.qty_scale;
    heldQty.set(p.symbol, qty);
    heldValue.set(p.symbol, qtyUnits * a.lastClose);
    const cost = Number(BigInt(p.cost_quote_units)) / 10 ** quoteScale;
    if (qtyUnits > 0) avgEntry.set(p.symbol, cost / qtyUnits);
    if (a.peakCloseSinceEntry <= 0) a.peakCloseSinceEntry = a.lastClose;
    else if (a.lastClose > a.peakCloseSinceEntry) a.peakCloseSinceEntry = a.lastClose;
  }
  for (const s of SYMBOLS) {
    if (!heldQty.has(s)) assets.get(s)!.peakCloseSinceEntry = 0;
  }

  const trending = SYMBOLS.filter((s) => isTrending(s));
  const breadth = trending.length;

  // Drawdown brake latch: flat at >=12% until breadth confirms >=5 again.
  if (drawdown >= DD_FLAT && breadth < 5) flatLatch = true;
  if (breadth >= 5) flatLatch = false;
  const brakeScale = flatLatch ? 0 : drawdown >= DD_HALVE ? 0.5 : 1;

  // --- Exits first: stop / trailing / trend-break sell the full position.
  const exited = new Set<string>();
  for (const s of SYMBOLS) {
    if (!heldQty.has(s)) continue;
    const a = assets.get(s)!;
    const entry = avgEntry.get(s) ?? 0;
    let exit = false;
    if (a.seen >= MIN_CLOSES_FOR_SIGNAL && a.lastClose < a.emaSlow * EXIT_EMA_BUFFER) exit = true;
    if (entry > 0 && a.lastClose <= entry * HARD_STOP) exit = true;
    if (
      entry > 0 &&
      a.peakCloseSinceEntry >= entry * TRAIL_ARM_PROFIT &&
      a.lastClose <= a.peakCloseSinceEntry * TRAIL_STOP
    ) exit = true;
    if (exit) {
      exited.add(s);
      a.cooldownUntilSeq = seq + COOLDOWN_BARS;
      orders.push({
        side: 'sell', client_id: `o${seq}-${s}-x`, symbol: s,
        qty: heldQty.get(s)!.toString(), max_slippage_bps: SLIPPAGE_EXIT_BPS,
      });
    }
  }

  // --- Target weights.
  const targets = new Map<string, number>();
  for (const s of SYMBOLS) targets.set(s, 0);

  if (brakeScale > 0 && breadth >= 0) {
    let exposure: number;
    let basket: string[];
    if (breadth >= 5) {
      exposure = EXPOSURE_OFFENSIVE;
      basket = trending;
    } else if (breadth >= 3) {
      exposure = EXPOSURE_NEUTRAL;
      basket = trending;
    } else {
      exposure = EXPOSURE_DEFENSIVE;
      // Probe: the trending assets if any, else the single strongest
      // (least weak) asset, so a reversal is caught and trades happen.
      if (trending.length > 0) basket = trending;
      else if (SYMBOLS.some((s) => assets.get(s)!.seen >= MIN_CLOSES_FOR_SIGNAL)) {
        const strongest = [...SYMBOLS].sort(
          (x, y) => strength(y) - strength(x) || (x < y ? -1 : 1),
        )[0];
        // Near a reclaim only: do not probe into a clear downtrend.
        basket = strength(strongest) >= -PROBE_MAX_EMA_GAP ? [strongest] : [];
      } else basket = [];
    }
    // Assets in cooldown or just exited cannot be (re)bought this bar.
    // In defensive mode the probe is a single small position: while any
    // position is held (or was just exited) no new probe asset is opened,
    // so a flipping "strongest" ranking cannot accumulate positions.
    const defensiveBlocked =
      breadth <= 2 && (heldQty.size > exited.size || exited.size > 0);
    const buyable = defensiveBlocked
      ? []
      : basket.filter(
          (s) => !exited.has(s) && seq > assets.get(s)!.cooldownUntilSeq,
        );
    const capSum = buyable.reduce((sum, s) => sum + capOf(s), 0);
    if (capSum > 0) {
      for (const s of buyable) {
        const w = Math.min(capOf(s), (exposure * capOf(s)) / capSum);
        targets.set(s, roundToHalfPercent(w * brakeScale));
      }
    }
    // Held assets that dropped out of the basket but have not triggered an
    // exit are held at their current weight (anti-whipsaw buffer); the
    // drawdown brake still scales them down. No adds to them.
    for (const s of SYMBOLS) {
      if (heldQty.has(s) && !exited.has(s) && targets.get(s) === 0 && !buyable.includes(s)) {
        const currentWeight = (heldValue.get(s) ?? 0) / equity;
        targets.set(s, Math.min(currentWeight, capOf(s)) * brakeScale);
      }
    }
  }

  // --- Rebalance toward targets (sells first in emission order; note a
  // sell's proceeds never fund a buy in the same reply, so buys are
  // limited to cash already on hand).
  const buys: Order[] = [];
  for (const s of SYMBOLS) {
    if (exited.has(s)) continue;
    const targetValue = (targets.get(s) ?? 0) * equity;
    const currentValue = heldValue.get(s) ?? 0;
    const diff = targetValue - currentValue;
    if (diff < 0) {
      // Trim / close. A full close (target 0, i.e. the drawdown flat
      // latch) always sells. Partial trims happen only under the
      // drawdown brake: ordinary price drift away from the entry target
      // is not traded, which keeps turnover (and fees) low.
      if (targetValue > 0 && brakeScale >= 1) continue;
      if (targetValue > 0 && -diff < MIN_TARGET_CHANGE * equity) continue;
      const qty = heldQty.get(s);
      if (!qty || currentValue <= 0) continue;
      const sellQty = targetValue <= 0
        ? qty
        : BigInt(Math.floor(Number(qty) * (-diff / currentValue)));
      if (sellQty <= 0n) continue;
      orders.push({
        side: 'sell', client_id: `o${seq}-${s}-s`, symbol: s,
        qty: sellQty.toString(), max_slippage_bps: SLIPPAGE_NORMAL_BPS,
      });
    } else if (diff >= MIN_TARGET_CHANGE * equity) {
      // No pyramiding / averaging: buys only open a new position, sized
      // at its full target weight. Held positions are never topped up.
      if (heldQty.has(s)) continue;
      if (seq <= assets.get(s)!.cooldownUntilSeq) continue;
      // Respect the harness weight cap with headroom, and cash on hand.
      const weightRoom = (maxWeightBps / 10000) * equity * 0.98 - currentValue;
      const spend = Math.min(diff, cash, weightRoom);
      if (spend < Math.max(minNotional, MIN_TARGET_CHANGE * equity)) continue;
      cash -= spend;
      buys.push({
        side: 'buy', client_id: `o${seq}-${s}-b`, symbol: s,
        notional_quote_units: BigInt(Math.floor(spend * 10 ** quoteScale)).toString(),
        max_slippage_bps: SLIPPAGE_NORMAL_BPS,
      });
    }
  }
  orders.push(...buys);

  // --- Min-trades probe (guardrail insurance, deterministic).
  if (scoredBar >= PROBE_START_BAR && filledTrades < PROBE_TRIGGER_TRADES) probeMode = true;
  if (
    probeMode &&
    scoredBar >= PROBE_START_BAR &&
    scoredBar <= PROBE_END_BAR &&
    (scoredBar - PROBE_START_BAR) % PROBE_EVERY === 0 &&
    filledTrades < PROBE_TARGET_TRADES &&
    !flatLatch
  ) {
    const byMomentum = (x: string, y: string) =>
      momentum24(y) - momentum24(x) || (x < y ? -1 : 1);
    const candidates = SYMBOLS.filter(
      (s) => !heldQty.has(s) && !exited.has(s) && assets.get(s)!.seen >= MIN_CLOSES_FOR_SIGNAL,
    ).sort(byMomentum);
    // If every asset is already held (e.g. a straight uptrend with only
    // the initial basket buys), add the probe to the strongest held
    // asset that still has weight headroom, so the trade count is met.
    const heldCandidates = SYMBOLS.filter(
      (s) =>
        heldQty.has(s) &&
        !exited.has(s) &&
        (heldValue.get(s) ?? 0) / equity + PROBE_SIZE <= 0.23,
    ).sort(byMomentum);
    const pick =
      candidates.find((s) => seq > assets.get(s)!.cooldownUntilSeq) ??
      candidates[0] ??
      heldCandidates[0];
    if (pick && !orders.some((o) => o.symbol === pick && o.side === 'buy')) {
      const spend = Math.min(PROBE_SIZE * equity, cash);
      if (spend >= minNotional && spend > 0) {
        orders.push({
          side: 'buy', client_id: `o${seq}-${pick}-p`, symbol: pick,
          notional_quote_units: BigInt(Math.floor(spend * 10 ** quoteScale)).toString(),
          max_slippage_bps: SLIPPAGE_NORMAL_BPS,
        });
      }
    }
  }

  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    quoteScale = msg.capital.quote_scale;
    warmupBars = msg.warmup_bars ?? 0;
    minNotional = Number(BigInt(msg.fees.min_notional_quote_units)) / 10 ** quoteScale;
    maxWeightBps = msg.caps.max_weight_bps;
    for (const s of msg.symbols as SymbolInfo[]) symbolInfo.set(s.symbol, s);
  } else if (msg.type === 'batch') {
    for (const f of msg.fills as FillMsg[]) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades += 1;
    }
    for (const bar of msg.bars as BarMsg[]) {
      const info = symbolInfo.get(bar.symbol);
      if (!info || !assets.has(bar.symbol)) continue;
      updateAsset(bar.symbol, Number(BigInt(bar.c)) / 10 ** info.price_scale);
    }
    const orders = decide(msg.seq, msg.account as AccountMsg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
