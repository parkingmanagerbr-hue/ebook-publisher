'use strict';
// As funcoes de pagina vivem num template: "\s" sem barra dupla virava "s", e o
// botao "upload Upload audio file" (icone + espaco) nao era achado.
const { test } = require('node:test');
const assert = require('node:assert');
const vm = require('node:vm');
const { AJUDA } = require('../scripts/publicar_gplay');

function pagina(rotulos) {
  const clicados = [];
  const botoes = rotulos.map(r => ({ textContent: r, getBoundingClientRect: () => ({ width: 10, height: 10 }), click: () => clicados.push(r) }));
  const window = {};
  vm.runInNewContext(AJUDA, { window, document: { querySelectorAll: () => botoes }, Node: {} });
  return { gp: window.__gp, clicados };
}

test('acha botao com icone separado por espaco', () => {
  const p = pagina(['upload Upload audio file ']);
  assert.strictEqual(p.gp.clicar('Upload audio file'), true);
  assert.deepStrictEqual(p.clicados, ['upload Upload audio file ']);
});

test('prefixo que nao e icone continua recusado', () => {
  const p = pagina(['Save & Continue']);
  assert.strictEqual(p.gp.clicar('Continue'), false);
});
