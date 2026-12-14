import path from 'node:path';
import { insidePath, samePath } from './workspace-paths.js';
import { localWorktree } from './git.js';
import { editorTargets } from './launchers.js';
import { isCheck } from './behavior-guard.js';

// Keep only a directory and an action class. Output, arguments and file contents
// do not need to be copied into the coordinator's context.
function actionFolder(tool, cwd) {
  const { name, input } = tool;
  if (!input || tool.status !== 'ok' || tool.mcpCall || tool.mcpIdentityConflict) return;
  const files = editorTargets(name, input);
  if (files.length === 1) return { folder: path.dirname(path.resolve(cwd, files[0])), access: 'write' };
  if (name !== 'run_shell_command' || typeof input.command !== 'string' || input.remote ||
      (tool.exitCode !== 0 && !(tool.bgShell?.id && input.run_in_background === true))) return;
  const locations = [input.cwd, input.directory, input.dir_path, input.workdir, input.working_directory].filter(Boolean);
  if (locations.some(value => typeof value !== 'string' || value !== locations[0])) return;
  let command = input.command.trim();
  let folder = path.resolve(cwd, locations[0] || '.');
  // Only an explicit local directory, never a path found in output or arguments.
  const prefix = /^cd\s+(?:\/d\s+)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|]+))\s*&&\s*/i.exec(command);
  if (prefix) {
    folder = path.resolve(folder, prefix[1] || prefix[2] || prefix[3]);
    command = command.slice(prefix[0].length);
  }
  if ((!tool.bgShell && !isCheck(command)) || !command || /[\r\n;&|]/.test(command)) return;
  return { folder, access: 'read', independent: true };
}

export function recordProjectAction(state, tool, cwd, projects) {
  const action = actionFolder(tool, cwd);
  if (!action || !insidePath(cwd, action.folder) || samePath(cwd, action.folder)) return;
  const tree = localWorktree(action.folder);
  if (!tree || !insidePath(cwd, tree.root) || !insidePath(cwd, tree.commonDir)) return;
  const repo = process.platform === 'win32' ? tree.commonDir.toLowerCase() : tree.commonDir;
  if (state.has(repo)) return;
  const owner = projects.find(w => w.isGit && !w.kind && w.path &&
    (samePath(w.path, tree.root) || samePath(path.join(w.path, '.git'), tree.commonDir)));
  if (owner) state.set(repo, { workspaceId: owner.id, repo, access: action.access, independent: action.independent });
}

// The caller supplies the current attempt's confirmed actions and canonical projectIdentity.repo values.
// This is advice for the lead, never an authorization, a plan or a second agent turn.
export function projectBatchHint(state, session, { attemptId, targets, strategy, canPlan, adviceEnabled }) {
  const route = session?.workRoute;
  if (!state || !attemptId || state.sentFor === attemptId || canPlan !== true || adviceEnabled !== true || strategy !== 'adaptive' ||
      route?.preference !== 'adaptive' || route.state !== 'ready' || route.strategy !== 'inspect' || route.executionMode !== 'solo' ||
      !session.atRoot || !session.routingId || route.id !== session.routingId || session.role !== 'coordinator' ||
      session.kind !== 'chat' || !session.readOnly || session.parentId || session.virtual ||
      session.status !== 'running' || session.turnClosing || session.pendingQuestion ||
      session.archived || session.stopping || session.interrupted || session.acpRecovery || session.investigationOnly ||
      session.approvalMode === 'plan' || session.delegatedApprovalMode === 'plan' || session.plan || session.orchestrationPlan ||
      route.planId || session.waitingFor || session.openQuestionCount || session.queue?.length ||
      (session.mcpLease && session.mcpLease.id !== attemptId) || !Array.isArray(targets) || targets.length < 2) return null;
  const decision = session.workAssessment;
  if (decision && decision.turn === session.turnCount && decision.result?.state !== 'ready') return null;

  const allowed = route.workspaceIds?.length ? new Set(route.workspaceIds) : null;
  const byWorkspace = new Map();
  for (const target of targets) {
    if (!target || target.access !== 'write' && !(target.access === 'read' && target.independent === true)) continue;
    const { workspaceId, repo } = target;
    if (typeof workspaceId !== 'string' || !workspaceId.trim() || typeof repo !== 'string' || !repo.trim()) continue;
    if (allowed && !allowed.has(workspaceId)) continue;
    if (byWorkspace.has(workspaceId) && byWorkspace.get(workspaceId) !== repo) return null;
    byWorkspace.set(workspaceId, repo);
  }
  if (new Set(byWorkspace.values()).size < 2) return null;

  state.sentFor = attemptId;
  return 'Работа затронула несколько проектов. Перед продолжением проверь, какие результаты независимы. ' +
    (route.assessmentPending ? 'При подтверждении выбери independent_parts через assess_work. ' : '') +
    'Независимые части поручи разным исполнителям в одном submit_plan с зависимостями и критериями. Сверь уже запущенное, не дублируй фоновые команды.';
}
