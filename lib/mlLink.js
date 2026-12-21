// Mercado Livre: descobre o produto do link do concorrente e gera o SEU meli.la
// (o mesmo do botão "Compartilhar" da barra de afiliados). Usa a sua sessão do ML (ML_COOKIE).
import { getCookie, absorb } from './cookies.js';
import { db } from './db.js';

// Solução automática anti-bloqueio (19/12/2026, pedido do Pedro): se o ML recusar
// (403/429), pausa CURTA de 45 min (não 3h) e a fila velha é descartada.
// O limite de gerações por hora NÃO é cortado (decisão do Pedro): volta no mesmo ritmo.
const PAUSE_MIN = 45;
const CAP_BASE = Number(process.env.ML_MAX_PER_HOUR) || 10;
const CAP_MAX = 16; // aumento gradual (20/12/2026): +1 a cada 24h sem bloqueio, até 16/h
let pausedUntil = null;
export async function mlPaused() {
  if (pausedUntil === null) {
    const [r] = await db.select('state', 'key=eq.ml_block_until&select=value').catch(() => []);
    pausedUntil = Number(r?.value) || 0;
  }
  return Date.now() < pausedUntil;
}
async function mlCap() {
  const rows = await db.select('state', 'key=in.(ml_cap_atual,ml_cap_desde)&select=key,value').catch(() => []);
  const st = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  let cap = Number(st.ml_cap_atual) || CAP_BASE;
  let desde = Number(st.ml_cap_desde) || 0;
  if (!desde) { desde = Date.now(); await db.upsert('state', [{ key: 'ml_cap_atual', value: String(cap) }, { key: 'ml_cap_desde', value: String(desde) }], 'key').catch(() => {}); }
  else if (cap < CAP_MAX && Date.now() - desde > 24 * 3600000) {
    cap += 1;
    await db.upsert('state', [{ key: 'ml_cap_atual', value: String(cap) }, { key: 'ml_cap_desde', value: String(Date.now()) }], 'key').catch(() => {});
  }
  return Math.min(cap, CAP_MAX);
}
export async function mlRefused(status) {
  if (status !== 403 && status !== 429) return;
  pausedUntil = Date.now() + PAUSE_MIN * 60000;
  await db.upsert('state', [
    { key: 'ml_block_until', value: String(pausedUntil) },
    { key: 'ml_cap_desde', value: String(Date.now()) }, // reinicia o relógio do aumento, sem cortar o limite
  ], 'key').catch(() => {});
  // Fila velha não presta quando liberar: descarta pendentes sem link com +45 min.
  const velhas = await db.select('offers', `status=eq.pending&needs_link=eq.true&created_at=lt.${new Date(Date.now() - 45 * 60000).toISOString()}&select=id&limit=500`).catch(() => []);
  for (const o of velhas) await db.update('offers', 'id=eq.' + o.id, { status: 'rejected' }).catch(() => {});
}
async function mlOk() {}
let lastCall = 0;
async function pace() {
  if (await mlPaused()) throw Object.assign(new Error('ML em pausa (recusou antes)'), { name: 'MLPausa' });
  // Espaçamento humano (pedido do Pedro em 17/12/2026): intervalo variável de 5–11s
  // entre acessos ao ML, em vez de ritmo fixo de robô.
  const gap = 8000 + Math.random() * 8000;
  const wait = lastCall + gap - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
const BASE = 'https://www.mercadolivre.com.br';

// (o Baratinho salvou a sessão com o nome repetido "ML_COOKIEML_COOKIE": vale igual)
if (!process.env.ML_COOKIE && process.env.ML_COOKIEML_COOKIE) process.env.ML_COOKIE = process.env.ML_COOKIEML_COOKIE;
const envCookie = () => (process.env.ML_COOKIE || '').trim();
let current = null; // sessão em uso nesta execução (renovada)
const cookie = () => current || (envCookie() === '@banco' ? '' : envCookie());
async function loadCookie() {
  if (!envCookie()) return '';
  current = await getCookie('ml', envCookie());
  return current;
}
async function keep(res) {
  if (envCookie()) current = await absorb('ml', envCookie(), cookie(), res);
}
const tag = () => (process.env.ML_MATT_WORD || '').trim();

async function getPage(url) {
  await pace();
  const res = await fetch(url, {
    headers: { Cookie: cookie(), 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'pt-BR,pt;q=0.9' },
    redirect: 'follow',
    signal: AbortSignal.timeout(8000),
  });
  await keep(res);
  // Sem mlRefused aqui: o 403 do fetch simples não pode pausar a geração via navegador.
  return { status: res.status, url: res.url, html: await res.text() };
}

// Produto em destaque do post no perfil social do concorrente.
// 1º: o card marcado como "card-featured" (é o produto do post).
// 2º (reserva): o PRIMEIRO link de produto da página, pela posição — nunca "o primeiro /p/ em qualquer lugar",
//    porque o resto da página são recomendações de outros produtos.
export function featuredProduct(html) {
  const h = String(html || '').split('\\u002F').join('/').split('\\"').join('"');
  const mark = h.indexOf('c_id=/home/card-featured');
  if (mark > 0) {
    const start = h.lastIndexOf('"metadata":{', mark);
    if (start >= 0 && mark - start < 6000) {
      const blk = h.slice(start, mark);
      const url = blk.match(/"url":"([^"]+)"/)?.[1];
      const id = blk.match(/"id":"(MLB\d+)"/)?.[1];
      if (url) {
        const u = 'https://' + url.replace(/^https?:\/\//, '').split(/[?#]/)[0];
        if (/\/up\/MLBU\d+/i.test(u)) return id ? `${u}?pdp_filters=item_id%3A${id}` : u;
        if (/\/p\/MLB\d+|\/MLB-\d+/i.test(u)) return u;
      }
    }
  }
  const re = /https:\/\/(?:www|produto)\.mercadolivre\.com\.br\/(?:[^"'\s?#]+\/p\/MLB\d+|[^"'\s?#]+\/up\/MLBU\d+([^"'\s#]*)|MLB-\d+[^"'\s?#]*)/;
  const m = h.match(re);
  if (!m) return null;
  const up = m[0].match(/^(.*\/up\/MLBU\d+)/);
  if (up) {
    const item = decodeURIComponent(m[1] || '').match(/item_id[:=](MLB\d+)/i)?.[1];
    return item ? `${up[1]}?pdp_filters=item_id%3A${item}` : up[1];
  }
  return m[0];
}

// Confere se o produto da página é o mesmo do post (evita mandar link de outro produto)
const STOP = new Set(['com', 'para', 'kit', 'por', 'sem', 'the', 'and', 'cores', 'cor', 'original', 'unidades', 'unidade', 'pecas', 'ao', 'de', 'do', 'da']);
const words = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/(\d)([a-z])/g, '$1 $2').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/)
  .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w))
  .map((w) => w.replace(/s$/, ''));
