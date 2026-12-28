'use strict';
// A rodada terminava em "publicados is not defined": o contador era declarado
// dentro do try e lido depois dele (28/12/2026). Publicava e caia no resumo.
const { test } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');

function falso(modulo, exports) {
  const id = require.resolve(modulo);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

test('a rodada da Kiwify chega ao resumo depois do laco', async () => {
  const pagina = { close: async () => {} };
  falso('puppeteer-core', { connect: async () => ({ newPage: async () => pagina, disconnect() {} }) });
  falso('../src/agents/publisherKiwify', { credenciais: async () => ({}), publicarNaKiwify: async () => { throw new Error('dry-run nao publica'); } });
  falso('../src/core/navegadorLocal', { portasCandidatas: () => [1], escolherPorta: async () => 1 });
  falso('../src/core/modoServidor', {
    noServidor: () => false,
    rodarAqui: () => '',
  });
  const cp = require('child_process');
  const original = cp.execFileSync;
  cp.execFileSync = () => '@@' + JSON.stringify([{ id: 'abc', title: 'Livro', language: 'pt-BR', price: 5 }]);
  process.env.KIWIFY_REGISTRO = path.join(os.tmpdir(), 'kiwify-resumo-' + process.pid + '.jsonl');
  process.argv.push('--dry-run', '--limite=1');
  try {
    const { principal } = require('../scripts/publicar_kiwify');
    assert.deepStrictEqual(await principal(), { publicados: 0, falhas: 0, recusados: 0 });
  } finally {
    cp.execFileSync = original;
  }
});
