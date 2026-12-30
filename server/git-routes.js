import { samePath, insidePath } from './workspace-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as git from './git.js';
import { createAgentCandidate } from './commit-scope.js';
import * as wfs from './fs.js';
import { generateMessage } from './generate.js';
import { jobStep, holdJob } from './jobs.js';
import { assertPrBranches, fillTemplate, createPullRequest, findOpenPr, prEnabled } from './integrations/pr.js';
import { check, fail, cwdOf, requireWindowSnapshot } from './route-validation.js';

async function originUrl(cwd) {
  const result = await git.git(cwd, ['remote', 'get-url', 'origin'], { ok: [0, 2, 128] }).catch(() => null);
  return result?.code === 0 ? result.stdout.trim() : '';
}

// Match clones without sending credentials or a local remote path to the client.
function originId(cwd, url) {
  if (!url) return null;
  const key = git.hostedRemote(url) || url.startsWith('file:')
    ? url.replace(/^(\w+:\/\/)[^/]*@/, '$1').replace(/[?#].*$/, '')
    : path.resolve(cwd, url);
  return createHash('sha256').update(key).digest('hex');
}

export function registerGitRoutes({ route, config, store, sessions, tasks, orch, mcp, bus, commitScope, sessionsIn, registeredFolder, openableRoot, getUrl }) {
  const { db } = store;

  async function pushed(cwd, result) {
    const url = await originUrl(cwd);
    bus.send({ t: 'git.pushed', cwd, originId: originId(cwd, url) });
    return result;
  }

  function refreshBranch(cwd, branch) {
    for (const s of db.sessions) if (samePath(s.cwd, cwd) && s.branch !== branch) sessions.update(s.id, { branch });
  }
  // git
  route('POST', '/api/git/commit-preview/diff', ({ body }) => commitScope.diff(check(body, { cwd: 'string', snapshot: 'string', path: 'string', staged: 'boolean' })));
  route('POST', '/api/git/commit-preview', ({ body }) => commitScope.preview(check(body, { cwd: 'string' }).cwd));
  // + per file added/removed, totals, webUrl (the repo page in the code host: integrations.pr.webUrlTemplate)
  route('GET', '/api/git/status', async ({ query }) => {
    const cwd = cwdOf(query);
    const tpl = config.integrations?.pr?.webUrlTemplate;
    const [st, origin] = await Promise.all([
      git.workingChanges(cwd, config.git.excludeFromCommit, { progressive: query.progressive === '1', statsId: query.statsId }),
      originUrl(cwd),
    ]);
    refreshBranch(cwd, st.branch);
    const remote = git.hostedRemote(origin);
    const webUrl = tpl && remote?.repository ? fillTemplate(tpl, { project: remote.project ?? '', repository: remote.repository, branch: st.branch ?? '' }) : null;
    return { ...st, webUrl, originId: originId(cwd, origin) };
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
  route('POST', '/api/git/discard-preview', ({ body }) => {
    check(body, { cwd: 'string', paths: 'array' });
    return git.discardPreview(body.cwd, gitPaths(body.cwd, body.paths));
  });
  route('POST', '/api/git/discard', async ({ body, req }) => {
    check(body, { cwd: 'string', paths: 'array', confirm: 'boolean?', snapshot: 'string?' });
    if (body.confirm !== true) fail(400, 'отмена изменений необратима: передайте confirm: true');
    requireWindowSnapshot(req, body.snapshot);
    const paths = gitPaths(body.cwd, body.paths);
    const top = (await git.git(body.cwd, ['rev-parse', '--show-toplevel'], { ok: [0, 128] })).stdout.trim();
    const checkWriter = () => {
      const busy = sessionsIn(top ? path.resolve(top) : body.cwd).find((s) => s.kind === 'chat' && s.status === 'running');
      if (busy) fail(409, `В этой папке сейчас работает агент (${busy.title}); дождитесь окончания хода, прежде чем отменять изменения.`);
    };
    checkWriter();
    // Older clients have no preview. Still check their selection again after the mutation queue.
    const snapshot = body.snapshot ?? (await git.discardPreview(body.cwd, paths)).snapshot;
    // an untracked / just-added file is deleted: only a file, only inside cwd
    await git.discard(body.cwd, paths, snapshot, (p) => {
      const { abs } = wfs.resolveInside(body.cwd, p);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) fs.rmSync(abs);
    }, checkWriter);
    return { ok: true };
  });
  route('GET', '/api/git/file-target', async ({ query }) => {
    check(query, { cwd: 'string', path: 'string', view: 'string?' });
    const file = path.resolve(query.cwd, query.path);
    const scope = insidePath(query.cwd, file) ? query.cwd : await openableRoot(file);
    if (!scope) fail(400, 'Файл находится за пределами рабочих папок.');
    const { abs, root } = wfs.resolveInside(scope, path.relative(scope, file));
    // A deletion may have removed the file's parent directories as well.
    let dir = path.dirname(abs);
    while (!fs.existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
    const result = await git.git(dir, ['rev-parse', '--show-toplevel'], { ok: [0, 128] });
    // The file tree and a tool's absolute file argument must share one editor.
    // Diff requests still require a Git checkout.
    if (result.code && query.view === 'file' && scope === query.cwd) {
      return { cwd: scope, path: path.relative(root, abs).split(path.sep).join('/') };
    }
    if (result.code) fail(400, 'Файл вне рабочего дерева Git. Правку агента можно раскрыть в чате.');
    const cwd = path.normalize(result.stdout.replace(/\r?\n$/, ''));
    const realFile = path.resolve(fs.realpathSync(dir), path.relative(dir, abs));
    return { cwd, path: path.relative(cwd, realFile).split(path.sep).join('/') };
  });
  route('GET', '/api/git/base-summary', async ({ query }) => {
    const cwd = cwdOf(query);
    const { base } = await orch.gitSuggest(cwd, undefined, 'base');
    return git.branchSummary(cwd, base, query.origin === base ? 'active' : config.git.autoFetch);
  });
  // ?rev=<hash>: that commit's changes (the commits list of the changes panel); only a hash, never an option for git
  route('GET', '/api/git/diff', async ({ query }) => {
    const full = query.context === 'full' && !!query.path;
    if (query.rev === undefined) {
      const cwd = cwdOf(query);
      if (query.scope === 'staged') return git.stagedDiff(cwd, query.path || undefined, full);
      if (query.scope === 'base') {
        const { base } = await orch.gitSuggest(cwd, undefined, 'base');
        return git.branchDiff(cwd, base, query.path || undefined, query.origin === base ? 'active' : config.git.autoFetch, full);
      }
      if (query.scope !== undefined) fail(400, 'scope: staged или base');
      return git.diff(cwd, query.path || undefined, full);
    }
    if (!/^[0-9a-f]{7,64}$/i.test(String(query.rev))) fail(400, 'rev: хеш коммита');
    if (query.summary === 'files' && !query.path) return git.commitDiffFiles(cwdOf(query), query.rev);
    return git.commitDiff(cwdOf(query), query.rev, query.path || undefined, full);
  });
  route('GET', '/api/git/log', ({ query }) => git.log(cwdOf(query), Math.min(Math.max(Number(query.n) || 50, 1), 1000)));
  route('GET', '/api/git/suggest', ({ query }) => orch.gitSuggest(cwdOf(query), query.base, query.view === 'base' ? 'base' : undefined));
  route('GET', '/api/git/branches', ({ query }) => git.branches(cwdOf(query), { allRemotes: query.allRemotes === '1' }));
  async function checkCheckout(cwd) {
    const project = await registeredFolder(cwd);
    const tree = project?.isGit && git.localWorktree(cwd);
    if (!tree || !samePath(tree.root, cwd)) fail(400, 'Выберите зарегистрированную рабочую копию Git');
  }
  route('POST', '/api/git/freshness', async ({ body }) => {
    const { cwd, branch, automatic } = check(body, { cwd: 'string', branch: 'string', automatic: 'boolean?' });
    await checkCheckout(cwd);
    const { base } = await orch.gitSuggest(cwd, undefined, 'base');
    if (automatic && config.git.autoFetch !== 'active') fail(409, 'Фоновое обновление выключено');
    return git.branchFreshness(cwd, { branch, base, timeout: config.git.networkTimeoutSec });
  });
  route('POST', '/api/git/compare', async ({ body }) => {
    const { cwd, branch, automatic } = check(body, { cwd: 'string', branch: 'string', automatic: 'boolean?' });
    if (automatic && config.git.autoFetch !== 'active') fail(409, 'Фоновое обновление выключено');
    await checkCheckout(cwd);
    const { base } = await orch.gitSuggest(cwd, undefined, 'base');
    const comparison = await git.compareCheckout(cwd, { branch, base, timeout: config.git.networkTimeoutSec });
    return { ...comparison, runningHere: insidePath(cwd, config.root) };
  });
  route('POST', '/api/git/fast-forward', async ({ body }) => {
    const { cwd, branch, head, target, alignOnly } = check(body, { cwd: 'string', branch: 'string', head: 'string', target: 'string', alignOnly: 'boolean?' });
    await checkCheckout(cwd);
    if (!alignOnly && insidePath(cwd, config.root)) fail(409, 'Запущенный Harness использует файлы этой копии. Обновите приложение отдельно.');
    if (await orch.delivery.managedWorktree(cwd)) fail(409, 'Рабочее дерево закреплено за задачей. Обновите его в рамках задачи.');
    return git.fastForward(cwd, { branch, head, target, alignOnly, timeout: config.git.networkTimeoutSec }, () => {
      if (sessionsIn(cwd).some(s => s.status === 'running' || s.bgShells?.length || s.executionQueued))
        fail(409, 'В этой копии идёт работа. Дождитесь её завершения.');
    });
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
    return generateMessage({ config, store, getUrl, tasks, suggest: orch.gitSuggest, cwd: path.resolve(body.cwd), kind: body.kind, base: body.base });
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
    const gate = body.push && await commitScope.publication('commit', body, via, orch.delivery, scope);
    if (gate) {
      const verify = scope.approved.verify;
      scope.approved.verify = async () => { await verify(); await gate.verify(); };
    }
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
        if (gate) await gate.verify(result.hash);
        const push = await git.pushReviewed(scope.cwd, result.hash, scope.approved.branch, config.git.networkTimeoutSec);
        return pushed(scope.cwd, { ...result, push });
      } catch (error) {
        throw Object.assign(new Error('Коммит ' + result.hash + ' создан. Ошибка отправки: ' + error.message, { cause: error }),
          { status: error.status ?? 400, details: { hash: result.hash, commitCreated: true } });
      }
    };
    if (via !== 'agent') return publish();
    const candidate = await createAgentCandidate(scope);
    try {
      return await orch.gitViaAgent('commit', { cwd: scope.cwd, message: body.message, candidate, publish, head: scope.approved.head }, holdJob());
    } catch (error) { await candidate.close(); throw error; }
  });
  route('POST', '/api/git/push', async ({ body }) => {
    check(body, { cwd: 'string', via: 'string?' });
    const gate = await commitScope.publication('push', body, viaOf(body), orch.delivery);
    if (gate) {
      jobStep('git push');
      return pushed(gate.root, await git.pushReviewed(gate.root, gate.head, 'refs/heads/' + gate.branch, config.git.networkTimeoutSec));
    }
    if (viaOf(body) === 'agent') return orch.gitViaAgent('push', { cwd: body.cwd, pushed }, holdJob());
    jobStep('git push');
    return pushed(body.cwd, await git.push(body.cwd, { timeoutSec: config.git.networkTimeoutSec }));
  });
  route('POST', '/api/git/pr', async ({ body }) => {
    check(body, { cwd: 'string', title: 'string', body: 'string?', base: 'string?', via: 'string?', expectedHead: 'string?' });
    if (!prEnabled(config, mcp)) fail(501, 'создание PR выключено (integrations.pr.enabled)');
    const managed = await orch.delivery.managedWorktree(body.cwd);
    if (managed) {
      const { cwd, title, body: description, base, expectedHead } = body;
      await commitScope.publication('managed-pr', body, 'harness', orch.delivery);
      return orch.delivery.pull(managed, { cwd, title, body: description, base, expectedHead });
    }
    const branch = (await git.currentBranch(body.cwd)) || fail(400, 'в cwd не выбрана ветка');
    const base = body.base?.trim() || config.git.defaultBase;
    assertPrBranches(branch, base);
    const remote = await git.remoteInfo(body.cwd);
    // the agent's own MCP call does not look for an open PR first: the harness does, as for a direct one
    const via = viaOf(body);
    const gate = await commitScope.publication('pr', body, via, orch.delivery);
    if (gate) {
      const ref = 'refs/heads/' + branch;
      const { stdout } = await git.git(gate.root, ['ls-remote', '--refs', 'origin', ref], { timeoutSec: config.git.networkTimeoutSec });
      if (gate.branch !== branch || stdout.trim() !== gate.head + '\t' + ref) fail(409, 'Сначала отправьте проверенный HEAD в origin.');
      await gate.verify();
    }
    const open = via === 'agent' ? await findOpenPr({ config, mcp, branch, base, ...remote }) : null;
    if (via === 'agent' && !open) {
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
}
