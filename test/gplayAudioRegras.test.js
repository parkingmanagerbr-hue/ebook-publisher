'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const A = require('../src/agents/gplayAudioRegras');

test('duracao: formato do campo do Google; curto ou ilegivel nao sobe', () => {
  assert.strictEqual(A.duracaoDoGoogle(3095.4), '000:51:35');
  assert.strictEqual(A.duracaoDoGoogle(3661), '001:01:01');
  assert.strictEqual(A.duracaoDoGoogle(900), '000:15:00');
  assert.strictEqual(A.duracaoDoGoogle(899), null);
  assert.strictEqual(A.duracaoDoGoogle(NaN), null);
});

test('descricao do audiolivro nao chama o produto de e-book', () => {
  assert.strictEqual(A.descricaoDoAudio('Este e-book prático. E-books ajudam. Um ebook. O livro digital.'),
    'Este audiolivro prático. Audiolivros ajudam. Um audiolivro. O audiolivro.');
  assert.strictEqual(A.descricaoDoAudio(null), '');
});

test('estado da aba Content: ausente, processando, processado e recusado', () => {
  assert.deepStrictEqual(A.estadoDoAudio('Content and Cover'), { audio: 'ausente', capa: false });
  assert.deepStrictEqual(A.estadoDoAudio(null), { audio: 'ausente', capa: false });
  assert.strictEqual(A.estadoDoAudio('GGKEYX_1of1.mp3\nNo Issues 000:51:35').audio, 'processado');
  assert.strictEqual(A.estadoDoAudio('GGKEYX_1of1.mp3 Processing').audio, 'processando');
  const r = A.estadoDoAudio('GGKEYX_1of1.mp3 File is corrupt GGKEY:X_frontcover.jpg');
  assert.strictEqual(r.audio, 'falhou');
  assert.strictEqual(r.capa, true);
  assert.ok(r.detalhe.startsWith('File is corrupt'));
});

test('fila: so portugues com MP3, um por titulo, nada ja enviado, rascunho primeiro', () => {
  const l = (id, title, extra = {}) => ({ id, title, language: 'pt-BR', ...extra });
  const linhas = [
    l('1', 'Novo'), l('2', 'Sem arquivo'), l('3', 'Ingles', { language: 'en' }), l('4', 'Meu', { gplay_audio_estado: 'rascunho' }),
    l('5', 'Ja foi'), l('6', 'ja foi ', { gplay_audio_estado: 'enviado' }), l('7', 'novo'), l('8', ''), l('9', 'Sem idioma', { language: null }),
  ];
  const mp3 = new Set(['1', '3', '4', '5', '6', '7', '8', '9']);
  assert.deepStrictEqual(A.filaDeAudio(linhas, mp3).map(x => x.id), ['4', '1']);
  assert.deepStrictEqual(A.filaDeAudio(null, mp3), []);
});
