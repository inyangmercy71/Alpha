import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Bybit } from './bybit.js';
import { atr, last } from './indicators.js';
import { RiskGate, roundToTick, sizePosition, utcDay, type RiskState } from './risk.js';
import { AlphaTracker, classifyRegime, evaluate, signalStillValid, stats } from './strategy.js';
import type { Candle, Config, MarketSnapshot, Signal, Tf, TradeRecord } from './types.js';

interface Persist {
  risk: RiskState; trades: TradeRecord[]; signals: Record<string, Signal>; events: { t: number; level: string; msg: string }[];
  curve: { t: number; equity: number }[]; liveArmed: boolean; paused: boolean; running: boolean;
  disabledSymbols: string[]; disabledComponents: string[]; approved: string[]; protectiveVerified: boolean;
  intents: Record<string, number>; overrides: Partial<Pick<Config, 'riskPerTrade' | 'maxDailyLoss' | 'minScore' | 'maxOpen' | 'maxLeverage'>>;
}

/** Durable JSON store with atomic writes (tmp + rename). DATA_DIR must be a persistent volume. */
export class Store {
  d: Persist; private file: string;
  constructor(dir: string, equity: number) {
    mkdirSync(dir, { recursive: true }); this.file = join(dir, 'state.json');
    const fresh: Persist = { risk: RiskGate.fresh(equity, Date.now()), trades: [], signals: {}, events: [], curve: [], liveArmed: false, paused: false, running: true,
      disabledSymbols: [], disabledComponents: [], approved: [], protectiveVerified: false, intents: {}, overrides: {} };
    this.d = existsSync(this.file) ? { ...fresh, ...JSON.parse(readFileSync(this.file, 'utf8')) } : fresh;
  }
  save() { const t = this.file + '.tmp'; writeFileSync(t, JSON.stringify(this.d)); renameSync(t, this.file); }
}

const TF_MS: Record<Tf, number> = { '5': 3e5, '15': 9e5, '60': 36e5, '240': 144e5 };
const sig4 = (x: number) => Number(x.toPrecision(6));

export class Engine {
  api: Bybit; store: Store; alpha: AlphaTracker; gate: RiskGate; timer?: NodeJS.Timeout; busy = false;
  acct = { equity: 0, available: 0, upl: 0 }; universe: string[]; lastCycle = 0; lastError = ''; preflightResult: { name: string; ok: boolean; detail: string }[] = [];
  private htf = new Map<string, { at: number; c60: Candle[]; c240: Candle[] }>(); private oi = new Map<string, { at: number; v: number | null }>();
  private lastScan = 0; private haltHandled = false; private mode: 'paper' | 'live';

  constructor(public cfg: Config) {
    this.api = new Bybit(cfg);
    this.store = new Store(cfg.dataDir, cfg.initialCapital);
    Object.assign(cfg, this.store.d.overrides);
    this.alpha = new AlphaTracker(cfg, this.store.d.trades.filter(t => t.closed && t.mode === (cfg.paper ? 'paper' : 'live')));
    this.store.d.disabledComponents.forEach(k => this.alpha.manualOff.add(k));
    this.gate = new RiskGate(cfg, this.store.d.risk);
    this.universe = [...cfg.symbols]; this.mode = cfg.paper ? 'paper' : 'live';
  }

  log(level: 'info' | 'warn' | 'critical', msg: string) {
    const m = msg.split(this.cfg.apiSecret || '\u0000').join('***');
    console.log(JSON.stringify({ t: new Date().toISOString(), level, msg: m }));
    this.store.d.events.push({ t: Date.now(), level, msg: m }); if (this.store.d.events.length > 300) this.store.d.events.shift();
  }
  private get openTrades() { return this.store.d.trades.filter(t => !t.closed && t.mode === this.mode); }

