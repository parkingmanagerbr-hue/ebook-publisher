'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { obterSegredo, podeCadastrar, exigirLoginNoSocket } = require('../src/core/segredoJwt');

const pasta = () => fs.mkdtempSync(path.join(os.tmpdir(), 'segredo-'));

test('usa o segredo configurado e recusa os que estão no repositório', () => {
  const arq = path.join(pasta(), 'sub', '.jwt-secret');
  assert.strictEqual(obterSegredo({ JWT_SECRET: 'meu' }, arq), 'meu');
  assert.ok(!fs.existsSync(arq));
  const gerado = obterSegredo({ JWT_SECRET: 'genia-ebook-secret-2026-change-in-prod' }, arq);
  assert.match(gerado, /^[0-9a-f]{96}$/);
  assert.strictEqual(obterSegredo({}, arq), gerado, 'o mesmo depois de reiniciar');
});

test('pasta impossível de gravar é erro, não segredo público', () => {
  const arq = path.join(pasta(), 'x'); fs.mkdirSync(arq);
  assert.throws(() => obterSegredo({}, arq));
});

test('cadastro: aberto só para o primeiro', () => {
  const token = 'Bearer ' + jwt.sign({ id: 1 }, 's');
  assert.deepStrictEqual([podeCadastrar(0, undefined, 's'), podeCadastrar(1, undefined, 's'), podeCadastrar(1, token, 's'), podeCadastrar(1, token, 'outro')], [true, false, true, false]);
});

test('tempo real exige login', () => {
  const entrar = (token) => { let erro; const s = { handshake: { auth: { token } } }; exigirLoginNoSocket('s')(s, (e) => { erro = e; }); return [erro === undefined, s.user?.id]; };
  assert.deepStrictEqual(entrar(jwt.sign({ id: 7 }, 's')), [true, 7]);
  assert.deepStrictEqual(entrar('forjado'), [false, undefined]);
  assert.deepStrictEqual(entrar(undefined), [false, undefined]);
});
