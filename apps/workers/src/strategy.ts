import type { Config, FactorKey, MarketSnapshot, Regime, Side, Signal, TradeRecord } from './types.js';
import { atr, bollinger, clamp, ema, last, macdHist, mean, roc, rsi, swings, vwapZ } from './indicators.js';

// ───────────────────────── Alpha-decay tracker ─────────────────────────
export interface Stats { n: number; winRate: number; expR: number; pf: number }
export function stats(ts: TradeRecord[]): Stats {
  const done = ts.filter(t => t.r !== undefined);
  const n = done.length;
  if (!n) return { n: 0, winRate: NaN, expR: NaN, pf: NaN };
  const w = done.filter(t => (t.r as number) > 0);
  const gp = w.reduce((s, t) => s + (t.r as number), 0);
  const gl = done.filter(t => (t.r as number) <= 0).reduce((s, t) => s - (t.r as number), 0);
  return { n, winRate: w.length / n, expR: done.reduce((s, t) => s + (t.r as number), 0) / n, pf: gl === 0 ? (gp > 0 ? Infinity : NaN) : gp / gl };
}

export class AlphaTracker {
  manualOff = new Set<string>();
  constructor(private cfg: Pick<Config, 'alphaMinSamples' | 'alphaDisableExpectancyR' | 'slipBps'>, public history: TradeRecord[] = []) {}
  record(t: TradeRecord) { if (t.r !== undefined) this.history.push(t); if (this.history.length > 2000) this.history.shift(); }
  private withComp(k: string) { return this.history.filter(t => t.components.includes(k)); }
  /** Edge in [0,1]; 0.5 = no information. Penalises recent deterioration vs the prior window. */
  edge(k: string): number {
    const h = this.withComp(k);
    if (h.length < this.cfg.alphaMinSamples / 2) return 0.5;
    const recent = stats(h.slice(-20)).expR, prior = h.length >= 30 ? stats(h.slice(-40, -20)).expR : recent;
    return clamp(0.5 + recent / 2 - 0.1 * Math.max(0, prior - recent));
  }
  disabled(k: string): boolean {
    if (this.manualOff.has(k)) return true;
    const h = this.withComp(k).slice(-30);
    return h.length >= this.cfg.alphaMinSamples && stats(h).expR < this.cfg.alphaDisableExpectancyR;
  }
  /** Position-size multiplier: halves exposure when the overall edge has decayed. */
  exposureMult(): number {
    const s = stats(this.history.slice(-30));
    if (s.n < this.cfg.alphaMinSamples) return 1;
    return s.expR < this.cfg.alphaDisableExpectancyR ? 0.5 : s.expR < 0 ? 0.75 : 1;
  }
  /** Empirical (Laplace-smoothed) win rate among past trades with a similar score. null => uncalibrated. */
  winProb(score: number): number | null {
    const near = this.history.filter(t => Math.abs(t.score - score) <= 7);
    if (near.length < 30) return null;
    return (near.filter(t => (t.r as number) > 0).length + 1) / (near.length + 2);
  }
  report() {
    const by = (key: (t: TradeRecord) => string[]) => {
      const m = new Map<string, TradeRecord[]>();
      for (const t of this.history) for (const k of key(t)) m.set(k, [...(m.get(k) ?? []), t]);
      return Object.fromEntries([...m].map(([k, v]) => [k, { ...stats(v), recent: stats(v.slice(-15)), disabled: this.disabled(k) }]));
    };
    const slips = this.history.slice(-30).map(t => t.slipBps).filter((x): x is number => x !== undefined);
    return {
      overall: stats(this.history), recent: stats(this.history.slice(-20)), exposureMult: this.exposureMult(),
      byComponent: by(t => t.components), bySymbol: by(t => [t.symbol]), byRegime: by(t => [t.regime]),
      slippageDrift: slips.length >= 10 ? mean(slips) - this.cfg.slipBps : null,
    };
  }
}

