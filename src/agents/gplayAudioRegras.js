'use strict';
/**
 * gplayAudioRegras.js — decisoes puras do audiolivro no Google Play Livros.
 * Piloto aprovado em 29/12/2026 (GGKEY:H7QRTHKE09X). Regra do dono para o texto
 * ao comprador: nunca mencionar como o audio foi produzido. Ao Google, o campo
 * Narrator declara voz sintetizada.
 */
const PRECO_AUDIO = '9.90';
const TETO_DIA_AUDIO = 10;
const DURACAO_MINIMA_S = 15 * 60;   // abaixo disso o MP3 e um pedaco do livro

/** Segundos no formato do campo Duration (HHH:MM:SS), ou null se curto/ilegivel. */
function duracaoDoGoogle(segundos) {
  const s = Math.round(Number(segundos));
  if (!Number.isFinite(s) || s < DURACAO_MINIMA_S) return null;
  const d = (n, c) => String(n).padStart(c, '0');
  return d(Math.floor(s / 3600), 3) + ':' + d(Math.floor(s / 60) % 60, 2) + ':' + d(s % 60, 2);
}

/** A descricao foi escrita para o e-book: no audiolivro ela nao pode dizer "e-book". */
function descricaoDoAudio(texto) {
  return String(texto == null ? '' : texto)
    .replace(/\b(e-?book|livro digital)(s?)\b/gi, (m, _, s) => (m[0] === m[0].toUpperCase() ? 'Audiolivro' : 'audiolivro') + s);
}

/** O que a aba Content diz do MP3 e da capa. */
function estadoDoAudio(textoDaAba) {
  const t = String(textoDaAba || '').replace(/\s+/g, ' ');
  const capa = /_frontcover\.jpg/i.test(t);
  const m = /\.mp3 (.{0,80})/i.exec(t);
  if (!m) return { audio: 'ausente', capa };
  if (/corrupt|rejected|unsupported|failed|invalid/i.test(m[1])) return { audio: 'falhou', capa, detalhe: m[1].trim() };
  return { audio: /^No Issues/i.test(m[1]) ? 'processado' : 'processando', capa };
}

/**
 * Fila: livros em portugues com MP3, sem audiolivro enviado, um por titulo.
 * Rascunho comecado vem primeiro (terminar antes de abrir outro).
 */
function filaDeAudio(linhas, temMp3) {
  const vistos = new Set();
  const feitos = new Set();
  const chave = l => String(l.title || '').trim().toLowerCase();
  for (const l of linhas || []) if (l.gplay_audio_estado && l.gplay_audio_estado !== 'rascunho') feitos.add(chave(l));
  return (linhas || [])
    .filter(l => chave(l) && /^pt/i.test(String(l.language || '')) && temMp3.has(String(l.id)))
    .filter(l => !l.gplay_audio_estado || l.gplay_audio_estado === 'rascunho')
    .sort((a, b) => (b.gplay_audio_estado === 'rascunho') - (a.gplay_audio_estado === 'rascunho'))
    .filter(l => {
      const k = chave(l);
      if (feitos.has(k) || vistos.has(k)) return false;
      vistos.add(k);
      return true;
    });
}

module.exports = { PRECO_AUDIO, TETO_DIA_AUDIO, DURACAO_MINIMA_S, duracaoDoGoogle, descricaoDoAudio, estadoDoAudio, filaDeAudio };
