import { db } from './db.js';
import { brand } from './brand.js';
import { priceHook } from './telegram.js';

export const LINK_PLACEHOLDER = '[COLE SEU LINK AQUI]';

const brl = (n) =>
  Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\s/g, ' ');
const DAY = 86400000;

// Categorias que costumam ser falsificadas: nelas vale avisar que é loja oficial (produto original)
const FAKE_PRONE = new RegExp(
  [
    // calçados e roupas de marca
    't[êe]nis', 'chuteira', 'sapat', 'bota\\b', 'sand[áa]lia', 'chinelo', 'havaianas', 'crocs',
    'camis[ae]', 'camiseta', 'jaqueta', 'moletom', 'bon[ée]\\b', 'bermuda', 'cal[çc]a\\b', 'meia',
    'nike', 'adidas', 'puma', 'new balance', 'asics', 'mizuno', 'vans\\b', 'converse', 'olympikus', 'fila\\b',
    'lacoste', 'tommy', 'calvin klein', 'ralph lauren', 'polo\\b', 'oakley', 'ray-?ban', 'reserva\\b',
    // perfumes, cosméticos, cabelo
    'perfume', 'col[ôo]nia', 'eau de', '\\bedt\\b', '\\bedp\\b', 'body splash', 'k[ée]rastase', "l'?or[ée]al",
    'wella', 'truss', 'redken', 'maquiagem', 'batom', 'rimel', 'm[áa]scara de c[íi]lios', 's[ée]rum', 'protetor solar',
    'skincare', 'hidratante', 'creme', 'la roche', 'vichy', 'cerave', 'nivea', 'natura', 'botic[áa]rio',
    // eletrônicos e acessórios
    'fone', 'airpods', 'earbuds', 'headset', 'headphone', '\\bjbl\\b', 'beats', 'carregador', 'cabo usb', 'power ?bank',
    'smartwatch', 'rel[óo]gio', 'apple watch', 'galaxy watch', 'garmin', 'iphone', 'ipad', 'galaxy', 'xiaomi', 'redmi',
    'celular', 'smartphone', '\\bssd\\b', 'pendrive', 'pen drive', 'cart[ãa]o de mem[óo]ria', 'micro ?sd', 'hd externo',
    'controle (ps|xbox|dualsense)', 'dualsense', 'joycon', 'nintendo', 'playstation',
    // outros muito copiados
    'stanley', 'lego', 'pok[ée]mon', 'whey', 'creatina', 'suplemento', '[óo]culos', 'bolsa', 'mochila', 'carteira',
  ].join('|'),
  'i'
);
export const isFakeProne = (title = '') => FAKE_PRONE.test(title);

// ---------- Curadoria: nota de cada oferta (quanto maior, mais vale a pena mandar) ----------
// Muito procurado pelo público de grupos de promoção
const HOT = new RegExp(
  [
    'iphone', 'galaxy s', 'galaxy a', 'xiaomi', 'redmi', 'poco\\b', 'motorola', 'celular', 'smartphone',
    'fone', 'airpods', '\\bjbl\\b', 'headset', 'smart ?tv', '\\btv\\b', 'polegadas', 'notebook', 'monitor', 'ssd\\b',
    'air ?fryer', 'fritadeira', 'perfume', 'eau de', 'parfum', 'elixir', '212 vip', 'invictus', 'one million', 'sauvage',
    't[êe]nis', 'jordan', 'air force', 'chuteira', 'ps5', 'playstation', 'xbox', 'nintendo', 'switch', 'dualsense',
    'whey', 'creatina', 'panela', 'tramontina', 'stanley', 'smartwatch', 'apple watch', 'kindle', 'cafeteira',
    'nespresso', 'dolce gusto', 'aspirador', 'rob[ôo] aspirador', 'geladeira', 'micro-?ondas', 'lava[- ]lou[çc]a',
    'soundbar', 'echo dot', 'alexa', 'fire tv', 'chromecast', 'gta', 'lego', 'pok[ée]mon',
  ].join('|'),
  'i'
);
// Interesse médio: roupa, casa, cuidados pessoais, ferramentas
const WARM = new RegExp(
  [
    'camis[ae]', 'camiseta', 'polo\\b', 'cal[çc]a', 'bermuda', 'short', 'jaqueta', 'moletom', 'cueca', 'meia', 'suti[ãa]',
    'toalha', 'len[çc]ol', 'travesseiro', 'edredom', 'manta', 'cobertor', 'colch[ãa]o', 'cadeira', 'mesa\\b',
    'shampoo', 'condicionador', 'hidratante', 'protetor solar', 'desodorante', 'barbeador', 'gillette', 'oneblade',
    'parafusadeira', 'furadeira', 'ferramenta', 'mochila', 'rel[óo]gio', '[óo]culos', 'chocolate', 'chocottone', 'panetone',
    'liquidificador', 'batedeira', 'ventilador', 'forno', 'fechadura', 'l[âa]mpada', 'caixa de som', 'teclado', 'mouse',
  ].join('|'),
  'i'
);
// Nicho demais / pouco retorno
const COLD = /\brefil\b|pe[çc]a de reposi|parafuso\b|capinha|pel[íi]cula|adaptador|cabo\b|filtro de|etiqueta|apostila/i;

