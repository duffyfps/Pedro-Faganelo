// Conserta fotos que sumiram do site: o link da foto do Telegram expira em ~1 dia.
// Para cada produto com foto do Telegram (ou sem foto), busca a foto atual do post, tira o selo de outro canal
// (se tiver) e guarda uma cópia permanente. Uso (com senha): /api/fotos?limit=15
import { requirePassword } from '../lib/auth.js';
import { db } from '../lib/db.js';
import { keepPhoto, needsCopy } from '../lib/photoStore.js';
import { hasWatermark, cleanPhotoUrl, amazonImage } from '../lib/watermark.js';
import { mlLinkStatus, mlLinkImage } from '../lib/mlLink.js';

async function postPhoto(source) {
  const r = await fetch(`https://t.me/${source}?embed=1&mode=tme`, { signal: AbortSignal.timeout(7000) });
  if (!r.ok) return null;
  const html = await r.text();
  return (html.match(/tgme_widget_message_photo_wrap[^>]*background-image:url\('([^']+)'\)/) || [])[1] || null;
}

export default async function handler(req, res) {
  if (!requirePassword(req, res)) return;
  // Diagnóstico: /api/fotos?check=https://meli.la/xxxx mostra se o robô vê o anúncio no ar
  if (req.query.check) { const debug = []; const st = await mlLinkStatus(String(req.query.check), debug); return res.status(200).json({ status: st, debug }); }
  // /api/fotos?mllink=<link do produto>: testa a conta de afiliado do ML (gera o meli.la com a sessão + etiqueta)
  if (req.query.mllink) {
    const { createMlLink } = await import('../lib/mlLink.js');
    try {
      const r = await createMlLink(String(req.query.mllink));
      const ck = String(process.env.ML_COOKIE || process.env.ML_COOKIEML_COOKIE || '');
      // diagnóstico sem mostrar o cookie: tamanho, se tem a sessão (ssid) e como começa/termina
      const diag = { len: ck.length, ssid: /(^|;\s*)ssid=/.test(ck), user: /(^|;\s*)orguserid=/.test(ck), quebraLinha: /[\r\n]/.test(ck), aspas: /^["']|["']$/.test(ck.trim()), prefixo: /^\s*cookie\s*:/i.test(ck), nomes: ck.split(';').length };
      const { affiliateLink } = await import('../lib/ml.js');
      return res.status(200).json({ ok: !!r?.url, url: r?.url || null, why: r?.why || null, etiqueta: process.env.ML_MATT_WORD || null, longo: process.env.ML_AUTO_LINK === 'true' ? affiliateLink(String(req.query.mllink)) : null, diag });
    } catch (e) {
      return res.status(200).json({ ok: false, why: String(e.message).slice(0, 300) });
    }
  }
  // /api/fotos?shopee=<link>: testa a conta de afiliado da Shopee (dados do produto + link curto)
  if (req.query.busca) {
    // Diagnóstico da busca nas lojas
    const q = String(req.query.busca);
    const { searchItems } = await import('../lib/amazon.js');
    const { parseMlList } = await import('../lib/storeSearch.js');
    const out = {};
    try { const a = await searchItems({ keywords: q }); out.amazon = { n: a.length, ex: a.slice(0, 2) }; } catch (e) { out.amazon = { erro: String(e.message).slice(0, 300) }; }
    try {
      const slug = q.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const r = await fetch(`https://lista.mercadolivre.com.br/${slug}`, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', 'Accept-Language': 'pt-BR,pt;q=0.9', Accept: 'text/html' } });
      const h = await r.text();
      const i = h.indexOf('poly-card');
      out.ml = { status: r.status, final: r.url, len: h.length, polycard: (h.match(/poly-card/g) || []).length, n: parseMlList(h).length, amostra: i >= 0 ? h.slice(i, i + 1500) : h.slice(0, 600) };
    } catch (e) { out.ml = { erro: String(e.message).slice(0, 300) }; }
    return res.status(200).json(out);
  }
  if (req.query.shopee) {
    const { shopeeIds, shopeeProduct, shopeeShortLink, shopeeEnabled } = await import('../lib/shopee.js');
    const { followRedirects } = await import('../lib/telegram.js');
    if (!shopeeEnabled()) return res.status(200).json({ ok: false, why: 'faltam SHOPEE_APP_ID/SHOPEE_APP_SECRET' });
    try {
      const chain = await followRedirects(String(req.query.shopee));
      const ids = chain.map(shopeeIds).find((x) => x.itemId) || {};
      const prod = ids.itemId ? await shopeeProduct(ids) : null;
      const link = await shopeeShortLink(prod?.productLink || chain.at(-1), 'teste');
      return res.status(200).json({ ok: !!link, ids, prod, link, final: String(chain.at(-1)).slice(0, 120) });
    } catch (e) {
      return res.status(200).json({ ok: false, why: String(e.message).slice(0, 300) });
    }
  }
  // /api/fotos?official=1: troca a foto das ofertas recentes pela foto oficial da loja (tira fotos de post com logo de outro canal)
  if (req.query.official) {
    const since = new Date(Date.now() - (Number(req.query.days) || 2) * 864e5).toISOString();
    const list = await db.select('products', `updated_at=gte.${since}&select=*&order=updated_at.desc&limit=${Math.min(40, Number(req.query.limit) || 25)}&offset=${Number(req.query.offset) || 0}`);
    const t1 = Date.now(), out = [];
    for (const p of list) {
      if (Date.now() - t1 > 50000) { out.push({ id: p.id, r: 'sem tempo' }); continue; }
      const cur = String(p.image || '');
      // Foto da loja em miniatura (250/500px): troca pela versão grande (1000px)
      if (/^https:\/\/http2\.mlstatic\.com\/D_.+-[A-EG-Z]\.(webp|jpe?g|png)$/.test(cur)) {
        await db.update('products', `id=eq.${encodeURIComponent(p.id)}`, { image: cur.replace(/-[A-Z]\.(webp|jpe?g|png)$/, '-F.$1') });
        out.push({ id: p.id, r: 'trocada' });
        continue;
      }
      if (/mlstatic\.com|media-amazon\.com|\/fotos\/(crop_|.*_fix)/.test(cur)) { out.push({ id: p.id, r: 'já é da loja' }); continue; }
      try {
        let img = null;
        if (p.store === 'amazon') img = await amazonImage(p.id.replace(/^amz:/, ''));
        else {
          const [o2] = await db.select('offers', `product_id=eq.${encodeURIComponent(p.id)}&select=message&order=created_at.desc&limit=1`);
          const link = [p.url, p.open_url, ...(String(o2?.message || '').match(/https:\/\/meli\.la\/\S+/g) || [])].find((u) => /^https:\/\/(meli\.la\/|www\.mercadolivre\.com\.br\/social\/)/.test(String(u || '')));
          img = await mlLinkImage(link);
        }
        if (!img) { out.push({ id: p.id, r: 'sem foto da loja' }); continue; }
        const kept = await keepPhoto(img, `${p.id}_fix`);
        if (needsCopy(kept)) { out.push({ id: p.id, r: 'falhou ao guardar' }); continue; }
        await db.update('products', `id=eq.${encodeURIComponent(p.id)}`, { image: kept });
        out.push({ id: p.id, r: 'trocada' });
      } catch (e) { out.push({ id: p.id, r: `erro ${String(e.message).slice(0, 40)}` }); }
    }
    return res.status(200).json({ checked: list.length, out });
  }
  // /api/fotos?crop=1: tira tarjas de texto da borda das fotos das ofertas recentes
  if (req.query.crop) {
    const { cropBands } = await import('../lib/cleanPhoto.js');
    const { keepBuffer } = await import('../lib/photoStore.js');
    const since = new Date(Date.now() - (Number(req.query.days) || 2) * 864e5).toISOString();
    const list = await db.select('products', `updated_at=gte.${since}&image=not.is.null&image=not.like.*crop_*&select=id,image&order=updated_at.desc&limit=${Math.min(40, Number(req.query.limit) || 25)}&offset=${Number(req.query.offset) || 0}`);
    const t1 = Date.now(), done = [];
    for (const p of list) {
      if (Date.now() - t1 > 50000) break;
      try {
        const c = await cropBands(p.image);
        if (!c) continue;
        const kept = await keepBuffer(c, `crop_${String(p.id).replace(/[^\w-]+/g, '_').slice(-60)}`, 'image/jpeg');
        if (kept) { await db.update('products', `id=eq.${encodeURIComponent(p.id)}`, { image: kept }); done.push(p.id); }
      } catch {}
    }
    return res.status(200).json({ checked: list.length, cropped: done });
  }
  const limit = Math.min(30, Number(req.query.limit) || 15);
  const t0 = Date.now();
  const rows = await db.select('products', `or=(image.like.*telesco.pe*,image.like.*api/img*,image.is.null)&select=*&order=updated_at.desc&limit=${limit}&offset=${Number(req.query.offset) || 0}`);
  const out = [];
  for (const p of rows) {
    if (Date.now() - t0 > 50000) { out.push({ id: p.id, r: 'sem tempo' }); continue; }
    try {
      // 1) Amazon: foto oficial pelo ASIN
      let img = null, why = '';
      if (p.store === 'amazon') { img = await amazonImage(p.id.replace(/^amz:/, '')); why = img ? 'amazon' : ''; }
      // 2) Foto atual do post no Telegram (sem selo; com selo, corta a faixa)
      if (!img) {
        const [o] = await db.select('offers', `product_id=eq.${encodeURIComponent(p.id)}&source=not.is.null&select=source&order=created_at.desc&limit=1`);
        const src = o?.source ? await postPhoto(o.source) : null;
        if (src) {
          const wm = await hasWatermark(src);
          if (wm.wm === false) { img = src; why = 'post'; }
          else if (wm.wm && wm.hit) {
            const c = cleanPhotoUrl(src, wm.hit);
            if (c && (await hasWatermark(c)).wm === false) { img = c; why = 'post sem selo'; }
          }
        }
      }
      // 3) Mercado Livre: foto do anúncio pelo link meli.la (do produto ou da mensagem)
      if (!img && p.store === 'ml') {
        const [o2] = await db.select('offers', `product_id=eq.${encodeURIComponent(p.id)}&select=message&order=created_at.desc&limit=1`);
        if (/^https:\/\/http2\.mlstatic\.com\/D_/.test(String(p.url || ''))) img = p.url; // às vezes o link guardado já é a foto do anúncio
        const link = [p.url, p.open_url, ...(String(o2?.message || '').match(/https:\/\/meli\.la\/\S+/g) || [])].find((u) => /^https:\/\/(meli\.la\/|www\.mercadolivre\.com\.br\/social\/)/.test(String(u || '')));
        if (!img) img = await mlLinkImage(link);
        why = img ? 'meli.la' : '';
      }
      if (!img) { out.push({ id: p.id, r: 'não achei foto limpa' }); continue; }
      const kept = await keepPhoto(img, `${p.id}_fix`);
      if (needsCopy(kept)) { out.push({ id: p.id, r: 'falhou ao guardar' }); continue; }
      await db.update('products', `id=eq.${encodeURIComponent(p.id)}`, { image: kept });
      out.push({ id: p.id, r: why });
    } catch (e) {
      out.push({ id: p.id, r: `erro ${String(e.message).slice(0, 50)}` });
    }
  }
  res.status(200).json({ total: rows.length, ok: out.filter((x) => ['amazon', 'post', 'post sem selo', 'meli.la'].includes(x.r)).length, out });
}
