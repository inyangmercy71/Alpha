# Alpha Decay AI: Bybit USDT-perp trading system

```
Netlify (React dashboard) --Bearer secret--> Node worker (persistent host + volume) --> Bybit V5
                                              strategy -> risk gate -> execution (exchange-side SL/TP)
```
| File | Role |
|---|---|
| `apps/worker/src/indicators.ts` | EMA, RSI, ATR, MACD, Bollinger, VWAP-z, ROC, fractal swings |
| `strategy.ts` | regime classifier, 7-factor 0-100 score, trade plan, signal expiry, **alpha-decay tracker**, probability calibration |
| `risk.ts` | exchange-step position sizing, derived leverage, liquidation check, daily-loss / streak / exposure gate |
| `bybit.ts` | signed V5 client: backoff, rate-limit/timestamp retry, clock sync, secret redaction, idempotent `orderLinkId` |
| `engine.ts` | scanner, paper + live execution, reconciliation, break-even stops, kill switch, preflight, JSON store (atomic writes) |
| `index.ts` | authenticated API (`/health`, `/api/state`, `/api/control`) |
| `backtest.ts` | no-look-ahead backtester, IS/OOS, walk-forward folds, sensitivity sweep, Monte Carlo |
| `tests/core.test.ts` | 13 tests: sizing, risk gate, expiry, decay, calibration, signal validity |
| `apps/dashboard` | Overview, signals, positions, history, analytics, controls, log |

## Install and run (paper mode, safe default)
```bash
cp .env.example .env            # set DASHBOARD_API_SECRET (>=32 random chars). Leave TRADING_ENABLED=false, PAPER_TRADING=true
npm install
npm test                        # unit tests
npm run typecheck
npm run dev:worker              # terminal 1 (paper mode needs no API key; uses public market data)
VITE_WORKER_URL=http://localhost:8787 npm run dev:dashboard   # terminal 2
```

## Bybit API setup
1. Create **testnet** keys at testnet.bybit.com (API > Create New Key). Permissions: Contract/Derivatives *Orders* and *Positions* only. **Never enable withdrawal.**
2. Use a Unified Trading Account, **one-way position mode** (the worker uses `positionIdx 0`), USDT perpetuals.
3. Restrict the key to your worker's static IP where your host allows it. Create a separate mainnet key later; never reuse the testnet one.
4. Set `BYBIT_API_KEY/SECRET` in the worker host's secret manager only.

## Testnet run
Set `BYBIT_TESTNET=true`, `TRADING_ENABLED=true`, keys, then in the dashboard **Arm live trading** (runs preflight). Testnet execution only fires when a *calibrated* win probability beats break-even (needs 30 similar closed trades), so first run paper mode for a few weeks to build that history. Check on the exchange that each fill carries a stop-loss.

## Backtesting
`npm run backtest -- --symbols BTCUSDT,ETHUSDT,SOLUSDT --days 90 --sweep` (needs internet for public candles). Reads: out-of-sample expectancy/PF, fold stability, Monte Carlo drawdown, and a PASS/REJECT/INCONCLUSIVE verdict. High win rate with non-positive expectancy is rejected.

## Deploy
**Dashboard (Netlify):** import repo; `netlify.toml` sets build. Set env `VITE_WORKER_URL=https://<worker-host>` (public, no secrets). Set worker `NETLIFY_SITE_URL` to the site origin (CORS allow-list).
**Worker:** any host with a persistent volume (Fly.io, Railway, a VPS with Docker). `docker compose up -d` or deploy the `Dockerfile`; mount a volume at `/data`; terminate TLS in front; put the env vars in the host's secret store. Monitor `GET /health` (`heartbeatAgeMs` should stay < 120000). Do **not** use a serverless filesystem for `DATA_DIR`.

## Security checklist
- [ ] No secret has a `VITE_` prefix; `.env` is not committed  - [ ] Withdrawals disabled, IP-restricted key
- [ ] `DASHBOARD_API_SECRET` >= 32 chars, HTTPS only  - [ ] Worker has persistent volume and restart policy
- [ ] CORS limited to your Netlify origin  - [ ] Logs checked for leaked keys (redaction is on, verify anyway)

## Live activation checklist
- [ ] Unit tests and typecheck pass  - [ ] Backtest verdict not REJECT on all three symbols
- [ ] >= 30 closed paper/testnet trades with expectancy > 0 and PF > 1.1 (enforced by preflight)
- [ ] Testnet trade confirmed to carry exchange-side stop (flag enforced by preflight)  - [ ] Kill switch tested on testnet
- [ ] Restart test: stop the worker mid-position, restart, confirm adoption/reconciliation  - [ ] Start with the smallest size; watch the first live trades

## Known limitations (be aware before risking money)
- **No live WebSockets yet.** Market and account data use REST polling every 30 s; fine for 5m+ signals, not for tick scalping. Private WS fills are replaced by order polling plus reconciliation.
- **Partial take-profit and trailing stops are not implemented**; break-even move at +1R is. Limit/pullback/retest entries are not implemented (market IOC only).
- **Optimizer/rollback module not implemented.** The backtest `--sweep` gives parameter sensitivity only; weights are fixed defaults. Do not tune on the same data you judge on.
- **Probability calibration** is an empirical bucket estimate (Laplace-smoothed), not isotonic/Platt. It is `null` until 30 similar trades exist, and live mode refuses uncalibrated signals.
- Backtests lack historical order book, funding and OI (neutral factors, assumed spread). Real results will differ.
- Storage is an atomic JSON file, adequate for one worker on a persistent volume, not for multiple replicas. No AI-narrative module and no Telegram; notifications are dashboard-only.
- Not exercised against Bybit from this build environment (no network): the signed client, order flow and `closed-pnl` parsing need your testnet validation. The dashboard was written but not compiled here (no package registry access).
- Nothing here is evidence of profitability. 75% win rate and 1:2 R:R together are a demanding target; the system measures, it doesn't promise.
