import { clipboardPreview, isClipboardPath } from './clipboard-attachments.js';
import { samePath } from './workspace-paths.js';
import path from 'node:path';
import { newId } from './sessions.js';
import { recordGitWrite } from './commit-scope.js';
import * as wfs from './fs.js';
import { pickFolder } from './pick-folder.js';
import { runCheck, suggestCheck } from './checks.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { plainFolderEvidence, plainFolderIdentity } from './plain-folder-evidence.js';
import { beginPublicationCheck } from './project-settings.js';
import { registerProjectHooks } from './project-hooks.js';
import { readSdd } from './sdd.js';
import { secretsFile } from './mcp-client.js';
import { check, fail, cwdOf } from './route-validation.js';

export function registerFileRoutes({ route, config, store, sessions, tasks, bus, wss, projectSettings, reservedPath }) {
  const { db } = store;

  // ---- /full-task SDD artifacts: polled while a session in that folder runs, broadcast on change (per session) ----
  const sddScope = (s) => {
    const task = s.taskId && tasks.find(s.taskId);
    return { key: task ? tasks.key(task) : null, since: s.createdAt || 0 };
  };
  const sddSeen = new Map(); // session id -> last JSON
  let closed = false;
  let sddBusy = false;
  let runningChecks = 0;
  const sddTimer = setInterval(async () => {
    if (closed || !wss.clients.size || sddBusy) return;
    sddBusy = true;
    try {
      for (const s of db.sessions.filter((x) => x.status === 'running' && !x.virtual && x.cwd)) {
        if (closed) break;
        const data = await readSdd(s.cwd, sddScope(s));
        const json = JSON.stringify(data);
        if ((sddSeen.get(s.id) ?? '{"plans":[]}') !== json) bus.send({ t: 'sdd', cwd: s.cwd, sessionId: s.id, ...data });
        sddSeen.set(s.id, json);
      }
    } catch (error) {
      console.error('[sdd]', error.message);
    } finally {
      sddBusy = false;
    }
  }, 3000);
  sddTimer.unref?.();
  // files
  // sessionId: only that session's plans (its task key, or written since it started); without it every plan («показать все»)
  route('GET', '/api/sdd', ({ query }) => readSdd(path.resolve(cwdOf(query)), query.sessionId ? sddScope(sessions.get(query.sessionId)) : null));
  route('GET', '/api/fs/dirs', ({ query }) => wfs.listDirs(query.path || '', { hidden: query.hidden === '1' }));
  // the system's own folder window on this machine (the browser never gives a folder's path) → { path } | { path: null } cancelled
  route('POST', '/api/fs/pick-folder', async ({ body }) => {
    check(body, { title: 'string?', initial: 'string?' });
    return { path: await pickFolder({ title: body.title || 'Выбор папки', initial: body.initial || null }) };
  });
  route('GET', '/api/fs/list', ({ query }) => wfs.list(cwdOf(query), query.path || ''));
  route('GET', '/api/fs/search', ({ query }) => wfs.searchFiles(cwdOf(query), query.q || '', query.limit));
  route('GET', '/api/fs/search-content', async ({ req, query }) => {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    req.socket.once('close', cancel);
    try {
      return await wfs.searchContent(cwdOf(query), query.q, {
        limit: query.limit, signal: controller.signal, exclude: config.git.excludeFromCommit,
        protectedPaths: [store.dataDir, secretsFile(config), config.localConfigFile],
      });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally { req.socket.off('close', cancel); }
  });
  const runs = path.join(store.dataDir, 'runs');
  const uploadOwner = file => {
    const [id, folder, name, ...rest] = path.relative(runs, file).split(path.sep);
    return folder === 'attachments' && name && !rest.length && sessions.find(id);
  };
  route('GET', '/api/fs/file', ({ query }) => {
    const cwd = cwdOf(query);
    const rel = check(query, { path: 'string' }).path;
    const owner = path.isAbsolute(rel) && uploadOwner(rel);
    if (owner) {
      if (!owner.cwd || !samePath(cwd, owner.cwd) || !samePath(wfs.resolveInside(store.dataDir, rel).real, rel)) {
        fail(403, 'Вложение недоступно в этой рабочей папке');
      }
      return { ...wfs.readFile(sessions.attachmentsDir(owner.id), path.basename(rel), query.ifVersion), readOnly: true };
    }
    return clipboardPreview(runs, cwd, rel) ?? wfs.readFile(cwd, rel, query.ifVersion);
  });
  route('PUT', '/api/fs/file', ({ body }) => {
    check(body, { cwd: 'string', path: 'string', content: 'string' });
    const file = path.resolve(body.cwd, body.path);
    if (isClipboardPath(file) || uploadOwner(file)) fail(409, 'Вложение доступно только для чтения');
    if (reservedPath(wfs.resolveInside(body.cwd, body.path).abs)) fail(409, 'Рабочее дерево участвует в пакетной операции');
    const saved = wfs.writeFile(body.cwd, body.path, body.content, body.version);
    recordGitWrite(store, path.resolve(body.cwd, body.path), saved.version);
    return saved;
  });
  registerProjectHooks({ route, store, sessions });
  route('GET', '/api/projects/settings', async ({ query }) => ({ projects: await projectSettings.summary(query.workspaceId) }));
  route('POST', '/api/checks/run', async ({ body }) => {
    if (closed) fail(409, 'Harness останавливается');
    runningChecks++;
    try { return await runProjectCheck(body); }
    finally { runningChecks--; }
  });
  async function runProjectCheck(body) {
    check(body, { workspaceId: 'string', command: 'string?' });
    const ws = db.workspaces.find((w) => w.id === body.workspaceId && !w.kind) || fail(404, `проект ${body.workspaceId} не найден`);
    const configured = projectSettings.configuredCheck(ws.id);
    const command = (body.command === undefined ? configured ?? suggestCheck(ws.path) : body.command.trim()) || fail(400, 'нужна команда проверки');
    const plain = ws.isGit ? null : await plainFolderIdentity(ws);
    const snapshot = () => plain ? plainFolderEvidence(ws, ws.path, config.git.excludeFromCommit)
      : candidateEvidence(ws.path, config.git.excludeFromCommit).catch(() => null);
    const finish = !plain && beginPublicationCheck(store, ws.path, command, !!configured && configured === command);
    const valid = () => db.workspaces.includes(ws) && !ws.kind &&
      (body.command !== undefined || projectSettings.configuredCheck(ws.id) === configured);
    const { before, r, after } = await sessions.integrationExecution({ kind: 'chat', id: ws.id }, newId('check'),
      valid, async () => {
        const before = await snapshot();
        if (!valid() || plain && before.rootId !== plain.rootId) fail(409, 'Проект или команда проверки изменились');
        const r = await runCheck({ cwd: ws.path, command, timeoutMs: (config.checks?.timeoutMin ?? 15) * 60000 });
        return { before, r, after: await snapshot().catch(() => null) };
      }).catch(error => { if (finish) finish({ state: 'interrupted' }); throw error; });
    const stale = !valid() || !before || before.fingerprint !== after?.fingerprint;
    const result = { ...r, ok: r.ok && !stale, state: stale ? 'stale' : r.ok ? 'passed' : r.timedOut ? 'cancelled' : 'failed',
      command, cwd: ws.path, scope: 'repository', at: Date.now(), head: before?.head ?? null, output: r.output.slice(-6000) };
    projectSettings.recordCheck(ws.id, { ...result, fingerprint: before?.fingerprint, output: undefined }, finish);
    return result;
  }

  function closeFiles() {
    closed = true;
    clearInterval(sddTimer);
  }
  closeFiles.hasUpdateActivity = () => sddBusy || runningChecks > 0;
  return closeFiles;
}
