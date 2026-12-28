'use strict';
/**
 * caktoApiRegras.js — regras puras da publicacao na Cakto PELA API.
 *
 * Por que existe (26/09/2026): a publicacao na Cakto era feita por robo de
 * navegador (`publishBacklog --plataforma=cakto`, wizard de /products/new). O
 * wizard mudou e o robo passou a nao achar o botao "Continuar" nem o campo de
 * arquivo — 0 de 2 publicados, 3 minutos por livro, navegador pendurado. O job
 * ficou pausado no cron desde 25/09.
 *
 * Medido no mesmo dia: `POST /api/products/` cria o produto com NOME e
 * DESCRICAO apenas (HTTP 201) e a Cakto preenche o resto com padrao
 * (price 5.00, BRL, unique, 12x, garantia 7). `DELETE /api/product/{id}/`
 * remove. Com isso a publicacao deixa de depender de navegador: cria pela API
 * e completa com o mesmo PUT que a higiene ja usa.
 *
 * Tudo aqui e puro: monta corpo e decide, nao fala com a rede.
 */
const { metodosDePagamentoValidos, DESCRICAO_AFILIADO } = require('./higieneCakto');
const { PRODUTOR, COMISSAO_AFILIADO, SUPORTE } = require('./caktoIdentidade');

/** Texto de uma linha, sem quebra vinda de fora (log e nome de produto). Pura. */
function umaLinha(s, n = 60) {
  return String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);
}

/**
 * Nome do produto como a Cakto aceita: uma linha, no maximo 255 caracteres.
 *
 * O limite foi MEDIDO em `OPTIONS /api/products/`, que declara
 * `"name": { ..., "max_length": 255 }`. Antes estava 120, chutado — e o corte
 * curto igualava nomes compostos que so diferiam depois do caractere 120,
 * fazendo 935 livros serem descartados como "sem nome distinto possivel"
 * (27/09/2026). Limite de loja se le na loja, nao se supoe. Pura.
 */
const MAX_NOME = 255;
function nomeDeProduto(titulo) {
  return umaLinha(titulo, MAX_NOME);
}

/**
 * Descricao do checkout. A Cakto exige o campo; texto curto demais nao
 * convence e texto gigante estoura a caixa. Pura.
 */
function descricaoDeProduto(livro) {
  const l = livro || {};
  const bruta = String(l.description || l.descricao || '').replace(/\s+/g, ' ').trim();
  if (bruta.length >= 40) return bruta.slice(0, 500);
  const titulo = umaLinha(l.title || l.titulo, 120);
  return ('E-book digital' + (titulo ? ': ' + titulo : '') +
    '. Entrega imediata por link apos a confirmacao do pagamento. Leitura em PDF, em qualquer aparelho.').slice(0, 500);
}

/**
 * Corpo do POST /api/products/. So o que a API exige — o resto entra no PUT,
 * onde ha o objeto inteiro e a validacao da loja e conhecida. Pura.
 */
function corpoDeCriacao(livro) {
  return { name: nomeDeProduto((livro || {}).title || (livro || {}).titulo), description: descricaoDeProduto(livro) };
}

/** O shortcode do checkout e o id da oferta padrao do produto. Pura. */
function shortcodeDaOferta(produto) {
  const ofertas = (produto && produto.offers) || [];
  const padrao = ofertas.find(o => o && o.default) || ofertas[0];
  return (padrao && padrao.id) || null;
}

/**
 * Id do checkout da oferta padrao. Pura.
 *
 * A oferta traz `checkout: <numero>` — e esse numero faz parte do link.
 */
function idDoCheckout(produto) {
  const ofertas = (produto && produto.offers) || [];
  const padrao = ofertas.find(o => o && o.default) || ofertas[0];
  const id = padrao && padrao.checkout;
  return (id === 0 || id) ? String(id) : null;
}

