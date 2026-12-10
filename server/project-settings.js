import fs from 'node:fs';
import path from 'node:path';
import * as git from './git.js';
import { suggestCheck } from './checks.js';
import { expandHome } from './config.js';
import { discoverSddWorkflows, taskSkillCatalog } from './sdd-workflows.js';
import { samePath } from './workspace-paths.js';

export function createProjectSettings({ config, store }) {
  const { db } = store;
  const projects = () => db.workspaces.filter((w) => !w.kind);
  const baseOverride = (id) => db.prefs?.baseByWorkspace?.[id] ?? null;
  function baseFor(id) {
    const workspace = id && projects().find((w) => w.id === id && w.isGit);
    return baseOverride(id) ?? (workspace && git.defaultBranchSync(workspace.path)?.branch) ?? config.git.defaultBase;
  }
  const checkOverride = (id) => db.prefs?.checksByWorkspace?.[id] ?? null;
  const configuredCheck = (id) => checkOverride(id) ?? config.checks?.byWorkspace?.[id] ?? null;

  function recordCheck(id, result) {
    if (!id) return;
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

  async function summary() {
    const workspaces = projects();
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

  return { baseFor, checkOverride, configuredCheck, recordCheck, summary };
}