  // ───────── lifecycle
  async start() {
    if (this.mode === 'live' || this.cfg.apiKey) await this.api.syncClock().catch(e => this.log('warn', 'clock sync failed: ' + e.message));
    if (this.mode === 'live') { await this.reconcileLive(true); this.store.d.liveArmed = this.store.d.liveArmed && this.cfg.tradingEnabled; }
    this.log('info', `engine started mode=${this.mode} testnet=${this.cfg.testnet} symbols=${this.universe.join(',')}`);
    if (this.store.d.running) this.schedule();
    this.store.save();
  }
  private schedule() { clearInterval(this.timer); this.store.d.running = true; this.timer = setInterval(() => void this.cycle(), 30_000); void this.cycle(); }
  stop() { clearInterval(this.timer); this.store.d.running = false; this.log('warn', 'bot stopped (exchange-side SL/TP remain active; local management halted)'); this.store.save(); }
  resume() { this.store.d.paused = false; this.gate.s.pausedEntries = false; if (!this.store.d.running) this.schedule(); this.store.save(); }
  pause() { this.gate.s.pausedEntries = true; this.store.d.paused = true; this.log('info', 'new entries paused; open positions still managed'); this.store.save(); }

  async kill() {
    this.gate.s.killed = true; this.store.d.liveArmed = false;
    this.log('critical', `KILL SWITCH: entries blocked, policy=${this.cfg.killPolicy}`);
    if (this.mode === 'live') {
      await this.api.cancelAll().catch(e => this.log('critical', 'cancelAll failed: ' + e.message));
      if (this.cfg.killPolicy === 'flatten') for (const t of this.openTrades) await this.closeTrade(t, 'kill switch flatten');
    } else if (this.cfg.killPolicy === 'flatten') for (const t of this.openTrades) await this.closeTrade(t, 'kill switch flatten');
    this.store.save();
  }

  // ───────── main loop
  async cycle() {
    if (this.busy) return; this.busy = true;
    try {
      const now = Date.now();
      await this.refreshAccount();
      const loss = this.gate.update(this.acct.equity, now);
      if (this.gate.s.dailyHalted && !this.haltHandled) {
        this.haltHandled = true; this.log('critical', `daily loss protection: ${this.gate.s.haltReason}`);
        if (this.mode === 'live') await this.api.cancelAll().catch(() => undefined); // pending orders only; positions keep exchange-side stops
      }
      if (!this.gate.s.dailyHalted) this.haltHandled = false;
      const c = this.store.d.curve; if (!c.length || now - (last(c)?.t ?? 0) > 300_000) { c.push({ t: now, equity: this.acct.equity }); if (c.length > 2000) c.shift(); }
      if (this.mode === 'live') await this.reconcileLive(false); else await this.managePaper();
      if (this.cfg.scanner && now - this.lastScan > 30 * 60_000) await this.scan().catch(e => this.log('warn', 'scanner: ' + e.message));
      const tk = new Map((await this.api.tickers()).map(t => [t.symbol, t]));
      for (const sym of this.universe) {
        if (this.store.d.disabledSymbols.includes(sym)) continue;
        try { await this.processSymbol(sym, tk.get(sym)); } catch (e) { this.log('warn', `${sym}: ${(e as Error).message}`); }
      }
      this.lastError = ''; this.lastCycle = now; void loss;
    } catch (e) { this.lastError = (e as Error).message; this.log('warn', 'cycle error: ' + this.lastError); }
    finally { this.store.save(); this.busy = false; }
  }

  private async refreshAccount() {
    if (this.mode === 'live') { this.acct = await this.api.wallet(); return; }
    const closed = this.store.d.trades.filter(t => t.closed && t.mode === 'paper').reduce((s, t) => s + (t.pnl ?? 0), 0);
    let upl = 0, margin = 0;
    for (const t of this.openTrades) { const p = this.paperMark.get(t.symbol) ?? t.entry; upl += (t.side === 'Buy' ? 1 : -1) * (p - t.entry) * t.qty; margin += (t.qty * t.entry) / t.leverage; }
    const eq = this.cfg.initialCapital + closed + upl; this.acct = { equity: eq, available: eq - margin, upl };
  }
  private paperMark = new Map<string, number>();

