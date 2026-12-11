// HTTP server: security (Host + token), REST router, WebSocket, static web/dist (or Vite middleware with --dev).
// Usage: node server/index.js [--dev] [--demo] [--print-config] [--check]
// Programmatic: startServer({ root, configOverrides, configFile, dataDir, port, dev })
import { diagnostics } from './diagnostics.js';
import { samePath, insidePath } from './workspace-paths.js';
import { clipboardFile, clipboardPreview, expandClipboard, storeClipboard, isClipboardPath, outsideClipboard } from './clipboard-attachments.js';
import { transcriptContext, transcriptPage, transcriptRefs, transcriptSearch } from './transcript-view.js';
import { createWorktreeCleanup } from './worktree-cleanup.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { deriveMcpToken, validMcpLease } from './mcp-lease.js';
import { fileURLToPath } from 'node:url';
import { spawn as spawnProcess } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { ACP_POOL_DEFAULTS, validAcpLimit, loadConfig, CODE_ROOT, deepMerge, readJsonFile, findLiteralSecrets, expandHome, normalizeModels, appVersion, effectiveTransport } from './config.js';
import { createStore, writeAtomic } from './store.js';
import { createRuntimeControl, localOrigin, runtimeProof } from './runtime-control.js';
import { createBus } from './bus.js';
import { attachLiveStreams } from './live-streams.js';
import { createProjectFolder } from './project-folder.js';
import { createTasks, STATUSES, managedDelivery } from './tasks.js';
import { createSessions, newId, settledTool, titleFrom } from './sessions.js';
import { investigationRequest, investigationTaskContext, prepareTextWorkflow, turnBriefIntent, workControlIntent } from './workflow-intent.js';
import { discoverSddWorkflows } from './sdd-workflows.js';
import { configuredTaskKey, exactTaskIntent, hasTaskLink, nativeTemplate } from './task-intent.js';
import { createWorkRouting, fullTaskCommand, gitIdentity } from './work-routing.js';
import { createOrchestration, commonDir, render } from './orchestration.js';
import * as git from './git.js';
import { createCommitScope, createAgentCandidate, recordGitWrite } from './commit-scope.js';
import * as wfs from './fs.js';
import { createMcpManager, loadSecrets, secretsFile, serverDefs, serversFromFile } from './mcp-client.js';
import { registerMcpSettings } from './mcp-settings.js';
import { extensionCatalog } from './extension-catalog.js';
import { launchers, gigacodeCommand } from './launchers.js';
import { isAlive, locate, processStartTime, resolveCommand, spawnOptions } from './runner.js';
import { connectionKey, connectionView, versionProbe } from './agent-connection.js';
import { createModelCatalog, scanModelRefs, GRADES } from './models.js';
import { pickFolder } from './pick-folder.js';
import { limiter } from './execution-admission.js';
import { runCheck, suggestCheck } from './checks.js';
import { createProjectSettings } from './project-settings.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { codeHints, hintsLine } from './hints.js';
import { readSdd } from './sdd.js';
import { generateMessage } from './generate.js';
import { resolveReleases, releasePlanLine, listReleases, targetRequest, resolveTargetPlan, releaseContextReply, blocksReleaseAuthority, targetBranchHeads, authorizesLocalTargetAdjustment } from './releases.js';
import { createAdopter } from './adopt.js';
import { createHistory, historyMessages } from './history.js';
import { runJob, jobStep, JOB_ID_RE, holdJob } from './jobs.js';
import { DEMO_PORT, demoOverrides, seedDemoRepos, seedDemoTasks } from './demo.js';
import { importTasks, importIssue, readIssueSnapshot, transitionTask, getExternal, getTransitions, importChildren, syncColumn, getPath, settleClosedTasks } from './integrations/tasks.js';
import { pendingMutations, resolveMutation } from './integrations/mutations.js';
import { fillTemplate, createPullRequest, findOpenPr, prStatus, refreshTaskPr, declinePullRequest, mergePullRequest, pullRequestDetail, prEnabled, prMe, repoPulls, prAuthor, readPullRequest, prMutationState, pullState } from './integrations/pr.js';

const MAX_BODY = 1024 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.map': 'application/json', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};
const NO_BUILD_HTML = '<!doctype html><meta charset="utf-8"><title>Harness</title><body style="font-family:sans-serif;padding:2rem"><h1>UI is not built</h1><p>Run <code>npm run build</code> (or start with <code>npm run dev</code>) and reload.</p></body>';
// optional API groups this server implements (docs/ARCHITECTURE.md "Feature flags"); a flag ships with its route
export const FEATURES = ['handoff-task-ids', 'routed-delivery', 'workspace-create', 'branches', 'fs-search', 'pr-status', 'agent-info', 'workflow-tools', 'models-refresh', 'tracker-links', 'board-columns', 'review-loop',
  'subagents', 'virtual-sessions', 'worker-run', 'skills-install', 'demo', 'worktree-meta', 'open', 'sdd', 'health', 'folders', 'include-dirs', 'questions', 'permissions', 'activity', 'rework', 'fs-raw', 'tracker-import', 'pr-decline', 'task-suggest', 'recovery', 'acp', 'worktree-lazy', 'cli-history', 'prs-mine', 'git-generate', 'git-via-agent', 'git-stage', 'handoff', 'release-resolve', 'cli-adopt', 'handoff-dry-run', 'integrations-check', 'pick-folder', 'checks', 'revive', 'bind-task', 'open-file', 'pr-actions', 'pr-detail', 'pin', 'mcp-connections', 'agent-reconnect', 'cli-live', 'review-retry', 'prs-filters', 'pr-exact-status'];
// titles of operations the UI may follow by sending x-job-id (WS { t: 'job' } frames)
const JOB_TITLES = {
  'POST /api/tasks/sync': 'Синхронизация с трекером',
  'POST /api/tasks/:id/start': 'Взять в работу',
  'POST /api/handoff': 'Передать агенту',
  'POST /api/tasks/:id/rework': 'Доработка',
  'POST /api/tasks/:id/port': 'Перенос в другую ветку',
  'POST /api/tasks/:id/import-children': 'Импорт подзадач',
  'POST /api/git/pr': 'Создание PR',
  'POST /api/git/push': 'git push',
  'POST /api/git/commit': 'Коммит',
  'POST /api/git/generate': 'Сообщение коммита',
  'POST /api/git/checkout': 'Переключение ветки',
  'DELETE /api/workspaces/:id/worktrees': 'Удаление рабочего дерева',
  'POST /api/agents/:id/models/refresh': 'Обновление списка моделей',
};
const GIT_KEYS = ['defaultBase', 'branchTemplate', 'portBranchTemplate', 'commitTitleTemplate', 'prTitleTemplate'];
const TASK_VARS = ['{taskUrl}', '{key}', '{id}', '{description}'];
const hasTaskVar = (tpl) => TASK_VARS.some((v) => tpl.includes(v));

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const CLI_LIVE_TEXT = 'Владение внешней сессией CLI не подтверждено. Завершите работу в исходном терминале или создайте независимое ответвление.';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);


/**
 * Text whose letters were lost on the way: no letter at all, several «??» groups (Cyrillic sent by a non-UTF-8 client,
 * e.g. Windows PowerShell 5.1 Invoke-RestMethod). Refused so the caller fixes the encoding instead of making a «?????» chat.
 */
export const garbled = (t) => typeof t === 'string' && !/\p{L}/u.test(t) && /\?{2,}[\s\p{P}]+\?{2,}/u.test(t);
function notGarbled(...texts) {
  if (texts.some(garbled)) fail(400, 'При передаче буквы заменились знаками «?». Отправьте тело запроса как байты UTF-8 с типом application/json; charset=utf-8.');
}

/** Validates `obj` against { field: 'string' | 'string?' | 'boolean?' | 'number?' | 'array?' }. */
function check(obj, spec) {
  for (const [k, t] of Object.entries(spec)) {
    const optional = t.endsWith('?');
    const type = optional ? t.slice(0, -1) : t;
    const v = obj[k];
    if (v === undefined || v === null) {
      if (!optional) fail(400, `нужен параметр ${k}`);
      continue;
    }
    const ok = type === 'array' ? Array.isArray(v) && v.every((x) => typeof x === 'string') : typeof v === type;
    if (!ok) fail(400, `${k}: нужен ${type === 'array' ? 'массив строк' : `тип ${type}`}`);
  }
  return obj;
}

