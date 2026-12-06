// Servidor próprio (Hostinger, pasta selfhost/): roda as mesmas funções de /api e os mesmos atalhos do vercel.json,
// sem depender da Vercel. Uso: node selfhost/server.js  (porta: PORT, padrão 3000)
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); // raiz do projeto
const PORT = Number(process.env.PORT || 3000);
const conf = JSON.parse(readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
const MAXDUR = Object.fromEntries(Object.entries(conf.functions || {}).map(([k, v]) => [k, v.maxDuration || 30]));

// "/p/:code" e "/:code([0-9a-z]{2,5})" -> regex
function compile(source) {
  const keys = [];
  const pattern = source.replace(/\./g, '\\.').replace(/:([a-zA-Z_]+)(\([^)]*\))?/g, (_, k, custom) => {
    keys.push(k);
    return custom ? custom : '([^/]+)';
  });
  return { rx: new RegExp('^' + pattern + '/?$'), keys };
}
const REWRITES = (conf.rewrites || []).map((r) => ({ ...compile(r.source), dest: r.destination }));

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml',
};

const handlers = new Map();
async function loadHandler(name) {
  if (!handlers.has(name)) {
    const file = path.join(ROOT, 'api', name + '.js');
    if (!existsSync(file)) return null;
    handlers.set(name, (await import(pathToFileURL(file).href)).default);
  }
  return handlers.get(name);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  if (!raw.length) return undefined;
  const type = String(req.headers['content-type'] || '');
  if (type.includes('application/json')) { try { return JSON.parse(raw.toString('utf8')); } catch { return raw.toString('utf8'); } }
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
  if (type.startsWith('text/')) return raw.toString('utf8');
  return raw;
}

// Deixa req/res iguais aos da Vercel (req.query, req.body, res.status().json/send, res.redirect)
function enhance(res) {
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(o));
    return res;
  };
  res.send = (b) => {
    if (b === undefined || b === null) { res.end(); return res; }
    if (Buffer.isBuffer(b) || b instanceof Uint8Array) {
      if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/octet-stream');
      res.end(b);
    } else if (typeof b === 'object') return res.json(b);
    else {
      if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(String(b));
    }
    return res;
  };
  res.redirect = (a, b) => {
    const [code, url] = typeof a === 'number' ? [a, b] : [307, a];
    res.statusCode = code;
    res.setHeader('Location', url);
    res.end();
    return res;
  };
}

async function serveStatic(pathname, res) {
  const rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(ROOT, 'public', rel || 'index.html'));
  if (!file.startsWith(path.join(ROOT, 'public'))) return false;
  try {
    const st = await stat(file);
    if (!st.isFile()) return false;
    res.setHeader('Content-Type', TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.end(await readFile(file));
    return true;
  } catch {
    return false;
  }
}

async function runApi(name, query, req, res) {
  const fn = await loadHandler(name);
  if (!fn) return false;
  req.query = query;
  if (!['GET', 'HEAD'].includes(req.method)) req.body = await readBody(req);
  const limit = (MAXDUR[`api/${name}.js`] || 30) * 1000;
  const timer = setTimeout(() => { if (!res.writableEnded) { res.statusCode = 504; res.end('timeout'); } }, limit + 5000);
  try {
    await fn(req, res);
  } catch (e) {
    console.error(`[api/${name}]`, e);
    if (!res.headersSent) res.status(500).json({ error: String(e?.message || e) });
    else if (!res.writableEnded) res.end();
  } finally {
    clearTimeout(timer);
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  enhance(res);
  const url = new URL(req.url, 'http://localhost');
  const query = Object.fromEntries(url.searchParams);
  let pathname = url.pathname;
  try {
    // 1) arquivo estático existente (igual à Vercel: arquivos têm prioridade)
    if (pathname !== '/' && !pathname.startsWith('/api/') && (await serveStatic(pathname, res))) return;
    // 2) atalhos do vercel.json
    for (const r of REWRITES) {
      const m = pathname.match(r.rx);
      if (!m) continue;
      let dest = r.dest;
      r.keys.forEach((k, i) => { dest = dest.split(':' + k).join(encodeURIComponent(m[i + 1])); });
      const d = new URL(dest, 'http://localhost');
      const q = { ...query, ...Object.fromEntries(d.searchParams) };
      if (d.pathname.startsWith('/api/')) { if (await runApi(d.pathname.slice(5), q, req, res)) return; }
      else if (await serveStatic(d.pathname, res)) return;
      break;
    }
    // 3) /api/<nome>
    if (pathname.startsWith('/api/')) {
      const name = pathname.slice(5).replace(/\/$/, '');
      if (/^[a-z0-9_-]+$/i.test(name) && (await runApi(name, query, req, res))) return;
    }
    res.status(404).send('Página não encontrada');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).send('Erro');
  }
});
server.requestTimeout = 0;
server.listen(PORT, () => console.log(`no ar na porta ${PORT}`));