  private async snapshot(sym: string, tk: { last: number; bid: number; ask: number; funding: number | null } | undefined): Promise<MarketSnapshot> {
    const now = Date.now();
    const confirmed = (cs: Candle[], tf: Tf) => cs.filter(c => c.t + TF_MS[tf] <= now);
    const [c5, c15] = await Promise.all([this.api.candles(sym, '5', 250), this.api.candles(sym, '15', 250)]);
    let h = this.htf.get(sym);
    if (!h || now - h.at > 300_000) { h = { at: now, c60: await this.api.candles(sym, '60', 250), c240: await this.api.candles(sym, '240', 250) }; this.htf.set(sym, h); }
    const ob = await this.api.orderbook(sym);
    const bid = ob.bids[0]?.[0] ?? NaN, ask = ob.asks[0]?.[0] ?? NaN, mid = (bid + ask) / 2;
    const near = (side: [number, number][]) => side.filter(([p]) => Math.abs(p - mid) / mid <= 0.0025).reduce((s, [p, q]) => s + p * q, 0);
    const bd = near(ob.bids), ad = near(ob.asks);
    let oi = this.oi.get(sym);
    if (!oi || now - oi.at > 600_000) { oi = { at: now, v: await this.api.openInterestChangePct(sym).catch(() => null) }; this.oi.set(sym, oi); }
    return { symbol: sym, c5: confirmed(c5, '5'), c15: confirmed(c15, '15'), c60: confirmed(h.c60, '60'), c240: confirmed(h.c240, '240'),
      spreadBps: ((ask - bid) / mid) * 1e4, depthUsd: Math.min(bd, ad), bookImbalance: bd + ad > 0 ? (bd - ad) / (bd + ad) : 0, fundingRate: tk?.funding ?? null, oiChangePct: oi.v, now };
  }

  private async processSymbol(sym: string, tk: Parameters<Engine['snapshot']>[1]) {
    const snap = await this.snapshot(sym, tk);
    if (tk) this.paperMark.set(sym, tk.last);
    // thesis invalidation on an open position
    const open = this.openTrades.find(t => t.symbol === sym);
    if (open) {
      const reg = classifyRegime(snap, this.cfg);
      if (reg.strong && reg.trendDir === (open.side === 'Buy' ? -1 : 1)) await this.closeTrade(open, 'thesis invalidated: higher-timeframe trend flipped');
      return;
    }
    const sig = evaluate(snap, this.cfg, this.alpha);
    this.store.d.signals[sym] = sig;
    if (sig.action === 'LONG' || sig.action === 'SHORT') await this.tryExecute(sig, tk?.last ?? sig.entry);
  }