/**
 * Link de checkout. Pura.
 *
 * 27/09/2026, medido no painel e conferido no navegador: o link que a Cakto
 * gera e `pay.cakto.com.br/<shortcode>_<idDoCheckout>`. Gravamos por semanas
 * so o `<shortcode>` — e TODOS os 10.648 produtos respondiam
 * "404 — Produto nao disponivel, inativo ou bloqueado". Era por isso que a
 * loja com o maior catalogo nunca tinha vendido nada: nao havia checkout.
 *
 * Sem o id do checkout NAO se monta link: link pela metade e link quebrado, e
 * melhor nao ter pagina de vendas do que mandar o comprador para um 404.
 */
function linkDeCheckout(shortcode, checkoutId) {
  if (!shortcode || !checkoutId) return null;
  return 'https://pay.cakto.com.br/' + shortcode + '_' + checkoutId;
}

/**
 * O que gravar no produto recem-criado. Recebe o objeto que o GET devolveu e
 * devolve SO os campos a mudar (quem chama faz {...produto, ...ajustes}).
 *
 * `opcoes.entrega` e o link assinado de /entrega/:token; sem ele o produto
 * nasce SEM entrega e nao pode ficar ativo — vender sem ter o que entregar e
 * pior que nao vender (licao de 15/09/2026, 5.485 produtos sem arquivo). Pura.
 */
function corpoDeAjuste(produto, opcoes = {}) {
  const p = produto || {};
  const out = {};
  const checkout = opcoes.checkout || linkDeCheckout(shortcodeDaOferta(p), idDoCheckout(p));

  if (!p.producerName) out.producerName = PRODUTOR;
  if (!p.supportEmail) out.supportEmail = SUPORTE;
  if (checkout && !p.salesPage) out.salesPage = checkout;
  if (opcoes.entrega) {
    out.contentDeliveries = ['emailAccess'];
    out.emailAccessLink = opcoes.entrega;
  }
  if (!p.affiliate) {
    Object.assign(out, {
      affiliate: true, affiliateRequest: false, affiliateMarketplace: true,
      affiliateCommission: COMISSAO_AFILIADO, affiliateDescription: DESCRICAO_AFILIADO,
    });
  }
  const limpos = metodosDePagamentoValidos(p.paymentMethods, { moeda: p.currency, tipo: p.type });
  if (Array.isArray(p.paymentMethods) && limpos.length !== p.paymentMethods.length) out.paymentMethods = limpos;

  // Sem entrega o produto nao fica no ar. Com entrega, ativo.
  const temEntrega = !!(opcoes.entrega || p.emailAccessLink);
  const alvo = temEntrega ? 'active' : 'waiting_config';
  if (p.status !== alvo) out.status = alvo;

  return out;
}

