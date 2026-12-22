'use strict';
/**
 * publicar_kiwify.js — publica e-books na Kiwify a partir da MAQUINA DO LOGIN.
 *
 * Mesmo motivo da Hotmart: a sessao vive no Chrome do dono (a porta e
 * descoberta: 9222, 9223 ou CHROME_CDP_PORT). Os
 * livros moram no VPS; daqui so sai o pedido e para ca volta o id do produto.
 *
 * Uso:
 *   node scripts/publicar_kiwify.js --limite=3
 *   node scripts/publicar_kiwify.js --limite=3 --dry-run
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const http = require('http');
const puppeteer = require('puppeteer-core');
const { publicarNaKiwify, credenciais } = require('../src/agents/publisherKiwify');
const { portasCandidatas, escolherPorta } = require('../src/core/navegadorLocal');
const { ehLimiteDeTaxa, valeTentarKiwify, desfechoDaFalha } = require('../src/agents/kiwifyRegras');
const { filaDaRodada, resumoDaFila } = require('../src/core/filaIdioma');
const { noServidor, rodarAqui } = require('../src/core/modoServidor');

let log;
try { log = require('../src/core/logger').createLogger('publicarKiwify'); }
catch { log = { info: console.log, warn: console.warn, error: console.error }; }

const CONTAINER = process.env.EBOOK_CONTAINER || 'platform-ebook-publisher-1';
const VPS = process.env.VPS_ALIAS || 'vps';

const VITRINE = 'https://veloxisit.com.br/livros/';
const TMP = path.join(os.tmpdir(), 'publicar-kiwify');
// A Kiwify estrangula o ritmo (429). Com pausa entre livros o lote anda; sem
// ela, 57 de 60 falharam em segundos (23/09/2026).
const PAUSA_MS = Number(process.env.KIWIFY_PAUSA_MS || 6000);
const DESISTIR_APOS = 5;
// Livro cujo produto nao entrega sai da fila depois disto (e fica registrado).
const MAX_SEM_ENTREGA = 3;
const dormir = ms => new Promise(r => setTimeout(r, ms));

const arg = (nome, padrao) => {
  const p = process.argv.find(a => a.startsWith('--' + nome + '='));
  return p ? p.split('=')[1] : padrao;
};
const temFlag = nome => process.argv.includes('--' + nome);
const umaLinha = (s, n = 60) => String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);

function rodarNoContainer(js, timeout = 180000) {
  if (noServidor()) return rodarAqui(js, { timeout }); // na VPS: sem ssh
  fs.mkdirSync(TMP, { recursive: true });
  const local = path.join(TMP, 'cmd.js');
  fs.writeFileSync(local, js);
  execFileSync('scp', [local, VPS + ':/tmp/cmd_kiwify.js'], { timeout: 120000 });
  execFileSync('ssh', [VPS, 'docker cp /tmp/cmd_kiwify.js ' + CONTAINER + ':/app/cmd_kiwify.js'], { timeout: 120000, encoding: 'utf8' });
  return execFileSync('ssh', [VPS, 'docker exec ' + CONTAINER + ' sh -c "cd /app && node cmd_kiwify.js"'],
    { timeout, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}

/** Livros prontos que ainda nao estao na Kiwify. Portugues primeiro (foi o que vendeu). */
function buscarPendentes(limite) {
  const saida = rodarNoContainer(`
    const D = require('better-sqlite3');
    const db = new D('/app/data/metrics.db');
    db.pragma('busy_timeout = 5000');
    db.prepare('CREATE TABLE IF NOT EXISTS kiwify_recusado (ebook_id TEXT PRIMARY KEY, palavra TEXT, quando INTEGER)').run();
    const colunas = db.prepare("PRAGMA table_info(ebooks)").all().map(c => c.name);
    if (!colunas.includes('kiwify_product_id')) db.prepare('ALTER TABLE ebooks ADD COLUMN kiwify_product_id TEXT').run();
    if (!colunas.includes('kiwify_url')) db.prepare('ALTER TABLE ebooks ADD COLUMN kiwify_url TEXT').run();
    if (!colunas.includes('kiwify_checkout')) db.prepare('ALTER TABLE ebooks ADD COLUMN kiwify_checkout TEXT').run();
    db.prepare('CREATE TABLE IF NOT EXISTS kiwify_falha (ebook_id TEXT PRIMARY KEY, motivo TEXT, tentativas INTEGER, quando INTEGER)').run();
    // Dois grupos separados: so "pt primeiro" enchia a lista de portugues e o
    // rodizio de idioma nunca via um livro estrangeiro.
    const base = "SELECT id, title, topic, description, language, price FROM ebooks " +
      "WHERE (kiwify_product_id IS NULL OR kiwify_product_id = '') AND pdf_path IS NOT NULL " +
      "AND id NOT IN (SELECT ebook_id FROM kiwify_recusado) AND title IS NOT NULL AND title <> '' " +
      "AND id NOT IN (SELECT ebook_id FROM kiwify_falha WHERE tentativas >= ${MAX_SEM_ENTREGA}) ";
    const teto = ${(Number(limite) || 3) * 4};
    const rows = db.prepare(base + "AND LOWER(COALESCE(language,'')) LIKE 'pt%' ORDER BY rowid DESC LIMIT " + teto).all()
      .concat(db.prepare(base + "AND LOWER(COALESCE(language,'')) NOT LIKE 'pt%' ORDER BY rowid DESC LIMIT " + teto).all());
    // O link de entrega e assinado AQUI: o segredo (ENTREGA_SECRET) so existe
    // no servidor. A maquina local nunca ve a chave, so o link pronto.
    let urlEntrega = null;
    try { urlEntrega = require('/app/src/core/entrega').urlEntrega; } catch (e) {}
    for (const r of rows) {
      try { r.link_entrega = urlEntrega ? urlEntrega(r.id) : ''; }
      catch (e) { r.link_entrega = ''; r.sem_entrega = String(e.message).slice(0, 80); }
    }
    console.log('@@' + JSON.stringify(rows));
  `);
  const linha = saida.split('\n').find(l => l.startsWith('@@'));
  return linha ? JSON.parse(linha.slice(2)) : [];
}