  // ───────── execution
  async tryExecute(sig: Signal, price: number) {
    const v = signalStillValid(sig, price, Date.now());
    if (!v.ok) return this.reject(sig, 'signal ' + v.why);
    const g = this.gate.canOpen({ open: this.openTrades, symbol: sig.symbol, side: sig.side! });
    if (!g.ok) return this.reject(sig, g.reason!);
    if (this.mode === 'live') {
      if (!this.cfg.tradingEnabled || !this.store.d.liveArmed) return this.reject(sig, 'live trading not armed');
      if (!sig.calibrated) return this.reject(sig, 'live requires a calibrated win probability that beats break-even; collect paper/testnet samples first');
    }
    const inst = await this.api.instrument(sig.symbol);
    const stop = roundToTick(sig.stop, inst.tickSize), tp = roundToTick(sig.tp, inst.tickSize), d = sig.side === 'Buy' ? 1 : -1;
    if (d * (price - stop) <= 0 || d * (tp - price) <= 0) return this.reject(sig, 'stop/tp on wrong side after rounding');
    const sz = sizePosition({ equity: this.acct.equity, availableMargin: this.acct.available, entry: price, stop, inst, riskPct: this.cfg.riskPerTrade,
      feeRate: this.cfg.feeRate, slipBps: this.cfg.slipBps, maxLeverage: this.cfg.maxLeverage, exposureMult: this.alpha.exposureMult() });
    if (!sz.ok) return this.reject(sig, sz.reason);
    const netReward = sz.qty * d * (tp - price) - sz.feesUsd;
    if (netReward / sz.riskUsd < this.cfg.rr * 0.85) return this.reject(sig, `net R:R ${(netReward / sz.riskUsd).toFixed(2)} too low after costs`);

    const base = { symbol: sig.symbol, side: sig.side!, stop, tp, initialStop: stop, leverage: sz.leverage, opened: Date.now(), score: sig.score, regime: sig.regime, components: sig.components };
    if (this.mode === 'paper') {
      const fill = price * (1 + (d * this.cfg.slipBps) / 1e4);
      this.store.d.trades.push({ id: sig.id, ...base, entry: fill, qty: sz.qty, riskUsd: sz.riskUsd, mode: 'paper', fees: fill * sz.qty * this.cfg.feeRate, slipBps: this.cfg.slipBps });
      this.log('info', `PAPER ${sig.action} ${sig.symbol} qty=${sz.qty} @${fill.toFixed(4)} SL=${stop} TP=${tp} risk=${sz.riskUsd.toFixed(2)} score=${sig.score}`);
      return;
    }
    // live: persist intent BEFORE sending so a crash/retry can never double-submit; orderLinkId makes the request idempotent on the exchange
    const linkId = sig.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36);
    if (this.store.d.intents[linkId]) return;
    this.store.d.intents[linkId] = Date.now(); this.store.save();
    await this.api.setLeverage(sig.symbol, sz.leverage);
    const dec = (x: number) => x.toFixed((String(inst.tickSize).split('.')[1] ?? '').length);
    const qd = (String(inst.qtyStep).split('.')[1] ?? '').length;
    try { await this.api.placeEntry({ symbol: sig.symbol, side: sig.side!, qty: sz.qty.toFixed(qd), stop: dec(stop), tp: dec(tp), linkId }); }
    catch (e) { this.log('warn', `entry request failed (${(e as Error).message}); verifying order state before any retry`); }
    let o = null as Awaited<ReturnType<Bybit['orderByLink']>>;
    for (let i = 0; i < 10; i++) { o = await this.api.orderByLink(sig.symbol, linkId).catch(() => null); if (o && !['New', 'Created', 'Untriggered'].includes(o.status)) break; await new Promise(r => setTimeout(r, 600)); }
    if (!o || o.filled <= 0) return this.log('warn', `${sig.symbol} entry not filled (status=${o?.status ?? 'unknown'}); no position assumed`);
    // verify exchange-side protection; never assume
    const pos = (await this.api.positions()).find(p => p.symbol === sig.symbol);
    let protectedOk = !!pos && pos.stopLoss > 0;
    if (pos && !protectedOk) { try { await this.api.setStops(sig.symbol, dec(stop), dec(tp)); protectedOk = true; } catch { /* fallthrough */ } }
    if (!protectedOk) {
      this.log('critical', `${sig.symbol} filled WITHOUT protective stop: emergency close + entries paused`);
      await this.api.closeMarket(sig.symbol, sig.side!, String(o.filled)).catch(e => this.log('critical', 'EMERGENCY CLOSE FAILED: ' + e.message));
      this.gate.s.pausedEntries = true; return;
    }
    this.store.d.protectiveVerified = true;
    const avg = o.avg || price, realised = o.filled * Math.abs(avg - stop) + o.fee;
    this.store.d.trades.push({ id: sig.id, ...base, entry: avg, qty: o.filled, riskUsd: realised, mode: 'live', fees: o.fee, slipBps: (Math.abs(avg - price) / price) * 1e4 });
    this.log('info', `LIVE ${sig.action} ${sig.symbol} filled ${o.filled}@${avg} SL=${stop} TP=${tp} (status ${o.status}${o.filled < sz.qty ? ', PARTIAL' : ''})`);
  }
  private reject(sig: Signal, why: string) { this.log('info', `skip ${sig.symbol} ${sig.action}: ${why}`); }

  // ───────── position management
  private finish(t: TradeRecord, exit: number, pnl: number, fees: number, reason: string, funding = 0) {
    t.closed = Date.now(); t.exit = exit; t.fees = fees; t.funding = funding; t.pnl = pnl; t.reason = t.reason ?? reason; t.r = pnl / t.riskUsd;
    this.alpha.record(t); this.gate.onTradeClosed(t.r);
    this.log('info', `CLOSED ${t.symbol} ${t.side} pnl=${pnl.toFixed(3)} (${t.r.toFixed(2)}R) reason=${t.reason}`);
  }

  private async managePaper() {
    for (const t of this.openTrades) {
      const cs = (await this.api.candles(t.symbol, '5', 60)).filter(c => c.t + TF_MS['5'] > t.opened);
      const d = t.side === 'Buy' ? 1 : -1, R = Math.abs(t.entry - t.initialStop);
      for (const c of cs) {
        const hitSL = d === 1 ? c.l <= t.stop : c.h >= t.stop, hitTP = d === 1 ? c.h >= t.tp : c.l <= t.tp;
        if (hitSL || hitTP) { // both in one candle => assume the stop hit first (conservative)
          const px = hitSL ? t.stop - d * t.stop * this.cfg.slipBps / 1e4 : t.tp;
          const hrs = (Date.now() - t.opened) / 36e5, funding = t.qty * t.entry * 0.0001 * (hrs / 8) * d;
          const fees = t.entry * t.qty * this.cfg.feeRate + px * t.qty * this.cfg.feeRate;
          this.finish(t, px, d * (px - t.entry) * t.qty - fees - funding, fees, hitSL ? (t.breakeven ? 'break-even stop' : 'stop-loss') : 'take-profit', funding);
          break;
        }
        if (!t.breakeven && d * ((d === 1 ? c.h : c.l) - t.entry) >= R) { t.stop = t.entry + d * t.entry * 2 * this.cfg.feeRate; t.breakeven = true; } // only ever tightens
      }
    }
  }

  async closeTrade(t: TradeRecord, reason: string) {
    t.reason = reason;
    if (t.mode === 'paper') {
      const px = this.paperMark.get(t.symbol) ?? t.entry, d = t.side === 'Buy' ? 1 : -1, ex = px * (1 - (d * this.cfg.slipBps) / 1e4);
      const fees = (t.entry + ex) * t.qty * this.cfg.feeRate; return this.finish(t, ex, d * (ex - t.entry) * t.qty - fees, fees, reason);
    }
    await this.api.closeMarket(t.symbol, t.side, String(t.qty)).catch(e => this.log('critical', `close ${t.symbol} failed: ${e.message}`));
  }

  /** Exchange state is authoritative. Adopt unknown positions, record closed ones, tighten stops to break-even. */
  async reconcileLive(startup: boolean) {
    const pos = await this.api.positions(), mine = this.openTrades;
    for (const p of pos) {
      const t = mine.find(x => x.symbol === p.symbol);
      if (!t) {
        this.log('warn', `adopting untracked exchange position ${p.symbol} ${p.side} ${p.size}`);
        if (!p.stopLoss) { this.log('critical', `${p.symbol} has no stop-loss: closing`); await this.api.closeMarket(p.symbol, p.side, String(p.size)).catch(() => undefined); continue; }
        this.store.d.trades.push({ id: `adopted-${p.symbol}-${Date.now()}`, symbol: p.symbol, side: p.side, entry: p.avgPrice, stop: p.stopLoss, tp: p.takeProfit, initialStop: p.stopLoss,
          qty: p.size, leverage: p.leverage, riskUsd: Math.max(p.size * Math.abs(p.avgPrice - p.stopLoss), 1e-6), opened: Date.now(), mode: 'live', score: 0, regime: 'transition', components: [] });
        continue;
      }
      const d = p.side === 'Buy' ? 1 : -1, R = Math.abs(t.entry - t.initialStop);
      if (!t.breakeven && d * (p.mark - t.entry) >= R) {
        const be = roundToTick(t.entry + d * t.entry * 2 * this.cfg.feeRate, (await this.api.instrument(p.symbol)).tickSize);
        if (d * (be - p.stopLoss) > 0) { await this.api.setStops(p.symbol, String(be)).then(() => { t.stop = be; t.breakeven = true; this.log('info', `${p.symbol} stop -> break-even ${be}`); }).catch(e => this.log('warn', 'BE move failed: ' + e.message)); }
      }
    }
    for (const t of mine) if (!pos.some(p => p.symbol === t.symbol)) {
      const cp = (await this.api.closedPnl(t.symbol, t.opened - 60_000).catch(() => []))[0];
      if (cp) this.finish(t, cp.exit, cp.pnl, t.fees ?? 0, t.reason ?? (cp.pnl >= 0 ? 'take-profit / break-even' : 'stop-loss'));
      else if (!startup) this.log('warn', `${t.symbol} gone from exchange but closed-pnl not yet available; will retry`);
    }
  }

  // ───────── scanner
  async scan() {
    this.lastScan = Date.now();
    const tk = (await this.api.tickers()).filter(t => t.symbol.endsWith('USDT') && !this.cfg.symbols.includes(t.symbol) && t.turnover24h >= this.cfg.scannerMinTurnover && t.bid > 0 && ((t.ask - t.bid) / t.last) * 1e4 <= this.cfg.maxSpreadBps)
      .sort((a, b) => b.turnover24h - a.turnover24h).slice(0, 6);
    const ok: string[] = [];
    for (const t of tk) { try { await this.api.instrument(t.symbol); ok.push(t.symbol); } catch { /* not an approved USDT linear perp */ } }
    this.store.d.approved = ok; this.universe = [...this.cfg.symbols, ...ok];
    this.log('info', `scanner approved: ${ok.join(',') || 'none'}`);
  }

  // ───────── preflight / arming
  async preflight() {
    const r: { name: string; ok: boolean; detail: string }[] = []; const add = (name: string, ok: boolean, detail = '') => r.push({ name, ok, detail });
    add('credentials present', !!this.cfg.apiKey && !!this.cfg.apiSecret);
    try { const off = await this.api.syncClock(); add('clock offset < 1s', Math.abs(off) < 1000, `${Math.round(off)}ms`); } catch (e) { add('clock sync', false, (e as Error).message); }
    try { const w = await this.api.wallet(); add('wallet readable, equity >= 10 USDT', w.equity >= 10, `${w.equity.toFixed(2)} USDT`); } catch (e) { add('wallet readable', false, (e as Error).message); }
    try { await this.api.positions(); add('positions readable (one-way mode assumed)', true); } catch (e) { add('positions readable', false, (e as Error).message); }
    for (const s of this.universe) { try { const i = await this.api.instrument(s); add(`instrument ${s}`, i.status === 'Trading', `step ${i.qtyStep}, min ${i.minQty}`); } catch (e) { add(`instrument ${s}`, false, (e as Error).message); } }
    add('TRADING_ENABLED=true', this.cfg.tradingEnabled);
    if (!this.cfg.testnet) {
      const p = stats(this.store.d.trades.filter(t => t.mode === 'paper' && t.closed));
      add('>=30 closed paper/testnet trades with expectancy > 0 and PF > 1.1', p.n >= 30 && p.expR > 0 && p.pf > 1.1, `n=${p.n} expR=${p.expR?.toFixed?.(2)} pf=${p.pf?.toFixed?.(2)}`);
      add('exchange-side stop verified on a prior testnet trade', this.store.d.protectiveVerified);
    }
    this.preflightResult = r; return r;
  }

  async setMode(mode: 'paper' | 'live', confirm: string) {
    if (mode === 'paper') { this.mode = 'paper'; this.store.d.liveArmed = false; this.log('warn', 'switched to PAPER'); this.store.save(); return { ok: true }; }
    if (confirm !== 'ENABLE LIVE') return { ok: false, error: 'type ENABLE LIVE to confirm' };
    if (this.openTrades.length) return { ok: false, error: 'close or reconcile open positions before switching mode' };
    const r = await this.preflight(); const bad = r.filter(x => !x.ok);
    if (bad.length) return { ok: false, error: 'preflight failed: ' + bad.map(b => b.name).join('; ') };
    this.mode = 'live'; this.cfg.paper = false; this.gate.s.killed = false; this.store.d.liveArmed = true;
    this.log('critical', `LIVE trading armed (testnet=${this.cfg.testnet})`); this.store.save(); return { ok: true };
  }

  setRisk(p: Record<string, unknown>) {
    const b: Record<string, [number, number]> = { riskPerTrade: [0.001, 0.03], maxDailyLoss: [0.01, 0.1], minScore: [60, 95], maxOpen: [1, 5], maxLeverage: [1, 20] };
    const o: Record<string, number> = {};
    for (const [k, v] of Object.entries(p)) { const r = b[k]; if (!r || typeof v !== 'number' || v < r[0] || v > r[1]) return { ok: false, error: `invalid ${k} (allowed ${r?.join('..') ?? 'n/a'})` }; o[k] = v; }
    Object.assign(this.cfg, o); Object.assign(this.store.d.overrides, o); this.log('warn', 'risk settings changed ' + JSON.stringify(o)); this.store.save(); return { ok: true };
  }
  toggleSymbol(s: string, on: boolean) { const a = this.store.d.disabledSymbols; this.store.d.disabledSymbols = on ? a.filter(x => x !== s) : [...new Set([...a, s])]; this.store.save(); }
  toggleComponent(k: string, on: boolean) { on ? this.alpha.manualOff.delete(k) : this.alpha.manualOff.add(k); this.store.d.disabledComponents = [...this.alpha.manualOff]; this.store.save(); }
  async resetHalt(confirm: string) { if (confirm !== 'RESET') return { ok: false, error: 'type RESET' }; this.gate.s.killed = false; this.gate.resetAfterAuthorisedAction(this.acct.equity); this.store.save(); return { ok: true }; }

  // ───────── dashboard state (real data only)
  async snapshotState() {
    const d = this.store.d, closed = d.trades.filter(t => t.closed && t.mode === this.mode);
    const live = this.mode === 'live' ? await this.api.positions().catch(() => []) : [];
    const open = this.mode === 'live' ? live.map(p => ({ symbol: p.symbol, side: p.side, entry: p.avgPrice, mark: p.mark, qty: p.size, leverage: p.leverage, stop: p.stopLoss, tp: p.takeProfit, upl: p.upl, risk: p.stopLoss ? p.size * Math.abs(p.avgPrice - p.stopLoss) : null }))
      : this.openTrades.map(t => { const m = this.paperMark.get(t.symbol) ?? t.entry; return { symbol: t.symbol, side: t.side, entry: t.entry, mark: m, qty: t.qty, leverage: t.leverage, stop: t.stop, tp: t.tp, upl: (t.side === 'Buy' ? 1 : -1) * (m - t.entry) * t.qty, risk: t.riskUsd }; });
    const peak = Math.max(this.cfg.initialCapital, ...d.curve.map(c => c.equity), this.acct.equity), today = utcDay(Date.now());
    return {
      now: Date.now(), mode: this.mode, testnet: this.cfg.testnet, running: d.running, paused: this.gate.s.pausedEntries, killed: this.gate.s.killed, halted: this.gate.s.dailyHalted, haltReason: this.gate.s.haltReason,
      liveArmed: d.liveArmed, lastCycle: this.lastCycle, lastError: this.lastError, universe: this.universe, disabledSymbols: d.disabledSymbols, disabledComponents: d.disabledComponents,
      account: { ...this.acct, dayStartEquity: this.gate.s.dayStartEquity, dailyPnl: this.acct.equity - this.gate.s.dayStartEquity, drawdown: peak > 0 ? 1 - this.acct.equity / peak : 0,
        realizedToday: closed.filter(t => utcDay(t.closed!) === today).reduce((s, t) => s + (t.pnl ?? 0), 0), consecLosses: this.gate.s.consecLosses },
      risk: { riskPerTrade: this.cfg.riskPerTrade, maxDailyLoss: this.cfg.maxDailyLoss, maxOpen: this.cfg.maxOpen, minScore: this.cfg.minScore, maxLeverage: this.cfg.maxLeverage },
      open, signals: Object.values(d.signals).sort((a, b) => b.score - a.score), trades: closed.slice(-100).reverse(), curve: d.curve.slice(-500),
      analytics: this.alpha.report(), events: d.events.slice(-60).reverse(), preflight: this.preflightResult,
    };
  }
}
void atr;