export function audienceOf(title = '') {
  if (HOT.test(title)) return 'alto';
  if (COLD.test(title)) return 'baixo';
  if (WARM.test(title)) return 'médio';
  return 'normal';
}

// "Título" que na verdade é só a chamada do post (ex.: "MENOR VALOR NESSE LAVA E SECA", "CORREEEE, VOLTOU")
const HYPE = /\b(corr+e+|voltou|baixou+|precinho|menor\s+(pre[cç]o|valor)|imperd[ií]vel|aproveit|bug|erro\s+de\s+pre[cç]o|vai\s+acabar|acabando|queima|despencou|caiu|olha\s+(isso|esse|essa)|socorro|absurdo|surreal|nunca\s+vi|chegou|corre\s+que)/i;
export function looksLikeHook(t) {
  const s = String(t || '').trim();
  if (!s) return false;
  const letters = s.replace(/[^A-Za-zÀ-ÿ]/g, '');
  const upper = letters ? letters.replace(/[^A-ZÀ-Þ]/g, '').length / letters.length : 0;
  const words = s.split(/\s+/).length;
  return (upper > 0.85 && words <= 9 && HYPE.test(s)) || /^(menor\s+(pre[cç]o|valor)|corr+e+|voltou|baixou|no\s+precinho|olha\s+(isso|esse|essa))\b/i.test(s) || /\b(nesse|nessa|desse|dessa)\s*$/i.test(s.replace(/[!?.]+$/, ''));
}
export function scoreOffer(p) {
  const aud = { alto: 20, médio: 8, normal: 0, baixo: -15 }[audienceOf(p.title)];
  let s = Math.min(p.discountPct || 0, 70); // "De R$" muito inflado não conta além de 70%
  s += aud;
  if ((p.coupons || []).length) s += 5;
  if (p.lowest30d) s += 20;
  if (p.dealType === 'LIGHTNING_DEAL') s += 15;
  else if (p.dealType) s += 8;
  if (p.price < 15) s -= 10; // muito barato: pouco retorno
  if (p.hook) s += 3; // chamada boa costuma engajar
  // Post sem preço "De" (sem desconto calculado), mas o grupo avisando que está bom ("voltou", "corre", "menor valor")
  if (HYPE.test(String(p.rawHook || p.hook || ''))) s += (p.discountPct || 0) ? 4 : 10;
  return Math.round(s);
}

// Estilo Baratinho Diário:
// 🚨 *Produto* (🆘 + chamada só quando a promoção vale a pena de verdade)
// 💰 ~De R$ X~ por R$ Y no Pix / 🎟️ Cupom: *X* / 🛍️ link / ✅ Loja Oficial no ML
const brlShort = (n) => brl(n).replace(/,00$/, '');
// 🆘 só quando vale a pena de verdade (o resto vai com 🚨): menor preço real no nosso histórico de 30 dias,
// desconto muito alto (70%+), relâmpago com 50%+ ou o próprio post avisando que é o menor preço/valor já visto.
// (O "De" que os grupos usam costuma ser inflado: 60% sozinho não basta.)
const LOWEST_HOOK = /menor\s+(pre[cç]o|valor)|pre[cç]o\s+hist[oó]rico|nunca\s+(vi|esteve|teve)|m[ií]nimo\s+hist/i;
export const isSuperDeal = (p) =>
  !!p.lowest30d ||
  (p.discountPct || 0) >= 70 ||
  (p.dealType === 'LIGHTNING_DEAL' && (p.discountPct || 0) >= 50) ||
  LOWEST_HOOK.test(String(p.rawHook || ''));
