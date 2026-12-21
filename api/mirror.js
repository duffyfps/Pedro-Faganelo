// Espelhamento: lê os canais de origem no Telegram e coloca as ofertas na sua fila com o SEU link
// Chamado a cada 2–5 min pelo cron-job.org: /api/mirror?key=CRON_SECRET
import { db } from '../lib/db.js';
import { getItems, asinFromUrl } from '../lib/amazon.js';
import { idsFromUrl, affiliateLink } from '../lib/ml.js';
import { fetchChannel, storeOf, followRedirects, parsePostText } from '../lib/telegram.js';
import { processProduct, LINK_PLACEHOLDER } from '../lib/offers.js';
import { requireCronKey } from '../lib/auth.js';
import { sendDue } from '../lib/sender.js';
import { shortAmazon } from '../lib/amazonShort.js';
import { trackShortLink, trackLink, watch, readState, writeState } from '../lib/alerts.js';
import { inQuietHours } from '../lib/sender.js';
import { resolveCompetitorLink, createMlLink, sameProduct, mlLinkImage } from '../lib/mlLink.js';
import { hasWatermark, amazonImage, amazonPageInfo, cleanPhotoUrl } from '../lib/watermark.js';
import { looksLikeHook } from '../lib/offers.js';
import { keepPhoto, keepBuffer } from '../lib/photoStore.js';
import { isCleanPhoto, pickCleanPhoto, cropBands } from '../lib/cleanPhoto.js';
import { checkSome } from '../lib/availability.js';
import { fetchWaGroup, waGroups } from '../lib/waSource.js';
import { shopeeIds, shopeeProduct, shopeeShortLink } from '../lib/shopee.js';

const TIME_BUDGET_MS = 45_000;

// Link da Amazon no formato mais curto aceito: amazon.com.br/dp/ASIN?tag=SUA_TAG
const amazonLink = (asin) =>
  asin && process.env.AMAZON_TAG ? `https://amazon.com.br/dp/${asin}?tag=${encodeURIComponent(process.env.AMAZON_TAG.trim())}` : null;
const FIRST_RUN_POSTS = 5;

async function mlData(ids) {
  // Consulta simples à API pública: se recusar (403), só segue sem enriquecer.
  // Nunca pausa a geração via navegador por causa disto.
  const h = {};
  if (process.env.ML_ACCESS_TOKEN) h.Authorization = `Bearer ${process.env.ML_ACCESS_TOKEN}`;
  try {
    if (ids.item) {
      const r = await fetch(`https://api.mercadolibre.com/items/${ids.item}`, { headers: h });
      if (r.ok) {
        const it = await r.json();
        return { title: it.title, price: it.price, listPrice: it.original_price, image: it.pictures?.[0]?.secure_url || it.thumbnail };
      }
    }
    if (ids.product) {
      const r = await fetch(`https://api.mercadolibre.com/products/${ids.product}`, { headers: h });
      if (r.ok) {
        const p = await r.json();
        return { title: p.name, price: p.buy_box_winner?.price, listPrice: p.buy_box_winner?.original_price, image: p.pictures?.[0]?.url };
      }
    }
  } catch {}
  return {};
}

