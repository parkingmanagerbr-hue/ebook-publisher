'use strict';
/**
 * Faxina dos perfis temporários do Chrome que o Puppeteer abandona.
 *
 * 22/12/2026: o disco da VPS chegou a 100% (load 359, sshd recusando conexão).
 * 15 GB eram 397 pastas /tmp/puppeteer_dev_chrome_profile-* (~115 MB cada)
 * DENTRO da camada de escrita do container — fora de volume, invisíveis ao
 * `du` de /opt/platform/data. O Puppeteer só apaga o perfil no browser.close();
 * Chrome que cai, processo morto pelo vigia ou close esquecido deixam a pasta.
 *
 * São 16 pontos do produto que abrem navegador: remendar cada um não fecha a
 * classe (o 17º volta a vazar). A trava fica na borda: tudo que casa o prefixo
 * e não é tocado há LIMITE_MS sai. Nenhuma sessão de navegador do produto dura
 * horas; um perfil assim é resto, não trabalho em andamento.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const PREFIXO = 'puppeteer_dev_chrome_profile-';
const LIMITE_MS = 3 * 60 * 60 * 1000;

/**
 * Remove os perfis velhos de `dir`. Devolve a contagem para o log de quem chama.
 * Falha num item não derruba os outros (pasta que sumiu no meio, permissão).
 */
function faxinar({ dir = os.tmpdir(), agora = Date.now(), limiteMs = LIMITE_MS } = {}) {
  const r = { encontrados: 0, removidos: 0, recentes: 0, falhas: 0, bytes: 0, erros: [] };
  let nomes;
  try {
    nomes = fs.readdirSync(dir);
  } catch (e) {
    r.falhas += 1;
    r.erros.push(`ler ${dir}: ${e.code || e.message}`);
    return r;
  }
  for (const nome of nomes) {
    if (!nome.startsWith(PREFIXO)) continue;
    r.encontrados += 1;
    const alvo = path.join(dir, nome);
    try {
      const st = fs.statSync(alvo);
      if (agora - st.mtimeMs < limiteMs) {
        r.recentes += 1;
        continue;
      }
      r.bytes += tamanho(alvo);
      fs.rmSync(alvo, { recursive: true, force: true });
      r.removidos += 1;
    } catch (e) {
      r.falhas += 1;
      r.erros.push(`${nome}: ${e.code || e.message}`);
    }
  }
  return r;
}

function tamanho(alvo) {
  const st = fs.lstatSync(alvo);
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const nome of fs.readdirSync(alvo)) total += tamanho(path.join(alvo, nome));
  return total;
}

/**
 * Roda agora e a cada `intervaloMs`. O log sai só quando houve o que apagar ou
 * falha — rodada vazia a cada hora seria ruído.
 */
function iniciar(logger, { intervaloMs = 60 * 60 * 1000, ...opcoes } = {}) {
  const rodar = () => {
    const r = faxinar(opcoes);
    if (r.removidos || r.falhas) {
      logger.info('faxina.perfis_chrome', {
        encontrados: r.encontrados,
        removidos: r.removidos,
        recentes: r.recentes,
        falhas: r.falhas,
        mb_liberados: Math.round(r.bytes / 1048576),
        erros: r.erros.slice(0, 5),
      });
    }
    return r;
  };
  const primeira = rodar();
  const relogio = setInterval(rodar, intervaloMs);
  relogio.unref();
  return { primeira, parar: () => clearInterval(relogio) };
}

module.exports = { faxinar, iniciar, PREFIXO, LIMITE_MS };
