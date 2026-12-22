'use strict';
/**
 * kiwifyCapa.js — capa e categoria dos produtos da Kiwify.
 *
 * 06/10/2026: os 921 produtos da conta estavam SEM imagem (o publicador nunca
 * subiu capa) e 23% caiam na categoria "Outros". A imagem nao sobe pela API
 * propria: o painel envia o arquivo a um servico de upload (Transloadit), pede
 * a moderacao (`/v1/uploads/moderate-image`) e so entao "Salvar produto" grava
 * `product_img`. O PUT da Kiwify troca o produto INTEIRO e entrega/checkout
 * moram em outras partes dele; montar esse corpo aqui arriscaria apagar o link
 * de entrega. Por isso quem salva e o proprio painel; daqui sai o arquivo, a
 * categoria e a conferencia pela API.
 */
const { erroIgnorado } = require('../utils/erroIgnorado');
const { categoriaKiwify, CATEGORIAS } = require('./kiwifyRegras');

const PAINEL = 'https://dashboard.kiwify.com';
const dormir = ms => new Promise(r => setTimeout(r, ms));

/**
 * Preco minimo que o painel aceita, em centavos da moeda. Medido em 06/10/2026:
 * o iene exige ¥1.000 e os 55 produtos em JPY estavam a ¥5 — o painel recusa
 * salvar QUALQUER mudanca neles ("O preco minimo e ¥1,000"), capa incluida.
 */
const PRECO_MINIMO = { JPY: 100000 };

// O que fazer com produto abaixo do minimo: decisao do dono em 06/10/2026 —
// vende em dolar, ao preco base dos estrangeiros (US$ 5,00 = 500 centavos).
const MOEDA_SUBSTITUTA = { moeda: 'USD', centavos: 500 };

/** O produto esta abaixo do minimo da moeda (e o painel nao salva)? Pura. */
function precoAbaixoDoMinimo(produto) {
  const min = PRECO_MINIMO[String((produto && produto.currency) || '').toUpperCase()];
  return !!min && Number(produto.price) < min;
}

/**
 * Quem entra na rodada. `produtos` vem da listagem da Kiwify; `livros` e o
 * mapa id-do-produto -> {title, topic, cover_path} do banco; `feitos` sao os ids
 * ja resolvidos; `forcar` sao ids que precisam de capa nova mesmo tendo imagem
 * (capa errada). Produto sem livro ligado fica de fora: subir a capa de outro
 * livro e pior que nenhuma. Pura.
 */
function filaDeCapas(produtos, livros, { feitos = new Set(), forcar = new Set(), limite = Infinity, converterMoeda = false } = {}) {
  const fila = [];
  // Forcados primeiro: a ordem da listagem da Kiwify muda entre chamadas.
  const ordem = [...(produtos || [])].sort((a, b) => (forcar.has(b && b.id) ? 1 : 0) - (forcar.has(a && a.id) ? 1 : 0));
  for (const p of ordem) {
    // soft_ban: a Kiwify bloqueou o produto e recusa QUALQUER edicao (403
    // SoftBanProduct). 07/10/2026: 6 deles no inicio da fila davam 3 falhas
    // seguidas por rodada, a rodada parava e nenhuma capa saia o dia todo.
    if (!p || !p.id || feitos.has(p.id) || p.soft_ban === true) continue;
    // Troca de moeda mexe em PRECO de produto no ar: so com --converter-moeda
    // (rodada acompanhada). Sem a opcao, o produto fica fora, como antes.
    const abaixo = precoAbaixoDoMinimo(p);
    if (abaixo && !converterMoeda) continue;
    const converter = abaixo;
    const precisa = !p.product_img || forcar.has(p.id) || converter;
    if (!precisa) continue;
    const livro = livros.get(p.id);
    if (!livro || !livro.cover_path) continue;
    fila.push({ id: p.id, nome: p.name, capa: livro.cover_path, categoria: categoriaKiwify(livro.title, livro.topic), trocar: !!p.product_img,
      ...(converter ? { moeda: { de: String(p.currency).toUpperCase(), ...MOEDA_SUBSTITUTA } } : {}) });
    if (fila.length >= limite) break;
  }
  return fila;
}

/** A categoria atual deve ser trocada? Vazia (999), ausente ou "Outros". Pura. */
function categoriaPrecisaTrocar(atual, nova) {
  // null e "" virariam 0 em Number(), que e "Saude e Esportes": contariam como preenchidos.
  const n = atual == null || String(atual).trim() === '' ? NaN : Number(atual);
  if (!Number.isInteger(n) || n === 999 || n === CATEGORIAS.outros) return nova !== CATEGORIAS.outros;
  return false;
}