// ───────────────────────── Regime ─────────────────────────
const ALIGN = (cs: MarketSnapshot['c60'], d: 1 | -1) => {
  const c = cs.map(x => x.c); const e20 = last(ema(c, 20)), e50 = last(ema(c, 50));
  return Number.isFinite(e20) && Number.isFinite(e50) && d * (e20 - e50) > 0 && d * (last(c) - e50) > 0;
};

export function classifyRegime(s: MarketSnapshot, cfg: Config): { regime: Regime; trendDir: 0 | 1 | -1; strong: boolean } {
  const c4 = s.c240.map(x => x.c), a4 = last(atr(s.c240, 14));
  const e20 = last(ema(c4, 20)), e50 = last(ema(c4, 50));
  const dir: 0 | 1 | -1 = ALIGN(s.c240, 1) && ALIGN(s.c60, 1) ? 1 : ALIGN(s.c240, -1) && ALIGN(s.c60, -1) ? -1 : 0;
  const sep = Number.isFinite(a4) && a4 > 0 ? Math.abs(e20 - e50) / a4 : 0;
  const atrs = atr(s.c60, 14).filter(Number.isFinite).slice(-100);
  const pct = atrs.length ? atrs.filter(x => x <= last(atrs)).length / atrs.length : 0.5;
  if (s.spreadBps > cfg.maxSpreadBps * 2 || s.depthUsd < 20_000) return { regime: 'abnormal_liquidity', trendDir: dir, strong: false };
  if (pct > 0.95) return { regime: 'high_vol', trendDir: dir, strong: false };
  if (dir !== 0 && sep > 0.8) return { regime: dir === 1 ? 'strong_bull' : 'strong_bear', trendDir: dir, strong: true };
  if (dir === 0 && sep < 0.5) return { regime: pct < 0.1 ? 'low_vol' : 'range', trendDir: 0, strong: false };
  return { regime: 'transition', trendDir: dir, strong: false };
}

