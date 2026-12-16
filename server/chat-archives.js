import fs from 'node:fs';
import path from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { portableKey } from './write-scope.js';
import { pageSize, textPage } from './workspace-pages.js';

const reject = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const invalid = () => reject('Повреждён или не поддерживается формат ZIP.');

// Only single-disk store/deflate archives. Central directory sizes also
// support entries with trailing data descriptors. Never restore links or modes.
function directory(bytes) {
  let end = bytes.length - 22;
  for (; end >= Math.max(0, bytes.length - 65557); end--) {
    if (bytes.readUInt32LE(end) === 0x06054b50 && end + 22 + bytes.readUInt16LE(end + 20) === bytes.length) break;
  }
  if (end < Math.max(0, bytes.length - 65557) || bytes.readUInt32LE(end + 4) !== 0) invalid();
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  if (count !== bytes.readUInt16LE(end + 8) || start + bytes.readUInt32LE(end + 12) !== end) invalid();
  if (count > 4096) reject('В ZIP больше 4096 записей.', 413);
  const entries = [], seen = new Map(), parents = new Set();
  let at = start, total = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) invalid();
    const flags = bytes.readUInt16LE(at + 8), method = bytes.readUInt16LE(at + 10);
    const checksum = bytes.readUInt32LE(at + 16), size = bytes.readUInt32LE(at + 24);
    const packed = bytes.readUInt32LE(at + 20), length = bytes.readUInt16LE(at + 28);
    const type = (bytes.readUInt32LE(at + 38) >>> 16) & 0xf000;
    const local = bytes.readUInt32LE(at + 42);
    const raw = bytes.subarray(at + 46, at + 46 + length);
    at += 46 + length + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    if (at > end || !length || length > 1024 || local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50) invalid();
    if ((flags & 1) || ![0, 8].includes(method)) reject('Нужен незашифрованный ZIP со сжатием Deflate или без сжатия.');
    if (bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method ||
        bytes.readUInt16LE(local + 26) !== length || !bytes.subarray(local + 30, local + 30 + length).equals(raw)) invalid();
    const offset = local + 30 + length + bytes.readUInt16LE(local + 28);
    if (offset + packed > start || method === 0 && packed !== size) invalid();
    const name = raw.toString('utf8').replaceAll('\\', '/');
    const folder = name.endsWith('/');
    if (type && type !== (folder ? 0x4000 : 0x8000) || folder && size) reject('Ссылки и специальные файлы в ZIP недопустимы.');
    const key = portableKey(folder ? name.slice(0, -1) : name);
    if (seen.has(key) || !folder && parents.has(key)) reject('Конфликт имён в ZIP.');
    const parts = key.split('/');
    if (parts.length > 64) reject('Превышена глубина папок ZIP.', 413);
    while (parts.length > 1) {
      parts.pop();
      const parent = parts.join('/');
      if (seen.get(parent) === false) reject('Папка в ZIP совпадает с файлом.');
      parents.add(parent);
    }
    seen.set(key, folder);
    total += size;
    if (size > 16 * 1024 * 1024 || total > 64 * 1024 * 1024) reject('Превышен размер распакованного ZIP.', 413);
    entries.push({ name, folder, size, offset, packed, checksum, method });
  }
  if (at !== end) invalid();
  return entries;
}

function decode(bytes, entry) {
  const data = bytes.subarray(entry.offset, entry.offset + entry.packed);
  let content;
  try { content = entry.method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(entry.size, 1) }); }
  catch { invalid(); }
  if (content.length !== entry.size || crc32(content) !== entry.checksum) invalid();
  return content;
}

export function zipOperation(input, args, scratch) {
  if (input.archives) return { archives: input.archives, next: 'Укажите один из архивов в path.' };
  const all = directory(input.bytes);
  if (args.action === 'zip_list') {
    const offset = args.offset ?? 0, end = offset + Math.min(args.limit ?? 150, 300);
    const matches = args.text ? all.filter(entry => entry.name.toLowerCase().includes(args.text.toLowerCase())) : all;
    const entries = [];
    let chars = 2;
    for (let i = offset; i < end && i < matches.length; i++) {
      const { name, size, folder } = matches[i];
      const row = { name, size, folder };
      chars += JSON.stringify(row).length + 1;
      if (chars > pageSize) break;
      entries.push(row);
    }
    const next = offset + entries.length;
    return { path: input.path, count: matches.length, nextOffset: next < matches.length ? next : null, entries };
  }
  if (args.action === 'zip_read') {
    const entry = all.find(item => !item.folder && item.name === args.entry);
    if (!entry) reject('Укажите точное имя файла из zip_list в entry.', 404);
    const bytes = decode(input.bytes, entry);
    const text = bytes.toString('utf8');
    if (bytes.includes(0) || !Buffer.from(text).equals(bytes)) reject('Для чтения выберите текстовый файл UTF-8.');
    return { entry: entry.name, ...textPage(text, args) };
  }
  // Verify every member before creating a new directory. No write can
  // replace a user's existing file and no archive content is executed.
  const files = all.map(item => ({ ...item, bytes: item.folder ? null : decode(input.bytes, item) }));
  const root = fs.mkdtempSync(path.join(scratch, 'unpacked-'));
  for (const file of files) {
    const target = path.join(root, file.name);
    fs.mkdirSync(file.folder ? target : path.dirname(target), { recursive: true, mode: 0o700 });
    if (!file.folder) fs.writeFileSync(target, file.bytes, { flag: 'wx', mode: 0o600 });
  }
  return { directory: root, files: files.filter(item => !item.folder).length };
}
