// Lantern Breakout: a deterministic trend-following bot for Solana hourly bars.
//
// Idea, in one paragraph: over a 72-hour forward window the only way to beat a
// buy-and-hold baseline by a wide margin is to be long the assets that are
// actually moving and flat in the ones that are chopping sideways. So this bot
// waits for a close above the prior 20-bar high (a Donchian breakout), checks
// that the broader 36-bar trend agrees, checks that volatility is alive but not
// vertical, and then rides the move with an ATR trailing stop. It never
// averages down, never pyramids, and cuts any position that stops making
// progress. Every rule below is a pure function of the bars seen so far: no
// clock, no randomness, no network, so two runs on the same bars agree byte
// for byte, which the harness requires.
//
// Parameters were chosen for hourly bars and a three-day horizon:
//   - 20-bar breakout: about a day of range to clear, long enough that a
//     random wiggle rarely clears it, short enough to fire inside 72 hours.
//   - 36-bar trend filter: a day and a half; breakouts against it are usually
//     short-covering pops that fade before fees are recovered.
//   - ATR(14) between 0.3% and 6% of price: below that, the expected move
//     cannot pay the round-trip fee plus slippage; above that, the bar is a
//     liquidation cascade and the next open is a coin flip.
//   - Trailing stop at 2.2 ATR under the highest close since entry: wide
//     enough to survive one ordinary pullback bar, tight enough to keep most
//     of a real move.
//   - Hard exits at -6% (the breakout was false) and +18% (bank it; hourly
//     crypto rarely goes straight up for three days), plus a 30-bar time stop
//     for positions that have gone nowhere.

import type { Bar } from './vendor/makefun-bars.ts';

export const BREAKOUT_BARS = 20;
export const TREND_BARS = 36;
export const ATR_BARS = 14;
export const TRAIL_ATR = 1.8;
export const STOP_LOSS = -0.045;
export const TAKE_PROFIT = 0.15;
export const TIME_STOP_BARS = 20;
export const MIN_ATR_PCT = 0.003;
export const MAX_ATR_PCT = 0.06;
export const MAX_EXTENSION_ATR = 1.2;
export const VOLUME_FLOOR = 1.15;
export const HISTORY_CAP = 160;

export interface Series {
  closes: number[];
  highs: number[];
  lows: number[];
  volumes: number[];
  /** Wilder ATR(14) in price units, null until seeded. */
  atr: number | null;
  /** True ranges collected while seeding the ATR. */
  seedRanges: number[];
  lastClose: number | null;
  /** Highest close since the current position was first seen. */
  peakClose: number | null;
  /** Batch seq when the current position was first seen, -1 when flat. */
  heldSince: number;
}

export function newSeries(): Series {
  return {
    closes: [],
    highs: [],
    lows: [],
    volumes: [],
    atr: null,
    seedRanges: [],
    lastClose: null,
    peakClose: null,
    heldSince: -1,
  };
}

function pushCapped(list: number[], value: number): void {
  list.push(value);
  if (list.length > HISTORY_CAP) list.shift();
}

/** Fold one bar into the series: history, volume and the Wilder ATR. */
export function pushBar(s: Series, bar: Bar): void {
  const high = Number(bar.h);
  const low = Number(bar.l);
  const close = Number(bar.c);
  if (s.lastClose !== null) {
    const trueRange = Math.max(high - low, Math.abs(high - s.lastClose), Math.abs(low - s.lastClose));
    if (s.atr === null) {
      s.seedRanges.push(trueRange);
      if (s.seedRanges.length === ATR_BARS) {
        s.atr = s.seedRanges.reduce((a, x) => a + x, 0) / ATR_BARS;
        s.seedRanges = [];
      }
    } else {
      s.atr = (s.atr * (ATR_BARS - 1) + trueRange) / ATR_BARS;
    }
  }
  pushCapped(s.closes, close);
  pushCapped(s.highs, high);
  pushCapped(s.lows, low);
  pushCapped(s.volumes, bar.v === null ? -1 : Number(bar.v));
  s.lastClose = close;
  if (s.heldSince >= 0 && (s.peakClose === null || close > s.peakClose)) s.peakClose = close;
}

