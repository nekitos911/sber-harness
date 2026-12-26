import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { RAW_MAX, resolveInside } from './fs.js';

const CLIP_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CLIP_REF = /\[\[harness-paste:([\w-]+):([a-f0-9-]{36}):([a-f0-9]{64})\]\]/g;
export const attachmentBlock = /(?:^|\n\n)Вложения:\n((?:\d+\. [^\n]+(?:\n|$))+)$/;
export const isClipboardPath = (file) => /(?:^|[\\/])attachments[\\/]clipboard[\\/][a-f0-9-]{36}[\\/]Вставленный текст\.txt$/.test(file);
export const clipboardLabelText = (wire) => wire.replace(CLIP_REF, 'Вставленный текст');
export const outsideClipboard = (wire) => wire.replace(CLIP_REF, '');
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const hash = (buf) => createHash('sha256').update(buf).digest('hex');

function name(id) {
  if (!CLIP_ID.test(id)) fail(400, 'Некорректный ID вставленного текста');
  return path.join('clipboard', id, 'Вставленный текст.txt');
}

function contents(dir, id) {
  const relative = name(id);
  if (!fs.existsSync(dir)) fail(404, 'Вставленный текст не найден');
  const { abs } = resolveInside(dir, relative);
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat?.isFile()) fail(404, 'Вставленный текст не найден');
  if (stat.size > RAW_MAX) fail(413, 'Вставленный текст превышает предел вложения');
  const bytes = fs.readFileSync(abs);
  return { path: abs, bytes, sha: hash(bytes) };
}

function decode(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { fail(400, 'Вставленный текст должен быть в UTF-8'); }
}

export function storeClipboard(dir, id, bytes) {
  const relative = name(id);
  if (!bytes.length) fail(400, 'Вставленный текст пуст');
  if (bytes.length > RAW_MAX) fail(413, 'Вставленный текст превышает предел вложения');
  const sha = hash(bytes);
  decode(bytes);
  fs.mkdirSync(dir, { recursive: true });
  const { abs } = resolveInside(dir, relative);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  try { fs.writeFileSync(abs, bytes, { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (contents(dir, id).sha !== sha) fail(409, 'Этот вставленный текст уже сохранён с другим содержимым');
  }
  // Home drafts have no session clipboard endpoint. Open the staged read-only file directly.
  return path.basename(path.dirname(dir)).startsWith('s_home_') ? { sha, path: abs } : { sha };
}

export function clipboardFile(dir, id, sha) {
  const result = contents(dir, id);
  if (sha !== result.sha) fail(409, 'Содержимое вставленного текста изменилось');
  return { path: result.path, text: decode(result.bytes) };
}

export function clipboardPreview(runsDir, cwd, relative) {
  if (!isClipboardPath(path.resolve(cwd, relative))) return null;
  const match = /^([\w-]+)[\\/]attachments[\\/]clipboard[\\/]([a-f0-9-]{36})[\\/]/.exec(path.relative(runsDir, path.resolve(cwd, relative)));
  if (!match) return null;
  const { bytes } = contents(path.join(runsDir, match[1], 'attachments'), match[2]);
  return { path: relative, content: decode(bytes), size: bytes.length, binary: false };
}

export function expandClipboard(text, owner, dir) {
  const matches = text.matchAll(CLIP_REF);
  let bytes = 0;
  let found = false;
  let start = 0;
  const fragments = [];
  for (const match of matches) {
    const [, source, id, sha] = match;
    if (source !== owner) fail(403, 'Вставленный текст принадлежит другому чату');
    const original = clipboardFile(dir, id, sha).text;
    bytes += Buffer.byteLength(original);
    if (bytes > RAW_MAX) fail(413, 'Вставленный текст превышает общий предел вложений');
    fragments.push(text.slice(start, match.index), original);
    start = match.index + match[0].length;
    found = true;
  }
  return found ? { text: [...fragments, text.slice(start)].join(''), displayText: text } : { text };
}