/** Livro recusado pelo filtro de conteudo: sai da fila com o motivo registrado. */
function marcarRecusado(id, palavra) {
  rodarNoContainer(`
    const D = require('better-sqlite3');
    const db = new D('/app/data/metrics.db');
    db.pragma('busy_timeout = 5000');
    db.prepare('CREATE TABLE IF NOT EXISTS kiwify_recusado (ebook_id TEXT PRIMARY KEY, palavra TEXT, quando INTEGER)').run();
    db.prepare('INSERT OR REPLACE INTO kiwify_recusado (ebook_id, palavra, quando) VALUES (?, ?, ?)')
      .run(${JSON.stringify(String(id))}, ${JSON.stringify(String(palavra))}, Date.now());
    console.log('@@ok');
  `);
}

/** kiwify_url e o PAINEL; kiwify_checkout e o link de compra publico (ou vazio). */
function gravarResultado(id, produtoId, url, checkout) {
  rodarNoContainer(`
    const D = require('better-sqlite3');
    const db = new D('/app/data/metrics.db');
    db.pragma('busy_timeout = 5000');
    if (!db.prepare('PRAGMA table_info(ebooks)').all().some(c => c.name === 'kiwify_checkout')) db.prepare('ALTER TABLE ebooks ADD COLUMN kiwify_checkout TEXT').run();
    db.prepare('UPDATE ebooks SET kiwify_product_id = ?, kiwify_url = ?, kiwify_checkout = ? WHERE id = ?')
      .run(${JSON.stringify(String(produtoId))}, ${JSON.stringify(String(url))}, ${JSON.stringify(checkout || null)}, ${JSON.stringify(String(id))});
    db.prepare('CREATE TABLE IF NOT EXISTS kiwify_falha (ebook_id TEXT PRIMARY KEY, motivo TEXT, tentativas INTEGER, quando INTEGER)').run();
    db.prepare('DELETE FROM kiwify_falha WHERE ebook_id = ?').run(${JSON.stringify(String(id))});
    console.log('@@ok');
  `);
}

