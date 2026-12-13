import test from 'node:test';
import assert from 'node:assert/strict';
import { ema, rsi, atr, macdHist } from '../apps/worker/src/indicators.ts';
import { sizePosition, RiskGate, floorToStep, roundToTick } from '../apps/worker/src/risk.ts';
import { AlphaTracker, breakevenProb, evaluate, signalStillValid, stats } from '../apps/worker/src/strategy.ts';
import { loadConfig, type Candle, type Instrument, type MarketSnapshot, type TradeRecord } from '../apps/worker/src/types.ts';

const cfg = loadConfig({ DASHBOARD_API_SECRET: 'x'.repeat(40) });
const btc: Instrument = { symbol: 'BTCUSDT', tickSize: 0.1, qtyStep: 0.001, minQty: 0.001, maxQty: 100, maxLeverage: 100, status: 'Trading' };
const sizeIn = { equity: 100, availableMargin: 100, entry: 60000, stop: 59400, inst: btc, riskPct: 0.02, feeRate: 0.00055, slipBps: 3, maxLeverage: 10 };

test('indicators: EMA of constant is constant; RSI of rising series is 100; ATR positive', () => {
  assert.equal(ema(Array(30).fill(5), 10).at(-1), 5);
  assert.equal(rsi(Array.from({ length: 40 }, (_, i) => i), 14).at(-1), 100);
  const cs: Candle[] = Array.from({ length: 40 }, (_, i) => ({ t: i, o: 100, h: 102, l: 98, c: 100, v: 1 }));
  assert.ok((atr(cs).at(-1) as number) > 3.9);
  assert.ok(Number.isFinite(macdHist(Array.from({ length: 80 }, (_, i) => i)).at(-1) as number));
});

test('rounding helpers respect exchange steps', () => {
  assert.equal(floorToStep(0.0079, 0.001), 0.007);
  assert.equal(roundToTick(100.04, 0.1), 100);
});

test('position sizing: total planned loss (incl. fees+slippage) never exceeds 2% equity', () => {
  const r = sizePosition(sizeIn);
  assert.ok(r.ok); if (!r.ok) return;
  assert.ok(r.riskUsd <= 100 * 0.02 * 1.02, `risk ${r.riskUsd}`);
  assert.ok(r.leverage >= 1 && r.leverage <= 10);
  assert.ok(r.qty >= btc.minQty && Math.abs(r.qty / btc.qtyStep - Math.round(r.qty / btc.qtyStep)) < 1e-9);
});

test('position sizing: rejects when min order would exceed risk budget (never rounds up)', () => {
  const r = sizePosition({ ...sizeIn, stop: 54000 }); // 10% stop -> qty < minQty
  assert.equal(r.ok, false);
});

test('position sizing: rejects halted instruments and invalid stops', () => {
  assert.equal(sizePosition({ ...sizeIn, inst: { ...btc, status: 'Closed' } }).ok, false);
  assert.equal(sizePosition({ ...sizeIn, stop: sizeIn.entry }).ok, false);
});

test('leverage is capped and size shrinks instead of exceeding the cap', () => {
  const r = sizePosition({ ...sizeIn, equity: 100, availableMargin: 20, stop: 59700, maxLeverage: 3 });
  if (r.ok) assert.ok(r.leverage <= 3 && r.notional <= 20 * 0.5 * 3 + 60000 * btc.qtyStep);
});

test('risk gate: daily loss halts entries and counts unrealized loss via equity', () => {
  const g = new RiskGate(cfg, RiskGate.fresh(100, Date.now()));
  g.update(97, Date.now()); assert.equal(g.canOpen({ open: [], symbol: 'BTCUSDT', side: 'Buy' }).ok, true);
  g.update(95.9, Date.now()); assert.equal(g.s.dailyHalted, true);
  assert.equal(g.canOpen({ open: [], symbol: 'BTCUSDT', side: 'Buy' }).ok, false);
});

test('risk gate: consecutive losses, duplicates, correlation, max positions, kill switch', () => {
  const g = new RiskGate(cfg, RiskGate.fresh(100, Date.now()));
  assert.equal(g.canOpen({ open: [{ symbol: 'BTCUSDT', side: 'Buy' }], symbol: 'BTCUSDT', side: 'Sell' }).ok, false);
  assert.equal(g.canOpen({ open: [{ symbol: 'BTCUSDT', side: 'Buy' }], symbol: 'ETHUSDT', side: 'Buy' }).ok, false); // same-direction cap
  assert.equal(g.canOpen({ open: [{ symbol: 'BTCUSDT', side: 'Buy' }], symbol: 'ETHUSDT', side: 'Sell' }).ok, true);
  g.onTradeClosed(-1); g.onTradeClosed(-1); g.onTradeClosed(-1);
  assert.equal(g.canOpen({ open: [], symbol: 'SOLUSDT', side: 'Buy' }).ok, false);
  g.resetAfterAuthorisedAction(100); g.s.killed = true;
  assert.equal(g.canOpen({ open: [], symbol: 'SOLUSDT', side: 'Buy' }).ok, false);
});

