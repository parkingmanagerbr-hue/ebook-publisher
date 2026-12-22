'use strict';
/**
 * publicar_local.js — publica no Hotmart a partir da MAQUINA DO LOGIN.
 *
 * Mesma razao do backfill de capas: a Hotmart amarra a sessao a origem. Provado
 * em 01/09/2026 com os MESMOS cookies no MESMO instante — a maquina do usuario
 * abria o painel enquanto o VPS caia em sso.hotmart.com/login. A publicacao pelo
 * VPS vinha rendendo 0/4 por lote; daqui a sessao e nativa.
 *
 * O e-book (PDF e capa) mora no VPS e vem por copia sob demanda; o resultado
 * (url e id do produto) volta para o banco de la. A maquina local e so o braco.
 *
 * Uso:
 *   node scripts/publicar_local.js --limite=5
 *   node scripts/publicar_local.js --limite=5 --dry-run
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { rotuloDoResultado, detalheDoResultado, ehQuedaDeSessao, ehBloqueioDeAmbiente } = require('../src/agents/hotmartRegras');
const { filaDaRodada, resumoDaFila } = require('../src/core/filaIdioma');
const { comTentativas, valeTentarDeNovo, esperaDaTentativa, VEZES_REDE } = require('../src/core/tentativas');
const { travar } = require('../src/core/travaLocal');
const { comPrazo, prazoPorItem } = require('../src/core/prazo');
const { precoDaLoja } = require('../src/core/precoProprio');

// Livro que da certo leva 2,5 a 3,5 min; o mais lento medido, 5.
const PRAZO_LIVRO_MS = prazoPorItem(Number(process.env.HOTMART_MIN_POR_LIVRO || 3));

const { noServidor, rodarAqui } = require('../src/core/modoServidor');
const CONTAINER = process.env.EBOOK_CONTAINER || 'platform-ebook-publisher-1';
const VPS = process.env.VPS_ALIAS || 'vps';
const { urlCdpObrigatoria } = require('../src/core/cdpLocal');
// A porta do Chrome muda quando o dono reabre o navegador: descobrir, nao supor.
let CDP = process.env.HOTMART_CDP || null;
// Na VPS o Chrome e OUTRO container: o upload passa o CAMINHO do arquivo e o
// Chrome le do disco dele. Esta pasta e montada nos dois no mesmo caminho
// (05/10/2026: o primeiro teste criou o produto e o PDF nao foi anexado).
const TMP = noServidor() ? (process.env.PUBLICAR_TMP || '/app/data/navegador_tmp') : path.join(os.tmpdir(), 'publicar-hotmart');
const MAX_TENTATIVAS = 3;

function arg(nome, padrao) {
  const p = process.argv.find(a => a.startsWith('--' + nome + '='));
  return p ? p.split('=')[1] : padrao;
}

/**
 * Repeticao para os comandos SINCRONOS de ssh/scp deste script.
 *
 * 25/09/2026: o lote 14 perdeu 6 livros com 'spawnSync ssh ETIMEDOUT'. O
 * `baixar()` ja repetia, mas `ssh()` — usada para gravar o resultado no banco —
 * nao, entao a oscilacao da rede ainda custava o livro.
 */
function comTentativasSincrono(acao, vezes = VEZES_REDE) {
  let ultimo;
  for (let n = 1; n <= vezes; n++) {
    try { return acao(); } catch (e) {
      ultimo = e;
      if (n >= vezes || !valeTentarDeNovo(e)) break;
      const espera = esperaDaTentativa(n);
      console.log('  rede falhou (tentativa ' + n + '): ' + String(e.message).slice(0, 70) + ' — esperando ' + Math.round(espera / 1000) + 's');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, espera);
    }
  }
  throw ultimo;
}

function ssh(cmd, timeout) {
  return comTentativasSincrono(() =>
    execFileSync('ssh', [VPS, cmd], { encoding: 'utf8', timeout: timeout || 180000, maxBuffer: 8 * 1024 * 1024 }));
}