// iguais, ou quase (erro de digitação / plural): "rabane" ~ "rabanne"
function near(a, b) {
  if (a === b) return true;
  if (a.length < 5 || b.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++diff > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return diff + (a.length - i) + (b.length - j) <= 1;
}
export function sameProduct(postTitle, pageTitle) {
  const a = [...new Set(words(postTitle))]; const b = [...new Set(words(pageTitle))];
  if (!a.length || !b.length) return true; // sem dado para comparar: não bloqueia
  const hit = a.filter((w) => b.some((x) => near(w, x))).length;
  return hit / a.length >= 0.6;
}

export async function resolveCompetitorLink(url) {
  // Página social é pública: abre sem sessão (com sessão o ML responde 403 ao fetch).
  try {
    await pace();
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'pt-BR,pt;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
    const product = featuredProduct(await res.text());
    if (product) return { product, why: 'ok (sem sessão)' };
    return { product: null, why: `produto não encontrado (${res.status})` };
  } catch (e) {
    return { product: null, why: `erro ${e.name}` };
  }
}

// Geração via navegador real (Chrome headless no servidor): o ML recusa (403) a
// requisição simples do fetch, mas aceita o mesmo pedido vindo de um Chrome de verdade.
// Testado em 2026-12-15: fetch = ML 403; Chrome headless = meli.la gerado.
let sharedBrowser = null;
let browserIdleTimer = null;
async function getBrowser() {
  if (sharedBrowser?.connected) return sharedBrowser;
  const { default: puppeteer } = await import('puppeteer-core');
  sharedBrowser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/chromium',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--lang=pt-BR'],
  });
  sharedBrowser.on('disconnected', () => { sharedBrowser = null; });
  return sharedBrowser;
}
function scheduleBrowserClose() {
  clearTimeout(browserIdleTimer);
  browserIdleTimer = setTimeout(() => { sharedBrowser?.close().catch(() => {}); sharedBrowser = null; }, 5 * 60000);
  browserIdleTimer.unref?.();
}
async function createMlLinkBrowser(productUrl) {
  const browser = await getBrowser();
  let page;
  try {
    page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36');
    const cookies = cookie().split(';').map((p) => p.trim()).filter(Boolean).map((pair) => {
      const i = pair.indexOf('=');
      return { name: pair.slice(0, i), value: pair.slice(i + 1), domain: '.mercadolivre.com.br', path: '/' };
    }).filter((c) => c.name && c.value);
    if (cookies.length) await page.setCookie(...cookies);
    const resp = await page.goto(productUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const html = await page.content().catch(() => '');
    const out = await page.evaluate(async (url, tag) => {
      const csrf = document.querySelector('meta[name="csrf-token"]')?.content || null;
      if (!csrf) return { status: 0, short_url: null, error: 'sem csrf' };
      const res = await fetch('/affiliate-program/api/v2/stripe/user/links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ url, tag }),
      });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, short_url: data.short_url || null, error: data.error || null };
    }, productUrl, tag());
    const title = (html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/)?.[1]
      || html.match(/<title>([^<]+)/)?.[1] || '').replace(/\s*\|\s*Mercado Livre.*$/i, '').trim();
    const image = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/)?.[1] || null;
    const pics = [...(html.match(/"pictures"\s*:\s*\[[\s\S]{0,6000}?\]/)?.[0] || '').matchAll(/(\d{3,}-ML[A-Z]\d+_\d{4,})/g)].map((m) => m[1]);
    const any = [...html.matchAll(/D_NQ_NP_(?:2X_)?(\d{3,}-ML[A-Z]\d+_\d{4,})-/g)].map((m) => m[1]);
    const images = [...new Set(pics.length ? pics : any)].slice(0, 8).map((id) => `https://http2.mlstatic.com/D_NQ_NP_2X_${id}-F.jpg`);
    if (out.status === 200 && /^https:\/\/meli\.la\//.test(out.short_url || '')) {
      return { url: out.short_url, why: 'ok (navegador)', title, image, images };
    }
    await mlRefused(out.status || resp?.status());
    return { url: null, why: `ML ${out.status || resp?.status()} ${out.error || ''} (navegador)`.trim() };
  } finally {
    await page?.close().catch(() => {});
    scheduleBrowserClose();
  }
}