const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => k in obj).map((k) => [k, obj[k]]));

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] || 0) > limit) return reject(Object.assign(new Error('слишком большой запрос'), { status: 413 }));
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('слишком большой запрос'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        const body = JSON.parse(text);
        if (!isObj(body)) throw new Error();
        resolve(body);
      } catch {
        reject(Object.assign(new Error('тело запроса должно быть JSON-объектом'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data ?? { ok: true });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}

export async function startServer(opts = {}) {
  const root = opts.root || CODE_ROOT;
  let overrides = opts.configOverrides;
  let dataDir = opts.dataDir;
  let port = opts.port;
  if (opts.demo) {
    // offline demo: its own data dir and port (--data-dir / --port, or HARNESS_CONFIG's dataDir / port), mock agent +
    // fixture MCP servers, seeded repositories and tasks
    const own = process.env.HARNESS_CONFIG ? readJsonFile(path.resolve(root, expandHome(process.env.HARNESS_CONFIG))) : {};
    dataDir = path.resolve(root, expandHome(dataDir || own.dataDir || 'data-demo'));
    port ??= Number.isInteger(own.port) ? own.port : DEMO_PORT;
    overrides = deepMerge(demoOverrides(root, dataDir), overrides || {});
  }
  const config = loadConfig({ root, overrides, dataDir, configFile: opts.configFile });
  const literal = findLiteralSecrets(config);
  if (literal.length) {
    console.warn(`\n!!! WARNING: config values look like literal credentials: ${literal.join(', ')}\n!!! Move them to the secrets file (${secretsFile(config)}) and reference them as $secret:<scope>/<name>.\n`);
  }
  const serverJson = path.join(config.dataDir, 'server.json');
  await assertSingleInstance(serverJson, config.dataDir);
  const crashed = fs.existsSync(serverJson); // a clean shutdown removes it
  let store;
  try { store = createStore(config.dataDir); }
  catch (error) {
    if (error.code !== 'ELOCKED' || !error.claim || error.ownerPid === process.pid) throw error;
    const birth = await processStartTime(error.ownerPid, { fresh: true });
    if (!birth || birth <= error.claimedAt + 2000) throw error;
    store = createStore(config.dataDir, error.claim);
  }
  try {
    if (opts.demo) seedDemoRepos(config.dataDir);
    return await startWithStore({ opts, root, port, config, serverJson, crashed, store });
  } catch (error) {
    store.discard(); // initialization may have only partly reconstructed sessions and queues
    throw error;
  }
}

async function startWithStore({ opts, root, port, config, serverJson, crashed, store }) {
  const db = store.db;
  const bus = createBus();
  store.onNotice = (n) => bus.send({ t: 'notify', n }); // e.g. a transcript restored from its .bak
  let url = '';
  const projectSettings = createProjectSettings({ config, store });
  const tasks = createTasks({ store, bus, defaultBase: config.git.defaultBase, baseFor: projectSettings.baseFor });
  // tasks closed in the tracker before the rule existed: never taken → hidden, taken → done
  const settledClosed = settleClosedTasks(config, tasks);
  if (settledClosed) console.log(`[harness] closed in the tracker: ${settledClosed} task(s) hidden or done`);
  const catalog = createModelCatalog({ config, store, getUrl: () => url, onChange(agent, change) {
    bus.send({ t: 'agent.models', agent, models: catalog.merged(agent), catalog: { ...catalog.info(agent), running: false },
      defaultModel: catalog.running(agent, null) });
    queueMicrotask(() => sessions.modelChoicesChanged(agent));
    if (change) {
      const label = config.agents[agent]?.label || agent;
      const text = change.added.length || change.removed.length
        ? `Каталог моделей агента «${label}» обновился.`
        : `У агента «${label}» есть назначения моделей, которых нет в каталоге.`;
      orch.notify({ kind: 'info', text, modelCatalog: { agent, ...change } });
    }
  } });
  const issueAgentToken = (sessionId, id, purpose) => deriveMcpToken(store.token, sessionId, id, purpose);
  let resumingAttempts = true;
  const sessions = createSessions({ config, store, bus, getUrl: () => url, catalog, crashed, issueAgentToken });
  let ready = false;
  const runtimeControl = createRuntimeControl({ store, config, sessions, getUrl: () => url, shutdown: async () => {
    await service.close();
    opts.onRuntimeShutdown?.();
  } });
  catalog.useAcp((agent, text) => sessions.acpPrompt(agent, text)); // /models on a warm ACP process when there is one
  const routing = createWorkRouting({ store, sessions, config });
  const mcp = createMcpManager(config);
  const usesOneWork = (task) => {
    const tracker = config.integrations?.tasks;
    return !!(task?.externalId && tracker?.enabled && tracker.format === 'onework-markdown' && task.source === (tracker.source || tracker.server));
  };
  async function refreshTaskSources(task) {
    if (!usesOneWork(task)) return task;
    try {
      await getExternal({ config, mcp, tasks, task });
    } catch (error) {
      tasks.update(task.id, { sourceSnapshot: { ...task.sourceSnapshot, status: 'unavailable' } }, 'harness');
      throw error;
    }
    return tasks.get(task.id);
  }
  const commitScope = createCommitScope({ store, sessions, config });
  const orch = createOrchestration({ config, store, bus, tasks, sessions, routing, projectSettings, mcp, commitScope,
    refreshTask: refreshTaskSources, addWorkspace: (p) => addWorkspace(p), proposeTargets: (...args) => proposeReleaseTargets(...args) });
  const tokenBuf = Buffer.from(store.token);
  const sameToken = (token, expected) => {
    if (typeof token !== 'string' || token.length > expected.length) return false;
    const candidate = Buffer.from(token);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
  };
  const tokenOk = (token) => sameToken(token, tokenBuf);
  const agentActor = (req) => {
    const id = req.headers['x-harness-session'];
    const attempt = sessions.mcpAttempt(id);
    if (!attempt) return null;
    const token = attempt.legacy ? createHmac('sha256', store.token).update('agent:' + id).digest('hex') : issueAgentToken(id, attempt.id);
    return sameToken(req.headers['x-harness-token'], Buffer.from(token)) ? id : null;
  };
  const bridgeLease = (req) => {
    const id = req.headers['x-harness-session'];
    const attempt = sessions.mcpAttempt(id);
    if (!attempt?.processId || !sameToken(req.headers['x-harness-token'], Buffer.from(issueAgentToken(id, attempt.processId, 'bridge')))) {
      fail(401, 'Ключ процесса MCP больше не действует');
    }
    return { token: issueAgentToken(id, attempt.id) };
  };
  const pendingReattach = (req) => {
    if (!resumingAttempts) return false;
    const id = req.headers['x-harness-session'];
    const session = typeof id === 'string' && sessions.find(id);
    return session && validMcpLease(session.mcpLease) && session.pid &&
      sameToken(req.headers['x-harness-token'], Buffer.from(issueAgentToken(id, session.mcpLease.id)));
  };
  const callerId = (req) => req.harnessActor || req.headers['x-harness-session'] || null;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });
  const streams = attachLiveStreams(wss, bus, sessions);

  // ---- repository auto-fill: task.suggestedWorkspaceId while workspaceId is empty ----
  const tokensOf = (text) => new Set(String(text || '').toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean));
  tasks.setSuggester((task) => {
    const repos = db.workspaces.filter((w) => !w.kind);
    if (!repos.length) return null;
    const f = task.externalFields || {};
    const attrs = ['Component', 'Компонент', 'Repository', 'Репозиторий', 'Сервис', 'Service'].map((k) => f[k]).filter(Boolean);
    const words = tokensOf([task.title, task.description, ...attrs].join(' '));
    const stem = (n) => n.replace(/-service$/, '');
    const names = (w) => [...new Set([w.name, path.basename(w.path)].map((n) => n.toLowerCase()))];
    // high: the repo name, or its -service stem, as a whole token in the tracker fields / title / description
    for (const w of repos) {
      const n = names(w).find((x) => words.has(x) || [...words].some((t) => t !== x && stem(t) === stem(x) && (t.endsWith('-service') || x.endsWith('-service'))));
      if (n) return { id: w.id, confidence: 'high', reason: `«${n}» в задаче` };
    }
    // low: a guess, shown but never used without the user
    const prefix = String(task.externalId || '').match(/^([A-Z][A-Z0-9_]*)-\d+$/)?.[1];
    const last = prefix && db.prefs?.lastWorkspaceBySpace?.[prefix];
    if (last && repos.some((w) => w.id === last)) return { id: last, confidence: 'low', reason: `последний репозиторий задач ${prefix}` };
    if (repos.length === 1) return { id: repos[0].id, confidence: 'low', reason: 'единственный репозиторий' };
    return null;
  });

  // worktrees an agent creates for a task started in the projects folder are linked to the task (every 30 s while such a
  // session runs; also on every worktree list refresh)
  const linkTimer = setInterval(() => {
    if (db.sessions.some((s) => s.atRoot && s.status === 'running')) orch.linkAgentWorktrees().catch(() => {}); // tasks and chats
  }, 30000);
  linkTimer.unref?.();

  // ---- tracker sync ----
  let tasksProblem = null;
  let syncing = null;
  let syncTimer = null;
  const syncStatus = () => ({
    tasksCheckedAt: db.prefs?.tasksCheckedAt || 0, tasksProblem, tasksSyncing: !!syncing,
  });
  function runSync() {
    if (syncing) return syncing;
    syncing = importTasks({ config, mcp, tasks })
      .then((r) => {
        tasksProblem = null;
        (db.prefs ??= {}).tasksCheckedAt = Date.now();
        store.save();
        return r;
      }, (e) => {
        if (e.status !== 501) tasksProblem = { error: e.message, at: Date.now() };
        throw e;
      })
      .finally(() => { syncing = null; bus.send({ t: 'tracker.sync', status: syncStatus() }); });
    bus.send({ t: 'tracker.sync', status: syncStatus() });
    return syncing;
  }
  function scheduleSync() {
    clearInterval(syncTimer);
    const cfg = config.integrations.tasks;
    const sec = Number(cfg?.refreshSec) || 0;
    if (!cfg?.enabled || sec <= 0) return;
    // only while a UI is connected; importTasks updates (and so broadcasts) changed tasks only
    syncTimer = setInterval(() => { if (wss.clients.size > 0) runSync().catch(() => {}); }, Math.max(sec, 10) * 1000);
    syncTimer.unref?.();
  }

  /** Tracker writes are explicit and never silent: a failure keeps the board as is, logs ⚠ on the task and notifies. */
  async function trackerWrite(task, what, fn) {
    try {
      await fn();
    } catch (e) {
      tasks.addLog(task.id, 'harness', `⚠ Трекер: не удалось (${what}): ${e.message}`, 'tracker_transition', { error: e.message });
      orch.notify({ kind: 'error', taskId: task.id, text: `${tasks.key(task)}: трекер — не удалось (${what}): ${e.message}` });
    }
  }

  const tracksTracker = (task) => !!(config.integrations.tasks?.enabled && task?.externalId);

  /** "Take into work": integrations.tasks.onStartTransition (explicit id) or, with board.moveSyncsTracker, the in_progress column. */
  async function trackerOnStart(task) {
    if (!tracksTracker(task)) return;
    const transition = config.integrations.tasks.onStartTransition;
    if (transition) {
      return trackerWrite(task, `переход «${transition}»`, () => transitionTask({ config, mcp, tasks, task, transition, status: transition, comment: 'Взято в работу через harness' }));
    }
    if (config.board?.moveSyncsTracker) return trackerWrite(task, 'синхронизация в «in_progress»', () => syncColumn({ config, mcp, tasks, task, status: 'in_progress' }));
  }

  // ---- PR status of tasks (observe-only) ----
  let prTimer = null;
  let prRefreshing = false;
  async function refreshPrs() {
    if (prRefreshing) return;
    prRefreshing = true;
    for (const key of [...prsCache.keys()].filter((k) => k.endsWith('|open'))) collectPrs(...key.split('|'), true).catch(() => {}); // the «Пулл-реквесты» screen stays fresh (open PRs: merged/closed lists refresh on demand)
    try {
      for (const t of db.tasks) {
        const ws = t.branch && db.workspaces.find((w) => w.id === t.workspaceId);
        if (ws) await refreshTaskPr({ config, mcp, tasks, task: t, cwd: ws.path }).catch(() => {});
      }
    } finally {
      prRefreshing = false;
    }
  }
  /**
   * GET /api/prs: open pull requests of every registered git repository with a parseable origin. mine = mine
   * (the code host's login), tracked = those whose head is a task branch or a worktree of that repository. Linked to
   * tasks (a task key in the head branch) and agents (an agent-made worktree / the task's assignee). Cached 3 min.
   */
  const prsCache = new Map(); // `${scope}|${state}` -> { at, data: Promise }
  /** scope: mine (my PRs), review (where I am a reviewer), tracked (task branches / worktrees), all; state: open|merged|declined|all. */
  function collectPrs(scope, state = 'open', fresh = false) {
    if (!prEnabled(config, mcp)) fail(501, 'интеграция PR выключена (integrations.pr.enabled)');
    if (!config.integrations.pr.listTool) fail(501, 'не настроен integrations.pr.listTool');
    const cacheKey = `${scope}|${state}`;
    const hit = prsCache.get(cacheKey);
    if (!fresh && hit && Date.now() - hit.at < 180000) return hit.data;
    const data = (async () => {
      const errors = [];
      let me = null;
      let meSource = null;
      if (scope === 'mine' || scope === 'review') {
        const who = await prMe({ config, mcp });
        ({ login: me, source: meSource } = who);
        if (who.warning) errors.push({ repo: null, error: who.warning });
      }
      // a repository registered by several workspaces (main checkout + worktrees, other clones) is asked once: the first
      // one that has an origin; the host's project keys ignore case (ssh …/PROJ/x and https …/scm/proj/x are one repository)
      const first = new Map(); // lower-case repo -> workspace
      for (const ws of db.workspaces.filter((w) => w.isGit && !w.kind)) {
        const info = await git.remoteInfo(ws.path).catch(() => ({}));
        const key = info.repo?.toLowerCase();
        if (info.project && info.repository && !first.has(key)) first.set(key, { ws, ...info });
      }
      const slots = limiter(4);
      const lists = await Promise.all([...first.values()].map(({ ws, project, repository, repo }) => slots(async () => {
        try {
          const author = scope === 'mine' ? me : null;
          const [pulls, wts] = await Promise.all([repoPulls({ config, mcp, project, repository, author, state }), git.worktrees(ws.path).catch(() => [])]);
          const mine = (n) => !!n && !!me && String(n).toLowerCase() === String(me).toLowerCase();
          const keep = { mine: () => true, all: () => true, tracked: (it) => it.tracked, review: (it) => it.reviewers.some((r) => mine(r.name)) }[scope];
          return pulls.map((p) => prItem(ws, { project, repo }, p, wts)).filter(keep).map(({ tracked, ...it }) => it);
        } catch (e) {
          errors.push({ repo, error: e.message });
          return [];
        }
      })));
      const items = dedupePrs(lists.flat()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return { me, meSource, items, errors, at: Date.now() };
    })();
    prsCache.set(cacheKey, { at: Date.now(), data });
    data.catch(() => { if (prsCache.get(cacheKey)?.data === data) prsCache.delete(cacheKey); });
    return data;
  }

  /**
   * One item per pull request, whichever registration (main checkout, worktree, another clone) or page of the host's
   * list it came from: project/repository and number identify it even when the host changes the human link.
   */
  function dedupePrs(items) {
    const seen = new Set();
    return items.filter((it) => {
      const key = `${it.repo}#${it.index}`.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** One pull request of `ws` as a /api/prs item; `tracked`: its head is a task branch or a worktree of the repo. */
  function prItem(ws, { project, repo }, p, wts) {
    const cfg = config.integrations.pr;
    const head = p.head?.name ?? null;
    const own = (t) => !t.workspaceId || t.workspaceId === ws.id;
    const token = (k) => k && head && new RegExp(`(^|[^A-Za-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9])`, 'i').test(head);
    const task = db.tasks.find((t) => own(t) && head && (t.branch === head || (t.worktrees || []).some((w) => w.branch === head)))
      || db.tasks.find((t) => own(t) && !t.hidden && (token(t.externalId) || token(t.id)));
    const wt = head && wts.find((w) => !w.main && w.branch === head);
    const meta = wt ? orch.worktreeMeta(wt.path) : null;
    const agentWt = meta?.createdBy === 'agent';
    const sessionId = (agentWt && meta.createdBySession) || task?.assigneeSessionId || null;
    return {
      workspaceId: ws.id, repo, project, index: Number(p.index), title: p.title ?? '', state: pullState(p),
      url: getPath(p, cfg.urlPath ?? 'html_url') ?? null, head, base: p.base?.name ?? null, author: prAuthor(p),
      reviewers: Array.isArray(p.reviewers) ? p.reviewers.map((r) => ({ name: r?.username ?? r?.name ?? r?.login ?? null, status: r?.status ?? null })) : [],
      mergeable: typeof p.mergeable === 'boolean' ? p.mergeable : null,
      updatedAt: Date.parse(p.updated_at) || null, createdAt: Date.parse(p.created_at) || null,
      taskId: task?.id ?? null, taskKey: task ? tasks.key(task) : null, sessionId, byAgent: !!(agentWt || task?.assigneeSessionId),
      tracked: !!(task?.branch === head || (task?.worktrees || []).some((w) => w.branch === head) || wt),
    };
  }

  function schedulePrs() {
    clearInterval(prTimer);
    const cfg = config.integrations.pr;
    const sec = Number(cfg?.refreshSec) || 0;
    if (!prEnabled(config, mcp) || !cfg.listTool || sec <= 0) return;
    prTimer = setInterval(() => { if (wss.clients.size > 0) refreshPrs(); }, Math.max(sec, 30) * 1000);
    prTimer.unref?.();
  }

  // ---- settings: GET/PUT /api/settings, saved into harness.config.local.json (never secrets) ----
  function settingsView() {
    const t = config.integrations.tasks || {};
    const pr = config.integrations.pr || {};
    return {
      agents: Object.fromEntries(Object.entries(config.agents).map(([id, a]) => [id, {
        approvalMode: a.approvalMode ?? null,
        approvalModes: a.approvalModes || [],
        approvalModeLabels: a.approvalModeLabels || {},
        approvalModeMap: a.approvalModeMap ?? launchers[a.launcher]?.defaults.approvalModeMap ?? {},
        autoSandbox: a.autoSandbox === undefined ? launchers[a.launcher]?.defaults.autoSandbox ?? null : a.autoSandbox,
        sandboxBroken: db.agentMeta?.[id]?.sandboxBroken ?? null,
        allowedTools: a.allowedTools ?? launchers[a.launcher]?.defaults.allowedTools ?? [],
        transport: effectiveTransport(a),
        acpIdleMin: a.acpIdleMin ?? a.acpIdleTimeoutMin ?? 30,
        acpMaxLoaded: a.acpMaxLoaded, acpMaxWarm: a.acpMaxWarm,
        mcpExclude: a.mcpExclude || [],
        mcpExcludeKey: a.mcpExcludeKey || 'mcp.excluded',
        model: a.model ?? null,
        models: a.models || [],
        contextFallbackTokens: a.contextFallbackTokens ?? null,
        modelGrades: a.settings?.agents?.modelGrades || {},
        modelGradeFallbacks: a.settings?.agents?.modelGradeFallbacks || {},
        allowedGrades: a.settings?.agents?.allowedGrades ?? Object.keys(a.settings?.agents?.modelGrades ?? {}),
        taskPromptTemplate: a.taskPromptTemplate ?? null,
        freePromptTemplate: a.freePromptTemplate ?? launchers[a.launcher]?.defaults.freePromptTemplate ?? null,
        reworkPromptTemplate: a.reworkPromptTemplate ?? launchers[a.launcher]?.defaults.reworkPromptTemplate ?? null,
        reworkPromptPresets: orch.reworkPresets(id), // the effective default first
        taskPromptPresets: a.taskPromptPresets || [],
        firstEventTimeoutMs: a.firstEventTimeoutMs ?? launchers[a.launcher]?.defaults.firstEventTimeoutMs ?? null,
        authTimeoutMs: a.authTimeoutMs ?? 600000,
        enabled: a.enabled !== false,
        maxStarting: a.maxStarting ?? 4, // cold starts at once (0 = no limit), not agents at work
        userHooks: a.userHooks !== false,
        launcher: a.launcher, // read-only: which CLI it is (GigaCode-only rows show for GigaCode)
        // paths, not secrets: null = auto per platform; `resolved` is what «Проверить» shows
        command: a.command ?? null,
        node: a.node ?? null,
        cliEntry: a.cliEntry ?? null,
        resolved: resolveAgentView(a),
      }])),
      defaultAgent: config.defaultAgent,
      // config-wide: the same for every agent, so it lives next to them rather than inside each one
      mcpDisabled: config.mcpDisabled || [],
      // servers of the agent's settings file (their setup stays there) and the ones added in this screen (a credential
      // stays a `$secret:` ref; the names the secrets file holds are a list of what exists, never the values)
      mcpSecretNames: [...new Set([...(config.secretNames || []), ...[...loadSecrets(config).values()].map((s) => s.name)])].sort(),
      // the first-run setup was finished or skipped (it is not shown again)
      user: { setupDone: !!config.user?.setupDone },
      git: { ...pick(config.git, GIT_KEYS), baseByWorkspace: db.prefs?.baseByWorkspace || {},
        generateMessages: config.git.generateMessages !== false, generateTimeoutSec: config.git.generateTimeoutSec, via: config.git.via === 'harness' ? 'harness' : 'agent' },
      tasks: { refreshSec: t.refreshSec ?? 0 },
      board: config.board,
      workspaces: {
        root: config.workspaces?.root ?? null,
        repos: config.workspaces?.repos || [],
        rootResolved: db.workspaces.find((w) => w.kind === 'root')?.path ?? null, // «Авто: <path>» when rootAuto
        rootAuto: !config.workspaces?.root,
      },
      session: { stallSec: config.session.stallSec, revive: { attempts: config.session.revive?.attempts ?? 5, stallWakeMin: config.session.revive?.stallWakeMin ?? 15 } },
      // how long an agent may spend on one MCP server: its start in ACP, and the harness server's own (a whole sub-agent run)
      mcp: { acpStartTimeoutMs: config.mcp?.acpStartTimeoutMs ?? 30000, harnessTimeoutMs: config.mcp?.harnessTimeoutMs ?? 3600000 },
      sessions: { autoArchiveDays: config.sessions.autoArchiveDays, purgeArchivedDays: config.sessions.purgeArchivedDays ?? 0 },
      history: { adopt: config.history.adopt !== false, adoptDays: config.history.adoptDays },
      // «Разрешать всегда в этом проекте»: allow-list patterns per workspace id (stored in the db, not the config)
      permissions: { allowedToolsByWorkspace: db.prefs?.allowedToolsByWorkspace || {} },
      // «Проверка перед готово»: what the harness runs in a worker's worktree after it reports; `suggested` from the repo's files
      checks: {
        byWorkspace: db.prefs?.checksByWorkspace || {}, maxRounds: config.checks?.maxRounds ?? 2, timeoutMin: config.checks?.timeoutMin ?? 15,
        suggested: Object.fromEntries(db.workspaces.filter((w) => !w.kind && w.isGit).map((w) => [w.id, suggestCheck(w.path)]).filter(([, c]) => c)),
      },
      recovery: { autoResume: !!config.recovery.autoResume, message: config.recovery.message },
      // how long a person's message waits for a step that only waits for sub-agents (0 = until the step ends by itself)
      chat: { steerAfterMs: config.chat?.steerAfterMs ?? 0 },
      ide: config.ide ?? null,
      orchestration: {
        reviewMode: config.orchestration.reviewMode, subagents: config.orchestration.subagents, workerMayCommit: !!config.orchestration.workerMayCommit, review: config.orchestration.review,
        strategy: config.orchestration.strategy, depthPreference: config.orchestration.depthPreference, reviewPreference: config.orchestration.reviewPreference,
        maxActiveWorkers: config.orchestration.maxActiveWorkers, maxWorkersPerTask: config.orchestration.maxWorkersPerTask,
        maxConcurrentChecks: config.orchestration.maxConcurrentChecks, minFreeMemoryMiB: config.orchestration.minFreeMemoryMiB,
        subagentRetention: config.orchestration.subagentRetention,
        showFinishedSubagents: config.orchestration.showFinishedSubagents ?? config.orchestration.subagentRetention === 'keep',
        maxSubagentDepth: config.orchestration.maxSubagentDepth,
        subagentMcpExclude: config.orchestration.subagentMcpExclude || [],
        planCheck: config.orchestration.planCheck !== false,
        blockBuiltinAgent: config.orchestration.subagents !== 'builtin',
      },
      integrations: {
        tasks: { enabled: !!t.enabled, space: t.space ?? null, urlTemplate: t.urlTemplate ?? '', statusMap: t.statusMap || {}, closedStatuses: t.closedStatuses || [], onStartTransition: t.onStartTransition ?? null },
        // enabled: true | false | "auto" (on when the console MCP server `server` exists); active = the effective state
        pr: { enabled: pr.enabled ?? 'auto', active: prEnabled(config, mcp), me: pr.me ?? null, limits: pr.limits || null },
      },
    };
  }

  const isStrMap = (v) => isObj(v) && Object.values(v).every((x) => typeof x === 'string');
  const isStrList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

  let pendingMcpDisabled = null; // config-wide MCP list from the latest settings save (not per agent)

  function agentPatch(id, a) {
    const cur = config.agents[id] || fail(400, `неизвестный агент «${id}»`);
    if (!isObj(a)) fail(400, `agents.${id}: нужен объект`);
    const p = {};
    const where = (k) => `agents.${id}.${k}`;
    if ('mcpDisabled' in a) {
      if (!isStrList(a.mcpDisabled)) fail(400, `${where('mcpDisabled')}: нужен массив имён MCP-серверов`);
      pendingMcpDisabled = a.mcpDisabled.map((x) => x.trim()).filter(Boolean);
    }
    if ('approvalMode' in a) {
      if (typeof a.approvalMode !== 'string' || (cur.approvalModes?.length && !cur.approvalModes.includes(a.approvalMode))) {
        fail(400, `${where('approvalMode')} — одно из: ${(cur.approvalModes || []).join(', ')}`);
      }
      p.approvalMode = a.approvalMode;
    }
    // model ids are only checked to be strings: the catalogue may lag behind the backend
    if ('model' in a) {
      if (a.model !== null && typeof a.model !== 'string') fail(400, `${where('model')}: нужна строка или null`);
      p.model = a.model?.trim() || null;
    }
    if ('models' in a) p.models = normalizeModels(a.models);
    if ('contextFallbackTokens' in a) {
      if (a.contextFallbackTokens !== null && !(Number.isSafeInteger(a.contextFallbackTokens) && a.contextFallbackTokens > 0)) {
        fail(400, `${where('contextFallbackTokens')}: нужно положительное целое число токенов или null`);
      }
      p.contextFallbackTokens = a.contextFallbackTokens;
    }
    if ('modelsDiscovery' in a) {
      const md = a.modelsDiscovery;
      // discovery runs headless: "auto" needs a CLI action sandbox the run file does not enable, so the mode is explicit
      if (!isObj(md) || Object.keys(md).some((k) => !['approvalMode', 'maxAgeHours', 'timeoutMs', 'fallbackPrompt'].includes(k))) fail(400, `${where('modelsDiscovery')}: { approvalMode?: string, maxAgeHours?: number, timeoutMs?: number, fallbackPrompt?: boolean }`);
      if ('fallbackPrompt' in md && typeof md.fallbackPrompt !== 'boolean') fail(400, `${where('modelsDiscovery.fallbackPrompt')}: true или false`);
      p.modelsDiscovery = md;
    }
    if ('approvalModeLabels' in a) {
      if (!isStrMap(a.approvalModeLabels)) fail(400, `${where('approvalModeLabels')}: нужен объект «режим → подпись»`);
      p.approvalModeLabels = a.approvalModeLabels;
    }
    if ('command' in a) {
      const c = a.command;
      const ok = c === null || (typeof c === 'string' && c.trim()) || (Array.isArray(c) && c.length && c.every((x) => typeof x === 'string' && x));
      if (!ok) fail(400, `${where('command')}: путь, массив argv или null (авто)`);
      p.command = typeof c === 'string' ? c.trim() : c;
    }
    if ('node' in a || 'cliEntry' in a) {
      const node = 'node' in a ? a.node : config.agents[id]?.node ?? null;
      const entry = 'cliEntry' in a ? a.cliEntry : config.agents[id]?.cliEntry ?? null;
      for (const [k, v] of [['node', node], ['cliEntry', entry]]) if (v !== null && (typeof v !== 'string' || !v.trim())) fail(400, `${where(k)}: путь или null`);
      if ((node === null) !== (entry === null)) fail(400, `${where('node')} и ${where('cliEntry')} задаются вместе (или оба null)`);
      p.node = node && node.trim();
      p.cliEntry = entry && entry.trim();
    }
    if ('approvalModeMap' in a) {
      const m = a.approvalModeMap;
      if (m !== null && (!isObj(m) || Object.values(m).some((v) => typeof v !== 'string' || !v))) fail(400, `${where('approvalModeMap')}: объект «режим → режим CLI» или null`);
      p.approvalModeMap = m;
    }
    if ('transport' in a) {
      if (!['headless', 'acp'].includes(a.transport)) fail(400, `${where('transport')}: "headless" или "acp"`);
      p.transport = a.transport;
    }
    if ('acpIdleMin' in a || 'acpIdleTimeoutMin' in a) {
      const v = a.acpIdleMin ?? a.acpIdleTimeoutMin ?? 0; // null = never unload, stored as 0
      if (!Number.isInteger(v) || v < 0) fail(400, `${where('acpIdleMin')}: целое число минут ≥ 0 или null (0/null — не выгружать)`);
      p.acpIdleMin = v;
    }
    for (const key of Object.keys(ACP_POOL_DEFAULTS)) {
      if (!(key in a)) continue;
      if (!validAcpLimit(key, a[key])) fail(400, `${where(key)}: нужно целое число от ${key === 'acpMaxLoaded' ? 1 : 0} до 50`);
      p[key] = a[key];
    }
    if ('mcpExclude' in a) {
      if (!isStrList(a.mcpExclude)) fail(400, `${where('mcpExclude')}: нужен массив имён MCP-серверов`);
      p.mcpExclude = a.mcpExclude;
    }
    if ('mcpExcludeKey' in a) {
      if (typeof a.mcpExcludeKey !== 'string' || !/^[\w-]+(\.[\w-]+)*$/.test(a.mcpExcludeKey)) fail(400, `${where('mcpExcludeKey')}: путь ключа, например mcp.excluded`);
      p.mcpExcludeKey = a.mcpExcludeKey;
    }
    if ('mcpDisabled' in a) {
      if (!isStrList(a.mcpDisabled)) fail(400, `${where('mcpDisabled')}: нужен массив имён MCP-серверов`);
      pendingMcpDisabled = a.mcpDisabled.map((x) => x.trim()).filter(Boolean);
    }
    if ('allowedTools' in a) {
      if (!isStrList(a.allowedTools) || a.allowedTools.some((x) => !x.trim())) fail(400, `${where('allowedTools')}: нужен массив непустых строк`);
      p.allowedTools = a.allowedTools.map((x) => x.trim());
    }
    if ('autoSandbox' in a) {
      if (![null, 'workspace', 'workspace-offline'].includes(a.autoSandbox)) fail(400, `${where('autoSandbox')}: null, "workspace" или "workspace-offline"`);
      p.autoSandbox = a.autoSandbox;
    }
    if ('reworkPromptTemplate' in a) {
      const t = a.reworkPromptTemplate;
      if (t !== null && (typeof t !== 'string' || !t.includes('{notes}'))) fail(400, `${where('reworkPromptTemplate')}: null или строка с {notes}`);
      p.reworkPromptTemplate = t || null;
    }
    if ('reworkPromptPresets' in a) {
      if (!isStrList(a.reworkPromptPresets) || a.reworkPromptPresets.some((t) => !t.includes('{notes}'))) fail(400, `${where('reworkPromptPresets')}: массив строк с {notes}`);
      p.reworkPromptPresets = a.reworkPromptPresets;
    }
    if ('freePromptTemplate' in a) {
      const t = a.freePromptTemplate;
      if (t !== null && (typeof t !== 'string' || !t.includes('{text}'))) fail(400, `${where('freePromptTemplate')}: null или строка с {text}`);
      p.freePromptTemplate = t || null;
    }
    if ('taskPromptTemplate' in a) {
      if (a.taskPromptTemplate !== null && typeof a.taskPromptTemplate !== 'string') fail(400, `${where('taskPromptTemplate')}: нужна строка или null`);
      if (a.taskPromptTemplate && !hasTaskVar(a.taskPromptTemplate)) fail(400, `${where('taskPromptTemplate')}: нужна хотя бы одна из переменных ${TASK_VARS.join(' ')}`);
      p.taskPromptTemplate = a.taskPromptTemplate || null;
    }
    if ('taskPromptPresets' in a) {
      if (!isStrList(a.taskPromptPresets) || a.taskPromptPresets.some((t) => !hasTaskVar(t))) fail(400, `${where('taskPromptPresets')}: в каждом шаблоне нужна одна из переменных ${TASK_VARS.join(' ')}`);
      p.taskPromptPresets = a.taskPromptPresets;
    }
    if ('authTimeoutMs' in a) {
      if (!Number.isInteger(a.authTimeoutMs) || a.authTimeoutMs < 10000 || a.authTimeoutMs > 3600000) fail(400, `${where('authTimeoutMs')}: целое число от 10000 до 3600000`);
      p.authTimeoutMs = a.authTimeoutMs;
    }
    if ('firstEventTimeoutMs' in a) {
      if (!Number.isInteger(a.firstEventTimeoutMs) || a.firstEventTimeoutMs < 1000 || a.firstEventTimeoutMs > 30 * 60000) fail(400, `${where('firstEventTimeoutMs')}: целое число от 1000 до 1800000`);
      p.firstEventTimeoutMs = a.firstEventTimeoutMs;
    }
    if ('maxStarting' in a) {
      if (!Number.isInteger(a.maxStarting) || a.maxStarting < 0 || a.maxStarting > 50) fail(400, `${where('maxStarting')}: целое число от 0 (без предела) до 50`);
      p.maxStarting = a.maxStarting;
    }
    for (const k of ['enabled', 'userHooks']) {
      if (!(k in a)) continue;
      if (typeof a[k] !== 'boolean') fail(400, `${where(k)}: нужно true или false`);
      p[k] = a[k];
    }
    if ('modelGrades' in a) {
      // configs written before the `strong` grade keep their own keys: an unknown one is a typo, not a stale config
      const keys = Object.keys(a.modelGrades || {});
      if (!isObj(a.modelGrades) || keys.some((g) => !GRADES.includes(g)) || Object.values(a.modelGrades).some((v) => v !== null && typeof v !== 'string')) {
        fail(400, `${where('modelGrades')}: ключи ${GRADES.join('/')}, значения — строки`);
      }
      (p.settings ||= { agents: {} }).agents.modelGrades = a.modelGrades;
    }
    if ('allowedGrades' in a) {
      if (!isStrList(a.allowedGrades)) fail(400, `${where('allowedGrades')}: нужен массив строк`);
      (p.settings ||= { agents: {} }).agents.allowedGrades = a.allowedGrades;
    }
    if ('modelGradeFallbacks' in a) {
      if (!isObj(a.modelGradeFallbacks) || Object.entries(a.modelGradeFallbacks).some(([grade, list]) =>
        !GRADES.includes(grade) || !isStrList(list) || list.some(id => !id.trim() || id !== id.trim()) || new Set(list).size !== list.length)) {
        fail(400, `${where('modelGradeFallbacks')}: нужен упорядоченный список разных ID для каждого уровня`);
      }
      (p.settings ||= { agents: {} }).agents.modelGradeFallbacks = a.modelGradeFallbacks;
    }
    return p;
  }

  function integrationsPatch(body) {
    const out = {};
    if (body.tasks !== undefined) {
      const sec = body.tasks?.refreshSec;
      if (!Number.isInteger(sec) || sec < 0) fail(400, 'tasks.refreshSec: целое число ≥ 0 (0 — выключено, минимум 10)');
      out.tasks = { refreshSec: sec };
    }
    const i = body.integrations;
    if (i === undefined) return out;
    if (!isObj(i)) fail(400, 'integrations: нужен объект');
    if (i.tasks !== undefined) {
      const t = i.tasks;
      if (!isObj(t)) fail(400, 'integrations.tasks: нужен объект');
      const p = {};
      if ('enabled' in t) {
        if (typeof t.enabled !== 'boolean') fail(400, 'integrations.tasks.enabled: нужно true или false');
        p.enabled = t.enabled;
      }
      if ('space' in t) {
        // one space or several (sync iterates all of them)
        const list = [t.space].flat();
        if (!list.length || list.some((x) => typeof x !== 'string' || !x.trim())) fail(400, 'integrations.tasks.space: код пространства или массив кодов');
        p.space = Array.isArray(t.space) ? t.space.map((x) => x.trim()) : t.space.trim();
      }
      if ('urlTemplate' in t) {
        if (typeof t.urlTemplate !== 'string') fail(400, 'Ссылка на задачу должна быть строкой');
        p.urlTemplate = t.urlTemplate.trim();
        const url = p.urlTemplate && URL.parse(p.urlTemplate.replaceAll('{key}', 'PROJ-1234'));
        if (p.urlTemplate && (!url || !['https:', 'http:'].includes(url.protocol))) {
          fail(400, 'Укажите ссылку на задачу с http:// или https://, либо оставьте поле пустым.');
        }
      }
      if ('server' in t) {
        if (typeof t.server !== 'string' || !t.server.trim()) fail(400, 'integrations.tasks.server: имя MCP-сервера трекера');
        p.server = t.server.trim();
        if (!Object.hasOwn(serverDefs(config), p.server)) fail(400, 'Выберите существующее подключение OneWork');
      }
      if ('statusMap' in t) {
        if (!isObj(t.statusMap) || Object.values(t.statusMap).some((v) => !STATUSES.includes(v))) fail(400, `integrations.tasks.statusMap: значения — из ${STATUSES.join(', ')}`);
        p.statusMap = t.statusMap;
      }
      if ('onStartTransition' in t) {
        if (t.onStartTransition !== null && typeof t.onStartTransition !== 'string') fail(400, 'integrations.tasks.onStartTransition: id перехода или null');
        p.onStartTransition = t.onStartTransition?.trim() || null;
      }
      if ('closedStatuses' in t) {
        if (!isStrList(t.closedStatuses)) fail(400, 'integrations.tasks.closedStatuses: нужен массив строк');
        p.closedStatuses = t.closedStatuses;
      }
      if ('includeClosed' in t) {
        if (typeof t.includeClosed !== 'boolean') fail(400, 'integrations.tasks.includeClosed: нужно true или false');
        p.includeClosed = t.includeClosed;
      }
      out.tasks = { ...out.tasks, ...p };
    }
    if (i.pr !== undefined) {
      if (!isObj(i.pr) || ('enabled' in i.pr && typeof i.pr.enabled !== 'boolean' && i.pr.enabled !== 'auto')) fail(400, 'integrations.pr.enabled: true, false или "auto"');
      if ('enabled' in i.pr) out.pr = { enabled: i.pr.enabled };
      if ('server' in i.pr) {
        if (typeof i.pr.server !== 'string' || !i.pr.server.trim()) fail(400, 'integrations.pr.server: имя MCP-сервера пулл-реквестов');
        const server = i.pr.server.trim();
        if (!Object.hasOwn(serverDefs(config), server)) fail(400, 'Выберите существующее подключение SourceControl');
        out.pr = { ...out.pr, server };
      }
      if ('me' in i.pr) {
        if (i.pr.me !== null && (typeof i.pr.me !== 'string' || i.pr.me.trim().length > 100)) fail(400, 'integrations.pr.me: логин (строка до 100 символов) или null');
        out.pr = { ...out.pr, me: i.pr.me?.trim() || null };
      }
    }
    return out;
  }

  function boardPatch(b) {
    if (!isObj(b)) fail(400, 'board: нужен объект');
    const p = {};
    if ('columns' in b) {
      const cols = b.columns;
      if (!Array.isArray(cols) || !cols.length) fail(400, 'board.columns: нужна хотя бы одна колонка');
      const seen = new Set();
      p.columns = cols.map((c, i) => {
        if (!isObj(c) || !STATUSES.includes(c.status)) fail(400, `board.columns[${i}].status: одно из ${STATUSES.join(', ')}`);
        if (seen.has(c.status)) fail(400, `board.columns: статус «${c.status}» указан дважды`);
        seen.add(c.status);
        if (typeof c.label !== 'string' || !c.label.trim()) fail(400, `board.columns[${i}].label: нужна непустая строка`);
        if (c.trackerStatuses !== undefined && !isStrList(c.trackerStatuses)) fail(400, `board.columns[${i}].trackerStatuses: нужен массив строк`);
        return { ...config.board?.columns?.find((col) => col.status === c.status), ...c, label: c.label.trim(), trackerStatuses: [...new Set(c.trackerStatuses || [])] };
      });
      const assignments = (columns) => {
        const byExternal = new Map();
        for (const col of columns ?? []) for (const status of col.trackerStatuses ?? []) {
          if (!byExternal.has(status)) byExternal.set(status, new Set());
          byExternal.get(status).add(col.status);
        }
        return byExternal;
      };
      const former = assignments(config.board?.columns);
      for (const [status, target] of assignments(p.columns)) {
        if (target.size > 1 && [...target].some((column) => !former.get(status)?.has(column))) {
          fail(400, `board.columns: статус трекера «${status}» уже назначен другой колонке`);
        }
      }
    }
    if ('onWorkerDone' in b) {
      if (!['stay', 'review'].includes(b.onWorkerDone)) fail(400, 'board.onWorkerDone: "stay" или "review"');
      p.onWorkerDone = b.onWorkerDone;
    }
    if ('moveSyncsTracker' in b) {
      if (typeof b.moveSyncsTracker !== 'boolean') fail(400, 'board.moveSyncsTracker: нужно true или false');
      p.moveSyncsTracker = b.moveSyncsTracker;
    }
    if ('columnTransitions' in b) {
      if (!isStrMap(b.columnTransitions) || Object.keys(b.columnTransitions).some((k) => !STATUSES.includes(k))) fail(400, 'board.columnTransitions: объект «статус → id перехода»');
      p.columnTransitions = b.columnTransitions;
    }
    return p;
  }

  function orchestrationPatch(o) {
    if (!isObj(o)) fail(400, 'orchestration: нужен объект');
    const p = {};
    for (const [key, choices] of Object.entries({ strategy: ['adaptive', 'solo', 'team', 'plan'],
      depthPreference: ['auto', 'fast', 'standard', 'thorough'], reviewPreference: ['auto', 'substantial', 'requested'] })) {
      if (!(key in o)) continue;
      if (!choices.includes(o[key])) fail(400, `orchestration.${key}: одно из ${choices.join(', ')}`);
      p[key] = o[key];
    }
    for (const key of ['maxActiveWorkers', 'maxWorkersPerTask', 'maxConcurrentChecks']) {
      if (!(key in o)) continue;
      if (!Number.isInteger(o[key]) || o[key] < 1 || o[key] > 50) fail(400, `orchestration.${key}: целое число 1..50`);
      p[key] = o[key];
    }
    if ('minFreeMemoryMiB' in o) {
      if (!Number.isSafeInteger(o.minFreeMemoryMiB) || o.minFreeMemoryMiB < 0) fail(400, 'minFreeMemoryMiB: нужно неотрицательное целое число');
      p.minFreeMemoryMiB = o.minFreeMemoryMiB;
    }
    if ('reviewMode' in o) {
      if (!['builtin', 'harness'].includes(o.reviewMode)) fail(400, 'orchestration.reviewMode: "builtin" или "harness"');
      p.reviewMode = o.reviewMode;
    }
    if ('subagents' in o) {
      if (!['harness', 'builtin'].includes(o.subagents)) fail(400, 'orchestration.subagents: "harness" или "builtin"');
      p.subagents = o.subagents;
    }
    if ('workerMayCommit' in o) {
      if (typeof o.workerMayCommit !== 'boolean') fail(400, 'orchestration.workerMayCommit: нужно true или false');
      p.workerMayCommit = o.workerMayCommit;
    }
    if ('subagentRetention' in o) {
      if (!['archive', 'keep'].includes(o.subagentRetention)) fail(400, 'orchestration.subagentRetention: "archive" или "keep"');
      p.subagentRetention = o.subagentRetention;
      if (!('showFinishedSubagents' in o)) p.showFinishedSubagents = o.subagentRetention === 'keep';
    }
    if ('showFinishedSubagents' in o) {
      if (typeof o.showFinishedSubagents !== 'boolean') fail(400, 'orchestration.showFinishedSubagents: нужно true или false');
      p.showFinishedSubagents = o.showFinishedSubagents;
    }
    if ('blockBuiltinAgent' in o) {
      if (typeof o.blockBuiltinAgent !== 'boolean') fail(400, 'orchestration.blockBuiltinAgent: нужно true или false');
      p.blockBuiltinAgent = o.blockBuiltinAgent;
    }
    if ('planCheck' in o) {
      if (typeof o.planCheck !== 'boolean') fail(400, 'orchestration.planCheck: нужно true или false');
      p.planCheck = o.planCheck;
    }
    if ('subagentMcpExclude' in o) {
      if (!isStrList(o.subagentMcpExclude)) fail(400, 'orchestration.subagentMcpExclude: список имён MCP-серверов');
      p.subagentMcpExclude = o.subagentMcpExclude.filter((x) => x !== 'harness'); // harness always comes: it is how they report
    }
    if ('maxSubagentDepth' in o) {
      if (!Number.isInteger(o.maxSubagentDepth) || o.maxSubagentDepth < 0 || o.maxSubagentDepth > 5) fail(400, 'orchestration.maxSubagentDepth: целое число 0..5');
      p.maxSubagentDepth = o.maxSubagentDepth;
    }
    if ('review' in o) {
      const r = o.review;
      if (!isObj(r)) fail(400, 'orchestration.review: нужен объект');
      const rp = {};
      for (const k of ['grade', 'approvalMode', 'promptTemplate']) {
        if (!(k in r)) continue;
        if (typeof r[k] !== 'string' || !r[k].trim()) fail(400, `orchestration.review.${k}: нужна непустая строка`);
        rp[k] = r[k];
      }
      if ('maxRounds' in r) {
        if (!Number.isInteger(r.maxRounds) || r.maxRounds < 1 || r.maxRounds > 10) fail(400, 'orchestration.review.maxRounds: целое число 1..10');
        rp.maxRounds = r.maxRounds;
      }
      if ('agent' in r) {
        if (r.agent !== null && !config.agents[r.agent]) fail(400, `orchestration.review.agent: неизвестный агент «${r.agent}»`);
        rp.agent = r.agent;
      }
      p.review = rp;
    }
    return p;
  }

  function persistConfig(patch) {
    const next = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, deepMerge(config[k], v)]));
    try {
      writeAtomic(config.localConfigFile, `${JSON.stringify(deepMerge(readJsonFile(config.localConfigFile), patch), null, 2)}\n`);
    } catch (e) {
      // the screen may keep working in memory, but nothing says «saved» when the next start will not have it
      fail(500, `не удалось записать ${config.localConfigFile}: ${e.message}`);
    }
    Object.assign(config, next);
  }

  /** One MCP server as the settings screen sends it; literals that look like credentials are refused (they go to the secrets file). */
  function mcpServerPatch(name, s) {
    const where = (k) => `mcpServers.${name}.${k}`;
    if (!/^[\w.\-]+$/.test(name)) fail(400, `имя MCP-сервера «${name}»: буквы, цифры, . - _`);
    if (!isObj(s)) fail(400, `mcpServers.${name}: нужен объект`);
    const allowed = ['enabled', 'transport', 'url', 'command', 'args', 'headers', 'env', 'timeoutMs', 'cwd', 'fromFile'];
    const extra = Object.keys(s).filter((k) => !allowed.includes(k));
    if (extra.length) fail(400, `${where(extra[0])}: такого поля нет (можно ${allowed.join(', ')})`);
    if ('transport' in s && !['stdio', 'http'].includes(s.transport)) fail(400, `${where('transport')}: "stdio" или "http"`);
    if ('url' in s && typeof s.url !== 'string') fail(400, `${where('url')}: нужна строка`);
    if ('command' in s && typeof s.command !== 'string') fail(400, `${where('command')}: нужна строка`);
    if ('args' in s && !isStrList(s.args)) fail(400, `${where('args')}: нужен массив строк`);
    if ('headers' in s && !isStrMap(s.headers)) fail(400, `${where('headers')}: нужен объект «заголовок → строка»`);
    if ('env' in s && !isStrMap(s.env)) fail(400, `${where('env')}: нужен объект «переменная → строка»`);
    if ('timeoutMs' in s && !(Number.isInteger(s.timeoutMs) && s.timeoutMs >= 1000 && s.timeoutMs <= 600000)) fail(400, `${where('timeoutMs')}: целое число 1000..600000`);
    if ('enabled' in s && typeof s.enabled !== 'boolean') fail(400, `${where('enabled')}: true или false`);
    const known = serverDefs(config)[name];
    // A server the agent's own settings file also defines keeps its connection details there: a switch alone must not need a copy.
    const base = { ...(known && !s.command && !s.url ? { transport: known.transport, url: known.url, command: known.command } : {}), ...s };
    const transport = base.transport ?? (base.command ? 'stdio' : 'http');
    if (transport === 'http' && !String(base.url || '').trim()) fail(400, `${where('url')}: для http нужен адрес`);
    if (transport === 'stdio' && !String(base.command || '').trim()) fail(400, `${where('command')}: для stdio нужна команда`);
    const literals = findLiteralSecrets(s, `mcpServers.${name}`);
    if (literals.length) fail(400, `${literals[0]}: похоже на секрет — положите значение в файл секретов и сошлитесь на него как $secret:<имя>`);
    // A server of the agent's settings file keeps its connection there: an unchanged copy would go stale behind it.
    const { fromFile, ...rest } = s;
    const { servers: fromSettings } = serversFromFile(config);
    if (known && !s.command && !s.url && fromSettings[name]) return { enabled: s.enabled !== false };
    return { ...rest, transport, ...(s.command ? { command: s.command } : {}), ...(s.url ? { url: s.url } : {}) };
  }

  /** `mcpServers` from the screen replaces the config's own servers (the agent's settings file is not touched). */
  function mcpServersPatch(list) {
    if (!Array.isArray(list)) fail(400, 'mcpServers: нужен массив серверов');
    const out = {};
    for (const s of list) {
      const name = typeof s?.name === 'string' ? s.name.trim() : '';
      out[name] = mcpServerPatch(name, Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'name')));
    }
    return out;
  }

  async function saveSettings(body) {
    const patch = {};
    const prefs = {};
    pendingMcpDisabled = null; // config-wide list: lives outside agents, written as is (deepMerge would concatenate arrays)
    if (body.agents !== undefined) {
      if (!isObj(body.agents)) fail(400, 'agents: нужен объект');
      patch.agents = Object.fromEntries(Object.entries(body.agents).map(([id, a]) => [id, agentPatch(id, a)]));
    }
    let disabledMcp = pendingMcpDisabled;
    pendingMcpDisabled = null;
    if (body.defaultAgent !== undefined) {
      if (!config.agents[body.defaultAgent]) fail(400, `неизвестный агент «${body.defaultAgent}»`);
      patch.defaultAgent = body.defaultAgent;
    }
    if (body.git !== undefined) {
      const validBranch = (v) => typeof v === 'string' && v.length <= 240 && v !== '@' &&
        !/[\x00-\x20\x7f~^:?*\[\\]/u.test(v) && !v.includes('..') && !v.includes('@{') && !v.startsWith('-') && !v.endsWith('.') &&
        v.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
      const okKey = ([k, v]) => (GIT_KEYS.includes(k) && typeof v === 'string' && v.trim())
        || (k === 'baseByWorkspace' && isObj(v) && Object.entries(v).every(([id, branch]) =>
          db.workspaces.some((w) => w.id === id && w.isGit && !w.kind) && (branch === null || validBranch(branch))))
        || (k === 'generateMessages' && typeof v === 'boolean')
        || (k === 'generateTimeoutSec' && Number.isInteger(v) && v >= 10 && v <= 600)
        || (k === 'via' && ['agent', 'harness'].includes(v));
      if (!isObj(body.git) || !Object.entries(body.git).every(okKey)) {
        fail(400, `git: непустые строки для ${GIT_KEYS.join(', ')}; generateMessages: true/false; generateTimeoutSec: 10..600`);
      }
      const { baseByWorkspace, ...settings } = body.git;
      if (Object.keys(settings).length) patch.git = settings;
      if (baseByWorkspace) {
        const merged = { ...db.prefs?.baseByWorkspace, ...baseByWorkspace };
        prefs.baseByWorkspace = Object.fromEntries(Object.entries(merged).filter(([, branch]) => branch !== null));
      }
    }
    if (body.board !== undefined) patch.board = boardPatch(body.board);
    if (body.user !== undefined) {
      const u = body.user;
      if (!isObj(u) || Object.entries(u).some(([k, v]) => k !== 'setupDone' || typeof v !== 'boolean')) fail(400, 'user: { setupDone: true/false }');
      patch.user = u;
    }
    if (body.recovery !== undefined) {
      const rc = body.recovery;
      if (!isObj(rc) || Object.keys(rc).some((k) => !['autoResume', 'message'].includes(k)) || ('autoResume' in rc && typeof rc.autoResume !== 'boolean') || ('message' in rc && (typeof rc.message !== 'string' || !rc.message.trim()))) {
        fail(400, 'recovery: { autoResume?: true/false, message?: непустая строка }');
      }
      patch.recovery = rc;
    }
    if (body.session !== undefined) {
      const ss = body.session;
      const rv = ss?.revive;
      const revOk = rv === undefined || (isObj(rv) && Object.entries(rv).every(([k, v]) => (k === 'attempts' && Number.isInteger(v) && v >= 0 && v <= 10) || (k === 'stallWakeMin' && Number.isInteger(v) && v >= 0 && v <= 240)));
      if (!isObj(ss) || Object.keys(ss).some((k) => !['stallSec', 'revive'].includes(k)) || (ss.stallSec !== undefined && (!Number.isInteger(ss.stallSec) || ss.stallSec < 30)) || !revOk) {
        fail(400, 'session: { stallSec: целое число ≥ 30, revive: { attempts: 0..10, stallWakeMin: 0..240 (0 — не будить) } }');
      }
      patch.session = { ...(ss.stallSec !== undefined ? { stallSec: ss.stallSec } : {}), ...(rv ? { revive: rv } : {}) };
    }
    if (body.mcp !== undefined) {
      const mm = body.mcp;
      const ok = isObj(mm) && Object.entries(mm).every(([k, v]) => (k === 'acpStartTimeoutMs' || k === 'harnessTimeoutMs') && Number.isInteger(v) && v >= 1000);
      if (!ok) fail(400, 'mcp: { acpStartTimeoutMs: целое число ≥ 1000, harnessTimeoutMs: целое число ≥ 1000 }');
      patch.mcp = { ...config.mcp, ...mm };
    }
    if (body.sessions !== undefined) {
      const keys = ['autoArchiveDays', 'purgeArchivedDays'];
      if (!isObj(body.sessions) || Object.keys(body.sessions).some((k) => !keys.includes(k))) fail(400, 'sessions: { autoArchiveDays, purgeArchivedDays }');
      const day = (k, dflt) => {
        const v = k in body.sessions ? body.sessions[k] ?? 0 : config.sessions?.[k] ?? dflt; // null = off, stored as 0
        if (!Number.isInteger(v) || v < 0) fail(400, `sessions.${k}: целое число ≥ 0 или null (0/null — выключено)`);
        return v;
      };
      patch.sessions = { autoArchiveDays: day('autoArchiveDays', 7), purgeArchivedDays: day('purgeArchivedDays', 0) };
    }
    if (body.chat !== undefined) {
      const ms = body.chat?.steerAfterMs ?? 0;
      if (!isObj(body.chat) || Object.keys(body.chat).some((k) => k !== 'steerAfterMs') || !Number.isInteger(ms) || ms < 0 || ms > 600000) {
        fail(400, 'chat: { steerAfterMs: целое число 0..600000 (мс; 0 — не прерывать ожидание) }');
      }
      patch.chat = { steerAfterMs: ms };
    }
    if (body.history !== undefined) {
      const hh = body.history;
      const ok = isObj(hh) && Object.entries(hh).every(([k, v]) => (k === 'adopt' && typeof v === 'boolean') || (k === 'adoptDays' && Number.isInteger(v) && v >= 1 && v <= 365));
      if (!ok) fail(400, 'history: { adopt: true/false, adoptDays: 1..365 }');
      patch.history = hh;
    }
    if (body.permissions !== undefined) {
      const byWs = body.permissions?.allowedToolsByWorkspace;
      const ok = isObj(body.permissions) && Object.keys(body.permissions).every((k) => k === 'allowedToolsByWorkspace') && isObj(byWs)
        && Object.entries(byWs).every(([id, list]) => db.workspaces.some((w) => w.id === id) && isStrList(list) && list.every((x) => x.trim()));
      if (!ok) fail(400, 'permissions: { allowedToolsByWorkspace: { <id рабочей папки>: string[] } }');
      const next = { ...db.prefs?.allowedToolsByWorkspace, ...Object.fromEntries(Object.entries(byWs).map(([id, list]) => [id, [...new Set(list.map((x) => x.trim()))]])) };
      prefs.allowedToolsByWorkspace = Object.fromEntries(Object.entries(next).filter(([, list]) => list.length));
    }
    if (body.checks !== undefined) {
      const c = body.checks;
      const okKeys = isObj(c) && Object.keys(c).every((k) => ['byWorkspace', 'maxRounds', 'timeoutMin', 'suggested'].includes(k));
      const byOk = c?.byWorkspace === undefined || (isObj(c.byWorkspace) && Object.entries(c.byWorkspace).every(([id, v]) => db.workspaces.some((w) => w.id === id) && (v === null || typeof v === 'string')));
      const n = (v, lo, hi) => v === undefined || (Number.isInteger(v) && v >= lo && v <= hi);
      if (!okKeys || !byOk || !n(c.maxRounds, 1, 5) || !n(c.timeoutMin, 1, 180)) fail(400, 'checks: { byWorkspace: { <id проекта>: команда | null }, maxRounds: 1..5, timeoutMin: 1..180 }');
      if (c.byWorkspace) {
        const next = { ...db.prefs?.checksByWorkspace, ...Object.fromEntries(Object.entries(c.byWorkspace).map(([id, v]) => [id, v?.trim() || null])) };
        prefs.checksByWorkspace = Object.fromEntries(Object.entries(next).filter(([, v]) => v));
      }
      const cfg = { ...(c.maxRounds !== undefined ? { maxRounds: c.maxRounds } : {}), ...(c.timeoutMin !== undefined ? { timeoutMin: c.timeoutMin } : {}) };
      if (Object.keys(cfg).length) patch.checks = cfg;
    }
    if (body.ide !== undefined) {
      const ide = body.ide;
      if (ide !== null && (!isObj(ide) || typeof ide.command !== 'string' || !ide.command.trim() || (ide.args !== undefined && !isStrList(ide.args)))) {
        fail(400, 'ide: null или { command: строка, args?: string[] } («{path}» заменяется на папку)');
      }
      patch.ide = ide && { command: ide.command.trim(), args: ide.args || ['{path}'] };
    }
    if (body.orchestration !== undefined) patch.orchestration = orchestrationPatch(body.orchestration);
    if (body.workspaces !== undefined) {
      // GET returns rootResolved/rootAuto too: a settings round trip sends them back — read-only, ignored
      const w = isObj(body.workspaces) ? (({ rootResolved, rootAuto, ...rest }) => rest)(body.workspaces) : body.workspaces;
      const rootOk = (r) => r == null || (typeof r === 'string' && path.isAbsolute(expandHome(r)) && fs.existsSync(expandHome(r)) && fs.statSync(expandHome(r)).isDirectory());
      if (!isObj(w) || Object.keys(w).some((k) => !['root', 'repos'].includes(k)) || ('root' in w && !rootOk(w.root)) || ('repos' in w && !isStrList(w.repos))) {
        fail(400, 'workspaces: { root: существующая абсолютная папка или null (авто), repos: string[] }');
      }
      // root: null means "auto" and must be written as null — deepMerge would keep the previous explicit root,
      // so «Авто» never takes effect
      patch.workspaces = { ...w, ...('root' in w ? { root: typeof w.root === 'string' ? expandHome(w.root) : null } : {}) };
    }
    const integrations = integrationsPatch(body);
    if (Object.keys(integrations).length) patch.integrations = integrations;
    // whole maps: a removed server or name must disappear, which deepMerge would keep
    const mcpServers = body.mcpServers !== undefined ? mcpServersPatch(body.mcpServers) : undefined;
    const secretNames = body.mcpSecretNames !== undefined ? (isStrList(body.mcpSecretNames) ? body.mcpSecretNames.map((n) => n.trim()).filter(Boolean) : fail(400, 'mcpSecretNames: нужен массив имён секретов')) : undefined;
    const next = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, deepMerge(config[k], v)]));
    const local = deepMerge(readJsonFile(config.localConfigFile), patch);
    // `body.mcpDisabled` is the screen's own list (agents.<id>.mcpDisabled above is the older per-agent shape)
    if (body.mcpDisabled !== undefined) {
      if (!isStrList(body.mcpDisabled)) fail(400, 'mcpDisabled: нужен массив имён MCP-серверов');
      disabledMcp = body.mcpDisabled.map((x) => x.trim()).filter(Boolean);
    }
    if (disabledMcp) { next.mcpDisabled = disabledMcp; local.mcpDisabled = disabledMcp; }
    if (mcpServers) { next.mcpServers = mcpServers; local.mcpServers = mcpServers; }
    if (secretNames) { next.secretNames = secretNames; local.secretNames = secretNames; }
    writeAtomic(config.localConfigFile, `${JSON.stringify(local, null, 2)}\n`);
    Object.assign(config, next);
    if (patch.orchestration) sessions.wakeExecution();
    if (patch.orchestration || patch.agents || disabledMcp || mcpServers) orch.wakePlans();
    for (const id of Object.keys(patch.agents || {})) catalog.assess(id);
    if (patch.agents || patch.orchestration) sessions.refreshAcpPool();
    if (Object.keys(prefs).length) {
      db.prefs = { ...db.prefs, ...prefs };
      store.save();
    }
    for (const [id, settings] of Object.entries(body.agents ?? {})) {
      if (settings.modelGrades || settings.modelGradeFallbacks || settings.allowedGrades) sessions.modelChoicesChanged(id);
    }
    if (mcpServers || disabledMcp || secretNames) mcp.invalidate();
    if (patch.integrations?.tasks || mcpServers || disabledMcp) scheduleSync();
    if (patch.integrations?.pr || mcpServers || disabledMcp) {
      prsCache.clear();
      schedulePrs();
    }
    if (patch.workspaces) {
      await registerConfiguredWorkspaces();
      syncRootWorkspace();
      emitWorkspaces(); // the projects folder may have moved
    }
    if (patch.user && Object.hasOwn(patch.user, 'setupDone')) {
      bus.send({ t: 'setup.changed', done: !!config.user?.setupDone, defaultAgent: config.defaultAgent });
    }
    return settingsView();
  }

  // ---- shipped files the user may install into the agent's own folders (only on an explicit request) ----
  const SHIPPED = {
    commands: { 'full-task-harness': { from: path.join(CODE_ROOT, 'commands', 'full-task-harness.md'), dirKey: 'commandsDir', dir: '~/.gigacode/commands', to: (n) => `${n}.md` } },
    skills: { 'harness-orchestration': { from: path.join(CODE_ROOT, 'skills', 'harness-orchestration', 'SKILL.md'), dirKey: 'skillsDir', dir: '~/.gigacode/skills', to: (n) => path.join(n, 'SKILL.md') } },
  };
  function shippedTarget(agentCfg, kind, name) {
    const item = SHIPPED[kind][name] || fail(404, `неизвестный элемент «${name}»`);
    return { item, target: path.join(expandHome(agentCfg[item.dirKey] || item.dir), item.to(name)) };
  }
  function shippedStatus(agentCfg, kind) {
    return Object.fromEntries(Object.keys(SHIPPED[kind]).map((name) => {
      const { item, target } = shippedTarget(agentCfg, kind, name);
      if (!fs.existsSync(target)) return [name, 'missing'];
      return [name, fs.readFileSync(target, 'utf8') === fs.readFileSync(item.from, 'utf8') ? 'installed' : 'different'];
    }));
  }
  /** Names of the person's own slash commands (<commandsDir>/<name>.md|.toml) and skills (<skillsDir>/<name>/SKILL.md); harness's own left out. */
  function userCommands(agentCfg) {
    const list = (dir) => { try { return fs.readdirSync(expandHome(dir), { withFileTypes: true }); } catch { return []; } };
    const cmds = list(agentCfg.commandsDir || SHIPPED.commands['full-task-harness'].dir).filter((d) => d.isFile() && /\.(md|toml)$/.test(d.name)).map((d) => d.name.replace(/\.(md|toml)$/, ''));
    const skillsDir = agentCfg.skillsDir || SHIPPED.skills['harness-orchestration'].dir;
    const skills = list(skillsDir).filter((d) => d.isDirectory() && fs.existsSync(path.join(expandHome(skillsDir), d.name, 'SKILL.md'))).map((d) => d.name);
    return [...new Set([...cmds, ...skills])].filter((n) => !SHIPPED.commands[n] && !SHIPPED.skills[n]).sort();
  }
  function installShipped(id, kind, name, force) {
    const agentCfg = config.agents[id] || fail(404, `агент ${id} не найден`);
    const { item, target } = shippedTarget(agentCfg, kind, name);
    const status = shippedStatus(agentCfg, kind)[name];
    if (status === 'different' && !force) fail(409, `${target} уже есть и отличается от версии harness; передайте force: true, чтобы перезаписать`);
    if (status !== 'installed') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.copyFileSync(item.from, target, force ? 0 : fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (shippedStatus(agentCfg, kind)[name] !== 'installed') fail(409, 'Файл появился после проверки. Проверьте версию перед заменой.');
      }
    }
    return { name, path: target, status: 'installed' };
  }

  /** Launcher resolution of an agent, as --print-config shows it (no spawn; the identity value is never returned). */
  function agentInfo(id, discover) {
    const a = config.agents[id] || fail(404, `агент ${id} не найден`);
    const meta = db.agentMeta?.[id] ?? null;
    if (discover) catalog.ensureFresh(id);
    const { catalog: cat, partialUnsupported, connection: _connection, ...seen } = meta || {};
    const resolved = resolveAgentView(a);
    const connection = connectionView(meta, resolved.ok && agentConnectionKey(a));
    return {
      id, resolved, connection, auth: connection.transports[effectiveTransport(a)]?.auth ?? 'unknown',
      seen: meta ? seen : null, catalog: catalog.info(id), models: catalog.merged(id),
      defaultModel: catalog.running(id, null), // what a chat on «по умолчанию» really runs, for the picker's label
      commands: shippedStatus(a, 'commands'), skills: shippedStatus(a, 'skills'), userCommands: userCommands(a), identity: identityView(a), sandboxBroken: meta?.sandboxBroken ?? null,
      orchestrationSkillPath: shippedTarget(a, 'skills', 'harness-orchestration').target,
      // what the CLI reported at its last init, for the per-agent MCP toggles
      mcpServers: (meta?.mcpServers || meta?.seen?.mcpServers || []).map((m) => ({ name: m.name, status: m.status, excluded: (a.mcpExclude || []).includes(m.name) })),
      mcpDisabled: config.mcpDisabled || [],
      modelRefs: scanModelRefs(a.modelRefsScan, catalog.merged(id)), // read-only: the harness never edits these files
    };
  }

  function agentConnectionKey(cfg) {
    try { return connectionKey(launchers[cfg.launcher].resolve(cfg), cfg); } catch { return null; }
  }

  async function checkAgentConnection(id, body) {
    const existing = Object.hasOwn(config.agents, id) && config.agents[id];
    if (!existing) fail(404, 'Агент не найден');
    const edit = Object.hasOwn(body, 'command');
    const command = body.command;
    if (edit && command !== null && (typeof command !== 'string' || !command.trim())) fail(400, 'Укажите путь к CLI или используйте автоопределение');
    const cfg = edit ? { ...existing, command: command?.trim() ?? null } : existing;
    const resolved = resolveAgentView(cfg);
    if (!resolved.ok) return { resolved, probe: null, saved: false };
    const exe = launchers[cfg.launcher].resolve(cfg);
    const key = connectionKey(exe, cfg);
    const probe = cfg.launcher === 'gigacode' ? await versionProbe(exe, cfg, config.root) : null;
    const current = config.agents[id];
    if (connectionKey(exe, cfg) !== key || current.launcher !== existing.launcher ||
        JSON.stringify([current.command, current.node, current.cliEntry]) !== JSON.stringify([existing.command, existing.node, existing.cliEntry])) {
      fail(409, 'Настройки CLI изменились во время проверки. Повторите проверку.');
    }
    const saved = edit && body.save === true && probe?.state !== 'failed';
    if (saved) persistConfig({ agents: { [id]: { command: cfg.command } } });
    if (probe && (!edit || saved)) {
      const meta = db.agentMeta[id] ?? {};
      db.agentMeta[id] = { ...meta, connection: { key, ...connectionView(meta, key), probe } };
      store.save();
      catalog.refreshLoadIdentity(id);
    }
    return { resolved, probe, saved, ...((!edit || saved) && { info: agentInfo(id, false) }) };
  }

  // ---- worktree management ----
  // tests inject a stub instead of launching a file manager; a .cmd launcher (code.cmd) is resolved like the agent CLIs
  const openSpawner = opts.openSpawner || ((command, args, o) => {
    const { file, args: pre } = resolveCommand(command);
    return spawnProcess(file, [...pre, ...args], o);
  });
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

  function workflowDirectory(raw) {
    if (typeof raw !== 'string' || !path.isAbsolute(raw) || /^[\\/]{2}/u.test(raw)) {
      fail(400, 'Укажите абсолютный локальный путь рабочей папки');
    }
    try {
      const cwd = fs.realpathSync.native(raw);
      if (fs.statSync(cwd).isDirectory()) return cwd;
    } catch { /* report the same error for unavailable directories */ }
    fail(400, 'Рабочая папка недоступна');
  }

  /** A registered workspace or one of its worktrees (the only folders /api/open and worktree meta accept). */
  async function registeredFolder(p) {
    for (const ws of db.workspaces) {
      if (samePath(ws.path, p)) return ws;
      if (ws.isGit && (await git.worktrees(ws.path).catch(() => [])).some((w) => samePath(w.path, p))) return ws;
    }
    return null;
  }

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

  // ---- routes ----
  const routes = [];
  const routePatterns = new Set();
  const route = (method, pattern, handler) => {
    const key = method + ' ' + pattern.replace(/:\w+/g, ':param');
    if (routePatterns.has(key)) throw new Error('Duplicate route: ' + key);
    routePatterns.add(key);
    routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler, title: JOB_TITLES[`${method} ${pattern}`] || `${method} ${pattern}` });
  };

  const getWs = (id) => db.workspaces.find((w) => w.id === id) || fail(404, `рабочая папка ${id} не найдена`);
  const emitWorkspaces = () => {
    store.save();
    bus.send({ t: 'workspaces', workspaces: db.workspaces });
  };
  const cwdOf = (q) => check(q, { cwd: 'string' }).cwd;
  function refreshBranch(cwd, branch) {
    for (const s of db.sessions) if (samePath(s.cwd, cwd) && s.branch !== branch) sessions.update(s.id, { branch });
  }

  runtimeControl.register(route);
  route('GET', '/api/diagnostics', () => diagnostics({ config, db, mcp, demo: opts.demo, connectionKeyFor: agentConnectionKey }));
  route('GET', '/api/state', () => ({
    cursor: bus.cursor,
    defaultProjectsDir: defaultProjectsDir(),
    executionBudget: sessions.executionStats(),
    tasks: db.tasks,
    workspaces: db.workspaces,
    sessions: db.sessions.map((s) => sessions.view(s)),
    notifications: db.notifications,
    agents: Object.entries(config.agents).map(([id, a]) => {
      return {
        id, label: a.label || id, launcher: a.launcher, approvalModes: a.approvalModes || [], approvalMode: a.approvalMode || null, enabled: a.enabled !== false,
        models: catalog.merged(id), model: a.model ?? null, catalogRevision: catalog.info(id).revision,
        // what a chat on «по умолчанию» runs (grade → configured model → the one the CLI calls current)
        defaultModel: catalog.running(id, null),
        // slash commands of the CLI (gigacode defaults; VERIFY, GIGACODE-FACTS q.15): «Сжать контекст» / breakdown (unused yet)
        compressCommand: a.compressCommand ?? launchers[a.launcher]?.defaults.compressCommand ?? null,
        contextCommand: a.contextCommand ?? launchers[a.launcher]?.defaults.contextCommand ?? null,
      };
    }),
    defaultAgent: config.agents[config.defaultAgent] && config.agents[config.defaultAgent].enabled !== false
      ? config.defaultAgent
      : Object.keys(config.agents).find((id) => config.agents[id].enabled !== false) ?? null,
    shell: { command: config.shell.command },
    features: FEATURES,
    recentFolders: db.prefs?.recentFolders || [],
    demo: !!opts.demo,
    version: appVersion(),
    integrations: { tasks: !!config.integrations.tasks?.enabled, pr: prEnabled(config, mcp), ...syncStatus() },
  }));
  route('GET', '/api/settings', () => settingsView());
  route('GET', '/api/recovery', () => sessions.recoveryList());
  route('POST', '/api/recovery/resume', ({ body }) => sessions.recoveryResume(body.sessionIds, check(body, { message: 'string?' }).message));
  route('POST', '/api/recovery/confirm', ({ req, body }) => {
    if (callerId(req) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) fail(403, 'Подтвердить сверку может только локальный пользователь');
    const { sessionId, revision, confirmed } = check(body, { sessionId: 'string', revision: 'string', confirmed: 'boolean' });
    if (confirmed !== true) fail(400, 'Подтвердите проверку результата');
    return sessions.confirmReconciliation(sessionId, revision);
  });
  route('POST', '/api/recovery/dismiss', ({ body }) => sessions.recoveryDismiss(body.sessionIds, body.acknowledgeUnknown === true));
  route('GET', '/api/sessions/:id/mcp-discovery', ({ params, query }) =>
    orch.sessionFacilities(sessions.get(params.id), query.nodeId));
  route('GET', '/api/agents/:id/info', ({ params, query }) => agentInfo(params.id, query.discover === '1'));
  route('POST', '/api/agents/:id/connection', ({ params, body }) => checkAgentConnection(params.id, body));
  route('GET', '/api/agents/:id/workflow-tools', ({ params, query }) => {
    const agentCfg = Object.hasOwn(config.agents, params.id) && config.agents[params.id];
    if (!agentCfg) fail(404, 'Агент не найден');
    let cwd;
    let projectDirs;
    let activeSession;
    let scopeLabel = 'Настройки агента и пользователя';
    const extensions = query.extensions === '1';
    if (extensions && [query.sessionId, query.workspaceId, query.cwd].filter((value) => value !== undefined).length > 1) {
      fail(400, 'Укажите одну область каталога');
    }
    if (query.sessionId !== undefined) {
      const session = sessions.get(query.sessionId);
      if (session.agent === params.id) activeSession = session;
      else if (extensions) fail(400, 'Агент каталога не совпадает с агентом чата');
      cwd = workflowDirectory(session.cwd);
      const workspace = db.workspaces.find((w) => w.id === session.workspaceId);
      projectDirs = [session.worktreePath || workspace?.path].filter(Boolean);
      scopeLabel = (workspace && samePath(cwd, physicalPath(workspace.path)) && workspace.name) || path.basename(cwd) || cwd;
    } else if (query.cwd !== undefined) {
      cwd = workflowDirectory(query.cwd);
      const workspace = db.workspaces.find((w) => samePath(physicalPath(w.path), cwd));
      if (!workspace) {
        const tree = git.localWorktree(cwd);
        const registered = tree?.linked && samePath(tree.root, cwd) && db.workspaces.some((w) => {
          if (!w.isGit) return false;
          const repo = git.localWorktree(w.path);
          return repo && !repo.linked && samePath(repo.root, physicalPath(w.path)) && samePath(repo.commonDir, tree.commonDir);
        });
        if (!registered) fail(400, 'Укажите зарегистрированную папку или её рабочее дерево');
      }
      projectDirs = [cwd];
      scopeLabel = workspace?.name || path.basename(cwd) || cwd;
    } else if (query.workspaceId !== undefined) {
      const workspace = getWs(query.workspaceId);
      cwd = workflowDirectory(workspace.path);
      projectDirs = [cwd];
      scopeLabel = workspace.name || path.basename(cwd) || cwd;
    }
    const tools = discoverSddWorkflows({ cwd, agentCfg, projectDirs, includeCatalog: extensions || query.catalog === '1' });
    if (extensions) return { ...tools, scopeLabel, extensions: extensionCatalog({ config, mcp, agentId: params.id, agentCfg,
      session: activeSession, cwd, projectDirs: projectDirs ?? [],
      workspaceId: query.workspaceId ?? (cwd && db.workspaces.find((w) => samePath(physicalPath(w.path), cwd))?.id), tools }) };
    const facilities = query.catalog === '1' && activeSession
      ? launchers[agentCfg.launcher]?.facilities?.({ agentCfg, session: activeSession }) : null;
    return { ...tools, scopeLabel, ...(facilities ? { facilities } : {}) };
  });
  route('POST', '/api/agents/:id/commands/install', ({ params, body }) => installShipped(params.id, 'commands', check(body, { name: 'string', force: 'boolean?' }).name, body.force));
  route('POST', '/api/agents/:id/skills/install', ({ params, body }) => installShipped(params.id, 'skills', body.name || 'harness-orchestration', check(body, { force: 'boolean?' }).force));
  // «Проверить снова»: the next turn tries the sandbox again
  route('POST', '/api/agents/:id/sandbox/recheck', ({ params }) => {
    if (!config.agents[params.id]) fail(404, `агент ${params.id} не найден`);
    if (db.agentMeta?.[params.id]) delete db.agentMeta[params.id].sandboxBroken;
    store.save();
    return { sandboxBroken: null };
  });
  route('POST', '/api/agents/:id/models/refresh', async ({ params }) => {
    if (!config.agents[params.id]) fail(404, `агент ${params.id} не найден`);
    if (!config.agents[params.id].modelsDiscovery?.prompt) fail(400, `не настроен agents.${params.id}.modelsDiscovery.prompt`);
    jobStep('Опрос каталога моделей');
    const c = await catalog.discover(params.id);
    return { models: catalog.merged(params.id), catalog: catalog.info(params.id), defaultModel: catalog.running(params.id, null),
      at: c?.at ?? null, ...(c?.error ? { error: c.error, timedOut: !!c.timedOut } : {}) };
  });
  route('PUT', '/api/settings', ({ body }) => saveSettings(body));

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
  const physicalPath = (p) => {
    try { return fs.realpathSync.native(p); } catch { return p; }
  };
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

  // tasks
  route('POST', '/api/tasks/sync', ({ query }) => {
    if (query.ifStale === '1' && !syncing && !tasksProblem && Date.now() - (db.prefs?.tasksCheckedAt || 0) < 60_000) {
      return { imported: 0, updated: 0 };
    }
    return runSync();
  });
  route('POST', '/api/tasks/import', ({ body }) => importIssue({ config, mcp, tasks, ref: check(body, { ref: 'string' }).ref }));
  route('POST', '/api/tasks', ({ body }) => {
    if (body.status === 'done' && managedDelivery(body)) fail(409, 'Сначала проверьте целевые ветки');
    return tasks.create(pick(body, ['title', 'description', 'status', 'priority', 'deps', 'labels', 'workspaceId', 'parentId', 'targets']));
  });
  // a human editing the status pins the column: tracker sync no longer moves the card
  route('PATCH', '/api/tasks/:id', async ({ params, body }) => {
    const task = tasks.get(params.id);
    if (managedDelivery(task) && ['ports', 'assigneeSessionId', 'worktrees', 'checks', 'review', 'agentState'].some((key) => key in body)) {
      fail(403, 'Доказательства приёмки обновляет Harness');
    }
    if (body.status === 'done' && (managedDelivery(task) || managedDelivery({ ...task, ...body }))) {
      if ('targets' in body || 'workspaceId' in body || 'branch' in body) fail(409, 'Сначала сохраните выбор проекта и целей');
      await orch.delivery.canMarkDone(task);
    }
    if (Array.isArray(body.worktrees)) body.worktrees = body.worktrees.map(row => ({ ...row, confirmedByUser: true }));
    return tasks.update(params.id, 'status' in body ? { ...body, statusManual: true } : body);
  });
  route('DELETE', '/api/tasks/:id', ({ params }) => tasks.remove(params.id));
  route('POST', '/api/tasks/:id/move', async ({ params, body }) => {
    check(body, { status: 'string', beforeId: 'string?' });
    if (body.status === 'done' && managedDelivery(tasks.get(params.id))) await orch.delivery.canMarkDone(tasks.get(params.id));
    const before = tasks.get(params.id).status;
    const task = tasks.move(params.id, body.status, body.beforeId || null);
    if (config.board?.moveSyncsTracker && before !== task.status && tracksTracker(task)) {
      trackerWrite(task, `синхронизация в «${task.status}»`, () => syncColumn({ config, mcp, tasks, task, status: task.status })); // background: the card is already moved
    }
    return task;
  });
  route('POST', '/api/tasks/:id/assign', ({ params, body }) => {
    check(body, { agent: 'string?', workspaceId: 'string?', cwd: 'string?', worktree: 'string?', sessionId: 'string?' });
    return orch.assign(params.id, body);
  });
  /**
   * «Передать агенту»: one input. A tracker key/link (and a working tracker) → that task, started at the projects root
   * (jumped when its worker already runs); anything else → a chat at the projects root with freePromptTemplate.
   */
  // ---- release references in what the user writes («релиз 54», «1.54.1», «rel154», «только в релиз 54») ----
  const gitRepos = (ws) => (ws && !ws.kind ? [ws] : db.workspaces).filter((w) => w.isGit && !w.kind);
  // the «＋ релиз» picker: release branches of a workspace (or of every repo), newest first
  route('GET', '/api/releases', ({ query }) => {
    const limit = query.limit === undefined ? 10 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail(400, 'limit: целое число 1..100');
    return listReleases(gitRepos(query.workspaceId ? getWs(query.workspaceId) : null), limit);
  });
  route('GET', '/api/releases/resolve', async ({ query }) => {
    const ws = query.workspaceId ? getWs(query.workspaceId) : null;
    if (query.preview === '1') {
      const text = query.text || '';
      const ref = exactTaskIntent(text, config.integrations.tasks?.urlTemplate, existingTask, true);
      const task = query.taskId ? tasks.get(query.taskId) : existingTask(ref?.ref);
      const { refs, targets, base, publishTargets, releaseWarning, choices, name } = await planReleases(
        ref ? ref.notes : text, '', task, null, ws?.id ?? task?.workspaceId, { directive: query.directive === '1' || !!ref });
      return { refs, targets, base, publishTargets, releaseWarning, choices, repository: name };
    }
    return resolveReleases(query.text || '', gitRepos(ws));
  });
  const releaseBase = (task, workspaceId) => !task?.targetsAuto && task?.targets?.[0] || projectSettings.baseFor(workspaceId);
  const targetNotes = (notes, plan) => [notes, releasePlanLine(plan)].filter(Boolean).join('\n\n');
  async function planReleases(text, notes, task, explicit = null, workspaceId = task?.workspaceId, { directive = false } = {}) {
    const owner = releaseContextReply(text) && task?.assigneeSessionId && sessions.find(task.assigneeSessionId);
    const prior = owner && latestReleaseUser(owner);
    const previous = trustedReleaseUser(owner, prior) ? releaseUserText(prior) : undefined;
    const request = targetRequest(text, { explicit, directive, previousText: previous });
    const ws = workspaceId ? getWs(workspaceId) : null;
    const bound = task?.workspaceId ? getWs(task.workspaceId) : null;
    const base = releaseBase(task, (ws?.kind ? null : ws?.id) ?? bound?.id);
    if (!request || !explicit && !request.refs.length && !request.transfer && !request.needsBase && (!task || task.targetsAuto) ||
        request.contextual && (task?.targetsAuto || task?.targets?.length !== 2)) return { notes, base, refs: [], targets: null };

    const repoName = /(?:^|[^\p{L}\p{N}_])(?:репозитор(?:ий|ия|ии|ию)|repo(?:sitory)?|project|проект(?:е|а)?)\s*[:=]?\s*(?:[`"«]([^`"»]+)[`"»]|([\p{L}\p{N}_.-]+))/iu.exec(text);
    const namedRepo = (repoName?.[1] ?? repoName?.[2])?.replace(/\.$/, '');
    const lockedBase = task?.branch || task?.worktrees?.length ? task.targets[0] : null;
    const scoped = lockedBase && bound ? bound : ws && !ws.kind ? ws : bound;
    const repos = gitRepos(scoped).filter((r) => !namedRepo || r.name === namedRepo || r.id === namedRepo);
    const rows = await Promise.all(repos.map(async (repo) => {
      const base = releaseBase(task, repo.id);
      const plan = await resolveTargetPlan(request, repo, { base, previous: task?.targetsAuto ? [] : task?.targets,
        priorPrs: task?.publishTargets, priorExclusions: task?.publishExclusions, lockedBase });
      return { ...plan, base, workspaceId: repo.id, name: repo.name };
    }));
    const valid = rows.filter((row) => row.targets?.length && (!lockedBase || lockedBase === row.targets[0]));
    if (valid.length === 1) return { ...valid[0], notes: targetNotes(notes, valid[0]) };

    const refs = rows.length === 1 ? rows[0].refs : request.refs.map((ref) => ({ phrase: ref.phrase, branch: null,
      candidates: [...new Set(rows.flatMap((row) => row.refs.filter((r) => r.phrase === ref.phrase).flatMap((r) => r.candidates)))] }));
    const choices = valid.slice(0, 6).map((row) => {
      const label = valid.filter((other) => row.name === other.name).length > 1 ? `${row.name} (${row.workspaceId})` : row.name;
      return { label: `${label} · ${row.targets.join(' → ')}`, workspaceId: row.workspaceId, targets: row.targets, publishTargets: row.publishTargets };
    });
    const alternatives = [...new Set(refs.flatMap((ref) => ref.candidates))];
    const releaseWarning = lockedBase && rows.some((row) => row.targets?.[0] !== lockedBase && row.targets?.length)
      ? `Рабочее дерево задачи основано на ${lockedBase}. Какие целевые ветки использовать, начиная с ${lockedBase}?`
      : choices.length ? 'В каком репозитории выполнить работу и перенос?' :
        `Какой репозиторий и какие существующие ветки использовать${alternatives.length ? ` (${alternatives.join(', ')})` : ''}? Формат ответа: \`репозиторий: основная, перенос\`.`;
    const withdrawTargets = [...new Set(rows.flatMap((row) => row.withdrawTargets))];
    const publishExclusions = rows.length === 1 ? rows[0].publishExclusions : undefined;
    return { notes, base, refs, targets: null, releaseWarning, choices, withdrawTargets, publishExclusions };
  }
  const targetsOf = (v) => {
    if (v == null) return null;
    if (!Array.isArray(v) || !v.length || v.some((b) => typeof b !== 'string' || !b.trim())) fail(400, 'targets: непустой массив веток');
    return v.map((b) => b.trim());
  };

  const releaseOptions = (opts) => pick(opts, ['agent', 'approvalMode', 'model', 'includeDirs', 'title']);
  const releasePatch = (plan) => ({ targets: plan.targets, workspaceId: plan.workspaceId,
    ...(plan.publishTargets !== undefined ? { publishTargets: plan.publishTargets } : {}),
    ...(plan.publishExclusions !== undefined ? { publishExclusions: plan.publishExclusions } : {}) });
  const latestReleaseUser = (session) => sessions.messages(session.id).findLast((m) => m.kind === 'user' && m.from === 'user' && !m.answerTo);
  const releaseUserText = (source) => outsideClipboard(source.requestText ?? source.displayText ?? source.text).trim();
  function trustedReleaseUser(session, source) {
    if (!source?.queueId) return false;
    if (!source.clientMessageId) return typeof source.requestText === 'string';
    const receipt = sessions.readDelivery(session.id, source.clientMessageId)?.receipt;
    return receipt?.id === source.queueId && receipt.state !== 'cancelled';
  }
  const releaseProposalLocks = new Set();
  const sameReleaseValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const sameReleaseArgs = (a, b) => sameReleaseValue(Object.entries(a).sort(), Object.entries(b).sort());
  const releaseProposalRevision = (task, actor) => task?.updatedAt ?? actor.turnCount;

  function releaseProposalSource(args, actor) {
    const task = args.task_id ? tasks.get(args.task_id) : null;
    const root = actor?.atRoot && routing.rootFor(actor.cwd, actor.workspaceId);
    const repo = getWs(args.workspace_id);
    if (!actor || actor.archived || actor.virtual || actor.continuedTo || actor.investigationOnly || actor.readOnly && !root || actor.approvalMode === 'plan' ||
        (actor.taskId ?? null) !== (task?.id ?? null) || task && (task.assigneeSessionId !== actor.id || task.workspaceId !== args.workspace_id) ||
        !repo.isGit || (root ? task || !args.work_run_id || !insidePath(root.path, repo.path) : actor.workspaceId !== args.workspace_id) ||
        !task && (actor.parentId || args.operation !== 'implement') ||
        (actor.routingId ?? null) !== (args.work_run_id ?? null)) fail(403, 'Предложение вне текущей задачи, WorkRun или репозитория');
    if (args.work_run_id) {
      const run = routing.inspect(args.work_run_id);
      if (!run || run.state !== 'ready' || run.strategy === 'direct' || (run.taskId ?? null) !== (task?.id ?? null) ||
          run.workspaceIds?.length && !run.workspaceIds.includes(args.workspace_id)) fail(403, 'WorkRun не подтвердил задачу и репозиторий');
    }
    const source = latestReleaseUser(actor);
    if (!source || source.turn !== actor.turnCount || source.id !== args.source_message_id || !trustedReleaseUser(actor, source) ||
        actor.queue?.some((item) => item.from === 'user' && item.id !== source.queueId)) fail(409, 'Нужен последний реальный user message ID текущего чата');
    return { task, source, text: releaseUserText(source) };
  }

  async function releaseProposalHeads(task, actor, args, targets) {
    const ws = getWs(args.workspace_id);
    const cwd = actor.atRoot ? ws.path : actor.cwd;
    const [registered, worktree, head, branch, list] = await Promise.all([
      gitIdentity(ws.path), gitIdentity(cwd), git.resolveCommit(cwd, 'HEAD'), git.currentBranch(cwd), git.worktrees(ws.path),
    ]);
    if (!head || head !== args.expected_head || worktree.repo !== registered.repo ||
        task && (worktree.tree === registered.tree || branch !== task.branch) ||
        !list.some((tree) => samePath(tree.path, worktree.tree) && tree.branch === branch)) fail(409, 'Исходный HEAD или рабочее дерево изменились');
    const heads = await targetBranchHeads(ws.path);
    return targets.map((target) => {
      const local = 'refs/heads/' + target;
      const ref = heads.has(local) ? local : 'refs/remotes/origin/' + target;
      const sha = heads.get(ref);
      if (!sha) fail(422, `Не найдена точная ветка ${target}`);
      return [target, ref, sha];
    });
  }

  async function applyReleaseProposal(actor, task, proposal) {
    if (!task) {
      const { text } = releaseProposalSource(proposal.args, actor);
      const created = proposal.createdTaskId ? tasks.get(proposal.createdTaskId) : tasks.create({
        title: titleFrom(text) || 'Задача', description: text, ...releasePatch(proposal.plan),
      }, 'harness');
      sessions.update(actor.id, { releaseProposal: { ...proposal, createdTaskId: created.id } });
      store.flush();
      const { session } = await startReleaseTask(proposal.plan, text, '', { ...actor, model: undefined }, { task: created });
      const result = { status: 'applied', taskId: created.id, sessionId: session.id, targets: created.targets, publishTargets: created.publishTargets ?? [] };
      sessions.update(actor.id, { continuedTo: session.id, releaseProposal: { ...proposal, state: 'applied', result } });
      store.flush();
      return result;
    }
    const fields = releasePatch(proposal.plan);
    if (!sameReleaseValue(task.targets, fields.targets) || !sameReleaseValue(task.publishTargets ?? [], fields.publishTargets ?? []) ||
        fields.publishExclusions && !sameReleaseValue(task.publishExclusions ?? [], fields.publishExclusions)) {
      tasks.update(task.id, fields, 'harness');
    }
    const result = { status: 'applied', targets: task.targets, publishTargets: task.publishTargets ?? [], updateTargets: proposal.plan.updateTargets ?? [] };
    sessions.update(actor.id, { releaseProposal: { ...proposal, state: 'applied', result, revision: task.updatedAt } });
    store.flush();
    if (proposal.args.operation === 'port') {
      result.delivery = await resumeReleaseDelivery(task, actor, proposal.plan);
      sessions.update(actor.id, { releaseProposal: { ...actor.releaseProposal, result, revision: task.updatedAt } });
      store.flush();
    }
    return result;
  }

  async function proposeReleaseTargets(args, actor) {
    const { task, text } = releaseProposalSource(args, actor);
    const lock = task?.id ?? actor.id;
    if (releaseProposalLocks.has(lock)) fail(409, 'Предложение по целям уже проверяется');
    releaseProposalLocks.add(lock);
    try {
      const previous = actor.releaseProposal;
      if (previous?.args.source_message_id === args.source_message_id && !sameReleaseArgs(previous.args, args)) fail(409, 'Для этого сообщения уже принято другое предложение');
      if (releaseProposalRevision(task, actor) !== (previous?.args.source_message_id === args.source_message_id ? previous.revision : args.expected_revision)) fail(409, 'Ревизия задачи изменилась');
      if (blocksReleaseAuthority(text)) return { status: 'not_authorized' };
      const primary = args.primary ?? task?.targets[0] ?? projectSettings.baseFor(args.workspace_id);
      const currentTargets = task?.targets ?? [];
      const remove = new Set(args.remove ?? []);
      const targets = [...new Set([primary, ...currentTargets.filter((target) => !remove.has(target)), ...(args.add ?? [])])];
      const requested = [...new Set(args.publish ?? [])];
      if (task && primary !== task.targets[0] || remove.has(primary)) fail(409, 'Основная ветка существующего рабочего дерева зафиксирована');
      if (targets.length > 16 || requested.some((target) => !targets.includes(target)) || [...remove].some((target) => !currentTargets.includes(target)) ||
          !task && args.publication === 'update-only' ||
          args.publication === 'prepare' && requested.length || args.publication !== 'prepare' && !requested.length ||
          [...targets, ...remove].some((target) => !target || target !== target.trim() || /^(?:refs\/|origin\/)/u.test(target))) fail(400, 'Укажите точные имена веток и область PR');
      const heads = await releaseProposalHeads(task, actor, args, [...new Set([...targets, ...remove])]);
      const request = targetRequest(text);
      const direct = request && await resolveTargetPlan(request, getWs(args.workspace_id), { base: primary, previous: currentTargets, priorExclusions: task?.publishExclusions });
      if (releaseProposalRevision(releaseProposalSource(args, actor).task, actor) !== (previous?.args.source_message_id === args.source_message_id ? previous.revision : args.expected_revision)) fail(409, 'Ревизия задачи изменилась');
      if (previous?.args.source_message_id === args.source_message_id) {
        if (!sameReleaseValue(previous.heads, heads)) fail(409, 'Git refs предложения изменились');
        return previous.result;
      }
      const targetMatch = sameReleaseValue(currentTargets, targets) || sameReleaseValue(direct?.targets, targets);
      const granted = args.publication === 'prepare' || requested.every((target) =>
        (args.publication === 'create' ? direct?.publishTargets : direct?.updateTargets)?.includes(target));
      const publishTargets = targets.filter((target) => task?.publishTargets?.includes(target) || args.publication === 'create' && requested.includes(target));
      const plan = { targets, workspaceId: args.workspace_id, publishTargets, updateTargets: args.publication === 'update-only' ? requested : [],
        publishExclusions: args.publication === 'create' ? task?.publishExclusions?.filter((target) => !requested.includes(target)) : undefined };
      const proposal = { args, plan, heads, revision: releaseProposalRevision(task, actor) };
      const localAdjustment = task && !task.targetsAuto && args.publication === 'prepare' &&
        targets.every((target) => currentTargets.includes(target)) && authorizesLocalTargetAdjustment(text);
      if (task && (localAdjustment || targetMatch && granted && direct?.operation && (args.operation === 'port' || direct.operation === 'implement'))) {
        return await applyReleaseProposal(actor, task, proposal);
      }
      if (previous?.state === 'pending') sessions.expireQuestion(actor.id, previous.questionId, 'superseded');
      const action = { prepare: 'Подготовить цели', create: 'Создать PR', 'update-only': 'Обновить существующие PR' }[args.publication];
      const verb = args.operation === 'port' ? 'Перенести готовые изменения' : 'Внести новую правку';
      const prompt = `${verb} в ${getWs(args.workspace_id).name} по плану ${targets.join(' → ')}? ${action}${requested.length ? ` в ${requested.join(', ')}` : ''}.`;
      const q = sessions.openQuestion(actor.id, prompt, [{ label: 'Подтвердить план', value: 'confirm-targets' }], { source: 'routing', optional: true });
      const result = { status: 'needs_confirmation', questionId: q.id };
      sessions.update(actor.id, { releaseProposal: { ...proposal, state: 'pending', questionId: q.id, turn: q.turn, result } });
      store.flush();
      return result;
    } finally { releaseProposalLocks.delete(lock); }
  }

  async function answerReleaseProposal(actor, answer) {
    const proposal = actor.releaseProposal;
    if (!proposal || proposal.questionId !== answer.questionId || proposal.turn !== answer.expectedTurn) fail(409, 'Вопрос о целях изменился');
    if (proposal.state !== 'pending') return proposal.result;
    if (answer.skip) {
      sessions.expireQuestion(actor.id, proposal.questionId, 'skipped');
      sessions.update(actor.id, { releaseProposal: { ...proposal, state: 'skipped', result: { status: 'skipped' } } });
      store.flush();
      return { status: 'skipped' };
    }
    if (!['confirm-targets', 'Подтвердить план'].includes(answer.answer)) fail(422, 'Выберите подтверждение плана или пропустите вопрос');
    const { task } = releaseProposalSource(proposal.args, actor);
    const lock = task?.id ?? actor.id;
    if (releaseProposalRevision(task, actor) !== proposal.revision || releaseProposalLocks.has(lock)) fail(409, 'Ревизия задачи изменилась');
    releaseProposalLocks.add(lock);
    try {
      const heads = await releaseProposalHeads(task, actor, proposal.args, proposal.heads.map(([target]) => target));
      if (!sameReleaseValue(heads, proposal.heads) || releaseProposalRevision(task, actor) !== proposal.revision) fail(409, 'Git refs или ревизия задачи изменились');
      releaseProposalSource(proposal.args, actor);
      const result = await applyReleaseProposal(actor, task, proposal);
      sessions.completeRouteQuestion(actor.id, proposal.questionId, answer.answer);
      return result;
    } finally { releaseProposalLocks.delete(lock); }
  }

  async function resumeReleaseDelivery(task, actor, plan = {}) {
    const run = db.targetDeliveries?.[task.id];
    if (!run || run.owner !== actor.id || run.sourceChanged || run.sourceRepair || !run.sources.length || run.targets[0] !== task.targets[0]) return 'awaiting_evidence';
    const old = JSON.parse(run.selection);
    if (old[0] !== task.workspaceId || old[1] !== task.branch || old[4] !== task.description || old[5] !== (task.sourceSnapshot?.digest ?? null)) return 'awaiting_evidence';
    try {
      if (plan.updateTargets?.length) {
        await orch.delivery.updateExisting(task, plan.updateTargets);
        return 'existing_updated';
      }
      const evidence = await Promise.all(run.sources.map(async (source) => {
        const current = await candidateEvidence(source.cwd, config.git.excludeFromCommit);
        if (current.head !== source.head || current.fingerprint !== source.evidence) fail(409, 'Проверенный исходный снимок изменился');
        return { ...current, workspaceId: source.workspaceId };
      }));
      await orch.delivery.start(task, actor, evidence, run.completion);
      return 'scheduled';
    } catch (error) {
      sessions.note(actor.id, `Перенос готовых изменений ожидает проверки: ${error.message}`);
      return 'awaiting_evidence';
    }
  }

  async function askRelease(where, pending, plan, current) {
    const task = pending.taskId && tasks.get(pending.taskId);
    if (task && plan.withdrawTargets?.length) {
      tasks.update(task.id, { publishTargets: (task.publishTargets ?? []).filter((target) => !plan.withdrawTargets.includes(target)),
        ...(plan.publishExclusions ? { publishExclusions: plan.publishExclusions } : {}) }, 'harness');
    }
    const s = current || await sessions.create({ ...releaseOptions(pending.body), userModelOverride: pending.body.model, kind: 'chat', cwd: where.path, workspaceId: where.id,
      title: titleFrom(pending.text), deferSetup: true });
    if (s.releaseIntake) return { session: s, releaseWarning: plan.releaseWarning };
    const msg = sessions.openQuestion(s.id, plan.releaseWarning, plan.choices.map(({ label }) => ({ label })), { source: 'routing', optional: true });
    sessions.update(s.id, { releaseIntake: { ...pending, whereId: where.id, questionId: msg.id, turn: msg.turn, choices: plan.choices } });
    store.flush();
    return { session: sessions.view(s), releaseWarning: plan.releaseWarning };
  }

  async function startReleaseTask(plan, input, notes, opts, { task, initial } = {}) {
    if (initial?.cancelled()) fail(409, 'Передача задачи отменена');
    task = task ? tasks.update(task.id, releasePatch(plan), 'harness') : tasks.create({
      title: titleFrom(input) || 'Задача', description: input, ...releasePatch(plan),
    }, 'harness');
    const owner = task.assigneeSessionId && sessions.find(task.assigneeSessionId);
    if (owner && ['port', 'publish', 'update'].includes(plan.operation) && orch.delivery.hasRun(task)) {
      if (initial) initial.send(owner, undefined, true);
      else sessions.recordUserRequest(owner.id, { text: input });
      const delivery = plan.operation === 'update' && !plan.updateTargets?.length ? 'awaiting_existing_scope' : await resumeReleaseDelivery(task, owner, plan);
      sessions.note(owner.id, delivery === 'awaiting_evidence' ? 'План сохранён. Нужна актуальная проверка исходных изменений или существующего PR.' : targetNotes(notes, plan));
      return { session: owner, task: tasks.get(task.id), delivery };
    }
    const s = await orch.start(task.id, { ...releaseOptions(opts), workspaceId: plan.workspaceId, notes: targetNotes(notes, plan), initial,
      nativeStart: !fullTaskCommand(input) });
    if (!s.jumped) await trackerOnStart(tasks.get(task.id));
    else if (initial) initial.send(s, [input, targetNotes(notes, plan)].filter(Boolean).join('\n\n'));
    else if (!fullTaskCommand(input)) sessions.deliver(s.id, { from: 'user', text: input, executionText: [input, targetNotes(notes, plan)].filter(Boolean).join('\n\n') });
    return { session: s, task: tasks.get(task.id) };
  }

  const workScope = (body) => {
    const scope = pick(check(body, { workRunId: 'string?', taskId: 'string?', sessionId: 'string?', workspaceIds: 'array?', worktree: 'string?' }),
      ['workRunId', 'taskId', 'sessionId', 'workspaceIds', 'worktree']);
    if (scope.workspaceIds && (scope.workspaceIds.length > 16 || scope.workspaceIds.some((id) => typeof id !== 'string'))) fail(400, 'workspaceIds: нужен список ID репозиториев');
    return scope;
  };
  function releaseScopeTask(text, scope, session) {
    const mentioned = /^(?:продолжи(?:ть)?\s+(?:(?:работу\s+над\s+)?задач[уе]й?|работу)|(?:continue|resume)\s+(?:the\s+)?(?:task|work))\s+([A-Z][A-Z0-9_]*-\d+)(?![\w-])/iu.exec(text.trim());
    return existingTask(session?.taskId ?? scope?.taskId)
      ?? existingTask(scope?.sessionId ? sessions.find(scope.sessionId)?.taskId : null)
      ?? existingTask(scope?.workRunId ? routing.inspect(scope.workRunId)?.taskId : null)
      ?? existingTask(mentioned?.[1].toUpperCase());
  }
  route('GET', '/api/work-runs/:id', ({ params }) => routing.inspect(params.id) ?? fail(404, 'WorkRun не найден'));
  async function handoff({ body, initial, confirmed }) {
    check(body, { input: 'string', notes: 'string?', agent: 'string?', approvalMode: 'string?', model: 'string?', targets: 'array?', dryRun: 'boolean?', workspaceId: 'string?' });
    notGarbled(body.input, body.notes);
    const explicit = targetsOf(body.targets); // the UI's chips override what the text says
    const input = body.input.trim() || fail(400, 'нужен текст или ссылка на задачу');
    if ('taskIds' in body) {
      const ids = body.taskIds;
      if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !/^T-\d+$/.test(id)) ||
          new Set(ids).size !== ids.length) fail(400, 'Нужны уникальные локальные ID карточек');
      const scope = workScope(body);
      if (initial || explicit?.length || body.dryRun || scope.workRunId || scope.sessionId || scope.taskId || scope.worktree) fail(400, 'Несовместимые параметры групповой передачи');
      const selected = ids.map(id => tasks.get(id));
      const requested = body.workspaceId && (db.workspaces.find(w => w.id === body.workspaceId) || fail(404, 'Проект не найден'));
      const workspaces = new Set(db.workspaces.filter(w => w.isGit && !w.kind && (!scope.workspaceIds?.length || scope.workspaceIds.includes(w.id)) &&
        (!requested || requested.kind === 'root' || requested.id === w.id)).map(w => w.id));
      if (selected.some(task => task.hidden || !workspaces.has(task.workspaceId))) fail(409, 'Каждой карточке нужен доступный Git-репозиторий в выбранной области');
      const where = requested || db.workspaces.find(w => w.kind === 'root') || db.workspaces.find(w => selected.some(task => task.workspaceId === w.id));
      return { ...(await routing.open(where, [body.input, body.notes].filter(Boolean).join('\n\n'),
        { ...pick(body, ['agent', 'model', 'approvalMode']), userRequest: true },
        { taskIds: ids, workspaceIds: [...new Set(selected.map(t => t.workspaceId))] })), task: null };
    }
    // where the agent starts: the projects folder; without one, the project picked (or the only one) — not everyone keeps
    // all projects in one folder
    const repos = db.workspaces.filter((w) => !w.kind);
    const root = (body.workspaceId && (db.workspaces.find((w) => w.id === body.workspaceId) || fail(404, `проект ${body.workspaceId} не найден`)))
      || db.workspaces.find((w) => w.kind === 'root') || (repos.length === 1 ? repos[0] : null)
      || fail(400, repos.length ? 'Выберите проект, в котором работать агенту' : 'Откройте проект или укажите папку с проектами');
    const atRoot = root.kind === 'root';
    const location = atRoot ? 'root' : 'repo';
    const agent = body.agent || config.defaultAgent;
    const agentCfg = config.agents[agent] || fail(400, `неизвестный агент «${agent}»`);
    const original = [body.input, body.notes].filter((value) => value?.trim()).join('\n\n');
    const prepared = initial ? null : prepareTextWorkflow({ config, opts: body, text: input, cwd: root.path,
      root: atRoot ? root : null, workspaces: db.workspaces });
    const taskRequest = initial?.target || (prepared?.workflow.intent !== 'draft-sdd' && exactTaskIntent(input, config.integrations.tasks?.urlTemplate, existingTask, true));
    const ref = taskRequest?.ref;
    const preserveOriginal = !ref && (workControlIntent(input) === 'status' || turnBriefIntent(input) === 'remaining');
    const known = ref && (existingTask(ref) || existingTask(ref.match(/[A-Z][A-Z0-9_]*-\d+/)?.[0]));
    const readLink = !ref && /https?:\/\//i.test(input);
    const notes = [taskRequest?.notes, body.notes?.trim()].filter(Boolean).join(' ');
    const relText = `${input} ${body.notes || ''}`;
    const releaseScope = workScope(body);
    const scope = atRoot ? releaseScope : {};
    const scopedTask = releaseScopeTask(relText, releaseScope);
    const preliminary = prepared?.workflow.intent === 'draft-sdd' ? null : confirmed ?? await planReleases(
      fullTaskCommand(input) ? notes : relText, ref ? notes : body.notes?.trim() || '', known ?? scopedTask, explicit,
      atRoot ? known?.workspaceId ?? scopedTask?.workspaceId ?? (scope.workspaceIds?.length === 1 ? scope.workspaceIds[0] : null) : root.id,
      { directive: !!ref || !!body.notes?.trim() });
    const releaseRequested = preliminary?.targets || preliminary?.releaseWarning;
    const freePrompt = (relNotes) => render((readLink ? null : nativeTemplate(agentCfg.freePromptTemplate ?? launchers[agentCfg.launcher]?.defaults.freePromptTemplate)) ?? '{text}{notes}', { text: input, notes: relNotes ? ` ${relNotes}` : '' });
    if (!ref && prepared && !releaseRequested) {
      if (body.dryRun) {
        return { prompt: original, agent, taskKey: null, location };
      }
      if (atRoot && prepared.workflow.intent !== 'draft-sdd' && prepared.workflow.harness) {
        return { ...(await routing.open(root, original, { ...prepared, model: body.model, userRequest: true }, workScope(body))), task: null };
      }
      const withIssue = await attachDraftIssue(prepared, original);
      const session = await sessions.create({ ...withIssue, kind: 'chat', cwd: root.path, userModelOverride: body.model,
        ...(atRoot ? {} : { workspaceId: root.id }), prompt: original, model: body.model,
        ...(!atRoot && prepared.workflow.intent !== 'draft-sdd' ? { promptUserText: original } : {}),
        includeDirs: prepared.workflow.storage ? [prepared.workflow.storage] : [] });
      return { session, task: null };
    }
    if (body.dryRun) {
      // the preview: the same templates, notes and release lines as below, nothing imported or created
      const key = known?.externalId ?? known?.id ?? ref?.match(/[A-Z][A-Z0-9_]*-\d+/)?.[0];
      if (ref && key) {
        const tc = config.integrations.tasks;
        const stand = known || { id: key, externalId: key, title: '', description: '', parentId: null, branch: null,
          targets: [projectSettings.baseFor(atRoot ? null : root.id)], externalUrl: tc.urlTemplate ? fillTemplate(tc.urlTemplate, { key }) : /^https?:\/\//.test(ref) ? ref : null };
        const prompt = orch.previewTaskPrompt({ ...stand, ...(preliminary?.targets ? { targets: preliminary.targets } : {}) }, { agent, cwd: root.path, notes: preliminary?.notes ?? notes });
        return { prompt, agent, taskKey: key, targets: preliminary?.targets, publishTargets: preliminary?.publishTargets,
          releaseWarning: preliminary?.releaseWarning ?? null, location: preliminary?.workspaceId ? 'repo' : location };
      }
      return { prompt: preserveOriginal && !releaseRequested ? original : freePrompt(preliminary?.notes ?? ''), agent, taskKey: null, targets: preliminary?.targets,
        publishTargets: preliminary?.publishTargets, releaseWarning: preliminary?.releaseWarning ?? null, location: preliminary?.workspaceId ? 'repo' : location };
    }
    if (!atRoot && !ref && investigationRequest(input) && body.taskId) {
      const { taskId } = workScope(body);
      const task = existingTask(taskId) || fail(404, 'Сохранённая задача не найдена');
      if (task.workspaceId && task.workspaceId !== root.id) fail(409, 'Задача относится к другому проекту');
      const session = await sessions.create({ kind: 'chat', agent, cwd: root.path, workspaceId: root.id, userModelOverride: body.model, ...pick(body, ['model', 'approvalMode']) });
      sessions.deliver(session.id, { from: 'user', text: original, executionText: `${original}\n\n${investigationTaskContext(task)}` });
      return { session, task: null };
    }
    if (!releaseRequested && atRoot && (routing.selectsContinuation(input, scope) || scope.taskId || scope.worktree)) {
      return { ...(await routing.open(root, original, { ...pick(body, ['agent', 'model', 'approvalMode']), userRequest: true }, scope)), task: null };
    }
    let trackerError = null;
    let task = known || null;
    if (!task && ref && config.integrations.tasks?.enabled) {
      jobStep('Ищу задачу в трекере');
      // not in the tracker / tracker down: the agent still gets the text as is (it can read the link itself)
      task = await importIssue({ config, mcp, tasks, ref }).catch((e) => { trackerError = e.message; return null; });
    }
    if (task && ref && !fullTaskCommand(input) && usesOneWork(task)) {
      jobStep('Сверяю источники задачи в OneWork');
      task = await refreshTaskSources(task).catch((error) => { trackerError = error.message; return tasks.get(task.id); });
    }
    // the tracker did not answer (or is off): the task already on the board by that key is this task; with the tracker on,
    // a local one keeps the key. Without a task the chat had a link for a title, no report, no notification — it got lost.
    const key = ref?.match(/[A-Z][A-Z0-9_]+-\d+/)?.[0] || null;
    if (!task && key) {
      task = db.tasks.find((t) => t.externalId === key)
        || (taskRequest ? tasks.create({ title: key, externalId: key, ...(/^https?:\/\//.test(ref) ? { externalUrl: ref } : {}) }, 'user') : null);
    }
    jobStep('Запускаю агента');
    const linked = task ?? scopedTask;
    const plan = confirmed ?? (linked && linked !== (known ?? scopedTask) ? await planReleases(fullTaskCommand(input) ? notes : relText, notes,
      linked, explicit, atRoot ? linked.workspaceId : root.id, { directive: !!ref || !!body.notes?.trim() }) : preliminary);
    if (plan?.releaseWarning) return { ...await askRelease(root, { kind: 'handoff', text: relText, body, taskId: linked?.id }, plan, initial?.current), task: linked || null };
    if (plan?.targets) return startReleaseTask(plan, input, notes, body, { task: linked, initial });
    if (task) {
      if (initial?.cancelled()) fail(409, 'Передача задачи отменена');
      const s = await orch.start(task.id, { agent, notes, ...(atRoot ? { location: 'root' } : { workspaceId: root.id }), approvalMode: body.approvalMode, model: body.model, initial, nativeStart: !fullTaskCommand(input) });
      if (!s.jumped) await trackerOnStart(tasks.get(task.id));
      return { session: s, task: tasks.get(task.id), ...(trackerError ? { trackerError } : {}) };
    }
    const prompt = preserveOriginal ? original : freePrompt(body.notes?.trim() || '');
    // the API paths it names, looked up in every repository: the agent (and the person) see where to start
    const repoHints = atRoot ? await codeHints(`${input}\n${body.notes || ''}`, db.workspaces.filter((w) => w.isGit && !w.kind)).catch(() => []) : [];
    if (atRoot && !fullTaskCommand(input)) {
      return { ...(await routing.open(root, original,
        { agent, title: titleFrom(input) || 'Задача', model: body.model, approvalMode: body.approvalMode, repoHints, prompt, ignoreImplicitTask: readLink, userRequest: true }, scope)),
        task: null, ...(trackerError ? { trackerError } : {}) };
    }
    const s = await sessions.create({
      kind: 'chat', agent, cwd: root.path, ...(atRoot ? {} : { workspaceId: root.id, promptUserText: original }),
      title: titleFrom(input) || 'Задача', atRoot, prompt, repoHints,
      ...(body.approvalMode ? { approvalMode: body.approvalMode } : {}), ...(body.model ? { model: body.model, userModelOverride: body.model } : {}),
    });
    if (repoHints.length) sessions.note(s.id, hintsLine(repoHints));
    return { session: s, task: null, ...(trackerError ? { trackerError } : {}) };
  }
  route('POST', '/api/handoff', handoff);
  function existingTask(key) {
    return key ? db.tasks.find((task) => task.id === key || task.externalId === key || task.externalUrl === key) || null : null;
  }
  function openTaskInput(where, text, opts, target, initialSession, delivery) {
    const startOptions = pick(opts, initialSession ? ['agent', 'approvalMode'] : ['agent', 'approvalMode', 'model']);
    return routing.open(where, text, {
      ...startOptions,
      originalText: text,
      userRequest: true,
      startTask: ({ cancelled, send }) => handoff({
        body: { input: text, ...(where.kind !== 'root' ? { workspaceId: where.id } : {}), ...startOptions },
        initial: { target, current: initialSession, exactRef: /^https?:/.test(target.ref) ? target.ref : undefined, cancelled, send, includeDirs: [...(initialSession?.includeDirs || opts.includeDirs || []),
          ...(initialSession && fs.existsSync(sessions.attachmentsDir(initialSession.id)) ? [sessions.attachmentsDir(initialSession.id)] : [])] },
      }),
    }, {}, initialSession, delivery);
  }
  const taskEntryWorkspace = (cwd, workspaceId) => routing.rootFor(cwd, workspaceId) ||
    db.workspaces.find((w) => !w.kind && (workspaceId ? w.id === workspaceId : cwd && samePath(cwd, w.path))) ||
    (!cwd && !workspaceId ? db.workspaces.find((w) => w.kind === 'root') ?? (db.workspaces.length === 1 ? db.workspaces[0] : null) : null);
  async function startTaskRoute({ params, body, confirmed }) {
    check(body, { agent: 'string?', notes: 'string?', workspaceId: 'string?', location: 'string?' });
    if (body.location && body.location !== 'root') fail(400, 'location: "root" или не указывать');
    const task = tasks.get(params.id);
    const notes = body.notes?.trim() || '';
    const where = taskEntryWorkspace(null, body.workspaceId ?? task.workspaceId);
    const plan = confirmed ?? await planReleases(notes, notes, task, targetsOf(body.targets), body.workspaceId ?? task.workspaceId, { directive: true });
    if (plan.releaseWarning && where) {
      const { session, releaseWarning } = await askRelease(where, { kind: 'start', body, text: notes, taskId: task.id }, plan);
      return { ...session, releaseWarning };
    }
    if (plan.releaseWarning) fail(409, plan.releaseWarning);
    if (plan.targets) tasks.update(task.id, releasePatch(plan), 'harness');
    const s = await orch.start(params.id, plan.targets ? { ...body, notes: targetNotes(notes, plan), workspaceId: plan.workspaceId, location: undefined } : body);
    if (!s.jumped) await trackerOnStart(tasks.get(params.id));
    return s;
  }
  route('POST', '/api/tasks/:id/start', startTaskRoute);
  route('GET', '/api/tasks/:id/rework-preview', async ({ params, query }) => {
    const notes = query.notes || '';
    const plan = await planReleases(notes, notes, tasks.get(params.id), null, undefined, { directive: true });
    return orch.reworkPreview(params.id, { notes: plan.notes, agent: query.agent || undefined });
  });
  async function reworkTaskRoute({ params, body, confirmed }) {
    check(body, { notes: 'string', agent: 'string?' });
    const previous = tasks.get(params.id);
    const before = previous.status;
    const notes = body.notes.trim();
    const plan = confirmed ?? await planReleases(notes, notes, previous, targetsOf(body.targets), undefined, { directive: true });
    if (plan.releaseWarning) {
      const existing = sessions.find(previous.assigneeSessionId);
      const where = taskEntryWorkspace(existing?.cwd, previous.workspaceId);
      if (!where) fail(409, plan.releaseWarning);
      const { session, releaseWarning } = await askRelease(where, { kind: 'rework', body, text: notes, taskId: previous.id }, plan);
      return { ...session, releaseWarning };
    }
    if (plan.targets) tasks.update(previous.id, releasePatch(plan), 'harness');
    const s = await orch.rework(params.id, plan.targets ? { ...body, notes: targetNotes(notes, plan) } : body);
    const task = tasks.get(params.id);
    if (config.board?.moveSyncsTracker && before !== task.status && tracksTracker(task)) {
      trackerWrite(task, 'синхронизация в «in_progress»', () => syncColumn({ config, mcp, tasks, task, status: task.status })); // the normal move-sync
    }
    return s;
  }
  route('POST', '/api/tasks/:id/rework', reworkTaskRoute);
  route('POST', '/api/tasks/:id/review', ({ params }) => orch.review(params.id));
  route('POST', '/api/tasks/:id/target-checks', ({ params }) => orch.delivery.retry(tasks.get(params.id)));
  route('POST', '/api/tasks/:id/port', ({ params, body }) => {
    check(body, { target: 'string', agent: 'string?', workspaceId: 'string?' });
    if (body.source !== undefined) check(body.source, { anchor: 'string', head: 'string', commits: 'array?', branch: 'string?' });
    return orch.port(params.id, body.target, { agent: body.agent, workspaceId: body.workspaceId, source: body.source });
  });
  route('GET', '/api/tasks/:id/external', ({ params }) => getExternal({ config, mcp, tasks, task: tasks.get(params.id) }));
  route('GET', '/api/tasks/:id/transitions', ({ params }) => getTransitions({ config, mcp, tasks, task: tasks.get(params.id) }));
  route('POST', '/api/tasks/:id/import-children', ({ params }) => importChildren({ config, mcp, tasks, task: tasks.get(params.id) }));
  route('POST', '/api/tasks/:id/tracker-status', ({ params, body }) => {
    check(body, { transition: 'string?', status: 'string?', comment: 'string?' });
    return transitionTask({ config, mcp, tasks, task: tasks.get(params.id), transition: body.transition, status: body.status, comment: body.comment || '' });
  });

  const draftLookups = new Map();
  async function attachDraftIssue(prepared, text) {
    if (prepared.workflow.intent !== 'draft-sdd') return prepared;
    const template = config.integrations?.tasks?.urlTemplate;
    const keys = new Map();
    for (const [url] of text.matchAll(/https?:\/\/[^\s<>()"\x60]+/gi)) {
      const ref = url.replace(/[.,;:!?»\]]+$/, '');
      const key = configuredTaskKey(ref, template);
      if (key) keys.set(key, fillTemplate(template, { key }));
    }
    if (!keys.size) return prepared;
    if (keys.size > 1) fail(409, 'Для SDD укажите одну задачу OneWork');
    const [[key, ref]] = keys;
    if (!draftLookups.has(key)) {
      const lookup = readIssueSnapshot({ config, mcp, ref: key }).catch(() => ({
        key, status: 'unavailable', reason: 'OneWork не подтвердил данные задачи. Не заменяйте их предположениями.',
      })).finally(() => draftLookups.delete(key));
      draftLookups.set(key, lookup);
    }
    return { ...prepared, workflow: { ...prepared.workflow, taskSnapshot: { ...await draftLookups.get(key), ref } } };
  }

  function openReleaseInput(where, text, opts, plan, current, scope, delivery) {
    const task = releaseScopeTask(delivery?.displayText ?? text, scope, current);
    const startOptions = releaseOptions(current ? { ...opts, model: undefined } : opts);
    return routing.open(where, text, {
      ...startOptions, originalText: text, userRequest: true,
      startTask: ({ cancelled, send }) => {
        if (cancelled()) fail(409, 'Передача задачи отменена');
        if (plan.releaseWarning) return askRelease(where, { kind: 'message', text, taskId: task?.id, body: startOptions }, plan, current);
        return startReleaseTask(plan, text, '', startOptions, { task, initial: { cancelled, send, includeDirs: [...(opts.includeDirs || []),
          ...(current && fs.existsSync(sessions.attachmentsDir(current.id)) ? [sessions.attachmentsDir(current.id)] : [])] } });
      },
    }, scope, current, delivery);
  }

  const releaseAnswers = new Map();
  function answerRelease(session, { questionId, expectedTurn, answer, skip }) {
    const pending = session.releaseIntake;
    if (!pending || questionId && pending.questionId !== questionId) return null;
    if (expectedTurn != null && pending.turn !== expectedTurn) fail(409, 'Вопрос относится к другому ходу');
    if (releaseAnswers.has(session.id)) fail(409, 'Ответ о ветках уже обрабатывается');
    if (skip) {
      sessions.expireQuestion(session.id, pending.questionId, 'skipped');
      sessions.update(session.id, { releaseIntake: null });
      store.flush();
      return { answered: true, questionId: pending.questionId };
    }
    const text = answer?.trim();
    if (!text || text.length > 8000) fail(400, 'Укажите точные имена репозитория и веток');
    const result = (async () => {
      const where = getWs(pending.whereId);
      const task = pending.taskId ? tasks.get(pending.taskId) : null;
      const choice = pending.choices.find((item) => item.label === text);
      const typed = text.match(/^([^:·]+)\s*[:·]\s*(.+)$/u);
      const repo = typed?.[1].trim();
      const selectedRepos = repo ? gitRepos(where).filter((ws) => ws.id === repo || ws.name === repo) : [];
      if (repo && selectedRepos.length !== 1) fail(422, 'Укажите точное имя или ID одного репозитория');
      const selected = choice?.workspaceId ?? selectedRepos[0]?.id ?? task?.workspaceId ?? where.id;
      const targets = choice?.targets ?? (typed?.[2] ?? text).split(/\s*(?:→|,|\s)\s*/u)
        .filter(Boolean).map((branch) => branch.replace(/^[`"«]|[`"»]$/gu, ''));
      const request = targetRequest(pending.text, { explicit: targetsOf(pending.body.targets), directive: true });
      if (request?.transfer && new Set(targets).size < 2) fail(422, 'Укажите основную ветку и каждую ветку переноса');
      const plan = await planReleases('', '', task, targetsOf(targets), selected);
      if (!plan.targets) fail(422, plan.releaseWarning);
      const publication = await resolveTargetPlan(targetRequest(pending.text, { explicit: targets }), getWs(plan.workspaceId), {
        base: plan.base, priorPrs: task?.publishTargets, priorExclusions: task?.publishExclusions,
      });
      plan.publishTargets = choice?.publishTargets ?? publication.publishTargets;
      plan.publishExclusions = publication.publishExclusions;
      plan.operation = request?.operation;
      plan.updateTargets = publication.updateTargets;
      let next;
      if (pending.kind === 'start' || pending.kind === 'rework') {
        next = await (pending.kind === 'start' ? startTaskRoute : reworkTaskRoute)({ params: { id: task.id }, body: pending.body, confirmed: plan });
      } else if (pending.kind === 'handoff') {
        next = (await handoff({ body: pending.body, confirmed: plan })).session;
      } else if (session.taskId && session.taskId === task?.id) {
        tasks.update(task.id, releasePatch(plan), 'harness');
        next = session;
      } else {
        next = (await startReleaseTask(plan, pending.text, '', pending.body, { task })).session;
      }
      sessions.completeRouteQuestion(session.id, pending.questionId, text);
      sessions.update(session.id, { releaseIntake: null, ...(next.id === session.id ? {} : { continuedTo: next.id }) });
      store.flush();
      if (next === session) sessions.deliver(session.id, { from: 'user', text: pending.text, executionText: targetNotes(pending.text, plan) });
      return { answered: true, questionId: pending.questionId, sessionId: next.id };
    })().finally(() => releaseAnswers.delete(session.id));
    releaseAnswers.set(session.id, result);
    return result;
  }

  // sessions
  route('POST', '/api/sessions', async ({ body }) => {
    notGarbled(body?.title, body?.prompt);
    const opts = pick(body, ['kind', 'agent', 'cwd', 'workspaceId', 'title', 'prompt', 'role', 'approvalMode', 'model', 'command', 'includeDirs']);
    if (opts.model) opts.userModelOverride = opts.model;
    if ((opts.kind === 'chat' || !opts.kind) && typeof opts.prompt === 'string') {
      const where = taskEntryWorkspace(opts.cwd, opts.workspaceId);
      const root = where?.kind === 'root' ? where : null;
      const prepared = prepareTextWorkflow({ config, opts, text: opts.prompt, cwd: opts.cwd ?? where?.path, root, workspaces: db.workspaces });
      const ref = prepared?.workflow.intent !== 'draft-sdd' && where && exactTaskIntent(opts.prompt, config.integrations.tasks?.urlTemplate, existingTask);
      if (ref) return (await openTaskInput(where, opts.prompt, opts, ref)).session;
      if (where && prepared?.workflow.intent !== 'draft-sdd' && targetRequest(opts.prompt)) {
        const scope = workScope(body);
        const task = releaseScopeTask(opts.prompt, scope);
        const plan = await planReleases(opts.prompt, '', task, null, where.kind ? task?.workspaceId : where.id);
        if (plan.targets || plan.releaseWarning) return (await openReleaseInput(where, opts.prompt, opts, plan, null, scope)).session;
      }
      if (root && prepared?.workflow.intent !== 'draft-sdd' && prepared?.workflow.harness) return (await routing.open(root, opts.prompt,
        { ...prepared, ...pick(opts, ['model', 'title', 'includeDirs']), userRequest: true }, workScope(body))).session;
      if (prepared) return sessions.create({
        ...opts, ...await attachDraftIssue(prepared, opts.prompt), kind: 'chat', cwd: opts.cwd ?? where?.path,
        ...(prepared.workflow.intent !== 'draft-sdd' ? { promptUserText: opts.prompt } : {}),
        includeDirs: [...(opts.includeDirs || []), ...(prepared.workflow.storage ? [prepared.workflow.storage] : [])],
      });
    }
    if ((opts.kind === 'chat' || !opts.kind) && typeof opts.prompt === 'string' && opts.prompt.trim() && !fullTaskCommand(opts.prompt)) {
      const root = routing.rootFor(opts.cwd, opts.workspaceId);
      if (root) {
        const scope = workScope(body);
        const ignoreImplicitTask = !routing.selectsContinuation(opts.prompt, scope) && hasTaskLink(opts.prompt, config.integrations.tasks?.urlTemplate);
        return (await routing.open(root, opts.prompt, { ...pick(opts, ['agent', 'model', 'title', 'approvalMode']), ignoreImplicitTask, userRequest: true }, scope)).session;
      }
    }
    const s = await sessions.create({ ...opts, deferSetup: true,
      ...(opts.prompt && (opts.kind === 'chat' || !opts.kind) ? { promptUserText: opts.prompt } : {}) });
    if (typeof body.cwd === 'string') rememberFolder(s.cwd);
    return s;
  });
  route('PATCH', '/api/sessions/:id', ({ params, body }) => sessions.view(sessions.patch(params.id, body)));
  route('DELETE', '/api/sessions/:id', ({ params, query }) => {
    if (sessions.cliLive(params.id)) fail(409, CLI_LIVE_TEXT);
    return sessions.remove(params.id, { force: query.force === '1' });
  });
  // the transcript keeps every tool output whole; the list sends at most 64 KB of each (full text on demand)
  const OUTPUT_MAX = 64 * 1024;
  route('GET', '/api/sessions/:id/workflow', ({ params }) =>
    orch.nativeWorkflowDetail(params.id) ?? fail(404, 'Нет нативного workflow'));
  route('GET', '/api/sessions/:id/messages', ({ params, query }) => {
    const s = sessions.find(params.id);
    const live = !!s && sessions.isRunning(s.virtual ? s.parentId : s.id); // a sub-agent lives while its parent runs
    const list = sessions.messages(params.id);
    if (query.view === 'search') return transcriptSearch(list, String(query.q ?? '').slice(0, 512));
    if (query.view === 'context') return { items: transcriptContext(list) };
    const page = query.view === 'page';
    const window = page ? transcriptPage(list, query, (id) => sessions.messageIndex(params.id, id)) : null;
    if (page && !window) fail(404, 'Сообщение для перехода не найдено.');
    if (query.stream) streams.watch(query.stream, params.id);
    const present = (m) => {
      if (m.kind !== 'tool' || !m.tool) return m;
      // a call left «running» by a turn that is over (a restart, a lost result) shows as ended, not spinning forever
      let tool = m.tool.status === 'running' && !live ? settledTool(m.tool) : m.tool;
      if (typeof tool.output === 'string' && tool.output.length > OUTPUT_MAX) tool = { ...tool, output: tool.output.slice(0, OUTPUT_MAX), outputTruncated: true };
      return tool === m.tool ? m : { ...m, tool };
    };
    const items = (window?.items ?? list).map(present);
    if (window) {
      const refs = query.before === undefined && query.after === undefined && query.around === undefined
        ? transcriptRefs(list, s) : { first: null, refs: [] };
      return { ...window, items, cursor: bus.cursor, first: refs.first, refs: refs.refs.map(present) };
    }
    return query.withCursor === '1' ? { items, cursor: bus.cursor } : items;
  });
  route('GET', '/api/sessions/:id/messages/:mid/output', ({ params }) => {
    const m = sessions.messages(params.id).find((x) => x.id === params.mid) || fail(404, `сообщение ${params.mid} не найдено`);
    return { output: m.tool?.output ?? null };
  });
  // `cut: true` is an explicit interruption. An ordinary correction can use an observed Harness tool response.
  route('POST', '/api/sessions/:id/messages', async ({ params, body }) => {
    const { text: wireText, cut, force, clientMessageId, deliveryMode, intent } = check(body, {
      text: 'string', cut: 'boolean?', force: 'boolean?', clientMessageId: 'string?', deliveryMode: 'string?', intent: 'string?',
    });
    const session = sessions.get(params.id);
    const restricted = sessions.userInputRestriction(session);
    if (restricted) fail(409, restricted);
    if (intent != null && (!session.plan || !['info', 'clarification'].includes(intent))) fail(400, 'Укажите вид сообщения узлу плана');
    const { text, displayText } = expandClipboard(wireText, session.id, sessions.attachmentsDir(session.id));
    if (displayText && !clientMessageId) fail(400, 'Для вставленного текста нужен clientMessageId');
    notGarbled(wireText);
    if (!text.trim()) fail(400, 'нужен текст сообщения');
    const root = !session.parentId && session.kind === 'chat' && routing.rootFor(session.cwd, session.workspaceId);
    const scope = workScope(body);
    const delivery = { sourceId: session.id, clientMessageId, requestText: displayText ?? text, displayText, deliveryMode, cut: cut === true, force: force === true };
    const deliverHere = () => session.plan
      ? orch.userPlanMessage(session, { ...delivery, text, intent })
      : sessions.deliver(params.id, { ...delivery, from: 'user', text, humanSteer: true });
    if (clientMessageId != null) {
      const prior = routing.replayMessage(text, scope, delivery);
      if (prior) return prior;
      const local = sessions.readDelivery(session.id, clientMessageId);
      if (local?.receipt.state === 'cancelled') return local;
      if (local) {
        if (Object.keys(scope).length) fail(409, 'Сообщение уже принято без этого маршрута');
        return deliverHere();
      }
    }
    if (sessions.cliLive(params.id)) {
      if (force === true || cut === true || Object.keys(scope).length) fail(409, CLI_LIVE_TEXT);
      return deliverHere();
    }
    if (session.plan) {
      if (Object.keys(scope).length) fail(409, 'Сообщение узлу отправляется в текущий чат');
      return deliverHere();
    }
    if (session.workflow?.intent === 'draft-sdd') {
      if (Object.keys(scope).length) fail(409, 'Сообщение для SDD отправляется в текущий чат');
      return deliverHere();
    }
    if (session.releaseIntake && !cut && !force) return answerRelease(session, { answer: displayText ?? text });
    const first = !session.turnCount && !session.workflow && !session.parentId && !session.taskId && session.kind === 'chat' && !session.queue?.length;
    const where = first && taskEntryWorkspace(session.cwd, session.workspaceId);
    const prepared = first ? prepareTextWorkflow({ config, opts: session, text, cwd: session.cwd, root, workspaces: db.workspaces }) : null;
    if (prepared?.workflow.intent === 'draft-sdd') {
      const withIssue = await attachDraftIssue(prepared, text);
      if (clientMessageId != null) {
        const prior = sessions.readDelivery(session.id, clientMessageId);
        if (prior?.receipt.state === 'cancelled') return prior;
      }
      if (!session.workflow) sessions.update(session.id, { workflow: withIssue.workflow, approvalMode: prepared.approvalMode ?? session.approvalMode,
        readOnly: true, ...(prepared.workflow.storage ? { includeDirs: [...(session.includeDirs || []), prepared.workflow.storage] } : {}) });
      return sessions.deliver(params.id, { from: 'user', text, displayText, clientMessageId, deliveryMode });
    }
    if (!cut && !force && !fullTaskCommand(text)) {
      const selected = routing.choose(session, { answer: text }, scope, delivery);
      if (selected) return selected;
    }
    if (first && !cut && !force && !Object.keys(scope).length) {
      const ref = where && exactTaskIntent(text, config.integrations.tasks?.urlTemplate, existingTask);
      if (ref) {
        const result = await openTaskInput(where, text, session, ref, session, delivery);
        return clientMessageId != null ? routing.readMessage(session.id, clientMessageId)
          : { ...result.delivery, sessionId: result.session.id, routing: result.routing };
      }
      if (where && targetRequest(displayText ?? text)) {
        const plan = await planReleases(displayText ?? text, '', releaseScopeTask(displayText ?? text), null, where.id);
        if (plan.targets || plan.releaseWarning) {
          const result = await openReleaseInput(where, text, session, plan, session, scope, delivery);
          return clientMessageId != null ? routing.readMessage(session.id, clientMessageId)
            : { ...result.delivery, sessionId: result.session.id, routing: result.routing };
        }
      }
      if (root && prepared?.workflow.harness) {
        const result = await routing.open(root, text, { ...prepared, model: session.model }, scope, session, delivery);
        return clientMessageId != null ? routing.readMessage(session.id, clientMessageId)
          : { ...result.delivery, sessionId: result.session.id, routing: result.routing };
      }
      if (prepared && !session.routingId) {
        sessions.update(session.id, { workflow: prepared.workflow, approvalMode: prepared.approvalMode ?? session.approvalMode,
          ...(prepared.workflow.storage ? { includeDirs: [...(session.includeDirs || []), prepared.workflow.storage] } : {}) });
        return sessions.deliver(params.id, { from: 'user', text, displayText, clientMessageId, deliveryMode, requestText: displayText ?? text });
      }
    }
    if (!cut && !force && !session.parentId && session.kind === 'chat' && (targetRequest(displayText ?? text) || releaseContextReply(displayText ?? text))) {
      const task = releaseScopeTask(displayText ?? text, scope, session);
      const where = task && taskEntryWorkspace(session.cwd, session.workspaceId);
      if (where) {
        const plan = await planReleases(displayText ?? text, '', task, null, task.workspaceId ?? where.id);
        if (plan.targets || plan.releaseWarning) {
          const result = await openReleaseInput(where, text, session, plan, session, scope, delivery);
          return clientMessageId != null ? routing.readMessage(session.id, clientMessageId)
            : { ...result.delivery, sessionId: result.session.id, routing: result.routing };
        }
      }
    }
    if (session.workflow?.harness && session.turnCount && !Object.keys(scope).length) {
      return deliverHere();
    }
    if (!root && Object.keys(scope).length) fail(409, 'Область маршрута задаётся только из общей папки');
    const continuation = !cut && !force && (!sessions.isRunning(session.id) || Object.keys(scope).length > 0) &&
      routing.selectsContinuation(displayText ?? text, scope);
    if (root && !cut && !fullTaskCommand(text) && (continuation || !session.turnCount && (!session.routingId || session.workRoute?.state === 'selection_required'))) {
      const current = !session.turnCount ? session : null;
      const result = await routing.open(root, text, { agent: session.agent, model: session.model, approvalMode: session.approvalMode, ignoreImplicitTask: !continuation && hasTaskLink(text, config.integrations.tasks?.urlTemplate) }, scope, current ?? (continuation ? session : null), delivery);
      if (clientMessageId != null) return routing.readMessage(session.id, clientMessageId);
      return { queued: !!result.session.queued, ...result.delivery, sessionId: result.session.id, routing: result.routing };
    }
    return deliverHere();
  });
  // the agent's own «/context» answer as numbers (the ring's breakdown); slow on a cold agent, the UI has its own timeout
  route('GET', '/api/sessions/:id/clipboard/:clip', ({ params, query }) =>
    clipboardFile(sessions.attachmentsDir(params.id), params.clip, check(query, { sha: 'string' }).sha));
  route('GET', '/api/sessions/:id/context', ({ params, query }) => {
    for (const key of ['detail', 'refresh']) {
      if (query[key] !== undefined && !['0', '1'].includes(query[key])) fail(400, `${key} должен быть 0 или 1`);
    }
    return sessions.contextUsage(params.id, { detail: query.detail === '1', refresh: query.refresh === '1' });
  });
  route('POST', '/api/sessions/:id/answer', ({ params, body }) => {
    const answer = check(body, { questionId: 'string', answer: 'string?', skip: 'boolean?', expectedTurn: 'number' });
    const s = sessions.get(params.id);
    if (s.releaseProposal?.questionId === answer.questionId) return answerReleaseProposal(s, answer);
    return answerRelease(s, answer) ?? routing.choose(s, answer) ?? sessions.answerQuestion(params.id, answer);
  });
  route('POST', '/api/sessions/:id/permission', ({ params, body }) => sessions.permission(params.id, check(body, { permissionId: 'string', optionId: 'string', note: 'string?' })));
  route('POST', '/api/sessions/:id/approval-delegation', ({ params, body }) => orch.setApprovalDelegation(params.id, check(body, { enabled: 'boolean' }).enabled));
  route('POST', '/api/sessions/:id/cancel-retry', ({ params }) => sessions.cancelRetry(params.id));
  route('POST', '/api/sessions/:id/continue-in-new-chat', async ({ params, body }) => {
    const session = sessions.get(params.id);
    if (!session.routingId || session.acpRecovery || body?.branch === true) return sessions.continueInNewChat(params.id, { branch: body?.branch === true });
    const root = routing.rootFor(session.cwd, session.workspaceId);
    if (!root || session.workRoute?.state === 'selection_required') fail(409, 'Укажите точный WorkRun для продолжения');
    return (await routing.open(root, 'Продолжи текущую работу', { agent: session.agent, model: session.model }, { workRunId: session.routingId }, session)).session;
  });
  route('POST', '/api/sessions/:id/stop', ({ params }) => sessions.stop(params.id));
  route('POST', '/api/sessions/:id/revive', ({ params, body }) => sessions.revive(params.id, check(body || {}, { expectedAttemptId: 'string?' }))); // «Повторить»: continue a broken chat
  // «Привязать задачу»: a tracker key or link (imported, else a local task with that key) bound to a chat that worked without one
  route('POST', '/api/sessions/:id/task', async ({ params, body }) => {
    check(body, { ref: 'string', rename: 'boolean?' });
    const s = sessions.get(params.id);
    if (s.kind !== 'chat' || s.virtual) fail(400, 'задачу можно привязать только к чату');
    const ref = body.ref.trim();
    const key = ref.match(/[A-Z][A-Z0-9_]+-\d+/)?.[0] || fail(400, 'нужен ключ задачи (например PROJ-123) или ссылка на неё');
    let task = db.tasks.find((t) => t.externalId === key) || null;
    if (!task && config.integrations.tasks?.enabled) task = await importIssue({ config, mcp, tasks, ref }).catch(() => null);
    task ||= tasks.create({ title: key, externalId: key, ...(/^https?:\/\//.test(ref) ? { externalUrl: ref } : {}) }, 'user');
    return orch.bindTask(task, s, { rename: body.rename !== false });
  });
  route('DELETE', '/api/sessions/:id/queue/:qid', ({ params }) => sessions.view(sessions.unqueue(params.id, params.qid)));
  route('POST', '/api/sessions/:id/queue/send', ({ params, body }) => sessions.view(sessions.sendQueue(params.id,
    check(body || {}, { interrupt: 'boolean?', targetId: 'string?', expectedTurn: 'number?' }))));
  route('GET', '/api/sessions/:id/delivery/:clientMessageId', ({ params }) => {
    sessions.get(params.id);
    return routing.readMessage(params.id, params.clientMessageId) ?? sessions.deliveryStatus(params.id, params.clientMessageId);
  });
  route('DELETE', '/api/sessions/:id/delivery/:clientMessageId', ({ params }) => {
    sessions.get(params.id);
    return routing.cancelMessage(params.id, params.clientMessageId) ?? sessions.cancelDelivery(params.id, params.clientMessageId);
  });
  route('POST', '/api/sessions/:id/restart', ({ params, body }) => sessions.restart(params.id, { keepContext: body?.keepContext === true }));
  route('GET', '/api/sessions/:id/log', ({ params }) => sessions.logTail(params.id));
  route('GET', '/api/sessions/:id/subagents', ({ params }) => sessions.subagents(params.id));

  // git
  route('POST', '/api/git/commit-preview/diff', ({ body }) => commitScope.diff(check(body, { cwd: 'string', snapshot: 'string', path: 'string', staged: 'boolean' })));
  route('POST', '/api/git/commit-preview', ({ body }) => commitScope.preview(check(body, { cwd: 'string' }).cwd));
  // + per file added/removed, totals, webUrl (the repo page in the code host: integrations.pr.webUrlTemplate)
  route('GET', '/api/git/status', async ({ query }) => {
    const cwd = cwdOf(query);
    const st = await git.workingChanges(cwd, config.git.excludeFromCommit);
    refreshBranch(query.cwd, st.branch);
    const tpl = config.integrations?.pr?.webUrlTemplate;
    const origin = tpl ? (await git.git(cwd, ['remote', 'get-url', 'origin'], { ok: [0, 2, 128] })).stdout.trim() : '';
    // only a code host remote (scheme://host/… or user@host:…), never a local folder
    const remote = /^(?!file:)[a-z][a-z0-9+.-]*:\/\/|^[^@/\\]+@[^:/\\]+:/i.test(origin) ? git.parseRemote(origin) : null;
    const webUrl = tpl && remote?.repository ? fillTemplate(tpl, { project: remote.project ?? '', repository: remote.repository, branch: st.branch ?? '' }) : null;
    return { ...st, webUrl };
  });
  /** paths relative to cwd, each inside it (no option-like or escaping paths reach git) */
  const gitPaths = (cwd, paths) => {
    if (!Array.isArray(paths) || !paths.length || paths.some((p) => typeof p !== 'string' || !p.trim())) fail(400, 'paths: нужен непустой массив путей');
    for (const p of paths) wfs.resolveInside(cwd, p);
    return paths;
  };
  route('POST', '/api/git/stage', async ({ body }) => {
    check(body, { cwd: 'string', paths: 'array?', all: 'boolean?' });
    return commitScope.indexPaths(body, true);
  });
  route('POST', '/api/git/unstage', async ({ body }) => {
    check(body, { cwd: 'string', paths: 'array?', all: 'boolean?' });
    return commitScope.indexPaths(body, false);
  });
  route('POST', '/api/git/discard', async ({ body }) => {
    check(body, { cwd: 'string', paths: 'array', confirm: 'boolean?' });
    if (body.confirm !== true) fail(400, 'отмена изменений необратима: передайте confirm: true');
    const paths = gitPaths(body.cwd, body.paths);
    const top = (await git.git(body.cwd, ['rev-parse', '--show-toplevel'], { ok: [0, 128] })).stdout.trim();
    const checkWriter = () => {
      const busy = sessionsIn(top ? path.resolve(top) : body.cwd).find((s) => s.kind === 'chat' && s.status === 'running');
      if (busy) fail(409, `В этой папке сейчас работает агент (${busy.title}); дождитесь окончания хода, прежде чем отменять изменения.`);
    };
    checkWriter();
    const st = await git.status(body.cwd);
    // an untracked / just-added file is deleted: only a file, only inside cwd
    await git.discard(body.cwd, paths, st.files, (p) => {
      const { abs } = wfs.resolveInside(body.cwd, p);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) fs.rmSync(abs);
    }, checkWriter);
    return { ok: true };
  });
  route('GET', '/api/git/file-target', async ({ query }) => {
    check(query, { cwd: 'string', path: 'string' });
    const file = path.resolve(query.cwd, query.path);
    const scope = insidePath(query.cwd, file) ? query.cwd : await openableRoot(file);
    if (!scope) fail(400, 'Файл находится за пределами рабочих папок.');
    const { abs } = wfs.resolveInside(scope, path.relative(scope, file));
    // A deletion may have removed the file's parent directories as well.
    let dir = path.dirname(abs);
    while (!fs.existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
    const result = await git.git(dir, ['rev-parse', '--show-toplevel'], { ok: [0, 128] });
    if (result.code) fail(400, 'Файл вне рабочего дерева Git. Правку агента можно раскрыть в чате.');
    const cwd = path.normalize(result.stdout.replace(/\r?\n$/, ''));
    const realFile = path.resolve(fs.realpathSync(dir), path.relative(dir, abs));
    return { cwd, path: path.relative(cwd, realFile).split(path.sep).join('/') };
  });
  // ?rev=<hash>: that commit's changes (the commits list of the changes panel); only a hash, never an option for git
  route('GET', '/api/git/diff', async ({ query }) => {
    if (query.rev === undefined) {
      const cwd = cwdOf(query);
      if (query.scope === 'staged') return git.stagedDiff(cwd, query.path || undefined);
      if (query.scope === 'base') {
        const { pr: { base } } = await orch.gitSuggest(cwd);
        return git.branchDiff(cwd, base, query.path || undefined);
      }
      if (query.scope !== undefined) fail(400, 'scope: staged или base');
      return git.diff(cwd, query.path || undefined);
    }
    if (!/^[0-9a-f]{7,40}$/i.test(String(query.rev))) fail(400, 'rev: хеш коммита');
    return git.commitDiff(cwdOf(query), query.rev, query.path || undefined);
  });
  route('GET', '/api/git/log', ({ query }) => git.log(cwdOf(query), Math.min(Math.max(Number(query.n) || 50, 1), 1000)));
  route('GET', '/api/git/suggest', ({ query }) => orch.gitSuggest(cwdOf(query)));
  route('GET', '/api/git/branches', ({ query }) => git.branches(cwdOf(query), { allRemotes: query.allRemotes === '1' }));
  route('GET', '/api/prs', async ({ query }) => {
    if (!['mine', 'tracked', 'review', 'all', undefined].includes(query.scope)) fail(400, 'scope: mine, review, tracked или all');
    if (!['open', 'merged', 'declined', 'all', undefined].includes(query.state)) fail(400, 'state: open, merged, declined или all');
    const list = await collectPrs(query.scope || 'mine', query.state || 'open', query.refresh === '1');
    const pending = new Map(pendingMutations(config).filter((r) =>
      ['merge-pr', 'decline-pr'].includes(r.operation) && Array.isArray(r.target) && r.target.length === 3)
      .map((r) => [`${r.target[0]}/${r.target[1]}#${r.target[2]}`.toLowerCase(), r.active ? 'pending' : 'unknown']));
    if (!pending.size) return list;
    return { ...list, items: list.items.map((it) => {
      const mutation = pending.get(`${it.repo}#${it.index}`.toLowerCase());
      return mutation ? { ...it, mutation } : it;
    }) };
  });
  route('GET', '/api/git/pr-status', async ({ query }) => {
    const cwd = cwdOf(query);
    if (!prEnabled(config, mcp)) fail(501, 'интеграция PR выключена (integrations.pr.enabled)');
    const branch = await git.currentBranch(cwd);
    if (!branch) return { pr: null };
    try {
      return await prStatus({ config, mcp, branch, ...(await git.remoteInfo(cwd)) });
    } catch (e) {
      if (e.status === 501) throw e;
      return { pr: null, error: e.message }; // observe-only: the code host being down is not an API error
    }
  });
  route('POST', '/api/git/checkout', async ({ body }) => {
    check(body, { cwd: 'string', branch: 'string', create: 'boolean?', from: 'string?' });
    const top = (await git.git(body.cwd, ['rev-parse', '--show-toplevel'], { ok: [0, 128] })).stdout.trim();
    const busy = sessionsIn(top ? path.resolve(top) : body.cwd).find((s) => s.kind === 'chat' && s.status === 'running');
    if (busy) fail(409, `В этой папке сейчас работает агент (${busy.title}); остановите его или дождитесь окончания, прежде чем переключать ветку.`);
    jobStep(`git checkout ${body.branch}`);
    const r = await git.checkout(body.cwd, body);
    refreshBranch(body.cwd, r.branch);
    return r;
  });
  // the agent writes the commit / PR message (one-off helper run, no chat); x-job-id shows the steps
  route('POST', '/api/git/generate', ({ body }) => {
    check(body, { cwd: 'string', kind: 'string', base: 'string?' });
    return generateMessage({ config, store, getUrl: () => url, tasks, suggest: orch.gitSuggest, cwd: path.resolve(body.cwd), kind: body.kind, base: body.base });
  });
  // via "agent" (git.via, the default): the agent runs it (its hooks and skills) and the harness checks the result
  const viaOf = (body) => {
    const via = body.via ?? config.git.via ?? 'agent';
    if (!['agent', 'harness'].includes(via)) fail(400, 'via: agent или harness');
    if (via === 'agent' && !(path.isAbsolute(body.cwd) && fs.existsSync(body.cwd))) fail(400, `cwd должен быть существующей абсолютной папкой: ${body.cwd}`);
    return via;
  };
  route('POST', '/api/git/commit', async ({ body }) => {
    check(body, { cwd: 'string', message: 'string', paths: 'array?', snapshot: 'string?', via: 'string?', staged: 'boolean?', push: 'boolean?' });
    if (!body.message.trim()) fail(400, 'нужно сообщение коммита');
    const via = viaOf(body);
    const scope = await commitScope.approve(body);
    if (body.push && !scope.approved.branch) fail(409, 'Для отправки коммита нужна выбранная ветка');
    const publish = async () => {
      const result = await git.commit(scope.cwd, body.message, scope.paths, config.git.excludeFromCommit, {
        approved: scope.approved, onCommit: async (change) => {
          await orch.recordPortCommit(scope.cwd, change);
          orch.delivery.committed(scope.cwd, change.hash);
        },
      });
      if (!body.push) return result;
      jobStep('git push');
      try {
        return { ...result, push: await git.pushReviewed(scope.cwd, result.hash, scope.approved.branch, config.git.networkTimeoutSec) };
      } catch (error) {
        throw Object.assign(new Error('Коммит ' + result.hash + ' создан. Ошибка отправки: ' + error.message),
          { status: error.status ?? 400, details: { hash: result.hash, commitCreated: true } });
      }
    };
    if (via !== 'agent') return publish();
    const candidate = await createAgentCandidate(scope);
    try {
      return await orch.gitViaAgent('commit', { cwd: scope.cwd, message: body.message, candidate, publish, head: scope.approved.head }, holdJob());
    } catch (error) { await candidate.close(); throw error; }
  });
  route('POST', '/api/git/push', ({ body }) => {
    check(body, { cwd: 'string', via: 'string?' });
    if (viaOf(body) === 'agent') return orch.gitViaAgent('push', { cwd: body.cwd }, holdJob());
    jobStep('git push');
    return git.push(body.cwd, { timeoutSec: config.git.networkTimeoutSec });
  });
  route('POST', '/api/git/pr', async ({ body }) => {
    check(body, { cwd: 'string', title: 'string', body: 'string?', base: 'string?', via: 'string?', expectedHead: 'string?' });
    if (!prEnabled(config, mcp)) fail(501, 'создание PR выключено (integrations.pr.enabled)');
    const managed = await orch.delivery.managedWorktree(body.cwd);
    if (managed) return orch.delivery.pull(managed, body);
    const branch = (await git.currentBranch(body.cwd)) || fail(400, 'в cwd не выбрана ветка');
    const base = body.base || config.git.defaultBase;
    const remote = await git.remoteInfo(body.cwd);
    // the agent's own MCP call does not look for an open PR first: the harness does, as for a direct one
    const open = viaOf(body) === 'agent' ? await findOpenPr({ config, mcp, branch, base, ...remote }) : null;
    if (viaOf(body) === 'agent' && !open) {
      const prLookup = (b) => findOpenPr({ config, mcp, branch: b, base, ...remote });
      return orch.gitViaAgent('pr', { cwd: body.cwd, title: body.title, body: body.body || '', base, branch, prLookup }, holdJob());
    }
    const r = open ? { url: open, existing: true } : await createPullRequest({
      config, mcp, cwd: body.cwd, branch, base,
      title: body.title, body: body.body || '', ...remote,
    });
    const task = db.tasks.find((t) => t.branch === branch);
    if (task) {
      const n = String(r.url).match(/(\d+)\/?(?:overview)?$/)?.[1];
      tasks.addLog(task.id, 'user', r.existing ? `PR${n ? ` #${n}` : ''} в ${base} уже открыт` : `PR${n ? ` #${n}` : ''} в ${base} создан`, 'pr_created', { url: r.url, base, existing: !!r.existing });
    }
    return r;
  });
  route('POST', '/api/tasks/:id/target-pr-status', ({ params, body }) => {
    check(body, { cwd: 'string', base: 'string' });
    return orch.delivery.pull(tasks.get(params.id), { ...body, observe: true });
  });
  // the PR list's own actions: a PR of a registered repository by its number — merged or closed, the list and the
  // tasks' PR state re-read after
  // one PR in detail (the PR list's drawer): the host's diff — else the local branches' (base...head, no fetch) — and
  // its comments
  route('GET', '/api/prs/status', async ({ query }) => {
    check(query, { workspaceId: 'string', repo: 'string', index: 'string' });
    const ws = db.workspaces.find((w) => w.id === query.workspaceId && w.isGit) || fail(404, 'Репозиторий не найден.');
    const remote = await git.remoteInfo(ws.path);
    if (!remote.project || query.repo.toLowerCase() !== remote.repo.toLowerCase()) fail(400, 'Репозиторий PR не совпадает с origin.');
    const index = Number(query.index);
    if (!Number.isInteger(index) || index <= 0) fail(400, 'Нужен положительный номер PR.');
    const target = { ...remote, index };
    try {
      const raw = await readPullRequest({ config, mcp, ...target });
      const { tracked, ...pr } = prItem(ws, remote, raw, await git.worktrees(ws.path).catch(() => []));
      return { pr, mutation: prMutationState(config, target) };
    } catch (e) {
      return { pr: null, error: e.message, mutation: prMutationState(config, target) };
    }
  });
  route('GET', '/api/prs/detail', async ({ query }) => {
    check(query, { workspaceId: 'string', index: 'string' });
    if ([query.head, query.base].some((b) => typeof b === 'string' && b.startsWith('-'))) fail(400, 'head/base: имя ветки');
    const ws = db.workspaces.find((w) => w.id === query.workspaceId && w.isGit) || fail(404, `репозиторий ${query.workspaceId} не найден`);
    const d = await pullRequestDetail({ config, mcp, cwd: ws.path, index: Number(query.index) });
    if ((d.diff.error || !d.diff.text?.trim()) && query.head && query.base) {
      const ref = async (b) => ((await git.refExists(ws.path, `origin/${b}`)) ? `origin/${b}` : (await git.refExists(ws.path, b)) ? b : null);
      const [h, b] = await Promise.all([ref(query.head), ref(query.base)]);
      if (h && b) {
        const local = (await git.git(ws.path, ['diff', '--no-color', `${b}...${h}`], { ok: [0, 1, 128] })).stdout;
        if (local.trim()) d.diff = { text: local, local: true, hostError: d.diff.error ?? null };
      }
    }
    return d;
  });
  route('POST', '/api/prs/:action', async ({ params, body }) => {
    if (!['merge', 'decline'].includes(params.action)) fail(404, 'действие: merge или decline');
    check(body, { workspaceId: 'string', repo: 'string?' });
    const ws = db.workspaces.find((w) => w.id === body.workspaceId && w.isGit) || fail(404, `репозиторий ${body.workspaceId} не найден`);
    try {
      return await (params.action === 'merge' ? mergePullRequest : declinePullRequest)({ config, mcp, cwd: ws.path, index: body.index, repo: body.repo });
    } finally {
      prsCache.clear();
      refreshPrs().catch(() => {});
    }
  });
  route('POST', '/api/git/pr/decline', async ({ body }) => {
    check(body, { cwd: 'string' });
    const r = await declinePullRequest({ config, mcp, cwd: body.cwd, index: body.index });
    prsCache.clear();
    await refreshPrs();
    return r;
  });

  // ---- the agent CLI's own recorded chats (sessions started outside the harness) ----
  const history = createHistory(config);
  // CLI chats are ordinary chats: adopted on start, every 60 s while the UI is open, and on demand (`adoptDays` = the
  // window, 0 = every record ever written; history keeps records older than `adoptDays` away from the default pass)
  const adopter = createAdopter({ config, store, sessions, history });
  route('POST', '/api/history/adopt', ({ body }) => {
    const days = body?.adoptDays;
    return adopter.adopt(days == null ? undefined : Number(days));
  });
  setImmediate(() => adopter.adopt().catch((e) => console.error('[adopt]', e.message)));
  const adoptTimer = setInterval(() => { if (wss.clients.size > 0) adopter.adopt().catch(() => {}); }, 60000);
  adoptTimer.unref?.();
  const linkedFor = (agent, id) => db.sessions.find((s) => s.kind === 'chat' && !s.virtual && s.agent === agent && s.externalSessionId === id)?.id ?? null;
  const historyPaths = async (cwd) => [path.resolve(cwd), (await git.worktrees(cwd).catch(() => []))[0]?.path ?? null];
  route('GET', '/api/history', async ({ query }) => history.list(await historyPaths(cwdOf(query)), linkedFor));
  route('GET', '/api/history/:agent/:id/messages', async ({ params, query }) => historyMessages(await history.get(params.agent, params.id, query.cwd), params.agent));
  route('POST', '/api/history/:agent/:id/continue', async ({ params, body }) => {
    const { cwd } = check(body, { cwd: 'string' });
    const rec = await history.get(params.agent, params.id, cwd);
    if (rec.raw) fail(409, 'Формат записи CLI поддерживает только просмотр');
    if (!history.matches(rec, cwd)) fail(409, 'Запись CLI не относится к выбранному проекту');
    const msgs = historyMessages(rec, params.agent);
    const title = msgs.find((m) => m.kind === 'user')?.text.replace(/\s+/g, ' ').trim().slice(0, 80) || `История ${rec.id}`;
    return (await sessions.importCliRecord(params.agent, cwd, rec, msgs, title)).session;
  });
  route('POST', '/api/sessions/:id/release-to-cli', ({ params }) => sessions.releaseToCli(params.id, async (session, nativeId) => {
    const rec = await history.get(session.agent, nativeId).catch(() => null);
    return rec && history.matches(rec, session.cwd) ? rec : null;
  }));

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
    return clipboardPreview(path.join(store.dataDir, 'runs'), cwd, rel) ?? wfs.readFile(cwd, rel);
  });
  route('PUT', '/api/fs/file', ({ body }) => {
    if (typeof body.path === 'string' && typeof body.cwd === 'string' && isClipboardPath(path.resolve(body.cwd, body.path))) fail(409, 'Вставленный текст доступен для чтения');
    check(body, { cwd: 'string', path: 'string', content: 'string' });
    if (cleanup.reservedPath(wfs.resolveInside(body.cwd, body.path).abs)) fail(409, 'Рабочее дерево участвует в пакетной операции');
    const saved = wfs.writeFile(body.cwd, body.path, body.content, body.version);
    recordGitWrite(store, path.resolve(body.cwd, body.path), saved.version);
    return saved;
  });

  // mcp, notifications
  registerMcpSettings({ route, config, mcp, persistConfig, schedulePrs, check, fail });
  /**
   * «Проверить подключение» of the tracker and the code host: is their MCP server defined (the harness's config or the
   * agent's ~/.gigacode/settings.json), does it answer, has it the tools the harness calls. → { tasks, pr, servers }
   */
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

  route('GET', '/api/integrations/mutations', () => ({ pending: pendingMutations(config) }));
  route('POST', '/api/integrations/mutations/:id/resolve', ({ params, body }) => {
    check(body, { revision: 'string', outcome: 'string', verified: 'boolean' });
    return resolveMutation(config, params.id, body);
  });

  route('GET', '/api/integrations/check', async ({ query }) => {
    const defs = serverDefs(config);
    if (query.kind && !['tasks', 'pr'].includes(query.kind)) fail(400, 'Неизвестная интеграция');
    const check = async (kind, server, need) => {
      const probe = query.passive !== '1' && (!query.kind || query.kind === kind);
      if (!server || !defs[server]) return { server: server || null, found: false, ok: false, missing: [], checked: false };
      if (!defs[server].enabled) return { server, found: true, ok: false, missing: [], checked: false, error: 'сервер выключен в настройках' };
      if (!probe) return { server, found: true, ok: false, missing: [], checked: false, health: mcp.health(server) };
      try {
        const tools = (await mcp.listTools(server)).map((x) => x.name);
        const missing = need.filter((n) => n && !tools.includes(n));
        mcp.recordHealth(server, true);
        return { server, found: true, ok: !missing.length, missing, checked: true, checkedAt: Date.now() };
      } catch (e) {
        mcp.recordHealth(server, false);
        return { server, found: true, ok: false, missing: [], checked: true, checkedAt: Date.now(), error: e.message };
      }
    };
    const t = config.integrations.tasks || {};
    const p = config.integrations.pr || {};
    const [tasks, pr] = await Promise.all([check('tasks', t.server, [t.tools?.find, t.tools?.get]), check('pr', p.server, [p.tool])]);
    return { tasks, pr, servers: Object.keys(defs).filter((n) => n !== 'harness' && defs[n].enabled).sort() };
  });
  route('POST', '/api/notifications/read-all', () => {
    for (const n of db.notifications) {
      if (!n.read) {
        n.read = true;
        bus.send({ t: 'notify', n });
      }
    }
    store.save();
  });
  route('POST', '/api/notifications/:id/read', ({ params }) => {
    const n = db.notifications.find((x) => x.id === params.id) || fail(404, `уведомление ${params.id} не найдено`);
    n.read = true;
    store.save();
    bus.send({ t: 'notify', n });
    return n;
  });

  // agent-facing orchestration API
  route('GET', '/api/agent/tools', ({ req }) => {
    if (req.harnessActor) sessions.mcpSeen(callerId(req));
    return orch.toolsFor(callerId(req), !!req.harnessActor); // per caller: a depth-limited sub-agent has no `agent`
  });
  route('GET', '/api/agent/worker_wait', ({ query, req }) => orch.waitRun(check(query, { sessionId: 'string' }).sessionId, query.timeoutMs, { release: query.release === '1', caller: callerId(req), scoped: !!req.harnessActor, stillAuthorized: req.harnessActor ? () => !!agentActor(req) : null }));
  // the asking session's own `ask` call waits here for the answer (harness-mcp polls it; stateless across restarts)
  route('GET', '/api/agent/ask_wait', ({ query, req }) => orch.askWait(callerId(req) || fail(400, 'нужен заголовок x-harness-session'), query.timeoutMs, query.questionId, req.harnessActor ? () => !!agentActor(req) : null));
  route('POST', '/api/agent/steer_response', ({ body, req }) => {
    if (!req.harnessActor) return null;
    const { tool, input } = check(body, { tool: 'string' });
    return sessions.reserveSteerReply(req.harnessActor, tool, input);
  });
  route('POST', '/api/agent/:tool', ({ params, body, req }) => {
    if (req.harnessActor) sessions.mcpSeen(callerId(req));
    return orch.call(params.tool, body, callerId(req), !!req.harnessActor, req.harnessActor ? () => agentActor(req) === req.harnessActor : null);
  });

  // ---- http ----
  let vite = null;
  const distDir = path.join(root, 'web', 'dist');
  const injectToken = (html) => html.replace('</head>', `<meta name="harness-token" content="${store.token}"></head>`);

  function sendHtml(res, html) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  }

  async function serveIndex(res, pathname) {
    if (vite) {
      const html = await vite.transformIndexHtml(pathname, fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8'));
      return sendHtml(res, injectToken(html));
    }
    const index = path.join(distDir, 'index.html');
    sendHtml(res, fs.existsSync(index) ? injectToken(fs.readFileSync(index, 'utf8')) : NO_BUILD_HTML);
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'метод не поддерживается' });
    let file;
    try {
      file = path.join(distDir, decodeURIComponent(pathname));
    } catch {
      return sendJson(res, 400, { error: 'неверный путь' });
    }
    const rel = path.relative(distDir, file);
    if (!rel.startsWith('..') && !path.isAbsolute(rel) && rel !== 'index.html' && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'x-content-type-options': 'nosniff' });
      return fs.createReadStream(file).pipe(res);
    }
    if (path.extname(pathname) && pathname !== '/index.html') return sendJson(res, 404, { error: 'не найдено' });
    return serveIndex(res, pathname);
  }

  /** GET /api/fs/raw?cwd=&path= — an image for a chat thumbnail; `?token=` works too (an <img src> sends no headers). */
  function serveRaw(req, res, u) {
    if (!tokenOk(req.headers['x-harness-token'] ?? u.searchParams.get('token') ?? undefined)) return sendJson(res, 401, { error: 'нет токена или он неверный' });
    const q = check(Object.fromEntries(u.searchParams), { cwd: 'string', path: 'string' });
    const extra = db.sessions.filter((s) => s.cwd && samePath(s.cwd, q.cwd)).flatMap((s) => [...(s.includeDirs || []), sessions.attachmentsDir(s.id)]);
    const f = wfs.rawImage([q.cwd, ...extra], q.path);
    const etag = `"${f.size}-${Math.floor(f.mtimeMs)}"`;
    const headers = {
      'content-type': f.type, etag, 'last-modified': new Date(f.mtimeMs).toUTCString(), 'cache-control': 'private, no-cache',
      'x-content-type-options': 'nosniff', ...(f.type === 'image/svg+xml' ? { 'content-security-policy': 'sandbox' } : {}),
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, { ...headers, 'content-length': f.size });
    return fs.createReadStream(f.abs).pipe(res);
  }

  /**
   * POST /api/sessions/:id/attachments?name= (raw bytes): a file attached in the composer («+», the system file dialog) or
   * a pasted screenshot, saved in the chat's own folder → { path }. Raw bytes, not JSON: a file is bigger than MAX_BODY as
   * base64. The browser never tells a picked file's real path, hence the copy.
   */
  async function serveUpload(req, res, sid, u) {
    if (!tokenOk(req.headers['x-harness-token'])) return sendJson(res, 401, { error: 'нет x-harness-token или он неверный' });
    const dir = sessions.attachmentsDir(sid); // 404 for an unknown chat
    // the name as given, minus what a file system refuses or uses to climb (a separator, «..» stays a plain name)
    const name = path.basename(String(u.searchParams.get('name') || 'file')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(-120) || 'file';
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > wfs.RAW_MAX) fail(413, `файл больше ${wfs.RAW_MAX / 1024 / 1024} МБ`);
      chunks.push(c);
    }
    if (!size) fail(400, 'пустой файл');
    const clipboard = u.searchParams.get('clipboard');
    if (clipboard !== null) return sendJson(res, 200, storeClipboard(dir, clipboard, Buffer.concat(chunks)));
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    let file = path.join(dir, `${stamp}-${name}`);
    for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${stamp}-${n}-${name}`);
    fs.writeFileSync(file, Buffer.concat(chunks));
    return sendJson(res, 200, { path: file });
  }

  const server = http.createServer(async (req, res) => {
    const port = server.address()?.port;
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
    if (!allowed.includes(String(req.headers.host).toLowerCase())) return sendJson(res, 403, { error: 'запрещённый Host' });
    let u;
    try {
      u = new URL(req.url, 'http://localhost');
    } catch {
      return sendJson(res, 400, { error: 'неверный адрес' });
    }
    try {
      // liveness for the single-instance lock: no token (it proves nothing secret), still behind the Host guard
      if (u.pathname === '/api/health') {
        const identity = runtimeControl.identity();
        const challenge = u.searchParams.get('challenge');
        return sendJson(res, 200, { ok: true, ready, ...identity,
          ...(/^[a-f0-9]{32}$/.test(challenge) && { proof: runtimeProof(store.token, challenge, identity) }) });
      }
      if (u.pathname === '/api/fs/raw' && req.method === 'GET') return serveRaw(req, res, u);
      const upload = req.method === 'POST' && /^\/api\/sessions\/([^/]+)\/attachments$/.exec(u.pathname);
      if (upload) return await serveUpload(req, res, decodeURIComponent(upload[1]), u);
      if (u.pathname === '/api' || u.pathname.startsWith('/api/')) {
        if (u.pathname === '/api/agent/credential' && req.method === 'POST') {
          return sendJson(res, 200, bridgeLease(req));
        }
        if (!tokenOk(req.headers['x-harness-token'])) {
          if (u.pathname.startsWith('/api/agent/')) req.harnessActor = agentActor(req);
          if (!req.harnessActor && u.pathname.startsWith('/api/agent/') && pendingReattach(req)) {
            return sendJson(res, 503, { error: 'Сессия ещё переподключается', retryable: true, execution: 'not_executed' });
          }
          if (!req.harnessActor) return sendJson(res, 401, { error: 'нет x-harness-token или он неверный' });
        }
        if (!ready && u.pathname.startsWith('/api/runtime/')) return sendJson(res, 503, { error: 'Harness запускается' });
        const candidates = routes.map((r) => ({ r, m: u.pathname.match(r.re) })).filter((x) => x.m);
        if (!candidates.length) return sendJson(res, 404, { error: `нет такого маршрута: ${u.pathname}` });
        const hit = candidates.find((x) => x.r.method === req.method);
        if (!hit) return sendJson(res, 405, { error: 'метод не поддерживается' });
        const editorPut = req.method === 'PUT' && u.pathname === '/api/fs/file';
        const body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readBody(req, editorPut ? 6 * wfs.MAX_TEXT + MAX_BODY : MAX_BODY).catch(error => {
          if (hit.m.groups?.tool && error.status === 400) error.details = { code: 'INVALID_ARGUMENTS', execution: 'not_executed',
            missing: [], invalid: [{ field: '$', expected: 'object' }], retry: 'after_correction', hint: 'Передайте аргументы одним JSON-объектом.' };
          throw error;
        });
        const decode = (v) => { try { return decodeURIComponent(v); } catch { return fail(400, `неверная %-кодировка в адресе: ${v}`); } };
        const params = Object.fromEntries(Object.entries(hit.m.groups || {}).map(([k, v]) => [k, decode(v)]));
        if (params.id && /^\/api\/sessions\/[^/]+(?:\/|$)/.test(u.pathname) && req.method !== 'DELETE') {
          params.id = sessions.continuityId(params.id);
        }
        const call = () => {
          if (req.harnessActor && !agentActor(req)) fail(401, 'Попытка MCP уже завершилась');
          return hit.r.handler({ req, body, params, query: Object.fromEntries(u.searchParams) });
        };
        const jobId = req.headers['x-job-id'];
        const result = await runtimeControl.run(u.pathname, req.method, req, body, () =>
          typeof jobId === 'string' && JOB_ID_RE.test(jobId) ? runJob({ id: jobId, title: hit.r.title, send: bus.send }, call) : call());
        return sendJson(res, 200, result);
      }
      if (vite) {
        return vite.middlewares(req, res, (err) => (err ? sendJson(res, 500, { error: err.message }) : serveIndex(res, u.pathname).catch((e) => sendJson(res, 500, { error: e.message }))));
      }
      return serveStatic(req, res, u.pathname);
    } catch (e) {
      const status = Number.isInteger(e.status) ? e.status : 500;
      if (!Number.isInteger(e.status)) console.error(`[harness] ${req.method} ${u.pathname}:`, e);
      if (!res.headersSent) sendJson(res, status, { error: e.message || String(e), ...(e.details || {}) });
      else res.end();
    }
  });

  // ---- websocket ----
  server.on('upgrade', (req, socket, head) => {
    let u;
    try {
      u = new URL(req.url, 'http://localhost');
    } catch {
      return socket.destroy();
    }
    if (u.pathname !== '/ws') {
      if (!vite) socket.destroy(); // with --dev, Vite's HMR server handles its own upgrade requests
      return;
    }
    const port = server.address()?.port;
    const host = String(req.headers.host).toLowerCase();
    const hostOk = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host);
    let originOk = true;
    if (req.headers.origin) {
      try { originOk = new URL(req.headers.origin).host.toLowerCase() === host; } catch { originOk = false; }
    }
    if (!hostOk || !originOk || !tokenOk(u.searchParams.get('token'))) {
      socket.write(`HTTP/1.1 ${hostOk && originOk ? '401 Unauthorized' : '403 Forbidden'}\r\nConnection: close\r\n\r\n`);
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  if (opts.dev) {
    const { createServer } = await import('vite');
    vite = await createServer({
      configFile: path.join(root, 'vite.config.js'),
      root: path.join(root, 'web'),
      server: { middlewareMode: true, hmr: { server } },
      appType: 'custom',
    });
  }

  if (opts.demo) seedDemoTasks({ db, tasks, store });
  port ??= config.port ?? 4777;
  await new Promise((resolve, reject) => {
    server.once('error', (e) => {
      void sessions.close();
      store.discard();
      if (e.code !== 'EADDRINUSE') return reject(e);
      const hint = process.platform === 'win32' ? `netstat -ano | findstr :${port}` : `lsof -i :${port}`;
      reject(Object.assign(new Error(`Порт ${port} уже занят (старый harness?). Найдите процесс: ${hint} — или задайте "port" в harness.config.local.json.`), { code: 'EADDRINUSE' }));
    });
    server.listen(port, config.host, () => resolve());
  });
  const actualPort = server.address().port;
  url = `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${actualPort}`;
  let closing;
  const service = {
    url,
    port: actualPort,
    token: store.token,
    /** synchronous write of everything pending (signal handlers) */
    flush: () => store.flush(),
    config,
    close: () => closing ??= closeService(),
  };
  async function closeService() {
    runtimeControl.close();
    clearInterval(syncTimer);
    clearInterval(prTimer);
    clearInterval(sddTimer);
    clearInterval(adoptTimer);
    clearInterval(linkTimer);
    await catalog.close();
    orch.closeWaits();
    await sessions.close(); // terminals really gone: exiting while Windows still closes one hangs the process
    mcp.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
    await vite?.close();
    // stop accepting first, then drop what is open: a request that came in between (an agent's MCP bridge still
    // polling) kept server.close waiting for good — and a last guard never waits more than 5 s
    await new Promise((r) => {
      const t = setTimeout(r, 5000);
      server.close(() => { clearTimeout(t); r(); });
      server.closeAllConnections?.();
    });
    store.close();
    try {
      if (JSON.parse(fs.readFileSync(serverJson, 'utf8')).pid === process.pid) fs.rmSync(serverJson, { force: true });
    } catch {}
  }
  try {
    writeAtomic(serverJson, JSON.stringify({ url, pid: process.pid }));
    schedulePrs();
    // turns that kept running while the harness was down (needs the URL for follow-up turns), queues, terminals, reviews
    await sessions.resumeRuns();
    orch.resumeWaits();
    resumingAttempts = false;
    orch.resumeReviews();
    orch.resumeChecks();
    orch.resumePlans();
    orch.resumeTargetDelivery();
    scheduleSync();
    // best-effort: folders renamed to *.stale-<ts> by earlier deletions (files held by antivirus/indexer)
    for (const dir of [config.dataDir, path.join(config.dataDir, 'runs'), ...db.workspaces.map((w) => git.worktreeRootFor(w.path, config.worktreeRoot))]) {
      git.sweepStale(dir);
    }
  } catch (error) {
    store.discard();
    await service.close();
    throw error;
  }
  ready = true;
  return service;
}

/**
 * One harness per data dir. A live pid in <dataDir>/server.json is a conflict only if that harness answers
 * /api/health as that pid within 1 s; otherwise the lock is stale (crash, reused pid) and is taken over.
 */
async function assertSingleInstance(serverJson, dataDir) {
  let other;
  try {
    other = JSON.parse(fs.readFileSync(serverJson, 'utf8'));
  } catch {
    return;
  }
  if (!Number.isSafeInteger(other?.pid) || other.pid <= 0 || other.pid === process.pid || !isAlive(other.pid) || !localOrigin(other.url)) return;
  let health = null;
  try {
    health = await (await fetch(`${other.url}/api/health`, { signal: AbortSignal.timeout(1000), redirect: 'error' })).json();
  } catch {}
  if (health?.ok !== true || health.pid !== other.pid) return;
  if (health.dataDir != null && (typeof health.dataDir !== 'string' || !samePath(health.dataDir, dataDir))) return;
  throw Object.assign(new Error(`Другой harness (pid ${other.pid}, ${other.url}) уже работает с ${dataDir}. Остановите его или используйте другой dataDir.`), { code: 'ELOCKED' });
}

/** Whether the launcher found the package identity and where (the shim); never the value itself. */
function identityView(a) {
  try {
    const env = launchers[a.launcher]?.resolve(a)?.env || {};
    return { found: !!env.GIGACODE_PACKAGE_IDENTITY, source: env.GIGACODE_PACKAGE_LAUNCHER ?? null };
  } catch {
    return { found: false, source: null };
  }
}

/** { ok, command, node, entry, identity: boolean } of an agent's launcher resolution, or { ok: false, error }. */
function resolveAgentView(a) {
  const configured = a.launcher === 'gigacode' ? gigacodeCommand(a).command : null;
  const located = typeof configured === 'string' ? locate(configured) : null;
  try {
    const r = launchers[a.launcher]?.resolve(a);
    if (!r) return { ok: false, identity: false, error: `неизвестный лаунчер «${a.launcher}»` };
    const entry = r.args.filter((x) => /\.[cm]?js$/i.test(x)).pop() ?? null;
    return {
      ok: true,
      found: true,
      command: r.env?.GIGACODE_PACKAGE_LAUNCHER || (entry ? null : r.file),
      node: entry ? r.file : null,
      entry,
      identity: !!r.env?.GIGACODE_PACKAGE_IDENTITY,
    };
  } catch (e) {
    return { ok: false, found: !!located, ...(located && { command: located }), identity: false, error: e.message };
  }
}

/** Resolved config for humans: paths and whether they exist, modes, refresh, secret NAMES (never values). */
export function describeConfig(config) {
  const ex = (p) => (p ? { path: p, exists: fs.existsSync(p) } : null);
  const from = process.env.CONSOLE_MCP_SETTINGS || config.mcpServersFrom;
  return {
    configFile: ex(config.configFile),
    localConfigFile: ex(config.localConfigFile),
    dataDir: ex(config.dataDir),
    worktreeRoot: config.worktreeRoot ?? null,
    shell: config.shell,
    defaultAgent: config.defaultAgent,
    agents: Object.fromEntries(Object.entries(config.agents).map(([id, a]) => {
      let resolved;
      try {
        const r = launchers[a.launcher]?.resolve(a);
        resolved = r ? { file: ex(r.file), args: r.args } : { error: `неизвестный лаунчер «${a.launcher}»` };
      } catch (e) {
        resolved = { error: e.message };
      }
      const command = a.launcher === 'gigacode' ? gigacodeCommand(a) : { command: a.command ?? launchers[a.launcher]?.defaults.command ?? null, reason: a.command ? 'configured' : 'launcher default' };
      return [id, { launcher: a.launcher, enabled: a.enabled !== false, approvalMode: a.approvalMode ?? null, approvalModes: a.approvalModes || [], command, resolved, identity: identityView(a) }];
    })),
    tasks: { enabled: !!config.integrations.tasks?.enabled, server: config.integrations.tasks?.server ?? null, refreshSec: config.integrations.tasks?.refreshSec ?? 0 },
    mcpServersFrom: from ? ex(path.resolve(config.root, expandHome(from))) : null,
    mcpServers: Object.keys(serverDefs(config)),
    secretsFile: ex(secretsFile(config)),
    secretNames: [...loadSecrets(config).values()].map((x) => x.name),
    literalSecretWarnings: findLiteralSecrets(config),
  };
}

/**
 * «Can this machine run the harness?» — the checks a fresh install can fail on, each with what to do about it.
 * @returns {{ ok: boolean, checks: { name: string, ok: boolean, detail: string }[] }}
 */
export function checkSetup(config, { nodeVersion = process.versions.node } = {}) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  const major = Number(String(nodeVersion).split('.')[0]);
  add('node', major >= 22, `node ${nodeVersion}${major >= 22 ? '' : ' — нужен Node >= 22 (/docs/GUIDE.md → «Быстрый старт»)'}`);
  add('ui build', fs.existsSync(path.join(config.root, 'web', 'dist', 'index.html')),
    fs.existsSync(path.join(config.root, 'web', 'dist', 'index.html')) ? 'web/dist собран' : 'web/dist нет — выполните npm run build (или npm run dev)');
  const enabled = Object.entries(config.agents || {}).filter(([, a]) => a?.enabled !== false);
  add('agents', enabled.length > 0, enabled.length ? `включены: ${enabled.map(([id]) => id).join(', ')}` : 'нет ни одного включённого агента');
  for (const [id, a] of enabled) {
    // mock is the demo agent and needs nothing installed; for the rest an unresolved launcher is what a fresh machine hits
    if (a.launcher === 'mock') continue;
    const view = resolveAgentView(a);
    add(`agent ${id}`, view.ok, view.ok ? `${view.node ?? view.command ?? ''}${view.entry ? ` ${view.entry}` : ''}` : `${view.error} (agents.${id}.command в harness.config.local.json)`);
  }
  const from = process.env.CONSOLE_MCP_SETTINGS || config.mcpServersFrom;
  if (from) {
    const file = path.resolve(config.root, expandHome(from));
    add('user MCP settings', fs.existsSync(file),
      fs.existsSync(file) ? `${file} (серверы оттуда сливаются с своими)` : `${file} нет — это нормально: MCP будут только свои. Свой файл задайте в mcpServersFrom или CONSOLE_MCP_SETTINGS`);
  }
  const defs = serverDefs(config);
  for (const [name, def] of Object.entries(defs)) {
    const where = def.transport === 'http' ? def.url : [def.command, ...(def.args || [])].filter(Boolean).join(' ');
    add(`mcp ${name}`, true, where || 'пустое определение');
  }
  return { ok: checks.every((c) => c.ok), checks };
}

const isMain = process.argv[1] && samePath(fileURLToPath(import.meta.url), process.argv[1]);
if (isMain && process.argv.includes('--print-config')) {
  console.log(JSON.stringify(describeConfig(loadConfig()), null, 2));
} else if (isMain && process.argv.includes('--check')) {
  const result = checkSetup(loadConfig());
  for (const c of result.checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'}  ${c.name}: ${c.detail}`);
  console.log(result.ok ? 'Готово к запуску.' : 'Есть пункты, без которых харнес не запустится (см. FAIL выше).');
  process.exit(result.ok ? 0 : 1);
} else if (isMain) {
  const dev = process.argv.includes('--dev');
  const demo = process.argv.includes('--demo');
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
  const port = arg('--port') === undefined ? undefined : Number(arg('--port'));
  if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port < 65536)) {
    console.error(`--port: нужен номер порта, получено «${arg('--port')}»`);
    process.exit(2);
  }
  startServer({ dev, demo, port, dataDir: arg('--data-dir'), onRuntimeShutdown: () => process.exit(0) }).then((srv) => {
    console.log(`Harness running at ${srv.url}${dev ? ' (dev, Vite middleware)' : ''}${demo ? ' (offline demo: mock agent, fixture tracker and PR service)' : ''}`);
    const shutdown = () => {
      srv.flush(); // synchronously first: the async close below may not finish before a second signal
      srv.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }, (e) => {
    console.error(`Harness failed to start: ${e.message}`);
    process.exit(1);
  });
}
