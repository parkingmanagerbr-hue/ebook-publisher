'use strict';
/**
 * publisherCaktoApi.js — publica e-book na Cakto pela API, sem navegador.
 *
 * O robo antigo (publishBacklog --plataforma=cakto) dirigia o wizard de
 * /dashboard/products/new. Em 26/09/2026 o wizard mudou: nao havia mais botao
 * "Continuar" nem campo de arquivo na etapa 2 — 0 de 2 publicados, 3 min por
 * livro e o navegador pendurado (foi o que levou a pausar o job no cron em
 * 25/09). Pela API sao tres chamadas e nenhum navegador:
 *
 *   POST  /api/products/            {name, description}     -> 201, cria
 *   GET   /api/product/{id}/                                -> objeto inteiro
 *   PUT   /api/product/{id}/        {...objeto, ...ajustes}  -> entrega, afiliacao, status
 *   PUT   /api/product/{id}/image/  multipart                -> capa
 *
 * A sessao e a mesma ja usada pela higiene: cookie salvo + token de CSRF
 * pedido em /get-csrf-token/ (que tambem GRAVA um cookie novo — precisa
 * mesclar, senao a escrita volta 403).
 *
 * Ritmo: uma chamada a cada 3 s. Rajada aciona o desafio do Cloudflare e
 * derruba a sessao salva (medido na auditoria de 15/09/2026).
 */
const { erroIgnorado } = require('../utils/erroIgnorado');
const fs = require('fs');
const { corpoDeCriacao, corpoDeAjuste, corpoDaOferta, precoConfere, shortcodeDaOferta, idDoCheckout, linkDeCheckout, mesmoProdutoCakto, motivoDefinitivo, nomeDeProduto } = require('./caktoApiRegras');
const { ehErroDaLoja } = require('./higieneCakto');

let log;
try { log = require('../core/logger').createLogger('caktoApi'); }
catch { log = { info: console.log, warn: console.warn, error: console.error }; }

const API = 'https://api.cakto.com.br/api/';
const PAUSA_MS = parseInt(process.env.CAKTO_PAUSA_MS || '3000', 10);
const dormir = ms => new Promise(r => setTimeout(r, ms));
const umaLinha = (s, n = 60) => String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);

/** Cabecalhos de escrita: cookie salvo + CSRF fresco (o token vem com cookie novo). */
async function cabecalhos() {
  const s = JSON.parse(fs.readFileSync(process.env.CAKTO_SESSION_FILE || '/app/data/sessions/cakto.json', 'utf8'));
  const base = {
    accept: 'application/json', 'content-type': 'application/json',
    referer: 'https://app.cakto.com.br/', origin: 'https://app.cakto.com.br',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0 Safari/537.36',
  };
  let cookies = s.cookies.map(c => c.name + '=' + c.value);
  const r = await fetch(API + 'get-csrf-token/', { headers: { ...base, cookie: cookies.join('; ') } });
  const novos = (r.headers.getSetCookie ? r.headers.getSetCookie() : []).map(c => c.split(';')[0]);
  const nomes = new Set(novos.map(c => c.split('=')[0]));
  cookies = cookies.filter(c => !nomes.has(c.split('=')[0])).concat(novos);
  let token = null;
  try { token = (await r.json()).csrfToken; } catch (erro) { erroIgnorado('agents/publisherCaktoApi.js:cabecalhos', erro); /* sem corpo */ }
  if (!token) throw new Error('get-csrf-token nao devolveu token (HTTP ' + r.status + ')');
  return { ...base, cookie: cookies.join('; '), 'x-csrftoken': token };
}

async function api(metodo, rota, corpo, H) {
  const r = await fetch(API + rota, { method: metodo, headers: H, body: corpo ? JSON.stringify(corpo) : undefined });
  const t = await r.text();
  if (t.startsWith('<')) {
    const e = new Error('Cakto devolveu HTML (HTTP ' + r.status + ') — Cloudflare ou sessao expirada');
    e.cloudflare = true; e.status = r.status; throw e;
  }
  let j; try { j = JSON.parse(t); } catch { j = t; }
  if (!r.ok) {
    const e = new Error(metodo + ' ' + rota + ': HTTP ' + r.status + ' ' + umaLinha(t, 200));
    e.status = r.status; e.corpo = t; e.definitivo = motivoDefinitivo(r.status, t);
    throw e;
  }
  return j;
}

