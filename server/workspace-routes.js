import { samePath, insidePath } from './workspace-paths.js';
import { createWorktreeCleanup } from './worktree-cleanup.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as spawnProcess } from 'node:child_process';
import { expandHome } from './config.js';
import { createProjectFolder } from './project-folder.js';
import { newId } from './sessions.js';
import { commonDir } from './orchestration.js';
import * as git from './git.js';
import { resolveCommand, spawnOptions } from './runner.js';
import { limiter } from './execution-admission.js';
import { jobStep } from './jobs.js';
import { check, fail } from './route-validation.js';

export async function registerWorkspaceRoutes({ route, config, store, bus, tasks, sessions, orch, projectSettings, getWs, physicalPath, openSpawner }) {
  const { db } = store;

  const emitWorkspaces = () => {
    store.save();
    bus.send({ t: 'workspaces', workspaces: db.workspaces });
  };
  // ---- worktree management ----
  // tests inject a stub instead of launching a file manager; a .cmd launcher (code.cmd) is resolved like the agent CLIs
  openSpawner ||= (command, args, o) => {
    const { file, args: pre } = resolveCommand(command);
    return spawnProcess(file, [...pre, ...args], o);
  };
  const wtCache = new Map(); // path -> { at, data: Promise } — the git-heavy fields (dirty, ahead)
  const WT_CACHE_MS = 30000;
  const gitSlots = limiter(4); // ~10 repos x 10-20 worktrees: at most 4 enrichment git runs at a time
  const metaKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  // sessions working in the worktree `root`, also from a subfolder of it (a known worktreePath is exact)
  const sessionsIn = (root) => db.sessions.filter((s) => !s.virtual && (s.worktreePath ? samePath(s.worktreePath, root) : insidePath(root, s.cwd)));
  const waitGone = async (pid) => {
    for (let i = 0; i < 50; i++) {
      try { process.kill(pid, 0); } catch { return; }
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  function taskOf(ws, wt) {
    return db.tasks.find(t => t.worktrees?.some(row => row.workspaceId === ws.id && samePath(row.path, wt.path)))
      || sessionsIn(wt.path).map((s) => s.taskId && tasks.find(s.taskId)).find(Boolean)
      || db.tasks.find(t => wt.branch && t.workspaceId === ws.id && t.branch === wt.branch &&
        !t.unconfirmedWorktrees?.some(row => samePath(row.path, wt.path))) || null;
  }

  /** git-heavy fields of one worktree (status + ahead of its base), cached 30 s, at most 4 computations at a time. */
  function worktreeGit(ws, wt, fresh = false) {
    const hit = wtCache.get(wt.path);
    if (!fresh && hit && Date.now() - hit.at < WT_CACHE_MS) return hit.data;
    const data = gitSlots(async () => {
      const task = taskOf(ws, wt);
      const base = task?.targets?.[0] || projectSettings.baseFor(ws.id);
      const [st, baseRef, ct] = await Promise.all([
        git.status(wt.path).catch(() => null),
        git.startPoint(ws.path, base).catch(() => null),
        wt.head ? git.git(wt.path, ['log', '-1', '--format=%ct', 'HEAD']).then((r) => Number(r.stdout.trim()) * 1000 || 0, () => 0) : 0,
      ]);
      if (!st) throw new Error('Состояние Git в рабочем дереве недоступно');
      const ahead = baseRef && wt.head ? (await git.revList(wt.path, `${baseRef}..HEAD`).catch(() => null))?.length ?? null : 0;
      return { dirty: st.files.length, ahead, base, committedAt: ct || null };
    });
    wtCache.set(wt.path, { at: Date.now(), data });
    data.catch(() => wtCache.delete(wt.path));
    return data;
  }

  /**
   * mtime of the worktree's HEAD reflog (logs/HEAD: commit, checkout, reset), else of HEAD: one cheap stat. Never the
   * index - a read like `git status` could rewrite it without any activity.
   */
  function gitTouchedAt(wtPath) {
    let gitDir = path.join(wtPath, '.git');
    try {
      // a linked worktree has a .git FILE: "gitdir: <repo>/.git/worktrees/<name>"
      if (fs.statSync(gitDir).isFile()) gitDir = path.resolve(wtPath, fs.readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/m)[1].trim());
    } catch {
      return 0;
    }
    for (const f of [path.join('logs', 'HEAD'), 'HEAD']) {
      try { return Math.floor(fs.statSync(path.join(gitDir, f)).mtimeMs); } catch {}
    }
    return 0;
  }

  /**
   * One `git worktree list` + meta + sessions + stats by default; dirty/ahead (git per worktree) only with `enrich`
   * (or from a fresh cache entry), so a repository with 20 worktrees lists instantly.
   */
  async function listWorktrees(ws, enrich = false) {
    const list = await git.worktrees(ws.path);
    await orch.linkAgentWorktrees([[ws, list]]).catch(() => {});
    // meta remembers its repository: a leftover folder of it (below) is attributed even under a shared worktreeRoot
    let tagged = false;
    for (const wt of list.filter((w) => !w.main)) {
      const m = db.worktreeMeta?.[metaKey(wt.path)];
      if (m && !m.repo) {
        m.repo = list[0].path;
        tagged = true;
      }
    }
    if (tagged) store.save();
    return [...(await Promise.all(list.map((wt) => worktreeView(ws, wt, enrich)))), ...orphanWorktrees(list)];
  }

  /**
   * Folders git no longer lists but the harness knows (a meta entry) under the worktree root: a removal that failed
   * part-way (Windows: git unregistered it, a held file kept the folder). Listed so its lastError shows and
   * «Удалить папку» (DELETE with orphan: true) can finish the job.
   */
  function orphanWorktrees(list) {
    const main = list[0]?.path;
    if (!main) return [];
    const root = git.worktreeRootFor(main, config.worktreeRoot);
    let dirs = [];
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !/\.stale-\d+$/.test(d.name)).map((d) => path.join(root, d.name));
    } catch {}
    return dirs.filter((p) => {
      const meta = orch.worktreeMeta(p);
      if (!meta?.createdBy || list.some((w) => samePath(w.path, p))) return false;
      return meta.repo ? samePath(meta.repo, main) : !config.worktreeRoot; // the default <repo>-worktrees is this repo's
    }).map((p) => {
      const meta = orch.worktreeMeta(p);
      return {
        path: p, branch: null, head: null, main: false, orphan: true, detached: false, enriched: true, dirty: null, ahead: null,
        taskId: null, taskStatus: null, pr: null, sessions: 0, running: 0, lastActivityAt: meta.lastError?.at ?? null,
        meta, createdBy: meta.createdBy || 'external',
      };
    });
  }

  async function worktreeView(ws, wt, enrich) {
    const hit = wtCache.get(wt.path);
    const cached = hit && Date.now() - hit.at < WT_CACHE_MS ? hit.data : null;
    const probe = wt.available === false ? null : enrich ? worktreeGit(ws, wt) : cached;
    const info = probe ? await probe.catch(() => null) : null;
    const task = taskOf(ws, wt);
    const placed = sessionsIn(wt.path);
    const here = placed.filter(s => !s.archived);
    const meta = orch.worktreeMeta(wt.path) || {};
    const generatedLabel = meta.label && placed.some(s => s.plan && s.worktreeName === meta.label &&
      meta.label === `plan-${s.plan.planId.slice(0, 6)}-${s.plan.nodeId}`) ? meta.label : undefined;
    const last = Math.max(0, gitTouchedAt(wt.path), info?.committedAt || 0, ...here.map((s) => s.lastActivityAt || 0));
    return {
      ...wt,
      ...(generatedLabel && { generatedLabel }),
      ...(probe && !info ? { available: false } : {}),
      enriched: !!info,
      dirty: info?.dirty ?? null,
      ahead: info?.ahead ?? null,
      taskId: task?.id ?? null,
      taskStatus: task?.status ?? null,
      pr: task?.pr ? { state: task.pr.state, url: task.pr.url } : null,
      sessions: here.length,
      running: here.filter((s) => s.status === 'running').length,
      lastActivityAt: last || null,
      meta,
      // who made it: the UI, an agent session, or not the harness (an existing CLI / full-task worktree)
      createdBy: meta.createdBy || (wt.main ? 'user' : 'external'),
      detached: !!wt.detached,
    };
  }
  /** A registered workspace or one of its worktrees (the only folders /api/open and worktree meta accept). */
  async function registeredFolder(p) {
    for (const ws of db.workspaces) {
      if (samePath(ws.path, p)) return ws;
      if (ws.isGit && (await git.worktrees(ws.path).catch(() => [])).some((w) => samePath(w.path, p))) return ws;
    }
    return null;
  }
  // workspaces
  /** db.prefs.recentFolders: the last 10 folders a chat was started in or registered (newest first). */
  function rememberFolder(p) {
    db.prefs ||= {};
    db.prefs.recentFolders = [p, ...(db.prefs.recentFolders || []).filter((x) => !samePath(x, p))].slice(0, 10);
    store.save();
  }

  function defaultProjectsDir() {
    return db.workspaces.find((w) => w.kind === 'root')?.path || path.resolve(expandHome(config.workspaces?.root || '~/Projects'));
  }

  async function addWorkspace(rawPath, name, kind, requireGitRoot = false) {
    const p = path.resolve(rawPath);
    if (!path.isAbsolute(rawPath) || !fs.existsSync(p) || !fs.statSync(p).isDirectory()) fail(400, `не существующая абсолютная папка: ${rawPath}`);
    const existing = db.workspaces.find((w) => samePath(w.path, p));
    const rootRepo = fs.existsSync(path.join(p, '.git'));
    if (existing) {
      if (!kind && existing.kind !== 'root' && (!existing.isGit || existing.kind === 'folder') && rootRepo && await git.isRepo(p)) {
        existing.isGit = true;
        delete existing.kind;
        emitWorkspaces();
        syncRootWorkspace();
      }
      return existing;
    }
    const isGit = (!requireGitRoot || rootRepo) && await git.isRepo(p);
    const ws = { id: newId('w', 3), name: name?.trim() || path.basename(p), path: p, isGit, ...(kind ? { kind } : {}) };
    db.workspaces.push(ws);
    emitWorkspaces();
    if (!kind) syncRootWorkspace();
    return ws;
  }

  /**
   * The projects folder as a folder workspace (kind 'root', listed first): workspaces.root, else the deepest common
   * parent of >= 2 registered repositories. A chat there sees every project under it.
   */
  function syncRootWorkspace() {
    const configured = config.workspaces?.root ? path.resolve(expandHome(config.workspaces.root)) : null;
    const repos = db.workspaces.filter((w) => !w.kind).map((w) => w.path);
    const rootPath = configured && fs.existsSync(configured) ? configured : repos.length >= 2 ? commonDir(repos) : null;
    const cur = db.workspaces.find((w) => w.kind === 'root');
    if (!rootPath) {
      if (cur) {
        db.workspaces = db.workspaces.filter((w) => w !== cur);
        emitWorkspaces();
      }
      return;
    }
    if (cur && samePath(cur.path, rootPath) && db.workspaces[0] === cur) return;
    const ws = cur ? Object.assign(cur, { path: rootPath, name: path.basename(rootPath) }) : { id: newId('w', 3), name: path.basename(rootPath), path: rootPath, isGit: false, kind: 'root' };
    db.workspaces = [ws, ...db.workspaces.filter((w) => w !== ws && !samePath(w.path, rootPath))];
    emitWorkspaces();
  }

  route('POST', '/api/workspaces', async ({ body }) => {
    check(body, { path: 'string', name: 'string?', kind: 'string?' });
    if (body.kind && body.kind !== 'folder') fail(400, 'kind: "folder" (или не указывать для репозитория)');
    const ws = await addWorkspace(body.path, body.name, body.kind);
    if (body.kind === 'folder') rememberFolder(ws.path);
    return ws;
  });
  route('POST', '/api/workspaces/create', async ({ body }) => {
    check(body, { parent: 'string?', name: 'string', initGit: 'boolean?' });
    const dir = await createProjectFolder(body, defaultProjectsDir());
    const workspace = await addWorkspace(dir, body.name.trim(), undefined, true);
    rememberFolder(dir);
    return workspace;
  });
  /** Clone a repository and register it: dest defaults to the projects folder, the folder name comes from the URL. */
  route('POST', '/api/workspaces/clone', async ({ body }) => {
    check(body, { url: 'string', dest: 'string?', name: 'string?' });
    const folder = String(body.url).trim().replace(/\/+$/, '').replace(/\.git$/i, '').split(/[/\\:]/).pop();
    if (!folder) fail(400, `не удалось понять имя папки из адреса: ${body.url}`);
    const dest = path.resolve(expandHome(body.dest || config.workspaces?.root || '.'));
    const dir = path.join(dest, folder);
    const known = db.workspaces.find((w) => samePath(w.path, dir));
    if (known) return known;
    await git.clone(body.url, dir);
    const ws = await addWorkspace(dir, body.name);
    rememberFolder(dir);
    return ws;
  });
  // config.workspaces: { root, repos } — repos are names under root (or absolute paths); empty repos = every git repo directly under root
  async function registerConfiguredWorkspaces() {
    const { repos = [] } = config.workspaces || {};
    const root = expandHome(config.workspaces?.root ?? null);
    const list = repos.length ? repos.map((r) => (path.isAbsolute(r) ? r : path.join(root || '', r)))
      : root && fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, '.git'))).map((d) => path.join(root, d.name))
        : [];
    const stale = db.workspaces.filter((w) => !w.kind && !w.isGit && fs.existsSync(path.join(w.path, '.git')));
    for (const p of new Set([...list, ...stale.map((w) => w.path)])) await addWorkspace(p).catch((e) => console.warn(`workspaces: skip ${p}: ${e.message}`));
  }
  await registerConfiguredWorkspaces();
  syncRootWorkspace();
  await sessions.reresolveWorkspaces(); // data saved before the repo-first rule
  sessions.autoArchive();
  sessions.purge();
  route('DELETE', '/api/workspaces/:id', ({ params }) => {
    getWs(params.id);
    db.workspaces = db.workspaces.filter((w) => w.id !== params.id);
    emitWorkspaces();
    syncRootWorkspace();
  });
  route('GET', '/api/workspaces/:id/worktrees', ({ params, query }) => listWorktrees(getWs(params.id), query.enrich === '1'));
  route('GET', '/api/worktrees/info', async ({ query }) => {
    const p = check(query, { path: 'string' }).path;
    const ws = (await registeredFolder(p)) || fail(400, `не зарегистрированная рабочая папка и не её рабочее дерево: ${p}`);
    const wt = ws.isGit && (await git.worktrees(ws.path)).find((w) => samePath(w.path, p)) || fail(404, `не рабочее дерево ${ws.name}: ${p}`);
    return worktreeView(ws, wt, true);
  });
  route('POST', '/api/workspaces/:id/worktrees', async ({ params, body }) => {
    const ws = getWs(params.id);
    check(body, { name: 'string', base: 'string?' });
    try {
      const { createdFrom, ...wt } = await git.addWorktree(ws.path, {
        branch: git.sanitizeBranch(body.name),
        start: body.base?.trim() || null,
        projectBase: projectSettings.baseFor(ws.id),
        worktreeRoot: config.worktreeRoot,
      });
      const meta = createdFrom ? orch.markWorktree(wt.path, { createdBy: 'user', createdFrom }) : orch.worktreeMeta(wt.path);
      orch.markWorktree(ws.path, { lastError: undefined });
      return { ...wt, ...(meta ? { meta } : {}) };
    } catch (e) {
      orch.markWorktree(ws.path, { lastError: { text: `Не удалось создать рабочее дерево: ${e.message}`, at: Date.now() } });
      throw e;
    }
  });

  const cleanup = createWorktreeCleanup({
    getWorkspace: getWs, samePath, keyOf: (p) => metaKey(physicalPath(p)),
    isPrimary: (p) => db.workspaces.some((w) => insidePath(p, w.path) || insidePath(physicalPath(p), physicalPath(w.path))),
    getMeta: (p) => orch.worktreeMeta(p) || {},
    baseOf: (ws, wt) => taskOf(ws, wt)?.targets?.[0] || projectSettings.baseFor(ws.id),
    activity: (p, ws, wt) => {
      const here = sessionsIn(p);
      const actual = physicalPath(p);
      const uses = db.sessions.filter((s) => [s.cwd, ...(s.includeDirs || [])].some((dir) => insidePath(actual, physicalPath(dir))));
      const active = (s) => sessions.isRunning(s.id) || s.status === 'running' || s.turnClosing || s.warm || sessions.cliLive(s.id) || !!s.bgShells?.length ||
        (s.kind === 'terminal' && (!!s.pid || !['exited', 'stopped'].includes(s.status)));
      return [
        [...here, ...uses].some(active) && 'Работает агент, терминал или фоновый процесс',
        here.some((s) => !s.archived && (s.waitingFor || s.awaitedBy || s.interrupted || s.startRetryAt || s.revive?.due || s.queue?.length)) &&
          'Есть ожидание, незавершённый ход или сообщения в очереди',
        here.some((s) => s.pinnedAt) && 'В дереве есть закреплённый чат',
        ['in_progress', 'review'].includes(taskOf(ws, wt)?.status) && 'Рабочее дерево используется активной задачей',
      ].filter(Boolean);
    },
    removed: (p) => {
      for (const s of sessionsIn(p)) if (!s.archived) sessions.archive(s.id, true);
      wtCache.delete(p);
    },
    sleep: (p) => orch.markWorktree(p, { sleeping: true }),
  });
  sessions.hooks.worktreeReserved = cleanup.reservedPath;
  route('POST', '/api/worktrees/cleanup/preview', ({ body }) => cleanup.preview(body?.rows, body?.operation));
  route('POST', '/api/worktrees/cleanup/apply', ({ body }) => cleanup.apply(check(body, { id: 'string' }).id));
  route('DELETE', '/api/workspaces/:id/worktrees', async ({ params, body }) => {
    const ws = getWs(params.id);
    check(body, { path: 'string', force: 'boolean?', deleteBranch: 'string?', orphan: 'boolean?' });
    if (body.orphan) {
      // «Удалить папку»: a leftover git no longer lists — only the folder goes (rename + rm), no git command on it
      const list = await git.worktrees(ws.path);
      const o = orphanWorktrees(list).find((x) => samePath(x.path, body.path)) || fail(404, `не оставшаяся папка рабочего дерева ${ws.name}: ${body.path}`);
      for (const s of sessionsIn(o.path)) sessions.archive(s.id, true, { stop: true });
      if (!(await git.removeDir(o.path))) {
        orch.markWorktree(o.path, { lastError: { text: 'Не удалось удалить папку: файлы заняты другим процессом', at: Date.now() } });
        fail(409, `не удалось удалить папку ${o.path}: файлы заняты другим процессом`);
      }
      delete db.worktreeMeta[metaKey(o.path)];
      store.save();
      bus.send({ t: 'worktree.meta', path: o.path, meta: {} });
      await git.git(ws.path, ['worktree', 'prune', '--expire', 'now'], { ok: [0, 128] }).catch(() => {});
      return { removed: true, orphan: true, branchDeleted: false, archivedSessions: 0 };
    }
    if (body.deleteBranch && !['no', 'safe', 'force'].includes(body.deleteBranch)) fail(400, 'deleteBranch: no, safe или force');
    const wt = (await git.worktrees(ws.path)).find((w) => samePath(w.path, body.path)) || fail(404, `не рабочее дерево ${ws.name}: ${body.path}`);
    if (wt.main) fail(400, 'основное рабочее дерево репозитория удалить нельзя');
    const info = await worktreeGit(ws, wt, true).catch(() => null);
    if (!info || info.ahead === null) fail(409, 'Не удалось проверить рабочее дерево перед удалением');
    const here = sessionsIn(wt.path);
    const running = here.filter((s) => s.status === 'running').length;
    if ((info.dirty || info.ahead || running) && !body.force) {
      throw Object.assign(new Error(`${wt.path}: незакоммиченных изменений — ${info.dirty}, коммитов не в ${info.base} — ${info.ahead}, идущих ходов — ${running}; передайте force, чтобы удалить всё равно`), { status: 409, details: { dirty: info.dirty, ahead: info.ahead, running } });
    }
    jobStep('Остановка сессий', { done: 0, total: here.length });
    for (const [i, s] of here.entries()) {
      jobStep('Остановка сессий', { done: i + 1, total: here.length });
      if (s.status === 'running' || s.kind === 'terminal') {
        try { sessions.stop(s.id); } catch {}
      }
      sessions.archive(s.id, true, { stop: true }); // hidden from the sidebar; transcripts kept
    }
    await Promise.all(here.filter((s) => s.pid).map((s) => waitGone(s.pid)));
    jobStep('git worktree remove');
    try {
      await git.removeWorktree(ws.path, wt.path, { force: body.force === true });
    } catch (e) {
      orch.markWorktree(wt.path, { lastError: { text: `Не удалось удалить: ${e.message}`, at: Date.now() }, repo: ws.path }); // «Не удалось удалить» under it
      throw e;
    }
    orch.markWorktree(wt.path, { lastError: undefined });
    // parents that could read this worktree (a child's includeDirs) stop referring to it
    for (const s of db.sessions.filter((x) => (x.includeDirs || []).some((d) => samePath(d, wt.path)))) {
      sessions.patch(s.id, { includeDirs: s.includeDirs.filter((d) => !samePath(d, wt.path)) }, { strict: false });
    }
    let branchDeleted = false;
    if (wt.branch && body.deleteBranch && body.deleteBranch !== 'no') {
      const r = await git.git(ws.path, ['branch', body.deleteBranch === 'force' ? '-D' : '-d', wt.branch], { ok: [0, 1] });
      branchDeleted = r.code === 0; // -d refuses an unmerged branch: kept
    }
    wtCache.delete(wt.path);
    return { removed: true, branchDeleted, archivedSessions: here.length };
  });
  route('PATCH', '/api/worktrees/meta', async ({ body }) => {
    check(body, { path: 'string', label: 'string?', note: 'string?', pinned: 'boolean?', sleeping: 'boolean?', force: 'boolean?' });
    const p = path.resolve(body.path);
    if (!(await registeredFolder(p))) fail(400, `не зарегистрированная рабочая папка и не её рабочее дерево: ${body.path}`);
    if (cleanup.reservedPath(p)) fail(409, 'Рабочее дерево участвует в пакетной операции');
    if (body.sleeping) {
      const here = sessionsIn(p);
      const running = here.filter((s) => s.kind === 'chat' && s.status === 'running');
      if (running.length && !body.force) {
        throw Object.assign(new Error(`в этом рабочем дереве идут ходы агентов (${running.length}); передайте force, чтобы остановить их`), { status: 409, details: { running: running.length } });
      }
      for (const s of here) if (s.kind === 'terminal' || s.status === 'running') try { sessions.stop(s.id); } catch {}
    }
    // stored and broadcast (`worktree.meta`) like every other meta change
    return orch.markWorktree(p, Object.fromEntries(['label', 'note', 'pinned', 'sleeping'].filter((k) => k in body).map((k) => [k, body[k]])));
  });
  /** A file the person may open from the chat: in a registered folder or its worktree, or a chat's own attachments. */
  async function openableRoot(f) {
    const within = (dir, p) => { const r = path.relative(dir, p); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
    const runs = path.join(store.dataDir, 'runs');
    if (within(runs, f) && path.relative(runs, f).split(path.sep)[1] === 'attachments') return runs;
    for (const ws of db.workspaces) {
      if (within(ws.path, f)) return ws.path;
      if (ws.isGit) {
        const wt = (await git.worktrees(ws.path).catch(() => [])).find((w) => within(w.path, f));
        if (wt) return wt.path;
      }
    }
    return null;
  }
  // a program or a script is never started from a click: its folder is shown instead
  const RUNNABLE = /\.(exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|mjs|wsf|wsh|msi|msp|scr|pif|lnk|url|hta|cpl|reg|jar|appref-ms|application|sh|command|app)$/i;

  route('POST', '/api/open', async ({ body }) => {
    check(body, { target: 'string' });
    if (!['explorer', 'ide', 'file', 'reveal'].includes(body.target)) fail(400, 'target: "explorer", "ide", "file" или "reveal"');
    const fm = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    let command;
    let args;
    let revealed;
    // «file»: the default program for it; «reveal»: its folder, the file selected. `path` may be relative to `cwd`.
    if (body.target === 'file' || body.target === 'reveal') {
      check(body, { path: 'string' });
      const f = path.resolve(typeof body.cwd === 'string' ? body.cwd : '', body.path);
      if (!path.isAbsolute(body.path) && typeof body.cwd !== 'string') fail(400, 'path: абсолютный путь (или cwd)');
      if (!(await openableRoot(f))) fail(400, `не в рабочей папке и не вложение чата: ${body.path}`);
      if (!fs.existsSync(f)) fail(404, `файла больше нет: ${f}`);
      revealed = body.target === 'reveal' || RUNNABLE.test(f);
      command = fm;
      args = !revealed ? [f] : process.platform === 'win32' ? ['/select,', f] : process.platform === 'darwin' ? ['-R', f] : [path.dirname(f)];
    } else {
      check(body, { cwd: 'string' });
      const p = path.resolve(body.cwd);
      if (!(await registeredFolder(p))) fail(400, `не зарегистрированная рабочая папка и не её рабочее дерево: ${body.cwd}`);
      if (body.target === 'ide') {
        if (!config.ide?.command) fail(400, 'IDE не настроена (config.ide)');
        command = config.ide.command;
        args = (config.ide.args || ['{path}']).map((a) => String(a).replace(/\{path\}/g, p));
      } else {
        command = fm;
        args = [p];
      }
    }
    const failOpen = (e) => fail(400, `Не удалось запустить «${[command].flat()[0]}»: ${e.message}`);
    let child;
    try {
      const options = spawnOptions({ stdio: 'ignore' }, { group: true });
      if (process.platform === 'win32' && command === fm) options.windowsHide = false;
      child = openSpawner(command, args, options);
    } catch (e) {
      failOpen(e);
    }
    child.on('error', () => {});
    if (!child.pid) await new Promise((resolve, reject) => child.once('error', reject)).catch(failOpen); // ENOENT etc. come async
    child.unref?.();
    return revealed === undefined ? { ok: true } : { ok: true, revealed };
  });

  async function reloadWorkspaces() {
    await registerConfiguredWorkspaces();
    syncRootWorkspace();
    emitWorkspaces();
  }

  return { addWorkspace, reloadWorkspaces, defaultProjectsDir, rememberFolder, sessionsIn, openableRoot, reservedPath: cleanup.reservedPath };
}
