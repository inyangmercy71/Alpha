/* Backtester: no look-ahead (decisions use confirmed candles; fills at NEXT open), conservative SL-before-TP in ambiguous candles,
 * taker fees, slippage, funding estimate, compounding, daily-loss & consecutive-loss limits, IS/OOS split, walk-forward folds,
 * parameter sensitivity and Monte-Carlo trade-order resampling.
 * Limitation: historical order-book, funding and OI are unavailable here, so those factors are neutral and spread/depth are assumed. */
import { Bybit } from './bybit.js';
import { mean } from './indicators.js';
import { floorToStep, sizePosition, utcDay } from './risk.js';
import { AlphaTracker, evaluate, signalStillValid, stats } from './strategy.js';
import { loadConfig, type Candle, type Config, type Instrument, type MarketSnapshot, type TradeRecord } from './types.js';

const MIN = 6e4;
function aggregate(c5: Candle[], tfMin: number): Candle[] {
  const ms = tfMin * MIN, out: Candle[] = []; let cur: Candle | null = null; let n = 0;
  for (const c of c5) {
    const b = Math.floor(c.t / ms) * ms;
    if (!cur || cur.t !== b) { if (cur && n === tfMin / 5) out.push(cur); cur = { ...c, t: b }; n = 1; }
    else { cur.h = Math.max(cur.h, c.h); cur.l = Math.min(cur.l, c.l); cur.c = c.c; cur.v += c.v; n++; }
  }
  if (cur && n === tfMin / 5) out.push(cur);
  return out;
}

export interface BtTrade extends TradeRecord { t: number; equityAfter: number }
export function runBacktest(c5: Candle[], cfg: Config, symbol: string, inst: Instrument): BtTrade[] {
  const c15 = aggregate(c5, 15), c60 = aggregate(c5, 60), c240 = aggregate(c5, 240);
  const alpha = new AlphaTracker(cfg); const trades: BtTrade[] = [];
  let equity = cfg.initialCapital, day = '', dayStart = equity, consec = 0, halted = false, i = 260;
  const upTo = (cs: Candle[], ms: number, t: number) => { let n = cs.length; while (n > 0 && (cs[n - 1] as Candle).t + ms > t) n--; return cs.slice(Math.max(0, n - 250), n); };
  while (i < c5.length - 2) {
    const now = (c5[i] as Candle).t + 5 * MIN; // candle i is closed at this moment
    const d0 = utcDay(now); if (d0 !== day) { day = d0; dayStart = equity; halted = false; }
    if (halted || consec >= cfg.maxConsecLosses) { if (consec >= cfg.maxConsecLosses && d0 !== utcDay((c5[i - 1] as Candle).t + 5 * MIN)) consec = 0; i++; continue; } // streak pause lasts until next UTC day
    const snap: MarketSnapshot = { symbol, c5: c5.slice(i - 249, i + 1), c15: upTo(c15, 15 * MIN, now), c60: upTo(c60, 60 * MIN, now), c240: upTo(c240, 240 * MIN, now),
      spreadBps: 1.5, depthUsd: 1e6, bookImbalance: 0, fundingRate: null, oiChangePct: null, now };
    const sig = evaluate(snap, cfg, alpha);
    if (sig.action !== 'LONG' && sig.action !== 'SHORT') { i += 1; continue; }
    const nx = c5[i + 1] as Candle, d = sig.side === 'Buy' ? 1 : -1;
    const fill = nx.o * (1 + (d * cfg.slipBps) / 1e4);
    if (!signalStillValid(sig, fill, nx.t).ok) { i++; continue; }
    const sz = sizePosition({ equity, availableMargin: equity, entry: fill, stop: sig.stop, inst, riskPct: cfg.riskPerTrade, feeRate: cfg.feeRate, slipBps: cfg.slipBps, maxLeverage: cfg.maxLeverage, exposureMult: alpha.exposureMult() });
    if (!sz.ok) { i++; continue; }
    let stop = sig.stop, be = false, exit = NaN, reason = 'time-stop', j = i + 1; const R = Math.abs(fill - sig.stop);
    for (; j < Math.min(c5.length, i + 1 + 288); j++) {
      const c = c5[j] as Candle, sl = d === 1 ? c.l <= stop : c.h >= stop, tp = d === 1 ? c.h >= sig.tp : c.l <= sig.tp;
      if (sl) { exit = stop - (d * stop * cfg.slipBps) / 1e4; reason = be ? 'break-even' : 'stop-loss'; break; }   // SL first: conservative
      if (tp) { exit = sig.tp; reason = 'take-profit'; break; }
      if (!be && d * ((d === 1 ? c.h : c.l) - fill) >= R) { stop = fill + d * fill * 2 * cfg.feeRate; be = true; }
    }
    if (Number.isNaN(exit)) { j = Math.min(j, c5.length - 1); exit = (c5[j] as Candle).c; }
    const hrs = ((j - i) * 5) / 60, funding = sz.qty * fill * 0.0001 * (hrs / 8) * d;
    const fees = (fill + exit) * sz.qty * cfg.feeRate, pnl = d * (exit - fill) * sz.qty - fees - funding;
    equity += pnl; const r = pnl / sz.riskUsd;
    const t: BtTrade = { id: sig.id, symbol, side: sig.side!, entry: fill, stop: sig.stop, tp: sig.tp, initialStop: sig.stop, qty: sz.qty, leverage: sz.leverage, riskUsd: sz.riskUsd, opened: nx.t,
      closed: (c5[j] as Candle).t, exit, pnl, fees, funding, r, reason, score: sig.score, regime: sig.regime, components: sig.components, mode: 'paper', t: (c5[j] as Candle).t, equityAfter: equity };
    trades.push(t); alpha.record(t); consec = r > 0 ? 0 : consec + 1;
    if ((dayStart - equity) / dayStart >= cfg.maxDailyLoss) halted = true;
    i = j + 1;
  }
  return trades;
}

