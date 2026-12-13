import { useCallback, useEffect, useState } from 'react';

const API = (import.meta.env.VITE_WORKER_URL as string | undefined) ?? '';
type Row = Record<string, any>;
type State = Row & { account: Row; risk: Row; open: Row[]; signals: Row[]; trades: Row[]; curve: { t: number; equity: number }[]; analytics: Row; events: Row[]; preflight: Row[] };

const usd = (x: unknown, d = 2) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(d) : '–');
const pct = (x: unknown, d = 1) => (typeof x === 'number' && Number.isFinite(x) ? (x * 100).toFixed(d) + '%' : '–');
const cls = (x: number) => (x > 0 ? 'pos' : x < 0 ? 'neg' : '');
const when = (t: number) => new Date(t).toLocaleString();

export function App() {
  const [secret, setSecret] = useState(() => sessionStorage.getItem('ad_secret') ?? '');
  const [s, setS] = useState<State | null>(null);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState('signals');

  const call = useCallback(async (path: string, body?: unknown) => {
    const r = await fetch(API + path, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401) { sessionStorage.removeItem('ad_secret'); setSecret(''); throw new Error('Wrong dashboard secret'); }
    return r.json();
  }, [secret]);

  useEffect(() => {
    if (!secret) return;
    let live = true;
    const tick = async () => { try { const j = await call('/api/state'); if (live) { setS(j); setErr(''); } } catch (e) { if (live) setErr((e as Error).message); } };
    void tick(); const id = setInterval(tick, 3000);
    return () => { live = false; clearInterval(id); };
  }, [secret, call]);

  if (!secret) return <Login onLogin={v => { sessionStorage.setItem('ad_secret', v); setSecret(v); }} err={err} />;
  if (!s) return <div className="wrap"><p>{err || 'Connecting to trading worker…'}</p>{!API && <p className="neg">VITE_WORKER_URL is not set: the dashboard has no worker to talk to.</p>}</div>;

  const act = async (body: Row, confirmText?: string) => { if (confirmText && !window.confirm(confirmText)) return; const r = await call('/api/control', body); if (r?.ok === false) window.alert(r.error ?? 'Action refused'); };
  const a = s.account, lossUsed = a.dayStartEquity > 0 ? Math.max(0, -a.dailyPnl / a.dayStartEquity) / s.risk.maxDailyLoss : 0;
  const stale = Date.now() - s.lastCycle > 120_000;

  return (
    <div className="wrap">
      <header>
        <h1>Alpha Decay AI</h1>
        <div>
          <span className={`badge ${s.mode}`}>{s.mode === 'live' ? (s.testnet ? 'TESTNET EXECUTION' : 'LIVE') : 'PAPER'}</span>{' '}
          <span className="badge">{!s.running ? 'Stopped' : s.killed ? 'Killed' : s.halted ? 'Daily-loss halt' : s.paused ? 'Entries paused' : 'Trading'}</span>{' '}
          {stale && <span className="badge warn">Worker heartbeat stale</span>}
        </div>
      </header>
      {(s.killed || s.halted) && <div className="banner" role="alert">{s.killed ? 'Kill switch active: no new entries.' : `Daily loss protection: ${s.haltReason}. No new entries until a new UTC day or an authorised reset.`}</div>}
      {s.lastError && <div className="banner" role="alert">Worker error: {s.lastError}</div>}

      <section className="hero">
        <div className="panel">
          <div className="muted">Total equity (USDT)</div>
          <div className="big">{usd(a.equity)}</div>
          <div className={cls(a.dailyPnl)}>Today {a.dailyPnl >= 0 ? '+' : ''}{usd(a.dailyPnl)} USDT</div>
          <div className="stats">
            <div><span className="muted">Available</span><b>{usd(a.available)}</b></div>
            <div><span className="muted">Unrealized</span><b className={cls(a.upl)}>{usd(a.upl)}</b></div>
            <div><span className="muted">Realized today</span><b className={cls(a.realizedToday)}>{usd(a.realizedToday)}</b></div>
            <div><span className="muted">Drawdown</span><b>{pct(a.drawdown)}</b></div>
            <div><span className="muted">Open positions</span><b>{s.open.length} / {s.risk.maxOpen}</b></div>
          </div>
        </div>
        <div className="panel">
          <h2>Daily loss budget</h2>
          <div className={`budget ${lossUsed > 0.8 ? 'hot' : lossUsed > 0.5 ? 'mid' : ''}`} role="progressbar" aria-valuenow={Math.round(lossUsed * 100)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.min(100, lossUsed * 100)}%` }} /></div>
          <div className="muted">{pct(lossUsed, 0)} of the {pct(s.risk.maxDailyLoss)} limit used (includes fees, funding and unrealized loss)</div>
          <div className="stats"><div><span className="muted">Risk / trade</span><b>{pct(s.risk.riskPerTrade)}</b></div><div><span className="muted">Losing streak</span><b>{a.consecLosses}</b></div></div>
        </div>
      </section>

      <div className="controls">
        <button onClick={() => act({ action: s.paused ? 'resume' : 'pause' })}>{s.paused ? 'Resume entries' : 'Pause new entries'}</button>
        <button onClick={() => act({ action: s.running ? 'stop' : 'start' }, s.running ? 'Stop the bot loop? Open positions keep their exchange-side stop-loss and take-profit, but nothing will manage them.' : undefined)}>{s.running ? 'Stop bot' : 'Start bot'}</button>
        <button className="danger" onClick={() => act({ action: 'kill' }, 'Emergency kill switch: blocks all new entries and cancels pending orders. Positions follow the worker KILL_POLICY. Continue?')}>Emergency kill switch</button>
        {(s.killed || s.halted) && <button onClick={() => { const c = window.prompt('Type RESET to clear the halt and start a fresh risk session'); if (c) void act({ action: 'resetHalt', confirm: c }); }}>Authorised reset</button>}
        {s.mode === 'paper'
          ? <button onClick={() => { const c = window.prompt('Switch to LIVE execution. Safety checks must pass. Type ENABLE LIVE to confirm'); if (c) void act({ action: 'setMode', mode: 'live', confirm: c }); }}>Arm live trading…</button>
          : <button onClick={() => act({ action: 'setMode', mode: 'paper' })}>Switch to paper</button>}
      </div>

      <nav className="tabs">{['signals', 'positions', 'history', 'analytics', 'controls', 'log'].map(t => <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>)}</nav>

      {tab === 'signals' && <Table empty="No signals yet. The worker evaluates every 30 s." head={['Pair', 'Call', 'Score', 'Win prob.', 'Entry', 'Stop', 'Target', 'R:R', 'Expires', 'Why']}
        rows={s.signals.map(g => [g.symbol, <span className={g.action === 'LONG' ? 'L' : g.action === 'SHORT' ? 'S' : 'muted'}>{g.action.replace('_', ' ')}</span>, usd(g.score, 0), g.winProb == null ? 'uncalibrated' : pct(g.winProb, 0) + ' (calibrated)',
          g.entry ? usd(g.entry, 4) : '–', g.stop ? usd(g.stop, 4) : '–', g.tp ? usd(g.tp, 4) : '–', g.entry ? usd(g.rr, 1) : '–', g.entry ? new Date(g.expiresAt).toLocaleTimeString() : '–', <span title={g.reasons.join(' | ')}>{g.regime}: {g.reasons[0] ?? ''}</span>])} />}
      {tab === 'positions' && <Table empty="No open positions." head={['Pair', 'Side', 'Entry', 'Mark', 'Qty', 'Lev.', 'Stop', 'Target', 'Unrealized', 'Risk']}
        rows={s.open.map(p => [p.symbol, <span className={p.side === 'Buy' ? 'L' : 'S'}>{p.side === 'Buy' ? 'LONG' : 'SHORT'}</span>, usd(p.entry, 4), usd(p.mark, 4), p.qty, p.leverage + 'x', usd(p.stop, 4), usd(p.tp, 4), <span className={cls(p.upl)}>{usd(p.upl)}</span>, usd(p.risk)])} />}
      {tab === 'history' && <Table empty="No completed trades yet." head={['Closed', 'Pair', 'Side', 'Entry', 'Exit', 'P&L', 'R', 'Fees', 'Funding', 'Held', 'Components', 'Reason']}
        rows={s.trades.map(t => [when(t.closed), t.symbol, t.side === 'Buy' ? 'LONG' : 'SHORT', usd(t.entry, 4), usd(t.exit, 4), <span className={cls(t.pnl)}>{usd(t.pnl)}</span>, usd(t.r), usd(t.fees), usd(t.funding), Math.round((t.closed - t.opened) / 60000) + 'm', t.components.join(', '), t.reason])} />}
      {tab === 'analytics' && <Analytics s={s} />}
      {tab === 'controls' && <Controls s={s} act={act} />}
      {tab === 'log' && <div className="panel log">{s.events.map((e, i) => <div key={i} className={e.level}>{new Date(e.t).toLocaleTimeString()} {e.msg}</div>)}</div>}
    </div>
  );
}

function Login({ onLogin, err }: { onLogin: (v: string) => void; err: string }) {
  const [v, setV] = useState('');
  return <div className="wrap" style={{ maxWidth: 420 }}><h1>Alpha Decay AI</h1><p className="muted">Enter the dashboard secret configured on the trading worker. It is kept for this browser tab only.</p>
    <form onSubmit={e => { e.preventDefault(); onLogin(v.trim()); }}><input type="password" autoComplete="off" value={v} onChange={e => setV(e.target.value)} aria-label="Dashboard secret" style={{ width: '100%', marginBottom: 8 }} /><button style={{ width: '100%' }}>Connect</button></form>{err && <p className="neg">{err}</p>}</div>;
}

function Table({ head, rows, empty }: { head: string[]; rows: React.ReactNode[][]; empty: string }) {
  if (!rows.length) return <div className="panel muted">{empty}</div>;
  return <div className="panel scroll"><table><thead><tr>{head.map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody></table></div>;
}

function Analytics({ s }: { s: State }) {
  const an = s.analytics, o = an.overall, pts = s.curve;
  const lo = Math.min(...pts.map(p => p.equity)), hi = Math.max(...pts.map(p => p.equity)), W = 700, H = 160;
  const path = pts.length > 1 ? pts.map((p, i) => `${(i / (pts.length - 1)) * W},${H - ((p.equity - lo) / (hi - lo || 1)) * (H - 10) - 5}`).join(' ') : '';
  const block = (title: string, m: Row) => <div className="panel scroll" key={title}><h2>{title}</h2><table><thead><tr><th>Name</th><th>Trades</th><th>Win rate</th><th>Exp. R</th><th>PF</th><th>Recent exp. R</th><th>State</th></tr></thead><tbody>
    {Object.entries(m).map(([k, v]: [string, any]) => <tr key={k}><td>{k}</td><td>{v.n}</td><td>{pct(v.winRate, 0)}</td><td className={cls(v.expR)}>{usd(v.expR)}</td><td>{usd(v.pf)}</td><td className={cls(v.recent?.expR)}>{usd(v.recent?.expR)}</td><td>{v.disabled ? <span className="neg">disabled (decayed)</span> : 'active'}</td></tr>)}</tbody></table></div>;
  return <div className="grid2">
    <div className="panel"><h2>Equity curve</h2>{path ? <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Equity curve"><polyline points={path} fill="none" stroke="var(--long)" strokeWidth="2" /></svg> : <p className="muted">Collecting equity samples (every 5 min).</p>}
      <div className="stats"><div><span className="muted">Trades</span><b>{o.n}</b></div><div><span className="muted">Win rate</span><b>{pct(o.winRate, 0)}</b></div><div><span className="muted">Profit factor</span><b>{usd(o.pf)}</b></div><div><span className="muted">Expectancy</span><b>{usd(o.expR)} R</b></div><div><span className="muted">Exposure multiplier</span><b>{an.exposureMult}x</b></div></div>
      <p className="muted">A 75% win rate is a target, not a measurement. Judge the strategy on out-of-sample expectancy after costs{an.slippageDrift != null ? `; slippage drift vs assumption: ${usd(an.slippageDrift, 1)} bps` : ''}.</p></div>
    {block('By component (alpha decay)', an.byComponent)}{block('By symbol', an.bySymbol)}{block('By market regime', an.byRegime)}
  </div>;
}

function Controls({ s, act }: { s: State; act: (b: Row, c?: string) => Promise<void> }) {
  const [r, setR] = useState({ riskPerTrade: s.risk.riskPerTrade, maxDailyLoss: s.risk.maxDailyLoss, minScore: s.risk.minScore, maxOpen: s.risk.maxOpen, maxLeverage: s.risk.maxLeverage });
  const comps = ['trend', 'momentum', 'meanRev', 'liquidity', 'structure', 'funding'];
  return <div className="grid2">
    <div className="panel"><h2>Risk settings</h2>{(Object.keys(r) as (keyof typeof r)[]).map(k => <p key={k}><label>{k}<br /><input type="number" step="any" value={r[k]} onChange={e => setR({ ...r, [k]: Number(e.target.value) })} /></label></p>)}
      <button onClick={() => act({ action: 'setRisk', values: r }, 'Apply these risk settings? The worker validates the allowed ranges.')}>Apply</button></div>
    <div className="panel"><h2>Symbols</h2>{s.universe.map(sym => { const off = s.disabledSymbols.includes(sym); return <button key={sym} className={off ? '' : 'on'} style={{ margin: 3 }} onClick={() => act({ action: 'symbol', symbol: sym, enabled: off })}>{sym} {off ? 'off' : 'on'}</button>; })}
      <h2 style={{ marginTop: 16 }}>Strategy components</h2>{comps.map(c => { const off = s.disabledComponents.includes(c); return <button key={c} className={off ? '' : 'on'} style={{ margin: 3 }} onClick={() => act({ action: 'component', component: c, enabled: off })}>{c} {off ? 'off' : 'on'}</button>; })}</div>
    <div className="panel"><h2>Live-readiness checks</h2><button onClick={() => act({ action: 'preflight' })}>Run checks</button>{s.preflight.length === 0 ? <p className="muted">Not run yet.</p> : s.preflight.map((c, i) => <p key={i}><span className={c.ok ? 'pos' : 'neg'}>{c.ok ? 'Pass' : 'Fail'}</span> {c.name} <span className="muted">{c.detail}</span></p>)}</div>
  </div>;
}
