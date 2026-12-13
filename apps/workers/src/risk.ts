import type { Config, Instrument, Side } from './types.js';

export const floorToStep = (x: number, step: number) => Math.floor(x / step + 1e-9) * step;
export const roundToTick = (x: number, tick: number) => Number((Math.round(x / tick) * tick).toFixed(10));
export const decimals = (step: number) => (String(step).split('.')[1] ?? '').length;

export interface SizeInput {
  equity: number; availableMargin: number; entry: number; stop: number; inst: Instrument;
  riskPct: number; feeRate: number; slipBps: number; maxLeverage: number; exposureMult?: number; openMarginUsed?: number;
}
export type SizeResult = { ok: true; qty: number; leverage: number; notional: number; riskUsd: number; feesUsd: number; liqDistPct: number }
  | { ok: false; reason: string };

/**
 * qty = riskAmount / (stopDistance + entry*(round-trip fees + slippage)); then rounded DOWN to the exchange step.
 * Leverage is derived from the position (lowest that fits the margin budget), never chosen independently.
 */
export function sizePosition(i: SizeInput): SizeResult {
  const dist = Math.abs(i.entry - i.stop);
  if (!(i.entry > 0) || !(dist > 0) || !Number.isFinite(dist)) return { ok: false, reason: 'invalid entry/stop' };
  if (i.inst.status !== 'Trading') return { ok: false, reason: `instrument status ${i.inst.status}` };
  const riskAmt = i.equity * i.riskPct * (i.exposureMult ?? 1);
  const perUnit = dist + i.entry * (2 * i.feeRate + (2 * i.slipBps) / 1e4);
  let qty = floorToStep(Math.min(riskAmt / perUnit, i.inst.maxQty), i.inst.qtyStep);
  if (qty < i.inst.minQty) return { ok: false, reason: `risk budget ${riskAmt.toFixed(2)} USDT too small for min order ${i.inst.minQty} (stop too wide for this account)` };
  const notional = qty * i.entry;
  const marginBudget = Math.min(i.availableMargin * 0.5, i.equity * 0.5); // never commit more than half of free margin
  if (marginBudget <= 0) return { ok: false, reason: 'no margin available' };
  const cap = Math.min(i.maxLeverage, i.inst.maxLeverage);
  let lev = Math.max(1, Math.ceil(notional / marginBudget));
  if (lev > cap) {
    qty = floorToStep((marginBudget * cap) / i.entry, i.inst.qtyStep); lev = cap; // shrink size, never raise leverage past the cap
    if (qty < i.inst.minQty) return { ok: false, reason: 'insufficient margin at max leverage' };
  }
  const n2 = qty * i.entry;
  const liqDistPct = 1 / lev - 0.006; // conservative: ~0.5% maintenance margin + fee buffer
  if (liqDistPct < (2 * dist) / i.entry) return { ok: false, reason: 'liquidation too close to stop at required leverage' };
  const feesUsd = n2 * 2 * i.feeRate, slipUsd = n2 * (2 * i.slipBps) / 1e4;
  const riskUsd = qty * dist + feesUsd + slipUsd;
  if (riskUsd > riskAmt * 1.02) return { ok: false, reason: 'rounded size exceeds risk budget' }; // hard guard
  return { ok: true, qty, leverage: lev, notional: n2, riskUsd, feesUsd, liqDistPct };
}

export interface RiskState {
  dayKey: string; dayStartEquity: number; consecLosses: number; killed: boolean; pausedEntries: boolean;
  dailyHalted: boolean; haltReason?: string;
}
export const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

export class RiskGate {
  constructor(private cfg: Config, public s: RiskState) {}
  static fresh(equity: number, now: number): RiskState {
    return { dayKey: utcDay(now), dayStartEquity: equity, consecLosses: 0, killed: false, pausedEntries: false, dailyHalted: false };
  }
  /** Call with exchange equity (includes unrealized PnL, fees, funding). */
  rollDay(equity: number, now: number) {
    if (utcDay(now) !== this.s.dayKey) { this.s.dayKey = utcDay(now); this.s.dayStartEquity = equity; this.s.dailyHalted = false; this.s.haltReason = undefined; }
  }
  update(equity: number, now: number) {
    this.rollDay(equity, now);
    const loss = (this.s.dayStartEquity - equity) / this.s.dayStartEquity;
    if (!this.s.dailyHalted && loss >= this.cfg.maxDailyLoss) { this.s.dailyHalted = true; this.s.haltReason = `daily loss ${(loss * 100).toFixed(2)}% >= ${(this.cfg.maxDailyLoss * 100).toFixed(1)}%`; }
    return loss;
  }
  onTradeClosed(r: number) { this.s.consecLosses = r > 0 ? 0 : this.s.consecLosses + 1; }
  resetAfterAuthorisedAction(equity: number) { this.s.dailyHalted = false; this.s.consecLosses = 0; this.s.haltReason = undefined; this.s.dayStartEquity = equity; }
  canOpen(o: { open: { symbol: string; side: Side }[]; symbol: string; side: Side }): { ok: boolean; reason?: string } {
    const s = this.s;
    if (s.killed) return { ok: false, reason: 'kill switch active' };
    if (s.pausedEntries) return { ok: false, reason: 'entries paused' };
    if (s.dailyHalted) return { ok: false, reason: s.haltReason ?? 'daily loss limit' };
    if (s.consecLosses >= this.cfg.maxConsecLosses) return { ok: false, reason: `${s.consecLosses} consecutive losses` };
    if (o.open.length >= this.cfg.maxOpen) return { ok: false, reason: 'max open positions' };
    if (o.open.some(p => p.symbol === o.symbol)) return { ok: false, reason: 'duplicate exposure on symbol' };
    if (o.open.filter(p => p.side === o.side).length >= this.cfg.maxSameDirection) return { ok: false, reason: 'correlated same-direction exposure limit' };
    return { ok: true };
  }
}