// ───────────────────────── Factor scores (each in [0,1]) ─────────────────────────
function factors(s: MarketSnapshot, d: 1 | -1, reg: ReturnType<typeof classifyRegime>, cfg: Config, alpha: AlphaTracker): Record<FactorKey, number> {
  const c5 = s.c5.map(x => x.c), c15 = s.c15.map(x => x.c);
  // trend
  const t4 = ALIGN(s.c240, d), t1 = ALIGN(s.c60, d);
  const c60 = s.c60.map(x => x.c), e200 = last(ema(c60, 200));
  const trend = (t4 ? 0.5 : 0) + (t1 ? 0.3 : 0) + (Number.isFinite(e200) && d * (last(c60) - e200) > 0 ? 0.2 : 0);
  // momentum (15m MACD + RSI, 5m ROC)
  const h = macdHist(c15), r15 = last(rsi(c15));
  const mom = (d * last(h) > 0 ? 0.4 : 0) + (d * (last(h) - last(h, 1)) > 0 ? 0.2 : 0)
    + ((d === 1 ? r15 >= 50 && r15 <= 70 : r15 >= 30 && r15 <= 50) ? 0.25 : 0) + (d * roc(c5, 10) > 0 ? 0.15 : 0);
  // mean reversion (stretch against d => entry in d), never against a strong trend
  const { z } = vwapZ(s.c5, 96), bb = bollinger(c15), r5 = last(rsi(c5));
  const stretch = clamp((-d * z) / 2.5), bbx = clamp(d === 1 ? (0.3 - bb.pctB) / 0.3 : (bb.pctB - 0.7) / 0.3);
  const rsiX = clamp(d === 1 ? (40 - r5) / 15 : (r5 - 60) / 15);
  let meanRev = 0.5 * stretch + 0.25 * bbx + 0.25 * rsiX;
  if (reg.strong && reg.trendDir === -d) meanRev = Math.min(meanRev, 0.2);
  // liquidity
  const v = s.c5.map(x => x.v), rel = last(v) / (mean(v.slice(-21, -1)) || 1);
  const liquidity = 0.35 * clamp((rel - 0.8) / 1.2) + 0.3 * clamp(1 - s.spreadBps / cfg.maxSpreadBps) + 0.2 * (0.5 + 0.5 * d * s.bookImbalance) + 0.15 * clamp(s.depthUsd / 200_000);
  // structure (15m fractals; only confirmed swings)
  const sw = swings(s.c15, 3), L = sw.lows.slice(-2), H = sw.highs.slice(-2), lc = last(s.c15), px = lc.c;
  let st = 0;
  if (L.length === 2 && H.length === 2) {
    const hl = (L[1] as { p: number }).p > (L[0] as { p: number }).p, hh = (H[1] as { p: number }).p > (H[0] as { p: number }).p;
    st += 0.35 * (d === 1 ? +(hl && hh) : +(!hl && !hh));
  }
  const refLow = last(sw.lows)?.p, refHigh = last(sw.highs)?.p;
  if (d === 1 && refLow !== undefined && lc.l < refLow && lc.c > refLow) st += 0.4;       // sweep + reclaim
  if (d === -1 && refHigh !== undefined && lc.h > refHigh && lc.c < refHigh) st += 0.4;
  if (d === 1 && refHigh !== undefined && px > refHigh) st += 0.25;                          // structure break up
  if (d === -1 && refLow !== undefined && px < refLow) st += 0.25;
  // funding / OI (supporting only; neutral when unavailable)
  let fu = 0.5;
  if (s.fundingRate !== null) fu += clamp((-d * s.fundingRate) / 0.001, -1, 1) * 0.3;
  if (s.oiChangePct !== null) { const pc = roc(c60, 1); fu += (pc * d > 0 && s.oiChangePct > 0 ? 0.2 : pc * d > 0 && s.oiChangePct < 0 ? -0.1 : 0); }
  const f: Record<FactorKey, number> = { trend, momentum: mom, meanRev, liquidity, structure: st, funding: clamp(fu), alpha: 0.5 };
  for (const k of Object.keys(f) as FactorKey[]) { f[k] = clamp(f[k]); if (k !== 'alpha' && alpha.disabled(k)) f[k] = 0; }
  const comps = (Object.keys(f) as FactorKey[]).filter(k => k !== 'alpha' && f[k] >= 0.6);
  f.alpha = comps.length ? mean(comps.map(k => alpha.edge(k))) : 0.5;
  return f;
}

export const roundTripCostFrac = (cfg: Pick<Config, 'feeRate' | 'slipBps'>) => 2 * cfg.feeRate + (2 * cfg.slipBps) / 1e4;
export const breakevenProb = (rr: number, costR: number) => (1 + costR) / (1 + rr);

