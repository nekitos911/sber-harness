import fs from 'node:fs';
import path from 'node:path';
import { resolveShell } from './config.js';

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}

// Only absolute directories from the server environment. Never search a project's cwd.
export function discoverShells(platform = process.platform, env = process.env, exists = executable) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const dirs = (env.PATH ?? env.Path ?? '').split(p.delimiter)
    .map(dir => dir.replace(/^"(.*)"$/, '$1')).filter(dir => p.isAbsolute(dir));
  const profiles = [];
  const add = (id, label, candidates, args) => {
    const command = candidates.find(file => file && p.isAbsolute(file) && exists(file));
    if (command) profiles.push({ id, label, command, args });
  };
  if (win) {
    const system = env.SystemRoot || env.windir;
    const programs = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean);
    const powershell = resolveShell(null, 'win32').args;
    add('powershell', 'Windows PowerShell', [
      system && p.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ...dirs.map(dir => p.join(dir, 'powershell.exe')),
    ], powershell);
    add('cmd', 'CMD', [system && p.join(system, 'System32', 'cmd.exe'), ...dirs.map(dir => p.join(dir, 'cmd.exe'))],
      ['/d', '/k', 'chcp 65001>nul']);
    const gitRoots = [...programs.map(dir => p.join(dir, 'Git'))];
    if (env.LOCALAPPDATA) gitRoots.push(p.join(env.LOCALAPPDATA, 'Programs', 'Git'));
    if (!gitRoots.some(root => exists(p.join(root, 'bin', 'bash.exe')))) {
      for (const dir of dirs) {
        if (!exists(p.join(dir, 'git.exe'))) continue;
        const root = /^(bin|cmd)$/i.test(p.basename(dir)) ? p.dirname(dir) : dir;
        gitRoots.push(/^(mingw32|mingw64|usr)$/i.test(p.basename(root)) ? p.dirname(root) : root);
      }
    }
    add('git-bash', 'Git Bash', gitRoots.map(root => p.join(root, 'bin', 'bash.exe')), ['--login', '-i']);
    add('pwsh', 'PowerShell 7', [...dirs.map(dir => p.join(dir, 'pwsh.exe')),
      ...programs.map(dir => p.join(dir, 'PowerShell', '7', 'pwsh.exe'))], powershell);
  } else {
    const search = [...new Set([...dirs, '/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'])];
    for (const [id, label] of [['bash', 'Bash'], ['sh', 'sh'], ['zsh', 'Zsh'], ['pwsh', 'PowerShell 7']]) {
      add(id, label, search.map(dir => p.join(dir, id)), id === 'pwsh' ? ['-NoLogo'] : ['-i']);
    }
  }
  return profiles;
}

// /api/state is requested frequently. Never use the cached list to authorize a launch.
let cached, expires = 0;
export function shellProfiles() {
  if (!cached || Date.now() >= expires || cached.some(p => !executable(p.command))) {
    cached = discoverShells();
    expires = Date.now() + 15000;
  }
  return cached.map(({ id, label }) => ({ id, label }));
}

export function requireShellProfile(id) {
  const selected = typeof id === 'string' && discoverShells().find(p => p.id === id);
  if (!selected) throw Object.assign(new Error('shellProfile: оболочка недоступна. Выберите другую оболочку или сбросьте выбор в настройках терминала.'), { status: 400 });
  return selected;
}
