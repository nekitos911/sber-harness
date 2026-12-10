import fs from 'node:fs/promises';
import path from 'node:path';
import { git } from './git.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

export async function createProjectFolder({ parent, name, initGit = false }, defaultParent) {
  const folder = name.trim();
  if (!folder || folder === '.' || folder === '..' || /[<>:"/\\|?*\x00-\x1f]/.test(folder) ||
      /[. ]$/.test(folder) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(folder)) {
    fail(400, 'Введите имя новой папки без разделителей пути и служебных символов.');
  }
  const base = parent?.trim() || defaultParent;
  if (!path.isAbsolute(base)) fail(400, 'Укажите абсолютный путь к родительской папке.');
  if (path.resolve(base) === path.resolve(defaultParent)) await fs.mkdir(base, { recursive: true });
  const dir = path.join(base, folder);
  try { await fs.mkdir(dir); }
  catch (e) {
    if (e.code === 'EEXIST') fail(409, 'Папка с таким именем уже есть. Откройте её как существующий проект.');
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') fail(400, 'Родительская папка не найдена.');
    throw e;
  }
  if (initGit) {
    try { await git(dir, ['init', '-q']); }
    catch (e) {
      try { await fs.rmdir(dir); } catch { fail(409, `Папка создана в ${dir}, но Git не инициализировался. Откройте папку как существующий проект.`); }
      throw e;
    }
  }
  return dir;
}
