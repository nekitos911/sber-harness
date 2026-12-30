import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { git } from './git.js';
import { samePath } from './workspace-paths.js';
import { fail } from './route-validation.js';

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
    catch { fail(409, `Папка создана в ${dir}, но Git не инициализировался. Откройте папку как существующий проект.`); }
  }
  return dir;
}

const digest = value => createHash('sha256').update(value).digest('hex');

async function folderIdentity(dir) {
  const stat = await fs.lstat(dir, { bigint: true }).catch(() => null);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) fail(409, 'Папка проекта недоступна или заменена. Проверьте путь.');
  return digest([await fs.realpath(dir), stat.dev, stat.ino, stat.birthtimeNs].join('\0'));
}

/** A retry owns only the directory it created. Never initialize an unrelated
 * pre-existing directory, or launch a second session after losing a response. */
export function createProjectStarter({ store, config, sessions, addWorkspace, rememberFolder, defaultProjectsDir }) {
  const { db } = store;
  const running = new Map();
  async function prepare(key, hash, input) {
    const accepted = db.directSubmissions?.[key];
    let start = db.projectStarts?.[key];
    if ((accepted || start) && (accepted ?? start).hash !== hash) fail(409, 'С этим ID уже создавали другой проект.');
    if (accepted) {
      const session = sessions.find(accepted.sessionId);
      const workspace = session && db.workspaces.find(w => w.id === session.workspaceId);
      if (!workspace || session.archived || !samePath(session.cwd, workspace.path)) {
        fail(409, 'Первый чат удалён, перенесён или в архиве. Проверьте проект.');
      }
      if (accepted.folderIdentity && await folderIdentity(workspace.path) !== accepted.folderIdentity) {
        fail(409, 'Папка созданного проекта была заменена. Проверьте путь.');
      }
      return { workspace, session: sessions.view(session) };
    }
    if (!start) {
      const dir = await createProjectFolder({ ...input, initGit: false }, defaultProjectsDir());
      start = { hash, dir, identity: await folderIdentity(dir), step: input.initGit ? 'git' : 'workspace' };
      (db.projectStarts ??= {})[key] = start;
    }
    const { dir } = start;
    const verify = async () => {
      if (await folderIdentity(dir) !== start.identity) fail(409, 'Папка проекта была заменена. Проверьте путь.');
    };
    try {
      store.commitDb();
      await verify();
      if (start.step === 'git') {
        const existing = await fs.lstat(path.join(dir, '.git')).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!existing) await git(dir, ['init', '-q']);
        else if (!existing.isDirectory() || existing.isSymbolicLink()) fail(409, 'Проверьте существующий путь .git.');
        const top = (await git(dir, ['rev-parse', '--show-toplevel'])).stdout.trim();
        if (!samePath(await fs.realpath(top), await fs.realpath(dir))) fail(409, 'Git указывает на другой проект.');
        start.step = 'workspace';
        store.commitDb();
      }
      if (start.step === 'workspace') {
        await verify();
        const ws = await addWorkspace(dir, input.name, undefined, true);
        if (input.initGit && !ws.isGit) fail(409, 'Проверьте репозиторий проекта.');
        start.workspaceId = ws.id;
        start.step = 'chat';
        rememberFolder(dir);
        store.commitDb();
      }
      await verify();
      const workspace = db.workspaces.find(w => w.id === start.workspaceId && !w.kind && samePath(w.path, dir));
      if (!workspace) fail(409, 'Папка больше не зарегистрирована как проект.');
      const enabled = Object.keys(config.agents).filter(id => config.agents[id].enabled !== false);
      const agent = enabled.includes(config.defaultAgent) ? config.defaultAgent : enabled[0];
      if (!agent) fail(409, 'Включите агента в настройках.');
      const session = await sessions.create({ kind: 'chat', agent, workspaceId: workspace.id, cwd: dir,
        deferSetup: true, directSubmission: { key, hash, folderIdentity: start.identity } });
      delete db.projectStarts[key];
      store.commitDb();
      return { workspace, session: sessions.view(session) };
    } catch (error) {
      error.details = { ...error.details, projectStep: start.step, projectPath: dir };
      throw error;
    }
  }
  return async ({ requestId, parent, name, initGit }) => {
    if (!/^[\w-]{8,100}$/.test(requestId)) fail(400, 'Неизвестный запрос создания проекта.');
    const key = digest('start-project/' + requestId);
    const input = { parent: parent?.trim() || null, name: name.trim(), initGit: !!initGit };
    const hash = digest(JSON.stringify(input));
    const active = running.get(key);
    if (active && active.hash !== hash) fail(409, 'С этим ID уже создают другой проект.');
    if (active) return active.result;
    const result = prepare(key, hash, input);
    running.set(key, { hash, result });
    try { return await result; }
    finally { running.delete(key); }
  };
}
