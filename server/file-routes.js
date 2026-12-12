import { clipboardPreview, isClipboardPath } from './clipboard-attachments.js';
import path from 'node:path';
import { newId } from './sessions.js';
import { recordGitWrite } from './commit-scope.js';
import * as wfs from './fs.js';
import { pickFolder } from './pick-folder.js';
import { runCheck, suggestCheck } from './checks.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { readSdd } from './sdd.js';
import { check, fail, cwdOf } from './route-validation.js';

export function registerFileRoutes({ route, config, store, sessions, tasks, bus, wss, projectSettings, reservedPath }) {
  const { db } = store;

  // ---- /full-task SDD artifacts: polled while a session in that folder runs, broadcast on change (per session) ----
  const sddScope = (s) => {
    const task = s.taskId && tasks.find(s.taskId);
    return { key: task ? tasks.key(task) : null, since: s.createdAt || 0 };
  };
  const sddSeen = new Map(); // session id -> last JSON
  let sddBusy = false;
  const sddTimer = setInterval(async () => {
    if (!wss.clients.size || sddBusy) return;
    sddBusy = true;
    try {
      for (const s of db.sessions.filter((x) => x.status === 'running' && !x.virtual && x.cwd)) {
        const data = await readSdd(s.cwd, sddScope(s));
        const json = JSON.stringify(data);
        if ((sddSeen.get(s.id) ?? '{"plans":[]}') !== json) bus.send({ t: 'sdd', cwd: s.cwd, sessionId: s.id, ...data });
        sddSeen.set(s.id, json);
      }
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
  route('GET', '/api/fs/file', ({ query }) => {
    const cwd = cwdOf(query);
    const rel = check(query, { path: 'string' }).path;
    return clipboardPreview(path.join(store.dataDir, 'runs'), cwd, rel) ?? wfs.readFile(cwd, rel, query.ifVersion);
  });
  route('PUT', '/api/fs/file', ({ body }) => {
    if (typeof body.path === 'string' && typeof body.cwd === 'string' && isClipboardPath(path.resolve(body.cwd, body.path))) fail(409, 'Вставленный текст доступен для чтения');
    check(body, { cwd: 'string', path: 'string', content: 'string' });
    if (reservedPath(wfs.resolveInside(body.cwd, body.path).abs)) fail(409, 'Рабочее дерево участвует в пакетной операции');
    const saved = wfs.writeFile(body.cwd, body.path, body.content, body.version);
    recordGitWrite(store, path.resolve(body.cwd, body.path), saved.version);
    return saved;
  });
  route('GET', '/api/projects/settings', async () => ({ projects: await projectSettings.summary() }));
  route('POST', '/api/checks/run', async ({ body }) => {
    check(body, { workspaceId: 'string', command: 'string?' });
    const ws = db.workspaces.find((w) => w.id === body.workspaceId && !w.kind) || fail(404, `проект ${body.workspaceId} не найден`);
    const configured = projectSettings.configuredCheck(ws.id);
    const command = (body.command === undefined ? configured ?? suggestCheck(ws.path) : body.command.trim()) || fail(400, 'нужна команда проверки');
    const snapshot = () => ws.isGit ? candidateEvidence(ws.path, config.git.excludeFromCommit).catch(() => null) : null;
    const { before, r, after } = await sessions.integrationExecution({ kind: 'chat', id: ws.id }, newId('check'),
      () => db.workspaces.includes(ws) && (body.command !== undefined || projectSettings.configuredCheck(ws.id) === configured), async () => {
        const before = await snapshot();
        const r = await runCheck({ cwd: ws.path, command, timeoutMs: (config.checks?.timeoutMin ?? 15) * 60000 });
        return { before, r, after: await snapshot() };
      });
    const stale = ws.isGit && (!before || before.fingerprint !== after?.fingerprint);
    const result = { ...r, ok: r.ok && !stale, state: stale ? 'stale' : r.ok ? 'passed' : r.timedOut ? 'cancelled' : 'failed',
      command, cwd: ws.path, scope: 'repository', at: Date.now(), head: before?.head ?? null, output: r.output.slice(-6000) };
    projectSettings.recordCheck(ws.id, { ...result, output: undefined });
    return result;
  });

  return () => clearInterval(sddTimer);
}