/** Produto sem entrega: conta a tentativa; no teto, o livro sai da fila. Devolve a contagem. */
function registrarSemEntrega(id, motivo) {
  const saida = rodarNoContainer(`
    const D = require('better-sqlite3');
    const db = new D('/app/data/metrics.db');
    db.pragma('busy_timeout = 5000');
    db.prepare('CREATE TABLE IF NOT EXISTS kiwify_falha (ebook_id TEXT PRIMARY KEY, motivo TEXT, tentativas INTEGER, quando INTEGER)').run();
    db.prepare("INSERT INTO kiwify_falha (ebook_id, motivo, tentativas, quando) VALUES (?, ?, 1, ?) " +
      "ON CONFLICT(ebook_id) DO UPDATE SET motivo = excluded.motivo, tentativas = tentativas + 1, quando = excluded.quando")
      .run(${JSON.stringify(String(id))}, ${JSON.stringify('sem-entrega: ' + String(motivo).slice(0, 120))}, Date.now());
    console.log('@@' + db.prepare('SELECT tentativas FROM kiwify_falha WHERE ebook_id = ?').get(${JSON.stringify(String(id))}).tentativas);
  `);
  const linha = String(saida).split(/\r?\n/).find(l => l.startsWith('@@'));
  return linha ? Number(linha.slice(2)) : null;
}

/** slug da vitrine: mesma regra do gerador de paginas. */
const slug = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

/** A porta do Chrome de automacao muda quando o dono reabre o navegador. */
function responde(porta) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: porta, path: '/json/version', timeout: 4000 }, res => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/** Onde fica anotada a ultima recusa por limite da conta. */
const MARCA_LIMITE = noServidor() ? '/app/data/kiwify-limite.txt' : path.join(os.tmpdir(), 'kiwify-limite.txt');
function ultimaRecusa() {
  try { return Number(fs.readFileSync(MARCA_LIMITE, 'utf8').trim()) || null; } catch (_) { return null; }
}
function anotarRecusa() {
  try { fs.writeFileSync(MARCA_LIMITE, String(Date.now())); } catch (_) { console.warn('[erro ignorado] scripts/publicar_kiwify.js:anotarRecusa:', (_ && _.message) || _); /* sem marca, tenta de novo */ }
}

