import type { Candle } from './types.js';

export const last = <T>(a: readonly T[], k = 0): T => a[a.length - 1 - k] as T;
export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
export const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
export const stdev = (a: number[]) => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))); };

export function ema(v: number[], n: number): number[] {
  const out = new Array<number>(v.length).fill(NaN);
  if (v.length < n) return out;
  const k = 2 / (n + 1);
  let e = mean(v.slice(0, n));
  out[n - 1] = e;
  for (let i = n; i < v.length; i++) { e = (v[i] as number) * k + e * (1 - k); out[i] = e; }
  return out;
}

export function rsi(c: number[], n = 14): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  if (c.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = (c[i] as number) - (c[i - 1] as number); d >= 0 ? (g += d) : (l -= d); }
  g /= n; l /= n;
  out[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = n + 1; i < c.length; i++) {
    const d = (c[i] as number) - (c[i - 1] as number);
    g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

export function atr(cs: Candle[], n = 14): number[] {
  const out = new Array<number>(cs.length).fill(NaN);
  if (cs.length <= n) return out;
  const tr = cs.map((x, i) => i === 0 ? x.h - x.l : Math.max(x.h - x.l, Math.abs(x.h - (cs[i - 1] as Candle).c), Math.abs(x.l - (cs[i - 1] as Candle).c)));
  let a = mean(tr.slice(1, n + 1));
  out[n] = a;
  for (let i = n + 1; i < cs.length; i++) { a = (a * (n - 1) + (tr[i] as number)) / n; out[i] = a; }
  return out;
}

export function macdHist(c: number[], f = 12, s = 26, sig = 9): number[] {
  const ef = ema(c, f), es = ema(c, s);
  const line = ef.map((x, i) => x - (es[i] as number));
  const first = line.findIndex(x => Number.isFinite(x));
  const out = new Array<number>(c.length).fill(NaN);
  if (first < 0) return out;
  const sg = ema(line.slice(first), sig);
  for (let i = 0; i < sg.length; i++) out[first + i] = (line[first + i] as number) - (sg[i] as number);
  return out;
}

export function bollinger(c: number[], n = 20, k = 2) {
  const w = c.slice(-n); const m = mean(w), sd = stdev(w);
  const lo = m - k * sd, hi = m + k * sd, px = last(c);
  return { mid: m, lo, hi, pctB: hi === lo ? 0.5 : (px - lo) / (hi - lo) };
}

/** Rolling VWAP over the last n candles and the z-score of the last close against it. */
export function vwapZ(cs: Candle[], n = 96) {
  const w = cs.slice(-n);
  let pv = 0, vv = 0;
  for (const x of w) { const tp = (x.h + x.l + x.c) / 3; pv += tp * x.v; vv += x.v; }
  const vwap = vv > 0 ? pv / vv : last(w).c;
  const sd = stdev(w.map(x => x.c - vwap));
  return { vwap, z: sd > 0 ? (last(w).c - vwap) / sd : 0 };
}

export const roc = (c: number[], n = 10) => c.length > n ? (last(c) / (c[c.length - 1 - n] as number) - 1) : 0;

/** Fractal swings (confirmed: need `w` candles on each side). */
export function swings(cs: Candle[], w = 3) {
  const highs: { i: number; p: number }[] = [], lows: { i: number; p: number }[] = [];
  for (let i = w; i < cs.length - w; i++) {
    const x = cs[i] as Candle; let h = true, l = true;
    for (let j = 1; j <= w; j++) {
      if ((cs[i - j] as Candle).h >= x.h || (cs[i + j] as Candle).h > x.h) h = false;
      if ((cs[i - j] as Candle).l <= x.l || (cs[i + j] as Candle).l < x.l) l = false;
    }
    if (h) highs.push({ i, p: x.h });
    if (l) lows.push({ i, p: x.l });
  }
  return { highs, lows };
}
