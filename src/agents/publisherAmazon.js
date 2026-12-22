/**
 * publisherAmazon.js — Publica e-book no Amazon KDP via Puppeteer
 *
 * Features:
 *  - Auto step-up signin (KDP requires fresh auth for new-title creation)
 *  - Amazon a-button UI kit selectors
 *  - Screenshots at each step for debugging
 *  - Session refresh after successful signin
 */
const { erroIgnorado } = require('../utils/erroIgnorado');
let puppeteer; try { puppeteer = require('puppeteer'); } catch (_) { puppeteer = require('puppeteer-core'); }
const path = require('path');
const fs = require('fs');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Decisoes puras do cadastro (qual botao abre as categorias, que erro importa):
// a Amazon muda o rotulo dos botoes sem aviso, entao a regra fica testada.
const { melhorBotaoDeCategoria, errosQueImportam, precoDoMercado, royaltyPara, podeLogarSozinhoNoKdp } = require('./kdpRegras');

let log;
try {
  const { createLogger } = require('../core/logger');
  log = createLogger('amazon');
} catch(e) {
  log = { info: (...a) => console.log('[amazon]', ...a), warn: (...a) => console.warn('[amazon]', ...a), error: (...a) => console.error('[amazon]', ...a) };
}

/**
 * KDP só aceita JPEG/TIFF na capa de ebook Kindle (PNG é ignorado → livro sem capa).
 * Converte PNG -> JPEG no padrão KDP (1600x2560, 1.6:1, padding preto) via ffmpeg
 * (confiável no chromium/linux do VPS, diferente do canvas in-browser).
 * Prefere o _kdp.jpg já gerado pelo job em lote. Retorna o caminho do .jpg (ou original em falha).
 */
function convertCoverToJpeg(pngPath) {
  try {
    if (!pngPath || !fs.existsSync(pngPath)) return pngPath;
    if (/\.(jpe?g)$/i.test(pngPath)) return pngPath;
    const jpgPath = pngPath.replace(/\.[^.]+$/, '') + '_kdp.jpg';
    if (fs.existsSync(jpgPath) && fs.statSync(jpgPath).size > 0) return jpgPath;   // já convertida (job em lote)
    const { execFileSync } = require('child_process');
    const ff = process.env.FFMPEG_PATH || 'ffmpeg';
    execFileSync(ff, ['-y', '-loglevel', 'error', '-i', pngPath,
      '-vf', 'scale=1600:2560:force_original_aspect_ratio=decrease,pad=1600:2560:(ow-iw)/2:(oh-ih)/2:black',
      '-q:v', '2', jpgPath], { timeout: 30000 });
    if (fs.existsSync(jpgPath) && fs.statSync(jpgPath).size > 0) {
      log.info('Capa convertida PNG->JPEG (ffmpeg, KDP 1600x2560): ' + path.basename(jpgPath));
      return jpgPath;
    }
    return pngPath;
  } catch (e) {
    log.warn('convertCoverToJpeg falhou (' + e.message.slice(0, 60) + ') — usando PNG');
    return pngPath;
  }
}

const BASE_URL        = 'https://kdp.amazon.com';
const BOOKSHELF_URL   = 'https://kdp.amazon.com/pt_BR/bookshelf';
// KDP locale-agnostic URLs (try pt_BR first, fall back to en_US)
const NEW_TITLE_URLS  = [
  'https://kdp.amazon.com/en_US/title-setup/kindle/new',
  'https://kdp.amazon.com/pt_BR/title-setup/kindle/new',
];
const { resolveSessionFile } = require('../core/sessionPath');
const SESSION_FILE    = resolveSessionFile('amazon', 'AMAZON_SESSION_FILE');
const SCREENSHOTS_DIR = process.env.SCREENSHOTS_DIR   || '/app/data/landing_screenshots';
const LOGS_DIR        = '/app/data/logs';
const AUTHOR_NAME     = process.env.KDP_AUTHOR_NAME || process.env.AUTHOR_NAME || 'GENIA Publishing';
const KDP_EMAIL       = process.env.KDP_EMAIL    || '';
const KDP_PUBLISHER   = process.env.KDP_PUBLISHER || 'Veloxis Editorial';
const KDP_PASSWORD    = process.env.KDP_PASSWORD || '';
const DEFAULT_PRICE   = parseFloat(process.env.EBOOK_PRICE || '4.99');
const OTP_FILE        = '/app/data/amazon_otp.txt';

// ── Shadow-DOM-piercing file-input finder (CDP) ───────────────────────────────
// KDP renders the manuscript/cover upload <input type=file> inside web-component
// shadow roots. CDP's DOM.querySelector does NOT cross shadow boundaries, so we
// fetch the full tree with pierce:true and walk shadowRoots + iframe contentDocs.
async function findFileInputsPierced(client) {
  let doc;
  try {
    doc = await client.send('DOM.getDocument', { depth: -1, pierce: true });
  } catch {
    return [];
  }
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (node.nodeName === 'INPUT') {
      const a = node.attributes || [];
      const attrs = {};
      for (let i = 0; i < a.length; i += 2) attrs[a[i]] = a[i + 1];
      if ((attrs.type || '').toLowerCase() === 'file') {
        out.push({ nodeId: node.nodeId, attrs });
      }
    }
    (node.children || []).forEach(walk);
    (node.shadowRoots || []).forEach(walk);
    if (node.contentDocument) walk(node.contentDocument);
  };
  walk(doc.root);
  return out;
}

// ── Amazon auth-challenge URL detection ───────────────────────────────────────
function isAuthUrl(url) {
  const authPatterns = [
    'signin', 'ap/signin', '/ap/cvf', 'ap/mfa', 'ap/oa',
    'forgotpassword', 'reverification', 'ap/challenge',
    'signin/identifier', 'account/login',
  ];
  return authPatterns.some(p => url.includes(p));
}

// ── OTP wait (polls OTP_FILE for up to maxMs) ─────────────────────────────────
async function waitForOtp(page, maxMs = 900_000) {
  // Step 0: If we're on the OTP-delivery-choice page (no input yet), click "Send OTP" button first
  try {
    const sendBtnPos = await page.evaluate(() => {
      // Look for "Envie a senha de uso único" or similar send buttons on the pre-OTP page
      const texts = ['envie a senha de uso único', 'send one-time password', 'send otp', 'enviar código', 'enviar senha', 'continue'];
      const all = Array.from(document.querySelectorAll('input[type="submit"], button[type="submit"], .a-button-primary input, .a-button-primary button, a-button'));
      for (const el of all) {
        const t = (el.value || el.textContent || '').toLowerCase().trim();
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && texts.some(tx => t.includes(tx))) {
          return { x: r.left + r.width/2, y: r.top + r.height/2, t: t.slice(0,50) };
        }
      }
      // Also check if there's a submit button on a page with radio buttons (delivery choice page)
      const radios = document.querySelectorAll('input[type="radio"]');
      if (radios.length > 0) {
        const submitBtn = document.querySelector('input[type="submit"], button[type="submit"]');
        if (submitBtn) {
          const r = submitBtn.getBoundingClientRect();
          if (r.width > 0) return { x: r.left + r.width/2, y: r.top + r.height/2, t: (submitBtn.value || submitBtn.textContent || 'submit').slice(0,50) };
        }
      }
      return null;
    });
    if (sendBtnPos) {
      log.info('OTP: clicando "' + sendBtnPos.t + '" para enviar código via WhatsApp/SMS...');
      await page.mouse.click(sendBtnPos.x, sendBtnPos.y);
      await sleep(4000);
      await screenshot(page, 'otp_sent');
      log.info('OTP: código enviado para o telefone. URL: ' + page.url().slice(0, 80));
    }
  } catch(e) { log.warn('OTP send-button step: ' + e.message.slice(0, 60)); }

  // Write WAITING flag
  try {
    fs.mkdirSync(path.dirname(OTP_FILE), { recursive: true });
    fs.writeFileSync(OTP_FILE, 'WAITING');
  } catch (erro) { erroIgnorado('agents/publisherAmazon.js:waitForOtp', erro); }
  log.info(`⏳ Amazon pedindo código OTP — aguardando até ${maxMs/60000} min`);
  log.info(`   Envie o código via: curl -X POST http://localhost:3100/api/amazon-otp -H "Content-Type: application/json" -d '{"code":"XXXXXX"}'`);
  log.info(`   Ou escreva no arquivo: echo XXXXXX > /app/data/amazon_otp.txt`);

  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    await sleep(3000);
    try {
      const txt = fs.readFileSync(OTP_FILE, 'utf8').trim();
      if (/^\d{4,8}$/.test(txt)) {
        log.info('✅ Código OTP recebido: ' + txt);
        fs.writeFileSync(OTP_FILE, 'USED:' + txt); // mark used

        // Find OTP/CVF input on current page and type code
        const otpInput = await page.$(
          'input[name="otpCode"], input[id*="otp" i], input[id*="cvf" i], input[id*="code" i], input[name="code"], input[type="number"]'
        ).catch(() => null);
        if (otpInput) {
          await otpInput.click({ clickCount: 3 });
          await sleep(200);
          await otpInput.type(txt, { delay: 50 });
          await sleep(500);
          await screenshot(page, 'otp_filled');
          // Mark "Don't require OTP on this browser" to avoid 2FA on future logins
          try {
            await page.evaluate(() => {
              const cb = document.querySelector('input[name="rememberDevice"], input[id*="remember" i], input[type="checkbox"]');
              if (cb && !cb.checked) cb.click();
            });
          } catch (erro) { erroIgnorado('agents/publisherAmazon.js:waitForOtp', erro); }
          // Submit
          await page.evaluate(() => {
            const btn = document.querySelector('input[type="submit"], button[type="submit"], .a-button-primary input');
            if (btn) btn.click();
          });
          await sleep(6000);
          await screenshot(page, 'otp_submitted');
          return txt;
        } else {
          log.warn('OTP input não encontrado na página após receber código');
          await screenshot(page, 'otp_no_input');
        }
        return txt;
      }
    } catch (erro) { erroIgnorado('agents/publisherAmazon.js:waitForOtp', erro); }
  }
  log.warn('Timeout aguardando OTP (5 min)');
  return null;
}

// ── Session ──────────────────────────────────────────────────────────────────
function loadSession() {
  try {
    if (!fs.existsSync(SESSION_FILE)) return null;
    return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
  } catch(e) { log.warn('Erro sessão Amazon: '+e.message); return null; }
}

async function saveSession(page) {
  try {
    const cookies = await page.cookies();
    const session = loadSession() || {};
    session.cookies = cookies;
    session.savedAt = Date.now();
    session.savedAtHuman = new Date().toLocaleString('pt-BR');
    session.lastRenewed = new Date().toISOString();
    fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));
    log.info('Sessão Amazon atualizada (' + cookies.length + ' cookies)');
  } catch(e) { log.warn('Erro ao salvar sessão: ' + e.message); }
}

// ── Screenshot helper ─────────────────────────────────────────────────────────
async function screenshot(page, label) {
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const f = path.join(LOGS_DIR, 'amazon_' + label + '.png');
    // Race against 12s timeout to prevent page.screenshot() from hanging indefinitely
    await Promise.race([
      page.screenshot({ path: f, fullPage: false }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('screenshot timeout')), 12000)),
    ]);
    log.info('Screenshot: ' + f);
  } catch (erro) { erroIgnorado('agents/publisherAmazon.js:screenshot', erro); }
}