export default async function handler(req, res) {
  if (!requireCronKey(req, res)) return;
  const started = Date.now();
  // Fontes: canais do Telegram (SOURCE_CHANNELS) e/ou grupos de WhatsApp (SOURCE_WA_GROUPS, ids …@g.us)
  const tg = process.env.SOURCE_CHANNELS ?? (process.env.SOURCE_WA_GROUPS ? '' : 'xetdaspromocoes');
  const channels = [...tg.split(',').map((s) => s.trim()).filter(Boolean), ...waGroups().map((g) => `wa:${g}`)];
  const out = { posts: 0, queued: 0, skipped: [], errors: [] };

  for (const channel of channels) {
    try {
      const key = `last:${channel}`;
      const [st] = await db.select('state', `key=eq.${encodeURIComponent(key)}`);
      const last = st ? Number(st.value) : null;
      const posts = channel.startsWith('wa:') ? await fetchWaGroup(channel.slice(3), last) : await fetchChannel(channel);
      if (!posts.length) continue;
      let todo = last === null ? posts.slice(-FIRST_RUN_POSTS) : posts.filter((p) => p.id > last);
      let lastDone = last ?? 0;

      // 1) Descobre para onde cada link leva
      const jobs = [];
      for (const post of todo) {
        if (Date.now() - started > TIME_BUDGET_MS) break;
        out.posts++;
        lastDone = post.id;
        const link = post.links.find(storeOf);
        if (!link) { out.skipped.push(`${post.id}: outra loja`); continue; }
        const store = storeOf(link);
        const chain = await followRedirects(link);
        jobs.push({ post, store, chain, info: parsePostText(post.text) });
      }

      // 2) Amazon: busca tudo de uma vez na API (até 10 por chamada) já com a SUA tag
      const amzJobs = jobs.filter((j) => j.store === 'amazon');
      amzJobs.forEach((j) => (j.asin = j.chain.map(asinFromUrl).find(Boolean)));
      const asins = [...new Set(amzJobs.map((j) => j.asin).filter(Boolean))];
      const found = new Map();
      const useApi = !!(process.env.AMAZON_CLIENT_ID && process.env.AMAZON_CLIENT_SECRET);
      for (let i = 0; useApi && i < asins.length; i += 10) {
        try {
          (await getItems(asins.slice(i, i + 10))).forEach((p) => found.set(p.id, p));
        } catch (e) {
          out.errors.push(`Amazon: ${e.message.slice(0, 200)}`);
        }
      }

      // 3) Monta as ofertas
      for (const j of jobs) {
        const source = `${channel}/${j.post.id}`;
        let p = null;
        if (j.store === 'amazon') {
          if (!j.asin) { out.skipped.push(`${j.post.id}: Amazon sem ASIN`); continue; }
          const base = found.get(`amz:${j.asin}`);
          if (base) p = { ...base };
          else {
            // Sem a API da Amazon: usa título e preço do post + link com a SUA tag. O que faltar no post
            // (nome do produto quando o post só traz a chamada; preço "De") vem da página do produto na Amazon.
            const hookTitle = looksLikeHook(j.info.title);
            const needPage = !j.info.title || hookTitle || (!j.info.listPrice && Date.now() - started < 30000); // o "De" só se der tempo
            const pg = needPage ? await amazonPageInfo(j.asin) : null;
            const title = !j.info.title || hookTitle ? pg?.title : j.info.title;
            if (hookTitle && !j.info.rawHook) j.info.rawHook = j.info.title; // a "chamada" vira chamada mesmo
            const price = j.info.price || pg?.price;
            if (!process.env.AMAZON_TAG || !title || !price) {
              out.skipped.push(`${j.post.id}: Amazon sem dados${!title ? ' (sem nome do produto)' : ''}`);
              continue;
            }
            const list = j.info.listPrice || (pg?.listPrice > price * 1.05 ? pg.listPrice : null);
            if (pg) out.photos = [...(out.photos || []), `${j.post.id}: página da Amazon → ${[!j.info.title || hookTitle ? 'nome' : '', !j.info.listPrice && list ? 'preço De' : ''].filter(Boolean).join(' + ') || 'nada'}`];
            p = {
              id: `amz:${j.asin}`,
              store: 'amazon',
              title,
              image: null,
              price,
              listPrice: list,
              url: amazonLink(j.asin),
            };
          }
        } else if (j.store === 'shopee') {
          // Shopee: dados do produto pela API de afiliados + link curto da SUA conta (s.shopee.com.br)
          const ids = j.chain.map(shopeeIds).find((x) => x.itemId) || {};
          if (!ids.itemId) { out.skipped.push(`${j.post.id}: Shopee sem produto`); continue; }
          let d = null, url = null;
          try {
            d = await shopeeProduct(ids);
            url = await shopeeShortLink(d?.productLink || `https://shopee.com.br/product/${ids.shopId}/${ids.itemId}`, 'grupo');
          } catch (e) {
            out.errors.push(`Shopee: ${String(e.message).slice(0, 150)}`);
          }
          await trackLink('shopee', !!url, url ? 'ok' : 'sem link').catch(() => {});
          const price = j.info.price || d?.price; // o preço do post costuma já ter cupom/Pix
          if (!url || !price || !(d?.title || j.info.title)) { out.skipped.push(`${j.post.id}: Shopee sem ${!url ? 'link de afiliado' : 'dados'}`); continue; }
          p = {
            id: `shp:${ids.shopId || 0}_${ids.itemId}`,
            store: 'shopee',
            title: d?.title || j.info.title,
            image: d?.image || null,
            price,
            listPrice: j.info.listPrice || d?.listPrice || null,
            url,
          };
        } else {
          let ids = j.chain.map(idsFromUrl).find((x) => x.item || x.product) || {};
          let productUrl = null;
          // Link do concorrente cai no perfil social: abre a página e pega o produto em destaque
          if (!ids.item && !ids.product && process.env.ML_COOKIE && Date.now() - started < 30000) {
            const r = await resolveCompetitorLink(j.chain.at(-1));
            if (r.product) { productUrl = r.product; ids = idsFromUrl(r.product); }
            else out.mlLinks = [...(out.mlLinks || []), `produto: ${r.why}`];
          }
          const openUrl = productUrl
            ? productUrl
            : ids.product
            ? `https://www.mercadolivre.com.br/p/${ids.product}`
            : ids.item
              ? `https://produto.mercadolivre.com.br/${ids.item.replace(/^MLB/, 'MLB-')}`
              : j.chain.at(-1);
          const d = ids.item || ids.product ? await mlData(ids) : {};
          p = {
            id: `ml:${ids.item || ids.product || `post:${source}`}`,
            store: 'ml',
            title: d.title || j.info.title,
            image: d.image || null,
            price: d.price || j.info.price,
            listPrice: d.listPrice || j.info.listPrice,
            openUrl,
            url: process.env.ML_AUTO_LINK === 'true' && (ids.item || ids.product) ? affiliateLink(openUrl, openUrl) : null,
          };
          if (!p.title || !p.price) { out.skipped.push(`${j.post.id}: ML sem título/preço`); continue; }
          // Gera o SEU meli.la pelo gerador oficial de afiliados.
          // Orçamento da rodada (21/12/2026): se a rodada já passou de 35s, a
          // oferta entra sem link e gera na fila, para o espelho não travar (504).
          if (process.env.ML_COOKIE && (ids.item || ids.product) && Date.now() - started < 35000) {
            const ml = await createMlLink(openUrl);
            // Trava: o produto do link tem que ser o mesmo do post. Se não for, NÃO manda (fica no painel).
            const wrong = ml.url && j.info.title && ml.title && !sameProduct(j.info.title, ml.title);
            // Ajudante no computador do dono (extensão do Chrome) ligado nos últimos 5 min: sem meli.la aqui,
            // a oferta espera o ajudante gerar o link (não sai com o link longo, que não abre a página de afiliado)
            const helperOn = Date.now() - Number((await readState('ml_helper_at').catch(() => 0)) || 0) < 5 * 60000;
            p.url = wrong ? null : ml.url || (helperOn ? null : p.url) || null; // sem meli.la e sem ajudante: link longo com a etiqueta
            if (!wrong && ml.images?.length) j.mlImages = ml.images;
            if (!wrong && ml.image && !p.image) p.image = ml.image; // foto oficial do anúncio (reserva) // sem link garantido: fica no painel para você colar o seu
            out.mlLinks = [...(out.mlLinks || []), wrong ? `produto diferente: "${ml.title.slice(0, 50)}"` : ml.url ? 'meli.la' : p.url ? `link com etiqueta (meli.la falhou: ${ml.why})` : `sem link: ${ml.why}`];
            if ((ml.url || !helperOn) && !String(ml.why || '').startsWith('limite')) await trackLink('ml', !!ml.url, ml.why).catch(() => {});
          }
        }
        // Foto: SEMPRE a foto oficial do anúncio (Mercado Livre ou Amazon). A foto do post pode ter logo/nome de
        // outro canal (ex.: @xetdaspromocoes no canto) — só entra se a loja não tiver foto E a conferência disser que está limpa.
        const meliLink = j.chain.find((u) => /^https:\/\/meli\.la\//.test(u)) || j.post.links?.find((u) => /^https:\/\/meli\.la\//.test(u));
        let official = p.image || null;
        if (!official && p.store === 'amazon') official = await amazonImage(j.asin);
        if (!official && p.store === 'ml') official = j.mlImages?.[0] || (meliLink ? await mlLinkImage(meliLink) : null);
        if (!official && j.post.altImage && (await hasWatermark(j.post.altImage)).wm === false) official = j.post.altImage;
        if (official) {
          p.image = official;
          if (j.post.image) out.photos = [...(out.photos || []), `${j.post.id}: foto da loja (a do post é ignorada)`];
        } else if (j.post.image) {
          const wm = await hasWatermark(j.post.image);
          let cut = null;
          if (wm.wm && wm.hit) {
            const c = cleanPhotoUrl(j.post.image, wm.hit);
            if (c && (await hasWatermark(c)).wm === false) cut = c;
          }
          p.image = wm.wm === false ? j.post.image : cut;
          out.photos = [...(out.photos || []), `${j.post.id}: sem foto da loja; post ${wm.wm === false ? 'limpo' : wm.why} → ${p.image ? (cut ? 'foto do post sem o selo' : 'foto do post') : 'sem foto'}`];
        }
        // Foto com banner/texto (ex.: "O ÚNICO GIGANTE NO TAMANHO"): troca por uma do anúncio só com o produto no fundo branco
        // Orçamento da rodada (21/12/2026): conferências opcionais de foto só com tempo de sobra.
        if (p.image && p.store === 'ml' && Date.now() - started < 25000) {
          const alts = [...(j.mlImages || []), j.post.altImage].filter((u) => u && u !== p.image);
          if (alts.length && (await isCleanPhoto(p.image)) === false) {
            const better = await pickCleanPhoto(alts);
            if (better) { p.image = better; out.photos = [...(out.photos || []), `${j.post.id}: banner → foto limpa do anúncio`]; }
          }
        }
        // Foto com tarja de texto na borda (ex.: "Creme Firmador Pele Seca" na lateral): recorta só o produto
        if (p.image && Date.now() - started < 20000) {
          try {
            const crop = await cropBands(p.image);
            if (crop) {
              const kept = await keepBuffer(crop, `crop_${String(p.id).replace(/[^\w-]+/g, '_').slice(-60)}`, 'image/jpeg');
              if (kept) { p.image = kept; out.photos = [...(out.photos || []), `${j.post.id}: tarja na borda → recortada`]; }
            }
          } catch {}
        }
        if (p.store === 'amazon') {
          // Link curto (link.amazon) só quando ligado no banco: state amazon_short = 'on'
          const shortOn = (await readState('amazon_short')) === 'on';
          const short = shortOn ? await shortAmazon(j.asin) : { url: null, why: 'desligado' };
          p.url = short.url || amazonLink(j.asin) || p.url;
          out.shortLinks = out.shortLinks || [];
          out.shortLinks.push(short.url ? 'curto' : `normal: ${short.why}`);
          if (shortOn && process.env.AMAZON_COOKIE) await trackShortLink(!!short.url, short.why).catch(() => {});
        }
        p.coupons = j.info.coupons;
        p.pix = !!j.info.pix;
        p.meliPlus = !!j.info.meliPlus;
        p.prime = !!j.info.prime;
        p.checkout = !!j.info.checkout;
        p.hook = j.info.hook;
        p.rawHook = j.info.rawHook;
        p.extras = j.info.extras;
        // Foto do Telegram expira: guarda uma cópia permanente antes de salvar
        if (p.image) p.image = await keepPhoto(p.image, `${p.id}_${j.post.id}`);
        try {
          if (await processProduct(p, { source })) out.queued++;
          else out.skipped.push(`${j.post.id}: repetida`);
        } catch (e) {
          if (/duplicate|23505/.test(e.message)) out.skipped.push(`${j.post.id}: já lida`);
          else out.errors.push(`${j.post.id}: ${e.message.slice(0, 200)}`);
        }
      }

      if (lastDone > (last ?? 0)) await db.upsert('state', [{ key, value: String(lastDone) }], 'key');
    } catch (e) {
      out.errors.push(`${channel}: ${e.message.slice(0, 200)}`);
    }
  }

  // Vigia: canal parado ou leitura do Telegram falhando (só em horário de envio)
  try {
    const now = Date.now();
    if (out.posts > 0) await writeState('last_post_at', now);
    const tgFail = out.errors.some((e) => /Telegram|xetdas/i.test(e));
    const fails = tgFail ? (Number(await readState('tg_fail_count')) || 0) + 1 : 0;
    await writeState('tg_fail_count', fails);
    await watch('telegram', fails >= 20,
      'não estou conseguindo ler o canal do Telegram há ~5 minutos. Pode ser instabilidade ou mudança no canal.',
      'a leitura do canal do Telegram voltou ao normal.');
    const quiet = (await readState('quiet_hours')) ?? process.env.QUIET_HOURS ?? '22-8';
    const quietNow = inQuietHours(new Date(), quiet);
    if (quietNow) await writeState('last_post_at', now); // à noite não conta: o relógio recomeça às 8h
    const lastPost = Number(await readState('last_post_at')) || now;
    const idleMin = (now - lastPost) / 60000;
    await watch('idle', !quietNow && idleMin > 45,
      `nenhum post novo no canal há ${Math.round(idleMin)} minutos (horário de envio). O canal pode ter parado ou mudado de formato.`,
      'o canal voltou a postar e as ofertas estão chegando de novo.');
  } catch {}

  // Fila com validade (20/12/2026): pendente sem link há +1h é descartada.
  try {
    const velhas = await db.select("offers", "status=eq.pending&needs_link=eq.true&created_at=lt." + new Date(Date.now() - 60 * 60000).toISOString() + "&select=id&limit=500");
    for (const o of velhas) await db.update("offers", "id=eq." + o.id, { status: "rejected" });
    if (velhas.length) out.filaExpirada = velhas.length;
  } catch {}
  // Ofertas ML pendentes sem link: tenta gerar no servidor antes de enviar.
  // Orçamento de tempo (20/12/2026): só entra se a rodada está rápida e gera
  // no máximo 1 por rodada, para o espelho nunca estourar o tempo (504).
  try {
    if (Date.now() - started < 15000) {
      const since = new Date(Date.now() - 60 * 60000).toISOString();
      const pend = await db.select("offers", "status=eq.pending&needs_link=eq.true&created_at=gte." + since + "&product_id=like.ml:*&select=id,message,product_id,score,products(url,title)&order=score.desc&limit=1");
      for (const o of pend) {
        const u = o.products?.url;
        if (!u || !/^https:\/\/(www|produto)\.mercadolivre\.com\.br\//.test(u)) continue;
        let target = u;
        if (u.includes("/social/")) { const r = await resolveCompetitorLink(u); if (r.product) target = r.product; }
        const ml = await createMlLink(target);
        if (!String(ml.why || '').startsWith('limite')) await trackLink('ml', !!ml.url, ml.why).catch(() => {});
        if (ml.url) {
          await db.update("offers", "id=eq." + o.id, { message: String(o.message || "").split(LINK_PLACEHOLDER).join(ml.url), needs_link: false });
          await db.update("products", "id=eq." + encodeURIComponent(o.product_id), { url: ml.url });
          out.mlRetry = [...(out.mlRetry || []), o.id + ": meli.la"];
        } else out.mlRetry = [...(out.mlRetry || []), o.id + ": " + ml.why];
      }
    }
  } catch (e) { out.errors.push("mlRetry: " + e.message.slice(0, 120)); }

  try {
    out.whatsapp = await sendDue();
  } catch (e) {
    out.errors.push(`envio: ${e.message.slice(0, 200)}`);
  }
  // A cada ~4 min (se sobrar tempo): confere se anúncios já enviados continuam no ar e tira do site os pausados
  try {
    if (Date.now() - started < 25000) {
      const lastCheck = Number(await readState('avail_last')) || 0;
      if (Date.now() - lastCheck > 4 * 60000) {
        await writeState('avail_last', Date.now());
        out.avail = await checkSome(4);
      }
    }
  } catch (e) {
    out.errors.push(`disponibilidade: ${e.message.slice(0, 120)}`);
  }
  out.ms = Date.now() - started;
  res.status(200).json(out);
}
