'use strict';
/**
 * entregaPorEmail.js — faz a Cakto ENVIAR o link do livro ao comprador.
 *
 * Os produtos estavam com contentDeliveries=['external'] ("area de membros
 * externa"): o link de /entrega/ ficava gravado, mas o e-mail da Cakto nao o
 * levava. Comprador pagava e nao recebia nada (pedido pago de 23/12/2026).
 * A conta nao aceita a opcao de arquivo ('files' volta 400); o que funciona e
 * 'emailAccess'.
 *
 * So liga o envio quando o link abre um PDF que existe e que e DO PRODUTO.
 * Guarda a pagina em disco e continua de onde parou. PUT parcial (merge).
 *
 *   node scripts/entregaPorEmail.js            # continua a passada
 *   node scripts/entregaPorEmail.js --seco     # so conta, nao grava
 */
const fs = require('fs');
const path = require('path');

const RAIZ = process.env.APP_RAIZ || path.join(__dirname, '..');
const ESTADO = process.env.ENTREGA_EMAIL_ESTADO || path.join(RAIZ, 'data', 'entrega_email_estado.json');
const TRILHA = process.env.ENTREGA_EMAIL_TRILHA || path.join(RAIZ, 'data', 'entrega_email_trilha.jsonl');
const PAUSA_MS = parseInt(process.env.CAKTO_PAUSA_MS || '3000', 10);
const POR_PAGINA = 100;

const chave = t => String(t == null ? '' : t).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * O nome na Cakto e o titulo, ou "titulo: subtitulo", as vezes cortado. Pura.
 */
function mesmoTitulo(nomeProduto, tituloLivro, subtitulo) {
  const a = chave(nomeProduto);
  const b = chave(tituloLivro);
  if (!a || !b) return false;
  if (a === b || (a.length >= 60 && b.startsWith(a))) return true;
  return !!chave(subtitulo) && a.startsWith(b + ':') && (b + ': ' + chave(subtitulo)).startsWith(a);
}

/**
 * O que fazer com um produto. Pura.
 * livroDoLink: livro apontado pelo link atual (null se o link nao e nosso ou e
 * invalido). substituto: livro com o mesmo titulo e PDF. temPdf: funcao.
 */
function decidir(produto, { livroDoLink, substituto, temPdf, urlDe }) {
  const p = produto || {};
  if (p.status !== 'active') return { acao: 'fora-do-ar' };
  const link = p.emailAccessLink || '';
  // Link de terceiro: alguem configurou a entrega a mao.
  if (link && !link.includes('/entrega/')) return { acao: 'link-alheio' };

  const abre = !!(livroDoLink && temPdf(livroDoLink));
  const linkServe = abre && mesmoTitulo(p.name, livroDoLink.title, livroDoLink.subtitle);
  const porEmail = Array.isArray(p.contentDeliveries) && p.contentDeliveries.length === 1 && p.contentDeliveries[0] === 'emailAccess';
  if (linkServe) {
    return porEmail ? { acao: 'ok' } : { acao: 'ligar-email', mudar: { contentDeliveries: ['emailAccess'] } };
  }
  if (substituto && temPdf(substituto)) {
    return { acao: 'trocar-link', mudar: { contentDeliveries: ['emailAccess'], emailAccessLink: urlDe(substituto.id) } };
  }
  // O link abre um PDF: pode ser o livro certo com outro nome. Anota, nao mexe.
  if (abre) return { acao: 'titulo-diferente' };
  // Nada para entregar: nao pode continuar cobrando.
  return { acao: 'pausar-sem-arquivo', mudar: { status: 'waiting_config' } };
}