export function metrics(trades: BtTrade[], start: number) {
  const s = stats(trades); let peak = start, mdd = 0, eq = start, consec = 0, maxConsec = 0;
  const daily = new Map<string, number>();
  for (const t of trades) { eq += t.pnl ?? 0; peak = Math.max(peak, eq); mdd = Math.max(mdd, 1 - eq / peak); consec = (t.r ?? 0) > 0 ? 0 : consec + 1; maxConsec = Math.max(maxConsec, consec); daily.set(utcDay(t.t), (daily.get(utcDay(t.t)) ?? 0) + (t.pnl ?? 0)); }
  const dr = [...daily.values()].map(x => x / start), m = mean(dr), sd = Math.sqrt(mean(dr.map(x => (x - m) ** 2))), dd = Math.sqrt(mean(dr.map(x => Math.min(x, 0) ** 2)));
  const w = trades.filter(t => (t.pnl ?? 0) > 0), l = trades.filter(t => (t.pnl ?? 0) <= 0);
  return { trades: s.n, winRate: s.winRate, profitFactor: s.pf, expectancyR: s.expR, netProfit: eq - start, maxDrawdown: mdd, sharpe: sd > 0 ? (m / sd) * Math.sqrt(365) : NaN, sortino: dd > 0 ? (m / dd) * Math.sqrt(365) : NaN,
    avgWin: w.length ? mean(w.map(t => t.pnl as number)) : 0, avgLoss: l.length ? mean(l.map(t => t.pnl as number)) : 0, maxConsecLosses: maxConsec, totalCosts: trades.reduce((a, t) => a + (t.fees ?? 0) + (t.funding ?? 0), 0) };
}

