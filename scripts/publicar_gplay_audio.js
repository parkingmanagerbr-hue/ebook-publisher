'use strict';
/**
 * publicar_gplay_audio.js — audiolivros (MP3 dos livros) no Google Play Livros.
 * Roteiro medido no piloto de 29/12/2026. Reaproveita a navegacao do
 * publicar_gplay.js e a mesma trava 'gplay' (um robo por vez no Partner Center).
 *
 * Uso (no container, PUBLICAR_NO_SERVIDOR=1):
 *   node scripts/publicar_gplay_audio.js [--limite=2] [--dry-run]   (dry-run para no Review)
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const G = require('./publicar_gplay');
const R = require('../src/agents/gplayRegras');
const A = require('../src/agents/gplayAudioRegras');
const { pastaTemporaria } = require('../src/core/modoServidor');
const { travar } = require('../src/core/travaLocal');

let log;
try { log = require('../src/core/logger').createLogger('gplayAudio'); }
catch { log = { info: console.log, warn: console.warn, error: console.error }; }

const DIR_AUDIO = process.env.AUDIOBOOKS_DIR || path.join(__dirname, '..', 'data', 'audiobooks');
const { gp, ir, salvar, dormir, umaLinha, AUTOR } = G;
const arg = (n, p) => { const a = process.argv.find(x => x.startsWith('--' + n + '=')); return a ? a.split('=')[1] : p; };
const NARRADOR = 'Synthesized Voice - Unspecified';

function prepararBanco(db) {
  G.prepararBanco(db);
  const cols = db.prepare('PRAGMA table_info(ebooks)').all().map(c => c.name);
  for (const c of ['gplay_audio_id', 'gplay_audio_estado']) if (!cols.includes(c)) db.prepare('ALTER TABLE ebooks ADD COLUMN ' + c + ' TEXT').run();
}

function marcar(db, livro, estado, ggkey) {
  db.prepare('UPDATE ebooks SET gplay_audio_estado = ?, gplay_audio_id = ? WHERE id = ?').run(estado, ggkey, livro.id);
}
function evento(db, livro, ggkey, tipo, detalhe = '') {
  db.prepare('INSERT INTO gplay_eventos (ebook_id, gplay_id, quando, dia, tipo, detalhe) VALUES (?,?,?,?,?,?)')
    .run(livro.id, ggkey, Date.now(), R.diaDoNegocio(), tipo, umaLinha(detalhe, 300));
}

/** MP3 no formato aprovado (128 kbps CBR) e capa quadrada com o titulo do cadastro. */
function prepararArquivos(livro) {
  const origem = path.join(DIR_AUDIO, livro.id + '.mp3');
  const segundos = Number(String(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', origem], { timeout: 60000 })).trim());
  const duracao = A.duracaoDoGoogle(segundos);
  if (!duracao) throw new Error('GPLAY_AUDIO_CURTO: ' + segundos + ' s');
  const dir = pastaTemporaria('gplay-audio');
  const mp3 = path.join(dir, 'audio.mp3');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', origem, '-ac', '1', '-ar', '44100', '-b:a', '128k', mp3], { timeout: 600000 });
  const retrato = path.join(dir, 'retrato.jpg');
  const capa = path.join(dir, 'capa.jpg');
  execFileSync('python3', [path.join(__dirname, 'capaKdp.py'), livro.cover_path, retrato, livro.title, livro.subtitle || '', AUTOR], { timeout: 120000 });
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', retrato, '-filter_complex',
    '[0]scale=2400:2400:force_original_aspect_ratio=increase,crop=2400:2400,boxblur=40:2[f];[0]scale=2400:2400:force_original_aspect_ratio=decrease[c];[f][c]overlay=(W-w)/2:(H-h)/2',
    '-frames:v', '1', '-q:v', '2', capa], { timeout: 120000 });
  return { dir, mp3, capa, duracao };
}

async function criar(page, db, livro) {
  await ir(page, 'book/create', 7000);
  await G.escolherNoSelect(page, 0, 'Sell audiobook on Google Play', 'criar');
  await G.escolherNoSelect(page, 1, 'Get a Google book ID (GGKEY)', 'criar');
  if (!await gp(page, 'clicar', 'Save & Continue')) throw new Error('GPLAY_SEM_BOTAO_SALVAR em criar');
  for (const fim = Date.now() + 60000; Date.now() < fim;) {
    await dormir(1500);
    const id = R.ggkeyDe(await gp(page, 'hash'));
    if (id) { marcar(db, livro, 'rascunho', id); evento(db, livro, id, 'audio-rascunho'); return id; }
  }
  throw new Error('GPLAY_SEM_GGKEY: audiolivro');
}