async function principal() {
  const limitePedido = Number(arg('limite', '3'));
  // Teto diario da loja (KIWIFY_TETO_DIA, padrao 50), contado so com publicacao feita.
  const tetoKdp = require('../src/core/tetoKdp');
  const REG_KIWIFY = process.env.KIWIFY_REGISTRO || '/app/data/kiwify_publicados.jsonl';
  const vagasDia = tetoKdp.vagasDoDia(tetoKdp.lerRegistro(REG_KIWIFY), require('../src/agents/gplayRegras').diaDoNegocio(), Number(process.env.KIWIFY_TETO_DIA || 50));
  if (!vagasDia) { log.info('teto diario da Kiwify atingido — nada a publicar hoje'); return { publicados: 0, falhas: 0, recusados: 0, teto: true }; }
  const limite = Math.min(limitePedido, vagasDia);
  const seco = temFlag('dry-run');
  // O 429 da Kiwify e teto de CONTA (273 produtos desde 25/09/2026), nao
  // ritmo: continuou tres dias depois. Tentar a cada 30 min so tira o Chrome
  // da Hotmart, que publica de verdade.
  if (!seco && !valeTentarKiwify(ultimaRecusa())) {
    log.info('Kiwify no limite da conta (ultima recusa ha pouco) — pulando esta rodada');
    return { publicados: 0, falhas: 0, recusados: 0, pulado: true };
  }
  // Rodizio de idioma: parte das vagas vai para o catalogo estrangeiro, que
  // ficava parado atras de 6.568 livros em portugues.
  const candidatos = buscarPendentes(limite);
  const rodada = Math.floor(Date.now() / 1800000); // gira a cada meia hora
  const pendentes = filaDaRodada(candidatos, limite, { fatiaEstrangeira: Number(process.env.FATIA_ESTRANGEIRA || 0.4), rodada });
  log.info('pendentes para a Kiwify: ' + pendentes.length + ' (' + resumoDaFila(pendentes) + ')' + (seco ? ' (dry-run)' : ''));
  if (!pendentes.length) return { publicados: 0, falhas: 0, recusados: 0 };

  // Na VPS (PUBLICAR_NO_SERVIDOR=1) o Chrome e o do container navegador-hotmart.
  const browserURL = noServidor()
    ? await require('../src/core/cdpLocal').urlCdpObrigatoria()
    : await escolherPorta(responde, portasCandidatas(process.env)).then(p => (p ? 'http://127.0.0.1:' + p : null));
  if (!browserURL) throw new Error('CHROME_FORA_DO_AR: nenhuma porta de depuracao respondeu (rode scripts/vigia_navegador.js)');
  log.info('Chrome de automacao em ' + browserURL);
  const browser = await puppeteer.connect({ browserURL, defaultViewport: null, protocolTimeout: 180000 });
  // Aba propria: reaproveitar a aba aberta trouxe "Requesting main frame too
  // early!" quando ela ficava em estado ruim depois de outro lote (24/09/2026).
  // A sessao vive no perfil do Chrome, nao na aba.
  const pagina = await browser.newPage({ background: true })   // aba propria; fecha SEMPRE (antes vazava 1 aba por erro de sessao)
  try {
     // nao rouba o foco de quem loga pela tela remota;
    const cred = await credenciais(pagina);
    log.info('sessao da Kiwify pronta');
    // Na VPS o segredo da entrega esta aqui: a conferencia prova que o token do
    // approved_url abre ESTE livro. Fora dela, confere-se a igualdade com o link
    // assinado que o servidor gerou (kiwifyRegras.motivoSemEntrega).
    const verificarEntrega = noServidor() ? (t => require('../src/core/entrega').verificarToken(t)) : undefined;

    let publicados = 0, falhas = 0, recusados = 0, seguidasPorRitmo = 0;
    for (const livro of pendentes) {
      const dados = {
        title: livro.title,
        description: livro.description,
        language: livro.language,
        topic: livro.topic,
        preco: livro.price || 5,
        paginaDeVendas: VITRINE + slug(livro.title) + '/',
        linkDeEntrega: livro.link_entrega || '',
        ebookId: livro.id,
      };
      if (!dados.linkDeEntrega) log.warn('sem link de entrega: "' + umaLinha(livro.title) + '"' + (livro.sem_entrega ? ' (' + umaLinha(livro.sem_entrega, 80) + ')' : ''));
      if (seco) { log.info('[dry-run] publicaria "' + umaLinha(livro.title) + '" entrega=' + (dados.linkDeEntrega ? 'ok' : 'FALTA')); continue; }
      try {
        const r = await publicarNaKiwify(pagina, dados, { cred, verificarEntrega });
        gravarResultado(livro.id, r.id, r.url, r.checkout);
        publicados++;
        tetoKdp.anotarPublicacao(livro.id, { arquivo: REG_KIWIFY });
        seguidasPorRitmo = 0;
        log.info((r.jaExistia ? 'ja existia' : 'publicado') + ': "' + umaLinha(livro.title) + '" -> ' + r.url);
      } catch (e) {
        falhas++;
        const msg = String((e && e.message) || '');
        const desfecho = desfechoDaFalha(msg);
        if (desfecho.tipo === 'recusado') {
          marcarRecusado(livro.id, desfecho.detalhe);
          recusados++;
          log.warn('fora da fila (filtro de conteudo, palavra "' + umaLinha(desfecho.detalhe, 40) + '"): "' + umaLinha(livro.title) + '"');
        } else if (desfecho.tipo === 'sem-entrega') {
          const n = registrarSemEntrega(livro.id, desfecho.detalhe);
          log.error('NAO publicado (sem-entrega) "' + umaLinha(livro.title) + '": ' + umaLinha(desfecho.detalhe, 120) +
            ' | tentativa ' + n + ' de ' + MAX_SEM_ENTREGA + (n >= MAX_SEM_ENTREGA ? ' — saiu da fila, conferir o produto no painel' : ''));
        } else {
          log.error('FALHA "' + umaLinha(livro.title) + '": ' + umaLinha(msg, 160));
        }
        if (ehLimiteDeTaxa(null, msg)) {
          seguidasPorRitmo++;
          if (seguidasPorRitmo >= DESISTIR_APOS) {
            log.warn('a Kiwify segue recusando por limite (' + seguidasPorRitmo + ' seguidas) — parando o lote e esperando algumas horas');
            anotarRecusa();
            break;
          }
        }
      }
      await dormir(PAUSA_MS);
    }
  } finally {
    await pagina.close().catch(() => {});
    browser.disconnect();
  }
  // Lote inteiro recusado por limite e sem nada publicado: anota, para a
  // proxima rodada nao gastar o Chrome de novo (ele e da Hotmart tambem).
  if (!publicados && seguidasPorRitmo > 0) anotarRecusa();
  return { publicados, falhas, recusados };
}

if (require.main === module) {
  principal()
    .then(r => { log.info('resumo: ' + JSON.stringify(r)); console.log(JSON.stringify(r)); process.exit(0); })
    .catch(e => { log.error('ERRO: ' + umaLinha(e && e.message, 200)); console.error('ERRO: ' + e.message); process.exit(1); });
}

module.exports = { slug, buscarPendentes, principal };