function rodarNoContainer(js, timeout) {
  if (noServidor()) return rodarAqui(js, { timeout: timeout || 180000 }); // na VPS: sem ssh
  fs.mkdirSync(TMP, { recursive: true });
  const local = path.join(TMP, 'cmd.js');
  fs.writeFileSync(local, js);
  comTentativasSincrono(() => execFileSync('scp', [local, `${VPS}:/tmp/cmd.js`], { timeout: 120000 }));
  ssh(`docker cp /tmp/cmd.js ${CONTAINER}:/app/cmd.js`);
  return ssh(`docker exec ${CONTAINER} sh -c "cd /app && node cmd.js"`, timeout);
}

/** E-books prontos que nunca foram ao Hotmart e ainda tem PDF em disco. */
function buscarPendentes(limite) {
  // Portugues primeiro: as 5 vendas reais ate 22/09/2026 foram todas de livros
  // em pt-BR. O resto da fila continua, so depois.
  const saida = rodarNoContainer(`
    const D = require('better-sqlite3');
    const fs = require('fs');
    // DONO DA LOJA: com a marca presente, so a VPS publica. A trava de
    // travaLocal vale dentro de UMA maquina; em 05/10/2026 o laco do computador
    // e o da VPS publicaram juntos e duplicaram 4 produtos.
    if (${JSON.stringify(!noServidor())} && fs.existsSync('/app/data/hotmart_publica_na_vps')) { console.log('@@PUBLICA_NA_VPS'); process.exit(0); }
    const db = new D('/app/data/metrics.db');
    db.pragma('busy_timeout = 5000');
    db.prepare('CREATE TABLE IF NOT EXISTS hotmart_publicar_falha (ebook_id TEXT PRIMARY KEY, tentativas INTEGER, erro TEXT, quando INTEGER)').run();
    for (const col of ['combo_de', 'audio_de']) {
      if (!db.prepare('PRAGMA table_info(ebooks)').all().some(c => c.name === col)) db.prepare('ALTER TABLE ebooks ADD COLUMN ' + col + ' TEXT').run();
    }
    // Dois grupos de idioma, consultados separado: com "pt primeiro" numa
    // consulta so, os 1.156 livros em portugues elegiveis enchiam o lote e os
    // 362 estrangeiros prontos nunca chegavam nele (medido em 23/09/2026).
    const CONDICOES =
      "SELECT e.id, e.title, e.subtitle, e.topic, e.description, e.pdf_path, e.cover_path, e.price, e.language, e.combo_de, e.audio_de " +
      "FROM ebooks e WHERE (e.hotmart_url IS NULL OR e.hotmart_url = '') " +
      "AND (e.hotmart_product_id IS NULL OR e.hotmart_product_id = '') " +
      // Nao republicar titulo que ja tem produto no ar: auditoria de 02/09/2026
      // achou 51 titulos duplicados no Hotmart, um com DEZOITO copias.
      "AND NOT EXISTS (SELECT 1 FROM ebooks d WHERE d.title = e.title " +
      "  AND d.hotmart_product_id IS NOT NULL AND d.hotmart_product_id <> '') " +
      // PORTAO: so publica com PDF e CAPA VIRAL em disco.
      "AND e.pdf_path IS NOT NULL AND e.cover_path IS NOT NULL AND e.cover_path <> '' " +
      // Livro que falha sempre saia da fila depois de ${MAX_TENTATIVAS} tentativas.
      "AND e.id NOT IN (SELECT ebook_id FROM hotmart_publicar_falha WHERE tentativas >= ${MAX_TENTATIVAS}) " +
      // --so-combos: rodada controlada, so combo (livro + plano de acao).
      ${JSON.stringify(process.argv.includes('--so-combos') ? "AND e.combo_de IS NOT NULL AND e.combo_de <> '' " : '')};
    const teto = ${limite} * 6;
    const rows = db.prepare(CONDICOES + "AND LOWER(COALESCE(e.language, '')) LIKE 'pt%' ORDER BY e.rowid DESC LIMIT ?").all(teto)
      .concat(db.prepare(CONDICOES + "AND LOWER(COALESCE(e.language, '')) NOT LIKE 'pt%' ORDER BY e.rowid DESC LIMIT ?").all(teto));
    // PORTAO: so publica com CAPA VIRAL em disco. Produto entra no marketplace
    // uma vez so — se subir com o placeholder cinza, fica competindo com um
    // icone generico e nao ha segunda impressao. Melhor nao publicar hoje do
    // que publicar sem capa.
    const candidatos = rows.filter(r => fs.existsSync(r.pdf_path) && fs.existsSync(r.cover_path));
    // TITULO JA NA HOTMART: cadastro que falhou depois de criar o produto deixava
    // o id fora do banco e a rodada seguinte criava outra copia (214 copias em
    // 16/09/2026). Antes de criar, liga o e-book ao produto que ja existe.
    (async () => {
      const ok = [];
      let catalogo = null;
      let naoConferidos = new Set();
      try {
        const tok = fs.readFileSync('/app/data/hotmart_access_token.txt', 'utf8').trim();
        try {
          catalogo = await require('/app/src/agents/hotmartCatalogo').baixarCatalogo(tok);
        } catch (e) {
          // Catalogo inteiro fora (500 da Hotmart, 07/10/2026): basta conferir os
          // titulos DESTA rodada, um por um, pela busca por nome.
          console.error('catalogo inteiro indisponivel (' + e.message + ') — conferindo ' + candidatos.length + ' titulos pela busca');
          // Titulo cuja busca falha (500 do produto quebrado deles) fica para outra
          // rodada; os outros seguem (09/10/2026: um titulo travava o lote todo).
          const conf = await require('/app/src/agents/hotmartCatalogo').conferirTitulos(tok, candidatos.map(r => r.title));
          catalogo = conf.catalogo;
          naoConferidos = new Set(conf.naoConferidos);
          if (naoConferidos.size) console.error('busca falhou para ' + naoConferidos.size + ' titulo(s), ficam para outra rodada: ' + [...naoConferidos].map(t => t.slice(0, 40)).join(' | '));
        }
      } catch (e) { console.error('catalogo indisponivel: ' + e.message); catalogo = null; }
      // Sem conferir o catalogo nao se publica (duplicaria produto). Mas o
      // aviso tem de ser DISTINTO de fila vazia: em 26/09/2026 o token venceu,
      // isto imprimia "[]" e oito lotes seguidos registraram "nada pendente" —
      // parecia que o trabalho tinha acabado.
      if (!catalogo) { console.log('@@CATALOGO_INDISPONIVEL'); return; }
      const { idsPorTitulo } = require('/app/src/agents/hotmartCatalogo');
      const liga = db.prepare("UPDATE ebooks SET hotmart_product_id = ?, hotmart_url = ?, status = 'published' WHERE id = ?");
      for (const r of candidatos) {
        if (naoConferidos.has(String(r.title || '').trim())) continue;
        const existentes = idsPorTitulo(catalogo, r.title);
        if (existentes.length) {
          liga.run(existentes[0], 'https://hotmart.com/product/' + existentes[0], r.id);
          console.error('ja existe na Hotmart: ' + existentes[0] + ' ' + r.title);
          // Produto de cadastro interrompido pode estar sem arquivo: o PDF ja esta
          // em disco, entao entra na fila do enviarPdfsRegerados.
          const tem = await require('/app/src/agents/hotmartConteudo').consultarConteudo(existentes[0]);
          if (tem === false) {
            db.prepare('CREATE TABLE IF NOT EXISTS hotmart_sem_arquivo (produto TEXT PRIMARY KEY, ebook_id TEXT, quando INTEGER)').run();
            db.prepare('INSERT OR REPLACE INTO hotmart_sem_arquivo VALUES (?,?,?)').run(existentes[0], r.id, Date.now());
            console.error('  sem arquivo — na fila de envio do PDF');
          }
          continue;
        }
        // Devolve todos os aprovados (a consulta ja limita o tamanho): quem
        // escolhe o idioma da rodada e o rodizio do lado de ca (filaIdioma).
        // Com o corte aqui, so os aprovados em portugues chegavam ao lote.
        ok.push(r);
      }
      console.log(JSON.stringify(ok));
    })();
  `);
  if (saida.includes('@@PUBLICA_NA_VPS')) {
    const e = new Error('PUBLICA_NA_VPS: a Hotmart publica pela VPS (data/ebook-publisher/hotmart_publica_na_vps) — este computador nao publica');
    e.naVps = true;
    throw e;
  }
  if (saida.includes('@@CATALOGO_INDISPONIVEL')) {
    const e = new Error('CATALOGO_INDISPONIVEL: nao deu para ler o catalogo da Hotmart (token vencido?) — nada foi publicado');
    e.catalogo = true;
    throw e;
  }
  const m = saida.match(/\[.*\]/s);
  return m ? JSON.parse(m[0]) : [];
}

