'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { subtituloQueCabe } = require('../src/agents/kdpRegras');
const { linhaDeAudiolivro } = require('../src/agents/gplayRegras');

// KDP recusa titulo + subtitulo acima de 200 caracteres (4 de 5 livros, 28/12/2026).
test('subtitulo que ja cabe nao muda', () => {
  assert.strictEqual(subtituloQueCabe('Titulo', 'Um guia curto'), 'Um guia curto');
});

test('subtitulo longo e cortado em palavra inteira e a soma cabe', () => {
  const titulo = 'T'.repeat(150);
  const s = subtituloQueCabe(titulo, 'Como organizar o estoque do restaurante e reduzir o desperdicio na cozinha');
  assert.strictEqual(s, 'Como organizar o estoque do restaurante');
  assert.ok(titulo.length + s.length <= 198);
});

test('sem espaco util, o subtitulo sai', () => {
  assert.strictEqual(subtituloQueCabe('T'.repeat(195), 'Como organizar o estoque'), '');
  assert.strictEqual(subtituloQueCabe('Titulo', null), '');
  assert.strictEqual(subtituloQueCabe(null, 'Um guia curto'), 'Um guia curto');
});

// O audiolivro tem o mesmo titulo do e-book: nao pode ser adotado como ele.
test('linha de audiolivro e reconhecida pelo formato, nao pelo titulo', () => {
  assert.strictEqual(linhaDeAudiolivro('Fadiga Zero GGKEY:H7QRTHKE09X , Veloxis Editorial Dec 28, 2026 Audiobook R$9.90 Needs action'), true);
  assert.strictEqual(linhaDeAudiolivro('Guia do Audiobook GGKEY:ZSC6EZC01HB Veloxis Editorial Dec 28, 2026 Ebook R$4.99 Live'), false);
});
