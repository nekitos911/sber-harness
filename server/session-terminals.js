import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { launchers } from './launchers.js';
import { mcpChildEnv } from './mcp-client.js';
import { requireShellProfile } from './shell-profiles.js';
import { accessError, launchAccessError } from './access-errors.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
let ptyModule; // undefined = not tried, null = failed
let ptyError = '';
export async function loadPty() {
  if (ptyModule === undefined) {
    try {
      const m = await import('@lydell/node-pty');
      ptyModule = m.default ?? m;
    } catch (e) {
      ptyModule = null;
      ptyError = launchAccessError(e, 'терминал') ?? e.message;
    }
  }
  if (ptyError instanceof Error) throw ptyError;
  if (!ptyModule) fail(501, `Терминалы недоступны: не загружается @lydell/node-pty (${ptyError})`);
  return ptyModule;
}

/** POSIX terminals: a UTF-8 locale when the harness itself runs without one (Cyrillic output). */
const utf8Locale = () => (process.platform !== 'win32' && !process.env.LANG && !process.env.LC_ALL ? { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } : {});

/**
 * node-pty's Windows kill() asks a forked helper for the console's processes and, when that fails because the shell is
 * already gone, process.kill()s the shell's pid ~5 s later - a pid Windows may have given to another process by then
 * (it killed agents and git runs of other sessions). Closing the pseudoconsole ends the attached processes anyway.
 */
const released = new WeakSet();
const stopTokens = new WeakMap();

// Neither the session id nor the OS pid identifies the same terminal across a restart.
export function terminalStopToken(pty) {
  if (!pty || released.has(pty)) return;
  if (!stopTokens.has(pty)) stopTokens.set(pty, randomUUID());
  return stopTokens.get(pty);
}

export function requestTerminalStops(body, runtimes, find) {
  const { terminals, lost = false } = body ?? {};
  if (typeof lost !== 'boolean' || !Array.isArray(terminals) || !terminals.length) fail(400, 'Выберите терминалы.');
  const ids = new Set();
  const handles = terminals.map(item => {
    if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id) ||
        typeof item.stopToken !== 'string' || !item.stopToken) fail(400, 'Проверьте список терминалов.');
    ids.add(item.id);
    const session = find(item.id);
    const pty = runtimes.get(item.id)?.pty;
    if (!pty || terminalStopToken(pty) !== item.stopToken ||
        (lost ? !!session : session?.kind !== 'terminal' || session.archived || session.system ||
          session.stopping || !['idle', 'running'].includes(session.status))) {
      fail(409, 'Список терминалов изменился. Ничего не остановлено. Обновите список и проверьте выбор.');
    }
    return pty;
  });
  // Validate the entire snapshot before releasing any handle. onExit owns the log and final state.
  let requested = 0;
  for (const pty of handles) if (killPty(pty)) requested++;
  if (requested !== handles.length) fail(503, `Команда завершения передана для ${requested} из ${handles.length}. Проверьте список терминалов.`);
  return { requested };
}

export function killPty(p) {
  if (!p || released.has(p)) return;
  released.add(p);
  // shortcut: patches a private node-pty field (WindowsPtyAgent._getConsoleProcessList); re-check on a node-pty upgrade
  if (process.platform === 'win32' && p._agent) p._agent._getConsoleProcessList = () => Promise.resolve([]);
  try { p.kill(); return true; }
  catch { released.delete(p); return false; }
}

// ConPTY может зависнуть при завершении Node до закрытия псевдоконсоли.
export function closeTerminal(r) {
  const p = r.pty;
  r.pty = null;
  if (!p) return;
  const gone = new Promise((done) => {
    const t = setTimeout(done, 3000);
    t.unref?.();
    try { p.onExit(() => { clearTimeout(t); done(); }); } catch { clearTimeout(t); done(); }
  });
  killPty(p);
  return gone;
}