/**
 * Traz o arquivo do servidor. Repete quando a queda e de rede: num lote de 18
 * livros, 5 se perderam por soluco de ssh/scp (24/09/2026) — nenhuma falha era
 * da loja, e cada uma ainda gastava uma das tres tentativas do livro.
 */
async function baixar(remoto, destino) {
  if (noServidor()) {
    fs.copyFileSync(remoto, destino);
    if (!(fs.statSync(destino).size > 1000)) throw new Error('arquivo vazio no disco: ' + remoto);
    return true;
  }
  return comTentativas(async () => {
    ssh(`docker cp ${CONTAINER}:${remoto} /tmp/arquivo_atual`);
    comTentativasSincrono(() => execFileSync('scp', [`${VPS}:/tmp/arquivo_atual`, destino], { timeout: 180000 }));
    if (!(fs.existsSync(destino) && fs.statSync(destino).size > 1000)) throw new Error('arquivo veio vazio do VPS');
    return true;
  }, { vezes: VEZES_REDE, aoFalhar: (e, n) => console.log('  rede falhou (tentativa ' + n + '): ' + String(e.message).slice(0, 80)) });
}

function gravarFalha(ebookId, erro) {
  const js = `
    const D = require('better-sqlite3');
    const db = new D('/app/data/metrics.db');
    db.pragma('busy_timeout = 8000');
    db.prepare('CREATE TABLE IF NOT EXISTS hotmart_publicar_falha (ebook_id TEXT PRIMARY KEY, tentativas INTEGER, erro TEXT, quando INTEGER)').run();
    db.prepare("INSERT INTO hotmart_publicar_falha VALUES (?, 1, ?, ?) ON CONFLICT(ebook_id) DO UPDATE SET tentativas = tentativas + 1, erro = excluded.erro, quando = excluded.quando")
      .run(${JSON.stringify(ebookId)}, ${JSON.stringify(String(erro || '').slice(0, 200))}, Date.now());
    console.log('falha registrada');
  `;
  rodarNoContainer(js);
}