/** Chave de comparacao de titulo (a mesma do resto do sistema). Pura. */
function chaveDeTitulo(titulo) {
  return String(titulo == null ? '' : titulo).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Tira da fila o livro cujo TITULO ja esta publicado na Cakto por outro livro.
 *
 * 26/09/2026: 66 de 1.123 produtos lidos tinham titulo repetido (ate 4 copias
 * do mesmo nome). `filaDaRodada` ja evita repetir DENTRO do lote, mas nao sabe
 * do que foi publicado em lotes anteriores — e produto duplicado em
 * marketplace nao se desfaz sozinho. `publicados` e a lista de titulos que ja
 * tem produto na Cakto. Pura.
 */
function semTitulosJaPublicados(livros, publicados) {
  const vistos = new Set((publicados || []).map(chaveDeTitulo).filter(Boolean));
  return (livros || []).filter(l => {
    if (!l) return false;
    const k = chaveDeTitulo(l.title || l.titulo);
    return !k || !vistos.has(k);
  });
}

/**
 * Nome com que este livro pode entrar na loja, dado o que JA esta lá.
 *
 * 27/09/2026: 1.679 dos 1.681 livros pendentes tinham titulo identico a um
 * produto ja publicado — o gerador repete titulos. Descartar todos deixava o
 * catalogo parado; publicar nome repetido deixa o comprador sem saber qual
 * escolher. A saida nao inventa nada: o livro TEM subtitulo proprio no banco
 * (400 de 400 na amostra), e "Titulo: Subtitulo" e um nome legitimo e distinto.
 *
 * Devolve o nome a usar, ou null quando nem o composto serve — nunca acrescenta
 * numero, que nao informa nada a quem le a vitrine. Pura.
 */
function nomeDistintoCakto(livro, nomesUsados) {
  const usados = nomesUsados instanceof Set
    ? nomesUsados
    : new Set((nomesUsados || []).map(chaveDeTitulo).filter(Boolean));
  const l = livro || {};
  const titulo = nomeDeProduto(l.title || l.titulo);
  if (!titulo) return null;
  if (!usados.has(chaveDeTitulo(titulo))) return titulo;

  const sub = String(l.subtitle || l.subtitulo || '').replace(/\s+/g, ' ').trim();
  if (sub.length < 4) return null;
  // Subtitulo que so repete o titulo nao diferencia nada.
  if (chaveDeTitulo(sub) === chaveDeTitulo(titulo)) return null;
  const composto = nomeDeProduto(titulo + ': ' + sub);
  if (usados.has(chaveDeTitulo(composto))) return null;
  return composto;
}

/**
 * O produto que a API devolveu e mesmo o que pedimos? Guarda contra gravar
 * ajuste no produto errado — ja aconteceu na Kiwify. Pura.
 */
function mesmoProdutoCakto(nomeNaLoja, tituloPedido) {
  const n = s => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const a = n(nomeNaLoja);
  const b = n(nomeDeProduto(tituloPedido));
  return !!a && !!b && a === b;
}

/**
 * Motivo de nao insistir: recusa de conteudo ou limite de plano voltam iguais
 * na proxima tentativa. Devolve o motivo ou null. Pura.
 */
function motivoDefinitivo(status, corpo) {
  const t = String(corpo || '');
  const n = Number(status);
  if (n === 402 || /limite de produtos|plano nao permite|plano não permite/i.test(t)) return 'limite de plano';
  if (n === 403 && !/csrf/i.test(t)) return 'conta sem permissao';
  if (/conteudo nao permitido|conteúdo não permitido|termos de uso/i.test(t)) return 'conteudo recusado';
  return null;
}

/** Uma linha de log do que foi feito, sem dado de comprador. Pura. */
function resumoDaPublicacao(titulo, shortcode, ajustes) {
  const campos = Object.keys(ajustes || {}).sort();
  return '"' + umaLinha(titulo, 50) + '" checkout=' + umaLinha(shortcode, 20) +
    (campos.length ? ' ajustes=' + campos.join(',') : ' sem ajuste');
}

/**
 * Corpo do PUT da oferta para gravar um preco proprio (combo a R$ 19,90).
 * A rota exige `name` junto (OPTIONS de offers/<id>/, medido em 30/09/2026).
 * Preco invalido nao vira corpo: melhor nao mexer do que gravar zero. Pura.
 */
function corpoDaOferta(oferta, preco) {
  const v = Number(preco);
  if (!Number.isFinite(v) || v <= 0) return null;
  const nome = nomeDeProduto((oferta || {}).name);
  if (!nome) return null;
  return { name: nome, price: Math.round(v * 100) / 100 };
}

/**
 * O preco que a loja devolveu e o pedido? Compara em centavos: 19.9 e 19.90
 * sao o mesmo preco, 5 e 19.9 nao. Pura.
 */
function precoConfere(oferta, preco) {
  const lido = Number((oferta || {}).price);
  const pedido = Number(preco);
  if (!Number.isFinite(lido) || !Number.isFinite(pedido)) return false;
  return Math.round(lido * 100) === Math.round(pedido * 100);
}

module.exports = {
  corpoDaOferta, precoConfere,
  corpoDeCriacao, corpoDeAjuste, nomeDeProduto, descricaoDeProduto, shortcodeDaOferta,
  linkDeCheckout, idDoCheckout, mesmoProdutoCakto, motivoDefinitivo, resumoDaPublicacao,
  semTitulosJaPublicados, chaveDeTitulo, nomeDistintoCakto,
  PRODUTOR, COMISSAO_AFILIADO, MAX_NOME,
};
