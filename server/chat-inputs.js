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

function uploadName(uploads, file) {
  if (typeof file !== 'string') invalid();
  const name = path.basename(file);
  if (path.join(uploads, name) !== file || !/^\d{8}-\d{6}-[^\/\\:\x00-\x1f]+$/u.test(name)) invalid();
  return name;
}

// Home has no session before Send. Recheck the selected bytes when importing
// the draft. A retried HTTP request must never overwrite another attachment.
export function homeFiles(run, files) {
  if (!Array.isArray(files) || new Set(files).size !== files.length) invalid();
  if (!files.length) return () => [];
  const uploads = directory(run, 'attachments');
  const selected = files.map(file => {
    const name = uploadName(uploads, file);
    if (!fs.existsSync(file)) invalid();
    return { file, name, sha: digest(bytesOf(file)) };
  });
  return dest => {
    fs.mkdirSync(dest, { recursive: true });
    directory(path.dirname(dest), 'attachments');
    return selected.map(({ file, name, sha }) => {
      const target = path.join(dest, name);
      const bytes = bytesOf(file);
      if (digest(bytes) !== sha) invalid();
      try { fs.writeFileSync(target, bytes, { flag: 'wx' }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (digest(bytesOf(target)) !== sha) invalid();
      return target;
    });
  };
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
    const name = uploadName(uploads, file);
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

// Drafts share the upload directory. Enumerate only files referenced by
// genuine user deliveries and the verified copies published to the CLI.
export function sentZip(run, published, messages, input) {
  const choices = new Map();
  for (const [file, sha] of published ?? []) {
    if (/\.zip$/iu.test(file)) choices.set(file, { name: path.basename(file).slice(21), sha });
  }
  const uploads = path.join(run, 'attachments');
  for (const m of messages) {
    if (m.kind !== 'user' || m.from !== 'user' || m.agentMessage || m.answerTo || m.imported ||
        !m.queueId || ['queued', 'cancelled'].includes(m.deliveryState)) continue;
    const block = attachmentBlock.exec(m.text ?? '');
    if (!block) continue;
    for (const line of block[1].trimEnd().split('\n')) {
      const file = line.replace(/^\d+\. /u, '');
      const name = path.basename(file);
      if (path.join(uploads, name) !== file || !/^\d{8}-\d{6}-[^/\\:\x00-\x1f]+\.zip$/iu.test(name)) continue;
      const short = name.slice(16);
      if ([...choices.values()].some(entry => entry.name === short && entry.sha) && input !== file) continue;
      choices.set(file, { name: short });
    }
  }
  const matches = [...choices].filter(([file, info]) => !input || file === input || path.basename(file) === input || info.name === input);
  if (!matches.length) throw Object.assign(new Error('Укажите ZIP, отправленный в этом чате.'), { status: 404 });
  if (matches.length > 1) return { archives: matches.map(([file]) => path.basename(file)).slice(0, 100) };
  const [file, { sha }] = matches[0];
  if (sha ? !sentReadRoot(run, published, file) : path.dirname(file) !== directory(run, 'attachments')) invalid();
  const bytes = bytesOf(file);
  if (sha && digest(bytes) !== sha) invalid();
  return { path: file, bytes };
}
