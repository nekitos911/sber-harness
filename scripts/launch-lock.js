import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

function release(directory, owner) {
  // A late cleanup can remove only this owner's marker and an empty directory.
  if (owner) fs.rmSync(path.join(directory, owner), { force: true });
  try { fs.rmdirSync(directory); }
  catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function recover(lock) {
  let entries;
  try { entries = fs.readdirSync(lock); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const [owner] = entries;
  if (owner) {
    const match = /^([1-9]\d*)-[0-9a-f]{24}$/.exec(owner);
    if (!match || entries.length !== 1) throw new Error('Неизвестный владелец блокировки: ' + lock);
    try { process.kill(Number(match[1]), 0); return; }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  release(lock, owner);
}

export async function withLaunchLock(directory, action) {
  const lock = path.resolve(directory, '.harness-launch');
  const owner = process.pid + '-' + randomBytes(12).toString('hex');
  const candidate = lock + '-' + owner;
  const deadline = Date.now() + 15 * 60_000;
  fs.mkdirSync(candidate);
  try {
    // Publish a nonempty directory atomically so a crash cannot leave an anonymous owner.
    fs.writeFileSync(path.join(candidate, owner), '', { flag: 'wx' });
    for (;;) {
      try { fs.renameSync(candidate, lock); break; }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM'].includes(error.code)) throw error;
        if (Date.now() >= deadline) throw new Error('Истекло время ожидания блокировки: ' + lock, { cause: error });
        recover(lock);
        await sleep(100);
      }
    }
  } catch (error) {
    release(candidate, owner);
    throw error;
  }
  try { return await action(); }
  finally { release(lock, owner); }
}