function composeBaratinho(p) {
  const title = p.title.length > 100 ? p.title.slice(0, 97).trimEnd() + '…' : p.title;
  const lines = [];
  // A chamada do post (mesmo exagerada) vai nos dois casos; só o emoji muda
  const hook = priceHook(p.rawHook, p.price, title) || p.hook || '';
  lines.push(`${isSuperDeal(p) ? '🆘' : '🚨'} *${hook ? `${hook.replace(/[\s!?.]+$/, '')}! ` : ''}${title}*`, '');
  const de = p.listPrice && p.listPrice > p.price ? `~De ${brlShort(p.listPrice)}~ ` : '';
  lines.push(`💰 ${de}por ${brlShort(p.price)}${p.pix ? ' no Pix' : ''}`);
  const cps = [...new Set((p.coupons || []).map((c) => String(c).trim()).filter(Boolean))];
  const bold = (c) => c.split(/\s*\+\s*/).map((x) => `*${x}*`).join(' + ');
  if (cps.length) lines.push(`🎟️ ${cps.some((c) => c.includes('+')) ? 'Cupons' : 'Cupom'}: ${cps.map(bold).join(' ou ')}`);
  if (p.meliPlus) lines.push('⚠️ Cupom exclusivo para assinantes Meli+');
  if (p.prime) lines.push('⚠️ Oferta exclusiva para assinantes Prime');
  if (p.checkout) lines.push('💡 O desconto aparece na finalização da compra');
  if (p.dealType === 'LIGHTNING_DEAL') lines.push('⚡ Oferta relâmpago — acaba rápido!');
  lines.push('', `🛍️ ${p.url || LINK_PLACEHOLDER}`);
  const ex = (p.extras || []).map((e) => e.replace(/^[^\p{L}\p{N}]+/u, '').split(/\s*⚠️\s*/)[0].trim());
  const tail = [];
  if (ex.some((e) => /loja oficial|vendido pela amazon/i.test(e))) tail.push(`✅ Loja Oficial ${p.store === 'amazon' ? 'na Amazon' : p.store === 'shopee' ? 'na Shopee' : 'no ML'}`);
  const frete = ex.find((e) => /frete gr[áa]tis/i.test(e) && !/cupo[mn]|pix|pagamento/i.test(e));
  if (frete) tail.push(`🚚 ${frete}`);
  if (tail.length) lines.push('', ...tail);
  return lines.join('\n');
}

export function composeMessage(p) {
  if (brand().msgStyle === 'baratinho') return composeBaratinho(p);
  const store = p.store === 'amazon' ? 'Amazon' : p.store === 'shopee' ? 'Shopee' : 'Mercado Livre';
  const title = p.title.length > 100 ? p.title.slice(0, 97).trimEnd() + '…' : p.title;
  const lines = [];
  // Chamada; se o cupom for só para Meli+, avisa já na primeira linha (sem repetir se a chamada já fala)
  let hook = p.hook || '';
  if (p.meliPlus && !/meli\s*(\+|plus)/i.test(hook)) hook = hook ? `${hook} — cupom exclusivo Meli+` : 'Cupom exclusivo Meli+';
  if (p.prime && !/prime/i.test(hook)) hook = hook ? `${hook} — oferta exclusiva Prime` : 'Oferta exclusiva Prime';
  if (hook) lines.push(`*${hook}*`, '');
  lines.push(`*${title}*`, '');
  if (p.listPrice && p.listPrice > p.price) lines.push(`De ~${brl(p.listPrice)}~`);
  lines.push(`💰 *${brl(p.price)}*${p.pix ? ' no Pix' : ''}${p.discountPct ? ` (${p.discountPct}% OFF)` : ''}`);
  // vários cupons na mesma linha: 🎟️ Cupom: *EXCLUSIVO* ou *MELIXF9*
  const cps = [...new Set((p.coupons || []).map((c) => String(c).trim()).filter(Boolean))];
  // Pix obrigatório vai na mesma linha do cupom; sem cupom, linha própria
  const pixTxt = p.pix ? ' + selecione *Pix* no pagamento' : '';
  const bold = (c) => c.split(/\s*\+\s*/).map((x) => `*${x}*`).join(' + ');
  if (cps.length) lines.push(`🎟️ ${cps.some((c) => c.includes('+')) ? 'Cupons' : 'Cupom'}: ${cps.map(bold).join(' ou ')}${pixTxt}`);
  else if (p.pix) lines.push('⚠️ Selecione *Pix* no pagamento');
  if (p.checkout) lines.push('💡 O desconto aparece na finalização da compra');
  let official = false;
  for (const e of p.extras || []) {
    if (/cupo[mn]|pix|pagamento/i.test(e)) continue;
    // "Loja oficial" / "Vendido por" só aparece quando o produto costuma ser falsificado
    if (/loja oficial|vendido por/i.test(e)) { official = official || /oficial/i.test(e); continue; }
    lines.push(`ℹ️ ${e.replace(/^[^\p{L}\p{N}]+/u, '')}`);
  }
  if (official && isFakeProne(p.title)) lines.push('✅ Vendido pela *loja oficial* — produto original');
  if (p.dealType === 'LIGHTNING_DEAL') lines.push('⚡ Oferta relâmpago — acaba rápido!');
  else if (p.dealType) lines.push('🏷️ Oferta por tempo limitado');
  if (p.lowest30d) lines.push('📉 Menor preço dos últimos 30 dias');
  lines.push('', `🛒 ${store}: ${p.url || LINK_PLACEHOLDER}`);
  return lines.join('\n');
}