export function createTerminals({ config, store, bus, runtime, emit, openEnv, onExit }) {
  /** Env an agent's interactive CLI needs (e.g. GigaCode's package identity); {} for plain shells. */
  function agentEnv(s) {
    const agentCfg = s.agent !== 'shell' && config.agents[s.agent];
    if (!agentCfg) return {};
    try {
      return launchers[agentCfg.launcher]?.resolve(agentCfg).env || {};
    } catch (error) {
      if (accessError(error)) throw error;
      return {};
    }
  }

  function spawnPty(s, pty, command = s.command, shell = s.shellProfile === undefined ? config.shell : requireShellProfile(s.shellProfile)) {
    const r = runtime(s.id);
    let p;
    try {
      const env = openEnv(s);
      p = pty.spawn(shell.command, shell.args, {
        name: 'xterm-256color',
        cols: r.cols || 120,
        rows: r.rows || 30,
        cwd: s.cwd,
        env: { ...mcpChildEnv(config, { ...process.env, ...utf8Locale(), ...agentEnv(s) }), ...env,
          ...(shell.id === 'git-bash' ? { CHERE_INVOKING: '1' } : {}) },
      });
    } catch (error) {
      onExit(s, r);
      const denied = launchAccessError(error, 'терминал');
      if (!denied) throw error;
      Object.assign(s, { status: 'exited', pid: null });
      store.appendTermLog(s.id, `\r\n${denied.message}\r\n`);
      emit(s);
      throw denied;
    }
    r.pty = p;
    const write = data => {
      if (r.pty !== p) return; // killed or replaced
      store.appendTermLog(s.id, data);
      bus.send({ t: 'term', id: s.id, data });
    };
    p.onData(write);
    // node-pty can emit a pipe error asynchronously, after spawn has already returned.
    p.on?.('error', error => {
      if (error.code === 'EIO') return;
      const denied = accessError(error);
      write(`\r\n${denied?.message ?? 'Канал терминала недоступен.'}\r\n`);
    });
    p.onExit(({ exitCode }) => {
      if (r.pty !== p) return;
      r.pty = null;
      // Typing exit leaves the ConPTY worker and pipes open until the host is released.
      if (process.platform === 'win32') killPty(p);
      onExit(s, r);
      // ConPTY reports a failed connect through onExit before assigning a PID.
      const denied = process.platform === 'win32' && p.pid === 0 && launchAccessError({ win32Code: exitCode }, 'терминал');
      const data = denied ? `\r\n${denied.message}\r\n` : `\r\n[process exited with code ${exitCode}]\r\n`;
      store.appendTermLog(s.id, data);
      bus.send({ t: 'term', id: s.id, data });
      if (store.db.sessions.includes(s)) {
        Object.assign(s, { status: 'exited', pid: null, lastActivityAt: Date.now() });
        emit(s);
      }
    });
    Object.assign(s, { status: 'idle', pid: p.pid, lastActivityAt: Date.now() });
    emit(s);
    if (command) p.write(`${command}\r`);
  }

  /** After a restart: a fresh shell in the same cwd; an agent CLI terminal resumes its conversation (continueArgs). */
  async function respawnTerminal(s) {
    try {
      const pty = await loadPty();
      const agentCfg = s.agent !== 'shell' && config.agents[s.agent];
      const cont = agentCfg && (agentCfg.continueArgs ?? launchers[agentCfg.launcher]?.defaults.continueArgs);
      let command = null; // a plain shell's initial command is not re-run (it may have side effects)
      if (agentCfg) {
        const exe = launchers[agentCfg.launcher]?.resolve(agentCfg);
        command = exe ? shellLine([exe.file, ...exe.args, ...(cont || [])]) : null;
      }
      store.appendTermLog(s.id, '\r\n— перезапуск harness: новая сессия терминала —\r\n');
      spawnPty(s, pty, command);
    } catch (e) {
      if (e.status === 403 && s.status === 'exited') return;
      Object.assign(s, { status: 'exited', pid: null });
      const denied = launchAccessError(e, 'терминал');
      store.appendTermLog(s.id, denied ? `\r\n${denied.message}\r\n` : `\r\n[harness restarted; the terminal could not be restarted: ${e.message}]\r\n`);
      emit(s);
    }
  }

  /** argv -> a command line for the configured shell (PowerShell needs `&` before a quoted path). */
  function shellLine(argv) {
    const shell = path.basename(config.shell.command).toLowerCase();
    if (/^(pwsh|powershell)/.test(shell)) return `& ${argv.map((a) => `'${a.replace(/'/g, "''")}'`).join(' ')}`;
    if (/^cmd(\.exe)?$/.test(shell)) return argv.map((a) => (/[\s&()^|<>]/.test(a) ? `"${a}"` : a)).join(' ');
    return argv.map((a) => (/^[\w./=:-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ');
  }

  /** Interactive CLI of an agent (no -p): the launcher's resolved executable + identity env. */
  function interactive(agentCfg, includeDirs = []) {
    let exe;
    try {
      exe = launchers[agentCfg.launcher]?.resolve(agentCfg);
    } catch (e) {
      const denied = launchAccessError(e, 'терминал');
      if (denied) throw denied;
      fail(400, e.message);
    }
    if (!exe) return { command: null, env: {} };
    const flag = launchers[agentCfg.launcher]?.dirFlag;
    return { command: shellLine([exe.file, ...exe.args, ...(flag ? includeDirs.flatMap((d) => [flag, d]) : [])]), env: exe.env || {} };
  }

  return { spawnPty, respawnTerminal, interactive };
}
