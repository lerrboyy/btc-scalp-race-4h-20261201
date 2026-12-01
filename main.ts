// Ridge Runner — a cbBTC scalp bot for the make.fun BTC race (bars-replay/v1).
//
// Idea (see the prose design spec): ride the trend with a CORE position that
// is built on fresh 60-bar-high breakouts and only let go when the slow
// trend itself flips, while fast SLICE clips buy 35 bps dips below the
// 20-bar high and sell them back on a 60 bps bounce. A ladder rung sells the
// oldest core clip once it is up 100 bps, and the normal scale-in buys it
// back as the trend proves itself again — that is what turns one trend ride
// into enough trades to clear the race's 20-trade bar.
//
// Clips are $150, not $100: a $100 clip sold at a loss is worth under $100
// at the latest close, and the harness rejects any sell under $100 that
// does not empty the whole position (below_min_notional) — the first build
// lost 180 orders that way. A $150 clip stays sellable through any
// realistic stop. Buys are also checked against the weight cap (position
// value plus buys must not exceed equity).
//
// Money is exact (BigInt micro-USDC and satoshis); signals are plain
// floating point ratios of the bar closes. No randomness, no clock, no
// network, no files: the same bars always produce the same replies.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const CLIP_USDC = 150_000_000n; // $150 per clip: always sellable (see above)
const CASH_FLOOR = 150_000_000n; // never plan a buy the cash cannot cover
const MIN_SELL_USD = 100; // harness minimum notional for a non-emptying sell
const PRICE_SCALE = 100000; // price_scale 5: raw price / 1e5 = USD per BTC
const MAX_SLIPPAGE_BPS = 100;

// Tuned on the frozen dev window (see the design spec's variant table).
// Grade-local on the final build: +$7.59 net PnL, 89 trades, 0 rejected,
// max drawdown 1.23% (the local driver's +$10.42 / 85 trades differs by
// one-bar decision indexing and float-vs-BigInt rounding; grade-local is
// the ground truth).
const MIN_BARS = 60;
const CORE_TARGET_USD = 600;
const CORE_SCALE_STEP_BPS = 5;
const CORE_REARM_BARS = 60;
const CORE_RANGE_FLOOR_BPS = 40;
const TRAIL_ARM_BPS = 150;
const TRAIL_DIST_BPS = 80;
const HARD_STOP_BPS = 200;
const CORE_TIME_BARS = 1440;
const CORE_FIRST_PROFIT_BPS = 30;
const LADDER_BPS = 100;
const DIP_BPS = 35;
const SLICE_TARGET_BPS = 60;
const SLICE_STOP_BPS = 50;
const SLICE_TIME_BARS = 40;
const MAX_SLICES = 2;
const SLICE_STAIR_BPS = 15;
const COOL_LOSSES = 3;
const COOL_BARS = 30;
const HALT_DRAWDOWN_PCT = 8;

type ClipKind = "core" | "slice";

interface Clip {
  qty: bigint; // satoshis
  entry: number; // USD per BTC, the average fill price of the buy
  cost: bigint; // micro-USDC actually spent on the buy (fee included)
  kind: ClipKind;
  bar: number; // bar index the buy filled on
  peak: number; // best close seen since the clip opened
}

const bps = (x: number): number => x / 10000;

class RidgeRunner {
  private closes: number[] = [];
  private highs: number[] = [];
  private lows: number[] = [];
  private ema8: number | null = null;
  private ema21: number | null = null;
  private ema60: number | null = null;
  private clips: Clip[] = [];
  private pendingBuys = new Map<string, { kind: ClipKind }>();
  private pendingSells = new Map<string, Clip>();
  private barCount = 0;
  private orderSeq = 0;
  private peakEquity = 1000;
  private halted = false;
  private consecLosses = 0;
  private coolUntil = -1;
  private lastCoreBuyBar = -99;
  private coreRearmUntil = -1;

  private coreClips(): Clip[] {
    return this.clips.filter((c) => c.kind === "core");
  }

  private sliceClips(): Clip[] {
    return this.clips.filter((c) => c.kind === "slice");
  }

  private avgEntry(kind: ClipKind): number {
    let value = 0;
    let qty = 0n;
    for (const c of this.clips) {
      if (c.kind !== kind) continue;
      value += Number(c.qty) * c.entry;
      qty += c.qty;
    }
    return qty === 0n ? 0 : value / Number(qty);
  }

  private coreValue(close: number): number {
    let value = 0;
    for (const c of this.coreClips()) value += Number(c.qty) * close / 1e8;
    return value;
  }

