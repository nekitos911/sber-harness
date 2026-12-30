import { samePath, insidePath } from './workspace-paths.js';
import { createWorktreeCleanup, gitFacts, unchangedOrphan, verifyWorktreeOwner } from './worktree-cleanup.js';
import { createWorktreeRetention } from './worktree-retention.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { spawn as spawnProcess } from 'node:child_process';
import { expandHome } from './config.js';
import { createProjectFolder, createProjectStarter } from './project-folder.js';
import { copyWindowsFile, focusExplorer } from './explorer-focus.js';
import { resolveInside } from './fs.js';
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
  const nativeOpen = !openSpawner;
  openSpawner ||= (command, args, o) => {
    const { file, args: pre } = resolveCommand(command);
    return spawnProcess(file, [...pre, ...args], o);
  };
  const wtCache = new Map(); // expensive dirty/ahead facts for the same checkout only
  const WT_CACHE_MS = 30000;
  const gitSlots = limiter(4); // ~10 repos x 10-20 worktrees: at most 4 enrichment git runs at a time
  const metaKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  // sessions working in the worktree `root`, also from a subfolder of it (a known worktreePath is exact)
  const sessionsIn = (root) => db.sessions.filter((s) => !s.virtual && (s.worktreePath ? samePath(s.worktreePath, root) : insidePath(root, s.cwd)));

  const taskHasTree = (t, ws, wt) => t.worktrees?.some(row => row.workspaceId === ws.id && samePath(row.path, wt.path));
  const taskHasBranch = (t, ws, wt) => wt.branch && t.workspaceId === ws.id && t.branch === wt.branch &&
    !t.unconfirmedWorktrees?.some(row => samePath(row.path, wt.path));
  function taskOf(ws, wt, placed) {
    return db.tasks.find(t => taskHasTree(t, ws, wt))
      || (placed ?? sessionsIn(wt.path)).map((s) => s.taskId && tasks.find(s.taskId)).find(Boolean)
      || db.tasks.find(t => taskHasBranch(t, ws, wt)) || null;
  }

  function treeSessions(list) {
    const groups = new Map(list.map(wt => [metaKey(wt.path), []]));
    for (const s of db.sessions) {
      if (s.virtual) continue;
      let dir = metaKey(s.worktreePath || s.cwd);
      for (;;) {
        groups.get(dir)?.push(s);
        const parent = path.dirname(dir);
        if (s.worktreePath || parent === dir) break;
        dir = parent;
      }
    }
    return groups;
  }

  function worktreeProbes(ws) {
    // Share repository-scoped Git reads within this response, even when worktrees queue for a slot.
    let defaultBase;
    const refs = new Map();
    const commits = new Map();
    const counts = new Map();
    return async (wt, target) => {
      const base = wt.head ? target || await (defaultBase ??= projectSettings.baseForAsync(ws.id)) : null;
      if (base && !refs.has(base)) refs.set(base, git.startPoint(ws.path, base, true, config.git?.autoFetch).catch(() => null));
      if (wt.head && !commits.has(wt.head)) {
        commits.set(wt.head, git.git(ws.path, ['log', '-1', '--format=%ct', wt.head, '--'])
          .then(r => Number(r.stdout.trim()) * 1000 || null, () => null));
      }
      const [st, baseRef, committedAt] = await Promise.all([
        git.status(wt.path),
        refs.get(base),
        commits.get(wt.head),
      ]);
      const range = baseRef && `${baseRef}..${wt.head}`;
      if (range && !counts.has(range)) {
        counts.set(range, git.git(ws.path, ['rev-list', '--count', range, '--'])
          .then(r => Number(r.stdout.trim()), () => null));
      }
      return { dirty: st.files.length, ahead: await counts.get(range) ?? null, base, committedAt: committedAt ?? null };
    };
  }

  function worktreeGit(ws, wt, target, probe) {
    const key = metaKey(wt.path);
    const hit = wtCache.get(key);
    const baseChoice = target || (db.prefs?.baseByWorkspace?.[ws.id] ?? undefined);
    const matches = hit && wt.available !== false && hit.head === wt.head && hit.branch === wt.branch &&
      hit.workspaceId === ws.id && hit.baseChoice === baseChoice && Date.now() - hit.at < WT_CACHE_MS;
    if (hit && !matches) wtCache.delete(key);
    if (!probe || wt.available === false) return matches ? hit.data : null;
    const entry = { at: Date.now(), head: wt.head, branch: wt.branch, workspaceId: ws.id, baseChoice, data: null };
    wtCache.set(key, entry);
    return gitSlots(() => probe(wt, baseChoice)).then(data => {
      entry.data = data;
      return data;
    }, () => {
      if (wtCache.get(key) === entry) wtCache.delete(key);
      return null;
    });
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
   * (or from a completed cache entry). Fast lists never join the enrichment queue.
   */
  async function listWorktrees(ws, enrich = false) {
    const list = await git.worktrees(ws.path);
    await orch.linkAgentWorktrees([[ws, list.filter(w => w.available !== false)]]).catch(() => {});
    // meta remembers its repository: a leftover folder of it (below) is attributed even under a shared worktreeRoot
    let tagged = false;
    for (const wt of list.filter((w) => !w.main && w.available !== false)) {
      const m = db.worktreeMeta?.[metaKey(wt.path)];
      if (m && !m.repo) {
        m.repo = list[0].path;
        tagged = true;
      }
    }
    if (tagged) store.save();
    const placed = treeSessions(list);
    const probe = enrich ? worktreeProbes(ws) : null;
    return [...(await Promise.all(list.map(wt => worktreeView(ws, wt, probe, placed.get(metaKey(wt.path)))))), ...orphanWorktrees(list)];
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
    const listed = new Set(list.map(w => metaKey(w.path)));
    return dirs.flatMap((p) => {
      if (listed.has(metaKey(p))) return [];
      const meta = orch.worktreeMeta(p);
      if (!meta?.createdBy || (meta.repo ? !samePath(meta.repo, main) : config.worktreeRoot)) return [];
      return [{
        path: p, branch: null, head: null, main: false, orphan: true, detached: false, enriched: true, dirty: null, ahead: null,
        taskId: null, taskStatus: null, pr: null, sessions: 0, running: 0, lastActivityAt: meta.lastError?.at ?? null,
        meta, createdBy: meta.createdBy || 'external',
      }];
    });
  }

  async function worktreeView(ws, wt, probe, placed = sessionsIn(wt.path)) {
    const task = taskOf(ws, wt, placed);
    const info = await worktreeGit(ws, wt, task?.targets?.[0], probe);
    const unavailable = wt.available === false || (probe && !info);
    const here = placed.filter(s => !s.archived);
    const meta = orch.worktreeMeta(wt.path, true) || {};
    const generatedLabel = meta.label && placed.some(s => s.plan && s.worktreeName === meta.label &&
      meta.label === `plan-${s.plan.planId.slice(0, 6)}-${s.plan.nodeId}`) ? meta.label : undefined;
    const last = Math.max(0, unavailable ? 0 : gitTouchedAt(wt.path), info?.committedAt || 0, ...here.map((s) => s.lastActivityAt || 0));
    return {
      ...wt,
      ...(generatedLabel && { generatedLabel }),
      ...(unavailable && { available: false, head: '' }),
      enriched: !!info,
      dirty: info?.dirty ?? null,
      ahead: info?.ahead ?? null,
      ...(!wt.main && !unavailable && { comparisonBase: task?.targets?.[0] || info?.base || null }),
      taskId: task?.id ?? null,
      taskStatus: task?.status ?? null,
      pr: task?.pr ? { state: task.pr.state, url: task.pr.url } : null,
      sessions: here.length,
      running: here.filter((s) => s.status === 'running').length,
      lastActivityAt: last || null,
      meta,
      // who made it: the UI, an agent session, or not the harness (an existing CLI / full-task worktree)
      createdBy: meta.createdBy || (wt.main ? 'user' : 'external'),
      detached: !unavailable && !!wt.detached,
    };
  }
  /** A registered workspace or one of its worktrees (the only folders /api/open and worktree meta accept). */
  async function registeredFolder(p) {
    const direct = db.workspaces.find(ws => samePath(ws.path, p));
    if (direct) return direct;
    return (await registeredTree(p, false))?.ws ?? null;
  }

  async function registeredTree(p, includeUnavailable) {
    for (const ws of db.workspaces) {
      if (!ws.isGit) continue;
      const wt = (await git.worktrees(ws.path).catch(() => [])).find(w =>
        (includeUnavailable || w.available !== false) && samePath(w.path, p));
      if (wt) return { ws, wt };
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
    if (!path.isAbsolute(rawPath) || rawPath.includes('\0')) fail(400, 'Укажите полный путь к папке.');
    const p = path.resolve(rawPath);
    try {
      if (!fs.statSync(p).isDirectory()) fail(400, 'Выберите папку проекта.');
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') fail(400, 'Папка не найдена. Проверьте путь и подключение диска.');
      throw e;
    }
    const existing = db.workspaces.find((w) => samePath(w.path, p));
    const rootRepo = fs.existsSync(path.join(p, '.git'));
    if (existing) {
      if (!kind && existing.kind !== 'root' && (existing.kind === 'folder' || !existing.isGit && rootRepo)) {
        existing.isGit = await git.isRepo(p);
        delete existing.kind;
        emitWorkspaces();
        syncRootWorkspace();
      }
      return existing;
    }
    const isGit = (!requireGitRoot || rootRepo) && await git.isRepo(p);
    // Two windows can pick the same directory while Git is running.
    if (db.workspaces.some(w => samePath(w.path, p))) return addWorkspace(p, name, kind, requireGitRoot);
    const ws = { id: newId('w', 3), name: name?.trim() || path.basename(p), path: p, isGit, ...(kind ? { kind } : {}) };
    if (db.hiddenProjectPaths) db.hiddenProjectPaths = db.hiddenProjectPaths.filter(dir => !samePath(dir, p));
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
    const cur = db.workspaces.find((w) => w.kind === 'root');
    // Registering an unrelated project must not widen an inferred folder or lose it on a second drive.
    const inside = cur && !configured ? repos.filter(p => insidePath(cur.path, p)) : [];
    const rootPath = configured && fs.existsSync(configured) ? configured
      : inside.length >= 2 ? commonDir(inside) : repos.length >= 2 ? commonDir(repos) : null;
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
  const startProject = createProjectStarter({ store, config, sessions, addWorkspace, rememberFolder, defaultProjectsDir });
  route('POST', '/api/workspaces/start', ({ body }) =>
    startProject(check(body, { requestId: 'string', parent: 'string?', name: 'string', initGit: 'boolean?' })));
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
    if (!folder || folder === '.' || folder === '..') fail(400, `не удалось понять имя папки из адреса: ${body.url}`);
    const dest = path.resolve(expandHome(body.dest?.trim() || defaultProjectsDir()));
    const dir = path.join(dest, folder);
    const known = db.workspaces.find((w) => samePath(w.path, dir));
    if (known) fail(409, `Папка уже добавлена как проект «${known.name}». Выберите другую родительскую папку.`);
    await git.clone(body.url, dir);
    const ws = await addWorkspace(dir, body.name);
    rememberFolder(dir);
    return ws;
  });
  // Only passive discovery is filtered. An explicit project or worktree is always allowed.
  async function discoverProjects(root) {
    if (!root || !fs.existsSync(root)) return [];
    const dirs = fs.readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory()).map(d => path.join(root, d.name))
      .filter(p => fs.existsSync(path.join(p, '.git')) && !db.hiddenProjectPaths?.some(dir => samePath(dir, p)));
    const known = p => db.workspaces.some(w => samePath(w.path, p));
    if (dirs.every(known)) return [];
    const seen = new Set();
    const projects = [];
    for (const dir of dirs.sort((a, b) => Number(known(b)) - Number(known(a)))) {
      if (git.localWorktree(dir)?.linked) continue;
      const { stdout } = await git.git(dir, ['remote', 'get-url', 'origin'], { ok: [0, 2, 128] }).catch(() => ({ stdout: '' }));
      const origin = stdout.trim();
      if (origin && !git.hostedRemote(origin) && insidePath(root, path.resolve(dir, origin))) continue;
      if (!known(dir) && (!origin || !seen.has(origin))) projects.push(dir);
      if (origin) seen.add(origin);
    }
    return projects;
  }

  async function registerConfiguredWorkspaces() {
    const { repos = [] } = config.workspaces || {};
    const root = expandHome(config.workspaces?.root ?? null);
    const list = repos.length ? repos.map((r) => (path.isAbsolute(r) ? r : path.join(root || '', r)))
      : await discoverProjects(root);
    const stale = db.workspaces.filter((w) => !w.kind && !w.isGit && fs.existsSync(path.join(w.path, '.git')));
    for (const p of new Set([...list, ...stale.map((w) => w.path)])) await addWorkspace(p).catch((e) => console.warn(`workspaces: skip ${p}: ${e.message}`));
  }
  await registerConfiguredWorkspaces();
  syncRootWorkspace();
  await sessions.reresolveWorkspaces(); // data saved before the repo-first rule
  sessions.archiveOrphanWorkers();
  sessions.autoArchive();
  sessions.purge();
  route('DELETE', '/api/workspaces/:id', ({ params }) => {
    const ws = getWs(params.id);
    if (!ws.kind) (db.hiddenProjectPaths ??= []).push(ws.path);
    db.workspaces = db.workspaces.filter((w) => w.id !== params.id);
    emitWorkspaces();
    syncRootWorkspace();
  });
  route('GET', '/api/workspaces/:id/worktrees', ({ params, query }) => listWorktrees(getWs(params.id), query.enrich === '1'));
  route('GET', '/api/worktrees/info', async ({ query }) => {
    const p = check(query, { path: 'string' }).path;
    const direct = db.workspaces.find(ws => samePath(ws.path, p));
    const found = direct ? { ws: direct, wt: direct.isGit && (await git.worktrees(direct.path)).find(w => samePath(w.path, p)) }
      : await registeredTree(p, true);
    if (!found) fail(400, `не зарегистрированная рабочая папка и не её рабочее дерево: ${p}`);
    const { ws, wt } = found;
    if (!wt) fail(404, `не рабочее дерево ${ws.name}: ${p}`);
    return worktreeView(ws, wt, worktreeProbes(ws));
  });
  route('POST', '/api/workspaces/:id/worktrees', async ({ params, body }) => {
    const ws = getWs(params.id);
    check(body, { name: 'string', base: 'string?' });
    const project = ws.isGit && git.localWorktree(ws.path);
    if (!project || !samePath(project.root, physicalPath(ws.path)))
      fail(409, 'Папка проекта не является корнем Git-репозитория');
    try {
      const { createdFrom, ...wt } = await git.addWorktree(ws.path, {
        branch: git.sanitizeBranch(body.name),
        start: body.base?.trim() || null,
        projectBase: projectSettings.baseFor(ws.id),
        autoFetch: config.git?.autoFetch,
        networkTimeoutSec: config.git?.networkTimeoutSec,
        worktreeRoot: config.worktreeRoot,
      });
      if (wt.main || wt.locked || cleanup.reservedPath(wt.path)) fail(409, 'Ветка занята основным, заблокированным или удаляемым деревом');
      verifyWorktreeOwner(ws, wt);
      wtCache.delete(metaKey(wt.path));
      const meta = createdFrom ? orch.markWorktree(wt.path, { createdBy: 'user', createdFrom }) : orch.worktreeMeta(wt.path);
      orch.markWorktree(ws.path, { lastError: undefined });
      return { ...wt, ...(meta ? { meta } : {}) };
    } catch (e) {
      orch.markWorktree(ws.path, { lastError: { text: `Не удалось создать рабочее дерево: ${e.message}`, at: Date.now() } });
      throw e;
    }
  });

  const isPrimary = p => db.workspaces.some(w => insidePath(p, w.path) || insidePath(physicalPath(p), physicalPath(w.path)));
  function activity(p, ws, wt, manual) {
    const actual = physicalPath(p);
    const live = new Set(sessions.activeRuntimeSessions());
    const touches = dir => dir && (insidePath(p, dir) || insidePath(actual, physicalPath(dir)));
    const uses = db.sessions.filter(s => [s.worktreePath, s.cwd, ...(s.includeDirs || [])].some(touches));
    const active = s => live.has(s.id) || s.status === 'running' || s.turnClosing || s.warm ||
      s.stopping || s.workerLiveness?.state === 'unverifiable' && s.pid ||
      (s.kind === 'terminal' && (!!s.pid || !['exited', 'stopped'].includes(s.status)));
    const external = uses.filter(s => !active(s) && sessions.cliLive(s.id));
    // The list shows one task, but any active task sharing the tree must block removal.
    const taskIds = new Set(uses.map(s => s.taskId).filter(Boolean));
    const sessionIds = new Set(uses.map(s => s.id).filter(Boolean));
    const busyTask = db.tasks.some(t => ['in_progress', 'review'].includes(t.status) &&
      (taskIds.has(t.id) || sessionIds.has(t.assigneeSessionId) || taskHasTree(t, ws, wt) || taskHasBranch(t, ws, wt) ||
        t.ports?.some(port => touches(port.path ?? port.cwd))));
    const reasons = [
      uses.some(active) && 'Работает агент, терминал или фоновый процесс',
      external.some(s => s.pid || s.queued || s.queue?.length || s.waitingFor || s.awaitedBy || s.interrupted ||
        s.startRetryAt || s.revive?.due || s.openQuestionCount || s.pendingQuestion || s.acpRecovery ||
        s.bgShells?.length || s.shellWakes?.length || db.writeClaims?.[s.id] || sessions.executionQueued?.(s.id) ||
        !['idle', 'done', 'exited', 'stopped', 'error', 'failed'].includes(s.status)) &&
        'Внешняя сессия CLI занята или ждёт завершения работы',
      uses.some(s => !s.archived && (s.waitingFor || s.awaitedBy || s.interrupted || s.startRetryAt || s.revive?.due || s.queue?.length)) &&
        'Есть ожидание, незавершённый ход или сообщения в очереди',
      uses.some(s => s.archived && s.queue?.length && !sessions.cliLive(s.id)) &&
        'В архивном чате остались неотправленные сообщения. Верните чат из архива и разберите очередь.',
      uses.some(s => s.pinnedAt) && 'В дереве есть закреплённый чат',
      busyTask && 'Рабочее дерево используется активной задачей',
    ].filter(Boolean);
    if (!external.length || reasons.length) return reasons;
    // Unknown ownership is never an automatic cleanup candidate. A manual confirmation
    // is valid only for this checkout and the same set of unchanged CLI recordings.
    if (!manual || manual.orphan) return ['Подключена история внешнего CLI'];
    const rows = external.map(s => [s.id, s.externalSessionId, s.status, s.archived, s.cliRecordStamp,
      s.cliRecordCount, s.cliRecordAt, s.cliReleasedAt, s.lastActivityAt, s.turnCount]);
    const version = createHash('sha256').update(JSON.stringify([ws.id, actual, wt.branch, wt.head, rows])).digest('hex');
    if (manual.closedCliVersion !== version) {
      throw Object.assign(new Error('Убедитесь, что все внешние сеансы CLI в этом дереве закрыты.'), {
        status: 409, details: { cliHistory: { count: external.length, version } },
      });
    }
    return [];
  }
  function reportCleanup(dir, reasons, failed) {
    const meta = orch.worktreeMeta(dir);
    if (!meta?.createdBy) return;
    if (!reasons.length && !['cleanup', 'protected'].includes(meta.lastError?.op)) return;
    const text = reasons.join('. ').slice(0, 1000);
    if (text && meta.lastError?.text === text && (meta.lastError.op === 'cleanup') === failed) return;
    orch.markWorktree(dir, { lastError: text ? { text, op: failed ? 'cleanup' : 'protected', at: Date.now() } : undefined });
  }
  function retentionActivity(p, ws, wt, meta) {
    const root = physicalPath(p);
    const touches = dir => typeof dir === 'string' && (insidePath(p, dir) || insidePath(root, physicalPath(dir)));
    const uses = db.sessions.filter(s => [s.worktreePath, s.cwd, ...(s.includeDirs ?? [])].some(touches));
    const sessionIds = new Set(uses.map(s => s.id));
    const taskIds = new Set(uses.map(s => s.taskId).filter(Boolean));
    const linked = db.tasks.filter(t => taskIds.has(t.id) || sessionIds.has(t.assigneeSessionId) ||
      t.workspaceId === ws.id && t.branch === wt.branch ||
      [...(t.worktrees ?? []), ...(t.unconfirmedWorktrees ?? []), ...(t.ports ?? [])].some(row => touches(row.path ?? row.cwd)));
    for (const task of linked) taskIds.add(task.id);
    const plans = Object.values(db.orchestrationPlans ?? {}).filter(plan => sessionIds.has(plan.owner) ||
      [...plan.nodes, ...(plan.history ?? []).flatMap(row => row.nodes)].some(node => taskIds.has(node.taskId) ||
        sessionIds.has(node.sessionId) || [node.writerTree, node.integration?.cwd, node.checkpoint?.cwd,
          ...(node.evidence?.candidates ?? []).map(row => row.cwd)].some(touches)));
    const reasons = [
      ...activity(p, ws, wt),
      (!meta.createdBy || !db.worktreeMeta?.[metaKey(p)]?.creatorIdentity) && 'Владение рабочим деревом не подтверждено',
      uses.some(s => s.virtual || s.origin === 'cli') && 'Связано с виртуальной сессией или внешним CLI',
      meta.externalOpenedAt && 'Дерево открывали во внешнем приложении, закрытие не подтверждено',
      uses.some(s => s.acpRecovery || s.openQuestionCount || s.startBlocked === 'reconciliation' ||
        sessions.executionQueued(s.id) || db.writeClaims?.[s.id]) &&
        'Есть незавершённое ожидание, восстановление или резерв записи',
      Object.values(db.writeClaims ?? {}).some(claim => touches(claim.tree)) && 'Есть резерв записи в рабочем дереве',
      ([...taskIds].some(id => !tasks.find(id)) || linked.some(t => t.status !== 'done' || t.review && t.review.state !== 'approved' ||
        t.checks && t.checks.state !== 'passed' || t.unconfirmedWorktrees?.some(row => touches(row.path)))) &&
        'Задача открыта или её результат не подтверждён',
      linked.some(t => [t.pr, ...(t.ports ?? []).map(row => row.pr)].some(pr => pr && !['merged', 'declined'].includes(pr.state))) &&
        'Запрос на слияние открыт или его итог неизвестен',
      linked.some(t => t.targets?.length > 1 || t.publishTargets?.length || db.targetDeliveries?.[t.id] ||
        t.ports?.some(row => !['merged', 'declined'].includes(row.pr?.state))) && 'Перенос или публикация не подтверждены',
      plans.some(plan => !plan.settledAt || plan.nodes.some(node => node.unknown || node.recovery || node.clarification)) &&
        'План открыт или его итог не подтверждён',
    ].filter(Boolean);
    const gitAt = gitTouchedAt(p);
    const common = wt.branch && git.localWorktree(p)?.commonDir;
    const branchTimes = common ? ['refs/heads', 'logs/refs/heads'].map(folder => {
      const base = path.join(common, folder);
      const ref = path.resolve(base, wt.branch);
      return insidePath(base, ref) ? Math.floor(fs.statSync(ref, { throwIfNoEntry: false })?.mtimeMs ?? 0) : 0;
    }) : [];
    const lastActivityAt = gitAt && Number.isFinite(meta.createdAt) ? Math.max(gitAt, meta.createdAt, meta.lastOpenedAt ?? 0,
      ...branchTimes, ...uses.map(s => s.lastActivityAt ?? 0), ...linked.map(t => t.updatedAt ?? 0),
      ...plans.map(plan => plan.settledAt ?? 0)) : null;
    return { reasons, lastActivityAt, baseOverride: db.prefs?.baseByWorkspace?.[ws.id] ?? null };
  }

  const cleanup = createWorktreeCleanup({
    report: reportCleanup,
    getWorkspace: getWs, samePath, keyOf: (p) => metaKey(physicalPath(p)),
    isPrimary,
    getMeta: (p) => orch.worktreeMeta(p) || {},
    baseOf: (ws, wt, base) => taskOf(ws, wt)?.targets?.[0] || base || projectSettings.baseFor(ws.id),
    activity,
    retentionActivity,
    workspaces: () => db.workspaces.filter(ws => ws.isGit && !ws.kind),
    retentionBase: async (ws) => {
      const detected = await git.defaultBranch(ws.path);
      const branch = detected?.branch ?? null;
      const remoteBranch = detected?.source === 'remote' && branch.includes('/') ? branch.slice(branch.indexOf('/') + 1) : null;
      return { branch, remoteBranch, base: db.prefs?.baseByWorkspace?.[ws.id] ?? branch ?? config.git.defaultBase };
    },
    removed: (p, { preserveChats }) => {
      if (!preserveChats) for (const s of sessionsIn(p)) if (!s.archived) sessions.archive(s.id, true);
      wtCache.delete(metaKey(p));
      orch.markWorktree(p, { lastError: undefined });
    },
    sleep: (p) => orch.markWorktree(p, { sleeping: true }),
  });
  const retention = createWorktreeRetention({ store, cleanup });
  sessions.hooks.worktreeReserved = cleanup.reservedPath;
  sessions.hooks.worktreeRetention = retention.runDue;
  sessions.hooks.worktreeRetentionBusy = () => retention.view().running;
  route('GET', '/api/worktrees/cleanup/policy', () => retention.view());
  route('PUT', '/api/worktrees/cleanup/policy', ({ body }) => retention.update(body));
  route('POST', '/api/worktrees/cleanup/candidates', ({ body }) => retention.candidates(body));
  route('POST', '/api/worktrees/cleanup/preview', ({ body }) => cleanup.preview(body?.rows, body?.operation));
  route('POST', '/api/worktrees/cleanup/apply', ({ body }) => cleanup.apply(check(body, { id: 'string' }).id));
  route('DELETE', '/api/workspaces/:id/worktrees', async ({ params, body }) => {
    const ws = getWs(params.id);
    check(body, { path: 'string', force: 'boolean?', deleteBranch: 'string?', orphan: 'boolean?', closedCliVersion: 'string?' });
    return cleanup.exclusive(body.path, () => removeTree(ws, body));
  });

  async function removeTree(ws, body) {
    function protect(wt) {
      if (isPrimary(wt.path) || wt.locked || orch.worktreeMeta(wt.path)?.pinned)
        fail(409, 'Дерево закреплено, заблокировано или содержит проект');
      const reasons = activity(wt.path, ws, wt, body);
      if (reasons.length) fail(409, reasons.join('. '));
    }
    if (body.orphan) {
      // «Удалить папку»: a leftover git no longer lists — only the folder goes (rename + rm), no git command on it
      const list = await git.worktrees(ws.path);
      const o = orphanWorktrees(list).find((x) => samePath(x.path, body.path)) || fail(404, `не оставшаяся папка рабочего дерева ${ws.name}: ${body.path}`);
      protect(o);
      if (fs.existsSync(path.join(o.path, '.git')) || fs.lstatSync(o.path).isSymbolicLink())
        fail(409, 'В папке обнаружен другой репозиторий или ссылка');
      if (!body.force && fs.readdirSync(o.path).length &&
          !await unchangedOrphan(ws.path, o.path, o.meta.createdFrom?.commit).catch(() => false))
        fail(409, 'В оставшейся папке есть непроверенные файлы. Проверьте их перед принудительным удалением');
      protect(o);
      if (fs.existsSync(path.join(o.path, '.git')) || !orch.worktreeMeta(o.path)?.createdBy)
        fail(409, 'Владение папкой изменилось во время проверки');
      if (!(await git.removeDir(o.path))) {
        orch.markWorktree(o.path, { lastError: { text: 'Не удалось удалить папку: файлы заняты другим процессом', at: Date.now() } });
        fail(409, `не удалось удалить папку ${o.path}: файлы заняты другим процессом`);
      }
      for (const s of sessionsIn(o.path)) sessions.archive(s.id, true);
      delete db.worktreeMeta[metaKey(o.path)];
      store.save();
      bus.send({ t: 'worktree.meta', path: o.path, meta: {} });
      return { removed: true, orphan: true, branchDeleted: false, archivedSessions: 0 };
    }
    if (body.deleteBranch && !['no', 'safe', 'force'].includes(body.deleteBranch)) fail(400, 'deleteBranch: no, safe или force');
    const wt = (await git.worktrees(ws.path)).find((w) => samePath(w.path, body.path)) || fail(404, `не рабочее дерево ${ws.name}: ${body.path}`);
    if (wt.main) fail(400, 'основное рабочее дерево репозитория удалить нельзя');
    protect(wt);
    const base = taskOf(ws, wt)?.targets?.[0] || projectSettings.baseFor(ws.id);
    const facts = await gitFacts(ws, wt, base);
    const unsynced = !facts.pushed && facts.hasRemote;
    if (!body.force && (facts.status || !facts.integrated || unsynced)) {
      const info = await worktreeGit(ws, wt, base, worktreeProbes(ws));
      const dirty = info?.dirty || Number(!!facts.status);
      const ahead = info?.ahead ?? null;
      reportCleanup(wt.path, [
        facts.status && 'Есть незакоммиченные файлы',
        !facts.integrated && 'Слияние с ' + base + ' не подтверждено',
        unsynced && 'Отправка коммитов не подтверждена',
      ].filter(Boolean), false);
      throw Object.assign(new Error(`Незакоммиченных изменений — ${dirty}, коммитов не в ${base} — ${ahead ?? 'неизвестно'}${unsynced ? ', отправка не подтверждена' : ''}`),
        { status: 409, details: { dirty, ahead, running: 0 } });
    }
    const here = sessionsIn(wt.path);
    const verify = async () => {
      const current = (await git.worktrees(ws.path)).find(w => samePath(w.path, wt.path));
      if (!current || current.main || current.branch !== wt.branch || current.head !== wt.head ||
          JSON.stringify(await gitFacts(ws, current, base)) !== JSON.stringify(facts)) fail(409, 'Рабочее дерево изменилось при проверке');
      protect(current);
      return true;
    };
    jobStep('git worktree remove');
    try {
      if (body.force && facts.status) {
        await verify();
        await git.removeWorktree(ws.path, wt.path, { force: true });
      } else await git.removeCheckedWorktree(ws.path, wt.path, verify);
    } catch (e) {
      orch.markWorktree(wt.path, { lastError: { text: `Не удалось удалить: ${e.message}`, at: Date.now() }, repo: ws.path }); // «Не удалось удалить» under it
      throw e;
    }
    for (const s of here) if (!s.archived) sessions.archive(s.id, true);
    orch.markWorktree(wt.path, { lastError: undefined });
    // parents that could read this worktree (a child's includeDirs) stop referring to it
    for (const s of db.sessions.filter((x) => (x.includeDirs || []).some((d) => samePath(d, wt.path)))) {
      sessions.patch(s.id, { includeDirs: s.includeDirs.filter((d) => !samePath(d, wt.path)) }, { strict: false });
    }
    let branchDeleted = false;
    if (wt.branch && (body.deleteBranch === 'force' || body.deleteBranch === 'safe' && facts.integrated && !unsynced) &&
        await git.resolveCommit(ws.path, 'refs/heads/' + wt.branch) === wt.head) {
      const r = await git.git(ws.path, ['branch', body.deleteBranch === 'force' ? '-D' : '-d', '--', wt.branch], { ok: [0, 1] });
      branchDeleted = r.code === 0; // -d refuses an unmerged branch: kept
    }
    wtCache.delete(metaKey(wt.path));
    return { removed: true, branchDeleted, archivedSessions: here.length };
  }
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
        const wt = (await git.worktrees(ws.path).catch(() => [])).find((w) => w.available !== false && within(w.path, f));
        if (wt) return wt.path;
      }
    }
    return null;
  }
  // a program or a script is never started from a click: its folder is shown instead
  const RUNNABLE = /\.(exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|mjs|wsf|wsh|msi|msp|scr|pif|lnk|url|hta|cpl|reg|jar|appref-ms|application|sh|command|app)$/i;

  route('POST', '/api/open', async ({ body }) => {
    check(body, { target: 'string' });
    if (body.target === 'copy-file' && process.platform === 'win32') {
      check(body, { path: 'string', cwd: 'string?' });
      if (!path.isAbsolute(body.path) && !body.cwd) fail(400, 'Не указана папка файла');
      const file = path.resolve(body.cwd || '', body.path);
      const root = await openableRoot(file);
      if (!root || !samePath(resolveInside(root, file).real, file)) fail(400, 'Файл вне рабочей папки или вложений чата');
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) fail(404, 'Файл не найден');
      if (!await copyWindowsFile(file)) fail(503, 'Не удалось скопировать файл. Вы можете скопировать путь к нему.');
      return { ok: true };
    }
    if (!['explorer', 'ide', 'file', 'reveal'].includes(body.target)) fail(400, 'target: "explorer", "ide", "file" или "reveal"');
    const fm = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    let command;
    let args;
    let revealed;
    let openPath;
    let explorerFolder, selectedFile;
    // «file»: the default program for it; «reveal»: its folder, the file selected. `path` may be relative to `cwd`.
    if (body.target === 'file' || body.target === 'reveal') {
      check(body, { path: 'string' });
      const f = path.resolve(typeof body.cwd === 'string' ? body.cwd : '', body.path);
      openPath = f;
      if (!path.isAbsolute(body.path) && typeof body.cwd !== 'string') fail(400, 'path: абсолютный путь (или cwd)');
      // Chat also sends reveal for the workspace directory itself.
      const windowsReveal = process.platform === 'win32' && body.target === 'reveal';
      if (!(await openableRoot(f)) && !(windowsReveal && await registeredFolder(f))) fail(400, `не в рабочей папке и не вложение чата: ${body.path}`);
      let stat;
      try { stat = fs.statSync(f); }
      catch (error) { throw Object.assign(new Error(`файла больше нет: ${f}`, { cause: error }), { status: 404 }); }
      if (!stat.isDirectory()) openPath = path.dirname(f);
      revealed = body.target === 'reveal' || RUNNABLE.test(f);
      command = fm;
      if (process.platform === 'win32' && revealed) {
        const directory = stat.isDirectory();
        explorerFolder = directory ? f : path.dirname(f);
        selectedFile = directory ? undefined : f;
        args = directory ? [f] : ['/select,', f];
      } else args = !revealed ? [f] : process.platform === 'darwin' ? ['-R', f] : [path.dirname(f)];
    } else {
      check(body, { cwd: 'string' });
      const p = path.resolve(body.cwd);
      openPath = p;
      if (!(await registeredFolder(p))) fail(400, `не зарегистрированная рабочая папка и не её рабочее дерево: ${body.cwd}`);
      if (body.target === 'ide') {
        if (!config.ide?.command) fail(400, 'IDE не настроена (config.ide)');
        command = config.ide.command;
        args = (config.ide.args || ['{path}']).map((a) => String(a).replace(/\{path\}/g, p));
      } else {
        command = fm;
        args = [p];
        if (process.platform === 'win32') explorerFolder = p;
      }
    }
    const failOpen = (e) => { throw Object.assign(new Error(`Не удалось запустить «${[command].flat()[0]}»: ${e.message}`, { cause: e }), { status: 400 }); };
    if (cleanup.reservedPath(openPath)) fail(409, 'Рабочее дерево участвует в очистке');
    const tree = git.localWorktree(openPath);
    if (tree?.linked && orch.worktreeMeta(tree.root)?.createdBy) {
      const now = Date.now();
      orch.markWorktree(tree.root, { lastOpenedAt: now,
        ...((body.target === 'ide' || body.target === 'file' && !revealed) && { externalOpenedAt: now }) });
      store.commitDb();
    }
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
    if (nativeOpen && explorerFolder) void focusExplorer(explorerFolder, selectedFile);
    return revealed === undefined ? { ok: true } : { ok: true, revealed };
  });

  async function reloadWorkspaces() {
    await registerConfiguredWorkspaces();
    syncRootWorkspace();
    emitWorkspaces();
  }

  return { addWorkspace, reloadWorkspaces, defaultProjectsDir, rememberFolder, sessionsIn, registeredFolder, openableRoot, reservedPath: cleanup.reservedPath };
}
