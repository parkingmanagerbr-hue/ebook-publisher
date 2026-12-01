'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { vagasDoDia, lerRegistro, anotarPublicacao, tetoDoAmbiente, idsDeHoje, proximoDomingoUtc, limiteSemanalAte, marcarLimiteSemanal } = require('../src/core/tetoKdp');

const linha = (dia, id = 'x') => JSON.stringify({ dia, id });

test('conta so as publicacoes do dia; as de ontem nao gastam vaga', () => {
  const linhas = [linha('2026-11-30'), linha('2026-11-30'), linha('2026-12-01'), linha('2026-12-01')];
  assert.strictEqual(vagasDoDia(linhas, '2026-12-01', 5), 3);
  assert.strictEqual(vagasDoDia(linhas, '2026-12-02', 5), 5);
});

test('teto atingido ou passado: zero vagas, nunca negativo', () => {
  const cinco = Array.from({ length: 5 }, () => linha('2026-12-01'));
  assert.strictEqual(vagasDoDia(cinco, '2026-12-01', 5), 0);
  assert.strictEqual(vagasDoDia(cinco.concat(linha('2026-12-01')), '2026-12-01', 5), 0);
});

test('linha ilegivel conta como gasta (lado seguro)', () => {
  assert.strictEqual(vagasDoDia(['{quebrado', linha('2026-12-01')], '2026-12-01', 3), 1);
});

test('teto do ambiente: numero vale, lixo e negativo caem no padrao 5', () => {
  assert.strictEqual(tetoDoAmbiente({ KDP_TETO_DIA: '2' }), 2);
  assert.strictEqual(tetoDoAmbiente({ KDP_TETO_DIA: '0' }), 0);
  assert.strictEqual(tetoDoAmbiente({}), 5);
  assert.strictEqual(tetoDoAmbiente({ KDP_TETO_DIA: 'abc' }), 5);
  assert.strictEqual(tetoDoAmbiente({ KDP_TETO_DIA: '-1' }), 5);
});

test('registro: ausente e vazio, anotar usa o dia de Sao Paulo (23h de la ja e o dia seguinte em UTC)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teto-kdp-'));
  const arq = path.join(dir, 'kdp.jsonl');
  assert.deepStrictEqual(lerRegistro(arq), []);
  anotarPublicacao('livro-1', { arquivo: arq, agora: new Date('2026-12-02T02:30:00Z') });   // 23h30 de 01/12 em Sao Paulo
  const linhas = lerRegistro(arq);
  assert.strictEqual(linhas.length, 1);
  assert.strictEqual(JSON.parse(linhas[0]).dia, '2026-12-01');
  assert.strictEqual(vagasDoDia(linhas, '2026-12-01', 5), 4);
});

test('ids ja tentados hoje: so os de hoje, e linha ilegivel nao nomeia ninguem', () => {
  const linhas = [JSON.stringify({ dia: '2026-12-01', id: 'a' }), JSON.stringify({ dia: '2026-11-30', id: 'b' }), '{quebrado', JSON.stringify({ dia: '2026-12-01', id: 'c' })];
  assert.deepStrictEqual([...idsDeHoje(linhas, '2026-12-01')].sort(), ['a', 'c']);
  assert.strictEqual(idsDeHoje(linhas, '2026-12-02').size, 0);
  assert.strictEqual(idsDeHoje(undefined, '2026-12-01').size, 0);
});

test('proximo domingo 00:00 UTC: terca vai para o domingo, e domingo vai para o domingo seguinte', () => {
  const dom = ms => new Date(ms).toISOString();
  assert.strictEqual(dom(proximoDomingoUtc(new Date('2026-12-01T20:00:00Z'))), '2026-12-06T00:00:00.000Z');   // terca
  assert.strictEqual(dom(proximoDomingoUtc(new Date('2026-12-05T23:59:00Z'))), '2026-12-06T00:00:00.000Z');   // sabado
  assert.strictEqual(dom(proximoDomingoUtc(new Date('2026-12-06T00:00:00Z'))), '2026-12-13T00:00:00.000Z');   // domingo
  assert.strictEqual(dom(proximoDomingoUtc(new Date('2026-12-06T10:00:00Z'))), '2026-12-13T00:00:00.000Z');
});

test('limite semanal: marcado bloqueia ate o domingo, depois libera; arquivo ausente ou lixo = livre', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limite-kdp-'));
  const arq = path.join(dir, 'limite.json');
  assert.strictEqual(limiteSemanalAte(Date.now(), arq), 0);
  const ate = marcarLimiteSemanal(new Date('2026-12-01T20:00:00Z'), arq);
  assert.strictEqual(new Date(ate).toISOString(), '2026-12-06T00:00:00.000Z');
  assert.strictEqual(limiteSemanalAte(Date.parse('2026-12-03T12:00:00Z'), arq), ate);
  assert.strictEqual(limiteSemanalAte(Date.parse('2026-12-06T00:00:01Z'), arq), 0);
  fs.writeFileSync(arq, 'lixo');
  assert.strictEqual(limiteSemanalAte(Date.parse('2026-12-03T12:00:00Z'), arq), 0);
});
