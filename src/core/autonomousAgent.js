/**
 * autonomousAgent.js — Motor autônomo 24/7 do E-book Caster
 *
 * Roda em loop infinito:
 *   1. Seleciona o tópico mais lucrativo (ML score)
 *   2. Gera o e-book completo (texto + capa + PDF)
 *   3. Publica automaticamente em Cakto, Hotmart e Amazon KDP
 *   4. Dorme pelo intervalo configurado
 *   5. Repete para sempre
 *
 * Env vars:
 *   GENERATE_INTERVAL_MINUTES  — intervalo entre gerações (default: 180 = 3h)
 *   AUTO_PUBLISH_CAKTO         — 'true'/'false' (default: true se credenciais presentes)
 *   AUTO_PUBLISH_HOTMART       — idem
 *   AUTO_PUBLISH_AMAZON        — idem
 *   AGENT_PAUSED               — 'true' para iniciar em modo pausado
 *   EBOOK_LANGUAGES            — idiomas separados por vírgula (default: pt-BR)
 *                                 ex: pt-BR,en,es,fr,de,it,pl,nl,ja,zh
 */
const { erroIgnorado } = require('../utils/erroIgnorado');
const path = require('path');
const { createLogger } = require('./logger');
const logger = createLogger('autonomousAgent');

// ─── Estado global do agente (acessível via /api/agent/status) ───────────────
const state = {
  enabled:       true,
  paused:        process.env.AGENT_PAUSED === 'true',
  currentStep:   null,     // 'selecting' | 'writing' | 'cover' | 'pdf' | 'publishing' | 'sleeping'
  currentTopic:  null,
  currentTitle:  null,
  lastRunAt:     null,
  nextRunAt:     null,
  lastError:     null,
  totalGenerated: 0,
  totalPublished: 0,
  sessionStart:  new Date().toISOString(),
  history:       [],       // últimas 20 gerações
};

let _loopTimer = null;
let _running   = false;