async function sobre(page, id, d) {
  await ir(page, 'book/' + id + '/info/about');
  if (!await gp(page, 'campo', 'Title', 'input')) throw new Error('GPLAY_SEM_CAMPO Title');
  await gp(page, 'preencher', 'Title', d.titulo);
  if (d.subtitulo) {
    if (!await gp(page, 'campo', 'Subtitle', 'input')) { await gp(page, 'clicar', 'Add a subtitle'); await dormir(1000); }
    if (await gp(page, 'campo', 'Subtitle', 'input')) await gp(page, 'preencher', 'Subtitle', d.subtitulo);
  }
  if (!await gp(page, 'descricao', d.descricao)) throw new Error('GPLAY_SEM_CAMPO Description');
  if (!await gp(page, 'campo', 'Language', 'input')) throw new Error('GPLAY_SEM_CAMPO Language');
  if (await gp(page, 'valor', 'Language') !== d.idioma) await G.autocomplete(page, 'Language', d.idioma.slice(0, 6), d.idioma, 'idioma');
  if (!await gp(page, 'campo', 'Duration', 'input')) throw new Error('GPLAY_SEM_CAMPO Duration');
  await gp(page, 'preencher', 'Duration', d.duracao);
  await gp(page, 'chipNao');
  await salvar(page, 'about');
  await ir(page, 'book/' + id + '/info/about');
  let titulo = '';
  // 60 s: com o servidor carregado os campos demoram mais que os 20 s do e-book.
  for (let fim = Date.now() + 60000; Date.now() < fim && !titulo; await dormir(1000)) {
    await gp(page, 'campo', 'Title', 'input');
    titulo = await gp(page, 'valor', 'Title');
  }
  if (titulo !== d.titulo) throw new Error('GPLAY_TITULO_NAO_GRAVOU: "' + umaLinha(titulo) + '"');
  if (!await gp(page, 'lerDescricao')) throw new Error('GPLAY_DESCRICAO_NAO_GRAVOU');
}

const marcarAutor = page => page.evaluate(() => {
  const c = [...document.querySelectorAll('input[formcontrolname=fullName]')].find(e => e.getBoundingClientRect().width > 0);
  if (c) c.setAttribute('data-gp', 'fullName');
  return !!c;
});

async function contribuidores(page, id) {
  // Espera os valores gravados chegarem antes de mexer (rascunho retomado).
  await ir(page, 'book/' + id + '/info/contributors', 12000);
  await page.evaluate(() => {
    const r = [...document.querySelectorAll('mat-radio-button')].find(x => /synthesized/i.test(x.textContent));
    if (r && !r.querySelector('input').checked) r.querySelector('input').click();
  });
  await dormir(1500);
  if (!await marcarAutor(page)) { await gp(page, 'clicar', 'Add a contributor'); await dormir(1500); }
  if (!await marcarAutor(page)) throw new Error('GPLAY_SEM_CAMPO fullName');
  if (await gp(page, 'valor', 'fullName') !== AUTOR) await gp(page, 'preencher', 'fullName', AUTOR);
  // O contribuinte novo nasce como "Narrator": o ultimo tipo da pagina e o do nome digitado.
  const tipoDoAutor = await page.evaluate(() => {
    const s = [...document.querySelectorAll('mat-select')].filter(e => e.getBoundingClientRect().width > 0);
    return s.indexOf(s.filter(e => e.getAttribute('formcontrolname') === 'typeAsInt').pop());
  });
  if (tipoDoAutor >= 0) await G.escolherNoSelect(page, tipoDoAutor, 'Author', 'tipo do contribuinte');
  await salvar(page, 'contribuidores');
  await ir(page, 'book/' + id + '/info/contributors', 6000);
  // Os tipos aparecem primeiro com o padrao ("Narrator") e so depois com o gravado.
  let selects = [], nome = '';
  const certo = () => selects.includes(NARRADOR) && selects.includes('Author') && nome === AUTOR;
  for (let fim = Date.now() + 60000; Date.now() < fim && !certo(); await dormir(1500)) {
    selects = await gp(page, 'selects');
    await marcarAutor(page);
    nome = await gp(page, 'valor', 'fullName');
  }
  if (!certo()) throw new Error('GPLAY_CONTRIBUIDOR_NAO_GRAVOU: ' + umaLinha(selects.join(' | ') + ' / ' + nome, 160));
}

async function estadoNoConteudo(page, id) {
  await ir(page, 'book/' + id + '/content', 6000);
  return A.estadoDoAudio(await gp(page, 'texto'));
}

