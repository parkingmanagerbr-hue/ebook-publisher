'use strict';
/**
 * travaLocal.js — um publicador por loja, venha de onde vier.
 *
 * 26/09/2026, medido no catalogo: 27 dos 110 produtos criados no dia na
 * Hotmart tinham TITULO REPETIDO, alguns em triplicata. A causa nao era a
 * fila: eram DOIS publicadores no mesmo Chrome — a tarefa agendada
 * `GENIA-Hotmart` (publicar_local --limite=6, a cada 30 min) e um lote lancado
 * a mao (--limite=18). Cada um leu a fila no seu inicio; o livro que o outro
 * publicou no meio do caminho ainda estava "pendente" para ele.
 *
 * (Os 39 duplicados de 24/09 tinham a mesma cara: ids consecutivos, mesmo
 * titulo. Na epoca foi tratado como falha de leitura de catalogo.)
 *
 * Produto duplicado em marketplace nao se desfaz sozinho — e a trava tem de
 * estar no PROGRAMA, nao em quem o chama: quem esquece de travar e sempre a
 * chamada nova.
 *
 * A trava e um arquivo. Vence por IDADE porque o dono pode morrer sem soltar
 * (container recriado, maquina reiniciada, Ctrl+C): trava eterna para a
 * publicacao para sempre, e isso e pior que o risco que ela evita.
 */
const { erroIgnorado } = require('../utils/erroIgnorado');
const fs = require('fs');
const os = require('os');
const path = require('path');

/** Quanto tempo uma trava abandonada ainda vale. Lote longo cabe folgado. */
const VALIDADE_MS = 2 * 60 * 60 * 1000;

/**
 * O disco, atras de tres funcoes. Existe para o teste poder encenar a corrida
 * entre dois processos (a trava que some entre a recusa e a leitura, o rival
 * que chega primeiro) — que e justamente o caso que a trava existe para tratar
 * e que nao da para reproduzir com arquivo de verdade.
 */
const DISCO = {
  /**
   * Cria o arquivo so se ele NAO existir. Devolve false se ja havia.
   * Grava DENTRO quem travou e quando: sem isso, "ja existe uma publicacao em
   * andamento" nao diz de quem, e o diagnostico vira adivinhacao.
   */
  criar(arquivo, dono) {
    let fd;
    try { fd = fs.openSync(arquivo, 'wx'); }
    catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
    try { fs.writeSync(fd, JSON.stringify(dono || {})); } finally { fs.closeSync(fd); }
    return true;
  },
  /** Quando o arquivo foi criado, ou null se ele nao esta mais la. */
  quando(arquivo) {
    try { return fs.statSync(arquivo).mtimeMs; } catch (_) { return null; }
  },
  /** Quem travou, como ficou gravado. Vazio quando nao da para saber. */
  dono(arquivo) {
    try { return JSON.parse(fs.readFileSync(arquivo, 'utf8')); } catch (_) { return null; }
  },
  remover(arquivo) {
    try { fs.unlinkSync(arquivo); } catch (_) { erroIgnorado('core/travaLocal.js:remover', _); /* outro ja tirou */ }
  },
  /**
   * O processo ainda existe? Sinal 0 nao mata nada: so pergunta.
   * ESRCH e a UNICA resposta que prova a morte. EPERM (existe, e de outro
   * usuario) e qualquer erro estranho contam como vivo — "nao consegui
   * verificar" tem de bloquear, nunca liberar.
   */
  vivo(pid) {
    try { process.kill(pid, 0); return true; }
    catch (e) { return !(e && e.code === 'ESRCH'); }
  },
};

/**
 * O dono da trava morreu comprovadamente? Pura (quem pergunta ao sistema e
 * `vivo`, injetado).
 *
 * 30/09/2026: o Windows travou as 00:34 e reiniciou; o publicador morreu no
 * meio do lote e a trava ficou com um pid que nao existia mais. So a idade a
 * liberaria — duas horas de publicacao parada depois de a maquina voltar.
 *
 * Pid reaproveitado depois do reinicio pode fazer um morto parecer vivo; isso
 * so atrasa (cai na validade por idade). O contrario — vivo parecer morto —
 * duplicaria produto, e por isso qualquer duvida conta como vivo.
 */
function donoMorreu(dono, vivo) {
  if (!dono || typeof dono !== 'object') return false;
  const pid = Number(dono.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try { return vivo(pid) === false; } catch (_) { return false; }
}

/** Quem esta com a trava, em uma linha, para o log. Pura. */
function descreverDono(dono) {
  if (!dono || typeof dono !== 'object') return 'dono desconhecido';
  const o = String(dono.o_que == null ? '?' : dono.o_que).replace(new RegExp('[' + String.fromCharCode(13, 10, 9) + ']+', 'g'), ' ').slice(0, 40);
  return o + ' (pid ' + (dono.pid == null ? '?' : dono.pid) + ', desde ' + (dono.desde || '?') + ')';
}

/** Quem esta segurando a trava desta loja agora, ou null. */
function donoDaTrava(nome, opcoes = {}) {
  const disco = opcoes.disco || DISCO;
  return disco.dono(caminhoDaTrava(nome, opcoes.pasta));
}

/** Onde mora a trava desta loja. Nome vira nome de arquivo, sem sair da pasta. */
function caminhoDaTrava(nome, pasta) {
  const base = pasta || process.env.TRAVA_DIR || os.tmpdir();
  return path.join(base, 'publicador-' + String(nome).replace(/[^a-z0-9_-]/gi, '_') + '.lock');
}

/**
 * Tenta travar. Devolve a funcao que solta, ou `null` se ja ha outro rodando.
 *
 * `opcoes.agora`, `opcoes.validadeMs` e `opcoes.disco` existem para o teste
 * medir a expiracao e a corrida sem esperar duas horas nem subir dois
 * processos.
 */
function travar(nome, opcoes = {}) {
  const disco = opcoes.disco || DISCO;
  const arquivo = caminhoDaTrava(nome, opcoes.pasta);
  const agora = opcoes.agora || Date.now();
  const validade = opcoes.validadeMs == null ? VALIDADE_MS : opcoes.validadeMs;
  const avisar = opcoes.avisar || (() => {});

  const eu = { pid: process.pid, desde: new Date(agora).toISOString(), o_que: opcoes.oQue || path.basename(process.argv[1] || 'desconhecido') };
  if (!disco.criar(arquivo, eu)) {
    const nascida = disco.quando(arquivo);
    // Sumiu entre a recusa e a leitura: o dono soltou agorinha, a trava esta livre.
    const idade = nascida == null ? Infinity : agora - nascida;
    const dono = nascida == null ? null : (disco.dono && disco.dono(arquivo));
    const morto = nascida != null && disco.vivo && donoMorreu(dono, disco.vivo);
    if (idade < validade && !morto) return null;
    if (morto) avisar('trava de "' + nome + '" era de um processo que ja morreu: ' + descreverDono(dono) + ' — assumindo');
    else if (nascida != null) avisar('trava de "' + nome + '" abandonada ha ' + Math.round(idade / 60000) + ' min por ' + descreverDono(dono) + ' — assumindo');
    disco.remover(arquivo);
    // Outro processo pode ter assumido no mesmo instante: quem perder, espera.
    if (!disco.criar(arquivo, eu)) return null;
  }

  let solto = false;
  return () => {
    if (solto) return;
    solto = true;
    disco.remover(arquivo);
  };
}

module.exports = { travar, caminhoDaTrava, donoDaTrava, descreverDono, donoMorreu, VALIDADE_MS, DISCO };
