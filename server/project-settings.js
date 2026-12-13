import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as git from './git.js';
import { suggestCheck } from './checks.js';
import { expandHome } from './config.js';
import { discoverSddWorkflows, taskSkillCatalog } from './sdd-workflows.js';
import { samePath } from './workspace-paths.js';
import { createGitConventions } from './git-conventions.js';

export const checkDigest = command => createHash('sha256').update(command).digest('hex');

// Project settings show the last run across worktrees. Publication needs the actual checkout and assignment.
export function publicationScope(db, cwd) {
  const tree = git.localWorktree(cwd);
  if (!tree) return null;
  const project = db.workspaces.find(w => w.isGit && !w.kind &&
    (samePath(w.path, tree.root) || samePath(path.join(w.path, '.git'), tree.commonDir)));
  if (!project) return null;
  const matches = db.tasks.flatMap(task => {
    if (!task.assigneeSessionId || task.status === 'done' || task.hidden) return [];
    const worker = db.sessions.find(s => s.id === task.assigneeSessionId);
    if (!worker || worker.archived || worker.taskId !== task.id) return [];
    const worktree = task.worktrees?.find(w => w.path && samePath(w.path, tree.root));
    if (!worktree && !samePath(worker.worktreePath || worker.cwd, tree.root)) return [];
    const branch = worktree?.branch ?? task.branch ?? worker.branch;
    if (branch && branch !== tree.branch) return [];
    const start = task.log?.findLast(e => e.type === 'started' || e.type === 'rework')?.at ?? task.takenAt ?? task.createdAt;
    return [{ task, worker, start }];
  });
  const current = matches.sort((a, b) => b.start - a.start)[0];
  const key = checkDigest(JSON.stringify([project.id, tree.commonDir, tree.root, tree.branch]));
  const assignment = current ? JSON.stringify([current.task.id, current.worker.id, current.start, current.worker.plan?.attemptId]) : null;
  return { ...tree, key, workspaceId: project.id, assignment, task: current?.task };
}

export function optionalChecks(db, scope) {
  const checks = scope && db.publicationChecks?.[scope.key];
  return Object.entries(checks ?? {}).filter(([slot, run]) => slot !== 'required' && run.assignment === scope.assignment)
    .map(([, run]) => run);
}

// Reserve before execution. A late completion of a superseded run cannot clear a newer failure.
export function beginPublicationCheck(store, cwd, command, required) {
  const scope = publicationScope(store.db, cwd);
  if (!scope) return () => {};
  const checks = store.db.publicationChecks ||= {};
  const commandDigest = checkDigest(command);
  const slot = required ? 'required' : commandDigest;
  const record = { id: randomUUID(), assignment: scope.assignment, commandDigest, state: 'running', at: Date.now() };
  (checks[scope.key] ||= {})[slot] = record;
  store.commitDb();
  return result => {
    if (checks[scope.key][slot] !== record) return;
    const { state, head, fingerprint, ok, timedOut, code, fullTree } = result;
    Object.assign(record, { state, head, fingerprint, ok, timedOut, code, fullTree, at: result.at ?? Date.now() });
    if (!required && state === 'passed' && ok && !timedOut) delete checks[scope.key][slot];
    store.commitDb();
  };
}

