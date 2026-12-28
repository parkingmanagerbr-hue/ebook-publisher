'use strict';
/**
 * @napi-rs/canvas 0.1.100 derrubava o PROCESSO (SIGSEGV dentro do skia) ao abrir
 * uma imagem depois de uma codificacao assincrona -- medido em 28/12/2026: 27
 * quedas em 200 processos curtos, em PNG, JPEG e WebP. E o caminho da capa
 * (capaJpeg codifica, qualityAgent abre). Roda num processo filho: queda nativa
 * nao e excecao que o teste consiga pegar.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const FILHO = `
const { createCanvas, loadImage } = require(process.argv[1]);
(async () => {
  const fs = require('fs');
  const tela = () => { const c = createCanvas(256, 256), x = c.getContext('2d');
    for (let i = 0; i < 64; i++) { x.fillStyle = 'rgb(' + i * 3 + ',90,' + i * 2 + ')'; x.fillRect((i % 8) * 32, (i >> 3) * 32, 32, 32); }
    return c; };
  const webp = process.argv[2] + '/a.webp';
  fs.writeFileSync(webp, await tela().encode('webp'));
  for (let i = 0; i < 150; i++) {
    await tela().encode(['png', 'jpeg', 'webp'][i % 3]);
    const img = await loadImage(webp);
    createCanvas(32, 32).getContext('2d').drawImage(img, 0, 0, 32, 32);
  }
  process.stdout.write('fim');
})();
`;

test('codificar e abrir imagens em sequencia nao derruba o processo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-'));
  try {
    for (let rodada = 0; rodada < 16; rodada++) {
      const r = spawnSync(process.execPath, ['-e', FILHO, require.resolve('@napi-rs/canvas'), dir],
        { encoding: 'utf8', timeout: 120000 });
      assert.deepStrictEqual({ sinal: r.signal, saida: r.status, fim: r.stdout },
        { sinal: null, saida: 0, fim: 'fim' }, 'rodada ' + rodada + ': ' + String(r.stderr).slice(0, 300));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