export function evaluate(s: MarketSnapshot, cfg: Config, alpha: AlphaTracker): Signal {
  const base: Signal = {
    id: `${s.symbol}-${s.now}`, symbol: s.symbol, action: 'NO_TRADE', score: 0, regime: 'transition', components: [],
    factors: { trend: 0, momentum: 0, meanRev: 0, liquidity: 0, structure: 0, funding: 0, alpha: 0 },
    entry: 0, stop: 0, tp: 0, rr: cfg.rr, winProb: null, calibrated: false, breakevenProb: 1,
    createdAt: s.now, expiresAt: s.now + cfg.signalTtlMs, invalidation: [], reasons: [],
  };
  const need = { c5: 120, c15: 120, c60: 210, c240: 60 } as const;
  for (const k of Object.keys(need) as (keyof typeof need)[]) if (s[k].length < need[k]) return { ...base, reasons: [`insufficient ${k} history`] };
  const bad = [...s.c5.slice(-5), ...s.c15.slice(-5)].some(x => !(x.c > 0 && x.h >= x.l && Number.isFinite(x.v)));
  if (bad) return { ...base, reasons: ['invalid candle data'] };

  const reg = classifyRegime(s, cfg); base.regime = reg.regime;
  if (reg.regime === 'abnormal_liquidity') return { ...base, reasons: ['abnormal liquidity / wide spread'] };
  if (reg.regime === 'high_vol') return { ...base, reasons: ['extreme volatility regime: no trade'] };
  if (s.spreadBps > cfg.maxSpreadBps) return { ...base, reasons: [`spread ${s.spreadBps.toFixed(1)}bps > limit`] };

  const cands = ([1, -1] as const).map(d => {
    const f = factors(s, d, reg, cfg, alpha);
    const score = (Object.keys(f) as FactorKey[]).reduce((a, k) => a + f[k] * cfg.weights[k], 0) * 100;
    return { d, f, score };
  }).sort((a, b) => b.score - a.score);
  const best = cands[0] as (typeof cands)[number];
  const out: Signal = { ...base, score: Math.round(best.score * 10) / 10, factors: best.f };
  out.components = (Object.keys(best.f) as FactorKey[]).filter(k => k !== 'alpha' && best.f[k] >= 0.6);
  if (reg.regime === 'transition') out.reasons.push('market in transition: stricter selectivity');
  if (reg.trendDir === -best.d && reg.strong) return { ...out, action: 'NO_TRADE', reasons: ['best setup is against a strong higher-timeframe trend'] };
  if (best.score < cfg.minScore) return { ...out, action: best.score >= cfg.minScore - 10 ? 'WAIT' : 'NO_TRADE', reasons: [`score ${out.score} < ${cfg.minScore}`] };

  // trade plan: structure stop with ATR floor/cap
  const a15 = last(atr(s.c15, 14)), entry = last(s.c5).c, sw = swings(s.c15, 3);
  const ref = best.d === 1 ? last(sw.lows)?.p : last(sw.highs)?.p;
  let dist = ref === undefined ? 1.5 * a15 : best.d === 1 ? entry - ref + 0.2 * a15 : ref - entry + 0.2 * a15;
  dist = Math.max(dist, 1.0 * a15);
  if (!(dist > 0) || dist > 3 * a15) return { ...out, action: 'NO_TRADE', reasons: ['structural stop too far (>3 ATR) or invalid'] };
  const stop = entry - best.d * dist, tp = entry + best.d * cfg.rr * dist;
  const costR = (entry * roundTripCostFrac(cfg)) / dist, pBE = breakevenProb(cfg.rr, costR);
  const wp = alpha.winProb(out.score);
  if (costR > 0.25) return { ...out, action: 'NO_TRADE', reasons: [`costs consume ${(costR * 100).toFixed(0)}% of 1R`] };
  if (wp !== null && wp <= pBE + 0.03) return { ...out, action: 'NO_TRADE', winProb: wp, calibrated: true, breakevenProb: pBE, reasons: ['calibrated win probability does not beat break-even after costs'] };
  const side: Side = best.d === 1 ? 'Buy' : 'Sell';
  return {
    ...out, action: best.d === 1 ? 'LONG' : 'SHORT', side, entry, stop, tp, rr: cfg.rr, winProb: wp, calibrated: wp !== null, breakevenProb: pBE,
    invalidation: [`price crosses ${stop.toFixed(4)}`, 'higher-timeframe trend flips against the trade', 'signal expires'],
    reasons: [...out.reasons, `regime=${reg.regime}`, `components=${out.components.join(',') || 'none'}`, wp === null ? 'win probability uncalibrated (insufficient labelled trades)' : `calibrated p=${wp.toFixed(2)} vs break-even ${pBE.toFixed(2)}`],
  };
}

export function signalStillValid(sig: Signal, price: number, now: number): { ok: boolean; why?: string } {
  if (sig.action !== 'LONG' && sig.action !== 'SHORT') return { ok: false, why: 'not actionable' };
  if (now >= sig.expiresAt) return { ok: false, why: 'expired' };
  const d = sig.side === 'Buy' ? 1 : -1;
  if (d * (price - sig.stop) <= 0) return { ok: false, why: 'stop level already breached' };
  if (d * (sig.tp - price) < (sig.tp - sig.entry) * d * 0.6) return { ok: false, why: 'price already consumed >40% of the move' };
  return { ok: true };
}