export function monteCarlo(rs: number[], risk: number, runs = 1000, start = 100) {
  const fin: number[] = [], dds: number[] = [];
  for (let k = 0; k < runs; k++) {
    const a = [...rs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j] as number, a[i] as number]; }
    let e = start, p = start, dd = 0; for (const r of a) { e *= 1 + r * risk; p = Math.max(p, e); dd = Math.max(dd, 1 - e / p); } fin.push(e); dds.push(dd);
  }
  const q = (x: number[], p: number) => [...x].sort((u, v) => u - v)[Math.floor(p * (x.length - 1))] as number;
  return { finalEquityP5: q(fin, 0.05), finalEquityP50: q(fin, 0.5), maxDDP50: q(dds, 0.5), maxDDP95: q(dds, 0.95), probDD30: dds.filter(x => x > 0.3).length / runs };
}

export function verdict(oos: ReturnType<typeof metrics>) {
  if (oos.trades < 30) return 'INCONCLUSIVE: fewer than 30 out-of-sample trades';
  if (!(oos.expectancyR > 0) || !(oos.profitFactor > 1.1)) return 'REJECT: out-of-sample expectancy/profit factor not positive after costs';
  return 'PASS (necessary, not sufficient): confirm with paper/testnet before live';
}

async function fetchHistory(api: Bybit, symbol: string, days: number): Promise<Candle[]> {
  const out: Candle[] = []; let end = Date.now(); const stopAt = end - days * 864e5;
  while (end > stopAt) { const b = await api.candles(symbol, '5', 1000, end); if (!b.length) break; out.unshift(...b); end = (b[0] as Candle).t - 1; await new Promise(r => setTimeout(r, 120)); }
  return out.filter((c, i, a) => c.t >= stopAt && (i === 0 || c.t !== (a[i - 1] as Candle).t));
}

if (process.argv[1]?.endsWith('backtest.ts') || process.argv[1]?.endsWith('backtest.js')) {
  const arg = (k: string, d: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? (process.argv[i + 1] as string) : d; };
  const cfg = loadConfig({ ...process.env, DASHBOARD_API_SECRET: 'x'.repeat(32), BYBIT_API_KEY: '', BYBIT_API_SECRET: '' });
  const api = new Bybit(cfg), days = Number(arg('days', '90'));
  for (const symbol of arg('symbols', 'BTCUSDT,ETHUSDT,SOLUSDT').split(',')) {
    const inst = await api.instrument(symbol), c5 = await fetchHistory(api, symbol, days);
    const all = runBacktest(c5, cfg, symbol, inst), cut = (c5[0] as Candle).t + (c5.length * 5 * MIN) * 0.7;
    const IS = all.filter(t => t.t < cut), OOS = all.filter(t => t.t >= cut), fold = Math.ceil(all.length / 4);
    console.log(`\n===== ${symbol}: ${c5.length} candles / ${days}d =====`);
    console.log('ALL', metrics(all, cfg.initialCapital)); console.log('IN-SAMPLE (70%)', metrics(IS, cfg.initialCapital));
    const o = metrics(OOS, cfg.initialCapital); console.log('OUT-OF-SAMPLE (30%)', o);
    console.log('WALK-FORWARD folds (fixed params; checks stability):', [0, 1, 2, 3].map(k => { const m = metrics(all.slice(k * fold, (k + 1) * fold), cfg.initialCapital); return { n: m.trades, expR: +m.expectancyR.toFixed(2), pf: +m.profitFactor.toFixed(2) }; }));
    if (all.length) console.log('MONTE CARLO', monteCarlo(all.map(t => t.r as number), cfg.riskPerTrade));
    if (process.argv.includes('--sweep')) for (const ms of [70, 75, 80]) for (const rr of [2, 2.5, 3]) { const m = metrics(runBacktest(c5, { ...cfg, minScore: ms, rr }, symbol, inst), cfg.initialCapital); console.log(`sweep minScore=${ms} rr=${rr}: n=${m.trades} expR=${m.expectancyR.toFixed(2)} pf=${m.profitFactor.toFixed(2)} mdd=${(m.maxDrawdown * 100).toFixed(1)}%`); }
    console.log('VERDICT:', verdict(o), '| win rate is reported, never optimised alone');
  }
}
void floorToStep;
