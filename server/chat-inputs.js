// The provider can keep the same include directory for the life of a chat.
// Only files selected for delivery belong here. The upload directory also holds drafts.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { attachmentBlock } from './clipboard-attachments.js';
import { RAW_MAX } from './fs.js';
import { samePath } from './workspace-paths.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = () => { throw Object.assign(new Error('Вложение изменилось или недоступно. Прикрепите файл ещё раз.'), { status: 409 }); };

function validateRun(run) {
  const runs = path.dirname(run);
  if (!fs.lstatSync(runs).isDirectory() || !fs.lstatSync(run).isDirectory()) invalid();
}

function directory(run, name) {
  const dir = path.join(run, name);
  validateRun(run);
  if (!fs.lstatSync(dir).isDirectory() ||
      !samePath(fs.realpathSync.native(dir), path.join(fs.realpathSync.native(run), name))) invalid();
  return dir;
}

export function sentDirectory(run) {
  if (!fs.lstatSync(path.dirname(run)).isDirectory()) invalid();
  fs.mkdirSync(run, { recursive: true });
  validateRun(run);
  fs.mkdirSync(path.join(run, 'sent'), { recursive: true });
  return directory(run, 'sent');
}

function bytesOf(file) {
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n || !entry.size || entry.size > RAW_MAX) invalid();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (entry.dev !== st.dev || entry.ino !== st.ino || entry.size !== st.size) invalid();
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

// Keep the original text and paths in the transcript. The CLI sees only the
// selected files, under content-bound names. Preparing a receipt publishes nothing.
export function sentAttachmentText(run, text, { publish = false, expected, published } = {}) {
  const match = attachmentBlock.exec(text);
  if (!match) return null;
  const prefix = text.slice(0, match.index);
  if (/(?:^|\n)Вложения:\s*\n/.test(prefix)) return null;
  const uploads = directory(run, 'attachments');
  const dest = directory(run, 'sent');
  const files = match[1].trimEnd().split('\n').map((line, index) => {
    const number = (index + 1) + '. ';
    if (!line.startsWith(number)) invalid();
    const file = line.slice(number.length);
    const name = path.basename(file);
    if (path.join(uploads, name) !== file || !/^\d{8}-\d{6}-[^\/\\:\x00-\x1f]+$/u.test(name)) invalid();
    const sha = digest(bytesOf(file));
    const target = path.join(dest, sha.slice(0, 20) + '-' + name.slice(16));
    return { file, target, sha, line: number + target };
  });
  const result = prefix + (prefix ? '\n\n' : '') + 'Вложения:\n' + files.map(f => f.line).join('\n');
  if (expected !== undefined && expected !== result) invalid();
  if (publish) {
    for (const { file, target, sha } of files) {
      const bytes = bytesOf(file);
      if (digest(bytes) !== sha) invalid();
      try { fs.writeFileSync(target, bytes, { flag: 'wx' }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (digest(bytesOf(target)) !== sha) invalid();
    }
    for (const { target, sha } of files) published?.set(target, sha);
  }
  return result;
}

// A read-only coordinator may read a specific delivered copy outside the
// project. A file name or an entry planted in the directory is not a grant.
export function sentReadRoot(run, published, input) {
  const expected = published?.get(input);
  if (!expected) return null;
  try {
    const root = directory(run, 'sent');
    if (path.dirname(input) === root && digest(bytesOf(input)) === expected) return root;
  } catch { /* a missing or replaced file is outside the grant */ }
  return null;
}
