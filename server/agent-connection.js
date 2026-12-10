import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

function stamp(file) {
  try {
    const stat = fs.statSync(file);
    return [fs.realpathSync.native(file), stat.size, stat.mtimeMs, stat.ino];
  } catch { return [file]; }
}

export function connectionKey(exe, cfg) {
  const files = [exe.file, ...exe.args.filter((arg) => path.isAbsolute(arg)), exe.env?.GIGACODE_PACKAGE_LAUNCHER].filter(Boolean);
  return createHash('sha256').update(JSON.stringify([
    cfg.launcher, exe.args, files.map(stamp), cfg.acpFlag, cfg.userSettingsPath, cfg.env, exe.env,
  ])).digest('hex');
}

export function connectionView(meta, key) {
  const evidence = key && meta?.connection?.key === key ? meta.connection : null;
  return { probe: evidence?.probe ?? null, transports: evidence?.transports ?? {} };
}

export async function versionProbe(exe, cfg, cwd) {
  try {
    const { stdout, stderr } = await exec(exe.file, [...exe.args, '--version'], {
      cwd, env: { ...process.env, ...cfg.env, ...exe.env }, shell: false, windowsHide: true,
      timeout: 8000, maxBuffer: 64 * 1024,
    });
    const version = /^\s*(?:(?:gigacode(?:\s+cli)?)[ :]+)?v?(\d+(?:\.\d+){1,3}(?:[-+][\w.-]+)?)\s*$/im.exec(stdout + '\n' + stderr)?.[1] ?? null;
    return { state: 'ok', version, at: Date.now() };
  } catch (error) {
    return { state: 'failed', reason: error.killed ? 'timeout' : 'exit', at: Date.now() };
  }
}
