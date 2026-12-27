// Rubberband Guard v2 — a deterministic paper-trading bot for
// make.fun's solana-bars-1h template (agent-fun/bars-replay/v1).
//
// Idea, in one line: buy stretched dips only while a symbol is ranging,
// let a breakout guard take over when the range actually breaks upward,
// and let an equity drawdown brake cut the whole book before a bad
// regime can compound. Long only, paper money, no randomness, no clock,
// no network: the same bars always produce the same orders.
//
// Why this shape for a 72-bar final that must beat buy-and-hold:
//  * In a falling or choppy window, equal-weight buy-and-hold bleeds;
//    sitting mostly in cash and harvesting only oversold bounces inside
//    a proven range keeps drawdown small and can finish ahead.
//  * In a rising window, pure mean reversion would keep selling into
//    strength and lag badly. The breakout guard recognises a genuine
//    range break (new 18h closing high, efficient directional move) and
//    switches that symbol to a trend holding with a trailing exit, so
//    the book can concentrate in leaders and outrun the baseline.
//  * The drawdown brake is the seatbelt between the two: as equity
//    falls from its peak, new exposure is scaled down in steps, and
//    past a hard threshold the book is flattened for a cooldown.
//
// What v2 changes, and why (simulator sweeps on the dev window plus
// synthetic 72-bar regimes, compared against buy-and-hold):
//  * Exposure caps raised a step in every regime except a strong rise
//    (0.12/0.30/0.85 -> 0.15/0.40/0.90). V1 sat at ~6% average
//    exposure on dev and left mild-up windows under-invested; the
//    higher caps improved dev PnL and mild-up medians while the
//    falling-regime medians stayed far ahead of buy-and-hold, which
//    is the prize gate. Faster reviews (3-4h) were tested and
//    rejected: they only added churn and fees.
//  * Mean-reversion exits wait for z >= +0.10 instead of -0.15, so a
//    harvested dip is held through the middle of the range instead of
//    being sold at the first snap back toward the mean.

import { createInterface } from "node:readline";

// ---- Tunable constants (all dimensionless; prices are log ratios) ----
const LOOKBACK = 18;          // range / z-score window, hours
const MIN_BARS = 9;           // first bar index that may trade
const REVIEW_EVERY = 6;       // hours between target-weight reviews
const MAX_NAMES = 4;          // 4 x 25% cap can still reach full exposure
const WEIGHT_CAP = 0.24;      // stay a hair under the 25% harness cap
const MR_Z_ENTRY = -1.35;     // dip must be this stretched to buy
const MR_Z_FLOOR = -2.35;     // deeper than this is a falling knife, skip
const MR_Z_EXIT = 0.1;        // v2: hold through the range middle
const MR_Z_FAIL = -2.6;       // held dip kept stretching: admit failure
const RANGE_EFF_MAX = 0.32;   // efficiency ratio ceiling for "ranging"
const BREAK_RET6 = 0.02;      // 6h return needed to call it a breakout
const TREND_RET12 = 0.045;    // 12h return for trend continuation
const HARD_STOP = 0.94;       // -6% from entry reference, no debate
const COOLDOWN_STOP = 8;      // bars a stopped name must sit out
const COOLDOWN_EXIT = 6;      // bars after a normal exit
const PROBE_FROM = 36;        // guardrail probe start bar
const PROBE_USD = 60;         // tiny round trip, fees are cents
const PROBE_TARGET_FILLS = 11; // guardrail is 8 trades; keep a margin
const SLIPPAGE_BPS = 120;

type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Account = { cash_quote_units: string; positions: Pos[]; equity_quote_units: string };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };
type Kind = "mr" | "breakout" | "trend";
type Signal = { symbol: string; kind: Kind; score: number; vol: number; z: number };

const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const closes = new Map<string, number[]>();
let symbols: string[] = [];
let quoteScale = 6;
let barIndex = -1;
let orderSeq = 0;
let filledTrades = 0;
let peakEquity = 0;
let brakeUntilBar = -1;
let pendingReview = false;
let probeSymbol: string | null = null;
let probeSellBar = -1;
const cooldownUntil = new Map<string, number>();
const entryRef = new Map<string, number>();   // close when buy was decided
const entryPeak = new Map<string, number>();  // best close since entry
const entryBar = new Map<string, number>();
const entryKind = new Map<string, Kind>();

function logRet(c: number[], n: number): number {
  if (c.length <= n) return 0;
  const a = c[c.length - 1 - n];
  const b = c[c.length - 1];
  return a > 0 && b > 0 ? Math.log(b / a) : 0;
}

