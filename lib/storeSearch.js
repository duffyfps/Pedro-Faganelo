// Busca do site: quando a pessoa procura algo (ex.: "vestido florido"), mostra também produtos
// da Amazon e do Mercado Livre para essa busca, sempre com o seu link de afiliado.
import { searchItems } from './amazon.js';
import { affiliateLink } from './ml.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const cache = new Map(); // busca -> { at, data }
const TTL = 30 * 60000;

const norm = (q) => String(q).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const slug = (q) => norm(q).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const withTimeout = (p, ms) => Promise.race([p, new Promise((ok) => setTimeout(() => ok(null), ms))]);
const num = (s) => Number(String(s || '').replace(/\./g, '').replace(',', '.')) || 0;
const unent = (s) =>
  String(s || '')
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));

// Links "ver todos" com a sua tag
export function storeSearchLinks(q) {
  const amzTag = (process.env.AMAZON_TAG || '').trim();
  const amazon = `https://www.amazon.com.br/s?k=${encodeURIComponent(q)}${amzTag ? `&tag=${encodeURIComponent(amzTag)}` : ''}`;
  let ml = `https://lista.mercadolivre.com.br/${slug(q)}`;
  try { ml = affiliateLink(ml); } catch {}
  return { amazon, ml };
}

async function amazonSearch(q) {
  if (!process.env.AMAZON_TAG) return [];
  const items = await searchItems({ keywords: q }).catch(() => []);
  return items
    .filter((i) => i.price > 0 && i.image)
    .slice(0, 8)
    .map((i) => ({
      store: 'amazon',
      title: i.title,
      image: i.image,
      price: i.price,
      oldPrice: i.listPrice && i.listPrice > i.price ? i.listPrice : null,
      url: i.url, // detailPageURL já vem com a sua tag
    }));
}

// Lê a página de resultados do Mercado Livre (lista.mercadolivre.com.br/<busca>)
export function parseMlList(html) {
  const out = [];
  const seen = new Set();
  const parts = String(html).split(/class="[^"]*poly-card(?:\s|")/).slice(1);
  for (const part of parts) {
    const a = part.match(/<a[^>]+href="(https:\/\/(?:www|produto)\.mercadolivre\.com\.br\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const href = unent(a[1]);
    if (/click\d*\.mercadolivre|mclics|\/adn\//.test(href)) continue; // anúncio patrocinado de terceiros
    const title = unent(a[2].replace(/<[^>]+>/g, '')).trim();
    const im = part.match(/<img[^>]+(?:data-src|src)="(https:\/\/http2\.mlstatic\.com\/[^"]+)"/);
    const cur = part.match(/poly-price__current[\s\S]*?andes-money-amount__fraction[^>]*>([\d.]+)<\/span>(?:<span[^>]*andes-money-amount__cents[^>]*>(\d+)<)?/);
    const prev = part.match(/andes-money-amount--previous[\s\S]*?andes-money-amount__fraction[^>]*>([\d.]+)</);
    if (!title || !im || !cur) continue;
    const clean = href.split('#')[0];
    const key = clean.split('?')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    const price = num(cur[1]) + (cur[2] ? Number(cur[2]) / 100 : 0);
    const oldPrice = prev ? num(prev[1]) : null;
    out.push({
      store: 'ml',
      title,
      image: im[1].replace(/-[A-Z]\.(webp|jpg)$/i, '-O.$1'),
      price,
      oldPrice: oldPrice && oldPrice > price ? oldPrice : null,
      url: affiliateLink(clean),
    });
    if (out.length >= 8) break;
  }
  return out;
}

async function mlSearch(q) {
  const r = await fetch(`https://lista.mercadolivre.com.br/${slug(q)}`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'pt-BR,pt;q=0.9', Accept: 'text/html' },
    redirect: 'follow',
  }).catch(() => null);
  if (!r || !r.ok) return [];
  return parseMlList(await r.text());
}

// Resultado das duas lojas (cada uma com limite de tempo para não travar a página)
export async function searchStores(q) {
  const key = norm(q);
  if (!key || key.length < 2) return { amazon: [], ml: [] };
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  const [amazon, ml] = await Promise.all([withTimeout(amazonSearch(q), 4500), withTimeout(mlSearch(q).catch(() => []), 4500)]);
  const data = { amazon: amazon || [], ml: ml || [] };
  if (data.amazon.length || data.ml.length) cache.set(key, { at: Date.now(), data });
  if (cache.size > 300) cache.delete(cache.keys().next().value);
  return data;
}