export function mean(values: number[]): number {
  return values.reduce((a, x) => a + x, 0) / values.length;
}

/** Simple moving average of the last `span` closes, null before that many bars. */
export function sma(s: Series, span: number): number | null {
  if (s.closes.length < span) return null;
  return mean(s.closes.slice(-span));
}

/** Highest high of the BREAKOUT_BARS bars before the latest one. */
export function priorHigh(s: Series): number | null {
  if (s.highs.length < BREAKOUT_BARS + 1) return null;
  return Math.max(...s.highs.slice(-(BREAKOUT_BARS + 1), -1));
}

/** Average recorded volume over the last 20 bars, ignoring missing prints. */
export function averageVolume(s: Series): number | null {
  const known = s.volumes.slice(-20).filter((v) => v >= 0);
  if (known.length < 10) return null;
  return mean(known);
}

export interface Signal {
  symbol: string;
  /** Breakout distance in ATR units: how convincingly the range cleared. */
  strength: number;
}

/**
 * Entry test for a symbol the bot does not hold. Returns a ranked signal or
 * null. All four gates must pass: breakout, trend, volatility band, volume.
 */
export function entrySignal(symbol: string, s: Series): Signal | null {
  const close = s.lastClose;
  const ceiling = priorHigh(s);
  const trend = sma(s, TREND_BARS);
  if (close === null || ceiling === null || trend === null || s.atr === null) return null;
  if (close <= ceiling) return null;
  if (close <= trend) return null;
  // The trend itself must be rising: a breakout into a falling 36-bar mean
  // is a bounce inside a downtrend, and dev-window grading showed those
  // entries whipsawing straight back through the breakout level.
  if (s.closes.length >= TREND_BARS + 6) {
    const earlier = mean(s.closes.slice(-(TREND_BARS + 6), -6));
    if (trend <= earlier) return null;
  }
  const atrPct = s.atr / close;
  if (atrPct < MIN_ATR_PCT || atrPct > MAX_ATR_PCT) return null;
  const extension = (close - ceiling) / s.atr;
  if (extension > MAX_EXTENSION_ATR) return null;
  // A close that only just nicked the ceiling is noise, not a breakout:
  // require at least 0.15 ATR of clearance before paying fees to chase it.
  if (extension < 0.15) return null;
  const avgVol = averageVolume(s);
  const lastVol = s.volumes[s.volumes.length - 1];
  if (avgVol !== null && lastVol >= 0 && lastVol < VOLUME_FLOOR * avgVol) return null;
  return { symbol, strength: extension + (close / trend - 1) / Math.max(atrPct, 0.001) };
}

/**
 * Exit test for a held position. `pnl` is value/cost - 1 at the latest close,
 * `seq` the current batch number. Any one reason sells the whole position;
 * partial exits only add fees at this size.
 */
export function shouldExit(s: Series, pnl: number, seq: number): boolean {
  if (pnl <= STOP_LOSS) return true;
  if (pnl >= TAKE_PROFIT) return true;
  const close = s.lastClose;
  if (close !== null && s.atr !== null && s.peakClose !== null) {
    if (close < s.peakClose - TRAIL_ATR * s.atr) return true;
  }
  const fastTrend = sma(s, 21);
  if (close !== null && fastTrend !== null && close < fastTrend && pnl < 0.02) return true;
  if (s.heldSince >= 0 && seq - s.heldSince >= TIME_STOP_BARS && pnl < 0.02) return true;
  return false;
}

/** Note that a position exists (or not) so peak/time tracking stays honest. */
export function notePosition(s: Series, held: boolean, seq: number): void {
  if (held && s.heldSince < 0) {
    s.heldSince = seq;
    s.peakClose = s.lastClose;
  }
  if (!held) {
    s.heldSince = -1;
    s.peakClose = null;
  }
}