async function enviarArquivo(page, id, botao, arquivo, pronto) {
  await ir(page, 'book/' + id + '/content', 6000);
  let abriu = false;
  for (let fim = Date.now() + 60000; !abriu && Date.now() < fim; await dormir(2000)) abriu = await gp(page, 'clicar', botao);
  if (!abriu) throw new Error('GPLAY_SEM_BOTAO ' + botao);
  await dormir(3000);
  const alvo = await page.evaluate(() => {
    const d = document.querySelector('mat-dialog-container');
    const bt = d && [...d.querySelectorAll('button')].find(e => String(e.textContent).trim() === 'Browse');
    if (!bt) return null;
    const q = bt.getBoundingClientRect();
    return { x: q.x + q.width / 2, y: q.y + q.height / 2 };
  });
  if (!alvo) throw new Error('GPLAY_SEM_BOTAO Browse');
  const seletor = page.waitForFileChooser({ timeout: 30000 });
  await page.mouse.click(alvo.x, alvo.y);
  await (await seletor).accept([arquivo]);
  for (let fim = Date.now() + 6 * 60000; Date.now() < fim;) {
    await dormir(10000);
    const dlg = await page.evaluate(() => { const d = document.querySelector('mat-dialog-container'); return d ? String(d.innerText).replace(/\s+/g, ' ').slice(0, 300) : ''; });
    if (/error|fail|invalid/i.test(dlg)) throw new Error('GPLAY_ARQUIVO_RECUSADO: ' + umaLinha(dlg, 200));
    if (!dlg || /done|complete|success|uploaded|100\s*%/i.test(dlg)) break;
  }
  if (!await gp(page, 'clicar', 'Close', 'mat-dialog-container')) await page.keyboard.press('Escape').catch(() => {});
  for (let fim = Date.now() + 3 * 60000; Date.now() < fim; await dormir(15000)) {
    if (pronto(await estadoNoConteudo(page, id))) return;
  }
  throw new Error('GPLAY_CONTEUDO_NAO_CHEGOU: ' + botao);
}

async function conteudo(page, id, arq) {
  const mp3 = path.join(arq.dir, id + '_1of1.mp3');
  const capa = path.join(arq.dir, id + '_frontcover.jpg');
  fs.renameSync(arq.mp3, mp3); fs.renameSync(arq.capa, capa);
  fs.chmodSync(mp3, 0o644); fs.chmodSync(capa, 0o644);
  let e = await estadoNoConteudo(page, id);
  if (e.audio === 'ausente') await enviarArquivo(page, id, 'Upload audio file', mp3, x => x.audio !== 'ausente');
  e = await estadoNoConteudo(page, id);
  if (!e.capa) await enviarArquivo(page, id, 'Upload a cover', capa, x => x.capa);
  // O rascunho do audiolivro tem um "Submit" proprio antes do Publish.
  await ir(page, 'book/' + id + '/content', 6000);
  if (/Version 1 \(draft\)/.test(await gp(page, 'texto'))) {
    if (!await gp(page, 'clicar', 'Submit')) throw new Error('GPLAY_SEM_BOTAO Submit');
    await dormir(4000);
    for (const b of ['Submit', 'Confirm', 'OK']) if (await gp(page, 'clicar', b, 'mat-dialog-container')) break;
    await dormir(15000);
  }
  e = await estadoNoConteudo(page, id);
  if (e.audio === 'falhou') throw new Error('GPLAY_ARQUIVO_RECUSADO: ' + umaLinha(e.detalhe, 200));
}

