export interface Candle { t: number; o: number; h: number; l: number; v: number; c: number }
export type Side = 'Buy' | 'Sell';
export type Tf = '5' | '15' | '60' | '240';
export type Regime = 'strong_bull' | 'strong_bear' | 'range' | 'high_vol' | 'low_vol' | 'transition' | 'abnormal_liquidity';

export interface Instrument {
  symbol: string; tickSize: number; qtyStep: number; minQty: number; maxQty: number;
  maxLeverage: number; status: string;
}

export interface Config {
  testnet: boolean; apiKey: string; apiSecret: string; category: 'linear';
  initialCapital: number; riskPerTrade: number; rr: number; maxDailyLoss: number;
  maxConsecLosses: number; maxOpen: number; maxSameDirection: number; maxLeverage: number;
  minScore: number; symbols: string[]; scanner: boolean; scannerMinTurnover: number;
  killPolicy: 'cancel_only' | 'flatten'; tradingEnabled: boolean; paper: boolean;
  dashboardSecret: string; siteUrl: string; dataDir: string; port: number;
  feeRate: number; slipBps: number; maxSpreadBps: number; signalTtlMs: number;
  weights: Record<FactorKey, number>;
  alphaDisableExpectancyR: number; alphaMinSamples: number;
}
export type FactorKey = 'trend' | 'momentum' | 'meanRev' | 'liquidity' | 'structure' | 'funding' | 'alpha';

export interface MarketSnapshot {
  symbol: string; c5: Candle[]; c15: Candle[]; c60: Candle[]; c240: Candle[]; // CONFIRMED candles only, oldest->newest
  spreadBps: number; depthUsd: number; bookImbalance: number; // imbalance in [-1,1], +ve = bid heavy
  fundingRate: number | null; oiChangePct: number | null; now: number;
}

export interface Signal {
  id: string; symbol: string; action: 'LONG' | 'SHORT' | 'WAIT' | 'NO_TRADE'; side?: Side;
  score: number; factors: Record<FactorKey, number>; regime: Regime; components: string[];
  entry: number; stop: number; tp: number; rr: number;
  winProb: number | null; calibrated: boolean; breakevenProb: number;
  createdAt: number; expiresAt: number; invalidation: string[]; reasons: string[];
}

export interface TradeRecord {
  id: string; symbol: string; side: Side; entry: number; stop: number; tp: number; initialStop: number;
  qty: number; leverage: number; riskUsd: number; opened: number; mode: 'paper' | 'live';
  score: number; regime: Regime; components: string[];
  closed?: number; exit?: number; pnl?: number; fees?: number; funding?: number; r?: number;
  reason?: string; breakeven?: boolean; slipBps?: number;
}

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : v.toLowerCase() === 'true');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const c: Config = {
    testnet: bool(env.BYBIT_TESTNET, true), apiKey: env.BYBIT_API_KEY ?? '', apiSecret: env.BYBIT_API_SECRET ?? '',
    category: 'linear', initialCapital: num(env.INITIAL_CAPITAL_USDT, 100), riskPerTrade: num(env.RISK_PER_TRADE, 0.02),
    rr: Math.max(2, num(env.TARGET_RISK_REWARD, 2)), maxDailyLoss: num(env.MAX_DAILY_LOSS, 0.04),
    maxConsecLosses: num(env.MAX_CONSECUTIVE_LOSSES, 3), maxOpen: num(env.MAX_OPEN_POSITIONS, 2),
    maxSameDirection: num(env.MAX_SAME_DIRECTION, 1), maxLeverage: num(env.MAX_LEVERAGE, 10),
    minScore: num(env.MIN_CONFIDENCE_SCORE, 75),
    symbols: (env.SYMBOLS ?? 'BTCUSDT,ETHUSDT,SOLUSDT').split(',').map(s => s.trim()).filter(Boolean),
    scanner: bool(env.SCANNER_ENABLED, true), scannerMinTurnover: num(env.SCANNER_MIN_TURNOVER_USDT, 1e8),
    killPolicy: env.KILL_POLICY === 'flatten' ? 'flatten' : 'cancel_only',
    tradingEnabled: bool(env.TRADING_ENABLED, false), paper: bool(env.PAPER_TRADING, true),
    dashboardSecret: env.DASHBOARD_API_SECRET ?? '', siteUrl: env.NETLIFY_SITE_URL ?? '',
    dataDir: env.DATA_DIR ?? './data', port: num(env.PORT, 8787),
    feeRate: 0.00055, slipBps: 3, maxSpreadBps: 6, signalTtlMs: 20 * 60_000,
    weights: { trend: 0.15, momentum: 0.15, meanRev: 0.15, liquidity: 0.15, structure: 0.15, funding: 0.10, alpha: 0.15 },
    alphaDisableExpectancyR: -0.15, alphaMinSamples: 20,
  };
  const problems: string[] = [];
  if (c.riskPerTrade <= 0 || c.riskPerTrade > 0.05) problems.push('RISK_PER_TRADE must be in (0, 0.05]');
  if (c.maxDailyLoss <= 0 || c.maxDailyLoss > 0.2) problems.push('MAX_DAILY_LOSS must be in (0, 0.2]');
  if (c.maxLeverage < 1 || c.maxLeverage > 25) problems.push('MAX_LEVERAGE must be in [1, 25]');
  if (c.dashboardSecret.length < 32) problems.push('DASHBOARD_API_SECRET must be at least 32 characters');
  if (problems.length) throw new Error('Invalid configuration: ' + problems.join('; '));
  return c;
}