// Proteção contra 429 (17/12/2026: pico de 30 ofertas ML/hora bloqueou a geração):
// no máximo ML_MAX_PER_HOUR gerações por hora corrida. Acima disso a oferta espera
// na fila (needs_link) e o retry do mirror gera quando abrir espaço — sem chamar o ML.
async function mlHourlyGate() {
  const now = Date.now();
  const cap = await mlCap();
  const [r] = await db.select('state', 'key=eq.ml_gen_log&select=value').catch(() => []);
  let log = [];
  try { log = JSON.parse(r?.value || '[]').filter((t) => now - t < 3600000); } catch {}
  if (log.length >= cap) return false;
  log.push(now);
  await db.upsert('state', [{ key: 'ml_gen_log', value: JSON.stringify(log) }], 'key').catch(() => {});
  return true;
}

// Reaproveita meli.la já gerado para o mesmo produto (cache de 30 dias no state):
// repetir produto não gasta geração nem conta no limite por hora.
const mlCacheKey = (u) => (String(u).match(/MLBU?\d+/i) || [])[0]?.toUpperCase() || null;
async function mlCacheGet(key) {
  if (!key) return null;
  const [r] = await db.select('state', 'key=eq.ml_link_cache&select=value').catch(() => []);
  try {
    const hit = JSON.parse(r?.value || '{}')[key];
    if (hit?.url && Date.now() - hit.at < 30 * 86400000) return hit.url;
  } catch {}
  // Reaproveitamento ampliado (20/12/2026): busca meli.la já usado em oferta
  // enviada do mesmo produto, mesmo que tenha saído do cache.
  const [o] = await db.select('offers', `product_id=eq.ml:${key}&status=eq.sent&select=message&order=sent_at.desc&limit=1`).catch(() => []);
  const url = (o?.message || '').match(/https:\/\/meli\.la\/\w+/)?.[0];
  if (url) { await mlCachePut(key, url); return url; }
  return null;
}
async function mlCachePut(key, url) {
  if (!key || !url) return;
  const [r] = await db.select('state', 'key=eq.ml_link_cache&select=value').catch(() => []);
  let cache = {};
  try { cache = JSON.parse(r?.value || '{}'); } catch {}
  cache[key] = { url, at: Date.now() };
  const keys = Object.keys(cache);
  if (keys.length > 500) keys.sort((a, b) => cache[a].at - cache[b].at).slice(0, keys.length - 500).forEach((k) => delete cache[k]);
  await db.upsert('state', [{ key: 'ml_link_cache', value: JSON.stringify(cache) }], 'key').catch(() => {});
}

