'use strict';
/**
 * tetoKdp.js — quantos livros o KDP ainda pode receber hoje.
 *
 * O publicador do KDP nao tinha teto: o laco da VPS o chama a cada volta (poucos
 * minutos) com --limite=2, e no dia em que a conta foi liberada (01/12/2026)
 * isso viraria dezenas de livros por dia — e o KDP limita titulos novos por
 * conta. O dono pediu 5 por dia. Cada TENTATIVA (cada uma abre um rascunho) vira uma linha num
 * registro em disco, e o dia e o do NEGOCIO (fuso de Sao Paulo), nunca UTC.
 */
const fs = require('fs');
const { diaDoNegocio } = require('../agents/gplayRegras');

const REGISTRO = process.env.KDP_REGISTRO || '/app/data/kdp_publicados.jsonl';
const TETO_PADRAO = 5;

/** Vagas que sobram hoje. Linha ilegivel conta como publicacao (lado seguro). Pura. */
function vagasDoDia(linhas, hoje, teto = TETO_PADRAO) {
  const usados = (Array.isArray(linhas) ? linhas : []).filter(l => {
    try { return JSON.parse(l).dia === hoje; } catch (_) { return true; }   // protocolo: ilegivel = gasto, nunca vaga a mais
  }).length;
  return Math.max(0, Math.floor(Number(teto) || 0) - usados);
}

/** Ids ja tentados hoje: livro que falhou nao volta a ocupar o topo da fila no mesmo dia. Pura. */
function idsDeHoje(linhas, hoje) {
  const ids = new Set();
  for (const l of Array.isArray(linhas) ? linhas : []) {
    try { const o = JSON.parse(l); if (o.dia === hoje && o.id) ids.add(String(o.id)); } catch (_) { /* protocolo: linha ilegivel nao nomeia livro */ }
  }
  return ids;
}

function lerRegistro(arquivo = REGISTRO, disco = fs) {
  try { return disco.readFileSync(arquivo, 'utf8').split('\n').filter(l => l.trim()); }
  catch (e) { if (e && e.code === 'ENOENT') return []; throw e; }   // ausente = nada publicado; ilegivel = para tudo
}

function anotarPublicacao(id, { arquivo = REGISTRO, disco = fs, agora = new Date() } = {}) {
  disco.appendFileSync(arquivo, JSON.stringify({ dia: diaDoNegocio(agora), id, quando: agora.toISOString() }) + '\n');
}

/** Proximo domingo 00:00 UTC (quando o KDP zera o limite semanal), em ms. Pura. */
function proximoDomingoUtc(agora = new Date()) {
  const d = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate()));
  const falta = (7 - d.getUTCDay()) % 7 || 7;   // domingo = 0; se hoje e domingo, o proximo e daqui a 7 dias
  return d.getTime() + falta * 86400000;
}

const LIMITE_SEMANAL = process.env.KDP_LIMITE_SEMANAL || '/app/data/kdp_limite_semanal.json';

/** Ate quando o KDP esta no limite semanal (ms), ou 0 se nao esta. Arquivo ausente/ilegivel = livre. */
function limiteSemanalAte(agora = Date.now(), arquivo = LIMITE_SEMANAL, disco = fs) {
  try {
    const ate = Number(JSON.parse(disco.readFileSync(arquivo, 'utf8')).ate);
    return Number.isFinite(ate) && ate > agora ? ate : 0;
  } catch (_) { return 0; }   // protocolo: sem marca = tenta (o KDP e quem recusa)
}

function marcarLimiteSemanal(agora = new Date(), arquivo = LIMITE_SEMANAL, disco = fs) {
  const ate = proximoDomingoUtc(agora);
  disco.writeFileSync(arquivo + '.tmp', JSON.stringify({ ate, marcadoEm: agora.toISOString() }));
  disco.renameSync(arquivo + '.tmp', arquivo);
  return ate;
}

function tetoDoAmbiente(env = process.env) {
  const n = Number(env.KDP_TETO_DIA);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : TETO_PADRAO;
}

module.exports = { proximoDomingoUtc, limiteSemanalAte, marcarLimiteSemanal, idsDeHoje, vagasDoDia, lerRegistro, anotarPublicacao, tetoDoAmbiente, REGISTRO, TETO_PADRAO };
