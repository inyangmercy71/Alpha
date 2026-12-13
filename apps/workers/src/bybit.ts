import { createHmac } from 'node:crypto';
import type { Candle, Config, Instrument, Side, Tf } from './types.js';

export class BybitError extends Error {
  constructor(public code: number, msg: string, public retryable: boolean) { super(`Bybit ${code}: ${msg}`); }
}
const RETRYABLE = new Set([10000, 10006, 10016, 10018, 10002]); // timeout, rate limit, server, ip-limit, timestamp skew
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const REDACT = (s: string, cfg: Pick<Config, 'apiKey' | 'apiSecret'>) =>
  [cfg.apiKey, cfg.apiSecret].filter(Boolean).reduce((a, k) => a.split(k).join('***'), s);

export class Bybit {
  private base: string; private offset = 0; private instCache = new Map<string, Instrument>();
  constructor(private cfg: Config) { this.base = cfg.testnet ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com'; }

  async syncClock() { const t0 = Date.now(); const r = await this.req<{ timeSecond: string }>('GET', '/v5/market/time'); this.offset = Number(r.timeSecond) * 1000 - (t0 + Date.now()) / 2; return this.offset; }
  get clockOffsetMs() { return this.offset; }

  private async req<T>(method: 'GET' | 'POST', path: string, params: Record<string, unknown> = {}, auth = false, tries = 4): Promise<T> {
    let lastErr: unknown;
    for (let a = 0; a < tries; a++) {
      try {
        const qs = method === 'GET' ? new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString() : '';
        const body = method === 'POST' ? JSON.stringify(params) : '';
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (auth) {
          if (!this.cfg.apiKey || !this.cfg.apiSecret) throw new BybitError(-1, 'API credentials missing', false);
          const ts = String(Math.round(Date.now() + this.offset)), rw = '5000';
          headers['X-BAPI-API-KEY'] = this.cfg.apiKey; headers['X-BAPI-TIMESTAMP'] = ts; headers['X-BAPI-RECV-WINDOW'] = rw;
          headers['X-BAPI-SIGN'] = createHmac('sha256', this.cfg.apiSecret).update(ts + this.cfg.apiKey + rw + (method === 'GET' ? qs : body)).digest('hex');
        }
        const res = await fetch(`${this.base}${path}${qs ? '?' + qs : ''}`, { method, headers, body: method === 'POST' ? body : undefined, signal: AbortSignal.timeout(8000) });
        if (res.status === 429 || res.status >= 500) throw new BybitError(res.status, 'http ' + res.status, true);
        const j = (await res.json()) as { retCode: number; retMsg: string; result: T };
        if (j.retCode !== 0) throw new BybitError(j.retCode, REDACT(j.retMsg, this.cfg), RETRYABLE.has(j.retCode));
        return j.result;
      } catch (e) {
        lastErr = e;
        const retry = e instanceof BybitError ? e.retryable : !(e instanceof Error && e.message.includes('credentials'));
        if (!retry || a === tries - 1) break;
        if (e instanceof BybitError && e.code === 10002) await this.syncClock().catch(() => undefined);
        await sleep(2 ** a * 400 + Math.random() * 200); // exponential backoff + jitter
      }
    }
    if (lastErr instanceof Error) throw new Error(REDACT(lastErr.message, this.cfg)); // secrets never reach logs
    throw lastErr;
  }

  // ── market data (public)
  async candles(symbol: string, tf: Tf, limit = 250, end?: number): Promise<Candle[]> {
    const r = await this.req<{ list: string[][] }>('GET', '/v5/market/kline', { category: 'linear', symbol, interval: tf, limit, end });
    return r.list.map(x => ({ t: +(x[0] as string), o: +(x[1] as string), h: +(x[2] as string), l: +(x[3] as string), c: +(x[4] as string), v: +(x[5] as string) })).reverse();
  }
  async tickers() {
    const r = await this.req<{ list: Record<string, string>[] }>('GET', '/v5/market/tickers', { category: 'linear' });
    return r.list.map(x => ({ symbol: x.symbol as string, last: +(x.lastPrice as string), bid: +(x.bid1Price as string), ask: +(x.ask1Price as string),
      turnover24h: +(x.turnover24h as string), funding: x.fundingRate ? +x.fundingRate : null, oi: +(x.openInterest as string) }));
  }
  async orderbook(symbol: string) {
    const r = await this.req<{ b: string[][]; a: string[][] }>('GET', '/v5/market/orderbook', { category: 'linear', symbol, limit: 50 });
    return { bids: r.b.map(x => [+(x[0] as string), +(x[1] as string)] as [number, number]), asks: r.a.map(x => [+(x[0] as string), +(x[1] as string)] as [number, number]) };
  }
  async openInterestChangePct(symbol: string): Promise<number | null> {
    const r = await this.req<{ list: { openInterest: string }[] }>('GET', '/v5/market/open-interest', { category: 'linear', symbol, intervalTime: '1h', limit: 2 });
    const [n, o] = [+(r.list[0]?.openInterest ?? NaN), +(r.list[1]?.openInterest ?? NaN)];
    return o > 0 && Number.isFinite(n) ? n / o - 1 : null;
  }
  async instrument(symbol: string): Promise<Instrument> {
    const hit = this.instCache.get(symbol); if (hit) return hit;
    const r = await this.req<{ list: any[] }>('GET', '/v5/market/instruments-info', { category: 'linear', symbol });
    const x = r.list[0]; if (!x || x.quoteCoin !== 'USDT' || x.contractType !== 'LinearPerpetual') throw new Error(`${symbol} is not a USDT linear perpetual`);
    const i: Instrument = { symbol, tickSize: +x.priceFilter.tickSize, qtyStep: +x.lotSizeFilter.qtyStep, minQty: +x.lotSizeFilter.minOrderQty,
      maxQty: +x.lotSizeFilter.maxMktOrderQty, maxLeverage: +x.leverageFilter.maxLeverage, status: x.status };
    this.instCache.set(symbol, i); setTimeout(() => this.instCache.delete(symbol), 3600_000).unref();
    return i;
  }

  // ── private
  async wallet() {
    const r = await this.req<{ list: { totalEquity: string; totalAvailableBalance: string; totalPerpUPL: string }[] }>('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' }, true);
    const w = r.list[0]; if (!w) throw new Error('empty wallet response');
    return { equity: +w.totalEquity, available: +w.totalAvailableBalance, upl: +w.totalPerpUPL };
  }
  async positions() {
    const r = await this.req<{ list: any[] }>('GET', '/v5/position/list', { category: 'linear', settleCoin: 'USDT', limit: 50 }, true);
    return r.list.filter(p => +p.size > 0).map(p => ({ symbol: p.symbol as string, side: p.side as Side, size: +p.size, avgPrice: +p.avgPrice, mark: +p.markPrice,
      stopLoss: p.stopLoss ? +p.stopLoss : 0, takeProfit: p.takeProfit ? +p.takeProfit : 0, leverage: +p.leverage, upl: +p.unrealisedPnl, positionIdx: +p.positionIdx }));
  }
  setLeverage(symbol: string, lev: number) {
    return this.req('POST', '/v5/position/set-leverage', { category: 'linear', symbol, buyLeverage: String(lev), sellLeverage: String(lev) }, true)
      .catch(e => { if (e instanceof Error && e.message.includes('110043')) return; throw e; }); // 110043: leverage unchanged
  }
  /** Idempotent via orderLinkId: a retried request with the same id is rejected by Bybit instead of duplicating. */
  placeEntry(o: { symbol: string; side: Side; qty: string; stop: string; tp: string; linkId: string }) {
    return this.req<{ orderId: string }>('POST', '/v5/order/create', { category: 'linear', symbol: o.symbol, side: o.side, orderType: 'Market', qty: o.qty, timeInForce: 'IOC',
      orderLinkId: o.linkId, positionIdx: 0, stopLoss: o.stop, takeProfit: o.tp, tpslMode: 'Full', slTriggerBy: 'MarkPrice', tpTriggerBy: 'LastPrice' }, true, 1); // no auto-retry on create
  }
  async orderByLink(symbol: string, linkId: string) {
    const r = await this.req<{ list: any[] }>('GET', '/v5/order/realtime', { category: 'linear', symbol, orderLinkId: linkId }, true);
    const o = r.list[0]; return o ? { status: o.orderStatus as string, filled: +o.cumExecQty, avg: +o.avgPrice, fee: +o.cumExecFee } : null;
  }
  setStops(symbol: string, stop?: string, tp?: string) {
    return this.req('POST', '/v5/position/trading-stop', { category: 'linear', symbol, positionIdx: 0, tpslMode: 'Full', stopLoss: stop, takeProfit: tp, slTriggerBy: 'MarkPrice' }, true);
  }
  closeMarket(symbol: string, side: Side, qty: string) {
    return this.req('POST', '/v5/order/create', { category: 'linear', symbol, side: side === 'Buy' ? 'Sell' : 'Buy', orderType: 'Market', qty, reduceOnly: true, positionIdx: 0 }, true, 1);
  }
  cancelAll() { return this.req('POST', '/v5/order/cancel-all', { category: 'linear', settleCoin: 'USDT' }, true); }
  async closedPnl(symbol: string, since: number) {
    const r = await this.req<{ list: any[] }>('GET', '/v5/position/closed-pnl', { category: 'linear', symbol, startTime: since, limit: 20 }, true);
    return r.list.map(x => ({ pnl: +x.closedPnl, exit: +x.avgExitPrice, entry: +x.avgEntryPrice, at: +x.updatedTime, qty: +x.closedSize }));
  }
}