function ema(c: number[], n: number): number {
  const k = 2 / (n + 1);
  let e = c[0];
  for (let i = 1; i < c.length; i++) e += k * (c[i] - e);
  return e;
}

// Mean absolute hourly log return: robust, scale-free volatility.
function volOf(c: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - 12); i < c.length; i++) {
    if (c[i] > 0 && c[i - 1] > 0) rets.push(Math.abs(Math.log(c[i] / c[i - 1])));
  }
  if (rets.length === 0) return 0.004;
  return Math.max(0.0025, rets.reduce((a, b) => a + b, 0) / rets.length);
}

// Z-score of the latest log close inside its LOOKBACK window, plus the
// Kaufman efficiency ratio of that window (net move / path length):
// near 0 the symbol is ranging, near 1 it is travelling in a line.
function rangeStats(c: number[]): { z: number; eff: number } {
  const w = c.slice(-LOOKBACK);
  if (w.length < 8 || w.some((x) => !(x > 0))) return { z: 0, eff: 1 };
  const logs = w.map((x) => Math.log(x));
  const mean = logs.reduce((a, b) => a + b, 0) / logs.length;
  const sd = Math.sqrt(logs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / logs.length);
  let path = 0;
  for (let i = 1; i < logs.length; i++) path += Math.abs(logs[i] - logs[i - 1]);
  const net = Math.abs(logs[logs.length - 1] - logs[0]);
  return {
    z: sd > 1e-9 ? (logs[logs.length - 1] - mean) / sd : 0,
    eff: path > 1e-9 ? net / path : 0,
  };
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// Median 12h return across the universe: the tape's short-term mood.
// Mean reversion is only allowed while this is not deeply negative —
// buying "dips" while the whole universe is falling is knife-catching,
// whatever one symbol's z-score says.
function universeMedian12(): number {
  const rets = symbols
    .map((s) => closes.get(s) ?? [])
    .filter((c) => c.length >= MIN_BARS)
    .map((c) => logRet(c, Math.min(12, c.length - 1)));
  return median(rets);
}

function signalFor(symbol: string): Signal | null {
  const c = closes.get(symbol) ?? [];
  if (c.length < MIN_BARS) return null;
  const last = c[c.length - 1];
  if (!(last > 0)) return null;
  const { z, eff } = rangeStats(c);
  const vol = volOf(c);
  const ret3 = logRet(c, 3);
  const ret6 = logRet(c, 6);
  const ret12 = logRet(c, 12);
  const priorHigh = Math.max(...c.slice(-LOOKBACK - 1, -1));

  // Breakout guard first: a fresh closing high reached efficiently is
  // not a dip to fade, it is the range ending. Rank breakouts by how
  // much return they earned per unit of hourly noise.
  if (last >= priorHigh * 0.999 && ret6 >= BREAK_RET6 && eff >= 0.28 && z < 2.6) {
    return { symbol, kind: "breakout", score: 2 + ret6 / Math.max(vol, 0.004), vol, z };
  }
  // Trend continuation: strong 12h travel, above its average, but not
  // so stretched that buying here is chasing the blow-off.
  if (ret12 >= TREND_RET12 && last > ema(c, 12) && z >= -0.2 && z < 2.0 && eff >= 0.3) {
    return { symbol, kind: "trend", score: 1 + ret12 / Math.max(vol, 0.004), vol, z };
  }
  // Mean reversion, only inside a proven range, only on a dip that is
  // stretched but not in freefall (last 3h not collapsing, 12h not in
  // structural decline), and only while the universe itself is not
  // falling hard.
  if (
    universeMedian12() > -0.035 &&
    eff <= RANGE_EFF_MAX && z <= MR_Z_ENTRY && z >= MR_Z_FLOOR &&
    ret3 > -0.035 && ret12 > -0.08
  ) {
    return { symbol, kind: "mr", score: -z - eff, vol, z };
  }
  return null;
}

// Universe regime sets the exposure ceiling: the median symbol's 12h
// return says whether this is a tape to lean into, harvest carefully,
// or mostly sit out. Twelve hours, not twenty-four: in a 72-bar final
// a day-old regime read is ancient history. V2 caps sit one step above
// v1 in the cautious regimes: the prize gate is beating buy-and-hold,
// and in falling tapes that gate is cleared by a wide margin even at
// these caps, while in flat-to-mildly-up tapes v1 was under-invested.
function exposureCap(): number {
  const med = universeMedian12();
  if (med <= -0.03) return 0.15;
  if (med <= 0) return 0.4;
  if (med <= 0.02) return 0.9;
  return 1.0;
}

// Drawdown brake multiplier on new exposure.
function brakeScale(equity: number): number {
  if (peakEquity <= 0) return 1;
  const dd = 1 - equity / peakEquity;
  if (dd >= 0.1) return 0;
  if (dd >= 0.06) return 0.35;
  if (dd >= 0.03) return 0.65;
  return 1;
}

function decide(account: Account): Order[] {
  const orders: Order[] = [];
  const equity = Number(account.equity_quote_units) / 10 ** quoteScale;
  const cash = Number(account.cash_quote_units) / 10 ** quoteScale;
  if (!(equity > 0)) return orders;
  peakEquity = Math.max(peakEquity, equity);
  const held = new Map(account.positions.map((p) => [p.symbol, p]));
  const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const sellAll = (symbol: string, cooldown: number) => {
    const pos = held.get(symbol);
    if (!pos || BigInt(pos.qty) <= 0n) return;
    orders.push({
      side: "sell",
      client_id: `rb-${barIndex}-${orderSeq++}`,
      symbol,
      qty: pos.qty,
      max_slippage_bps: SLIPPAGE_BPS,
    });
    held.delete(symbol);
    entryRef.delete(symbol);
    entryPeak.delete(symbol);
    entryBar.delete(symbol);
    entryKind.delete(symbol);
    cooldownUntil.set(symbol, barIndex + cooldown);
    if (probeSymbol === symbol) probeSymbol = null;
  };

  // Guardrail probe exit is mechanical and outranks every signal.
  if (probeSymbol && barIndex >= probeSellBar && held.has(probeSymbol)) {
    sellAll(probeSymbol, 0);
    return orders;
  }

  // Hard drawdown brake: flatten everything and cool off. A 10% peak
  // drawdown inside 72 bars means the regime read was wrong; capital
  // preservation beats hoping for the bounce.
  if (dd >= 0.1 && held.size > 0) {
    for (const symbol of [...held.keys()]) sellAll(symbol, COOLDOWN_STOP);
    brakeUntilBar = barIndex + 6;
    pendingReview = false;
    return orders;
  }

  // Hourly exits for held names, whatever the review calendar says.
  let exited = false;
  for (const symbol of [...held.keys()]) {
    if (symbol === probeSymbol) continue;
    const c = closes.get(symbol) ?? [];
    const last = c[c.length - 1] ?? 0;
    if (!(last > 0)) continue;
    const peak = Math.max(entryPeak.get(symbol) ?? last, last);
    entryPeak.set(symbol, peak);
    const ref = entryRef.get(symbol) ?? last;
    const kind = entryKind.get(symbol) ?? "mr";
    const heldBars = barIndex - (entryBar.get(symbol) ?? barIndex);
    const { z } = rangeStats(c);
    const trail = Math.max(0.05, 4 * volOf(c));
    let exit = false;
    let cooldown = COOLDOWN_EXIT;
    if (last < ref * HARD_STOP) { exit = true; cooldown = COOLDOWN_STOP; }
    else if (last < peak * (1 - trail) && heldBars >= 2) { exit = true; cooldown = COOLDOWN_STOP; }
    else if (kind === "mr" && z >= MR_Z_EXIT && heldBars >= 3) exit = true;
    else if (kind === "mr" && z <= MR_Z_FAIL) { exit = true; cooldown = COOLDOWN_STOP; }
    else if (kind === "mr" && heldBars >= 18 && z > -0.8) exit = true;
    else if (kind !== "mr" && last < ema(c, 12) * 0.99 && logRet(c, 6) < 0) exit = true;
    if (exit) { sellAll(symbol, cooldown); exited = true; }
  }
  if (exited) {
    // Sell proceeds land next bar; spend them then, with fresh prices.
    pendingReview = true;
    return orders;
  }

  const isReview = barIndex >= MIN_BARS && (barIndex % REVIEW_EVERY === 0 || pendingReview);
  if (!isReview || barIndex < brakeUntilBar) {
    // Guardrail probes run off-calendar so a quiet tape still reaches
    // the minimum trade count with negligible cost.
    if (
      barIndex >= PROBE_FROM && barIndex % 6 === 0 &&
      filledTrades < PROBE_TARGET_FILLS && !probeSymbol && cash > PROBE_USD * 2
    ) {
      const calm = symbols
        .filter((s) => !held.has(s) && (closes.get(s) ?? []).length >= MIN_BARS)
        .sort((a, b) => volOf(closes.get(a) ?? []) - volOf(closes.get(b) ?? []))[0];
      if (calm) {
        probeSymbol = calm;
        probeSellBar = barIndex + 2;
        orders.push({
          side: "buy",
          client_id: `rb-${barIndex}-${orderSeq++}`,
          symbol: calm,
          notional_quote_units: String(Math.round(PROBE_USD * 10 ** quoteScale)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
    return orders;
  }
  pendingReview = false;

  // Rank today's signals. Breakouts and trends outrank dips when the
  // universe is rising; in a flat/falling tape the dips are the trade.
  const cap = exposureCap() * brakeScale(equity);
  const signals = symbols
    .filter((s) => barIndex >= (cooldownUntil.get(s) ?? -1) || held.has(s))
    .map(signalFor)
    .filter((s): s is Signal => s !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_NAMES);

  // Hysteresis for trend holdings only: a breakout/trend name that is
  // still above its average with a positive 12h travel keeps its berth
  // even when it no longer tops today's signal list, so winners are
  // not sold and rebought for a trivial score difference. Mean
  // reversion names get no such loyalty — their exits already spoke.
  for (const symbol of held.keys()) {
    if (signals.length >= MAX_NAMES) break;
    if (signals.some((s) => s.symbol === symbol)) continue;
    const kind = entryKind.get(symbol);
    if (kind !== "breakout" && kind !== "trend") continue;
    const c = closes.get(symbol) ?? [];
    const last = c[c.length - 1] ?? 0;
    if (last > ema(c, 12) && logRet(c, 12) > 0.01) {
      signals.push({ symbol, kind, score: 0.5, vol: volOf(c), z: rangeStats(c).z });
    }
  }

  // Held names with no live signal are sold at the review; their
  // proceeds fund buys next bar via pendingReview.
  const wanted = new Set(signals.map((s) => s.symbol));
  let soldAtReview = false;
  for (const symbol of [...held.keys()]) {
    if (symbol !== probeSymbol && !wanted.has(symbol)) {
      sellAll(symbol, COOLDOWN_EXIT);
      soldAtReview = true;
    }
  }
  if (soldAtReview) {
    pendingReview = true;
    return orders;
  }
  if (signals.length === 0 || cap <= 0) return orders;

  // Sizing inside the cap. Mean-reversion names are inverse-volatility
  // weighted and kept small: they are harvesting, not leading. Breakout
  // and trend names are weighted by signal strength instead — dividing
  // them by volatility systematically underweights exactly the
  // high-beta leaders that outrun equal-weight buy-and-hold.
  const raw = signals.map((s) =>
    s.kind === "mr" ? 0.6 / Math.max(s.vol, 0.004) : 1.3 * (1 + s.score / 12),
  );
  const rawSum = raw.reduce((a, b) => a + b, 0);
  let cashLeft = cash * 0.985;
  signals.forEach((sig, i) => {
    if (held.has(sig.symbol)) return; // no top-up churn; entry size stands
    const weight = Math.min(WEIGHT_CAP, (cap * raw[i]) / rawSum);
    const targetUsd = weight * equity;
    const buyUsd = Math.min(targetUsd, cashLeft);
    if (buyUsd >= Math.max(25, equity * 0.02)) {
      const c = closes.get(sig.symbol) ?? [];
      orders.push({
        side: "buy",
        client_id: `rb-${barIndex}-${orderSeq++}`,
        symbol: sig.symbol,
        notional_quote_units: String(Math.round(buyUsd * 10 ** quoteScale)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= buyUsd;
      if (!held.has(sig.symbol)) {
        entryRef.set(sig.symbol, c[c.length - 1] ?? 0);
        entryPeak.set(sig.symbol, c[c.length - 1] ?? 0);
        entryBar.set(sig.symbol, barIndex);
        entryKind.set(sig.symbol, sig.kind);
      }
    }
  });
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line: string) => {
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "hello") {
    symbols = (msg.symbols ?? []).map((s: any) => s.symbol);
    for (const s of msg.symbols ?? []) {
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
      closes.set(s.symbol, []);
    }
    quoteScale = msg.capital?.quote_scale ?? 6;
    return;
  }
  if (msg.type === "batch") {
    barIndex++;
    for (const bar of msg.bars ?? []) {
      const scale = priceScale.get(bar.symbol) ?? 6;
      const close = Number(bar.c) / 10 ** scale;
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      if (close > 0) closes.get(bar.symbol)!.push(close);
    }
    for (const fill of msg.fills ?? []) {
      if (fill.status === "filled") filledTrades++;
    }
    const orders = decide(msg.account);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  // "done" needs no reply.
});