// ── Signin helper ─────────────────────────────────────────────────────────────
async function doSignin(page) {
  // Login automatico DESLIGADO por padrao (ver kdpRegras.podeLogarSozinhoNoKdp):
  // o .env guardava a conta antiga e o robo trocava de conta sozinho.
  if (!podeLogarSozinhoNoKdp(process.env)) {
    log.warn('KDP pede login — o robo nao entra sozinho (conta e senha sao do dono). Faca login no Chrome de automacao e rode de novo.');
    await screenshot(page, 'signin_precisa_humano').catch(() => {});
    return false;
  }
  if (!KDP_EMAIL || !KDP_PASSWORD) {
    log.warn('Sem credenciais KDP (KDP_EMAIL/KDP_PASSWORD não configurados)');
    return false;
  }
  log.info('Fazendo login no KDP com ' + KDP_EMAIL);

  // Check if we're on a signin page
  const url = page.url();
  if (!url.includes('signin') && !url.includes('ap/signin') && !url.includes('/auth')) {
    log.info('Não está na página de signin, pulando');
    return true;
  }

  await screenshot(page, 'signin_before');

  // Detect if page shows a different account and click "Trocar contas" to switch
  try {
    const pageInfo = await page.evaluate((kdpEmail) => {
      // Check what account/email is shown on the page
      const shownEmail = (document.querySelector('.ap_customer_name + *, .displayEmail, [class*="email" i]') || {}).textContent || '';
      // Look for "Trocar contas" or "Change account" link
      const allLinks = Array.from(document.querySelectorAll('a, button, span[role="link"]'));
      const switchEl = allLinks.find(el => {
        const t = (el.textContent || '').toLowerCase().trim();
        return t.includes('trocar conta') || t.includes('change account') || t.includes('mudar conta');
      });
      const switchPos = switchEl ? (() => {
        const r = switchEl.getBoundingClientRect();
        return r.width > 0 ? { x: r.left + r.width/2, y: r.top + r.height/2 } : null;
      })() : null;
      return { shownEmail: shownEmail.trim().slice(0, 80), switchPos };
    }, KDP_EMAIL);

    if (pageInfo.shownEmail) log.info('Conta na página: "' + pageInfo.shownEmail + '" (KDP_EMAIL: ' + KDP_EMAIL + ')');

    // Only switch accounts if a DIFFERENT email is shown — skip if email is hidden (step-up auth)
    // Step-up auth pages hide the email in a hidden input — shownEmail will be empty there
    const wrongAccount = pageInfo.shownEmail && !pageInfo.shownEmail.includes(KDP_EMAIL);
    if (pageInfo.switchPos && wrongAccount) {
      log.info('Trocar contas link encontrado (email=' + (pageInfo.shownEmail||'?') + ') — clicando...');
      await page.mouse.click(pageInfo.switchPos.x, pageInfo.switchPos.y);
      // Wait for page to fully load after account switch (loading spinner needs time)
      await sleep(2000);
      try { await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 12000 }); } catch(e) { erroIgnorado('agents/publisherAmazon.js:doSignin', e); }
      await sleep(3000);
      await screenshot(page, 'signin_after_switch');
      // After "Trocar contas" we may land on an ACCOUNT SELECTION page showing current accounts.
      // Need to click "Adicionar contas" (+ button) to get to the email signin form.
      const adicionarPos = await page.evaluate(() => {
        // Only look at near-leaf elements (likely buttons/links) — avoid script-containing containers
        const all = Array.from(document.querySelectorAll('a, button, input[type="submit"], input[type="button"], span, div, p'))
          .filter(e => {
            const t = (e.textContent || '').trim();
            const r = e.getBoundingClientRect();
            // Must be visible, short text (not script), no JS-looking content
            return r.width > 0 && r.height > 0 && r.height < 80 &&
                   t.length > 3 && t.length < 120 &&
                   !t.includes('{') && !t.includes('function ') && !t.includes('var ') &&
                   e.children.length <= 3; // near-leaf node only
          });
        const targets = ['adicionar conta', 'add account', 'use another', 'sign in with a different', 'mudar de conta', 'switch account', 'trocar conta'];
        const el = all.find(e => {
          const t = (e.textContent || '').toLowerCase().trim();
          return targets.some(tgt => t.includes(tgt));
        });
        if (el) {
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width/2, y: r.top + r.height/2, text: (el.textContent||'').trim().slice(0,60) };
        }
        // Debug: log visible elements
        const visible = all.slice(0, 15).map(e => (e.textContent||'').trim().slice(0, 30));
        return { notFound: true, visible };
      }).catch(() => null);
      if (adicionarPos && !adicionarPos.notFound) {
        log.info('Página de seleção de conta — clicando "' + adicionarPos.text + '"...');
      } else if (adicionarPos && adicionarPos.notFound) {
        log.info('Adicionar conta btn not found. Visible: ' + JSON.stringify(adicionarPos.visible));
      }
      if (adicionarPos && !adicionarPos.notFound) {
        await page.mouse.click(adicionarPos.x, adicionarPos.y);
        await sleep(2000);
        try { await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }); } catch(e) { erroIgnorado('agents/publisherAmazon.js:doSignin', e); }
        await sleep(2000);
        await screenshot(page, 'signin_after_add_account');
      }
    }
  } catch(e) { log.warn('Switch account check: ' + e.message); }

  // Email step
  try {
    // Use coordinates-based click to avoid "not clickable" element handle issues
    const emailPos = await page.evaluate(() => {
      const sel = ['input[type="email"]', 'input[name="email"]', '#ap_email', 'input[id*="email"]'];
      for (const s of sel) {
        const el = document.querySelector(s);
        if (el) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { x: r.left + r.width/2, y: r.top + r.height/2 };
        }
      }
      return null;
    });
    if (emailPos) {
      await page.mouse.click(emailPos.x, emailPos.y, { clickCount: 3 });
      await sleep(200);
      await page.keyboard.type(KDP_EMAIL, { delay: 30 });
      await sleep(400);
      // Click "Continuar" / "Continue" button
      const contPos = await page.evaluate(() => {
        const sel = ['#continue', 'input[id="continue"]', 'input[type="submit"]', 'button[type="submit"]'];
        for (const s of sel) {
          const el = document.querySelector(s);
          if (el) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return { x: r.left + r.width/2, y: r.top + r.height/2 };
          }
        }
        return null;
      });
      if (contPos) { await page.mouse.click(contPos.x, contPos.y); await sleep(3000); }
      else { log.warn('Email continue button not found'); }
    } else { log.warn('Email input not found on signin page — skipping email step (password-only page)'); }
  } catch(e) { log.warn('Email step error: ' + e.message); }

  await screenshot(page, 'signin_after_email');

  // Password step
  try {
    const passPos = await page.evaluate(() => {
      const sel = ['input[type="password"]', 'input[name="password"]', '#ap_password', 'input[id*="password"]'];
      for (const s of sel) {
        const el = document.querySelector(s);
        if (el) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { x: r.left + r.width/2, y: r.top + r.height/2 };
        }
      }
      return null;
    });
    if (passPos) {
      await page.mouse.click(passPos.x, passPos.y, { clickCount: 3 });
      await sleep(200);
      await page.keyboard.type(KDP_PASSWORD, { delay: 30 });
      await sleep(400);
      const signInPos = await page.evaluate(() => {
        const sel = ['#signInSubmit', 'input[id="signInSubmit"]', 'input[type="submit"]', 'button[type="submit"]'];
        for (const s of sel) {
          const el = document.querySelector(s);
          if (el) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return { x: r.left + r.width/2, y: r.top + r.height/2 };
          }
        }
        return null;
      });
      if (signInPos) {
        await page.mouse.click(signInPos.x, signInPos.y);
        // Wait for navigation after password submit — sleep(6000) is unreliable:
        // if redirect takes >6s, page.url() still returns the signin URL causing OTP false positive
        try {
          await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 });
        } catch(navErr) {
          log.warn('Password submit navigation timeout: ' + navErr.message.slice(0, 60));
          await sleep(3000);
        }
      } else { log.warn('Password submit button not found'); }
    } else { log.warn('Password input not found'); }
  } catch(e) { log.warn('Password step error: ' + e.message); }

  await screenshot(page, 'signin_after_password');

  // Check for OTP / MFA / CVF challenge
  const postPasswordUrl = page.url();

  // If we successfully landed on a KDP page after password, login succeeded — no OTP needed
  // This avoids false positives where KDP form fields match the OTP input selectors
  const onKdpPage = !isAuthUrl(postPasswordUrl) && postPasswordUrl.includes('kdp.amazon.com');
  if (onKdpPage) {
    log.info('Signin resultado: OK — já na página KDP após password: ' + postPasswordUrl.slice(0, 80));
    await saveSession(page);
    return true;
  }

  // Only check for OTP if still on auth domain — removed broad selectors (id*="code", name="code")
  // that falsely match KDP form fields (promo codes, ISBNs, edition fields, etc.)
  const hasChallengeInput = await page.$(
    'input[name="otpCode"], input[id*="otp" i], input[id*="mfa" i], input[id*="cvf" i]'
  ).catch(() => null);

  if (hasChallengeInput || isAuthUrl(postPasswordUrl)) {
    log.info('Amazon OTP/CVF challenge — aguardando código. URL: ' + postPasswordUrl.slice(0, 80));
    await screenshot(page, 'otp_challenge');
    const code = await waitForOtp(page);
    if (!code) {
      log.warn('OTP não recebido em tempo hábil');
      return false;
    }
    // After OTP, wait for navigation to non-auth page
    await sleep(3000);
    const postOtpUrl = page.url();
    if (isAuthUrl(postOtpUrl)) {
      log.warn('Ainda em auth após OTP: ' + postOtpUrl.slice(0, 80));
      return false;
    }
    log.info('OTP aceito! URL: ' + postOtpUrl.slice(0, 80));
    await saveSession(page);
    return true;
  }

  // Check if we're now logged in
  const finalUrl = page.url();
  const isSignedIn = !isAuthUrl(finalUrl);
  log.info('Signin resultado: ' + (isSignedIn ? 'OK' : 'FALHOU') + ' url=' + finalUrl.slice(0, 80));

  if (isSignedIn) {
    await saveSession(page);
  }
  return isSignedIn;
}

// ── Click Amazon-style button by text ─────────────────────────────────────────
// Puppeteer-native click (ElementHandle.click()) dispatches real CDP mouse events
// with isTrusted=true. KDP's React form requires isTrusted events — programmatic
// element.click() in page.evaluate() is isTrusted=false and gets ignored.
async function clickKdpButton(page, texts, timeout = 20000) {
  const arr = Array.isArray(texts) ? texts : [texts];
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    // ── Strategy A: Puppeteer native click (isTrusted=true, works with React) ──
    // Try .a-button-primary containers with matching text
    try {
      const containers = await page.$$('.a-button-primary');
      for (const container of containers) {
        const cText = await container.evaluate(el => (el.textContent || '').toLowerCase().trim()).catch(() => '');
        const matches = arr.some(t => cText.includes(t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')));
        if (!matches) continue;
        // Prefer inner clickable element (input/anchor/button)
        const inner = await container.$('input.a-button-input, a.a-button-anchor, button').catch(() => null);
        const target = inner || container;
        const box = await target.boundingBox().catch(() => null);
        if (box && box.width > 0 && box.height > 0) {
          await target.click();
          log.info('KDP button clicked (native-A): "' + cText.slice(0, 40) + '"');
          return true;
        }
      }
    } catch(e) { erroIgnorado('agents/publisherAmazon.js:clickKdpButton', e); /* fall through */ }

    // ── Strategy B: Puppeteer native click on button/input/anchor by text ──
    try {
      const handles = await page.$$('button, input[type="submit"], input.a-button-input, a.a-button-anchor');
      for (const h of handles) {
        const info = await h.evaluate((el, arr) => {
          const t = (el.textContent || el.value || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
          const r = el.getBoundingClientRect();
          return { t, ok: arr.some(x => t === x.toLowerCase() || t.includes(x.toLowerCase())), vis: r.width > 0 && r.height > 0 };
        }, arr).catch(() => ({ ok: false, vis: false }));
        if (info.ok && info.vis) {
          await h.click();
          log.info('KDP button clicked (native-B): "' + info.t.slice(0, 40) + '"');
          return true;
        }
      }
    } catch(e) { erroIgnorado('agents/publisherAmazon.js:clickKdpButton', e); /* fall through */ }

    // ── Strategy C: JS click fallback (isTrusted=false — last resort) ──
    const result = await page.evaluate((arr) => {
      // 1. .a-button-primary container
      const primaryContainer = document.querySelector('.a-button-primary, .a-button-submit');
      if (primaryContainer) {
        const inner = primaryContainer.querySelector('input.a-button-input, a.a-button-anchor, button, input[type="submit"]');
        if (inner) {
          const r = inner.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) { inner.click(); return 'js-primary'; }
        }
      }
      // 2. Button-like by text
      for (const text of arr) {
        const tl = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
        for (const el of Array.from(document.querySelectorAll('button, input[type="submit"], input.a-button-input, a.a-button-anchor'))) {
          const et = (el.textContent || el.value || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && (et === tl || et.includes(tl))) { el.click(); return et.slice(0, 40); }
        }
        // span leaf nodes
        for (const el of Array.from(document.querySelectorAll('span.a-button-text, span'))) {
          if (el.children.length > 0) continue;
          const et = (el.textContent || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.height < 80 && et.includes(tl)) { el.click(); return et.slice(0, 40); }
        }
      }
      return null;
    }, arr);

    if (result) {
      log.info('KDP button clicked (js-C): "' + result + '"');
      return true;
    }
    await sleep(600);
  }

  // Debug: dump visible buttons
  const visible = await page.evaluate(() =>
    Array.from(document.querySelectorAll('button, input[type="submit"], .a-button-text'))
      .filter(e => e.getBoundingClientRect().width > 0)
      .map(e => (e.textContent || e.value || '').trim().slice(0, 40))
      .filter(Boolean)
  ).catch(() => []);
  log.warn('KDP button not found. Texts: ' + arr.join(', ') + '. Visible: ' + visible.join(' | '));
  return false;
}

// ── Fill field helper ─────────────────────────────────────────────────────────
async function fillField(page, selectors, value) {
  const arr = Array.isArray(selectors) ? selectors : [selectors];
  for (const sel of arr) {
    try {
      const el = await page.$(sel);
      if (el) {
        await el.click({ clickCount: 3 });
        await sleep(100);
        await el.type(String(value), { delay: 20 });
        return true;
      }
    } catch (erro) { erroIgnorado('agents/publisherAmazon.js:fillField', erro); }
  }
  return false;
}

// ── Fill description (CKEditor / contenteditable / textarea) ─────────────────
// NOTE: Never use body.type(longText, {delay:10}) on CKEditor iframes —
// a 4000-char description takes ~40s and causes the CKEditor iframe to refresh
// mid-typing, leaving Puppeteer with a detached-frame error that breaks all
// subsequent page.evaluate() and page.$$() calls.
// Fix: use CKEditor JS API (setData) or execCommand (instantaneous, no frame issues).
async function fillDescription(page, text) {
  const desc = String(text).slice(0, 4000);

  // Attempt 1: CKEditor JS API — set content directly via CKEDITOR.instances
  try {
    const set = await page.evaluate((t) => {
      const ck = window.CKEDITOR || window.ckeditor;
      if (!ck || !ck.instances) return false;
      const keys = Object.keys(ck.instances);
      if (keys.length === 0) return false;
      ck.instances[keys[0]].setData('<p>' + t.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</p>');
      return 'ckeditor-api:' + keys[0];
    }, desc).catch(() => false);
    if (set) { log.info('Description via ' + set); return true; }
  } catch (erro) { erroIgnorado('agents/publisherAmazon.js:fillDescription', erro); }

  // Attempt 2: CKEditor iframe body via execCommand (instantaneous, no slow typing)
  try {
    const frames = page.frames();
    for (const frame of frames) {
      let alive = false;
      try { await frame.evaluate(() => true); alive = true; } catch (erro) { erroIgnorado('agents/publisherAmazon.js:fillDescription', erro); }
      if (!alive) continue;
      try {
        const body = await frame.$('body[contenteditable="true"]');
        if (body) {
          await body.click({ clickCount: 3 });
          await sleep(150);
          await frame.evaluate((t) => {
            document.execCommand('selectAll', false, null);
            document.execCommand('insertText', false, t);
          }, desc);
          await sleep(300);
          log.info('Description via CKEditor iframe (execCommand)');
          return true;
        }
      } catch (erro) { erroIgnorado('agents/publisherAmazon.js:fillDescription', erro); }
    }
  } catch (erro) { erroIgnorado('agents/publisherAmazon.js:fillDescription', erro); }

  // Attempt 3: contenteditable div on main page
  try {
    const ce = await page.$('[contenteditable="true"]');
    if (ce) {
      await ce.click({ clickCount: 3 });
      await sleep(150);
      await page.evaluate((t) => {
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, t);
      }, desc);
      await sleep(200);
      log.info('Description via contenteditable (execCommand)');
      return true;
    }
  } catch (erro) { erroIgnorado('agents/publisherAmazon.js:fillDescription', erro); }

  // Attempt 4: textarea (React-compatible native value setter)
  const filled = await fillField(page, [
    'textarea[id*="description" i]',
    'textarea[name*="description" i]',
    'textarea[placeholder*="descrição" i]',
    'textarea[placeholder*="description" i]',
    'textarea',
  ], desc);
  if (filled) { log.info('Description via textarea'); return true; }

  log.warn('Description field not found');
  return false;
}

// ── Wait for URL change ───────────────────────────────────────────────────────
async function waitForUrlChange(page, fromUrl, maxMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    await sleep(1000);
    if (page.url() !== fromUrl) return true;
  }
  return false;
}