function lerEstado() {
  try { return JSON.parse(fs.readFileSync(ESTADO, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return { pagina: 1, passadas: 0, contagem: {} };
    throw e; // ilegivel nao e "comecar do zero"
  }
}

function gravarEstado(e) {
  fs.writeFileSync(ESTADO + '.tmp', JSON.stringify(e));
  fs.renameSync(ESTADO + '.tmp', ESTADO);
}

async function main() {
  const seco = process.argv.includes('--seco');
  const { getDb } = require(path.join(RAIZ, 'src/core/database'));
  const { urlEntrega, verificarToken } = require(path.join(RAIZ, 'src/core/entrega'));
  const db = getDb();

  const porId = db.prepare('SELECT id, title, subtitle, pdf_path FROM ebooks WHERE id = ?');
  const porTitulo = new Map();
  for (const l of db.prepare("SELECT id, title, subtitle, pdf_path FROM ebooks WHERE pdf_path IS NOT NULL AND pdf_path <> ''").all()) {
    for (const k of new Set([chave(l.title), l.subtitle ? chave(l.title + ': ' + l.subtitle) : chave(l.title)])) {
      if (!porTitulo.has(k)) porTitulo.set(k, []);
      porTitulo.get(k).push(l);
    }
  }
  const temPdf = l => !!(l && l.pdf_path && fs.existsSync(l.pdf_path));
  const livroDoLink = link => {
    const m = /\/entrega\/([^/?#]+)/.exec(link || '');
    const id = m && verificarToken(m[1]);
    return (id && porId.get(id)) || null;
  };

  const sessao = JSON.parse(fs.readFileSync(path.join(RAIZ, 'data/sessions/cakto.json'), 'utf8'));
  const base = {
    accept: 'application/json', 'content-type': 'application/json',
    referer: 'https://app.cakto.com.br/', origin: 'https://app.cakto.com.br',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0 Safari/537.36',
  };
  const dormir = ms => new Promise(r => setTimeout(r, ms));
  let cookies = sessao.cookies.map(c => c.name + '=' + c.value);
  const csrf = await fetch('https://api.cakto.com.br/api/get-csrf-token/', { headers: { ...base, cookie: cookies.join('; ') } });
  const novos = csrf.headers.getSetCookie().map(c => c.split(';')[0]);
  const nomes = new Set(novos.map(c => c.split('=')[0]));
  cookies = cookies.filter(c => !nomes.has(c.split('=')[0])).concat(novos);
  const H = { ...base, cookie: cookies.join('; '), 'x-csrftoken': (await csrf.json()).csrfToken };

  async function api(metodo, rota, corpo) {
    const r = await fetch('https://api.cakto.com.br/api/' + rota, { method: metodo, headers: H, body: corpo ? JSON.stringify(corpo) : undefined });
    const t = await r.text();
    await dormir(PAUSA_MS);
    if (t.startsWith('<') || [401, 403, 429].includes(r.status)) {
      const e = new Error('Cakto recusou a sessao ou o ritmo (HTTP ' + r.status + ')'); e.parar = true; throw e;
    }
    return { status: r.status, corpo: t ? JSON.parse(t) : null };
  }

  const estado = lerEstado();
  // Passada completa ha menos de um dia: nao reler o catalogo sem parar.
  if (!seco && estado.completaEm && Date.now() - estado.completaEm < 24 * 3600 * 1000) return;
  const conta = estado.contagem;
  console.log('[entregaEmail] inicio pagina', estado.pagina, seco ? '(seco)' : '');
  let semArquivoSeguidos = 0;
  for (;;) {
    const lista = await api('GET', 'products/?limit=' + POR_PAGINA + '&page=' + estado.pagina);
    if (lista.status === 404) { estado.pagina = 1; estado.passadas += 1; estado.completaEm = Date.now(); gravarEstado(estado); console.log('[entregaEmail] passada completa', JSON.stringify(conta)); return; }
    if (lista.status !== 200) throw new Error('listagem devolveu HTTP ' + lista.status);

    for (const p of lista.corpo.results) {
      const atual = livroDoLink(p.emailAccessLink);
      const substituto = (porTitulo.get(chave(p.name)) || []).find(temPdf) || null;
      const d = decidir(p, { livroDoLink: atual, substituto, temPdf, urlDe: urlEntrega });
      conta[d.acao] = (conta[d.acao] || 0) + 1;
      // Muitos "sem arquivo" em sequencia e disco ou banco fora, nao catalogo ruim.
      semArquivoSeguidos = d.acao === 'pausar-sem-arquivo' ? semArquivoSeguidos + 1 : 0;
      if (semArquivoSeguidos >= 25) throw new Error('25 produtos seguidos sem arquivo — conferir disco e banco antes de pausar mais');
      if (!d.mudar || seco) continue;
      const r = await api('PUT', 'product/' + p.id + '/', d.mudar);
      const ok = r.status === 200;
      if (!ok) conta['erro-gravacao'] = (conta['erro-gravacao'] || 0) + 1;
      fs.appendFileSync(TRILHA, JSON.stringify({
        quando: new Date().toISOString(), produto: p.id, acao: d.acao, http: r.status,
        antes: { contentDeliveries: p.contentDeliveries, emailAccessLink: p.emailAccessLink, status: p.status },
      }) + '\n');
    }
    console.log('[entregaEmail] pagina', estado.pagina, 'de', Math.ceil(lista.corpo.count / POR_PAGINA), JSON.stringify(conta));
    estado.pagina += 1;
    if (!seco) gravarEstado(estado);
    if (seco) return;
  }
}

module.exports = { decidir, mesmoTitulo };

if (require.main === module) {
  main().catch(e => { console.log('[entregaEmail] parou:', e.message); process.exitCode = e.parar ? 0 : 1; });
}
