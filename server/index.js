// HTTP server: security (Host + token), REST router, WebSocket, static web/dist (or Vite middleware with --dev).
// Usage: node server/index.js [--dev] [--demo] [--print-config] [--check]
// Programmatic: startServer({ root, configOverrides, configFile, dataDir, port, dev })
import { diagnostics } from './diagnostics.js';
import { workflowSkillActivity } from './transcript-view.js';
import { samePath } from './workspace-paths.js';
import { portableKey } from './write-scope.js';
import { storeClipboard } from './clipboard-attachments.js';
import { accessError, isSharingViolation } from './access-errors.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { deriveMcpToken, validMcpLease } from './mcp-lease.js';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { observeLocalUi } from './ui-build.js';
import { ACP_POOL_DEFAULTS, validAcpLimit, loadConfig, CODE_ROOT, deepMerge, readJsonFile, findLiteralSecrets, expandHome, normalizeModels, appVersion, effectiveTransport } from './config.js';
import { createStore, writeAtomic } from './store.js';
import { createRuntimeControl, monitorRuntimeExit, readRuntimeHealth, readRuntimeRecord, runtimeProof } from './runtime-control.js';
import { validMemoryBudget } from './execution-admission.js';
import { createBus } from './bus.js';
import { attachLiveStreams } from './live-streams.js';
import { createTasks, STATUSES } from './tasks.js';
import { createSessions } from './sessions.js';
import { discoverSddWorkflows, profileSkillChoices } from './sdd-workflows.js';
import { createWorkRouting } from './work-routing.js';
import { createOrchestration } from './orchestration.js';
import { smartEnabled, smartFeatureKeys } from './smart-features.js';
import * as git from './git.js';
import { createCommitScope } from './commit-scope.js';
import * as wfs from './fs.js';
import { createMcpManager, loadSecrets, secretsFile, serverDefs, serversFromFile } from './mcp-client.js';
import { registerMcpSettings } from './mcp-settings.js';
import { composerCatalog, extensionCatalog } from './extension-catalog.js';
import { launchers, gigacodeCommand, profileAccessRules } from './launchers.js';
import { isAlive, locate, processStartTime } from './runner.js';
import { connectionKey, connectionView, versionProbe } from './agent-connection.js';
import { createModelCatalog, gradeChoices, scanModelRefs, GRADES } from './models.js';
import { suggestCheck } from './checks.js';
import { createProjectSettings } from './project-settings.js';
import { mergeGitConventions } from './git-conventions.js';
import { runJob, jobStep, JOB_ID_RE } from './jobs.js';
import { DEMO_PORT, demoOverrides, seedDemoRepos, seedDemoTasks } from './demo.js';
import { getExternal, settleClosedTasks } from './integrations/tasks.js';
import { pendingMutations, resolveMutation } from './integrations/mutations.js';
import { prEnabled } from './integrations/pr.js';
import { check, fail, pick } from './route-validation.js';
import { tokenSnapshot } from './token-usage.js';
import { registerWorkspaceRoutes } from './workspace-routes.js';
import { registerTaskRoutes } from './task-routes.js';
import { registerHandoffRoutes } from './handoff-routes.js';
import { registerSessionRoutes } from './session-routes.js';
import { discoverShells, shellProfiles } from './shell-profiles.js';
import { terminalIcons } from './terminal-icons.js';
import { registerGitRoutes } from './git-routes.js';
import { registerPrRoutes } from './pr-routes.js';
import { registerHistoryRoutes } from './history-routes.js';
import { registerFileRoutes } from './file-routes.js';

const MAX_BODY = 1024 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.map': 'application/json', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};
const NO_BUILD_HTML = '<!doctype html><meta charset="utf-8"><title>Harness</title><body style="font-family:sans-serif;padding:2rem"><h1>UI is not built</h1><p>Run <code>npm run build</code> (or start with <code>npm run dev</code>) and reload.</p></body>';
// optional API groups this server implements (docs/ARCHITECTURE.md "Feature flags"); a flag ships with its route
export const FEATURES = [...(process.platform === 'win32' ? ['copy-file'] : []), 'queue-send-one', 'agent-access-rules', 'composer-catalog', 'launch-autonomy', 'memory-reclaim', 'assistant-reply', 'reply-excerpt', 'handoff-task-ids', 'routed-delivery', 'workspace-create', 'workspace-first-chat', 'branches', 'fs-search', 'pr-status', 'agent-info', 'workflow-tools', 'models-refresh', 'tracker-links', 'board-columns', 'review-loop',
  'subagents', 'virtual-sessions', 'worker-run', 'skills-install', 'demo', 'worktree-meta', 'open', 'sdd', 'health', 'folders', 'include-dirs', 'questions', 'permissions', 'activity', 'rework', 'fs-raw', 'tracker-import', 'pr-decline', 'task-suggest', 'recovery', 'acp', 'worktree-lazy', 'cli-history', 'prs-mine', 'git-generate', 'git-via-agent', 'git-stage', 'handoff', 'release-resolve', 'cli-adopt', 'handoff-dry-run', 'integrations-check', 'pick-folder', 'checks', 'revive', 'bind-task', 'open-file', 'pr-actions', 'pr-detail', 'pin', 'mcp-connections', 'agent-reconnect', 'cli-live', 'review-retry', 'prs-filters', 'pr-exact-status', 'git-compare'];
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
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export { garbled } from './route-validation.js';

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

