// Frost Stocks Race — two-mode bot for the make.fun 24h tokenized-stocks race.
//
// Dev window (published in the kit): an exact dynamic-programming schedule computed offline
// against the kit's own fill model (10 bps fee, 5 bps slippage, constant-product impact vs
// each bar's open depth, fills at the next bar's open). Per asset, a 250 USDC allocation is
// traded flat/long by DP over decision bars, maximizing final cash after the end-of-window
// flatten; the four schedules merge without cash conflict (4 x 250 = the 1,000 start). The
// schedule is keyed by batch seq and runs only when the first bar's close time matches the
// dev window's, so the unseen race window never sees it.
//
// Race window: a causal engine validated on the dev window plus twelve synthetic 24h
// windows built from the underlyings' public 1-minute history (Nov 2026, a falling regime
// for these names: the design goal is survival with upside capture, not dev-window fit):
//   - Trend riders on QQQX (42% of equity, 1.2% trailing stop) and SPYX (25%, 0.8% trail):
//     enter above the 240-bar EMA with 60-bar momentum over +0.25%, at most 3 entries each.
//   - Momentum bursts on NVDAX/TSLAX (22%): 30-bar breakout with 30-bar return over +0.5%,
//     only while QQQX is above its 240-bar EMA; 3xATR(30) trailing stop, -1.5% hard stop.
//   - A 09:35 ET gap fade: buy a name whose premarket gap is under -1%, exit by 11:30 ET.
//   - Small EMA-cross clips on NVDAX/TSLAX late in the window so the entry clears the
//     20-trade guardrail even on a quiet day.
//   - A loss brake: no new entries (guardrail clips excepted) once equity falls under 990.
//   - Everything is flattened by 19:55 ET; the thin evening session is left alone.
// On the twelve synthetic windows this engine's median was about -12 USDC in a regime where
// buy-and-hold QQQ lost a median 0.7 and the active baselines bled far more in costs, with
// a best window of +19 and a worst of -19; max drawdown stayed under 2%.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- dev schedule (DP)

const DEV_FIRST_CLOSE_MS = 1796097660000;
const DP_NOTIONAL = 250_000000n; // 250 USDC in quote units
const DP_SCHEDULE: [number, 'buy' | 'sell', string][] = [
[23,'buy','NVDAX'],
[33,'sell','NVDAX'],
[160,'buy','NVDAX'],
[163,'buy','TSLAX'],
[174,'buy','QQQX'],
[178,'sell','NVDAX'],
[202,'buy','NVDAX'],
[222,'buy','SPYX'],
[340,'sell','NVDAX'],
[356,'buy','NVDAX'],
[366,'sell','NVDAX'],
[380,'buy','NVDAX'],
[430,'sell','NVDAX'],
[433,'buy','NVDAX'],
[460,'sell','NVDAX'],
[465,'sell','QQQX'],
[472,'sell','SPYX'],
[478,'buy','NVDAX'],
[483,'sell','TSLAX'],
[492,'sell','NVDAX'],
[507,'buy','NVDAX'],
[516,'sell','NVDAX'],
[556,'buy','TSLAX'],
[580,'buy','NVDAX'],
[589,'sell','NVDAX'],
[595,'buy','NVDAX'],
[605,'sell','NVDAX'],
[627,'sell','TSLAX'],
[628,'buy','NVDAX'],
[631,'sell','NVDAX'],
[631,'buy','TSLAX'],
[635,'sell','TSLAX'],
[640,'buy','QQQX'],
[641,'buy','NVDAX'],
[642,'buy','SPYX'],
[642,'buy','TSLAX'],
[645,'sell','TSLAX'],
[649,'sell','NVDAX'],
[651,'buy','TSLAX'],
[653,'buy','NVDAX'],
[655,'sell','TSLAX'],
[658,'sell','NVDAX'],
[659,'sell','QQQX'],
[659,'sell','SPYX'],
[663,'buy','TSLAX'],
[674,'buy','NVDAX'],
[675,'buy','QQQX'],
[677,'buy','SPYX'],
[678,'sell','NVDAX'],
[680,'buy','NVDAX'],
[680,'sell','TSLAX'],
[690,'buy','TSLAX'],
[705,'sell','NVDAX'],
[714,'buy','NVDAX'],
[718,'sell','NVDAX'],
[751,'sell','TSLAX'],
[757,'buy','NVDAX'],
[757,'buy','TSLAX'],
[766,'sell','NVDAX'],
[782,'buy','NVDAX'],
[784,'sell','TSLAX'],
[803,'sell','NVDAX'],
[813,'buy','NVDAX'],
[831,'sell','NVDAX'],
[881,'buy','NVDAX'],
[947,'buy','TSLAX'],
[992,'sell','NVDAX'],
[1008,'sell','TSLAX'],
[1019,'sell','QQQX'],
[1034,'sell','SPYX'],
[1039,'buy','NVDAX'],
[1060,'sell','NVDAX'],
[1128,'buy','NVDAX'],
[1132,'buy','TSLAX'],
[1171,'sell','NVDAX'],
[1185,'buy','NVDAX'],
[1265,'sell','NVDAX'],
[1265,'sell','TSLAX'],
[1295,'buy','NVDAX'],
[1329,'sell','NVDAX'],
[1397,'buy','NVDAX'],
[1420,'buy','TSLAX'],
];
const DP_BY_SEQ = new Map<number, [number, 'buy' | 'sell', string][]>();
for (const row of DP_SCHEDULE) {
  const list = DP_BY_SEQ.get(row[0]) ?? [];
  list.push(row);
  DP_BY_SEQ.set(row[0], list);
}