/** Envia a capa (multipart; o content-type sai dos headers para o boundary entrar). */
async function enviarCapa(produtoId, caminho, H) {
  const { 'content-type': _fora, ...semTipo } = H;
  const dados = new FormData();
  dados.append('image', new Blob([fs.readFileSync(caminho)]), require('path').basename(caminho));
  const r = await fetch(API + 'product/' + produtoId + '/image/', { method: 'PUT', headers: semTipo, body: dados });
  if (!r.ok) throw new Error('capa: HTTP ' + r.status + ' ' + umaLinha(await r.text(), 160));
}

/**
 * Publica um livro. Devolve { id, shortcode, checkout, ajustes }.
 * `livro`: { title, description, capa (caminho), entrega (link assinado) }.
 */
async function publicarNaCakto(livro, { H, pausar = dormir } = {}) {
  const cab = H || await cabecalhos();
  const titulo = nomeDeProduto((livro || {}).title || (livro || {}).titulo);
  if (!titulo) throw new Error('CAKTO_SEM_TITULO: livro sem nome');

  const criado = await api('POST', 'products/', corpoDeCriacao(livro), cab);
  const id = criado && criado.id;
  if (!id) throw new Error('CAKTO_SEM_ID: a API aceitou mas nao devolveu id');
  log.info('criado id=' + umaLinha(id, 40) + ' "' + umaLinha(titulo) + '"');
  await pausar(PAUSA_MS);

  const produto = await api('GET', 'product/' + id + '/', null, cab);
  if (!mesmoProdutoCakto(produto.name, titulo)) {
    log.error('PRODUTO_ERRADO na Cakto: id ' + umaLinha(id, 40) + ' e "' + umaLinha(produto.name) + '", nao "' + umaLinha(titulo) + '" — nada alterado');
    throw new Error('CAKTO_PRODUTO_ERRADO: ' + umaLinha(id, 40));
  }
  await pausar(PAUSA_MS);

  let atual = produto;
  let shortcode = shortcodeDaOferta(atual);

  // PRECO PROPRIO (combo a R$ 19,90): a criacao nasce a R$ 5. Grava na oferta e
  // CONFERE relendo — se nao bateu, o produto vai para waiting_config e o livro
  // falha: combo a venda pelo preco do livro e prejuizo calado.
  if (livro.preco != null) {
    const corpo = corpoDaOferta((atual.offers || []).find(o => o && o.default) || (atual.offers || [])[0], livro.preco);
    let lida = null;
    if (corpo && shortcode) {
      await api('PUT', 'offers/' + shortcode + '/', corpo, cab).catch(e => log.warn('preco nao gravado: ' + umaLinha(e.message, 120)));
      await pausar(PAUSA_MS);
      lida = await api('GET', 'offers/' + shortcode + '/', null, cab).catch(() => null);
    }
    if (!precoConfere(lida, livro.preco)) {
      await api('PUT', 'product/' + id + '/', { status: 'waiting_config' }, cab).catch(() => {});
      throw new Error('CAKTO_PRECO_NAO_GRAVADO: pedi ' + livro.preco + ', a loja tem ' + (lida ? lida.price : '?') + ' — produto pausado');
    }
    log.info('preco gravado e conferido: R$ ' + Number(livro.preco).toFixed(2) + ' (' + umaLinha(shortcode, 12) + ')');
  }
  // O id do checkout da oferta as vezes ainda nao existe logo depois da
  // criacao (27/09/2026: um produto saiu com checkout=null e ficou sem pagina
  // de venda). Sem ele nao ha link — vale reler uma vez antes de desistir.
  if (!idDoCheckout(atual)) {
    await pausar(PAUSA_MS);
    const relido = await api('GET', 'product/' + id + '/', null, cab).catch(() => null);
    if (relido && idDoCheckout(relido)) {
      atual = relido;
      shortcode = shortcodeDaOferta(atual);
      log.info('id do checkout so apareceu na releitura: ' + umaLinha(id, 40));
    } else {
      log.warn('produto sem id de checkout ainda: ' + umaLinha(id, 40) + ' — a higiene grava a pagina de vendas depois');
    }
  }
  const checkout = linkDeCheckout(shortcode, idDoCheckout(atual));
  const ajustes = corpoDeAjuste(atual, { entrega: livro.entrega, checkout });
  if (Object.keys(ajustes).length) {
    // SO os campos a mudar: o objeto inteiro devolve 500 (medido em
    // 28/09/2026) e o parcial e merge — nada mais e alterado.
    await api('PUT', 'product/' + id + '/', ajustes, cab);
    await pausar(PAUSA_MS);
  }
  if (livro.capa && fs.existsSync(livro.capa)) {
    await enviarCapa(id, livro.capa, cab);
    await pausar(PAUSA_MS);
  }
  return { id, shortcode, checkout, ajustes };
}

module.exports = { publicarNaCakto, cabecalhos, api, enviarCapa, ehErroDaLoja, API };