// ─── Language rotation ────────────────────────────────────────────────────────
const ALL_LANGUAGES = (process.env.EBOOK_LANGUAGES || 'pt-BR').split(',').map(l => l.trim()).filter(Boolean);
let _langIndex = 0;
function getNextLanguage() {
  // Pelo que vende (Thompson sampling sobre vendas_hotmart). Se o banco falhar,
  // volta para a rotacao circular — gerar em algum idioma e melhor que parar.
  try {
    const { estatisticasPorIdioma, escolherIdioma } = require('../agents/idiomaPorVenda');
    const { getDb } = require('./database');
    const lang = escolherIdioma(ALL_LANGUAGES, estatisticasPorIdioma(getDb()));
    if (lang) return lang;
  } catch (e) {
    logger.warn('idioma por venda indisponivel, usando rotacao: ' + e.message);
  }
  const lang = ALL_LANGUAGES[_langIndex % ALL_LANGUAGES.length];
  _langIndex++;
  return lang;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function getIntervalMs() {
  const mins = parseInt(process.env.GENERATE_INTERVAL_MINUTES ?? '0');
  if (mins === 0) return 0; // modo continuo: sem pausa entre ciclos
  return Math.max(5, mins) * 60 * 1000; // mínimo 5 minutos
}

// ─── Retencao de artefatos ───────────────────────────────────────────────────
// Em 07/08/2026 o disco do VPS bateu 100% (193G) e derrubou TUDO: o Docker nao
// conseguia nem fazer exec ("no space left on device"). Causa: 83G em 4449
// audiobooks acumulados — arquivos que nao vao para plataforma nenhuma (nao
// aparecem em publisherCakto/Hotmart/Amazon), so ficam servidos em /audiobooks.
// PDFs e capas sao enviados no upload e depois viram lixo local tambem.
// Sem isso o disco enche de novo em dias, ainda mais com o ciclo acelerado.
const RETENCAO = {
  audiobooks: parseInt(process.env.KEEP_AUDIOBOOKS || '500', 10),
  pdfs: parseInt(process.env.KEEP_PDFS || '1000', 10),
  covers: parseInt(process.env.KEEP_COVERS || '1000', 10),
};

function limparArtefatos() {
  const fs = require('fs');
  const base = path.join(__dirname, '../../data');
  let totalRemovido = 0;

  // Arquivo de livro publicado nunca sai (a entrega da Cakto depende dele).
  // Sem conseguir consultar o banco, NAO limpar pdfs/capas: apagar sem saber o
  // que esta a venda foi exatamente o erro.
  const { arquivosProtegidos, escolherExcedente } = require('./retencao');
  let protegidos = null;
  try { protegidos = arquivosProtegidos(require('./database').getDb()); }
  catch (e) { logger.warn('[retencao] sem banco, pdfs e capas preservados: ' + e.message.slice(0, 80)); }

  for (const [pasta, manter] of Object.entries(RETENCAO)) {
    if ((pasta === 'pdfs' || pasta === 'covers') && !protegidos) continue;
    if (!manter || manter < 1) continue;            // 0 = desliga a limpeza
    const dir = path.join(base, pasta);
    try {
      if (!fs.existsSync(dir)) continue;
      const arquivos = fs.readdirSync(dir)
        .map(nome => {
          const full = path.join(dir, nome);
          try { const st = fs.statSync(full); return st.isFile() ? { full, mtime: st.mtimeMs } : null; }
          catch { return null; }
        })
        .filter(Boolean);

      const excedente = escolherExcedente(arquivos, manter, pasta === 'audiobooks' ? new Set() : protegidos);
      for (const a of excedente) {
        try { fs.unlinkSync(a.full); totalRemovido++; } catch (_) { erroIgnorado('core/autonomousAgent.js:limparArtefatos', _); }
      }
      if (excedente.length) {
        logger.info(`[retencao] ${pasta}: removidos ${excedente.length}, mantidos ${manter}`);
      }
    } catch (e) {
      logger.warn(`[retencao] ${pasta}: ${e.message.slice(0, 80)}`);
    }
  }
  return totalRemovido;
}

// ─── Amazon OTP circuit breaker ──────────────────────────────────────────────
// Após falha por OTP, pausa Amazon automaticamente por 2h para não travar pipeline
const _amazonCircuit = { failCount: 0, pausedUntil: 0 };

function amazonCircuitOpen() {
  return _amazonCircuit.pausedUntil > Date.now();
}

function amazonCircuitTrip(reason) {
  _amazonCircuit.failCount++;
  const pauseMs = 2 * 60 * 60 * 1000; // 2 horas
  _amazonCircuit.pausedUntil = Date.now() + pauseMs;
  logger.warn(`⚡ Amazon circuit breaker ABERTO (${reason}) — pausando por 2h. Hotmart/Cakto continuam normalmente.`);
}

function amazonCircuitReset() {
  _amazonCircuit.failCount = 0;
  _amazonCircuit.pausedUntil = 0;
  logger.info('✅ Amazon circuit breaker RESETADO — publicação retomada');
}

function getAmazonCircuitStatus() {
  if (!amazonCircuitOpen()) return null;
  const remainMin = Math.ceil((_amazonCircuit.pausedUntil - Date.now()) / 60000);
  return `OTP_BLOCK (${remainMin}min restantes)`;
}

function shouldPublishTo(platform) {
  const envKey = `AUTO_PUBLISH_${platform.toUpperCase()}`;
  // Se explicitamente desativado, não publica
  if (process.env[envKey] === 'false') return false;

  // Amazon: verificar circuit breaker antes
  if (platform.toUpperCase() === 'AMAZON' && amazonCircuitOpen()) {
    return false; // circuit aberto — Hotmart/Cakto continuam sem esperar
  }

  // Se explicitamente ativado, publica (ensureSession cuida da renovação)
  if (process.env[envKey] === 'true') return true;
  // Fallback: publica se tiver credenciais de email/senha
  const creds = {
    CAKTO:   process.env.CAKTO_EMAIL   && process.env.CAKTO_PASSWORD,
    HOTMART: process.env.HOTMART_EMAIL && process.env.HOTMART_PASSWORD,
    AMAZON:  process.env.KDP_EMAIL     && process.env.KDP_PASSWORD,
  };
  return !!creds[platform.toUpperCase()];
}

function setState(patch) {
  Object.assign(state, patch);
}

function addHistory(entry) {
  state.history.unshift({ ...entry, at: new Date().toISOString() });
  if (state.history.length > 50) state.history.pop();
}

function sleep(ms) {
  return new Promise(resolve => {
    _loopTimer = setTimeout(resolve, ms);
  });
}

// --- Publica ebooks que ja estao prontos (status=ready) antes de gerar novos ---
async function publishReadyEbooks() {
  const db = require('./database');
  const { getDb } = db;
  const rawDb = getDb();
  const readyEbooks = rawDb.prepare("SELECT * FROM ebooks WHERE status='ready' ORDER BY rowid ASC LIMIT 5").all();
  if (readyEbooks.length === 0) return 0;

  logger.info('[publish-ready] ' + readyEbooks.length + ' ebooks prontos — publicando antes de gerar novos');
  const { ensureSession } = require('../agents/sessionAgent');
  const { updateEbookStatus } = db;

  let published = 0;
  for (const ebook of readyEbooks) {
    logger.info('[publish-ready] => ' + ebook.title.slice(0, 50));
    // Mark in_progress immediately to prevent duplicate runs from race conditions
    updateEbookStatus(ebook.id, 'in_progress', {});
    // Hot-reload publishers per ebook so injected files take effect immediately
    ['../agents/publisherHotmart','../agents/publisherCakto','../agents/publisherAmazon'].forEach(m => {
      try { delete require.cache[require.resolve(m)]; } catch (erro) { erroIgnorado('core/autonomousAgent.js:publishReadyEbooks', erro); }
    });
    const { publishToHotmart } = require('../agents/publisherHotmart');
    const { publishToCakto } = require('../agents/publisherCakto');
    const { publishToAmazon } = require('../agents/publisherAmazon');
    const ebookData = {
      id: ebook.id, title: ebook.title, subtitle: ebook.subtitle || '',
      description: ebook.description || '', price: ebook.price || 4.99,
      pdfPath: ebook.pdf_path, coverPath: ebook.cover_path,
      // Audiobook entra como material extra na publicacao (ver publisherCakto).
      // A fila publish-ready le do disco: o arquivo tem o id do ebook e pode ja
      // ter sido removido pela retencao — por isso o existsSync.
      audiobookPath: (() => {
        try {
          const p = path.join(__dirname, '../../data/audiobooks', `${ebook.id}.mp3`);
          return require('fs').existsSync(p) ? p : null;
        } catch { return null; }
      })(),
      // Include existing platform URLs so publishers can cross-reference
      hotmartUrl: ebook.hotmart_url || null,
      hotmartProductId: ebook.hotmart_product_id || null,
      caktoUrl: ebook.cakto_url || null,
      caktoProductId: ebook.cakto_product_id || null,
      amazonUrl: ebook.amazon_url || null,
      amazonAsin: ebook.amazon_asin || null,
    };
    const results = {};
    // Skip platforms where a valid product URL already exists (avoid duplicates)
    const alreadyOnHotmart = ebook.hotmart_url && ebook.hotmart_url.includes('hotmart.com/product/');
    const alreadyOnCakto   = ebook.cakto_url   && ebook.cakto_url.includes('pay.cakto.com.br/');
    const alreadyOnAmazon  = ebook.amazon_url   && ebook.amazon_url.includes('amazon.com.br/');

    // ── Hotmart ── (isolado: falha não impede Cakto/Amazon)
    try {
      if (alreadyOnHotmart) {
        results.hotmart = { success: true, url: ebook.hotmart_url, skipped: true };
        logger.info('[publish-ready] Hotmart já publicado: ' + ebook.hotmart_url);
      } else if (shouldPublishTo('HOTMART') && await ensureSession('hotmart')) {
        setState({ currentStep: 'publishing:hotmart' });
        results.hotmart = await publishToHotmart(ebookData);
        if (results.hotmart?.success) logger.info('[publish-ready] Hotmart OK: ' + (results.hotmart.url || results.hotmart.productId));
        else logger.warn('[publish-ready] Hotmart falhou: ' + (results.hotmart?.error || 'desconhecido'));
      }
    } catch (e) {
      logger.error('[publish-ready] Hotmart erro: ' + e.message.slice(0, 120));
      results.hotmart = { success: false, error: e.message };
    }

    await new Promise(r => setTimeout(r, 3000));

    // ── Cakto ── (isolado: falha não impede Amazon)
    try {
      if (alreadyOnCakto) {
        results.cakto = { success: true, url: ebook.cakto_url, skipped: true };
        logger.info('[publish-ready] Cakto já publicado: ' + ebook.cakto_url);
      } else if (shouldPublishTo('CAKTO') && await ensureSession('cakto')) {
        setState({ currentStep: 'publishing:cakto' });
        // Via API em vez do wizard por navegador: o form da Cakto muda e derruba
        // o wizard (3006 falhas/24h em 15/10/2026), enquanto a API é robusta e
        // AUTO-PROTEGIDA — sem link de entrega o produto nasce PAUSADO (não vende
        // sem arquivo), e o preço é conferido. Mapeamento de `livro` copiado fiel
        // de scripts/publicar_cakto_api.js (entrega e preço são dinheiro).
        const { publicarNaCakto } = require('../agents/publisherCaktoApi');
        let urlEntrega = null;
        try { urlEntrega = require('./entrega').urlEntrega; } catch (_) { erroIgnorado('core/autonomousAgent.js:publishReadyEbooks', _); /* sem segredo: nasce pausado */ }
        const { precoDaLoja } = require('./precoProprio');
        let entrega = '';
        try { entrega = urlEntrega ? urlEntrega(ebook.id) : ''; } catch (_) { entrega = ''; }
        if (!entrega) logger.warn('[publish-ready] Cakto: sem link de entrega — nasce pausado');
        const capa = ebook.cover_path && require('fs').existsSync(ebook.cover_path) ? ebook.cover_path : null;
        const nomeLoja = (ebook.cakto_nome && ebook.cakto_nome.trim()) ? ebook.cakto_nome : ebook.title;
        const rc = await publicarNaCakto({ title: nomeLoja, description: ebook.description || '', entrega, capa, preco: precoDaLoja(ebook) }, {});
        results.cakto = { success: true, caktoProductId: rc.id, productId: rc.id, url: rc.checkout || '' };
        logger.info('[publish-ready] Cakto OK (API): id=' + rc.id + ' ' + (rc.checkout || '(checkout aparece na higiene)'));
      }
    } catch (e) {
      logger.error('[publish-ready] Cakto erro: ' + e.message.slice(0, 120));
      results.cakto = { success: false, error: e.message };
    }

    await new Promise(r => setTimeout(r, 3000));

    // ── Amazon ── (isolado: sempre tenta independente de Hotmart/Cakto)
    try {
      if (alreadyOnAmazon) {
        results.amazon = { success: true, url: ebook.amazon_url, skipped: true };
        logger.info('[publish-ready] Amazon já publicado: ' + ebook.amazon_url);
      } else if (shouldPublishTo('AMAZON') && await ensureSession('amazon')) {
        setState({ currentStep: 'publishing:amazon' });
        results.amazon = await publishToAmazon(ebookData);
        if (results.amazon?.success) {
          amazonCircuitReset();
          logger.info('[publish-ready] Amazon OK: ' + (results.amazon.url || ''));
        } else {
          const err = results.amazon?.error || 'desconhecido';
          logger.warn('[publish-ready] Amazon falhou: ' + err);
          if (err.includes('OTP') || err.includes('CVF') || err.includes('timeout') || err.includes('verificação')) {
            amazonCircuitTrip(err);
          }
        }
      }
    } catch (e) {
      logger.error('[publish-ready] Amazon erro: ' + e.message.slice(0, 120));
      results.amazon = { success: false, error: e.message };
    }
    const anyOk = Object.values(results).some(r => r?.success);
    // Preserve existing URLs — only pass non-null values to avoid overwriting valid data
    const statusUpdate = {};
    if (results.hotmart?.url) statusUpdate.hotmartUrl = results.hotmart.url;
    if (results.hotmart?.hotmartProductId || results.hotmart?.productId)
      statusUpdate.hotmartProductId = results.hotmart.hotmartProductId || results.hotmart.productId;
    if (results.cakto?.url) statusUpdate.caktoUrl = results.cakto.url;
    if (results.cakto?.caktoProductId || results.cakto?.productId)
      statusUpdate.caktoProductId = results.cakto.caktoProductId || results.cakto.productId;
    if (results.amazon?.asin) statusUpdate.amazonAsin = results.amazon.asin;
    if (results.amazon?.url) statusUpdate.amazonUrl = results.amazon.url;
    updateEbookStatus(ebook.id, anyOk ? 'published' : 'ready', statusUpdate);
    if (anyOk) {
      published++;
      // Auto-configurar programa de afiliados no ebook recém publicado
      setImmediate(async () => {
        try {
          const hotmartId = results.hotmart?.hotmartProductId || results.hotmart?.productId || ebook.hotmart_product_id;
          const caktoId   = results.cakto?.caktoProductId || results.cakto?.productId || ebook.cakto_product_id;
          if (hotmartId && process.env.AUTO_PUBLISH_HOTMART !== 'false') {
            const { setupSingleAffiliate: hmAffiliate } = require('../agents/publisherHotmartAffiliate');
            await hmAffiliate(hotmartId, { commission: 50, autoApprove: true }).catch(e =>
              logger.warn('[affiliate-auto] Hotmart ' + hotmartId + ': ' + e.message.slice(0, 80))
            );
          }
          if (caktoId && process.env.AUTO_PUBLISH_CAKTO !== 'false') {
            const { setupSingleAffiliate: caktoAffiliate } = require('../agents/publisherCaktoAffiliate');
            await caktoAffiliate(caktoId, { commission: 50, autoApprove: true }).catch(e =>
              logger.warn('[affiliate-auto] Cakto ' + caktoId + ': ' + e.message.slice(0, 80))
            );
          }
        } catch (e) {
          logger.warn('[affiliate-auto] erro (nao critico): ' + e.message.slice(0, 80));
        }
      });
    }
    await new Promise(r => setTimeout(r, 5000));
  }
  logger.info('[publish-ready] Concluido: ' + published + '/' + readyEbooks.length + ' publicados');
  return published;
}

// ─── Um ciclo completo de geração + publicação ───────────────────────────────
async function runOneCycle(topicOverride = null) {
  // Hot-reload generation agents so patched files take effect immediately
  ['../index','../agents/pdfAgent','../agents/coverAgent','../agents/imageGenAgent',
   '../agents/writerAgent','../agents/geminiImageAgent'].forEach(m => {
    try { delete require.cache[require.resolve(m)]; } catch (erro) { erroIgnorado('core/autonomousAgent.js:runOneCycle', erro); }
  });
  const { runPipeline } = require('../index');
  const db = require('./database');

  // ── Selecionar tópico ──
  setState({ currentStep: 'selecting', currentTopic: topicOverride || null, currentTitle: null });

  let topic = topicOverride;
  if (!topic) {
    const t = db.getNextTopic();
    if (!t) {
      logger.warn('Nenhum tópico disponível — expandindo banco de tópicos...');
      const { expandTopics } = require('../agents/topicExpander');
      await expandTopics();
      const t2 = db.getNextTopic();
      if (!t2) throw new Error('Nenhum tópico disponível mesmo após expansão');
      topic = t2.topic;
    } else {
      topic = t.topic;
    }
  }

  // ── Selecionar idioma ──
  const language = getNextLanguage();

  setState({ currentTopic: topic, currentStep: 'writing', currentLanguage: language });
  logger.info(`\n${'═'.repeat(60)}`);
  logger.info(`🚀 NOVO CICLO — Tópico: "${topic}" [idioma=${language}]`);
  logger.info(`${'═'.repeat(60)}`);

  // ── Pipeline de geração ──
  const result = await runPipeline(topic, language);

  if (!result.success) {
    setState({ lastError: result.error, currentStep: null });
    addHistory({ topic, status: 'error', error: result.error });
    throw new Error(`Pipeline falhou: ${result.error}`);
  }

  setState({ currentTitle: result.title, currentStep: 'publishing', totalGenerated: state.totalGenerated + 1 });
  addHistory({ topic, title: result.title, pdfPath: result.pdfPath, status: 'generated' });

  // ── Publicação automática ──
  const publishResults = {};
  const PDFS_DIR   = path.join(__dirname, '../../data/pdfs');
  const COVERS_DIR = path.join(__dirname, '../../data/covers');

  const ebookData = {
    id:        result.ebookId,
    title:     result.title,
    topic,
    pdfPath:   result.pdfPath,
    coverPath: result.coverPath,
    price:     parseFloat(process.env.EBOOK_PRICE || '4.99'),
    pdfFile:   path.basename(result.pdfPath),
    coverUrl:  result.coverPath ? `/covers/${path.basename(result.coverPath)}` : null,
  };

  const { ensureSession } = require('../agents/sessionAgent');
  // Hot-reload publishers (always use latest file on disk)
  ['../agents/publisherHotmart','../agents/publisherCakto','../agents/publisherAmazon'].forEach(m => {
    try { delete require.cache[require.resolve(m)]; } catch (erro) { erroIgnorado('core/autonomousAgent.js:runOneCycle', erro); }
  });

  // HOTMART first so we have the real product URL for Cakto's salesPage
  if (shouldPublishTo('HOTMART')) {
    setState({ currentStep: 'publishing:hotmart' });
    try {
      await ensureSession('hotmart'); // renova cookies se necessário
      const { publishToHotmart } = require('../agents/publisherHotmart');
      publishResults.hotmart = await publishToHotmart(ebookData);
      if (publishResults.hotmart?.success) {
        setState({ totalPublished: state.totalPublished + 1 });
        logger.info(`✅ Publicado no Hotmart: ${publishResults.hotmart.url}`);
        // Pass the real Hotmart URL to ebookData so Cakto can use it as salesPage
        if (publishResults.hotmart.url) ebookData.hotmartUrl = publishResults.hotmart.url;
      }
    } catch (e) { logger.warn(`⚠️  Hotmart: ${e.message}`); }
  }

  if (shouldPublishTo('CAKTO')) {
    setState({ currentStep: 'publishing:cakto' });
    try {
      await ensureSession('cakto');   // renova cookies se necessário
      const { publishToCakto } = require('../agents/publisherCakto');
      publishResults.cakto = await publishToCakto(ebookData);
      if (publishResults.cakto?.success) {
        setState({ totalPublished: state.totalPublished + 1 });
        logger.info(`✅ Publicado no Cakto: ${publishResults.cakto.url}`);
      }
    } catch (e) { logger.warn(`⚠️  Cakto: ${e.message}`); }
  }

  if (shouldPublishTo('AMAZON')) {
    setState({ currentStep: 'publishing:amazon' });
    try {
      await ensureSession('amazon');  // renova cookies se necessário
      const { publishToAmazon } = require('../agents/publisherAmazon');
      publishResults.amazon = await publishToAmazon(ebookData);
      if (publishResults.amazon?.success) {
        setState({ totalPublished: state.totalPublished + 1 });
        logger.info(`✅ Publicado no Amazon KDP: ${publishResults.amazon.url}`);
      }
    } catch (e) { logger.warn(`⚠️  Amazon KDP: ${e.message}`); }
  }

  // Atualizar status no DB — usar os campos corretos de cada publisher
  const anyPublished = Object.values(publishResults).some(r => r?.success);
  try {
    db.updateEbookStatus(result.ebookId, anyPublished ? 'published' : 'ready', {
      caktoUrl:        publishResults.cakto?.url,
      caktoProductId:  publishResults.cakto?.caktoProductId || publishResults.cakto?.productId || null,
      hotmartUrl:      publishResults.hotmart?.url,
      hotmartProductId: publishResults.hotmart?.hotmartProductId || publishResults.hotmart?.productId || null,
      amazonUrl:       publishResults.amazon?.url,
      amazonAsin:      publishResults.amazon?.asin || null,
    });
  } catch (_) { erroIgnorado('core/autonomousAgent.js:runOneCycle', _); }

  setState({ lastError: null, currentStep: null });
  addHistory({
    topic, title: result.title, pdfPath: result.pdfPath, status: 'published',
    platforms: Object.keys(publishResults).filter(k => publishResults[k]?.success),
  });

  logger.info(`✅ CICLO COMPLETO: "${result.title}" — gerados: ${state.totalGenerated}`);
  return result;
}

// ─── Loop infinito ───────────────────────────────────────────────────────────
async function loop() {
  if (_running) return;
  _running = true;

  logger.info('🤖 Agente autônomo iniciado — modo 24/7');
  logger.info(`   Intervalo: ${getIntervalMs() / 60000} minutos entre gerações`);
  logger.info(`   Publicação automática: Cakto=${shouldPublishTo('CAKTO')} | Hotmart=${shouldPublishTo('HOTMART')} | Amazon=${shouldPublishTo('AMAZON')}`);
  logger.info(`   Idiomas: ${ALL_LANGUAGES.join(' | ')} (${ALL_LANGUAGES.length} idiomas, rotação sequencial)`);

  // Aguardar 15s antes do primeiro ciclo (servidor terminar de inicializar)
  await sleep(15_000);

  // ─── Affiliate pipeline — runs once per day via runAffiliateAgent's own sentinel ──
  // Schedule: check every loop iteration; runAffiliateAgent() skips if ran recently
  let _lastAffiliateCheck = 0;
  const AFFILIATE_CHECK_INTERVAL_MS = 60 * 60 * 1000; // check every hour (agent self-throttles to 24h)

  // ─── Hotmart: tira produtos do rascunho ──────────────────────────────────────
  // publisherHotmart cria em DRAFT; sem isso nada fica à venda.
  let _lastFinalizeCheck = 0;
  const FINALIZE_INTERVAL_MS = 30 * 60 * 1000;

  while (state.enabled) {
    // ── Retencao de disco (mesma cadencia do finalize) ───────────────────────
    if (Date.now() - _lastFinalizeCheck > FINALIZE_INTERVAL_MS) {
      try { limparArtefatos(); }
      catch (e) { logger.warn('[retencao] ' + e.message.slice(0, 80)); }
    }

    // ── Finalizar rascunhos Hotmart ──────────────────────────────────────────
    if (Date.now() - _lastFinalizeCheck > FINALIZE_INTERVAL_MS) {
      _lastFinalizeCheck = Date.now();
      try {
        const { finalizeDrafts } = require('../agents/hotmartFinalizeAgent');
        setState({ currentStep: 'hotmart:finalize' });
        const r = await finalizeDrafts();
        if (r && r.error) logger.warn('[hotmart-finalize] ' + r.error);
        setState({ currentStep: null });
      } catch (e) {
        logger.warn('[hotmart-finalize] ' + e.message.slice(0, 100));
        setState({ currentStep: null });
      }
    }

    // ── Run affiliate pipeline once per day ──────────────────────────────────
    if (Date.now() - _lastAffiliateCheck > AFFILIATE_CHECK_INTERVAL_MS) {
      _lastAffiliateCheck = Date.now();
      try {
        const { runAffiliateAgent } = require('../agents/affiliateAgent');
        const { generateLandingPages } = require('../agents/landingPageAgent');
        const { buildBacklinks } = require('../agents/backlinkAgent');

        setState({ currentStep: 'affiliate:discover' });
        logger.info('[affiliate] Executando runAffiliateAgent...');
        await runAffiliateAgent().catch(e => logger.warn('[affiliate] runAffiliateAgent: ' + e.message));

        setState({ currentStep: 'affiliate:landing_pages' });
        logger.info('[affiliate] Gerando landing pages...');
        await generateLandingPages().catch(e => logger.warn('[affiliate] generateLandingPages: ' + e.message));

        setState({ currentStep: 'affiliate:backlinks' });
        logger.info('[affiliate] Construindo backlinks...');
        await buildBacklinks().catch(e => logger.warn('[affiliate] buildBacklinks: ' + e.message));

        setState({ currentStep: null });
        logger.info('[affiliate] Pipeline de afiliados concluído');
      } catch (e) {
        logger.warn('[affiliate] Pipeline error: ' + e.message);
        setState({ currentStep: null });
      }
    }

    // Publicar ebooks ready — drena TODA a fila antes de gerar novos
    // (sem pausa entre batches: 5 a 5 até zerar)
    let readyPublished = 0;
    do {
      readyPublished = await publishReadyEbooks().catch(e => {
        logger.error('publishReady erro: ' + e.message);
        return 0;
      });
    } while (readyPublished > 0 && state.enabled);

    if (state.paused) {
      setState({ currentStep: 'paused', nextRunAt: null });
      logger.info('⏸️  Agente pausado — aguardando retomada...');
      await sleep(30_000);
      continue;
    }

    try {
      setState({ lastRunAt: new Date().toISOString(), nextRunAt: null });
      await runOneCycle();
    } catch (err) {
      logger.error('Ciclo falhou: ' + err.message);
      setState({ lastError: err.message, currentStep: 'error' });
      // Backoff adaptativo por tipo de erro
      let esperaCota = null;
      try {
        const { esperaPorCota } = require('./agendaIa');
        esperaCota = esperaPorCota(err.message, require('./aiClient').loadState().degraded);
      } catch (e) { logger.warn('agenda de cota indisponivel: ' + e.message); }
      if (err.message && err.message.includes('PAID_PROVIDER_RECOVERED:')) {
        // Provider pago voltou -- reiniciar imediatamente (sem pausa de intervalo)
        logger.info('Provider pago recuperado -- reiniciando em 5s...');
        await sleep(5000);
        continue; // pula a pausa de intervalo e reinicia o ciclo imediatamente
      } else if (esperaCota !== null) {
        // Cota esgotada: agenda a volta para a proxima chance real de uma chave.
        const volta = new Date(Date.now() + esperaCota).toISOString();
        setState({ currentStep: 'aguardando-cota', nextRunAt: volta });
        logger.info(`⏳ Cota de IA esgotada — geracao retoma as ${new Date(volta).toLocaleTimeString('pt-BR')} (em ${Math.round(esperaCota / 60000)} min)`);
        await sleep(esperaCota);
        continue;
      } else if (getIntervalMs() === 0) {
        // Modo continuo: backoff curto (30s)
        await sleep(30000);
      } else {
        // Modo intervalo: backoff 5 min
        await sleep(5 * 60 * 1000);
      }
    }

    // Pausa mínima entre ciclos (cooldown de 5s para logs drenarem)
    // Se ainda há ebooks prontos (gerados durante o ciclo), pula a pausa longa
    const { getDb } = require('./database');
    const pendingReady = getDb().prepare("SELECT COUNT(*) as n FROM ebooks WHERE status='ready'").get().n;
    if (pendingReady > 0) {
      // Volta imediatamente ao topo para publicar os ebooks prontos
      logger.info(`📚 ${pendingReady} ebooks prontos — publicando sem pausa...`);
      await sleep(3000);
      continue;
    }
    const intervalMs = getIntervalMs();
    if (intervalMs > 0) {
      const nextRun = new Date(Date.now() + intervalMs).toISOString();
      setState({ currentStep: 'sleeping', nextRunAt: nextRun });
      logger.info(`💤 Próximo e-book: ${new Date(nextRun).toLocaleTimeString('pt-BR')} (em ${intervalMs / 60000} min)`);
      await sleep(intervalMs);
    } else {
      // Modo contínuo: cooldown mínimo de 5s e gera imediatamente
      setState({ currentStep: 'selecting', nextRunAt: null });
      logger.info('⚡ Modo contínuo — iniciando próximo ciclo em 5s...');
      await sleep(5_000);
    }
  }

  _running = false;
}

// ─── API pública ─────────────────────────────────────────────────────────────
function getStatus() {
  return {
    ...state,
    intervalMinutes:    getIntervalMs() / 60000,
    publishTo: {
      cakto:   shouldPublishTo('CAKTO'),
      hotmart: shouldPublishTo('HOTMART'),
      amazon:  process.env.AUTO_PUBLISH_AMAZON === 'true', // mostra intenção, não circuit
    },
    amazonCircuit: getAmazonCircuitStatus(), // null = ok, string = motivo do bloqueio
  };
}

function pause()  { setState({ paused: true  }); logger.info('⏸️  Agente pausado pelo usuário'); }
function resume() { setState({ paused: false }); logger.info('▶️  Agente retomado pelo usuário'); }

function stop() {
  state.enabled = false;
  if (_loopTimer) clearTimeout(_loopTimer);
  logger.info('🛑 Agente parado');
}

function triggerNow(topic = null) {
  // Dispara um ciclo imediatamente sem esperar o timer
  if (_loopTimer) { clearTimeout(_loopTimer); _loopTimer = null; }
  logger.info(`⚡ Ciclo forçado pelo usuário${topic ? `: "${topic}"` : ''}`);
  runOneCycle(topic).catch(e => logger.error('Ciclo forçado falhou:', e.message));
}

module.exports = { loop, getStatus, pause, resume, stop, triggerNow, amazonCircuitReset, amazonCircuitOpen, getAmazonCircuitStatus };