function gravarResultado(ebookId, url, produtoId) {
  // Gravar o id do produto MESMO sem url: sem isso o proximo passe recria o
  // produto no marketplace, e duplicata nao se desfaz sozinha.
  const js = `
    const D = require('better-sqlite3');
    const db = new D('/app/data/metrics.db');
    db.pragma('busy_timeout = 8000');
    db.prepare("UPDATE ebooks SET hotmart_url = COALESCE(NULLIF(?, ''), hotmart_url), hotmart_product_id = COALESCE(NULLIF(?, ''), hotmart_product_id), status = 'published' WHERE id = ?")
      .run(${JSON.stringify(url || '')}, ${JSON.stringify(String(produtoId || ''))}, ${JSON.stringify(ebookId)});
    console.log('gravado');
  `;
  rodarNoContainer(js);
}

/**
 * Fecha as abas de cadastro de produto que sobraram de um livro travado.
 * Nao espera: quem chamou ja desistiu do livro.
 */
function fecharAbasDeCadastro(browser) {
  Promise.resolve()
    .then(() => browser.pages())
    .then(abas => Promise.all(abas
      .filter(a => /\/products\/add\//.test(a.url()))
      .map(a => a.close().catch(() => {}))))
    .catch(() => {});
}

async function main() {
  const limite = parseInt(arg('limite', '5'), 10);
  // A tarefa agendada e encerrada em 25 min (18:00 de 16/09/2026: 6 livros nao
  // couberam e a rodada morreu no meio de um cadastro). Nao comeca livro novo
  // depois do orcamento.
  const orcamentoMs = parseFloat(arg('minutos', '0')) * 60000;
  const dryRun = process.argv.includes('--dry-run');

  console.log('consultando a fila no VPS...');
  const candidatos = buscarPendentes(limite);
  // Rodizio de idioma: parte das vagas para o catalogo estrangeiro (3.641
  // livros que ficavam atras dos 6.568 em portugues).
  const itens = filaDaRodada(candidatos, limite, {
    fatiaEstrangeira: Number(process.env.FATIA_ESTRANGEIRA || 0.4),
    rodada: Math.floor(Date.now() / 1800000),
  });
  if (candidatos.length) console.log('candidatos: ' + resumoDaFila(candidatos));
  if (itens.length) console.log('fila da rodada: ' + resumoDaFila(itens));
  if (!itens.length) { console.log('nada pendente'); return; }
  console.log(`${itens.length} e-books a publicar`);

  if (dryRun) {
    for (const e of itens) console.log('  [dry-run] ' + String(e.title).slice(0, 50));
    return;
  }

  const puppeteer = require('puppeteer');
  const { publishToHotmart } = require('../src/agents/publisherHotmart');
  const browser = await puppeteer.connect({ browserURL: (CDP = CDP || await urlCdpObrigatoria()), defaultViewport: { width: 1280, height: 900 } });

  let ok = 0;
  const t0 = Date.now();
  let sessaoCaiu = false;
  fs.mkdirSync(TMP, { recursive: true });

  try {
    for (const [i, e] of itens.entries()) {
      if (orcamentoMs && Date.now() - t0 > orcamentoMs) { console.log(`  tempo esgotado — ${itens.length - i} ficam para a proxima rodada`); break; }
      const pdfLocal = path.join(TMP, 'ebook_' + i + '.pdf');
      const capaLocal = path.join(TMP, 'capa_' + i + '.png');
      let r = null;
      let ultimoErro = null;
      try {
        if (!await baixar(e.pdf_path, pdfLocal)) throw new Error('PDF nao veio do VPS');
        // A capa deixou de ser opcional: sem ela, nao publica.
        if (!await baixar(e.cover_path, capaLocal)) throw new Error('capa viral nao veio do VPS — nao publico sem capa');

        // PRAZO POR LIVRO: em 26/09/2026 um livro travou na tela de preco e
        // prendeu o lote por DOZE HORAS (14:16 -> 02:20, 1 de 18 publicados).
        // Travamento de navegador nao levanta excecao: a promessa nunca
        // resolve. O orcamento de lote nao pega, porque so impede COMECAR.
        r = await comPrazo(() => publishToHotmart({
          title: e.title, subtitle: e.subtitle, topic: e.topic, description: e.description,
          pdfPath: pdfLocal, coverPath: capaLocal,
          price: e.price, language: e.language,
          // Combo e audiolivro: preco proprio (decisao do dono). Livro comum: preco padrao da loja.
          precoLoja: precoDaLoja(e) ? precoDaLoja(e).toFixed(2).replace('.', ',') : undefined,
        }, { browser }), PRAZO_LIVRO_MS, {
          oQue: 'livro "' + String(e.title).slice(0, 40) + '"',
          // A tarefa travada nao para de existir: fechar a aba do cadastro
          // evita que ela fique consumindo o navegador do dono nos proximos
          // livros. Falhar aqui nao muda o motivo do erro.
          aoEstourar: () => { fecharAbasDeCadastro(browser); },
        });

        if (r && (r.url || r.hotmartProductId)) {
          gravarResultado(e.id, r.url || '', r.hotmartProductId || '');
        }
      } catch (err) {
        ultimoErro = err;
        console.log('  erro: ' + String(err.message).slice(0, 100));
      }
      for (const f of [pdfLocal, capaLocal]) { try { fs.unlinkSync(f); } catch (erro) { console.warn('[erro ignorado] scripts/publicar_local.js:main:', (erro && erro.message) || erro); } }

      const sucesso = !!(r && r.url);
      if (sucesso) ok++;
      else if (!(r && r.hotmartProductId)) {
        // Queda de rede NAO conta tentativa: o livro nao tem culpa de o ssh ter
        // caido, e tres quedas o tirariam da fila para sempre (25/09/2026).
        const motivoBruto = String((r && r.error) || (ultimoErro && ultimoErro.message) || '');
        if (ehBloqueioDeAmbiente(motivoBruto)) {
          // Nao e defeito do livro: e a tela da loja barrando todo mundo.
          console.log('  bloqueio da loja (nao do livro) — continua na fila (nao conta tentativa)');
          sessaoCaiu = true;
        } else if (ehQuedaDeSessao(motivoBruto)) {
          // A Hotmart deslogou no meio: o livro nao tem culpa e nenhum dos
          // seguintes vai passar. Em 27/09/2026 isso custou 18 falhas e uma
          // tentativa de cada livro, numa hora de lote.
          console.log('  a sessao da Hotmart caiu — o livro continua na fila (nao conta tentativa)');
          sessaoCaiu = true;
        } else if (ultimoErro && valeTentarDeNovo(ultimoErro)) {
          console.log('  falha de rede — o livro continua na fila (nao conta tentativa)');
        } else {
          const motivo = (r && r.error) || (ultimoErro && ultimoErro.message) || 'sem url';
          try { gravarFalha(e.id, String(motivo).slice(0, 200)); } catch (err) { console.log('  falha nao registrada: ' + String(err.message).slice(0, 80)); }
        }
      }
      const min = ((Date.now() - t0) / 60000).toFixed(1);
      console.log(`  [${i + 1}/${itens.length}] ${sucesso ? 'OK  ' : 'FALHA'} ${String(e.title).slice(0, 40)}` +
        (sucesso ? ' -> ' + r.url : ' :: ' + ((r && r.error) || 'sem url')) + `  (${min} min)`);
      if (sessaoCaiu) {
        console.log(`  PARANDO: os ${itens.length - i - 1} restantes ficam na fila (nenhum passaria agora)`);
        break;
      }
    }
  } finally {
    // NAO fechar o navegador: e do usuario.
    browser.disconnect();
  }

  console.log(`\nTOTAL: ${ok}/${itens.length} publicados em ${((Date.now() - t0) / 60000).toFixed(1)} min`);
}

if (require.main === module) {
  // Prazo do PROCESSO, acima do orcamento do lote: pega o travamento FORA dos
  // livros (conexao com o Chrome, leitura da fila), que o prazo por livro nao
  // cobre. Sem --minutos, 90 min.
  require('../src/core/prazoDoProcesso').armarPrazoDoProcesso({
    ms: ((parseFloat(arg('minutos', '0')) || 70) + 20) * 60000, oQue: 'publicar_local',
    log: { error: m => console.error(m) },
  });
  // Um publicador da Hotmart por vez. Em 26/09/2026 a tarefa agendada
  // (--limite=6, de 30 em 30 min) e um lote lancado a mao (--limite=18)
  // rodaram juntos no mesmo Chrome: 27 dos 110 produtos do dia sairam com
  // titulo repetido, alguns em triplicata. A trava fica AQUI porque quem
  // esquece de travar e sempre a chamada nova.
  const soltar = travar('hotmart', { oQue: 'publicar_local --limite=' + (arg('limite', '?')), avisar: m => console.log(m) });
  if (!soltar) {
    console.log('ja existe uma publicacao da Hotmart em andamento — saindo sem publicar');
    process.exit(0);
  }
  const fim = codigo => { soltar(); process.exit(codigo); };
  process.on('SIGINT', () => fim(130));
  process.on('SIGTERM', () => fim(143));
  main().then(() => fim(0)).catch(e => { console.error('ERRO:', e.message); fim(1); });
}
