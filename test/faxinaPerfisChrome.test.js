'use strict';
/**
 * Perfis do Chrome abandonados encheram o disco da VPS (15 GB, 22/12/2026).
 * A faxina apaga só o que é perfil do Puppeteer E está parado há horas.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const F = require('../src/agents/faxinaPerfisChrome');

const HORA = 60 * 60 * 1000;

function cenario(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faxina-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agora = Date.now();
  const criar = (nome, idadeH, bytes = 10) => {
    const p = path.join(dir, nome);
    fs.mkdirSync(path.join(p, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(p, 'Default', 'Cookies'), Buffer.alloc(bytes));
    const quando = (agora - idadeH * HORA) / 1000;
    fs.utimesSync(p, quando, quando);
    return p;
  };
  return { dir, agora, criar };
}

test('apaga o perfil velho, guarda o recente e o que não é perfil', (t) => {
  const { dir, agora, criar } = cenario(t);
  const velho = criar(F.PREFIXO + 'AAA', 5, 2048);
  const recente = criar(F.PREFIXO + 'BBB', 1);
  const alheio = criar('outra-pasta-qualquer', 50);

  const r = F.faxinar({ dir, agora });

  assert.strictEqual(fs.existsSync(velho), false);
  assert.strictEqual(fs.existsSync(recente), true);
  assert.strictEqual(fs.existsSync(alheio), true);
  assert.strictEqual(r.encontrados, 2);
  assert.strictEqual(r.removidos, 1);
  assert.strictEqual(r.recentes, 1);
  assert.strictEqual(r.falhas, 0);
  assert.strictEqual(r.bytes, 2048);
});

test('o limite é o de 3 horas: 2h50 fica, 3h10 sai', (t) => {
  const { dir, agora, criar } = cenario(t);
  const quase = criar(F.PREFIXO + 'quase', 2 + 50 / 60);
  const passou = criar(F.PREFIXO + 'passou', 3 + 10 / 60);
  F.faxinar({ dir, agora });
  assert.strictEqual(fs.existsSync(quase), true);
  assert.strictEqual(fs.existsSync(passou), false);
  assert.strictEqual(F.LIMITE_MS, 10800000);
});

test('pasta ilegível vira falha contada, não exceção', () => {
  const r = F.faxinar({ dir: path.join(os.tmpdir(), 'nao-existe-' + process.pid) });
  assert.strictEqual(r.falhas, 1);
  assert.strictEqual(r.removidos, 0);
  assert.match(r.erros[0], /ENOENT/);
});

test('item que some no meio não derruba os outros', (t) => {
  const { dir, agora, criar } = cenario(t);
  criar(F.PREFIXO + 'a', 5);
  criar(F.PREFIXO + 'b', 5);
  const original = fs.statSync;
  let chamadas = 0;
  t.mock.method(fs, 'statSync', (p, ...resto) => {
    chamadas += 1;
    if (chamadas === 1) { const e = new Error('sumiu'); e.code = 'ENOENT'; throw e; }
    return original(p, ...resto);
  });
  const r = F.faxinar({ dir, agora });
  assert.strictEqual(r.falhas, 1);
  assert.strictEqual(r.removidos, 1);
  assert.match(r.erros[0], /ENOENT/);
});

test('erro sem código usa a mensagem', (t) => {
  const { dir, agora, criar } = cenario(t);
  criar(F.PREFIXO + 'x', 5);
  const trava = t.mock.method(fs, 'rmSync', () => { throw new Error('disco travado'); });
  const r = F.faxinar({ dir, agora });
  trava.mock.restore(); // a limpeza do teste também usa rmSync
  assert.match(r.erros[0], /disco travado/);
});

test('pasta ilegível sem código de erro usa a mensagem', (t) => {
  t.mock.method(fs, 'readdirSync', () => { throw new Error('sem acesso'); });
  const r = F.faxinar({ dir: '/qualquer' });
  assert.match(r.erros[0], /sem acesso/);
});

test('iniciar registra só quando apagou algo, e para o relógio', (t) => {
  const { dir, agora, criar } = cenario(t);
  const linhas = [];
  const logger = { info: (ev, dados) => linhas.push({ ev, dados }) };

  const vazio = F.iniciar(logger, { dir, agora, intervaloMs: 1e9 });
  vazio.parar();
  assert.strictEqual(linhas.length, 0);

  criar(F.PREFIXO + 'velho', 4, 3 * 1048576);
  const cheio = F.iniciar(logger, { dir, agora, intervaloMs: 1e9 });
  cheio.parar();
  assert.strictEqual(cheio.primeira.removidos, 1);
  assert.strictEqual(linhas.length, 1);
  assert.strictEqual(linhas[0].ev, 'faxina.perfis_chrome');
  assert.strictEqual(linhas[0].dados.mb_liberados, 3);
  assert.strictEqual(linhas[0].dados.removidos, 1);
});

test('iniciar roda de novo no intervalo', async (t) => {
  const { dir, agora, criar } = cenario(t);
  const linhas = [];
  const logger = { info: (ev) => linhas.push(ev) };
  const h = F.iniciar(logger, { dir, agora, intervaloMs: 20 });
  t.after(h.parar);
  criar(F.PREFIXO + 'depois', 9);
  await new Promise((ok) => setTimeout(ok, 80));
  assert.ok(linhas.length >= 1, 'a segunda rodada deveria ter apagado o perfil novo');
});

test('padrões: tmp do sistema e relógio real', (t) => {
  // o tmp do sistema é desviado para a pasta do teste: o teste não apaga nada da máquina
  const { dir, criar } = cenario(t);
  t.mock.method(os, 'tmpdir', () => dir);
  const velho = criar(F.PREFIXO + 'padrao', 4);
  const r = F.faxinar();
  assert.strictEqual(r.removidos, 1);
  assert.strictEqual(fs.existsSync(velho), false);
  const h = F.iniciar({ info() {} });
  h.parar();
  assert.strictEqual(h.primeira.encontrados, 0);
});