// Registra produto + preço; decide se vira oferta na fila. Retorna a oferta criada ou null.
const normTitle = (t = '') => String(t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

export async function processProduct(p, { force = false, source = null } = {}) {
  await db.upsert('products', [
    {
      id: p.id,
      store: p.store,
      title: p.title,
      image: p.image || null,
      url: p.url || p.openUrl || null,
      updated_at: new Date().toISOString(),
    },
  ]);

  const since = new Date(Date.now() - 30 * DAY).toISOString();
  const hist = await db.select(
    'price_history',
    `product_id=eq.${encodeURIComponent(p.id)}&seen_at=gte.${since}&select=price&order=seen_at.desc&limit=500`
  );
  await db.insert('price_history', [{ product_id: p.id, price: p.price, list_price: p.listPrice || null }]);

  const prices = hist.map((h) => Number(h.price));
  const min30 = prices.length ? Math.min(...prices) : null;
  p.lowest30d = prices.length >= 3 && p.price < min30;

  if (!p.discountPct && p.listPrice && p.listPrice > p.price)
    p.discountPct = Math.round((1 - p.price / p.listPrice) * 100);

  if (!force) {
    // Evita repetir: já na fila, ou postado nas últimas 24h sem queda de preço relevante (depois de 24h pode repetir)
    const recent = await db.select(
      'offers',
      `product_id=eq.${encodeURIComponent(p.id)}&created_at=gte.${new Date(Date.now() - DAY).toISOString()}&select=status,price,created_at&order=created_at.desc`
    );
    // Pendente velha (não saiu e já passou da hora) não trava: só conta a que entrou na última hora
    const fresh = (o) => Date.now() - Date.parse(o.created_at) < 3600000;
    if (recent.some((o) => o.status === 'pending' && fresh(o))) return null;
    const last = recent.find((o) => o.status === 'sent');
    if (last && p.price > Number(last.price) * 0.95) return null;
    // Mesmo produto vindo de outra fonte (ex.: os dois grupos postam o mesmo perfume): compara pelo nome
    const key = normTitle(p.title);
    if (key.length >= 12) {
      const near = await db.select(
        'offers',
        `product_id=neq.${encodeURIComponent(p.id)}&created_at=gte.${new Date(Date.now() - DAY).toISOString()}&select=status,price,created_at,products(title)&order=created_at.desc&limit=300`
      );
      const same = near.filter((o) => o.products && normTitle(o.products.title) === key);
      if (same.some((o) => o.status === 'pending' && fresh(o))) return null;
      const lastSame = same.find((o) => o.status === 'sent');
      if (lastSame && p.price > Number(lastSame.price) * 0.95) return null;
    }
  }

  const score = scoreOffer(p);

  const row = {
    product_id: p.id,
    price: p.price,
    old_price: p.listPrice || null,
    discount_pct: p.discountPct || null,
    lowest_30d: p.lowest30d,
    deal_type: p.dealType || null,
    deal_end: p.dealEnd || null,
    score,
    message: composeMessage(p),
  };
  if (source) {
    row.source = source;
    row.coupon = (p.coupons || []).join(', ') || null;
    row.needs_link = !p.url;
  }
  const [offer] = await db.insert('offers', [row]);
  return offer;
}
