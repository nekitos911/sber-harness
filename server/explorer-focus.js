import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const options = { shell: false, windowsHide: true, timeout: 3500 };
let helper;

// Build lazily, once per runtime, outside the project. No dependency or work at server startup.
async function compile() {
  if (process.platform !== 'win32') return null;
  const compiler = ['Framework64', 'Framework'].map(dir =>
    path.join(process.env.SystemRoot, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe')).find(file => fs.existsSync(file));
  if (!compiler) return null;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'harness-explorer-'));
  const exe = path.join(dir, 'focus.exe');
  process.once('exit', () => {
    try { fs.unlinkSync(exe); } catch {}
    try { fs.rmdirSync(dir); } catch {}
  });
  const sources = ['./explorer-focus.cs', './windows-usage.cs'].map(file => fileURLToPath(new URL(file, import.meta.url)));
  await exec(compiler, ['/nologo', '/target:winexe', '/reference:System.Windows.Forms.dll', '/reference:System.Management.dll',
    '/out:' + exe, ...sources], { ...options, cwd: dir, timeout: 8000 });
  return exe;
}

export function windowsShellHelper() {
  return helper ??= compile().catch(() => null);
}

// Explorer itself has already been launched. Restricted machines can block local compilation
// or COM, in which case opening still works and Windows decides the stacking order.
export async function focusExplorer(folder, file = '', build = windowsShellHelper, run = exec) {
  try {
    const exe = await build();
    if (!exe) return false;
    await run(exe, [folder, file], options);
    return true;
  } catch { return false; }
}