export function createProjectSettings({ config, store }) {
  const { db } = store;
  for (const pair of Object.values(db.publicationChecks ?? {})) {
    for (const run of Object.values(pair)) if (run.state === 'running') run.state = 'interrupted';
  }
  const projects = () => db.workspaces.filter((w) => !w.kind);
  const baseOverride = (id) => db.prefs?.baseByWorkspace?.[id] ?? null;
  const baseProject = id => id && db.workspaces.find(w => w.id === id && w.isGit && !w.kind);
  function baseFor(id) {
    const workspace = baseProject(id);
    return baseOverride(id) ?? (workspace && git.defaultBranchSync(workspace.path)?.branch) ?? config.git.defaultBase;
  }
  async function baseForAsync(id) {
    const workspace = baseProject(id);
    const detected = workspace && !baseOverride(id) && await git.defaultBranch(workspace.path).catch(() => null);
    return baseOverride(id) ?? detected?.branch ?? config.git.defaultBase;
  }
  const checkOverride = (id) => db.prefs?.checksByWorkspace?.[id] ?? null;
  const configuredCheck = (id) => db.workspaces.some(w => w.id === id && !w.kind)
    ? checkOverride(id) ?? config.checks?.byWorkspace?.[id] ?? null : null;

  function recordCheck(id, result, finish) {
    if (!id) return;
    if (finish) finish(result);
    else if (result.cwd && result.command && baseProject(id)) beginPublicationCheck(store, result.cwd, result.command, true)(result);
    const previous = db.projectChecks?.[id];
    if (previous?.at > result.at) return;
    (db.projectChecks ||= {})[id] = result;
    store.commitDb();
  }

  function lastRun(ws) {
    let result = db.projectChecks?.[ws.id] ?? null;
    for (const task of db.tasks) {
      for (const entry of task.log ?? []) {
        if (entry.type !== 'checks' || entry.at <= (result?.at ?? 0)) continue;
        const run = entry.data?.results?.find((r) => r.cwd && r.evidence &&
          (samePath(r.cwd, ws.path) || task.worktrees?.some((tree) => tree.workspaceId === ws.id && samePath(tree.path, r.cwd)) ||
            db.sessions.some((s) => s.id === task.checks?.workerSessionId && s.workspaceId === ws.id && samePath(s.cwd, r.cwd))));
        if (run) result = { ...run, scope: 'worktree', at: entry.at, head: run.evidence.head };
      }
    }
    return result;
  }

  async function summary(workspaceId) {
    const workspaces = projects().filter(ws => workspaceId === undefined || ws.id === workspaceId);
    if (workspaceId !== undefined && !workspaces.length) throw Object.assign(new Error('Проект не найден'), { status: 404 });
    const projectDirs = workspaces.map((ws) => ws.path);
    const agentCfg = config.agents[config.defaultAgent];
    return Promise.all(workspaces.map(async (ws) => {
      const options = { cwd: ws.path, agentCfg, projectDirs };
      const [detected, remotes, head] = ws.isGit ? await Promise.all([
        git.defaultBranch(ws.path).catch(() => null), git.remoteInfo(ws.path).catch(() => null),
        git.git(ws.path, ['rev-parse', '--verify', 'HEAD']).then(({ stdout }) => stdout.trim(), () => null),
      ]) : [null, null, null];
      const discovered = suggestCheck(ws.path);
      const override = checkOverride(ws.id);
      const configured = configuredCheck(ws.id);
      const base = baseOverride(ws.id);
      const known = (file) => fs.statSync(path.join(ws.path, file), { throwIfNoEntry: false })?.isFile();
      const instructions = ['AGENTS.md', 'GIGACODE.md', '.gigacode/GIGACODE.md'].filter(known);
      const extensions = [...taskSkillCatalog(options).map(({ resource }) => resource), ...discoverSddWorkflows({ ...options, includeCatalog: true }).catalog]
        .filter((entry) => entry.file && !path.isAbsolute(path.relative(ws.path, entry.file)) && !path.relative(ws.path, entry.file).startsWith('..' + path.sep));
      return {
        id: ws.id, name: ws.name, cwd: ws.path, isGit: ws.isGit, repository: remotes?.repo ?? null, head,
        base: { effective: base ?? detected?.branch ?? config.git.defaultBase, detected: detected?.branch ?? null,
          source: base ? 'override' : detected?.source ?? 'fallback', override: base },
        worktreeRoot: ws.isGit ? git.worktreeRootFor(ws.path, config.worktreeRoot) : null,
        sddStorage: agentCfg?.sddStorage ? path.resolve(ws.path, expandHome(agentCfg.sddStorage)) : null,
        reviewMode: config.orchestration?.reviewMode,
        instructions,
        extensions: [...new Set(extensions.map((entry) => entry.name))].sort(),
        check: { discovered, configured, inherited: config.checks?.byWorkspace?.[ws.id] ?? null, override,
          effective: configured ?? discovered, lastRun: lastRun(ws) },
      };
    }));
  }

  return { baseFor, baseForAsync, checkOverride, configuredCheck, recordCheck, summary, gitRules: createGitConventions(config, db) };
}
