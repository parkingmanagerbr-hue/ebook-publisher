/**
 * Segredo que assina o login do painel.
 *
 * O padrão antigo está no repositório: com ele, qualquer um assinava um token de administrador.
 * Sem JWT_SECRET próprio, gera um aleatório e guarda em data/ (sobrevive ao restart e não vai ao git).
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PUBLICOS = new Set(['genia-ebook-secret-2026-change-in-prod', 'genia-ebook-secret-mude-em-producao']);
const ARQUIVO = path.join(__dirname, '../../data/.jwt-secret');

function obterSegredo(env = process.env, arquivo = ARQUIVO) {
  if (env.JWT_SECRET && !PUBLICOS.has(env.JWT_SECRET)) return env.JWT_SECRET;
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  try {
    // 'wx' não sobrescreve: se dois processos subirem juntos, os dois usam o que gravou primeiro.
    fs.writeFileSync(arquivo, crypto.randomBytes(48).toString('hex'), { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  return fs.readFileSync(arquivo, 'utf8').trim();
}

/** Cadastro: o primeiro é o dono; depois disso, só quem já está logado cria outro acesso. */
function podeCadastrar(totalDeUsuarios, authorization, segredo, jwt = require('jsonwebtoken')) {
  if (totalDeUsuarios === 0) return true;
  try {
    jwt.verify(String(authorization || '').replace('Bearer ', ''), segredo);
    return true;
  } catch {
    return false;
  }
}

/** Conexão em tempo real: publica e cancela fila, então exige o mesmo login das rotas. */
function exigirLoginNoSocket(segredo, jwt = require('jsonwebtoken')) {
  return (socket, next) => {
    try {
      socket.user = jwt.verify(String(socket.handshake?.auth?.token || ''), segredo);
      next();
    } catch {
      next(new Error('Token inválido'));
    }
  };
}

module.exports = { obterSegredo, podeCadastrar, exigirLoginNoSocket };