async function publicarUm(page, db, livro, { seco }) {
  const desc = R.limparDescricao(livro.description);
  const d = {
    titulo: String(livro.title).trim(), subtitulo: String(livro.subtitle || '').trim(),
    descricao: A.descricaoDoAudio(desc.texto), idioma: R.idiomaGoogle(livro.language),
  };
  if (d.descricao.length < R.MINIMO_DESCRICAO) throw new Error('GPLAY_DESCRICAO_CURTA');
  const arq = prepararArquivos(livro);
  d.duracao = arq.duracao;
  try {
    const id = livro.gplay_audio_id || await criar(page, db, livro);
    log.info('audiolivro ' + id + ' "' + umaLinha(d.titulo) + '" ' + d.duracao);
    await sobre(page, id, d);
    await G.generos(page, id, R.generosDoLivro(livro.topic, livro.title));
    await contribuidores(page, id);
    await conteudo(page, id, arq);
    await G.precos(page, id, A.PRECO_AUDIO);
    const texto = await G.revisao(page, id);
    if (/\(0 countr/i.test(texto)) throw new Error('GPLAY_SEM_PAISES');
    if (seco) { log.info('[dry-run] parado no Review de ' + id); return false; }
    let clicou = false;
    for (let fim = Date.now() + 30000; !clicou && Date.now() < fim; await dormir(3000)) clicou = await gp(page, 'clicar', 'Publish');
    if (!clicou) throw new Error('GPLAY_SEM_BOTAO Publish');
    for (let fim = Date.now() + 120000; Date.now() < fim;) {
      await dormir(3000);
      if (/congratulations/i.test(await gp(page, 'texto'))) {
        marcar(db, livro, 'enviado', id);
        evento(db, livro, id, 'audio-publicado', d.titulo);
        log.info('PUBLICADO audiolivro ' + id + ' "' + umaLinha(d.titulo) + '"');
        return true;
      }
      if ((await gp(page, 'erros')).length) break;
    }
    throw new Error('GPLAY_PUBLISH_SEM_CONFIRMACAO: ' + umaLinha((await gp(page, 'erros')).join(' | '), 200));
  } finally {
    try { fs.rmSync(arq.dir, { recursive: true, force: true }); } catch (_) { /* protocolo: pasta temporaria */ }
  }
}

/** Le os enviados: no ar ou reprovado. */
async function atualizarEstados(page, db) {
  for (const l of db.prepare("SELECT id, gplay_audio_id FROM ebooks WHERE gplay_audio_estado = 'enviado' ORDER BY RANDOM() LIMIT 5").all()) {
    const estado = R.estadoNaRevisao(await G.revisao(page, l.gplay_audio_id));
    if (estado !== 'live' && estado !== 'reprovado') continue;
    marcar(db, l, estado, l.gplay_audio_id);
    evento(db, l, l.gplay_audio_id, 'audio-' + estado);
    log.info('audiolivro ' + l.gplay_audio_id + ': ' + estado);
  }
}

async function principal() {
  const seco = process.argv.includes('--dry-run');
  const db = require('../src/core/database').getDb();
  prepararBanco(db);
  const reprovadas = R.reprovacoesSeguidas(db.prepare("SELECT tipo FROM gplay_eventos WHERE tipo IN ('audio-live', 'audio-reprovado') ORDER BY quando").all().map(x => x.tipo.slice(6)));
  if (reprovadas >= R.MAX_REPROVACOES_SEGUIDAS) { log.error('GPLAY_AUDIO_PARADO: ' + reprovadas + ' reprovacoes seguidas'); return { parado: true }; }
  const soltar = travar('gplay', { oQue: 'publicar_gplay_audio', avisar: m => log.warn(m) });
  if (!soltar) return { ocupado: true };
  const r = { publicados: 0, falhas: 0 };
  let browser, page;
  try {
    browser = await require('puppeteer').connect({ browserURL: await require('../src/core/cdpLocal').urlCdpObrigatoria(), defaultViewport: null, protocolTimeout: 180000 });
    page = await browser.newPage({ background: true });
    await (await page.target().createCDPSession()).send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(e => log.warn('foco emulado: ' + umaLinha(e.message)));
    await atualizarEstados(page, db);
    const hoje = db.prepare("SELECT count(*) n FROM gplay_eventos WHERE tipo = 'audio-publicado' AND dia = ?").get(R.diaDoNegocio()).n;
    const vagas = Math.max(0, Number(process.env.AUDIO_TETO_DIA || A.TETO_DIA_AUDIO) - hoje);
    const temMp3 = new Set(fs.readdirSync(DIR_AUDIO).filter(f => f.endsWith('.mp3')).map(f => f.slice(0, -4)));
    const linhas = db.prepare('SELECT id, title, subtitle, description, language, topic, cover_path, gplay_audio_id, gplay_audio_estado FROM ebooks WHERE combo_de IS NULL AND audio_de IS NULL ORDER BY rowid DESC').all()
      .filter(l => !l.cover_path || fs.existsSync(l.cover_path));
    const fila = A.filaDeAudio(linhas.filter(l => l.cover_path), temMp3);
    r.fila = fila.length;
    log.info('audiolivros: fila ' + fila.length + ' | hoje ' + hoje + ' | vagas ' + vagas);
    for (const livro of fila.slice(0, Math.min(vagas, Number(arg('limite', '2'))))) {
      try { if (await publicarUm(page, db, livro, { seco })) r.publicados++; }
      catch (e) {
        if (/^GPLAY_SEM_SESSAO/.test(e.message)) return { ...r, semSessao: true };
        r.falhas++;
        evento(db, livro, livro.gplay_audio_id || null, 'audio-falha', e.message);
        log.error('FALHA audiolivro ' + livro.id.slice(0, 8) + ': ' + umaLinha(e.message, 240));
      }
    }
    return r;
  } finally {
    if (page) await page.close().catch(() => {});
    if (browser) browser.disconnect();
    soltar();
  }
}

if (require.main === module) {
  principal()
    .then(r => { console.log(JSON.stringify(r)); process.exit(0); })
    .catch(e => { log.error('ERRO: ' + umaLinha(e && e.message, 200)); console.log('ERRO: ' + umaLinha(e && e.message, 200)); process.exit(1); });
}

module.exports = { principal, prepararBanco };