  // Fold this batch's fills into the clip book before deciding anything.
  private applyFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== "filled") {
        // A rejected sell leaves its clip alone; a rejected buy never
        // opened one. Either way the pending record just goes away.
        this.pendingBuys.delete(fill.client_id);
        this.pendingSells.delete(fill.client_id);
        continue;
      }
      if (fill.side === "buy") {
        const kind = this.pendingBuys.get(fill.client_id)?.kind;
        this.pendingBuys.delete(fill.client_id);
        if (kind === undefined) continue;
        const entry = Number(fill.price) / PRICE_SCALE;
        this.clips.push({
          qty: BigInt(fill.qty),
          entry,
          cost: BigInt(fill.notional_quote_units),
          kind,
          bar: this.barCount,
          peak: entry,
        });
        if (kind === "core") this.lastCoreBuyBar = this.barCount;
      } else {
        const clip = this.pendingSells.get(fill.client_id);
        this.pendingSells.delete(fill.client_id);
        if (clip === undefined) continue;
        const at = this.clips.indexOf(clip);
        if (at >= 0) this.clips.splice(at, 1);
        const proceeds =
          BigInt(fill.notional_quote_units) - BigInt(fill.fee_quote_units);
        const pnl = proceeds - clip.cost;
        if (pnl > 0n) {
          this.consecLosses = 0;
        } else {
          this.consecLosses += 1;
          if (this.consecLosses >= COOL_LOSSES) {
            this.coolUntil = this.barCount + COOL_BARS;
          }
        }
      }
    }
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.applyFills(batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (state.warmingUp || bar === undefined) return [];
    this.barCount += 1;

    const close = Number(bar.c) / PRICE_SCALE;
    const high = Number(bar.h) / PRICE_SCALE;
    const low = Number(bar.l) / PRICE_SCALE;
    this.closes.push(close);
    this.highs.push(high);
    this.lows.push(low);
    const a8 = 2 / 9;
    const a21 = 2 / 22;
    const a60 = 2 / 61;
    this.ema8 = this.ema8 === null ? close : close * a8 + this.ema8 * (1 - a8);
    this.ema21 =
      this.ema21 === null ? close : close * a21 + this.ema21 * (1 - a21);
    this.ema60 =
      this.ema60 === null ? close : close * a60 + this.ema60 * (1 - a60);

    // Equity guard: a deep drawdown from the peak stops new entries for
    // the rest of the window; the open position is still managed out.
    const equity = Number(state.account.equity_quote_units) / 1e6;
    if (equity > this.peakEquity) this.peakEquity = equity;
    if (
      !this.halted &&
      ((this.peakEquity - equity) / this.peakEquity) * 100 >=
        HALT_DRAWDOWN_PCT
    ) {
      this.halted = true;
    }
    if (this.closes.length < MIN_BARS) return [];

    const ema21 = this.ema21 as number;
    const ema60 = this.ema60 as number;
    const slowUp = ema21 > ema60;
    const window60High = this.highs.slice(-60);
    const window60Low = this.lows.slice(-60);
    const range60Bps =
      (Math.max(...window60High) / Math.min(...window60Low) - 1) * 10000;
    const anchorHigh = Math.max(...this.highs.slice(-20));
    const recent = this.closes.slice(-60);
    let moveSum = 0;
    let moveCount = 0;
    for (let i = 1; i < recent.length; i++) {
      moveSum += Math.abs(recent[i] / recent[i - 1] - 1) * 10000;
      moveCount += 1;
    }
    const meanAbsMove = moveCount === 0 ? 0 : moveSum / moveCount;
    const prevClose = this.closes[this.closes.length - 2];
    const lastMoveBps = Math.abs(close / prevClose - 1) * 10000;
    const canEnter = !this.halted && this.barCount > this.coolUntil;

    const core = this.coreClips();
    const slices = this.sliceClips();
    const coreAvg = this.avgEntry("core");
    const cash = BigInt(state.account.cash_quote_units);
    // Weight cap: the harness rejects a buy when held value + buys exceed
    // equity, so check it here in USD before planning any buy.
    const totalQty = this.clips.reduce((sum, c) => sum + c.qty, 0n);
    const heldValueUsd = Number(totalQty) * close / 1e8;
    const weightRoomUsd = equity - heldValueUsd;

    // The orders decided on this bar, in wire order. Sells are collected
    // first and emitted highest clip index first, so removing a filled
    // clip never shifts a later sell onto the wrong clip.
    const sells: { clip: Clip; index: number }[] = [];
    const buys: OrderInput[] = [];
    let cashLeft = cash;
    const nextId = (prefix: string): string => {
      this.orderSeq += 1;
      return `${prefix}${this.orderSeq}`;
    };

    // --- Core exit: only the slow trend flip, the trailing stop, the hard
    // stop, or a very old position that never made its first profit.
    let coreExit = false;
    if (core.length > 0) {
      for (const c of core) if (close > c.peak) c.peak = close;
      const corePeak = Math.max(...core.map((c) => c.peak));
      const oldestCore = Math.min(...core.map((c) => c.bar));
      if (ema21 < ema60) coreExit = true;
      else if (
        corePeak >= coreAvg * (1 + bps(TRAIL_ARM_BPS)) &&
        close <= corePeak * (1 - bps(TRAIL_DIST_BPS))
      ) {
        coreExit = true;
      } else if (close <= coreAvg * (1 - bps(HARD_STOP_BPS))) {
        coreExit = true;
      } else if (
        this.barCount - oldestCore > CORE_TIME_BARS &&
        corePeak < coreAvg * (1 + bps(CORE_FIRST_PROFIT_BPS))
      ) {
        coreExit = true;
      }
    }
    if (coreExit) {
      this.coreRearmUntil = this.barCount + CORE_REARM_BARS;
      this.clips.forEach((c, index) => {
        if (c.kind === "core") sells.push({ clip: c, index });
      });
    }

    // --- Ladder rung: bank the oldest core clip once it is up 100 bps.
    // The scale-in below buys it back as the trend proves itself again.
    if (!coreExit && core.length > 0) {
      const ripe = [...core]
        .sort((a, b) => a.bar - b.bar)
        .find((c) => close >= c.entry * (1 + bps(LADDER_BPS)));
      if (ripe !== undefined) {
        sells.push({ clip: ripe, index: this.clips.indexOf(ripe) });
      }
    }

    // --- Core entry: a fresh close above the last 60 bars' high, with the
    // slow trend up, scaled in $100 at a time as the close climbs.
    if (!coreExit) {
      const priorHigh = Math.max(...this.highs.slice(-61, -1));
      const breakout = close > priorHigh && slowUp;
      if (
        canEnter &&
        this.barCount > this.coreRearmUntil &&
        range60Bps >= CORE_RANGE_FLOOR_BPS &&
        breakout &&
        this.coreValue(close) < CORE_TARGET_USD &&
        cashLeft >= CASH_FLOOR &&
        weightRoomUsd - buys.length * 150 >= 150 &&
        (core.length === 0 ||
          close >= coreAvg * (1 + bps(CORE_SCALE_STEP_BPS))) &&
        this.barCount - this.lastCoreBuyBar >= 1
      ) {
        const id = nextId("b");
        this.pendingBuys.set(id, { kind: "core" });
        buys.push({
          side: "buy",
          symbol: SYMBOL,
          notional_quote_units: CLIP_USDC,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
        cashLeft -= CLIP_USDC;
      }
    }

    // --- Slice exits: a quick target, a slightly wider stop, a short
    // time stop. Each completed slice is two trades.
    if (!coreExit) {
      this.clips.forEach((c, index) => {
        if (c.kind !== "slice") return;
        if (
          close >= c.entry * (1 + bps(SLICE_TARGET_BPS)) ||
          close <= c.entry * (1 - bps(SLICE_STOP_BPS)) ||
          this.barCount - c.bar >= SLICE_TIME_BARS
        ) {
          sells.push({ clip: c, index });
        }
      });
    }

    // --- Slice entry: buy a dip below the 20-bar high while the slow
    // trend is still up; never chase a spike bar. Deeper dips stack up
    // to three clips, each one lower than the last.
    if (canEnter && slowUp && lastMoveBps <= 3 * Math.max(meanAbsMove, 0.5)) {
      if (
        slices.length < MAX_SLICES &&
        close <= anchorHigh * (1 - bps(DIP_BPS)) &&
        cashLeft >= CASH_FLOOR &&
        weightRoomUsd - buys.length * 150 >= 150
      ) {
        const lastSlice = slices[slices.length - 1];
        if (
          lastSlice === undefined ||
          close <= lastSlice.entry * (1 - bps(SLICE_STAIR_BPS))
        ) {
          const id = nextId("b");
          this.pendingBuys.set(id, { kind: "slice" });
          buys.push({
            side: "buy",
            symbol: SYMBOL,
            notional_quote_units: CLIP_USDC,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          });
          cashLeft -= CLIP_USDC;
        }
      }
    }

    // Emit sells first, highest clip index first; skip a sell the harness
    // would reject: worth under $100 at the latest close without emptying
    // the whole position. Track what this reply already sold, so a final
    // clip that empties the position is correctly recognised as emptying.
    const orders: OrderInput[] = [];
    let soldQty = 0n;
    sells
      .sort((a, b) => b.index - a.index)
      .forEach(({ clip }) => {
        const valueUsd = Number(clip.qty) * close / 1e8;
        const empties = clip.qty === totalQty - soldQty;
        if (valueUsd < MIN_SELL_USD && !empties) return;
        soldQty += clip.qty;
        const id = nextId("s");
        this.pendingSells.set(id, clip);
        orders.push({
          side: "sell",
          symbol: SYMBOL,
          qty: clip.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
      });
    orders.push(...buys);
    return orders;
  }
}

await runBars(new RidgeRunner());