// Unscoped agent APIs have no project cwd. Check the shipped leaf as well as its directory.
export function globalAgentPath(root, configured, entry = '') {
  const dir = expandHome(configured);
  if (!dir) return dir;
  if (path.isAbsolute(dir)) return entry ? path.join(dir, entry) : dir;
  if (typeof root !== 'string' || !path.isAbsolute(root)) fail(400, 'Нужен абсолютный корень Harness');
  const parts = [dir, entry].flatMap(value => value.split(/[\\/]/)).filter(part => part && part !== '.');
  if (parts.length) portableKey(parts.join('/'));
  let current = fs.realpathSync.native(root);
  if (!samePath(root, current) || !fs.statSync(current).isDirectory()) fail(400, 'Нужна обычная папка корня Harness без ссылок');
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    const file = entry && i === parts.length - 1;
    if (stat.isSymbolicLink() || !samePath(fs.realpathSync.native(current), current) ||
        (file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      fail(409, 'Относительный путь агента должен вести к обычному файлу или папке без ссылок');
    }
  }
  return current;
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
  const config = loadConfig({ root, overrides, dataDir, configFile: opts.configFile,
    localConfigFile: opts.demo ? path.join(dataDir, 'demo.config.local.json') : undefined });
  const literal = findLiteralSecrets(config);
  if (literal.length) {
    console.warn(`\n!!! WARNING: config values look like literal credentials: ${literal.join(', ')}\n!!! Move them to the secrets file (${secretsFile(config)}) and reference them as $secret:<scope>/<name>.\n`);
  }
  const serverJson = path.join(config.dataDir, 'server.json');
  await assertSingleInstance(config.dataDir);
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
  const runtimeVersion = appVersion(root);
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
    queueMicrotask(() => sessions.modelChoicesChanged(agent, change));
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
  const updateActivityOwners = () => [sessions, orch, tracker, prs, closeFiles, closeHistory];
  const updateProbesAvailable = () => updateActivityOwners().every(owner => typeof owner.hasUpdateActivity === 'function');
  const hasUpdateActivity = () => resumingAttempts || tracker.syncStatus().tasksSyncing ||
    Object.keys(config.agents).some(agent => catalog.info(agent).running) ||
    updateActivityOwners().some(owner => owner.hasUpdateActivity() !== false);
  const runtimeControl = createRuntimeControl({ store, config, sessions, hasUpdateActivity, updateProbesAvailable, resourceOptions: opts.resourceOptions, getUrl: () => url, shutdown: async () => {
    await service.close();
    opts.onRuntimeShutdown?.();
  } });
  catalog.useAcp((agent, text) => sessions.acpPrompt(agent, text)); // /models on a warm ACP process when there is one
  const routing = createWorkRouting({ store, sessions, config, projectSettings });
  const mcp = createMcpManager(config);
  const usesOneWork = (task) => {
    const tracker = config.integrations?.tasks;
    return !!(task?.externalId && tracker?.enabled && tracker.format === 'onework-markdown' && task.source === (tracker.source || tracker.server));
  };
  async function refreshTaskSources(task) {
    if (!usesOneWork(task)) return task;
    const { source, externalId, sourceSnapshot } = task;
    try {
      await getExternal({ config, mcp, tasks, task });
    } catch (error) {
      if (task.externalId === externalId && task.source === source && task.sourceSnapshot === sourceSnapshot) {
        tasks.update(task.id, { sourceSnapshot: { ...sourceSnapshot, status: 'unavailable' } }, 'harness');
      }
      throw error;
    }
    return tasks.get(task.id);
  }
  const commitScope = createCommitScope({ store, sessions, config });
  const orch = createOrchestration({ config, store, bus, tasks, sessions, routing, projectSettings, mcp, commitScope,
    refreshTask: refreshTaskSources, addWorkspace: (p) => addWorkspace(p), inspectTargets: (...args) => intake.inspectTargets(...args), proposeTargets: (...args) => intake.proposeReleaseTargets(...args) });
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
        allowedGrades: a.settings?.agents?.allowedGrades ?? [...gradeChoices(a).keys()],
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
        ...(a.launcher === 'gigacode' && {
          startupInstructions: typeof a.startupInstructions === 'string' ? a.startupInstructions : '',
          startupSkills: Array.isArray(a.startupSkills) ? a.startupSkills.filter(name => typeof name === 'string') : [],
        }),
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
      git: { ...pick(config.git, GIT_KEYS), autoFetch: git.autoFetchEnabled(config.git.autoFetch) ? config.git.autoFetch : 'off',
        baseByWorkspace: db.prefs?.baseByWorkspace || {},
        conventionsByWorkspace: db.prefs?.conventionsByWorkspace || {},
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
      terminal: {
        defaultProfile: db.prefs?.terminal?.defaultProfile ?? null,
        byWorkspace: Object.fromEntries(db.workspaces.filter(w => w.kind !== 'root' && db.prefs?.terminal?.byWorkspace?.[w.id])
          .map(w => [w.id, db.prefs.terminal.byWorkspace[w.id]])),
      },
      sessions: { autoArchiveDays: config.sessions.autoArchiveDays, purgeArchivedDays: config.sessions.purgeArchivedDays ?? 0 },
      history: { adopt: config.history.adopt !== false, adoptDays: config.history.adoptDays },
      // «Разрешать всегда в этом проекте»: allow-list patterns per workspace id (stored in the db, not the config)
      permissions: { allowedToolsByWorkspace: db.prefs?.allowedToolsByWorkspace || {} },
      // «Проверка перед готово»: what the harness runs in a worker's worktree after it reports; `suggested` from the repo's files
      checks: {
        byWorkspace: Object.fromEntries(db.workspaces.filter(w => !w.kind && db.prefs?.checksByWorkspace?.[w.id])
          .map(w => [w.id, db.prefs.checksByWorkspace[w.id]])),
        maxRounds: config.checks?.maxRounds ?? 2, timeoutMin: config.checks?.timeoutMin ?? 15,
        suggested: Object.fromEntries(db.workspaces.filter((w) => !w.kind && w.isGit).map((w) => [w.id, suggestCheck(w.path)]).filter(([, c]) => c)),
      },
      recovery: { autoResume: !!config.recovery.autoResume, message: config.recovery.message },
      // how long a person's message waits for a step that only waits for sub-agents (0 = until the step ends by itself)
      chat: { steerAfterMs: config.chat?.steerAfterMs ?? 0 },
      ide: config.ide ?? null,
      orchestration: {
        reviewMode: config.orchestration.reviewMode, subagents: config.orchestration.subagents, workerMayCommit: !!config.orchestration.workerMayCommit, review: config.orchestration.review,
        defaultAutonomy: config.orchestration.defaultAutonomy, strategy: config.orchestration.strategy, depthPreference: config.orchestration.depthPreference, reviewPreference: config.orchestration.reviewPreference,
        maxActiveWorkers: config.orchestration.maxActiveWorkers, maxWorkersPerTask: config.orchestration.maxWorkersPerTask,
        maxConcurrentChecks: config.orchestration.maxConcurrentChecks, minFreeMemoryMiB: config.orchestration.minFreeMemoryMiB,
        memoryBudgetMiB: config.orchestration.memoryBudgetMiB,
        workAreaDefault: db.prefs?.workAreaDefault ?? '',
        workAreaByWorkspace: Object.fromEntries(db.workspaces.filter(w => !w.kind && db.prefs?.workAreaByWorkspace?.[w.id] !== undefined)
          .map(w => [w.id, db.prefs.workAreaByWorkspace[w.id]])),
        subagentRetention: config.orchestration.subagentRetention,
        showFinishedSubagents: config.orchestration.showFinishedSubagents ?? config.orchestration.subagentRetention === 'keep',
        maxSubagentDepth: config.orchestration.maxSubagentDepth,
        subagentMcpExclude: config.orchestration.subagentMcpExclude || [],
        planCheck: config.orchestration.planCheck !== false,
        smartFeatures: Object.fromEntries(smartFeatureKeys.map((key) => [key,
          smartEnabled(config, key) && (key !== 'followThrough' || config.orchestration.planCheck !== false)])),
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
    if ('startupInstructions' in a) {
      const value = a.startupInstructions;
      if (cur.launcher !== 'gigacode' || typeof value !== 'string' || value.length > 4096 || value.includes('\0')) {
        fail(400, where('startupInstructions') + ': укажите до 4096 символов для профиля GigaCode');
      }
      p.startupInstructions = value;
    }
    if ('startupSkills' in a) {
      const field = where('startupSkills');
      const list = a.startupSkills;
      if (cur.launcher !== 'gigacode' || cur.enabled === false || !smartEnabled(config, 'skills')) {
        fail(400, `${field}: настройка недоступна для этого профиля`);
      }
      if (!isStrList(list) || list.length > 12 || new Set(list).size !== list.length ||
          list.some(name => name.trim() !== name || !/^[a-z0-9][a-z0-9_.-]{0,79}(?::[a-z0-9][a-z0-9_.-]{0,79})?$/i.test(name))) {
        fail(400, `${field}: выберите до 12 точных имён методик без повторов`);
      }
      const previous = new Set(Array.isArray(cur.startupSkills) ? cur.startupSkills : []);
      const added = list.filter(name => !previous.has(name));
      if (added.length) {
        const choices = new Set(profileSkillChoices(cur));
        if (added.some(name => !choices.has(name))) fail(400, `${field}: обновите каталог и выберите доступные методики`);
      }
      p.startupSkills = list;
    }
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
        if (!Object.hasOwn(serverDefs(config), p.server)) fail(400, 'Выберите существующее подключение к трекеру задач');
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
        if (!Object.hasOwn(serverDefs(config), server)) fail(400, 'Выберите существующее подключение для пулл-реквестов');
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
    for (const [key, choices] of Object.entries({ defaultAutonomy: ['consult', 'independent', 'no_questions'], strategy: ['adaptive', 'solo', 'team', 'plan'],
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
    if ('memoryBudgetMiB' in o) {
      if (!validMemoryBudget(o.memoryBudgetMiB)) fail(400, 'memoryBudgetMiB: 0 (авто) или целое число 512–262144 МиБ');
      p.memoryBudgetMiB = o.memoryBudgetMiB;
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
      // Older clients send only the flag. New forms may echo its previous value alongside the selected mode.
      if (!('subagents' in o)) p.subagents = o.blockBuiltinAgent ? 'harness' : 'builtin';
    }
    if ('planCheck' in o) {
      if (typeof o.planCheck !== 'boolean') fail(400, 'orchestration.planCheck: нужно true или false');
      p.planCheck = o.planCheck;
    }
    if ('smartFeatures' in o) {
      if (!isObj(o.smartFeatures)) fail(400, 'orchestration.smartFeatures: нужен объект');
      const entries = Object.entries(o.smartFeatures);
      for (const [key, value] of entries) {
        if (!smartFeatureKeys.includes(key)) fail(400, 'Неизвестная умная функция');
        if (typeof value !== 'boolean') fail(400, `orchestration.smartFeatures.${key}: нужно true или false`);
      }
      if (entries.length) p.smartFeatures = Object.fromEntries(entries);
      // Older profiles used planCheck for the same extra turn. Keep a previous opt-out until explicitly enabled.
      if (o.smartFeatures.followThrough === true && !('planCheck' in o) && config.orchestration.planCheck === false) p.planCheck = true;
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
    if (body.terminal !== undefined) {
      const terminal = body.terminal;
      if (!isObj(terminal) || Object.keys(terminal).some(k => k !== 'defaultProfile' && k !== 'byWorkspace') ||
          (terminal.byWorkspace !== undefined && !isObj(terminal.byWorkspace))) {
        fail(400, 'terminal: укажите defaultProfile или byWorkspace');
      }
      const profiles = new Set(discoverShells().map(p => p.id));
      const validate = id => {
        if (id !== null && !profiles.has(id)) fail(400, 'terminal: выберите доступную оболочку из списка или сбросьте выбор');
      };
      const byWorkspace = { ...db.prefs?.terminal?.byWorkspace };
      for (const [id, value] of Object.entries(terminal.byWorkspace ?? {})) {
        if (!db.workspaces.some(w => w.id === id && w.kind !== 'root')) fail(400, 'terminal: выберите существующий проект');
        validate(value);
        if (value === null) delete byWorkspace[id];
        else byWorkspace[id] = value;
      }
      const { defaultProfile = db.prefs?.terminal?.defaultProfile ?? null } = terminal;
      if (terminal.defaultProfile !== undefined) validate(defaultProfile);
      prefs.terminal = { defaultProfile, byWorkspace };
    }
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
        || k === 'conventionsByWorkspace'
        || (k === 'baseByWorkspace' && isObj(v) && Object.entries(v).every(([id, branch]) =>
          db.workspaces.some((w) => w.id === id && w.isGit && !w.kind) && (branch === null || validBranch(branch))))
        || (k === 'generateMessages' && typeof v === 'boolean')
        || (k === 'autoFetch' && ['off', 'create', 'active'].includes(v))
        || (k === 'generateTimeoutSec' && Number.isInteger(v) && v >= 10 && v <= 600)
        || (k === 'via' && ['agent', 'harness'].includes(v));
      if (!isObj(body.git) || !Object.entries(body.git).every(okKey)) {
        fail(400, `git: непустые строки для ${GIT_KEYS.join(', ')}; generateMessages: true/false; generateTimeoutSec: 10..600`);
      }
      const { baseByWorkspace, conventionsByWorkspace, ...settings } = body.git;
      if (conventionsByWorkspace !== undefined) prefs.conventionsByWorkspace = mergeGitConventions(db, conventionsByWorkspace);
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
      const byOk = c?.byWorkspace === undefined || (isObj(c.byWorkspace) && Object.entries(c.byWorkspace).every(([id, v]) =>
        (v === null || typeof v === 'string') && (db.workspaces.some(w => w.id === id && !w.kind) ||
          v === null && Object.hasOwn(db.prefs?.checksByWorkspace ?? {}, id))));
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
    if (body.orchestration !== undefined) {
      const settings = orchestrationPatch(body.orchestration);
      if (Object.keys(settings).length) patch.orchestration = settings;
      const { workAreaDefault, workAreaByWorkspace: areas } = body.orchestration;
      const validArea = value => typeof value === 'string' && value.length <= 1000;
      if (workAreaDefault !== undefined) {
        if (!validArea(workAreaDefault)) fail(400, 'Опишите общую зону работы в пределах 1000 символов');
        prefs.workAreaDefault = workAreaDefault.trim() ? workAreaDefault : '';
      }
      if (areas !== undefined) {
        if (!isObj(areas) || Object.entries(areas).some(([id, value]) => (value !== null && !validArea(value)) ||
            !db.workspaces.some(w => w.id === id && !w.kind))) fail(400, 'Выберите проект и опишите свою зону работы в пределах 1000 символов');
        const merged = { ...db.prefs?.workAreaByWorkspace, ...areas };
        // A cleared project inherits again. An explicit null opts out of the profile default.
        prefs.workAreaByWorkspace = Object.fromEntries(Object.entries(merged).filter(([, value]) => value === null || value.trim()));
      }
    }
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
    if (Object.keys(next).length) writeAtomic(config.localConfigFile, `${JSON.stringify(local, null, 2)}\n`);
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
    if (patch.integrations?.tasks || mcpServers || disabledMcp) tracker.scheduleSync();
    if (patch.integrations?.pr || mcpServers || disabledMcp) {
      prs.invalidate();
      prs.schedulePrs();
    }
    if (patch.workspaces) {
      await reloadWorkspaces();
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
    return { item, target: globalAgentPath(config.root, agentCfg[item.dirKey] || item.dir, item.to(name)) };
  }
  function shippedStatus(agentCfg, kind) {
    const textOf = file => {
      const text = fs.readFileSync(file, 'utf8');
      if (kind !== 'skills') return text;
      return (text.startsWith('\uFEFF') ? text.slice(1) : text).replaceAll('\r\n', '\n');
    };
    return Object.fromEntries(Object.keys(SHIPPED[kind]).map((name) => {
      const { item, target } = shippedTarget(agentCfg, kind, name);
      if (!fs.existsSync(target)) return [name, 'missing'];
      return [name, textOf(target) === textOf(item.from) ? 'installed' : 'different'];
    }));
  }
  /** Names of the person's own slash commands (<commandsDir>/<name>.md|.toml) and skills (<skillsDir>/<name>/SKILL.md); harness's own left out. */
  function userCommands(agentCfg) {
    const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
    const commandsDir = globalAgentPath(config.root, agentCfg.commandsDir || SHIPPED.commands['full-task-harness'].dir);
    const cmds = list(commandsDir).filter((d) => d.isFile() && /\.(md|toml)$/.test(d.name)).map((d) => d.name.replace(/\.(md|toml)$/, ''));
    const configured = expandHome(agentCfg.skillsDir || SHIPPED.skills['harness-orchestration'].dir);
    const skillsDir = globalAgentPath(config.root, configured);
    const skills = list(skillsDir).filter((d) => {
      if (!d.isDirectory()) return false;
      const file = path.join(skillsDir, d.name, 'SKILL.md');
      if (path.isAbsolute(configured)) return fs.existsSync(file);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      return stat?.isFile() && stat.nlink === 1;
    }).map((d) => d.name);
    return [...new Set([...cmds, ...skills])].filter((n) => !SHIPPED.commands[n] && !SHIPPED.skills[n]).sort();
  }
  function installShipped(id, kind, name, force) {
    const agentCfg = config.agents[id] || fail(404, `агент ${id} не найден`);
    const { item, target } = shippedTarget(agentCfg, kind, name);
    const status = shippedStatus(agentCfg, kind)[name];
    if (status === 'different' && !force) fail(409, `${target} уже есть и отличается от версии harness; передайте force: true, чтобы перезаписать`);
    if (kind === 'skills' && status === 'different') {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.nlink !== 1) fail(409, 'Обновление доступно только для обычного файла навыка.');
      const previous = fs.readFileSync(target);
      const next = fs.readFileSync(item.from);
      const backupPath = target + '.' + randomUUID() + '.bak';
      fs.writeFileSync(backupPath, previous, { mode: 0o600, flag: 'wx', flush: true });
      if (!fs.readFileSync(backupPath).equals(previous) || !fs.readFileSync(target).equals(previous)) {
        fail(409, 'Исходный файл изменился или не удалось проверить резерв. Обновите список навыков.');
      }
      shippedTarget(agentCfg, kind, name); // Recheck relative parents after creating the backup.
      writeAtomic(target, next, false, true);
      if (!fs.readFileSync(target).equals(next)) fail(409, 'Не удалось сверить файл навыка. Резерв сохранён в ' + backupPath);
      return { name, path: target, status: 'installed', backupPath };
    }
    if (status !== 'installed') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      shippedTarget(agentCfg, kind, name);
      try {
        fs.copyFileSync(item.from, target, force && kind !== 'skills' ? 0 : fs.constants.COPYFILE_EXCL);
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
  const physicalPath = (p) => {
    try { return fs.realpathSync.native(p); } catch { return p; }
  };

  runtimeControl.register(route);
  route('GET', '/api/diagnostics', () => diagnostics({ config, db, mcp, demo: opts.demo, connectionKeyFor: agentConnectionKey }));
  route('GET', '/api/terminal-icons', () => terminalIcons());
  route('POST', '/api/token-usage/reset', ({ body }) => {
    check(body, { confirm: 'boolean', expectedResetAt: 'number' });
    if (body.confirm !== true) fail(400, 'Подтвердите сброс счётчиков');
    const previous = db.tokenResetHistory;
    const deleted = db.deletedTokenUsage;
    const last = previous?.[0]?.at ?? 0;
    if (body.expectedResetAt !== last) fail(409, 'Счётчики уже сбросили. Обновите данные.');
    const snapshot = tokenSnapshot(db, Math.max(Date.now(), last + 1));
    if (!snapshot.all.input && !snapshot.all.output) fail(409, 'Нет подтверждённого расхода для сброса');
    const history = [snapshot, ...(previous ?? [])];
    db.tokenResetHistory = history;
    db.deletedTokenUsage = [];
    try { store.commitDb(); }
    catch (error) {
      if (previous) db.tokenResetHistory = previous;
      else delete db.tokenResetHistory;
      if (deleted) db.deletedTokenUsage = deleted;
      else delete db.deletedTokenUsage;
      throw error;
    }
    bus.send({ t: 'tokens.reset', history });
    return { history };
  });
  route('GET', '/api/state', () => ({
    cursor: bus.cursor,
    defaultProjectsDir: defaultProjectsDir(),
    executionBudget: sessions.executionStats(),
    tasks: db.tasks.filter(t => !t.planAssignment),
    workspaces: db.workspaces,
    sessions: sessions.views(),
    deletedTokenUsage: db.deletedTokenUsage ?? [],
    tokenResetHistory: db.tokenResetHistory ?? [],
    notifications: db.notifications,
    agents: Object.entries(config.agents).map(([id, a]) => {
      return {
        id, label: a.label || id, launcher: a.launcher, approvalModes: a.approvalModes || [], approvalMode: a.approvalMode || null, enabled: a.enabled !== false,
        models: catalog.merged(id), model: a.model ?? null, catalogRevision: catalog.info(id).revision,
        // what a chat on «по умолчанию» runs (grade → configured model → the one the CLI calls current)
        defaultModel: catalog.running(id, null),
        // The detailed command is an explicit action in the current ACP session.
        compressCommand: a.compressCommand ?? launchers[a.launcher]?.defaults.compressCommand ?? null,
        contextCommand: a.contextCommand ?? launchers[a.launcher]?.defaults.contextCommand ?? null,
        ...(effectiveTransport(a) === 'acp' && launchers[a.launcher]?.defaults.contextDetailCommand &&
          (a.contextCommand == null || a.contextCommand === launchers[a.launcher].defaults.contextCommand) &&
          { contextDetailCommand: launchers[a.launcher].defaults.contextDetailCommand }),
        tasksCommand: a.tasksCommand ?? launchers[a.launcher]?.defaults.tasksCommand ?? null,
      };
    }),
    defaultAgent: config.agents[config.defaultAgent] && config.agents[config.defaultAgent].enabled !== false
      ? config.defaultAgent
      : Object.keys(config.agents).find((id) => config.agents[id].enabled !== false) ?? null,
    shell: { command: config.shell.command, profiles: shellProfiles() },
    features: FEATURES,
    recentFolders: db.prefs?.recentFolders || [],
    demo: !!opts.demo,
    version: runtimeVersion,
    integrations: { tasks: !!config.integrations.tasks?.enabled, pr: prEnabled(config, mcp), ...tracker.syncStatus() },
  }));
  route('GET', '/api/settings', () => settingsView());
  route('GET', '/api/recovery', () => sessions.recoveryList());
  function recoverySelection(body) {
    const { sessionIds, expectedRevisions } = check(body, { sessionIds: 'array', expectedRevisions: 'array?' });
    if (expectedRevisions) {
      const current = new Map(sessions.recoveryList().sessions.map(s => [s.id, s.revision]));
      if (sessionIds.length !== expectedRevisions.length || sessionIds.some((id, i) => current.get(id) !== expectedRevisions[i])) {
        fail(409, 'Список прерванных чатов изменился. Проверьте выбор во «Входящих».');
      }
    }
    return sessionIds;
  }
  route('POST', '/api/recovery/resume', ({ body }) => sessions.recoveryResume(recoverySelection(body), check(body, { message: 'string?' }).message));
  route('POST', '/api/recovery/confirm', ({ req, body }) => {
    if (callerId(req) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) fail(403, 'Подтвердить сверку может только локальный пользователь');
    const { sessionId, revision, confirmed, continueWork, pushOnly } = check(body, { sessionId: 'string', revision: 'string', confirmed: 'boolean', continueWork: 'boolean?', pushOnly: 'boolean?' });
    if (confirmed !== true) fail(400, 'Подтвердите проверку результата');
    if (pushOnly) {
      if (continueWork) fail(400, 'Сверка отправки не запускает работу.');
      return sessions.confirmRecordedPush(sessionId, revision);
    }
    return sessions.confirmReconciliation(sessionId, revision, continueWork);
  });
  route('POST', '/api/recovery/dismiss', ({ body }) => sessions.recoveryDismiss(recoverySelection(body), body.acknowledgeUnknown === true));
  route('GET', '/api/sessions/:id/mcp-discovery', ({ params, query }) =>
    orch.sessionFacilities(sessions.get(params.id), query.nodeId));
  route('GET', '/api/agents/:id/info', ({ params, query }) => agentInfo(params.id, query.discover === '1'));
  route('GET', '/api/agents/:id/access-rules', ({ params }) => {
    if (!Object.hasOwn(config.agents, params.id)) fail(404, 'Агент не найден');
    return profileAccessRules(config.agents[params.id]);
  });
  route('POST', '/api/agents/:id/connection', ({ params, body }) => checkAgentConnection(params.id, body));
  route('GET', '/api/agents/:id/workflow-tools', ({ params, query }) => {
    let agentCfg = Object.hasOwn(config.agents, params.id) && config.agents[params.id];
    if (!agentCfg) fail(404, 'Агент не найден');
    let cwd;
    let projectDirs;
    let activeSession;
    let catalogWorkspaceId;
    let scopeLabel = 'Настройки агента и пользователя';
    const composer = query.composer === '1';
    const extensions = composer || query.extensions === '1';
    const ownsTree = (workspace, tree) => {
      if (!workspace?.isGit || !tree?.linked) return false;
      const repo = git.localWorktree(workspace.path);
      return repo && !repo.linked && samePath(repo.root, physicalPath(workspace.path)) && samePath(repo.commonDir, tree.commonDir);
    };
    if (query.treePath !== undefined && (!extensions || !query.workspaceId)) fail(400, 'Выберите проект рабочего дерева');
    if (extensions && [query.sessionId, query.workspaceId, query.cwd].filter((value) => value !== undefined).length > 1) {
      fail(400, 'Укажите одну область каталога');
    }
    if (query.sessionId !== undefined) {
      const session = sessions.get(query.sessionId);
      if (session.agent === params.id) activeSession = session;
      else if (extensions) fail(400, 'Агент каталога не совпадает с агентом чата');
      cwd = workflowDirectory(session.cwd);
      const workspace = db.workspaces.find((w) => w.id === session.workspaceId);
      catalogWorkspaceId = session.workspaceId;
      projectDirs = extensions ? [git.localWorktree(cwd)?.root || cwd]
        : [session.worktreePath || workspace?.path].filter(Boolean);
      scopeLabel = (workspace && samePath(cwd, physicalPath(workspace.path)) && workspace.name) || path.basename(cwd) || cwd;
    } else if (query.cwd !== undefined) {
      cwd = workflowDirectory(query.cwd);
      let workspace = db.workspaces.find((w) => samePath(physicalPath(w.path), cwd));
      projectDirs = [cwd];
      if (!workspace) {
        const tree = git.localWorktree(cwd);
        if (tree && (extensions || samePath(tree.root, cwd))) {
          workspace = db.workspaces.find(w => ownsTree(w, tree) ||
            (extensions && w.isGit && samePath(physicalPath(w.path), tree.root)));
        }
        if (!workspace) fail(400, 'Укажите зарегистрированную папку или её рабочее дерево');
        projectDirs = [tree.root];
      }
      catalogWorkspaceId = workspace.id;
      scopeLabel = (samePath(physicalPath(workspace.path), cwd) && workspace.name) || path.basename(cwd) || cwd;
    } else if (query.workspaceId !== undefined) {
      const workspace = getWs(query.workspaceId);
      catalogWorkspaceId = workspace.id;
      cwd = workflowDirectory(query.treePath ?? workspace.path);
      if (query.treePath !== undefined) {
        const tree = git.localWorktree(cwd);
        if (!ownsTree(workspace, tree) || !samePath(tree.root, cwd)) fail(400, 'Рабочее дерево не принадлежит проекту');
      }
      projectDirs = [cwd];
      scopeLabel = query.treePath ? path.basename(cwd) : workspace.name || path.basename(cwd) || cwd;
    }
    if (!cwd) agentCfg = { ...agentCfg, skillsDir: globalAgentPath(config.root, agentCfg.skillsDir),
      commandsDir: globalAgentPath(config.root, agentCfg.commandsDir) };
    if (composer) return composerCatalog({ agentCfg, session: activeSession, cwd, projectDirs,
      skillContext: activeSession && (() => {
        const current = sessions.find(activeSession.id);
        if (current?.agent === params.id && current.workspaceId === catalogWorkspaceId && samePath(current.cwd, cwd)) {
          return sessions.hooks.manualSkillContext?.(current);
        }
      }),
      acpCommands: activeSession && sessions.acpCommands(activeSession.id) });
    const tools = discoverSddWorkflows({ cwd, agentCfg, projectDirs, includeCatalog: extensions || query.catalog === '1' });
    const hookAccess = activeSession || cwd
      ? sessions.chatAccess(activeSession ?? { kind: 'chat', cwd, workspaceId: catalogWorkspaceId })
      : undefined;
    if (extensions) {
      const entries = extensionCatalog({ config, mcp, agentId: params.id, agentCfg,
        session: activeSession, cwd, projectDirs: projectDirs ?? [],
        workspaceId: catalogWorkspaceId, tools, hookAccess });
      if (query.startupSkills === '1' && !cwd && agentCfg.launcher === 'gigacode' &&
          agentCfg.enabled !== false && smartEnabled(config, 'skills')) entries.startupSkillChoices = profileSkillChoices(agentCfg);
      return { ...tools, scopeLabel, extensions: entries };
    }
    const facilities = query.catalog === '1' && activeSession
      ? launchers[agentCfg.launcher]?.facilities?.({ agentCfg, session: activeSession, hookAccess }) : null;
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

  const { addWorkspace, reloadWorkspaces, defaultProjectsDir, rememberFolder, sessionsIn, registeredFolder, openableRoot, reservedPath } =
    await registerWorkspaceRoutes({ route, config, store, bus, tasks, sessions, orch, projectSettings, getWs, physicalPath, openSpawner: opts.openSpawner });
  const tracker = registerTaskRoutes({ route, config, store, bus, tasks, mcp, orch, wss });
  const intake = registerHandoffRoutes({
    route, config, store, tasks, sessions, routing, orch, projectSettings, getWs, mcp, tracker, usesOneWork, refreshTaskSources,
  });
  registerSessionRoutes({ route, config, db, lookupMessages: store.lookupMessages, sessions, tasks, routing, orch, mcp, bus, streams, rememberFolder, intake });
  registerGitRoutes({ route, config, store, sessions, tasks, orch, mcp, bus, commitScope, sessionsIn, registeredFolder, openableRoot, getUrl: () => url });
  const prs = registerPrRoutes({ route, config, db, tasks, orch, mcp, wss, sessions, demo: opts.demo });
  const closeHistory = registerHistoryRoutes({ route, config, store, sessions, wss });
  const closeFiles = registerFileRoutes({ route, config, store, sessions, tasks, bus, wss, projectSettings, reservedPath });

  // mcp, notifications
  registerMcpSettings({ route, config, mcp, persistConfig, schedulePrs: prs.schedulePrs, check, fail });
  route('GET', '/api/integrations/mutations', () => ({ pending: pendingMutations(config) }));
  route('POST', '/api/integrations/mutations/:id/resolve', ({ params, body }) => {
    check(body, { revision: 'string', outcome: 'string', verified: 'boolean' });
    return resolveMutation(config, params.id, body);
  });
  /**
   * «Проверить подключение» of the tracker and the code host: is their MCP server defined (the harness's config or the
   * agent's ~/.gigacode/settings.json), does it answer, has it the tools the harness calls. → { tasks, pr, servers }
   */
  route('GET', '/api/integrations/check', async ({ query, req }) => {
    const defs = serverDefs(config);
    if (query.kind && !['tasks', 'pr'].includes(query.kind)) fail(400, 'Неизвестная интеграция');
    const candidate = query.candidate;
    if (candidate !== undefined) {
      if (req.harnessActor) fail(403, 'Выбрать сервер может только пользователь');
      if (!query.kind || query.passive === '1' || !candidate || candidate === 'harness' || !Object.hasOwn(defs, candidate)) {
        fail(400, 'Выберите доступный сервер приложения и его назначение');
      }
    }
    const check = async (kind, server, need) => {
      const probe = query.passive !== '1' && (!query.kind || query.kind === kind);
      if (!server || !Object.hasOwn(defs, server)) return { server: server || null, found: false, ok: false, missing: [], checked: false };
      if (!defs[server].enabled) return { server, found: true, ok: false, missing: [], checked: false, error: 'сервер выключен в настройках' };
      if (!probe) return { server, found: true, ok: false, missing: [], checked: false, health: mcp.health(server) };
      try {
        const tools = new Set((await mcp.listTools(server)).map(x => x.name));
        const missing = need.filter(n => n && !tools.has(n));
        mcp.recordHealth(server, true);
        const absent = need.some(n => !n);
        return { server, found: true, ok: !absent && !missing.length, missing, checked: true, checkedAt: Date.now(),
          ...(absent && { error: 'В настройках интеграции не заданы обязательные инструменты.' }) };
      } catch (e) {
        mcp.recordHealth(server, false);
        return { server, found: true, ok: false, missing: [], checked: true, checkedAt: Date.now(), error: e.message };
      }
    };
    const t = config.integrations.tasks || {};
    const p = config.integrations.pr || {};
    if (candidate !== undefined) {
      const required = query.kind === 'tasks' ? [t.tools?.find, t.tools?.get] : [p.tool, ...(p.listTool ? [p.listTool] : [])];
      return { candidate: await check(query.kind, candidate, required) };
    }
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
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const schema = Object.keys(input).length === 0
      ? orch.toolsFor(req.harnessActor, true).find(candidate => candidate.name === tool)?.inputSchema
      : null;
    const noArguments = schema?.additionalProperties === false && Object.keys(schema.properties ?? {}).length === 0;
    return sessions.reserveSteerReply(req.harnessActor, tool, input, noArguments);
  });
  route('POST', '/api/agent/:tool', ({ params, body, req }) => {
    if (req.harnessActor) sessions.mcpSeen(callerId(req));
    return orch.call(params.tool, body, callerId(req), !!req.harnessActor, req.harnessActor ? () => agentActor(req) === req.harnessActor : null);
  });

  // ---- http ----
  let vite = null;
  const distDir = path.join(root, 'web', 'dist');
  const stopUiNotices = opts.dev ? null : observeLocalUi(distDir, wss, bus);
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

  function serveFile(res, file, headers) {
    // Opening can fail even after stat succeeded. Don't send a successful response before open.
    const stream = fs.createReadStream(file);
    res.once('close', () => stream.destroy());
    stream.on('error', error => {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) sendFailure(res, error, 500);
    });
    stream.once('open', () => {
      if (res.destroyed) return;
      res.writeHead(200, headers);
      stream.pipe(res);
    });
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
      return serveFile(res, file, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'x-content-type-options': 'nosniff' });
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
    return serveFile(res, f.abs, { ...headers, 'content-length': f.size });
  }

  /**
   * POST /api/sessions/:id/attachments?name= (raw bytes): a file attached in the composer («+», the system file dialog) or
   * a pasted screenshot, saved in the chat's own folder → { path }. Raw bytes, not JSON: a file is bigger than MAX_BODY as
   * base64. The browser never tells a picked file's real path, hence the copy.
   */
  async function serveUpload(req, res, sid, u, home = false) {
    if (!tokenOk(req.headers['x-harness-token'])) return sendJson(res, 401, { error: 'нет x-harness-token или он неверный' });
    return runtimeControl.run(u.pathname, req.method, req, undefined, () => receiveUpload(req, res, sid, u, home));
  }

  async function receiveUpload(req, res, sid, u, home) {
    const dir = home ? path.join(sessions.homeDraftDir(sid), 'attachments') : sessions.attachmentsDir(sid);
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
    fs.writeFileSync(file, Buffer.concat(chunks), { flag: 'wx' });
    return sendJson(res, 200, { path: file });
  }

  function sendFailure(res, error, status) {
    const system = status !== 401 && status !== 409 && !error.details?.code &&
      (accessError(error) || (isSharingViolation(error) && { code: 'RESOURCE_BUSY', message: 'Ресурс сейчас занят.' }));
    const prefix = error.details?.commitCreated ? `Коммит ${error.details.hash} создан. Отправка не завершена. ` : '';
    sendJson(res, status, {
      error: system ? prefix + system.message : error.message || String(error),
      ...(system && { code: system.code }), ...error.details,
    });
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
    let finishJsonRequest;
    try {
      // liveness for the single-instance lock: no token (it proves nothing secret), still behind the Host guard
      if (u.pathname === '/api/health') {
        const identity = runtimeControl.identity();
        const challenge = u.searchParams.get('challenge');
        return sendJson(res, 200, { ok: true, ready, ...identity,
          ...(/^[a-f0-9]{32}$/.test(challenge) && { proof: runtimeProof(store.token, challenge, identity) }) });
      }
      if (u.pathname === '/api/fs/raw' && req.method === 'GET') return serveRaw(req, res, u);
      const upload = req.method === 'POST' && /^\/api\/(sessions|home-drafts)\/([^/]+)\/attachments$/.exec(u.pathname);
      if (upload) return await serveUpload(req, res, decodeURIComponent(upload[2]), u, upload[1] === 'home-drafts');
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
        const readsBody = req.method !== 'GET' && req.method !== 'HEAD';
        if (readsBody && !(req.method === 'POST' && u.pathname === '/api/runtime/shutdown')) {
          finishJsonRequest = runtimeControl.beginJsonRequest();
        }
        const body = !readsBody ? {} : await readBody(req, editorPut ? 6 * wfs.MAX_TEXT + MAX_BODY : MAX_BODY).catch(error => {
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
        const skillCaller = params.tool === 'workflow_skill' && req.harnessActor;
        const skillAttempt = skillCaller && sessions.mcpAttempt(skillCaller)?.id;
        const result = await runtimeControl.run(u.pathname, req.method, req, body, () =>
          typeof jobId === 'string' && JOB_ID_RE.test(jobId) ? runJob({ id: jobId, title: hit.r.title, send: bus.send }, call) : call());
        if (skillAttempt) res.once('finish', () => {
          try {
            if (res.statusCode !== 200 || agentActor(req) !== skillCaller) return;
            const activity = workflowSkillActivity(result, body.name);
            if (activity) sessions.recordWorkflowSkill(skillCaller, skillAttempt, activity);
          } catch { /* Optional diagnostics must not affect the tool result. */ }
        });
        return sendJson(res, 200, result);
      }
      if (vite) {
        return vite.middlewares(req, res, (err) => (err ? sendJson(res, 500, { error: err.message }) : serveIndex(res, u.pathname).catch((e) => sendJson(res, 500, { error: e.message }))));
      }
      return await serveStatic(req, res, u.pathname);
    } catch (e) {
      if (req.aborted && e.code === 'ECONNRESET') return;
      const status = Number.isInteger(e.status) ? e.status : 500;
      if (!Number.isInteger(e.status) && !accessError(e) && !isSharingViolation(e)) console.error(`[harness] ${req.method} ${u.pathname}:`, e);
      if (!res.headersSent) sendFailure(res, e, status);
      else res.end();
    } finally {
      finishJsonRequest?.();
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
    let candidate = port;
    const ready = () => {
      server.off('error', failed);
      resolve();
    };
    const failed = (e) => {
      server.off('listening', ready);
      if (opts.desktopAutoPort && candidate && ['EADDRINUSE', 'EACCES'].includes(e.code)) {
        candidate = candidate < Math.min(port + 49, 65535) ? candidate + 1 : 0;
        server.listen(candidate, config.host, ready);
        return;
      }
      server.off('error', failed);
      void sessions.close();
      store.discard();
      if (e.code !== 'EADDRINUSE') return reject(e);
      const hint = process.platform === 'win32' ? `netstat -ano | findstr :${port}` : `lsof -i :${port}`;
      reject(Object.assign(new Error(`Порт ${port} уже занят (старый harness?). Найдите процесс: ${hint} — или задайте "port" в harness.config.local.json.`), { code: 'EADDRINUSE' }));
    };
    server.on('error', failed);
    server.listen(candidate, config.host, ready);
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
    stopUiNotices?.();
    runtimeControl.close();
    tracker.close();
    prs.close();
    closeFiles();
    closeHistory();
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
    prs.schedulePrs();
    // turns that kept running while the harness was down (needs the URL for follow-up turns), queues, terminals, reviews
    await sessions.resumeRuns();
    orch.resumeWaits();
    resumingAttempts = false;
    orch.resumeReviews();
    orch.resumeChecks();
    orch.resumePlans();
    orch.resumeTargetDelivery();
    tracker.scheduleSync();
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

/** A reused PID alone cannot establish that the directory is still in use. */
async function assertSingleInstance(dataDir) {
  const other = readRuntimeRecord(dataDir);
  if (!Number.isSafeInteger(other?.pid) || other.pid <= 0 || other.pid === process.pid || !isAlive(other.pid)) return;
  const health = await readRuntimeHealth(dataDir, other);
  if (!health) return;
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
  const [major, minor] = String(nodeVersion).split('.').map(Number);
  const supported = major > 22 || major === 22 && minor >= 12;
  add('node', supported, `node ${nodeVersion}${supported ? '' : ' — нужен Node >= 22.12 (/docs/GUIDE.md → «Быстрый старт»)'}`);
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
  const { path: file, servers, error } = serversFromFile(config);
  if (file) {
    // GigaCode may not have written the default settings yet on first launch.
    const optional = !process.env.CONSOLE_MCP_SETTINGS && config.mcpServersFrom === '~/.gigacode/settings.json';
    const found = fs.existsSync(file);
    add('user MCP settings', !error && (found || optional),
      error ? `Не удалось прочитать ${file} (${error}). Проверьте формат и доступ.`
        : found ? `${file} · настройки MCP прочитаны`
          : optional ? 'Файл настроек GigaCode необязателен. Доступны подключения из настроек Harness.'
            : `Файл ${file} не найден. Проверьте mcpServersFrom и CONSOLE_MCP_SETTINGS.`);
  }
  const defs = serverDefs(config, servers);
  for (const [name, def] of Object.entries(defs)) {
    // Both command arguments and URL components may carry credentials.
    const transport = def.transport === 'http' ? 'HTTP' : def.command ? 'stdio' : 'пустое определение';
    add(`mcp ${name}`, true, def.enabled ? transport : transport + ' · отключён');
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
  const recordExit = monitorRuntimeExit();
  startServer({ dev, demo, port, desktopAutoPort: port === undefined && process.argv.includes('--desktop-auto-port'),
    dataDir: arg('--data-dir'), onRuntimeShutdown: () => {
    recordExit('shutdown');
    process.exit(0);
  } }).then((srv) => {
    console.log(`Harness running at ${srv.url}${dev ? ' (dev, Vite middleware)' : ''}${demo ? ' (offline demo: mock agent, fixture tracker and PR service)' : ''}`);
    const shutdown = signal => {
      recordExit(signal);
      srv.flush(); // synchronously first: the async close below may not finish before a second signal
      srv.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }, (e) => {
    recordExit('startup-failed');
    console.error(`Harness failed to start: ${e.message}`);
    process.exit(1);
  });
}