/**
 * Abre o produto no painel, sobe a capa, acerta a categoria e salva.
 * Devolve { imagem, categoria } com o que o painel enviou. Lanca quando algo
 * nao aconteceu — quem chama confere pela API depois.
 */
async function aplicarNoPainel(page, item, { log = console, esperaMs = 1000 } = {}) {
  await page.goto(PAINEL + '/products/edit/' + item.id, { waitUntil: 'networkidle2', timeout: 90000 });

  // Capa errada: o campo de envio so aparece depois de remover a atual.
  if (item.trocar) {
    let removeu = false;
    for (let t = 0; t < 20 && !removeu; t++) {
      await dormir(esperaMs);
      removeu = await page.evaluate(() => {
      const a = [...document.querySelectorAll('*')].find(x => x.children.length === 0 && /^remover imagem$/i.test((x.textContent || '').trim()) && x.getBoundingClientRect().width > 0);
      if (a) { a.click(); return true; }
      return false;
      });
    }
    if (!removeu) throw new Error('KIWIFY_CAPA: "Remover imagem" nao apareceu');
    await dormir(1500);
  }

  let campo = null;
  for (let t = 0; t < 20 && !campo; t++) {
    await dormir(esperaMs);
    for (const i of await page.$$('input[type=file]')) {
      const a = await page.evaluate(e => e.accept + '|' + e.name, i);
      if (/^image\/jpeg,image\/jpg,image\/png\|files/.test(a)) campo = i;
    }
  }
  if (!campo) throw new Error('KIWIFY_CAPA: campo da imagem nao apareceu');

  // A moderacao e o sinal de que o arquivo subiu; o endereco dela e o que vai
  // ser gravado em product_img.
  // As duas esperas com .catch: uma rejeitada e nao lida derrubava o PROCESSO
  // inteiro (06/10/2026: moderacao que nao veio em 2 min matou a rodada toda).
  const moderou = page.waitForRequest(r => /\/v1\/uploads\/moderate-image/.test(r.url()) && r.method() === 'POST', { timeout: 120000 }).catch(() => null);
  const aprovou = page.waitForResponse(r => /\/v1\/uploads\/moderate-image/.test(r.url()) && r.request().method() === 'POST', { timeout: 120000 }).catch(() => null);
  await campo.uploadFile(item.capa);
  const pedido = await moderou;
  const resposta = await aprovou;
  if (!pedido || !resposta) throw new Error('KIWIFY_CAPA: o envio da imagem nao chegou a moderacao em 2 min');
  let imagem = null;
  try { imagem = JSON.parse(pedido.postData() || '{}').fileURL || null; } catch (_) { erroIgnorado('agents/kiwifyCapa.js:aplicarNoPainel', _); /* protocolo: corpo sem JSON, a conferencia pela API decide */ }
  const corpoModeracao = await resposta.text().catch(() => '');
  if (!resposta.ok() || !/"success"\s*:\s*true/.test(corpoModeracao)) throw new Error('KIWIFY_CAPA: moderacao recusou a imagem (' + resposta.status() + ')');

  let categoria = null;
  const atual = await page.evaluate(() => {
    const s = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === '999'));
    return s ? s.value : null;
  });
  if (categoriaPrecisaTrocar(atual, item.categoria)) {
    const ok = await page.evaluate((v) => {
      const s = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === '999'));
      if (!s) return false;
      s.value = String(v);
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return s.value === String(v);
    }, item.categoria);
    if (ok) categoria = item.categoria;
    else log.warn('categoria nao entrou no formulario de ' + item.id);
  }

  // Moeda abaixo do minimo: troca a moeda e digita o preco. O campo e v-money
  // (mascara por digitos): '500' vira 5,00 em dolar.
  if (item.moeda) {
    // Escolha REAL no select (handle.select): mudar o .value por codigo nao avisa a
    // mascara do preco, que seguia no formato do iene — '500' ficava 500, nao 5,00.
    const seletor = await page.evaluateHandle((de, para) => [...document.querySelectorAll('select')]
      .find(x => x.value === de && [...x.options].some(o => o.value === para) && x.getBoundingClientRect().width > 0) || null, item.moeda.de, item.moeda.moeda);
    const el = seletor.asElement();
    const trocou = !!el && (await el.select(item.moeda.moeda)).includes(item.moeda.moeda);
    if (!trocou) throw new Error('KIWIFY_MOEDA: seletor de moeda em ' + item.moeda.de + ' nao achado');
    await dormir(1500);
    // Ha mais de um campo de dinheiro na pagina (ofertas escondidas): so o VISIVEL
    // e o preco do produto. 06/10/2026: o primeiro achado era oculto e o clique
    // falhou com 'Node is either not clickable'.
    const ponto = await page.evaluate(() => {
      const i = [...document.querySelectorAll('input.v-money')].find(x => x.getBoundingClientRect().width > 0 && x.offsetParent !== null);
      if (!i) return null;
      i.scrollIntoView({ block: 'center' });
      const q = i.getBoundingClientRect();
      return { x: q.left + q.width / 2, y: q.top + q.height / 2 };
    });
    if (!ponto) throw new Error('KIWIFY_MOEDA: campo de preco visivel nao achado');
    await page.mouse.click(ponto.x, ponto.y, { clickCount: 3 });
    await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(String(item.moeda.centavos), { delay: 60 });
    const digitado = await page.evaluate(() => { const i = [...document.querySelectorAll('input.v-money')].find(x => x.getBoundingClientRect().width > 0 && x.offsetParent !== null); return i ? i.value : null; });
    // '500' na mascara de dolar tem de virar 5,00 / 5.00 — qualquer outra coisa e preco errado
    if (!/^\D*5[.,]00$/.test(String(digitado || '').trim())) throw new Error('KIWIFY_MOEDA: preco ficou ' + digitado + ' — nao salvo');
    await dormir(800);
  }

  // Salvar: o clique so conta quando o PUT do produto volta 200.
  // Espera crescente (5, 10, 20, 40 s): logo depois da moderacao a pagina ainda
  // processa a imagem e IGNORA o clique — sem erro e sem PUT (06/10/2026, varias
  // capas perdidas com 1,5 s de espera; a sonda com mais folga salvou).
  for (let tentativa = 1; tentativa <= 4; tentativa++) {
    await dormir(5000 * Math.pow(2, tentativa - 1));
    const ponto = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find(x => /salvar produto/i.test(x.textContent) && x.getBoundingClientRect().width > 0 && !x.disabled);
      if (!b) return null;
      b.scrollIntoView({ block: 'center' });
      const q = b.getBoundingClientRect();
      return { x: q.left + q.width / 2, y: q.top + q.height / 2 };
    });
    if (!ponto) continue;
    const salvou = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes('/v1/products/' + item.id), { timeout: 20000 }).catch(() => null);
    await page.mouse.click(ponto.x, ponto.y);
    const r = await salvou;
    if (r && r.ok()) {
      let enviado = {};
      try { enviado = JSON.parse(r.request().postData() || '{}'); } catch (_) { erroIgnorado('agents/kiwifyCapa.js:aplicarNoPainel', _); /* protocolo: corpo sem JSON, a conferencia pela API decide */ }
      return { imagem, categoria, moeda: enviado.currency || null, preco: enviado.price == null ? null : Number(enviado.price) };
    }
    if (r && r.status() === 429) throw new Error('KIWIFY_LIMITE: 429 ao salvar');
    // 403 ao salvar e recusa da CONTA (07/10/2026: rodadas inteiras de 403 junto
    // com o limite que pausa a publicacao). Repetir nao muda; o motivo vai no erro.
    if (r && r.status() === 403) {
      const corpo = await r.text().catch(() => '');
      throw new Error('KIWIFY_LIMITE: 403 ao salvar — ' + String(corpo).replace(/\s+/g, ' ').slice(0, 160));
    }
    // Sem PUT costuma ser validacao do formulario: a mensagem diz o porque.
    const aviso = await page.evaluate(() => [...document.querySelectorAll('.text-red-600, .text-red-500, [role=alert]')].filter(e => e.getBoundingClientRect().width > 0).map(e => e.textContent.trim().replace(/\s+/g, ' ')).filter(Boolean).slice(0, 2).join(' | '));
    if (aviso) throw new Error('KIWIFY_VALIDACAO: ' + aviso.slice(0, 160));
    log.warn('salvar nao confirmou (' + (r ? r.status() : 'sem PUT') + ') — tentativa ' + tentativa);
  }
  throw new Error('KIWIFY_CAPA: o painel nao salvou o produto');
}

module.exports = { filaDeCapas, categoriaPrecisaTrocar, aplicarNoPainel, precoAbaixoDoMinimo, PRECO_MINIMO, MOEDA_SUBSTITUTA };