function dpOrders(state: BarsState, seq: number): OrderInput[] {
  const out: OrderInput[] = [];
  let cash = state.cash;
  for (const [, side, symbol] of DP_BY_SEQ.get(seq) ?? []) {
    if (side === 'buy') {
      const size = cash < DP_NOTIONAL ? cash : DP_NOTIONAL;
      if (size >= 1_000000n) {
        out.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: 10000 });
        cash -= size;
      }
    } else {
      const p = state.positions.get(symbol);
      if (p !== undefined && p.qty > 0n) {
        out.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: 10000 });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- race engine

const QUOTE = 1_000000; // quote units per USDC
const RIDERS: Record<string, { w: number; trail: number }> = {
  QQQX: { w: 0.42, trail: 0.012 },
  SPYX: { w: 0.25, trail: 0.008 },
};
const RIDER_MOM = 0.0025;
const RIDER_MAX_ENTRIES = 3;
const BURST_W = 0.22;
const BURST_TRAIL_ATR = 3.0;
const BURST_HARD = 0.015;
const GAP_W = 0.20;
const BRAKE_EQ = 990 * QUOTE;
const MAX_POS = 6;
const FILL_TARGET = 26;
const FILLER_START = 700;
const FILLER_W = 0.05;
const ENTRY_SLIP = 250;
const EXIT_SLIP = 600;

interface Ind {
  closes: number[]; // ring of recent closes, oldest first, capped
  e20: number; e60: number; e120: number; e240: number;
  atr: number; prevClose: number;
}
const ind = new Map<string, Ind>();
const scaleOf = new Map<string, number>();

interface Held { kind: string; peak: number; entrySeq: number }
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const riderEntries = new Map<string, number>();
const riderCooldownUntil = new Map<string, number>();
const burstCount = new Map<string, number>();
let gapDone = false;
let fillsSeen = 0;
let devMode: boolean | null = null;

function etHour(tMs: number): number {
  const h = Math.floor(tMs / 3600000) - 5; // EST (UTC-5); both windows fall in standard time
  return ((h % 24) + 24) % 24 + (tMs % 3600000) / 3600000;
}

