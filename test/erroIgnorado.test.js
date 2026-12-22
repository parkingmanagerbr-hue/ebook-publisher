'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const logger = require('../src/core/logger');

const avisos = [];
let quebrado = false;
logger.createLogger = () => ({ warn: (...a) => { if (quebrado) throw new Error('log fora'); avisos.push(a); } });
const { erroIgnorado, A_CADA } = require('../src/utils/erroIgnorado');

test('erroIgnorado registra o lugar e o motivo na primeira vez', () => {
  erroIgnorado('a.js:f', new Error('disco cheio'));
  assert.match(avisos[0][0], /a\.js:f: disco cheio/);
  assert.deepEqual(avisos[0][1], { ocorrencias: 1 });
});

test('erroIgnorado em laco registra uma a cada cem', () => {
  avisos.length = 0;
  for (let i = 0; i < A_CADA; i++) erroIgnorado('b.js:laco', 'x');
  assert.equal(avisos.length, 2);
});

test('erroIgnorado nao derruba quem chamou quando o log falha', () => {
  quebrado = true;
  assert.doesNotThrow(() => erroIgnorado('c.js:f', new Error('x')));
});
