import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { git, isService } from './git.js';

export function reviewVerdict({ status, summary, verdict, findings }) {
  if (status !== 'done') return 'INCONCLUSIVE';
  if (verdict != null) {
    if (!Array.isArray(findings) || !findings.every((item) =>
      item && ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(item.severity) && typeof item.message === 'string' && item.message.trim())) {
      return 'INCONCLUSIVE';
    }
    if (verdict === 'APPROVED' && findings.some((item) => ['CRITICAL', 'HIGH'].includes(item.severity))) return 'INCONCLUSIVE';
    return ['APPROVED', 'CHANGES_REQUESTED'].includes(verdict) ? verdict : 'INCONCLUSIVE';
  }

  const lines = String(summary).trim().split(/\r?\n/);
  const marker = /^\s*VERDICT:/i;
  const last = lines.pop()?.match(/^VERDICT: (APPROVED|CHANGES_REQUESTED)$/);
  if (!last || lines.some((line) => marker.test(line))) return 'INCONCLUSIVE';
  if (last[1] === 'APPROVED' && lines.some((line) => /^\s*(?:[-*]\s*)?(?:\*\*)?(?:CRITICAL|HIGH)\b/i.test(line))) return 'INCONCLUSIVE';
  return last[1];
}

export async function parentBaseline(cwd, exclude = []) {
  const { stdout } = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ':/', ...exclude.map((pattern) => `:(top,exclude)${pattern}`)]);
  if (stdout) throw Object.assign(new Error('В родительском дереве есть незакоммиченные правки. Продолжи в этом дереве одним исполнителем или укажи согласованный снимок.'), { status: 409 });
  return (await git(cwd, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
}

export async function candidateEvidence(cwd, exclude = []) {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim();
  const head = (await git(root, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-color', '--ignore-submodules=none'];
  const paths = ['--', ':/', ...exclude.map((pattern) => `:(top,exclude)${pattern}`)];
  const [index, worktree, untracked] = await Promise.all([
    git(root, [...diff, '--cached', head, ...paths]),
    git(root, [...diff, ...paths]),
    git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const hash = createHash('sha256');
  const append = (value) => hash.update(String(Buffer.byteLength(value))).update(':').update(value);
  append(head);
  append(index.stdout);
  append(worktree.stdout);
  let bytes = 0;
  for (const file of untracked.stdout.split('\0').filter(Boolean).sort()) {
    if (isService(file, exclude)) continue;
    const absolute = path.join(root, file);
    const stat = await fs.lstat(absolute);
    append(file);
    append(String(stat.mode));
    if (stat.isSymbolicLink()) append(await fs.readlink(absolute));
    else if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > 64 * 1024 * 1024) throw new Error('Снимок непроиндексированных файлов превышает 64 МиБ');
      const content = createHash('sha256');
      let length = 0;
      for await (const chunk of createReadStream(absolute)) {
        length += chunk.length;
        if (length > stat.size) throw new Error('Файл изменился при снятии снимка');
        content.update(chunk);
      }
      const after = await fs.lstat(absolute);
      if (length !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ino !== stat.ino) throw new Error('Файл изменился при снятии снимка');
      append(content.digest('hex'));
    } else throw new Error('Неподдерживаемый тип файла в снимке');
  }
  return { head, fingerprint: hash.digest('hex') };
}
