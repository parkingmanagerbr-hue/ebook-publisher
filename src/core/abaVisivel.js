'use strict';
/**
 * Faz a aba se comportar como visivel sem trazer para a frente (quem loga pela
 * tela remota nao perde o foco).
 *
 * 28/12/2026: em aba 'hidden' o clique do puppeteer PENDURA — o KDP parava
 * depois de escolher o idioma, e as capas da Kiwify ficaram 7 dias sem gravar.
 * A emulacao vale enquanto a sessao CDP estiver aberta: nao desanexar.
 */
async function manterAbaVisivel(page, log = console) {
  try {
    const sessao = await page.createCDPSession();
    await sessao.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    return true;
  } catch (e) {
    log.warn('aba sem emulacao de foco: ' + String(e && e.message).replace(/[\r\n]+/g, ' ').slice(0, 100));
    return false;
  }
}
module.exports = { manterAbaVisivel };
