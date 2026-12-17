import { samePath } from './workspace-paths.js';
import path from 'node:path';
import * as git from './git.js';
import { launchers } from './launchers.js';
import { managedDelivery } from './tasks.js';
import { nativeTemplate } from './task-intent.js';
import { fail, redactAgentText, render } from './orchestration-common.js';
import { fileList, formatMessage } from './git-conventions.js';

const GENERIC_REWORK = '{key} {title}: нужны правки: {notes}'; // agents without a task command (/full-task)

const REPORT_RE = /^Worker report \((?:done|failed)\): ([\s\S]*)$/;
const TASK_VARS = ['{taskUrl}', '{key}', '{id}', '{description}'];
export const DEFAULT_TASK_PROMPT = '{key}: {title}\n\n{description}\n\nСсылка: {taskUrl}{notes}';

export function effectiveTaskPromptTemplate(config, agent) {
  return nativeTemplate(config.agents[agent]?.taskPromptTemplate ?? config.tasks?.promptTemplate) || DEFAULT_TASK_PROMPT;
}

export function createTaskTemplates({ config, tasks, sessions, db, projectSettings, gitCfg, findWs }) {
  const lastSummary = (task) => {
    for (let i = task.log.length - 1; i >= 0; i--) {
      const e = task.log[i];
      if ((e.type === 'agent_done' || e.type === 'agent_failed') && e.data?.summary) return e.data.summary;
      const m = !e.type && e.text.match(REPORT_RE); // entries written before typed logs
      if (m) return m[1];
    }
    return null;
  };

  function promptTemplate(agent) {
    const tpl = effectiveTaskPromptTemplate(config, agent);
    if (!TASK_VARS.some((v) => tpl.includes(v))) {
      fail(400, `ошибка настроек: в шаблоне промпта задачи для «${agent}» нет ни одной из переменных ${TASK_VARS.join(' ')} — агент начал бы без задачи`);
    }
    return tpl;
  }

  function taskPrompt(task, s, { notes = '', exactRef } = {}) {
    const vars = promptVars(task, s, notes.trim() ? ` ${notes.trim()}` : '');
    if (exactRef) vars.taskUrl = vars.url = exactRef;
    return render(promptTemplate(s.agent), vars);
  }

  /** «Доработка» prompt: agents.<id>.reworkPromptTemplate ({notes} = the user's text as is). */
  function reworkPrompt(task, s, notes) {
    return render(reworkTemplate(s.agent), promptVars(task, s, notes.trim()));
  }

  /** The agent's effective «Доработка» template: its config (e.g. a person's /full-task), its launcher's default, generic. */
  function reworkTemplate(agent) {
    const a = config.agents[agent];
    return nativeTemplate(a?.reworkPromptTemplate) || launchers[a?.launcher]?.defaults.reworkPromptTemplate || GENERIC_REWORK;
  }

  /** Presets for the «Доработка» popover: the effective default first. */
  const reworkPresets = (agent) => [...new Set([reworkTemplate(agent), ...(config.agents[agent]?.reworkPromptPresets || []), GENERIC_REWORK])];

  function promptVars(task, s, notes) {
    const agentCfg = config.agents[s.agent] || {};
    const ws = findWs(s.workspaceId);
    return {
      key: tasks.key(task),
      id: task.id,
      title: task.title,
      description: task.description,
      url: task.externalUrl || '',
      taskUrl: task.externalUrl || tasks.key(task), // local tasks have no URL; the key still identifies them
      targets: task.targets.join(', '),
      branch: s.branch || task.branch || '',
      repo: ws?.name || path.basename(s.cwd),
      notes,
      runId: s.id,
      registryDir: sessions.registryDir(s.id),
      settingsPath: s.settingsPath || '',
      approvalMode: s.approvalMode || agentCfg.approvalMode || '',
    };
  }

  // ---- commit / PR prefill ----

  async function gitSuggest(cwd, requestedBase, purpose) {
    if (typeof cwd !== 'string' || !cwd) fail(400, 'нужен cwd');
    const dir = path.resolve(cwd);
    const baseOnly = purpose === 'base';
    const tree = baseOnly ? git.localWorktree(dir) : undefined;
    const st = baseOnly ? tree ?? { branch: await git.currentBranch(dir) } : await git.status(dir, config.git.excludeFromCommit);
    const g = gitCfg();
    let task = null;
    let portRec = null;
    for (const t of db.tasks) {
      portRec = t.ports.findLast((p) => p.cwd && samePath(p.cwd, dir));
      if (portRec) {
        task = t;
        break;
      }
    }
    task ||= db.sessions
      .filter((s) => s.taskId && samePath(s.cwd, dir))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .map((s) => tasks.find(s.taskId))
      .find(Boolean) || null;
    task ||= db.tasks.find((t) => (t.worktrees || []).some((w) => samePath(w.path, dir))) || null;
    const project = projectSettings?.gitRules?.projectFor(dir, tree);
    const mainPath = project?.path || (!task && (await git.worktrees(dir).catch(() => []))[0]?.path);
    if (!task && st.branch) {
      const inRepo = (t) => !!mainPath && !!findWs(t.workspaceId) && samePath(findWs(t.workspaceId).path, mainPath);
      const hasKey = (t) => new RegExp(`(^|[^A-Za-z0-9])${tasks.key(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9])`, 'i').test(st.branch);
      const cands = db.tasks.filter((t) => (!t.workspaceId || !mainPath || inRepo(t)) && (t.branch === st.branch || hasKey(t)));
      task = cands.find((t) => inRepo(t) && t.branch === st.branch) ?? cands.find(inRepo) ?? cands.find((t) => t.branch === st.branch) ?? cands[0] ?? null;
    }
    const workspace = project || mainPath && db.workspaces.find((item) => item.isGit && samePath(item.path, mainPath));
    if (requestedBase != null && (!requestedBase || requestedBase.startsWith('-') || requestedBase.length > 240 ||
        (await git.git(dir, ['check-ref-format', 'refs/heads/' + requestedBase], { ok: [0, 1, 128] })).code)) {
      fail(400, 'Недопустимое имя целевой ветки');
    }
    const base = requestedBase ?? portRec?.target ?? task?.targets[0] ??
      await (projectSettings?.baseForAsync ?? projectSettings?.baseFor)?.(workspace?.id) ?? g.defaultBase;
    if (baseOnly) return { branch: st.branch, base };
    const work = st.files.filter((f) => !f.service); // git.excludeFromCommit: never suggested
    const key = task ? tasks.key(task) : null;
    const fallback = st.branch && st.branch !== base ? st.branch : work[0] ? `Update ${work[0].path}` : 'Update';
    const rules = await projectSettings?.gitRules?.get(dir, 'messages') ?? {};
    const summary = task ? lastSummary(task) : null;
    const files = fileList(work.map(f => f.path));
    const desc = task?.description?.trim();
    const vars = { key, id: task?.id, title: task?.title || fallback, branch: st.branch || '', target: base,
      summary: summary || task?.title || '', description: desc || '', files };
    const title = tpl => task ? render(tpl, vars) : fallback;
    // Only the current task's branch changes belong in a PR. Never pass log messages to the agent.
    let commits = [];
    if (!purpose && !rules.prBodyTemplate && key) {
      const ref = await git.startPoint(dir, base, true, config.git?.autoFetch) ?? base;
      const log = await git.git(dir, ['--no-lazy-fetch', '-c', 'log.showSignature=false', 'log', '-12', '--format=%s', '--end-of-options', `${ref}..HEAD`, '--'],
        { maxBuffer: 16384 }).catch(() => null);
      commits = (log?.stdout ?? '').split('\n').filter(line => line.startsWith(key + ' ') && !line.includes('@') &&
        !/\b[A-Z][A-Z0-9_]*-\d+\b/.test(line.slice(key.length))).map(line => redactAgentText(line.slice(0, 150)));
    }
    const limits = config.integrations?.pr?.limits || {}; // the code host's byte limits (sourcecontrol: 100 / 512)
    return {
      taskId: task?.id ?? null,
      key,
      ...(purpose ? { rules } : {}),
      branch: st.branch,
      ...(task && managedDelivery(task) ? { head: await git.resolveCommit(dir, 'HEAD') } : {}),
      base,
      // no task key: empty (the agent writes the message, /api/git/generate) — never the branch name and a file list
      commit: task ? formatMessage('commit', rules, vars, title(g.commitTitleTemplate), [summary, files].filter(Boolean).join('\n\n')) : { title: '', body: '' },
      pr: {
        ...formatMessage('pr', rules, vars, title(g.prTitleTemplate), [
          desc && (desc.length > 600 ? `${desc.slice(0, 600)}...` : desc),
          task?.externalUrl,
          `Target: ${base}`,
          summary && `Summary: ${summary}`,
          commits.length && `Commits:\n${commits.map((l) => `- ${l}`).join('\n')}`,
        ].filter(Boolean).join('\n\n'), limits),
        base,
      },
    };
  }

  return { promptTemplate, taskPrompt, reworkPrompt, reworkTemplate, reworkPresets, gitSuggest };
}
