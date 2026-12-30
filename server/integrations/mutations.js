import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const active = new Set();
const digest = (value) => createHash('sha256').update(value).digest('hex');
const receiptsDir = (config) => path.join(config.dataDir, 'integration-receipts');
const receiptPath = (config, id) => path.join(receiptsDir(config), id + '.pending');
const fail = (status, message, details) => { throw Object.assign(new Error(message), { status, details }); };

function readReceipt(file, id) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let info;
  try { info = JSON.parse(raw); } catch {}
  return { id, revision: digest(raw), startedAt: info?.startedAt || (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(raw.trim()) ? raw.trim() : null), operation: info?.operation || null,
    target: info?.target || null, active: active.has(file) };
}

export function pendingMutations(config) {
  let files;
  try { files = fs.readdirSync(receiptsDir(config)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return files.filter((name) => /^[a-f0-9]{64}\.pending$/.test(name))
    .map((name) => readReceipt(path.join(receiptsDir(config), name), name.slice(0, 64))).filter(Boolean);
}

export function resolveMutation(config, id, { revision, outcome, verified }) {
  if (!/^[a-f0-9]{64}$/.test(id)) fail(404, 'Запись операции не найдена');
  if (verified !== true || !['applied', 'rejected'].includes(outcome)) fail(400, 'Подтвердите проверку результата во внешнем сервисе');
  const file = receiptPath(config, id);
  const pending = readReceipt(file, id);
  if (!pending) fail(404, 'Запись операции не найдена');
  if (revision !== pending.revision || pending.active) fail(409, 'Запись изменилась или операция ещё выполняется');
  fs.renameSync(file, path.join(receiptsDir(config), id + '.' + revision + '.' + outcome));
  return { id, outcome };
}

export function mutationReceipt(config, key) {
  const id = digest(JSON.stringify(key));
  return readReceipt(receiptPath(config, id), id);
}

export function reconcileMutation(config, key) {
  const file = receiptPath(config, digest(JSON.stringify(key)));
  if (!active.has(file)) fs.rmSync(file, { force: true });
}

export async function runMutation(config, key, call, details = {}) {
  const id = digest(JSON.stringify(key));
  const file = receiptPath(config, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') {
      const receipt = readReceipt(file, id);
      fail(409, receipt?.active ? 'Предыдущая операция ещё выполняется. Дождитесь её завершения.'
        : 'Результат предыдущей операции неизвестен. Проверьте состояние во внешнем сервисе.', { receipt });
    }
    throw error;
  }
  active.add(file);
  let unconfirmed = false;
  try {
    fs.writeFileSync(fd, JSON.stringify({ attempt: randomUUID(), startedAt: new Date().toISOString(), operation: details.operation || key[0], target: details.target || key.slice(2) }));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    unconfirmed = true;
    const value = await call();
    // Keep the exclusive receipt through readback. A failed read does not
    // turn an acknowledged write into an unknown submission.
    if (details.afterSubmit) {
      unconfirmed = false;
      await details.afterSubmit(value);
    }
    fs.rmSync(file, { force: true });
    return value;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    active.delete(file);
    if (!unconfirmed || error.mutationOutcome === 'rejected') fs.rmSync(file, { force: true });
    else error.details = { ...error.details, receipt: readReceipt(file, id) };
    throw error;
  } finally { active.delete(file); }
}
