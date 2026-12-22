'use strict';
/**
 * Registro de erro que o código decidiu ignorar. O fluxo segue igual; o que muda é que a falha
 * deixa rastro. Para não encher o log em laços, registra a 1ª ocorrência de cada lugar e depois
 * uma a cada 100. Nunca lança: log não pode derrubar quem já tratou o erro.
 */
const contagem = new Map();
const A_CADA = 100;
let logger = null;

function erroIgnorado(onde, erro) {
  try {
    const n = (contagem.get(onde) || 0) + 1;
    contagem.set(onde, n);
    if (n !== 1 && n % A_CADA !== 0) return;
    const motivo = String((erro && erro.message) || erro).slice(0, 300);
    if (!logger) logger = require('../core/logger').createLogger('erro-ignorado');
    logger.warn(`erro ignorado em ${onde}: ${motivo}`, { ocorrencias: n });
  } catch (_) { /* sem logger disponível não há onde registrar */ }
}

module.exports = { erroIgnorado, A_CADA };