// ── Main publisher ────────────────────────────────────────────────────────────
async function publishToAmazon(ebook) {
  log.info('Amazon KDP: publicando "' + ebook.title + '"');

  // Modo REMOTO: conecta a um Chrome já logado (ex.: porta 9223, IP residencial) e
  // pula login/OTP — usado para publicar KDP sem o inferno de OTP da VPS (datacenter IP).
  const USE_REMOTE = !!process.env.KDP_BROWSER_URL;
  const session = USE_REMOTE ? { cookies: [] } : (loadSession() || { cookies: [] });
  if (!USE_REMOTE && (!KDP_EMAIL || !KDP_PASSWORD)) {
    log.warn('KDP_EMAIL/KDP_PASSWORD não configurados');
    return { success: false, error: 'Credenciais KDP não configuradas', platform: 'amazon' };
  }

  const browser = USE_REMOTE
    ? await puppeteer.connect({ browserURL: process.env.KDP_BROWSER_URL, defaultViewport: null })
    : await puppeteer.launch({
        headless: true,
        args: [
          '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
          '--lang=pt-BR', '--disable-blink-features=AutomationControlled',
        ],
        defaultViewport: { width: 1366, height: 900 },
      });

  const page = await browser.newPage();
  if (!USE_REMOTE) {
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
  }
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8' }).catch(() => {});

  try {
    let currentUrl;
    if (USE_REMOTE) {
      // Chrome remoto já logado — pula injeção de sessão e login (evita OTP)
      await page.goto(BOOKSHELF_URL, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
      await sleep(2500);
      currentUrl = page.url();
      if (isAuthUrl(currentUrl)) {
        await browser.disconnect();
        return { success: false, error: 'Chrome remoto (9223) não está logado no KDP', platform: 'amazon' };
      }
      log.info('9223: sessão KDP válida: ' + currentUrl.slice(0, 60));
    } else {
      // ── Inject session ────────────────────────────────────────────────────────
      log.info('Injetando sessão Amazon...');
      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
      await sleep(1000);

      for (const cookie of (session.cookies || [])) {
        try {
          const c = { ...cookie };
          // Ensure correct domain for amazon.com
          if (!c.domain) c.domain = '.amazon.com';
          if (c.domain === '.amazon.com.br') c.domain = '.amazon.com';
          await page.setCookie(c);
        } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); }
      }

      // ── Verify session ────────────────────────────────────────────────────────
      await page.goto(BOOKSHELF_URL, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
      await sleep(3000);
      currentUrl = page.url();

      if (currentUrl.includes('signin') || currentUrl.includes('ap/signin')) {
        log.warn('Sessão expirada no bookshelf — tentando login...');
        const ok = await doSignin(page);
        if (!ok) {
          await browser.close();
          return { success: false, error: 'Sessão expirada e login falhou', platform: 'amazon' };
        }
        await page.goto(BOOKSHELF_URL, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
        await sleep(2000);
      }
      log.info('Sessão Amazon válida: ' + page.url().slice(0, 60));
    }

    // ── Navigate to new title ────────────────────────────────────────────────
    // Try known direct URLs first; if all 404, click "Create" from bookshelf
    let navigatedToTitle = false;
    for (const url of NEW_TITLE_URLS) {
      await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
      await sleep(3000);
      const u = page.url();
      if (!u.includes('/404') && !isAuthUrl(u)) {
        log.info('New title URL OK: ' + u.slice(0, 80));
        navigatedToTitle = true;
        break;
      }
      log.warn('New title URL returned 404/auth: ' + u.slice(0, 60));
    }
    if (!navigatedToTitle) {
      // Fall back: go to bookshelf and click "Create new Kindle eBook" button
      log.info('Direct URL failed — navigating via bookshelf create button...');
      await page.goto(BOOKSHELF_URL, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
      await sleep(3000);
      const clicked = await page.evaluate(() => {
        const keywords = ['criar novo título kindle', 'create a new kindle', 'kindle ebook', 'criar ebook', 'novo título', 'new title', 'criar novo', 'create new'];
        const els = Array.from(document.querySelectorAll('a, button, input[type="submit"], span[role="button"]'));
        for (const kw of keywords) {
          const el = els.find(e => {
            const t = (e.textContent || e.value || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
            const r = e.getBoundingClientRect();
            return r.width > 0 && t.includes(kw.normalize('NFD').replace(/[̀-ͯ]/g, ''));
          });
          if (el) { el.click(); return (el.textContent || el.value || '').trim().slice(0, 60); }
        }
        // last resort: any button/link with href containing title-setup
        const link = document.querySelector('a[href*="title-setup"]');
        if (link) { link.click(); return link.href; }
        return null;
      });
      if (clicked) {
        log.info('Bookshelf create btn clicked: ' + clicked);
        await sleep(4000);
        try { await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }); } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); }
        await sleep(2000);
      } else {
        log.warn('Create button not found on bookshelf — dumping page buttons for debug');
        const btns = await page.evaluate(() =>
          Array.from(document.querySelectorAll('a, button')).filter(e => e.getBoundingClientRect().width > 0).map(e => (e.textContent || e.href || '').trim().slice(0, 50)).filter(Boolean).slice(0, 30)
        ).catch(() => []);
        log.warn('Visible btns: ' + btns.join(' | '));
        await screenshot(page, 'bookshelf_no_create_btn');
      }
    }
    currentUrl = page.url();

    // Handle step-up auth if redirected to signin, CVF, OTP, or reverification
    if (isAuthUrl(currentUrl)) {
      log.info('Step-up auth necessário para criar título. URL: ' + currentUrl.slice(0, 80));
      // Check for OTP/CVF input immediately
      const hasCvfInput = await page.$(
        'input[name="otpCode"], input[id*="otp" i], input[id*="cvf" i], input[id*="code" i], input[name="code"]'
      ).catch(() => null);
      if (hasCvfInput || currentUrl.includes('/ap/cvf') || currentUrl.includes('reverification')) {
        log.info('CVF/OTP challenge direto — aguardando código do usuário...');
        await screenshot(page, 'stepup_cvf');

        // Se for página de redefinição — selecionar SMS (mais confiável que email) e enviar código
        try {
          // Tentar clicar no radio do telefone/SMS (segundo radio button)
          const radios = await page.$$('input[type="radio"]');
          if (radios.length >= 2) {
            log.info('Selecionando opção SMS (telefone) para receber código...');
            await radios[1].click();
            await sleep(1000);
          }
          // Clicar no botão de envio
          const sendBtn = await page.$('input[type="submit"], button[type="submit"], .a-button-input, input.a-button-input');
          if (sendBtn) {
            log.info('Clicando botão "Envie a senha de uso único" via SMS...');
            await sendBtn.click();
            await sleep(3000);
            await screenshot(page, 'stepup_after_send');
            log.info('Código SMS enviado para +5519*****8899 — aguardando usuário fornecer o código');
          } else {
            log.warn('Botão de envio não encontrado — aguardando código mesmo assim');
          }
        } catch (btnErr) {
          log.warn('Não foi possível clicar botão de envio: ' + btnErr.message);
        }

        const code = await waitForOtp(page);
        if (!code) {
          await browser.close();
          return { success: false, error: 'CVF/OTP timeout — envie código via /api/amazon-otp', platform: 'amazon' };
        }
        await sleep(4000);
        currentUrl = page.url();
        if (isAuthUrl(currentUrl)) {
          // Try full signin
          const ok = await doSignin(page);
          if (!ok) {
            await browser.close();
            return { success: false, error: 'Step-up auth falhou após OTP', platform: 'amazon' };
          }
        }
      } else {
        // Normal signin page
        const ok = await doSignin(page);
        if (!ok) {
          await screenshot(page, 'signin_failed');
          await browser.close();
          return { success: false, error: 'Step-up auth falhou (CVF/OTP — envie código via /api/amazon-otp)', platform: 'amazon' };
        }
      }
      // Navigate back to new title after signin
      for (const url of NEW_TITLE_URLS) {
        await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
        await sleep(3000);
        currentUrl = page.url();
        if (!currentUrl.includes('/404') && !isAuthUrl(currentUrl)) break;
      }
      if (isAuthUrl(currentUrl)) {
        log.warn('Ainda em auth após signin: ' + currentUrl.slice(0, 80));
        await screenshot(page, 'still_signin');
        await browser.close();
        return { success: false, error: 'Amazon auth persistente — envie código via /api/amazon-otp', platform: 'amazon' };
      }
    }
    log.info('Etapa 1 URL: ' + currentUrl.slice(0, 80));
    await screenshot(page, 'step1_start');

    // ── STEP 0: Handle /create type-selection page ───────────────────────────
    // When direct new-title URLs return 404, KDP bookshelf "Create" button leads to /create
    // which is a type-selection page (Criar eBook / Criar livro com capa comum / etc).
    // We need to click "Criar eBook" to navigate to the actual details form.
    if (currentUrl.includes('/create') && !currentUrl.includes('title-setup')) {
      log.info('Tipo-seleção (/create) detectado — clicando Criar eBook...');
      const typeClicked = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, input[type="submit"], .a-button-primary, a.a-button-anchor, span.a-button-text'));
        const btn = btns.find(e => {
          const t = (e.textContent || e.value || '').trim().toLowerCase();
          const r = e.getBoundingClientRect();
          return r.width > 0 && (t === 'criar ebook' || t === 'criar e-book' || t.includes('ebook') || t.includes('e-book'));
        });
        if (btn) { btn.click(); return (btn.textContent || btn.value || '').trim().slice(0,40); }
        // Fallback: first .a-button-primary is "Criar eBook"
        const firstBtn = document.querySelector('.a-button-primary .a-button-text, .a-button-primary input');
        if (firstBtn) { firstBtn.click(); return (firstBtn.textContent || firstBtn.value || '').slice(0,40); }
        return null;
      });
      log.info('Tipo-seleção clicado: ' + typeClicked);
      await sleep(3000);
      try { await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }); } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); }
      await sleep(3000);
      currentUrl = page.url();
      log.info('Após tipo-seleção URL: ' + currentUrl.slice(0, 80));
      await screenshot(page, 'step1_after_type_select');

      // Step-up auth can happen after type-selection — handle it
      if (isAuthUrl(currentUrl)) {
        log.info('Step-up auth após type-selection: ' + currentUrl.slice(0, 80));
        let ok;
        if (USE_REMOTE) {
          // Chrome do usuário: ELE completa o login (senha/OTP) na janela visível.
          // Só esperamos a tela de auth sair (até 10 min).
          log.info('⏳ MODO REMOTO: aguardando VOCÊ completar o login na janela do Chrome (até 10 min)...');
          const dl = Date.now() + 600000;
          ok = false;
          while (Date.now() < dl) { await sleep(3000); if (!isAuthUrl(page.url())) { ok = true; break; } }
          if (ok) log.info('✅ Login completado — retomando preenchimento automático');
        } else {
          ok = await doSignin(page);
        }
        if (!ok) {
          await screenshot(page, 'signin_failed_after_type_select');
          if (USE_REMOTE) await browser.disconnect(); else await browser.close();
          return { success: false, error: 'Amazon auth após type-selection falhou', platform: 'amazon' };
        }
        if (USE_REMOTE) {
          // Amazon continua o fluxo original após o step-up; só re-lê a URL.
          await sleep(3000);
          currentUrl = page.url();
          log.info('Pós-login URL: ' + currentUrl.slice(0, 80));
          if (currentUrl.includes('/bookshelf')) {
            await page.evaluate(() => { const b = [...document.querySelectorAll('a,button,span,[role="button"]')].find(e => /criar novo livro|create new|criar novo título/i.test(e.textContent || '')); if (b) b.click(); }).catch(() => {});
            await sleep(4000);
            currentUrl = page.url();
          }
        } else {
          // Try navigating back to new title after signin
          for (const url of NEW_TITLE_URLS) {
            await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
            await sleep(3000);
            currentUrl = page.url();
            if (!currentUrl.includes('/404') && !isAuthUrl(currentUrl)) break;
          }
          if (isAuthUrl(currentUrl)) {
            log.warn('Ainda em auth após re-signin: ' + currentUrl.slice(0, 80));
            await browser.close();
            return { success: false, error: 'Amazon auth persistente após type-selection', platform: 'amazon' };
          }
        }
        // Handle type-selection again if needed
        if (currentUrl.includes('/create') && !currentUrl.includes('title-setup')) {
          await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, input[type="submit"], .a-button-primary, a.a-button-anchor, span.a-button-text'));
            const btn = btns.find(e => {
              const t = (e.textContent || e.value || '').trim().toLowerCase();
              const r = e.getBoundingClientRect();
              return r.width > 0 && (t === 'criar ebook' || t === 'criar e-book' || t.includes('ebook') || t.includes('e-book'));
            });
            if (btn) { btn.click(); return true; }
            const firstBtn = document.querySelector('.a-button-primary .a-button-text, .a-button-primary input');
            if (firstBtn) { firstBtn.click(); return true; }
          }).catch(() => {});
          await sleep(3000);
          try { await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }); } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); }
          await sleep(2000);
          currentUrl = page.url();
          log.info('Após re-type-selection URL: ' + currentUrl.slice(0, 80));
        }
      }
    }

    // ── STEP 1: Book details ─────────────────────────────────────────────────
    log.info('Etapa 1: Detalhes do livro');
    await sleep(3000); // let form render (extra time for new KDP SPA)

    // Debug: dump available inputs to understand the DOM structure
    const step1Debug = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input, textarea, select'))
        .filter(el => {
          const r = el.getBoundingClientRect();
          return (r.width > 0 || el.type === 'hidden') && el.type !== 'checkbox' && el.type !== 'radio';
        })
        .map(el => ({
          tag: el.tagName, type: el.type, id: el.id, name: el.name,
          placeholder: el.placeholder, dataAttrs: Object.keys(el.dataset).join(','),
          rect: Math.round(el.getBoundingClientRect().width) + 'x' + Math.round(el.getBoundingClientRect().height)
        }));
      const buttons = Array.from(document.querySelectorAll('.a-button-primary, .a-button-submit, button[type="submit"]'))
        .map(el => ({tag: el.tagName, cls: el.className.slice(0,80), text: (el.textContent||'').trim().slice(0,40)}));
      return { inputs: inputs.slice(0,20), buttons: buttons.slice(0,5) };
    }).catch(() => ({}));
    log.info('Step1 DOM: inputs=' + JSON.stringify(step1Debug.inputs) + ' buttons=' + JSON.stringify(step1Debug.buttons));

    // Wait for the details form to render — at least one visible input required
    try {
      await page.waitForFunction(() => {
        const inputs = document.querySelectorAll('input[type="text"], input:not([type]), textarea');
        return Array.from(inputs).some(el => el.getBoundingClientRect().width > 0);
      }, { timeout: 15000 });
      log.info('Formulário de detalhes renderizado');
    } catch(e) {
      log.warn('Timeout esperando formulário renderizar: ' + e.message.slice(0,60));
    }

    // Language — escolhe pelo idioma do ebook (corrige livros es/en marcados errado)
    try {
      // Idioma pelo VALOR da opcao do KDP (portuguese, french, japanese...). Idioma que o KDP
      // nao tem NUNCA cai em Portugues calado: o livro nao sobe (antes, 01/12/2026, subia marcado errado).
      const valor = require('./kdpRegras').idiomaDoKdp(ebook.language || 'pt');
      if (!valor) throw new Error('IDIOMA_NAO_SUPORTADO_NO_KDP: ' + String(ebook.language).slice(0, 20));
      const lset = await page.evaluate((v) => {
        const sel = document.querySelector('select[name*="language" i], select[id*="language" i]');
        if (!sel) return 'no-select';
        const opt = Array.from(sel.options).find(o => String(o.value || '').toLowerCase() === v);
        if (!opt) return 'no-opt:' + v;
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        return 'lang=' + opt.text.trim();
      }, valor).catch(e => 'err:' + e.message);
      log.info('Idioma: ' + lset);
      if (!/^lang=/.test(lset)) throw new Error('IDIOMA_NAO_SELECIONADO_NO_KDP: ' + lset);
    } catch (e) { if (/^IDIOMA_/.test(e && e.message)) throw e; log.warn('Idioma: ' + String(e && e.message).slice(0, 80)); }

    // Title — exact KDP React ID first, then fallbacks
    // DOM dump confirmed: actual title field is #data-title (769×32), NOT the unnamed 244×32 input
    const titleFilled = await fillField(page, [
      '#data-title',
      'input[name="data[title]"]',
      'input[id*="title" i]:not([id*="sub" i]):not([id*="series" i]):not([id*="asin" i])',
      'input[name*="title" i]:not([name*="sub" i])',
      'input[placeholder*="título" i]',
      'input[placeholder*="title" i]',
      'input[data-a-input-name*="title" i]',
      'input[aria-label*="title" i]',
      '#data-asin-metadata-input-title',
      '#book_title',
    ], ebook.title);
    log.info('Title filled: ' + titleFilled);
    await sleep(300);

    // Subtitle (optional)
    if (ebook.subtitle) {
      await fillField(page, [
        '#data-subtitle',
        'input[id*="subtitle" i]',
        'input[name*="subtitle" i]',
        'input[placeholder*="subtítulo" i]',
      ], ebook.subtitle).catch(() => {});
      await sleep(300);
    }

    // Author — exact KDP field IDs from DOM dump:
    // first: #data-primary-author-first-name (placeholder="Nome")
    // last:  #data-primary-author-last-name  (placeholder="Sobrenome")
    const [authorFirst, authorLast] = (() => {
      const parts = AUTHOR_NAME.trim().split(/\s+/);
      return parts.length === 1 ? [parts[0], ''] : [parts[0], parts.slice(1).join(' ')];
    })();

    const authorFirstFilled = await fillField(page, [
      '#data-primary-author-first-name',
      'input[id*="author-first" i]',
      'input[id*="first_name" i]',
      'input[placeholder="Nome"]',
    ], authorFirst).catch(() => false);

    if (authorFirstFilled) {
      await fillField(page, [
        '#data-primary-author-last-name',
        'input[id*="author-last" i]',
        'input[id*="last_name" i]',
        'input[placeholder="Sobrenome"]',
      ], authorLast || '.').catch(() => {});
    } else {
      // Fallback: single author field
      await fillField(page, [
        'input[id*="author" i]',
        'input[name*="author" i]',
        'input[placeholder*="autor" i]',
      ], AUTHOR_NAME).catch(() => {});
    }
    log.info('Author filled: ' + authorFirstFilled + ' first="' + authorFirst + '" last="' + (authorLast||'.') + '"');
    await sleep(300);

    // Publishing rights — #non-public-domain = "own copyright / world rights"
    // DOM dump confirmed: id="non-public-domain" name="data-is-public-domain"
    try {
      const pubRadio = await page.$('#non-public-domain');
      if (pubRadio) {
        await pubRadio.click();
        log.info('Publishing rights: own copyright clicked');
      } else {
        const radios = await page.$$('input[type="radio"][name*="public" i]');
        if (radios.length > 0) { await radios[0].click(); log.info('Publishing rights fallback radio clicked'); }
        else log.warn('Publishing rights radio not found');
      }
    } catch(e) { log.warn('Publishing rights click error: ' + e.message); }
    await sleep(500);

    // Adult content — answer "Não" (index 1) BEFORE categories become available
    // DOM dump: name="data[is_adult_content]-radio" — index 0=Sim, index 1=Não
    try {
      const adultRadios = await page.$$('input[name="data[is_adult_content]-radio"]');
      log.info('Adult content radios found: ' + adultRadios.length);
      if (adultRadios.length >= 2) {
        await adultRadios[1].click();
        log.info('Adult content: Não clicked (index 1)');
      } else if (adultRadios.length === 1) {
        await adultRadios[0].click();
        log.info('Adult content: only 1 radio found, clicked index 0');
      } else {
        log.warn('Adult content radios not found on page');
      }
    } catch(e) { log.warn('Adult content click error: ' + e.message); }
    await sleep(1500); // wait for category button to unlock after answering

    // Description
    const desc = (ebook.description || ('Guia completo sobre ' + ebook.title)).slice(0, 4000);
    await fillDescription(page, desc);
    await sleep(1200); // let CKEditor settle — prevents detached-frame errors in category selection

    // Keywords (up to 7) — KDP IDs: #data-keywords-0 through #data-keywords-6
    const kw = (ebook.keywords || ebook.topic || ebook.title);
    const kwArr = typeof kw === 'string' ? kw.split(',').map(k => k.trim()).slice(0, 7) : [String(kw)];
    for (let i = 0; i < kwArr.length; i++) {
      await fillField(page, [
        `#data-keywords-${i}`,
        `input[id*="keyword-${i}" i]`,
        `input[name*="keyword${i}" i]`,
        `input[id*="keywords-${i}" i]`,
        `#search-keywords-${i}`,
      ], kwArr[i]).catch(() => {});
    }
    await sleep(300);

    // Categories — click "Escolha as categorias" → navigate modal → select + confirm
    try {
      // First scroll down to the category section so it's in viewport
      await page.evaluate(() => {
        const labels = Array.from(document.querySelectorAll('label, h2, h3, .a-form-label, legend'));
        const catLabel = labels.find(el => (el.textContent || '').toLowerCase().includes('categor'));
        if (catLabel) catLabel.scrollIntoView({ behavior: 'instant', block: 'center' });
      }).catch(() => {});
      await sleep(800);

      // Find the category chooser button — exclude toast notifications (idioma/language warnings)
      // and sidebar links (Adicionar à série etc). Button must be in main form area.
      // Use page.evaluate instead of page.$$ to stay within the main frame context and avoid
      // detached-frame errors from CKEditor iframes still in Puppeteer's frame registry.
      // A Amazon troca o rotulo do botao sem aviso: em 23/09/2026 "Adicionar
      // categoria" virou "Editar categorias" (id categories-modal-button), o
      // robo nao achou e o publish morreu em "Adicione uma categoria para seu
      // livro". A decisao de qual elemento serve mora em kdpRegras (testada).
      const candidatosCategoria = await page.evaluate(() => {
        const sel = 'button, a, [role="button"], span.a-button-text';
        return Array.from(document.querySelectorAll(sel)).map((el, i) => {
          const r = el.getBoundingClientRect();
          return {
            i, id: el.id || '', tag: el.tagName,
            texto: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
            x: r.left + r.width / 2, y: r.top + r.height / 2,
            visivel: r.width > 0 && r.height > 0 && r.height < 80,
            naArea: r.x > 200, filhos: el.children.length,
          };
        }).filter(c => c.visivel && c.naArea && c.filhos <= 3
          && !/idioma|language|s[ée]rie/i.test(c.texto));
      }).catch(() => []);
      const catBtnPos = melhorBotaoDeCategoria(candidatosCategoria);
      let catBtnClicked = false;
      if (catBtnPos) {
        await page.mouse.click(catBtnPos.x, catBtnPos.y);
        catBtnClicked = true;
        log.info('Category button clicked: "' + catBtnPos.texto + '" (id=' + (catBtnPos.id || '-') + ')');
      }
      // --- legacy handle-based loop removed (caused detached-frame crash) ---
      // allHandles loop was replaced by page.evaluate above
      if (false) for (const h of []) {
        let info;
        try {
          info = await h.evaluate(el => {
            const t = (el.textContent || '').toLowerCase().trim();
            const r = el.getBoundingClientRect();
            return { t, x: r.x, vis: r.width > 0 && r.height > 0 && r.height < 80, childCount: el.children.length };
          });
        } catch { continue; }
        const isToast = info.t.includes('idioma') || info.t.includes('language') || info.t.includes('série');
        const isMainArea = info.x > 200; // exclude left sidebar
        if (info.vis && info.childCount <= 3 && isMainArea && !isToast &&
            (info.t === 'adicionar categoria' || info.t === 'add a category' ||
             info.t.includes('adicionar categoria') || info.t.includes('add a category') ||
             (info.t.includes('escolha') && info.t.includes('categor')) ||
             (info.t.includes('choose') && info.t.includes('categor')))) {
          await h.click();
          catBtnClicked = true;
          log.info('Category button clicked: "' + info.t.slice(0, 50) + '"');
          break;
        }
      }

      if (catBtnClicked) {
        await sleep(2500);
        await screenshot(page, 'step1_cat_modal');

        // Determine topic-based category priorities for KDP's category tree
        const topicStr = ((ebook.topic || ebook.title || '') + ' ' + (ebook.description || '')).toLowerCase();
        const catPriorities = [];
        if (/negoc|empreend|startup|gestão|administr/.test(topicStr))      catPriorities.push('negócios', 'business');
        if (/financ|invest|dinheiro|poupanç|renda/.test(topicStr))         catPriorities.push('finanças pessoais', 'financial');
        if (/saúde|saude|dieta|alimentaç|nutriç|emagr/.test(topicStr))     catPriorities.push('saúde', 'health', 'dieta');
        if (/autoajuda|auto-ajuda|motivaç|psicolog/.test(topicStr))        catPriorities.push('autoajuda', 'self-help');
        if (/tecnolog|programaç|software|digital/.test(topicStr))          catPriorities.push('computadores', 'tecnologia');
        // Always include broad fallbacks
        catPriorities.push('não-ficção', 'nonfiction', 'educação', 'negócios');

        // KDP category modal uses <select> dropdowns (left col) + checkboxes (right col "Posicionamento")
        // NOT a click-tree. Flow: fill <select> → wait for cascade → fill next <select> → check checkbox → confirm

        // Step A: Fill <select> dropdowns (up to 4 cascading levels)
        for (let selectRound = 1; selectRound <= 4; selectRound++) {
          await sleep(selectRound === 1 ? 1500 : 2000);
          const selectResult = await page.evaluate((priorities, round) => {
            const modal = document.querySelector('[role="dialog"], .a-modal-wrapper, .a-modal-body, .a-popover-content, .a-popover-wrapper');
            if (!modal) return 'no-modal';
            // Find visible, unfilled <select> elements
            const selects = Array.from(modal.querySelectorAll('select'))
              .filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 50 && r.height > 0 && (!el.value || el.value === '' || el.value === '0');
              });
            if (selects.length === 0) return 'no-empty-selects';
            const sel = selects[0];
            const options = Array.from(sel.options).filter(o => o.value && o.value !== '' && o.value !== '0');
            if (options.length === 0) return 'no-options';
            // Log available options for diagnostics
            const optTexts = options.slice(0, 10).map(o => o.text.trim()).join(' | ');
            // Try topic-priority match first, then fall back to first option
            let chosen = null;
            for (const prio of priorities) {
              chosen = options.find(o => o.text.toLowerCase().includes(prio));
              if (chosen) break;
            }
            if (!chosen) chosen = options[0];
            sel.value = chosen.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            return 'r' + round + ':selected "' + chosen.text.trim().slice(0, 50) + '" from [' + optTexts.slice(0, 80) + ']';
          }, catPriorities, selectRound).catch(() => 'err-select-r' + selectRound);
          log.info('Category select ' + selectRound + ': ' + selectResult);
          if (selectResult === 'no-empty-selects' || selectResult === 'no-modal') break;
        }

        // Step B: Check first available placement checkbox in the Posicionamento right panel
        await sleep(1500);
        const checkboxResult = await page.evaluate((priorities) => {
          const modal = document.querySelector('[role="dialog"], .a-modal-wrapper, .a-modal-body, .a-popover-content, .a-popover-wrapper');
          if (!modal) return 'no-modal';
          const checkboxes = Array.from(modal.querySelectorAll('input[type="checkbox"]'))
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.checked; });
          if (checkboxes.length === 0) return 'no-checkboxes';
          // Try to find best-matching checkbox by label text
          let chosen = null;
          for (const prio of priorities) {
            chosen = checkboxes.find(cb => {
              const labelEl = cb.labels?.[0] || cb.closest('label') || cb.parentElement;
              return (labelEl?.textContent || '').toLowerCase().includes(prio);
            });
            if (chosen) break;
          }
          if (!chosen) chosen = checkboxes[0];
          chosen.click();
          chosen.checked = true;
          chosen.dispatchEvent(new Event('change', { bubbles: true }));
          const labelEl = chosen.labels?.[0] || chosen.closest('label') || chosen.parentElement;
          return 'checked: "' + (labelEl?.textContent || chosen.id || '?').trim().slice(0, 50) + '"';
        }, catPriorities).catch(() => 'err-checkbox');
        log.info('Category checkbox: ' + checkboxResult);
        await sleep(500);

        // Confirm / Add button — search ONLY inside the modal; prefer short/exact "Adicionar" over "Adicionar outra categoria"
        const confirmClicked = await page.evaluate(() => {
          const modal = document.querySelector('[role="dialog"], .a-modal-wrapper, .a-modal-body, .a-popover-content, .a-popover-wrapper');
          const searchRoot = modal || null;
          if (!searchRoot) return null; // No modal open — categories may not need explicit confirm
          const allBtns = Array.from(searchRoot.querySelectorAll('button, input[type="button"], input[type="submit"], a[role="button"], .a-button-text'))
            .filter(el => {
              const r = el.getBoundingClientRect();
              const t = (el.textContent||el.value||'').toLowerCase().trim();
              // Exclude links that keep modal open ("outra categoria") or sidebar links ("série")
              if (t.includes('série') || t.includes('serie') || t.includes('series')) return false;
              if (t.includes('outra categoria') || t.includes('another category')) return false;
              return r.width > 0 && r.height > 0;
            });
          // Try short/exact matches first, then broader
          const addTexts = ['adicionar', 'add', 'selecionar', 'select', 'confirmar', 'confirm', 'ok', 'salvar'];
          for (const t of addTexts) {
            // Prefer shorter text (closer to exact match)
            const candidates = allBtns.filter(el => (el.textContent||el.value||'').toLowerCase().trim().includes(t));
            if (candidates.length > 0) {
              candidates.sort((a, b) => (a.textContent||a.value||'').length - (b.textContent||b.value||'').length);
              candidates[0].click();
              return (candidates[0].textContent||candidates[0].value||'').trim().slice(0,40);
            }
          }
          return null;
        }).catch(() => null);
        log.info('Category confirm: ' + confirmClicked);
        await sleep(1000);

        // Close any category modal that might still be open (e.g., "Adicionar outra categoria" reopened it)
        // MUST happen before clicking "Salvar e continuar" to avoid the modal blocking the save button
        try {
          const modalStillOpen = await page.evaluate(() => {
            const modal = document.querySelector('[role="dialog"], .a-modal-wrapper, .a-popover-wrapper, .a-modal');
            if (!modal || modal.getBoundingClientRect().width === 0) return false;
            const closeSelectors = ['[aria-label="Fechar"]', '[aria-label="Close"]', '[aria-label="close"]', '.a-modal-close', '.a-icon-close'];
            for (const sel of closeSelectors) {
              const btn = modal.querySelector(sel); if (btn) { btn.click(); return 'closed:' + sel; }
            }
            const xBtn = Array.from(modal.querySelectorAll('button, span, a')).find(e => {
              const t = (e.textContent || '').trim(); return t === '×' || t === 'X' || t === '✕' || t === 'Fechar';
            });
            if (xBtn) { xBtn.click(); return 'closed:X'; }
            return 'modal-open-no-close';
          });
          if (modalStillOpen) { log.info('Category modal closed after confirm: ' + modalStillOpen); await sleep(1000); }
        } catch(e) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', e); /* ignore */ }
        await page.keyboard.press('Escape').catch(() => {});
      } else {
        log.warn('Category button not found — form may reject without category');
      }
    } catch(e) { log.warn('Category selection error: ' + e.message.slice(0, 80)); }

    await screenshot(page, 'step1_filled');

    // Save and continue (Step 1 → Step 2)
    // KDP is a SPA — "Salvar e continuar" either does a server POST (full reload to same URL)
    // or triggers an AJAX + React re-render on the same page. URL never changes between steps.
    const step1Url = page.url();
    const step1ok = await clickKdpButton(page, [
      'Salvar e continuar', 'Save and continue', 'Salvar e Continuar',
      'Continuar', 'Continue', 'Próximo', 'Next', 'Salvar',
    ]);
    if (step1ok) {
      // If KDP does a full server-side POST reload, waitForNavigation will catch it
      try { await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }); } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); }
    }
    // Extended wait for SPA re-render (execution context may be briefly destroyed during React updates)
    await sleep(4000);

    // Check for Step 1 validation errors that prevented the form from saving.
    // Capture BOTH the visible error text AND the specific field flagged invalid
    // (with its nearest label), plus a full top-of-page screenshot — so we know
    // exactly which Details field blocks the save instead of guessing.
    try {
      const step1diag = await page.evaluate(() => {
        const text = el => (el.textContent || '').trim();
        const selectors = ['.a-alert-content', '.a-color-error', '[class*="error-message" i]',
                           '.a-box-error', '[role="alert"]', '.a-alert-error', '.a-form-error'];
        const errors = [];
        for (const sel of selectors) {
          document.querySelectorAll(sel).forEach(el => {
            const r = el.getBoundingClientRect();
            const t = text(el);
            if (r.width > 0 && t.length > 3 && t.length < 300) errors.push(t.slice(0, 150));
          });
        }
        // Fields flagged invalid — aria-invalid, .a-input-error wrappers, red-border inputs
        const flagged = [];
        document.querySelectorAll('[aria-invalid="true"], .a-input-error input, .a-input-error textarea, .a-input-error select').forEach(el => {
          const wrap = el.closest('[class*="field" i], .a-row, fieldset, .a-section');
          const lbl = wrap ? text(wrap).slice(0, 90) : '';
          flagged.push((el.getAttribute('name') || el.getAttribute('id') || el.placeholder || el.tagName) + (lbl ? ' | ' + lbl : ''));
        });
        return { errors: [...new Set(errors)], flagged: [...new Set(flagged)], url: location.href };
      });
      if (step1diag.errors.length > 0) log.warn('Step 1 validation errors: ' + JSON.stringify(step1diag.errors));
      if (step1diag.flagged.length > 0) log.warn('Step 1 FLAGGED fields: ' + JSON.stringify(step1diag.flagged));
      log.info('Step 1 post-save URL: ' + step1diag.url.slice(0, 90));
      // If we are still on /details (book not saved), scroll to top and capture the form state
      if (step1diag.url.includes('/details')) {
        await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
        await sleep(600);
        await screenshot(page, 'step1_after_save');
      }
    } catch(e) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', e); /* ignore */ }

    // ── Close any unexpected modal that opened during Step 1 (e.g., "Adicionar à série") ──
    try {
      const modalClosed = await page.evaluate(() => {
        const modal = document.querySelector('[role="dialog"], .a-modal-wrapper, .a-popover-wrapper, .a-modal');
        if (!modal || modal.getBoundingClientRect().width === 0) return false;
        // Try close button / X button inside modal
        const closeSelectors = [
          '[aria-label="Fechar"]', '[aria-label="Close"]', '[aria-label="close"]',
          '.a-modal-close', '.a-icon-close', 'button.a-button-close',
        ];
        for (const sel of closeSelectors) {
          const btn = modal.querySelector(sel);
          if (btn) { btn.click(); return 'closed:' + sel; }
        }
        // Find × / X button by text
        const xBtn = Array.from(modal.querySelectorAll('button, span, a')).find(e => {
          const t = (e.textContent || '').trim();
          return t === '×' || t === 'X' || t === '✕' || t === 'Fechar';
        });
        if (xBtn) { xBtn.click(); return 'closed:X'; }
        return 'modal-found-no-close';
      });
      if (modalClosed) {
        log.info('Step1 modal fechado: ' + modalClosed);
        await sleep(1500);
      }
    } catch(e) { log.warn('Modal close err: ' + e.message.slice(0, 50)); }
    // Also press Escape to dismiss any remaining overlay
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(2000);

    // Wait for Step 2 upload content — check body text, NOT just file input visibility
    // KDP file inputs are always hidden (display:none), triggered by button click
    try {
      await page.waitForFunction(() => {
        const text = (document.body.innerText || '').toLowerCase();
        return text.includes('drm') ||
               text.includes('manuscrito') || text.includes('manuscript') ||
               text.includes('conteúdo do kindle') || text.includes('kindle content') ||
               text.includes('carregar') || text.includes('upload') ||
               document.querySelectorAll('input[type="file"]').length > 0;
      }, { timeout: 30000 });
      log.info('Step 2 conteúdo detectado');
    } catch (e) {
      log.warn('Step 2 detect timeout: ' + e.message.slice(0, 60));
      // If still on Step 1 /details with a real ASIN, navigate directly to /content (Step 2)
      try {
        const currentUrl = page.url();
        const asinMatch = currentUrl.match(/\/title-setup\/kindle\/([A-Z0-9]{10,})\//);
        if (asinMatch && currentUrl.includes('/details')) {
          const asin = asinMatch[1];
          const contentUrl = currentUrl.replace(/\/details(\?.*)?$/, '/content');
          log.info('Step1→2 direto: ASIN=' + asin + ' navigando para ' + contentUrl.slice(0, 80));
          await page.goto(contentUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await sleep(3000);
          log.info('Step 2 URL após navegação direta: ' + page.url().slice(0, 80));
        }
      } catch (navErr) {
        log.warn('Step1→2 nav failed: ' + navErr.message.slice(0, 60));
      }
    }

    await screenshot(page, 'step2_start');
    log.info('Etapa 2 URL: ' + page.url().slice(0, 80));

    // ── STEP 2: Content upload ───────────────────────────────────────────────
    log.info('Etapa 2: Upload de conteúdo');

    // DRM — select "no DRM" (Não aplique DRM)
    // IMPORTANT: Must click the radio INPUT directly — clicking a label without `for` attr does nothing.
    const drmResult = await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('input[type="radio"]'));

      // Strategy 1: radio value/id contains hint
      for (const r of radios) {
        const v = (r.value || r.id || r.name || '').toLowerCase();
        if (v.includes('no_drm') || v.includes('no-drm') || v === 'false' || v === '0' || v === 'none') {
          r.click(); r.dispatchEvent(new Event('change', { bubbles: true }));
          return 'by-value: ' + v;
        }
      }

      // Strategy 2: walk UP from each radio, find "não aplique" or "pdf"/"epub" in ancestor text
      for (const r of radios) {
        for (let el = r.parentElement, depth = 0; el && depth < 6; el = el.parentElement, depth++) {
          const t = (el.textContent || '').toLowerCase();
          // Must include "não"/"no" + ("aplique"/"apply" or "drm"/"pdf"/"epub")
          // AND this specific container should NOT also contain "Sim, aplique" (would be too broad)
          if ((t.includes('não aplique') || t.includes('não, não aplique') || t.includes('no, do not')) &&
              (t.includes('pdf') || t.includes('epub') || t.includes('drm')) &&
              !t.includes('sim, aplique')) {
            r.click(); r.dispatchEvent(new Event('change', { bubbles: true }));
            return 'by-ancestor depth=' + depth + ': ' + t.trim().slice(0, 60);
          }
        }
      }

      // Strategy 3: find DRM section by heading text, pick 2nd radio (Não = index 1)
      const allContainers = Array.from(document.querySelectorAll('div, section, fieldset, li'));
      for (const c of allContainers) {
        const t = (c.textContent || '').toLowerCase();
        if ((t.includes('gerenciamento de direitos digitais') || t.includes('digital rights management') || t.includes('drm')) &&
            c.getBoundingClientRect().width > 0) {
          const drmRadios = c.querySelectorAll('input[type="radio"]');
          if (drmRadios.length >= 2) {
            drmRadios[1].click();
            drmRadios[1].dispatchEvent(new Event('change', { bubbles: true }));
            return 'by-section-index1: ' + drmRadios.length + ' radios found';
          }
        }
      }

      return 'drm-not-found';
    }).catch(() => 'error');
    log.info('DRM selection: ' + drmResult);
    await sleep(500);

    // Os controles do KDP (Potter) ignoram .click() via JS — o valor nunca chega ao POST
    // e o save-and-continue devolve {"data[is_drm]":"Enter a selection for DRM"}.
    // Só clique REAL de mouse registra. Confere e reclica se preciso.
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      const drmOk = await page.evaluate(() => {
        const n = document.querySelector('input[name="data[is_drm]"]');
        if (n && n.value !== '' && n.value != null) return String(n.value);
        const marcado = [...document.querySelectorAll('input[name*="is_drm"]')].find(i => i.checked);
        if (marcado) return String(marcado.value);
        const pot = [...document.querySelectorAll('[role="radio"]')].find(e => e.getAttribute('aria-checked') === 'true' &&
          /drm|direitos digitais|digital rights/i.test((e.closest('fieldset,section,div')||{}).textContent || ''));
        return pot ? 'potter' : '';
      }).catch(() => '');
      if (drmOk) { log.info('DRM confirmado no form: ' + drmOk); break; }

      const alvo = await page.evaluate(() => {
        // "Não" do bloco de DRM — aceita radio nativo ou div[role=radio]
        const cands = [...document.querySelectorAll('input[type="radio"], [role="radio"]')];
        for (const e of cands) {
          if (e.offsetParent === null) continue;
          let ctx = '';
          for (let n = e, d = 0; n && d < 6; n = n.parentElement, d++) ctx += ' ' + (n.textContent || '');
          const c = ctx.toLowerCase();
          if (!/drm|direitos digitais|digital rights/.test(c)) continue;
          const rot = (e.closest('label')?.textContent || e.parentElement?.textContent || '').toLowerCase();
          if (/^\s*(não|nao|no)\b/.test(rot.trim()) || /não aplique|do not apply/.test(rot)) {
            e.scrollIntoView({ block: 'center' });
            const r = e.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, rot: rot.trim().slice(0, 50) };
          }
        }
        return null;
      }).catch(() => null);
      if (!alvo) { log.warn('DRM: opção "Não" não localizada (tentativa ' + (tentativa + 1) + ')'); break; }
      await sleep(600);
      await page.mouse.click(alvo.x, alvo.y);   // clique real
      log.info('DRM clique real em: ' + alvo.rot);
      await sleep(1500);
    }

    // Debug step 2 DOM — retry up to 3× (execution context can be briefly destroyed during SPA updates)
    let step2Debug = {};
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        step2Debug = await page.evaluate(() => {
          const allInputs = Array.from(document.querySelectorAll('input, textarea, select'))
            .map(el => ({ tag: el.tagName, type: el.type, id: el.id, name: el.name, accept: el.accept || '' }));
          const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'))
            .map(el => ({ name: el.name, id: el.id, accept: el.accept }));
          const btns = Array.from(document.querySelectorAll('button, label, .a-button-text, span.a-button-text'))
            .filter(el => el.getBoundingClientRect().width > 0)
            .map(el => (el.textContent || '').trim().slice(0, 40));
          const pageText = (document.body.innerText || '').slice(0, 300);
          return { allInputs: allInputs.slice(0, 20), fileInputs, visibleBtns: btns.slice(0, 10), pageText };
        });
        if (step2Debug.allInputs !== undefined) break;
      } catch (e) {
        log.warn('Step2 debug attempt ' + (attempt+1) + ' failed: ' + e.message.slice(0, 50));
        await sleep(3000);
      }
    }
    log.info('Step2 DOM: ' + JSON.stringify(step2Debug).slice(0, 600));

    // Upload manuscript (PDF)
    if (ebook.pdfPath && fs.existsSync(ebook.pdfPath)) {
      log.info('Upload manuscrito: ' + ebook.pdfPath);
      let msUploaded = false;

      // Approach 1: waitForFileChooser — intercept native file dialog triggered by upload button
      try {
        const chooserPromise = page.waitForFileChooser({ timeout: 10000 });
        await page.evaluate(() => {
          const texts = ['carregar manuscrito', 'upload manuscript', 'upload your manuscript',
                         'selecionar arquivo', 'escolher arquivo', 'choose file', 'browse',
                         'manuscrito', 'manuscript', 'upload', 'arquivo'];
          const btns = Array.from(document.querySelectorAll('button, a, [role="button"], label, span.a-button-text'));
          for (const text of texts) {
            const btn = btns.find(el => (el.textContent || '').toLowerCase().includes(text) && el.getBoundingClientRect().width > 0);
            if (btn) { btn.click(); return true; }
          }
          // Fallback: click first visible label
          const anyLabel = Array.from(document.querySelectorAll('label')).find(el => el.getBoundingClientRect().width > 0);
          if (anyLabel) { anyLabel.click(); return true; }
          return false;
        });
        const chooser = await chooserPromise;
        await chooser.accept([ebook.pdfPath]);
        log.info('Manuscrito enviado via file chooser');
        msUploaded = true;
        await sleep(40000); // KDP takes ~40s to process PDF
        await screenshot(page, 'step2_after_manuscript');
      } catch(e) {
        log.info('File chooser ms failed: ' + e.message.slice(0, 60));
      }

      // Approach 2: direct uploadFile on hidden input (page.$() finds hidden inputs too)
      if (!msUploaded) {
        const msInput = await page.$([
          'input[type="file"][name*="book_file" i]',
          'input[type="file"][name*="manuscript" i]',
          'input[type="file"][id*="manuscript" i]',
          'input[type="file"][id*="book_file" i]',
          'input[type="file"][id*="contentFile" i]',
          'input[type="file"][accept*="pdf" i]',
          'input[type="file"]:not([name*="cover" i]):not([name*="image" i]):not([id*="cover" i]):not([id*="thumbnail" i])',
        ].join(','))
          .catch(() => null)
          ?? await page.$('input[type="file"]').catch(() => null);

        if (msInput) {
          await msInput.uploadFile(ebook.pdfPath);
          log.info('Manuscrito enviado via file input');
          msUploaded = true;
          await sleep(40000);
          await screenshot(page, 'step2_after_manuscript');
        } else {
          log.warn('Manuscript file input not found via page.$');
        }
      }

      // Approach 3: CDP DOM.setFileInputFiles with shadow-DOM piercing — KDP's
      // upload input lives inside a web-component shadow root, invisible to
      // page.$() and to non-piercing CDP querySelector.
      if (!msUploaded) {
        try {
          const client = await page.target().createCDPSession();
          const fileInputs = await findFileInputsPierced(client);
          log.info('CDP ms (pierced): ' + fileInputs.length + ' file inputs found' +
            (fileInputs.length ? ' — attrs=' + JSON.stringify(fileInputs.map(f => f.attrs)).slice(0, 200) : ''));
          // Pick the manuscript input: NOT cover/image; prefer pdf accept; else the first.
          let msNode = fileInputs.find(f => {
            const nm = (f.attrs.name || f.attrs.id || '').toLowerCase();
            const ac = (f.attrs.accept || '').toLowerCase();
            return ac.includes('pdf') || ac.includes('epub') || ac.includes('doc') ||
                   nm.includes('manuscript') || nm.includes('book_file') || nm.includes('content');
          });
          if (!msNode) {
            msNode = fileInputs.find(f => {
              const nm = (f.attrs.name || f.attrs.id || '').toLowerCase();
              const ac = (f.attrs.accept || '').toLowerCase();
              return !nm.includes('cover') && !nm.includes('image') && !nm.includes('thumbnail') &&
                     !ac.includes('image') && !ac.includes('jpeg') && !ac.includes('png');
            }) || fileInputs[0];
          }
          if (msNode) {
            await client.send('DOM.setFileInputFiles', { files: [ebook.pdfPath], nodeId: msNode.nodeId });
            log.info('Manuscrito via CDP setFileInputFiles (pierced) nodeId=' + msNode.nodeId);
            msUploaded = true;
            await sleep(40000);
            await screenshot(page, 'step2_after_manuscript');
          } else {
            log.warn('CDP: no file input found in DOM (even pierced)');
          }
          await client.detach().catch(() => {});
        } catch(e) {
          log.warn('CDP ms upload failed: ' + e.message.slice(0, 80));
        }
      }
    }

    // ── Dismiss "Você tem outro formato?" PDF modal (appears after PDF upload) ──
    await sleep(1000);
    const pdfModalResult = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      for (const btn of btns) {
        const t = (btn.textContent || '').trim().toLowerCase();
        if (t.includes('continuar com pdf') || t.includes('continue with pdf') ||
            t.includes('continuar com o pdf')) {
          const r = btn.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) { btn.click(); return 'clicked: ' + btn.textContent.trim().slice(0, 40); }
        }
      }
      return 'not-found';
    }).catch(() => 'error');
    log.info('PDF modal dismiss: ' + pdfModalResult);
    if (pdfModalResult !== 'not-found') await sleep(2000);

    // Upload cover — KDP exige JPEG/TIFF (PNG é ignorado → livro sem capa). Converte antes.
    if (ebook.coverPath && fs.existsSync(ebook.coverPath)) {
      const coverFile = convertCoverToJpeg(ebook.coverPath);
      log.info('Upload capa KDP: ' + coverFile);
      let cvUploaded = false;

      // Approach 1: Promise.all(waitForFileChooser, click) — most reliable when KDP opens native dialog
      try {
        const [chooser] = await Promise.all([
          page.waitForFileChooser({ timeout: 12000 }),
          page.evaluate(() => {
            const coverTexts = [
              'carregar uma imagem de capa', 'carregar imagem de capa', 'carregar uma capa',
              'carregar capa do livro', 'carregar capa', 'fazer upload de uma capa',
              'fazer upload de imagem', 'upload a cover image', 'upload cover image',
              'upload cover', 'upload your cover', 'upload book cover',
              'selecionar arquivo de capa', 'selecionar imagem', 'choose cover',
            ];
            const allBtns = Array.from(document.querySelectorAll(
              'button, a, [role="button"], label[for], span.a-button-text'
            ));
            for (const text of coverTexts) {
              const btn = allBtns.find(el => {
                const t = (el.textContent || '').trim().toLowerCase();
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && t.includes(text);
              });
              if (btn) { btn.click(); return 'clicked: ' + btn.textContent.trim().slice(0, 50); }
            }
            // Find cover section by heading and click first visible button inside it
            const allDivs = Array.from(document.querySelectorAll('section, .a-section, fieldset, div'));
            for (const sec of allDivs) {
              const h = sec.querySelector('h2, h3, h4, legend, .a-form-label, label');
              if (h && (h.textContent || '').toLowerCase().includes('capa')) {
                const btn = Array.from(sec.querySelectorAll('button, [role="button"], a')).find(el => {
                  const r = el.getBoundingClientRect();
                  const t = (el.textContent || '').toLowerCase();
                  return r.width > 0 && r.height > 0 && !t.includes('criador') && !t.includes('creator');
                });
                if (btn) { btn.click(); return 'section-btn: ' + btn.textContent.trim().slice(0, 50); }
              }
            }
            return 'no-cover-btn';
          }),
        ]);
        await chooser.accept([coverFile]);
        log.info('Capa enviada via file chooser');
        cvUploaded = true;
        await sleep(8000);
        await screenshot(page, 'step2_after_cover');
      } catch(e) {
        log.info('Cover chooser failed: ' + e.message.slice(0, 80));
      }

      // Approach 2: CDP (shadow-DOM piercing) — identify cover input by attributes, set file directly
      if (!cvUploaded) {
        try {
          const client = await page.target().createCDPSession();
          // Scroll to bottom to ensure cover section is rendered
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
          await sleep(1500);
          const fileInputs = await findFileInputsPierced(client);
          log.info('CDP cover (pierced): ' + fileInputs.length + ' file inputs found' +
            (fileInputs.length ? ' — attrs=' + JSON.stringify(fileInputs.map(f => f.attrs)).slice(0, 200) : ''));

          // NUNCA escrever num input de manuscrito: mandar a capa pro campo do
          // interior substitui o livro pelo JPEG (arquivo "convertido" vira ~0.05 MB
          // e a aba Conteúdo volta a "Não iniciada"). Só aceita inputs comprovadamente
          // de imagem; sem candidato seguro, aborta em vez de chutar.
          const ehManuscrito = f => {
            const nm = (f.attrs.name || f.attrs.id || '').toLowerCase();
            const ac = (f.attrs.accept || '').toLowerCase();
            return nm.includes('interior') || nm.includes('manuscript') || nm.includes('manuscrito') ||
                   ac.includes('.pdf') || ac.includes('.doc') || ac.includes('.epub') || ac.includes('.kpf');
          };
          const ehCapa = f => {
            const nm = (f.attrs.name || f.attrs.id || '').toLowerCase();
            const ac = (f.attrs.accept || '').toLowerCase();
            return nm.includes('cover') || nm.includes('capa') ||
                   ac.includes('image') || ac.includes('jpeg') || ac.includes('jpg') ||
                   ac.includes('png') || ac.includes('tif');
          };
          const candidatos = fileInputs.filter(f => ehCapa(f) && !ehManuscrito(f));
          let coverNodeId = candidatos.length ? candidatos[0].nodeId : 0;
          if (!coverNodeId) {
            const naoManuscrito = fileInputs.filter(f => !ehManuscrito(f));
            if (naoManuscrito.length === 1) coverNodeId = naoManuscrito[0].nodeId;
            else log.warn('CDP capa: nenhum input de imagem seguro (' + fileInputs.length +
              ' inputs, ' + naoManuscrito.length + ' não-manuscrito) — pulando p/ não corromper o manuscrito');
          }

          if (coverNodeId) {
            await client.send('DOM.setFileInputFiles', { files: [coverFile], nodeId: coverNodeId });
            // Dispatch events so KDP's JS detects the file
            await page.evaluate(() => {
              document.querySelectorAll('input[type="file"]').forEach(el => {
                el.dispatchEvent(new Event('change', { bubbles: true }));
                el.dispatchEvent(new Event('input', { bubbles: true }));
              });
            });
            log.info('Capa via CDP setFileInputFiles nodeId=' + coverNodeId);
            cvUploaded = true;
            await sleep(8000);
            await screenshot(page, 'step2_after_cover');
          } else {
            log.warn('CDP: cover file input not found');
          }
          await client.detach().catch(() => {});
        } catch(e) {
          log.warn('CDP cover failed: ' + e.message.slice(0, 80));
        }
      }

      if (!cvUploaded) log.warn('Cover upload all approaches failed — continuing without cover');
    }

    // Dismiss PDF modal again (may have reappeared during cover upload interaction)
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      for (const btn of btns) {
        const t = (btn.textContent || '').trim().toLowerCase();
        if (t.includes('continuar com pdf') || t.includes('continue with pdf')) {
          if (btn.getBoundingClientRect().width > 0) { btn.click(); return true; }
        }
      }
    }).catch(() => {});
    await sleep(1000);

    // ── AI tools disclosure — responde "Sim" (conteúdo gerado por IA) + sub-formulário ──
    // A pergunta usa div[role=radio] (Potter), que exige clique de mouse real.
    let aiResult = 'ai-skip';
    try {
      const simBox = await page.evaluate(() => {
        const h = [...document.querySelectorAll('*')].find(e => /Você us(a|ou) ferramentas de IA/i.test(e.textContent || '') && e.childElementCount < 8);
        let sec = h;
        for (let k = 0; k < 6 && sec; k++) { if ([...sec.querySelectorAll('[role=radio]')].length >= 2) break; sec = sec.parentElement; }
        const radios = sec ? [...sec.querySelectorAll('[role=radio]')]
          : [...document.querySelectorAll('[role=radio]')].filter(r => /^(Sim|Não)$/.test((r.textContent || '').trim()));
        const sim = radios.find(r => /^Sim$/i.test((r.textContent || '').trim())) || radios[0];
        if (!sim) return null;
        sim.scrollIntoView({ block: 'center' });
        const r = sim.getBoundingClientRect();
        return { x: r.x + 10, y: r.y + r.height / 2 };
      }).catch(() => null);
      if (simBox) {
        await page.mouse.click(simBox.x, simBox.y);
        await sleep(2500);
        const selResult = await page.evaluate(() => {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
          const selects = [...document.querySelectorAll('select')].filter(s => s.offsetParent && /react-aui/.test(s.name || ''));
          const out = [];
          selects.forEach((s, idx) => {
            const opts = [...s.options];
            // Textos: "Algumas seções, com pouca ou nenhuma edição" (escolha do dono em 09/12/2026).
            // Antes gravava "A obra inteira" e o KDP aceitava, mas não era o que o dono declarava.
            // Declaracao padrao do dono (igual ao livro B2B publicado a mao, 10/12/2026):
            // Textos = algumas secoes; Imagens = uma ou algumas geradas por IA; Traducoes = nenhuma.
            const preferido = [/Algumas se[çc][õo]es, com pouca/i, /^Uma ou algumas imagens geradas por IA, com pouca/i, /^Nenhuma/i][idx] || /^Nenhuma/i;
            const opt = opts.find(o => preferido.test(o.text.trim()));
            if (opt) { setter.call(s, opt.value); s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); out.push(opt.text.trim().slice(0, 18)); }
          });
          return out.join(' | ');
        }).catch(() => 'sel-err');
        await sleep(1500);
        // Ferramentas de IA: Claude para texto e Gemini para imagem (padrao do dono).
        for (const [dica, ferramenta] of [[/ChatGPT|Por exemplo, ChatGPT/i, 'Claude'], [/DALL-E|Por exemplo, DALL-E/i, 'Gemini']]) {
          try {
            const th = await page.evaluateHandle((re) => [...document.querySelectorAll('input[type=text],textarea')].find(i => new RegExp(re.source, re.flags).test(i.placeholder || '') && i.offsetParent) || null, { source: dica.source, flags: dica.flags });
            const tel = th.asElement();
            if (tel) { await tel.click(); await tel.type(ferramenta, { delay: 30 }); await page.keyboard.press('Tab'); }
          } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); }
        }
        aiResult = 'ai-sim: ' + selResult;
      } else {
        aiResult = 'ai-radio-not-found';
      }
    } catch (e) { aiResult = 'ai-err: ' + e.message.slice(0, 50); }
    log.info('AI disclosure: ' + aiResult);

    // Mesmo problema do DRM: sem clique real de mouse o KDP devolve
    // {"data[generative_ai_questionnaire]":"Specify if you used AI tools."}
    // Declaração permanece VERDADEIRA (conteúdo é gerado por IA) — só garante que persista.
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      const aiOk = await page.evaluate(() => {
        const n = document.querySelector('input[name*="generative_ai"]');
        if (n && String(n.value || '').trim()) return String(n.value).slice(0, 20);
        const pot = [...document.querySelectorAll('[role="radio"]')].find(e => e.getAttribute('aria-checked') === 'true' &&
          /inteligência artificial|generative ai|ferramentas de ia|ai-generated|ia generativa/i.test(
            (e.closest('fieldset,section,div') || {}).textContent || ''));
        return pot ? 'potter-sim' : '';
      }).catch(() => '');
      if (aiOk) { log.info('IA confirmada no form: ' + aiOk); break; }

      const alvo = await page.evaluate(() => {
        const cands = [...document.querySelectorAll('[role="radio"], input[type="radio"]')];
        for (const e of cands) {
          if (e.offsetParent === null) continue;
          let ctx = '';
          for (let n = e, d = 0; n && d < 7; n = n.parentElement, d++) ctx += ' ' + (n.textContent || '');
          if (!/inteligência artificial|generative ai|ferramentas de ia|conteúdo gerado por ia|ai tools/i.test(ctx)) continue;
          const rot = (e.closest('label')?.textContent || e.parentElement?.textContent || '').trim().toLowerCase();
          if (/^(sim|yes)\b/.test(rot)) {          // declaração verdadeira: SIM, usou IA
            e.scrollIntoView({ block: 'center' });
            const r = e.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, rot: rot.slice(0, 40) };
          }
        }
        return null;
      }).catch(() => null);
      if (!alvo) { log.warn('IA: opção "Sim" não localizada (tentativa ' + (tentativa + 1) + ')'); break; }
      await sleep(600);
      await page.mouse.click(alvo.x, alvo.y);
      log.info('IA clique real em: ' + alvo.rot);
      await sleep(2000);
    }
    await sleep(500);

    // ── Accessibility confirmation checkbox ─────────────────────────────────
    // KDP shows: "Ao clicar aqui, confirmo que minhas respostas estão corretas"
    // DIAGNOSIS: page has text "confirmo" but no native input[type="checkbox"] found with it
    // in ancestors. Amazon may use custom element (div[role="checkbox"]) or the checkbox
    // is checked=true already (territory checkboxes), or shadow DOM, or iframe.
    const confirmResult = await page.evaluate(() => {
      const pageText = (document.body.innerText || '').toLowerCase();
      const hasConfirm = pageText.includes('confirmo') || pageText.includes('corretas');

      // DEBUG: log ALL checkbox-like elements
      const allNativeCbs = Array.from(document.querySelectorAll('input[type="checkbox"]'));
      const cbState = allNativeCbs.map(cb => ({
        id: cb.id.slice(0,30), name: cb.name.slice(0,30), checked: cb.checked,
        parentText: (cb.parentElement?.textContent || '').trim().slice(0, 40),
        grandParentText: (cb.parentElement?.parentElement?.textContent || '').trim().slice(0, 40),
      }));
      // Log unchecked ones only (territory checkboxes may be huge)
      const unchecked = allNativeCbs.filter(cb => !cb.checked);

      // Strategy 1-4: text walker — find TEXT NODE containing "confirmo", look for nearby checkbox
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      let node;
      while ((node = walker.nextNode())) {
        const t = (node.textContent || '').toLowerCase();
        if (t.includes('confirmo') || t.includes('corretas')) {
          // Search within ancestor containers for a checkbox
          let el = node.parentElement;
          for (let d = 0; el && el !== document.body && d < 8; el = el.parentElement, d++) {
            const cbs = Array.from(el.querySelectorAll('input[type="checkbox"]'));
            const uncheckedCb = cbs.find(cb => !cb.checked);
            if (uncheckedCb) {
              uncheckedCb.scrollIntoView({ block: 'center' });
              uncheckedCb.click(); uncheckedCb.checked = true;
              uncheckedCb.dispatchEvent(new Event('change', { bubbles: true }));
              return 'text-walker-found d=' + d + ': ' + t.slice(0, 40);
            }
          }
        }
      }

      // Strategy 5: custom Amazon checkbox elements (div/span with role="checkbox")
      const customCbs = Array.from(document.querySelectorAll(
        '[role="checkbox"]:not([aria-checked="true"]), .a-checkbox-input:not(:checked), input[type="checkbox"]:not(:checked)'
      ));
      for (const el of customCbs) {
        // Walk up to find "confirmo" context
        for (let parent = el.parentElement, d = 0; parent && d < 8; parent = parent.parentElement, d++) {
          const t = (parent.textContent || '').toLowerCase();
          if (t.includes('confirmo') || t.includes('corretas')) {
            el.scrollIntoView({ block: 'center' });
            el.click();
            if (el.tagName === 'INPUT') { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); }
            return 'custom-checkbox d=' + d + ': ' + t.trim().slice(0, 50);
          }
        }
      }

      // Strategy 6: Find the orange warning box by class, click inside it
      const warningBox = document.querySelector('.a-box.a-alert-warning, .a-alert-warning, [class*="alert"][class*="warning"], [class*="warning"]');
      if (warningBox) {
        const wCb = warningBox.querySelector('input[type="checkbox"], [role="checkbox"]');
        if (wCb && !wCb.checked) {
          wCb.scrollIntoView({ block: 'center' });
          wCb.click(); if (wCb.tagName === 'INPUT') { wCb.checked = true; wCb.dispatchEvent(new Event('change', { bubbles: true })); }
          return 'warning-box-checkbox: ' + (warningBox.textContent || '').trim().slice(0, 60);
        }
      }

      // Strategy 7: All unchecked checkboxes — try each one that's near "confirmo" at ANY depth
      for (const cb of unchecked) {
        const fullPath = cb.closest('form') || cb.closest('main') || document.body;
        const pathText = (fullPath?.textContent || '').toLowerCase();
        if (pathText.includes('confirmo')) {
          cb.scrollIntoView({ block: 'center' });
          cb.click(); cb.checked = true;
          cb.dispatchEvent(new Event('change', { bubbles: true }));
          return 'fallback-unchecked: ' + (cb.id || cb.name || 'noname');
        }
      }

      // Return debug info for diagnosis
      const debugInfo = JSON.stringify({
        total: allNativeCbs.length, unchecked: unchecked.length,
        samples: cbState.slice(0, 5),
        hasConfirm,
      });
      return (hasConfirm ? 'no-confirm-checkbox (page has text confirmo)' : 'no-confirm-checkbox') + ' | debug=' + debugInfo;
    }).catch(e => 'error: ' + e.message.slice(0, 60));
    log.info('Accessibility confirm: ' + confirmResult);
    await sleep(500);

    // If confirm not found, try clicking by Puppeteer XPath (outside page.evaluate)
    if (!confirmResult.startsWith('checked') && !confirmResult.startsWith('text-walker-found') &&
        !confirmResult.startsWith('custom') && !confirmResult.startsWith('warning') &&
        !confirmResult.startsWith('fallback')) {
      try {
        // XPath via page.evaluate (page.$x removed in Puppeteer v21+)
        const xpathResult = await page.evaluate(() => {
          const result = { clicked: false, textClicked: false };
          // Find checkbox in ancestor containing "confirmo"
          const cbs = Array.from(document.querySelectorAll('input[type="checkbox"]'));
          for (const cb of cbs) {
            if (cb.checked) continue;
            let el = cb.parentElement;
            for (let d = 0; el && d < 12; el = el.parentElement, d++) {
              if ((el.textContent || '').toLowerCase().includes('confirmo')) {
                cb.scrollIntoView({ block: 'center' });
                cb.click(); cb.checked = true;
                cb.dispatchEvent(new Event('change', { bubbles: true }));
                result.clicked = true;
                return result;
              }
            }
          }
          // Fallback: click first element containing "confirmo" text
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
          let node;
          while ((node = walker.nextNode())) {
            if ((node.textContent || '').toLowerCase().includes('confirmo')) {
              const el = node.parentElement;
              if (el) { el.scrollIntoView({ block: 'center' }); el.click(); result.textClicked = true; return result; }
            }
          }
          return result;
        }).catch(() => ({ clicked: false }));
        if (xpathResult.clicked) log.info('Accessibility confirm XPath-eval: clicked checkbox');
        else if (xpathResult.textClicked) log.info('Accessibility confirm XPath-eval: clicked text element');
      } catch(xe) { log.warn('Confirm XPath error: ' + xe.message.slice(0, 50)); }
    }

    // If confirm not found, scroll to bottom and retry once (checkbox may be below fold)
    if (!confirmResult.startsWith('checked') && !confirmResult.startsWith('text-walker') &&
        !confirmResult.startsWith('custom') && !confirmResult.startsWith('warning') &&
        !confirmResult.startsWith('fallback')) {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await sleep(1000);
      const confirmRetry = await page.evaluate(() => {
        const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"], [role="checkbox"]'));
        for (const cb of checkboxes) {
          const isChecked = cb.checked || cb.getAttribute('aria-checked') === 'true';
          if (isChecked) continue;
          // Walk up to body
          for (let el = cb.parentElement, d = 0; el && el !== document.body && d < 10; el = el.parentElement, d++) {
            const t = (el.textContent || '').toLowerCase();
            if (t.includes('confirmo') || t.includes('corretas') || t.includes('novo manuscrito')) {
              cb.scrollIntoView({ block: 'center' });
              cb.click(); if (cb.tagName === 'INPUT') { cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); }
              return 'retry-checked depth=' + d + ': ' + t.trim().slice(0, 60);
            }
          }
        }
        return 'retry-not-found';
      }).catch(() => 'error');
      log.info('Accessibility confirm retry: ' + confirmRetry);
      await sleep(500);
    }

    // Editora (campo opcional da etapa de conteudo). Decisao do dono em
    // 30/09/2026: "Veloxis Editorial". So preenche se estiver vazio — nome ja
    // escrito por uma pessoa no rascunho nao e trocado.
    const editora = await page.evaluate((nome) => {
      const el = document.querySelector('#data-publisher, input[name="data[publisher]"]');
      if (!el) return 'campo ausente';
      if (String(el.value || '').trim()) return 'ja preenchida: ' + String(el.value).slice(0, 40);
      el.focus();
      el.value = nome;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      return 'preenchida';
    }, KDP_PUBLISHER).catch(() => 'erro ao preencher');
    log.info('Editora: ' + editora + ' ("' + KDP_PUBLISHER + '")');

    const step2Url = page.url();
    const step2ok = await clickKdpButton(page, [
      'Salvar e continuar', 'Save and continue', 'Salvar e Continuar',
      // Note: 'Continuar'/'Continue' intentionally OMITTED — too generic, matches "Continuar com PDF" modal
      'Próximo', 'Next', 'Salvar',
    ]);
    if (step2ok) await waitForUrlChange(page, step2Url, 20000);
    await sleep(5000);
    await screenshot(page, 'step3_start');
    const step3InitialUrl = page.url();
    log.info('Etapa 3 URL: ' + step3InitialUrl.slice(0, 80));

    // If still on Step 2 /content (validation error blocked save), retry checkbox + save once
    if (step3InitialUrl.includes('/content')) {
      log.warn('Still on /content after Step 2 save — checking for missed confirm checkbox');
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await sleep(1000);
      // Screenshot to diagnose
      await screenshot(page, 'step2_content_retry');
      const retryConfirm = await page.evaluate(() => {
        const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]'));
        for (const cb of checkboxes) {
          if (cb.checked) continue;
          for (let el = cb.parentElement, d = 0; el && el !== document.body && d < 10; el = el.parentElement, d++) {
            const t = (el.textContent || '').toLowerCase();
            if (t.includes('confirmo') || t.includes('corretas') || t.includes('manuscrito') || t.includes('capa')) {
              cb.scrollIntoView({ block: 'center' });
              cb.click(); cb.checked = true;
              cb.dispatchEvent(new Event('change', { bubbles: true }));
              return 'retry-checked d=' + d + ': ' + t.trim().slice(0, 50);
            }
          }
        }
        return 'retry-not-found';
      }).catch(() => 'error');
      log.info('Step2 retry confirm: ' + retryConfirm);
      if (retryConfirm.startsWith('retry-checked')) {
        await sleep(500);
        const step2UrlRetry = page.url();
        await clickKdpButton(page, ['Salvar e continuar', 'Save and continue', 'Salvar e Continuar', 'Próximo', 'Next']);
        await waitForUrlChange(page, step2UrlRetry, 20000).catch(() => {});
        await sleep(4000);
        log.info('Step2 retry URL: ' + page.url().slice(0, 80));
      }
    }

    // If STILL on /content, force navigate directly to /pricing (last resort)
    if (page.url().includes('/content')) {
      log.warn('Still on /content after retry — navigating directly to /pricing');
      const asinM = page.url().match(/\/title-setup\/kindle\/([A-Z0-9]{10,})\//);
      if (asinM) {
        const pricingUrl = page.url().replace(/\/content(\?.*)?$/, '/pricing');
        await page.goto(pricingUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await sleep(3000);
        log.info('Pricing URL após nav direta: ' + page.url().slice(0, 80));
      }
    }

    // ── STEP 3: Pricing ──────────────────────────────────────────────────────
    log.info('Etapa 3: Precificação — URL: ' + page.url().slice(0, 80));

    // Debug Step 3 DOM to find correct price input selectors
    const step3Debug = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input'))
        .filter(el => el.type !== 'hidden')
        .map(el => ({ type: el.type, id: el.id, name: el.name, placeholder: el.placeholder || '', value: el.value || '' }));
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], .a-button-text'))
        .filter(el => el.getBoundingClientRect?.()?.width > 0)
        .map(el => (el.textContent || el.value || '').trim().slice(0, 40));
      const pageText = (document.body.innerText || '').slice(0, 400);
      return { inputs: inputs.slice(0, 25), btns: btns.slice(0, 10), pageText };
    }).catch(() => ({}));
    log.info('Step3 DOM: ' + JSON.stringify(step3Debug).slice(0, 1000));

    // KDP Select enrollment (exclusividade) — só para versões KDP distintas/exclusivas.
    // Marca o checkbox "Cadastrar meu livro no KDP Select" antes de royalty/preço.
    if (ebook.kdpSelect) {
      const selectResult = await page.evaluate(() => {
        const cbs = Array.from(document.querySelectorAll('input[type="checkbox"]'));
        for (const cb of cbs) {
          const lbl = (cb.closest('label')?.textContent || cb.closest('div')?.textContent || '').toLowerCase();
          if (lbl.includes('kdp select')) {
            if (cb.disabled) return 'disabled: ' + lbl.slice(0, 50);
            if (cb.checked) return 'already-checked';
            cb.scrollIntoView({ block: 'center' });
            cb.click();
            cb.dispatchEvent(new Event('change', { bubbles: true }));
            return 'enrolled: checked=' + cb.checked;
          }
        }
        return 'checkbox-not-found';
      }).catch(e => 'error: ' + e.message);
      log.info('KDP Select: ' + selectResult);
      await sleep(1000);
    }

    // Publishing rights: worldwide
    await page.evaluate(() => {
      const radios = document.querySelectorAll('input[type="radio"]');
      for (const r of radios) {
        const v = (r.value || r.id || r.name || '').toUpperCase();
        const lbl = (r.labels?.[0]?.textContent || r.closest('label')?.textContent || '').toLowerCase();
        if (v === 'WORLD' || v === 'WORLDWIDE' || v.includes('WORLDWIDE') ||
            lbl.includes('worldwide') || lbl.includes('todo o mundo') || lbl.includes('mundo inteiro')) {
          r.click(); break;
        }
      }
    }).catch(() => {});
    await sleep(300);

    // Royalty pela FAIXA do preco: 70% so vale entre US$ 2,99 e 9,99 — marcar
    // 70% fora da faixa (ou 35% dentro dela) faz a pagina recusar ou pagar menos
    // do que poderia. A escolha vem de kdpRegras (testada).
    // KDP_ROYALTY=70 volta à regra por faixa (70% entre 2,99 e 9,99). Padrão: 35%,
    // como o dono configurou os rascunhos em 09/12/2026.
    const faixaRoyalty = process.env.KDP_ROYALTY === '70' ? royaltyPara(parseFloat(process.env.KDP_PRICE_USD || '2.99')) : '35_PERCENT';
    const royaltyMarcado = await page.evaluate(alvo => {
      const radios = [...document.querySelectorAll('input[type="radio"]')];
      const querido = alvo === '70_PERCENT' ? '70' : '35';
      for (const r of radios) {
        const v = String(r.value || r.id || '');
        const lbl = (r.labels?.[0]?.textContent || r.closest('label')?.textContent || '');
        if (v.includes(querido) || lbl.includes(querido + '%')) { r.click(); return v || lbl.slice(0, 20); }
      }
      return null;
    }, faixaRoyalty).catch(() => null);
    log.info('Royalty: ' + faixaRoyalty + (royaltyMarcado ? ' (marcado: ' + String(royaltyMarcado).slice(0, 20) + ')' : ' — radio nao encontrado'));
    await sleep(300);

    // Price in USD — KDP price inputs are type="text" and appear AFTER ~200 territory checkboxes
    // so selector-based fillField never reaches them (sliced at 25). Use evaluate to find all text inputs.
    // Preco base em dolar. 2,99 e o piso da faixa de 70% de royalty (0,99 so
    // rende 35%): em 23/09/2026 a tela recusou o lote com "Defina um preco
    // sugerido entre $0,99-$200,00" e "multiplos de 1 INR" porque a tabela era
    // fixa e incoerente com o preco base. Agora cada mercado sai de kdpRegras.
    const kdpUsd = parseFloat(process.env.KDP_PRICE_USD || '2.99');
    const priceUsd = (Number.isFinite(kdpUsd) && kdpUsd >= 0.99 ? kdpUsd : 2.99).toFixed(2);

    // Preco US no formato VIRGULA via TECLADO — so assim o KDP dispara a
    // auto-conversao "Com base em Amazon.com". Mesmo assim os demais mercados
    // sao preenchidos explicitamente: a conversao gera decimais em INR/JPY, que
    // a Amazon recusa.
    const MERCADOS = ['US', 'UK', 'DE', 'FR', 'ES', 'IT', 'NL', 'JP', 'CA', 'MX', 'AU', 'IN', 'BR'];
    const PRICES = {};
    for (const mk of MERCADOS) {
      const v = precoDoMercado(mk, priceUsd);
      if (v) PRICES[mk] = v;
    }
    const digitar = async (mk, val) => {
      const h = await page.evaluateHandle((m) =>
        [...document.querySelectorAll('input')].find(i => (i.name || '').includes('[' + m + '][price_vat_inclusive]') && i.type === 'text') || null, mk);
      const el = h.asElement();
      if (!el) return false;
      await el.click({ clickCount: 3 });
      await page.keyboard.press('Backspace');
      await el.type(val, { delay: 40 });
      await page.keyboard.press('Tab');
      await sleep(350);
      return true;
    };

    // Ordem importa: o US dispara a auto-conversão "Com base em Amazon.com", que
    // SOBRESCREVE os demais mercados. Preencher US primeiro e esperar assentar;
    // só depois gravar os outros 12, senão a conversão apaga nossos valores
    // (observado: UK virava 3,00 e CA/MX/AU ficavam vazios → "Use um formato de preço de 0,00").
    let filledCount = 0;
    try { if (await digitar('US', PRICES.US)) filledCount++; } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); }
    await sleep(5000);

    for (const [mk, val] of Object.entries(PRICES)) {
      if (mk === 'US') continue;
      try { if (await digitar(mk, val)) filledCount++; } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); }
    }
    await sleep(2500);

    // Re-preenche o que ficou vazio (a conversão às vezes limpa campos ao assentar)
    for (let passada = 0; passada < 2; passada++) {
      const vazios = await page.evaluate(() =>
        [...document.querySelectorAll('input')]
          .filter(i => i.type === 'text' && /\[([A-Z]{2})\]\[price_vat_inclusive\]/.test(i.name || '') && !String(i.value).trim())
          .map(i => (i.name.match(/\[([A-Z]{2})\]\[price_vat_inclusive\]/) || [])[1])
          .filter(Boolean));
      if (!vazios.length) break;
      log.warn('Preços vazios após conversão: ' + vazios.join(',') + ' — repreenchendo');
      for (const mk of vazios) { if (PRICES[mk]) { try { await digitar(mk, PRICES[mk]); } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); } } }
      await sleep(2000);
    }

    const estado = await page.evaluate(() =>
      [...document.querySelectorAll('input')]
        .filter(i => i.type === 'text' && /\[([A-Z]{2})\]\[price_vat_inclusive\]/.test(i.name || ''))
        .map(i => ((i.name.match(/\[([A-Z]{2})\]\[price_vat_inclusive\]/) || [])[1]) + '=' + i.value));
    log.info('Precos (base US$ ' + priceUsd + '): preenchidos ' + filledCount + '/' + MERCADOS.length + ' | final: ' + estado.join(' '));
    await sleep(1500);

    // Verify auto-conversion populated other marketplaces; if not, the publish will be blocked.
    const marketCount = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input[type="text"], input[type="number"]'))
        .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      const filled = inputs.filter(el => (el.value || '').trim() !== '').length;
      return { total: inputs.length, filled };
    }).catch(() => ({ total: 0, filled: 0 }));
    log.info('Price inputs after auto-conversion: ' + JSON.stringify(marketCount));

    // Log all visible text inputs for debugging
    const priceDebug = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('input[type="text"], input[type="number"]'))
        .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
        .map(el => ({ id: el.id, name: el.name, value: el.value, placeholder: el.placeholder }))
        .slice(0, 10);
    }).catch(() => []);
    log.info('Visible text inputs on pricing page: ' + JSON.stringify(priceDebug));

    await screenshot(page, 'step3_pricing');

    // Publish!
    log.info('Publicando no KDP...');
    const step3Url = page.url();
    // "Salvar e continuar" NAO publica. Ele estava nesta lista e era o que o
    // robo clicava: o rascunho era salvo, buttonClicked vinha true e os livros
    // ficavam parados como Rascunho com as tres etapas "Concluida"
    // (29/09/2026). O rotulo real em portugues e "Publicar seu eBooks Kindle",
    // que nem constava aqui.
    const published = await clickKdpButton(page, [
      'Publicar seu eBooks Kindle', 'Publicar seu eBook Kindle',
      'Publicar e-book Kindle', 'Publish Your Kindle eBook',
      'Salvar e publicar', 'Save and publish',
      'Publicar', 'Publish',
    ], 25000);
    if (published) await waitForUrlChange(page, step3Url, 15000);
    await sleep(6000);

    const finalUrl = page.url();
    // True publish: URL moved away from /pricing, /content, /details setup pages
    // Fix for false positive: ASIN in URL (e.g. /ASIN/content) is still in-setup
    // Fix for auth false positive: if still on signin page, not published
    const leftSetup = !finalUrl.includes('/pricing') && !finalUrl.includes('/content') &&
                      !finalUrl.includes('/details') && !finalUrl.includes('/title-setup/kindle/new');
    const onBookshelf = finalUrl.includes('/bookshelf');
    const notAuthPage = !isAuthUrl(finalUrl); // prevent false positive when stuck on signin
    let motivoFalha = null;
    const reallyPublished = published && (leftSetup || onBookshelf) && notAuthPage;
    log.info('Amazon KDP done! buttonClicked=' + published + ' leftSetup=' + leftSetup +
             ' bookshelf=' + onBookshelf + ' published=' + reallyPublished + ' URL: ' + finalUrl.slice(0, 80));
    // If publish didn't go through, KDP bounces back to the failing step (often
    // /details or /pricing). Scrape inline validation errors AND the labels of any
    // field flagged invalid, so we know which field blocks.
    if (!reallyPublished && (finalUrl.includes('/pricing') || finalUrl.includes('/details') || finalUrl.includes('/title-setup/kindle/new'))) {
      const diag = await page.evaluate(() => {
        const text = el => (el.textContent || '').trim();
        const sel = '.a-alert-content, .a-form-error, .a-color-error, [class*="error" i], [role="alert"], .a-alert-error';
        // Sem teto de tamanho: o aviso de conta incompleta tem ~250 caracteres
        // e o teto antigo de 200 o jogava fora, deixando so textos de ajuda
        // curtos como "causa" (30/09/2026). Longo demais vira so o comeco.
        const errors = Array.from(document.querySelectorAll(sel))
          .map(text).filter(t => t.length > 3).map(t => t.slice(0, 300));
        const flagged = Array.from(document.querySelectorAll('[aria-invalid="true"], .a-input-error input, .a-input-error textarea'))
          .map(el => {
            const lbl = el.closest('[class*="field" i], .a-row, fieldset');
            return (el.getAttribute('name') || el.getAttribute('id') || el.placeholder || '') +
                   (lbl ? ' | ' + text(lbl).slice(0, 80) : '');
          }).filter(Boolean);
        return { errors: [...new Set(errors)].slice(0, 12), flagged: [...new Set(flagged)].slice(0, 8) };
      }).catch(() => ({ errors: [], flagged: [] }));
      const step = finalUrl.includes('/pricing') ? 'pricing' : 'details';
      // O KDP devolve dezenas de avisos de tela junto com o erro de verdade:
      // sem filtrar, a causa (ex.: "Adicione uma categoria") some no meio.
      const importam = errosQueImportam(diag.errors);
      if (importam.length) log.error('Publish bloqueado — causa: ' + importam.join(' | ').slice(0, 300));
      log.warn('Publish blocked on /' + step + '. KDP errors: ' + JSON.stringify(diag.errors) +
               ' | flagged fields: ' + JSON.stringify(diag.flagged));
    }
    await screenshot(page, 'step3_done');

    // Save updated session (não no modo remoto — paths são da VPS)
    if (!USE_REMOTE) await saveSession(page);

    if (USE_REMOTE) { await page.close().catch(() => {}); await browser.disconnect(); }
    else { await browser.close(); }
    return { success: reallyPublished, url: reallyPublished ? finalUrl : null, platform: 'amazon', ...(motivoFalha ? { error: motivoFalha } : {}) };

  } catch (err) {
    log.error('Amazon error: ' + err.message);
    try {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      await page.screenshot({ path: path.join(LOGS_DIR, 'amazon_error.png') }).catch(() => {});
    } catch (erro) { erroIgnorado('agents/publisherAmazon.js:publishToAmazon', erro); }
    if (USE_REMOTE) { await browser.disconnect().catch(() => {}); }
    else { await browser.close().catch(() => {}); }
    return { success: false, error: err.message, platform: 'amazon' };
  }
}

module.exports = { publishToAmazon };
