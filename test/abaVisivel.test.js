'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { manterAbaVisivel } = require('../src/core/abaVisivel');

test('liga a emulacao de foco na aba', async () => {
  const enviados = [];
  const page = { createCDPSession: async () => ({ send: async (m, p) => enviados.push([m, p]) }) };
  assert.strictEqual(await manterAbaVisivel(page), true);
  assert.deepStrictEqual(enviados, [['Emulation.setFocusEmulationEnabled', { enabled: true }]]);
});

test('falha nao derruba a publicacao, mas fica no log', async () => {
  const avisos = [];
  assert.strictEqual(await manterAbaVisivel({ createCDPSession: async () => { throw new Error('x'); } }, { warn: m => avisos.push(m) }), false);
  assert.strictEqual(avisos.length, 1);
});

test('o publicador do KDP acorda a aba que abre', () => {
  const s = fs.readFileSync(require.resolve('../src/agents/publisherAmazon'), 'utf8');
  assert.match(s, /browser\.newPage\(\);\s+await manterAbaVisivel\(page, log\);/);
});
