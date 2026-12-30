import * as git from './git.js';
import { limiter } from './execution-admission.js';
import { getPath } from './integrations/tasks.js';
import { pendingMutations } from './integrations/mutations.js';
import { prStatus, refreshTaskPr, declinePullRequest, mergePullRequest, pullRequestDetail, prEnabled, prMe, repoPulls, prAuthor, readPullRequest, prMutationInfo, prMutationState, pullState, openPullKeys, pullReviewScope } from './integrations/pr.js';
import { check, fail, cwdOf } from './route-validation.js';

export function registerPrRoutes({ route, config, db, tasks, orch, mcp, wss, sessions, demo = false }) {
  // The offline demo pairs local bare repositories with a fixture server.
  const discoverRemote = cwd => git.remoteInfo(cwd, { hostedOnly: !demo });

  // ---- PR status of tasks (observe-only) ----
  let prTimer = null;
  let closed = false;
  let prRefreshing = false;
  let collecting = 0;
  async function refreshPrs() {
    if (closed || prRefreshing) return;
    prRefreshing = true;
    try {
      for (const key of [...prsCache.keys()].filter((k) => k.endsWith('|open'))) collectPrs(...key.split('|'), true).catch(() => {}); // merged/closed lists refresh on demand
      for (const t of db.tasks) {
        if (closed) break;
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
  // Only an explicit or scheduled list read can resolve a previous PR notice.
  /** scope: mine (my PRs), review (where I am a reviewer), tracked (task branches / worktrees), all; state: open|merged|declined|all. */
  async function collectPrs(scope, state = 'open', fresh = false) {
    if (closed) fail(409, 'Harness останавливается');
    if (!prEnabled(config, mcp)) fail(501, 'интеграция PR выключена (integrations.pr.enabled)');
    if (!config.integrations.pr.listTool) fail(501, 'не настроен integrations.pr.listTool');
    const cacheKey = `${scope}|${state}`;
    const hit = prsCache.get(cacheKey);
    if (!fresh && hit && Date.now() - hit.at < 180000) return hit.data;
    collecting++;
    const data = (async () => {
      const started = Date.now();
      const source = pullReviewScope(config);
      const observed = new Set();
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
        const info = await discoverRemote(ws.path).catch(() => null);
        if (!info) continue;
        const key = info.repo?.toLowerCase();
        if (info.project && info.repository && !first.has(key)) first.set(key, { ws, ...info });
      }
      const slots = limiter(4);
      const lists = await Promise.all([...first.values()].map(({ ws, project, repository, repo }) => slots(async () => {
        try {
          const author = scope === 'mine' ? me : null;
          const [pulls, wts] = await Promise.all([repoPulls({ config, mcp, project, repository, author, state }), git.worktrees(ws.path).catch(() => [])]);
          for (const key of openPullKeys(config.integrations.pr, project, repository, pulls)) observed.add(key);
          const mine = (n) => !!n && !!me && String(n).toLowerCase() === String(me).toLowerCase();
          const keep = { mine: () => true, all: () => true, tracked: (it) => it.tracked, review: (it) => it.reviewers.some((r) => mine(r.name)) }[scope];
          return pulls.map((p) => prItem(ws, { project, repo }, p, wts)).filter(keep).map(({ tracked, ...it }) => it);
        } catch (e) {
          errors.push({ repo, error: e.message });
          return [];
        }
      })));
      const items = dedupePrs(lists.flat()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (observed.size && source && source === pullReviewScope(config)) sessions?.confirmOpenPulls(started, observed, source);
      return { me, meSource, items, errors, at: Date.now() };
    })().finally(() => { collecting--; });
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
    const base = p.base?.name ?? null;
    const own = (t) => (!t.workspaceId || t.workspaceId === ws.id) && (!base || !t.targets?.length || t.targets.includes(base));
    const token = (k) => k && head && new RegExp(`(^|[^A-Za-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9])`, 'i').test(head);
    const task = db.tasks.find((t) => own(t) && head && (t.branch === head || (t.worktrees || []).some((w) => w.branch === head)))
      || db.tasks.find((t) => own(t) && !t.hidden && (token(t.externalId) || token(t.id)));
    const wt = head && wts.find((w) => !w.main && w.branch === head);
    const meta = wt ? orch.worktreeMeta(wt.path) : null;
    const agentWt = meta?.createdBy === 'agent';
    const sessionId = (agentWt && meta.createdBySession) || task?.assigneeSessionId || null;
    return {
      workspaceId: ws.id, repo, project, index: Number(p.index), title: p.title ?? '', state: pullState(p),
      url: getPath(p, cfg.urlPath ?? 'html_url') ?? null, head, base, author: prAuthor(p),
      reviewers: Array.isArray(p.reviewers) ? p.reviewers.map((r) => ({ name: r?.username ?? r?.name ?? r?.login ?? null, status: r?.status ?? null })) : [],
      mergeable: typeof p.mergeable === 'boolean' ? p.mergeable : null,
      updatedAt: Date.parse(p.updated_at) || null, createdAt: Date.parse(p.created_at) || null,
      taskId: task?.id ?? null, taskKey: task ? tasks.key(task) : null, sessionId, byAgent: !!(agentWt || task?.assigneeSessionId),
      tracked: !!(task?.branch === head || (task?.worktrees || []).some((w) => w.branch === head) || wt),
    };
  }

  function schedulePrs() {
    clearInterval(prTimer);
    if (closed) return;
    const cfg = config.integrations.pr;
    const sec = Number(cfg?.refreshSec) || 0;
    if (!prEnabled(config, mcp) || !cfg.listTool || sec <= 0) return;
    prTimer = setInterval(() => { if (wss.clients.size > 0) refreshPrs().catch(() => {}); }, Math.max(sec, 30) * 1000);
    prTimer.unref?.();
  }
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
      const remote = await discoverRemote(cwd);
      return remote ? await prStatus({ config, mcp, branch, ...remote }) : { pr: null };
    } catch (e) {
      if (e.status === 501) throw e;
      return { pr: null, error: e.message }; // observe-only: the code host being down is not an API error
    }
  });
  route('POST', '/api/tasks/:id/target-pr-status', ({ params, body }) => {
    check(body, { cwd: 'string', base: 'string' });
    return orch.delivery.pull(tasks.get(params.id), { ...body, observe: true });
  });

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
      return { pr, ...prMutationInfo(config, target) };
    } catch (e) {
      return { pr: null, error: e.message, mutation: prMutationState(config, target) };
    }
  });
  // Fill the omitted context for one file, only from the two Git blobs
  // identified by the hosting service. Never substitute the checkout.
  route('GET', '/api/prs/file', async ({ query }) => {
    const { workspaceId, base, head, path, before, after } = check(query, {
      workspaceId: 'string', base: 'string', head: 'string', path: 'string', before: 'string', after: 'string',
    });
    const ws = db.workspaces.find(w => w.id === workspaceId && w.isGit) || fail(404, 'Проект не найден');
    if (!path || path.includes('\0') || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(path) ||
        ![before, after].every(hash => /^[a-f0-9]{7,64}$/.test(hash) && !/^0+$/.test(hash)))
      fail(400, 'Не удалось определить обе версии файла');
    const resolve = async name => {
      if (!name || name.startsWith('-') || name.includes('\0') ||
          (await git.git(ws.path, ['check-ref-format', 'refs/heads/' + name], { ok: [0, 1, 128] })).code) return null;
      return await git.resolveCommit(ws.path, 'refs/remotes/origin/' + name) ?? await git.resolveCommit(ws.path, 'refs/heads/' + name);
    };
    const [from, to] = await Promise.all([resolve(base), resolve(head)]);
    if (!from || !to) return { diff: null };
    const result = await git.git(ws.path, ['--no-replace-objects', '--no-lazy-fetch', 'diff', '--no-ext-diff', '--no-textconv',
      '--no-color', '--full-index', '--unified=1000000', from + '...' + to, '--', ':(literal)' + path],
      { ok: [0, 1, 128], maxBuffer: 8 * 1024 * 1024 }).catch(() => null);
    const ids = result && /^index ([a-f0-9]+)\.\.([a-f0-9]+)(?: \d+)?$/m.exec(result.stdout);
    return { diff: ids && ids[1].startsWith(before) && ids[2].startsWith(after) ? result.stdout : null };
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
    check(body, { workspaceId: 'string', repo: 'string?', head: 'string?', base: 'string?' });
    const ws = db.workspaces.find((w) => w.id === body.workspaceId && w.isGit) || fail(404, `репозиторий ${body.workspaceId} не найден`);
    try {
      return await (params.action === 'merge' ? mergePullRequest : declinePullRequest)({
        config, mcp, cwd: ws.path, index: body.index, repo: body.repo, head: body.head, base: body.base,
      });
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

  return {
    schedulePrs, invalidate: () => prsCache.clear(),
    hasUpdateActivity: () => prRefreshing || collecting > 0,
    close() { closed = true; clearInterval(prTimer); },
  };
}
