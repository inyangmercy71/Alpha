import { createServer, type IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Engine } from './engine.js';
import { loadConfig } from './types.js';

const cfg = loadConfig();
const engine = new Engine(cfg);
const fails = new Map<string, { n: number; until: number }>();

const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const body = (req: IncomingMessage) => new Promise<any>((res, rej) => { let s = ''; req.on('data', c => { s += c; if (s.length > 10_000) rej(new Error('too large')); }); req.on('end', () => { try { res(s ? JSON.parse(s) : {}); } catch (e) { rej(e); } }); });

createServer(async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress);
  const origin = req.headers.origin;
  if (cfg.siteUrl && origin === cfg.siteUrl) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  const send = (code: number, o: unknown) => res.writeHead(code).end(JSON.stringify(o));
  try {
    if (req.url === '/health') return send(200, { ok: true, heartbeatAgeMs: engine.lastCycle ? Date.now() - engine.lastCycle : null }); // unauthenticated, no sensitive data
    const f = fails.get(ip); if (f && f.until > Date.now()) return send(429, { error: 'too many attempts' });
    const tok = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!eq(tok, cfg.dashboardSecret)) { const n = (f?.n ?? 0) + 1; fails.set(ip, { n, until: n >= 5 ? Date.now() + 60_000 : 0 }); return send(401, { error: 'unauthorized' }); }
    fails.delete(ip);
    if (req.method === 'GET' && req.url === '/api/state') return send(200, await engine.snapshotState());
    if (req.method === 'POST' && req.url === '/api/control') {
      const b = await body(req);
      switch (b.action) {
        case 'pause': engine.pause(); break;
        case 'resume': engine.resume(); break;
        case 'stop': engine.stop(); break;
        case 'start': engine.resume(); break;
        case 'kill': await engine.kill(); break;
        case 'resetHalt': return send(200, await engine.resetHalt(String(b.confirm)));
        case 'setMode': return send(200, await engine.setMode(b.mode === 'live' ? 'live' : 'paper', String(b.confirm ?? '')));
        case 'setRisk': return send(200, engine.setRisk(b.values ?? {}));
        case 'symbol': engine.toggleSymbol(String(b.symbol), !!b.enabled); break;
        case 'component': engine.toggleComponent(String(b.component), !!b.enabled); break;
        case 'preflight': return send(200, { ok: true, checks: await engine.preflight() });
        default: return send(400, { error: 'unknown action' });
      }
      return send(200, { ok: true });
    }
    send(404, { error: 'not found' });
  } catch (e) { send(500, { error: (e as Error).message }); }
}).listen(cfg.port, () => engine.log('info', `worker API on :${cfg.port}`));

await engine.start();
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { engine.store.save(); process.exit(0); }); // exchange-side SL/TP stay active
process.on('unhandledRejection', e => engine.log('critical', 'unhandledRejection: ' + String(e)));