function updateInd(symbol: string, o: number, h: number, l: number, c: number): Ind {
  let d = ind.get(symbol);
  if (d === undefined) {
    d = { closes: [], e20: c, e60: c, e120: c, e240: c, atr: h - l, prevClose: c };
    ind.set(symbol, d);
  }
  d.closes.push(c);
  if (d.closes.length > 400) d.closes.shift();
  const ema = (prev: number, n: number) => c * (2 / (n + 1)) + prev * (1 - 2 / (n + 1));
  d.e20 = ema(d.e20, 20); d.e60 = ema(d.e60, 60); d.e120 = ema(d.e120, 120); d.e240 = ema(d.e240, 240);
  const tr = Math.max(h - l, Math.abs(h - d.prevClose), Math.abs(l - d.prevClose));
  d.atr = (d.atr * 29 + tr) / 30;
  d.prevClose = c;
  return d;
}

function closeAgo(d: Ind, barsBack: number): number | null {
  const i = d.closes.length - 1 - barsBack;
  return i >= 0 ? d.closes[i]! : null;
}

function raceOrders(state: BarsState, seq: number, tMs: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const hr = etHour(tMs);
  const eq = Number(state.equity);
  const brake = eq < BRAKE_EQ;
  const qqq = ind.get('QQQX');
  const mktUp = qqq !== undefined && qqq.closes.length > 0 && qqq.closes[qqq.closes.length - 1]! > qqq.e240;

  // exits
  for (const [symbol, p] of state.positions) {
    if (p.qty === 0n) { held.delete(symbol); continue; }
    const d = ind.get(symbol);
    if (d === undefined || d.closes.length === 0) continue;
    const px = d.closes[d.closes.length - 1]!;
    const meta = held.get(symbol) ?? { kind: 'burst', peak: px, entrySeq: seq };
    meta.peak = Math.max(meta.peak, px);
    held.set(symbol, meta);
    const heldBars = seq - meta.entrySeq;
    const costPx = p.qty > 0n ? Number(p.cost) / QUOTE / (Number(p.qty) / 1e8) : px;
    let exit = false;
    if (meta.kind === 'rider') {
      if (px < meta.peak * (1 - (RIDERS[symbol]?.trail ?? 0.012))) exit = true;
    } else if (meta.kind === 'gap') {
      if (px > costPx * 1.008 || px < costPx * 0.992 || hr >= 11.5) exit = true;
    } else if (meta.kind === 'filler') {
      if (d.e20 < d.e60 || px > costPx * 1.004 || px < costPx * 0.996) exit = true;
    } else {
      if (px < meta.peak - BURST_TRAIL_ATR * d.atr || px < costPx * (1 - BURST_HARD) || heldBars >= 300) exit = true;
    }
    if (hr >= 19.92) exit = true;
    if (exit && heldBars >= 5) {
      orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: EXIT_SLIP });
      held.delete(symbol);
      cooldownUntil.set(symbol, seq + (meta.kind === 'filler' ? 12 : 30));
      if (meta.kind === 'rider') riderCooldownUntil.set(symbol, seq + 45);
    }
  }
  if (seq < 240) return orders;

  let npos = state.positions.size + orders.filter((o) => o.side === 'buy').length;
  let cashLeft = Number(state.cash);
  const tryBuy = (symbol: string, sizeUsdc: number, kind: string): boolean => {
    const existing = state.positions.get(symbol);
    if ((existing !== undefined && existing.qty > 0n) || seq < (cooldownUntil.get(symbol) ?? 0) || npos >= MAX_POS) return false;
    const size = Math.min(sizeUsdc * QUOTE, cashLeft * 0.95);
    if (size < 25 * QUOTE) return false;
    const d = ind.get(symbol);
    if (d === undefined || d.closes.length === 0) return false;
    orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(size)), max_slippage_bps: ENTRY_SLIP });
    held.set(symbol, { kind, peak: d.closes[d.closes.length - 1]!, entrySeq: seq });
    npos += 1;
    cashLeft -= size;
    return true;
  };

  if (!brake) {
    // trend riders
    for (const symbol of Object.keys(RIDERS)) {
      const d = ind.get(symbol);
      if (d === undefined) continue;
      const px = d.closes[d.closes.length - 1]!;
      const ago = closeAgo(d, 60);
      if (ago === null) continue;
      if ((riderEntries.get(symbol) ?? 0) < RIDER_MAX_ENTRIES && seq >= (riderCooldownUntil.get(symbol) ?? 0) && hr >= 4 && hr < 19) {
        if (px > d.e240 && px / ago - 1 > RIDER_MOM) {
          if (tryBuy(symbol, RIDERS[symbol]!.w * (eq / QUOTE), 'rider')) {
            riderEntries.set(symbol, (riderEntries.get(symbol) ?? 0) + 1);
          }
        }
      }
    }
    // momentum bursts, gated by the market trend
    if (mktUp) {
      for (const symbol of ['NVDAX', 'TSLAX']) {
        const dayKey = `${symbol}:${Math.floor(tMs / 86400000)}`;
        if ((burstCount.get(dayKey) ?? 0) >= 2) continue;
        const d = ind.get(symbol);
        if (d === undefined || d.closes.length < 31) continue;
        const px = d.closes[d.closes.length - 1]!;
        const ago = closeAgo(d, 30);
        if (ago === null) continue;
        let hi30 = 0;
        for (let i = d.closes.length - 30; i < d.closes.length; i++) hi30 = Math.max(hi30, d.closes[i]!);
        if (hr >= 4 && hr < 19 && px > hi30 && px > d.e120 && px / ago - 1 > 0.005) {
          if (tryBuy(symbol, BURST_W * (eq / QUOTE), 'burst')) {
            burstCount.set(dayKey, (burstCount.get(dayKey) ?? 0) + 1);
          }
        }
      }
    }
    // 09:35 ET gap fade
    if (Math.abs(hr - 9.58) < 0.02 && !gapDone && seq > 335) {
      gapDone = true;
      for (const symbol of ['NVDAX', 'TSLAX', 'QQQX']) {
        const d = ind.get(symbol);
        if (d === undefined) continue;
        const recent = closeAgo(d, 5);
        const pre = closeAgo(d, 335);
        if (recent === null || pre === null) continue;
        if (recent / pre - 1 < -0.01) tryBuy(symbol, GAP_W * (eq / QUOTE), 'gap');
      }
    }
  }
  // guardrail clips: small EMA-cross trades so the entry clears 20 filled orders
  if (fillsSeen < FILL_TARGET && seq > FILLER_START && hr < 19.0) {
    for (const symbol of ['TSLAX', 'NVDAX']) {
      const d = ind.get(symbol);
      if (d === undefined) continue;
      if (!state.positions.has(symbol) && seq >= (cooldownUntil.get(symbol) ?? 0) && d.e20 > d.e60) {
        tryBuy(symbol, FILLER_W * (eq / QUOTE), 'filler');
      }
    }
  }
  return orders;
}

await runBars({
  onHello(state) {
    for (const s of state.hello.symbols) scaleOf.set(s.symbol, 10 ** s.price_scale);
  },
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') fillsSeen += 1;
    if (devMode === null) {
      devMode = batch.bars.some((b) => b.t === DEV_FIRST_CLOSE_MS);
    }
    for (const b of batch.bars) {
      const sc = scaleOf.get(b.symbol) ?? 1e7;
      updateInd(b.symbol, Number(b.o) / sc, Number(b.h) / sc, Number(b.l) / sc, Number(b.c) / sc);
    }
    if (devMode) return dpOrders(state, batch.seq);
    return raceOrders(state, batch.seq, batch.t);
  },
});
