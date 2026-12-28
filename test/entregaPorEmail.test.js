'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { decidir, mesmoTitulo } = require('../scripts/entregaPorEmail');
const { corpoDeAjuste } = require('../src/agents/caktoApiRegras');

const livro = { id: 'aaaaaaaa-1', title: 'Lei da Atração', pdf_path: '/x.pdf' };
const produto = extra => ({ status: 'active', name: 'Lei da Atração', contentDeliveries: ['external'], emailAccessLink: 'https://x/entrega/t', ...extra });
const ctx = extra => ({ livroDoLink: livro, substituto: null, temPdf: () => true, urlDe: id => 'https://x/entrega/' + id, ...extra });

test('produto com link bom passa a enviar por e-mail, sem mexer no link', () => {
  assert.deepStrictEqual(decidir(produto(), ctx()).mudar, { contentDeliveries: ['emailAccess'] });
});

test('ja por e-mail e com link bom nao grava nada', () => {
  assert.strictEqual(decidir(produto({ contentDeliveries: ['emailAccess'] }), ctx()).mudar, undefined);
});

test('link de OUTRO livro e trocado pelo do livro de mesmo titulo', () => {
  const d = decidir(produto(), ctx({ livroDoLink: { ...livro, title: 'Outro' }, substituto: { ...livro, id: 'bbbbbbbb-2' } }));
  assert.strictEqual(d.mudar.emailAccessLink, 'https://x/entrega/bbbbbbbb-2');
});

test('sem arquivo para entregar o produto sai de venda', () => {
  assert.deepStrictEqual(decidir(produto(), ctx({ temPdf: () => false })).mudar, { status: 'waiting_config' });
});

test('fora do ar e link de terceiro nao sao tocados', () => {
  assert.strictEqual(decidir(produto({ status: 'waiting_config' }), ctx()).mudar, undefined);
  assert.strictEqual(decidir(produto({ emailAccessLink: 'https://drive.google.com/x' }), ctx()).mudar, undefined);
});

test('titulo cortado conta como o mesmo; titulo curto parecido nao', () => {
  const longo = 'Guia Pratico de Organizacao Financeira para Pequenos Negocios no Brasil Hoje';
  assert.ok(mesmoTitulo(longo.slice(0, 60), longo));
  assert.ok(!mesmoTitulo('Lei da', 'Lei da Atração'));
});

test('produto novo nasce com envio por e-mail', () => {
  assert.deepStrictEqual(corpoDeAjuste({}, { entrega: 'https://x/entrega/t' }).contentDeliveries, ['emailAccess']);
});

// 26/12/2026: tres produtos vendidos foram pausados porque o nome na Cakto e
// "titulo: subtitulo" (as vezes cortado) e a regra so aceitava o titulo.
test('nome "titulo: subtitulo" cortado e o mesmo livro', () => {
  const l = { ...livro, title: 'Devocional Diário', subtitle: 'Transforme sua vida com reflexões e práticas' };
  const d = decidir(produto({ name: 'Devocional Diário: Transforme sua vida com ref' }), ctx({ livroDoLink: l }));
  assert.deepStrictEqual(d.mudar, { contentDeliveries: ['emailAccess'] });
});

test('link que abre um PDF nunca leva a pausa, mesmo com titulo diferente', () => {
  const d = decidir(produto({ name: 'Outro Assunto' }), ctx());
  assert.strictEqual(d.acao, 'titulo-diferente');
  assert.strictEqual(d.mudar, undefined);
});