export async function createMlLink(productUrl) {
  if (!(await loadCookie()) || !tag()) return { url: null, why: 'sem ML_COOKIE' };
  const key = mlCacheKey(productUrl);
  const cached = await mlCacheGet(key);
  if (cached) return { url: cached, why: 'ok (reaproveitado)', title: '', image: null, images: [] };
  if (await mlPaused()) return { url: null, why: 'erro MLPausa' };
  if (!(await mlHourlyGate())) return { url: null, why: `limite ${await mlCap()}/h (proteção 429)` };
  try {
    await pace();
    const out = await createMlLinkBrowser(productUrl);
    if (out.url) { await mlCachePut(key, out.url); await mlOk(); }
    return out;
  } catch (e) {
    return { url: null, why: `erro ${e.name}` };
  }
}

// Confere se o anúncio ainda está no ar. 'off' = pausado/finalizado; 'ok' = no ar; 'unknown' = não deu para ver (não mexe)
export async function mlListingStatus(id, debug = null) {
  if (!(await loadCookie())) return 'unknown';
  const raw = String(id).replace(/^ml:/, '');
  const urls = /^MLBU/i.test(raw)
    ? [`${BASE}/up/${raw}`]
    : [`https://produto.mercadolivre.com.br/${raw.replace(/^MLB/i, 'MLB-')}`, `${BASE}/p/${raw}`];
  for (const u of urls) {
    try {
      const { status, html } = await getPage(u);
      if (debug) debug.push({ u, status, len: html.length, title: (html.match(/<title>([^<]{0,80})/) || [])[1], pdp: html.includes('ui-pdp'), oos: /OutOfStock/.test(html), paused: /"status":"paused"/.test(html) });
      if (status === 404) continue;
      if (!/ui-pdp|"status":"/.test(html)) return 'unknown'; // tela de segurança/bloqueio
      if (/"status":"(paused|closed|inactive)"/.test(html) || /An[uú]ncio (pausado|finalizado)|Publica[cç][aã]o (pausada|finalizada)/i.test(html)) return 'off';
      if (/schema\.org(\\u002F|\/)OutOfStock/.test(html)) return 'off'; // esgotado
      return 'ok';
    } catch {
      return 'unknown';
    }
  }
  return 'unknown';
}

// Pelo SEU meli.la (o servidor consegue abrir o perfil social, mas não a página do produto):
// anúncio no ar → perfil com o produto em destaque (card-featured); pausado/esgotado → o ML manda para /lists.
// Foto do produto pelo link meli.la (perfil social com o produto em destaque) — reserva quando o post veio sem foto
export async function mlLinkImage(link) {
  if (!/^https:\/\/(meli\.la\/|www\.mercadolivre\.com\.br\/social\/)/.test(String(link || ''))) return null;
  try {
    await loadCookie();
    const { status, html } = await getPage(link);
    if (status !== 200) return null;
    const feat = html.indexOf('card-featured');
    const zone = feat >= 0 ? html.slice(feat, feat + 8000) : '';
    const m = zone.match(/https:\/\/http2\.mlstatic\.com\/D_[A-Za-z0-9_\-]+\.(?:jpe?g|webp|png)/);
    if (m) return m[0].replace(/-[A-Z]\.(webp|jpe?g|png)$/, '-F.$1'); // versão grande (1000px) em vez da miniatura
    const og = html.match(/property=["']og:image["'][^>]+content=["']([^"']+)/)?.[1] || '';
    return /mlstatic\.com\/D_/.test(og) ? og.replace(/-[A-Z]\.(webp|jpe?g|png)$/, '-F.$1') : null;
  } catch {
    return null;
  }
}

export async function mlLinkStatus(link, debug = null) {
  if (!/^https:\/\/meli\.la\//.test(String(link || '')) || !(await loadCookie())) return 'unknown';
  try {
    const { status, url, html } = await getPage(link);
    const feat = html.indexOf('card-featured');
    if (debug) debug.push({ status, url: String(url).slice(0, 90), len: html.length, featured: feat >= 0 });
    if (status !== 200) return 'unknown';
    if (feat >= 0) {
      const card = html.slice(Math.max(0, feat - 3000), feat + 3000);
      return /An[uú]ncio pausado|"paused"|Esgotado|sem estoque/i.test(card) ? 'off' : 'ok';
    }
    if (/\/social\/[^/?#]+\/lists/.test(url)) return 'off';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