test('signal expiry and invalidation', () => {
  const sig = { action: 'LONG', side: 'Buy', entry: 100, stop: 98, tp: 104, expiresAt: 1000 } as any;
  assert.equal(signalStillValid(sig, 100, 500).ok, true);
  assert.equal(signalStillValid(sig, 100, 1000).why, 'expired');
  assert.equal(signalStillValid(sig, 97.9, 500).why, 'stop level already breached');
  assert.equal(signalStillValid(sig, 102, 500).ok, false); // 50% of move consumed
});

const mk = (r: number, comp: string, score = 80): TradeRecord => ({ id: String(Math.random()), symbol: 'BTCUSDT', side: 'Buy', entry: 1, stop: 1, tp: 1, initialStop: 1, qty: 1, leverage: 1, riskUsd: 1, opened: 0, closed: 1, r, pnl: r, mode: 'paper', score, regime: 'range', components: [comp] });

test('alpha decay: disables a decayed component, leaves healthy ones, halves exposure', () => {
  const a = new AlphaTracker(cfg);
  for (let i = 0; i < 25; i++) { a.record(mk(-1, 'momentum')); a.record(mk(i % 2 ? 2 : -1, 'trend')); }
  assert.equal(a.disabled('momentum'), true);
  assert.equal(a.disabled('trend'), false);
  assert.ok(a.edge('momentum') < 0.5);
  assert.ok(a.exposureMult() < 1);
  a.manualOff.add('trend'); assert.equal(a.disabled('trend'), true);
});

test('win probability stays null (uncalibrated) without enough samples; empirical once available', () => {
  const a = new AlphaTracker(cfg);
  for (let i = 0; i < 10; i++) a.record(mk(2, 'trend', 80));
  assert.equal(a.winProb(80), null);
  for (let i = 0; i < 30; i++) a.record(mk(i % 4 === 0 ? 2 : -1, 'trend', 80));
  const p = a.winProb(80); assert.ok(p !== null && p > 0 && p < 1);
  assert.ok(Math.abs(breakevenProb(2, 0) - 1 / 3) < 1e-9);
});

test('stats: profit factor and expectancy', () => {
  const s = stats([mk(2, 'a'), mk(-1, 'a'), mk(-1, 'a'), mk(2, 'a')]);
  assert.equal(s.winRate, 0.5); assert.equal(s.expR, 0.5); assert.equal(s.pf, 2);
});

function synth(n: number, step: number, drift: number, start = 100): Candle[] {
  let p = start; const out: Candle[] = [];
  for (let i = 0; i < n; i++) { const o = p; p = p * (1 + drift + Math.sin(i / 5) * 0.002); out.push({ t: i * step, o, h: Math.max(o, p) * 1.001, l: Math.min(o, p) * 0.999, c: p, v: 100 + (i % 7) * 10 }); }
  return out;
}

test('evaluate: never emits an actionable signal without valid stop/tp/expiry, and rejects thin data / wide spread', () => {
  const snap: MarketSnapshot = { symbol: 'BTCUSDT', c5: synth(250, 3e5, 0.0003), c15: synth(250, 9e5, 0.0006), c60: synth(250, 36e5, 0.001), c240: synth(250, 144e5, 0.002),
    spreadBps: 1, depthUsd: 500_000, bookImbalance: 0.1, fundingRate: 0.0001, oiChangePct: 0.01, now: 1_000_000 };
  const s = evaluate(snap, { ...cfg, minScore: 0 }, new AlphaTracker(cfg));
  if (s.action === 'LONG' || s.action === 'SHORT') {
    const d = s.side === 'Buy' ? 1 : -1;
    assert.ok(d * (s.entry - s.stop) > 0 && d * (s.tp - s.entry) > 0);
    assert.ok(Math.abs((s.tp - s.entry) / (s.entry - s.stop)) >= 2 - 1e-9);
    assert.ok(s.expiresAt > s.createdAt && s.invalidation.length > 0 && s.calibrated === false && s.winProb === null);
  }
  assert.equal(evaluate({ ...snap, c240: snap.c240.slice(0, 10) }, cfg, new AlphaTracker(cfg)).action, 'NO_TRADE');
  assert.equal(evaluate({ ...snap, spreadBps: 50 }, cfg, new AlphaTracker(cfg)).action, 'NO_TRADE');
});
