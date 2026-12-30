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


export const readOnlyInstruction = text => /(?:^|[\s,;:])(?:только\s+чтение|без\s+(?:правок|изменени[яй]\s+файлов)|не\s+(?:из)?меняй\s+файлы|read[- ]only|do not (?:edit|modify) files)(?=\s*(?:$|[.,:;!\n]))/iu.test(text);

// Only the initial shared-folder assignment (or a new explicit user turn)
// supplies destinations. Workspace matches are coverage hints, never grants.
export function batchAssignment(input, projects) {
  if (typeof input !== 'string' || input.length > 120000) return null;
  const text = input.split(/(?:^|\r?\n\r?\n)Вложения:\r?\n/u, 1)[0].trim();
  if (!text || /^[\/!>]/.test(text) || /\?\s*$/.test(text)) return null;
  // Keep the original line numbers for sourceRefs when skipping examples.
  const request = text.replace(/~~~[\s\S]*?~~~|[\x60]{3}[\s\S]*?[\x60]{3}|«[^»]*»|"[^"\n]*"|^>.*$/gm,
    block => block.replace(/[^\n]+/g, ' ')).toLowerCase();
  if (/(?:не (?:выполняй|делай|запускай|делегируй|создавай|разделяй|меняй)|без (?:суб)?агентов|в одном чате|работай (?:сам|один)|сделай сам|только (?:план|анализ)|do not|don.t|no (?:sub)?agents|work alone)/iu.test(request)) return null;
  if (readOnlyInstruction(request)) return null;
  const action = /^(?:(?:пожалуйста|давай|please)[, ]+)?(?:выполни|сделай|реализуй|обнови|доделай|исправь|поправь|переведи|добавь|внедри|подготовь|нужно|надо|implement|complete|update|fix|apply|migrate)(?=\s|[:,])/iu;
  if (!action.test(request) && !/^(?:вот |есть )?\d+ (?:задач|сервис|проект)[\s\S]*[,.!\n]\s*(?:делай|сделай|выполни|реализуй)\s*[.!]*$/iu.test(request)) return null;
  const declared = /^(?:[^\n\d]{0,40}\s)?(\d{1,3})\s+(?:задач[а-я]*|сервис[а-я]*|проект[а-я]*|репозитори[а-я]*|tasks?|services?|projects?|repositories)(?=\s|[,:.!]|$)/iu.exec(request);
  const rows = request.split(/\r?\n/);
  const entries = rows.flatMap((line, i) => {
    const item = /^\s*(?:[-*•]|\d{1,3}[.)])\s+(\S.*)$/u.exec(line);
    if (!item) return [];
    const prefix = /^(?:(аналитик|analyst)|qa|тестировщик|tester)(?:\s*:\s*|\s+[-–—]\s+)(?=\S)/iu.exec(item[1]);
    const role = prefix && (prefix[1] ? 'analyst' : 'tester');
    return [{ line: i + 1, role, text: item[1], offset: prefix?.[0].length ?? 0 }];
  });
  const header = rows[0].replace(/[.,:]$/, '');
  const roleList = entries.some(e => e.role === 'analyst') && entries.some(e => e.role === 'tester');
  const explicitList = roleList || entries.length >= 2 && /(?:задач(?:и|у|[а-я]* по)|сервис(?:ы|ам|ов|ах)|проекты|репозитории|tasks|services|projects|repositories)/iu.test(header);
  if (!declared && !explicitList && !/(?:сервис[ыаов]|проект[ыаов]|репозитори|services|projects|repositories)/iu.test(header)) return null;
  if (/(?:пример|документаци[юя] (?:о|про)|example|образец)/iu.test(header)) return null;
  const labels = new Map();
  for (const ws of projects) {
    if (ws.kind || !ws.id || !ws.name) continue;
    const label = ws.name.toLowerCase();
    labels.set(label, labels.has(label) ? null : ws.id);
  }
  const names = entries.length ? entries.map(e => e.text.slice(roleList ? e.offset : 0).split(/[\s:,]/u, 1)[0])
    : header.split(/[\s,;:/]+/u);
  const destinations = roleList && /(?:^|\s)(?:(?:сервис|проект)(?:ы|ов|ах|ам)|services|projects)\s+(.+)$/u.exec(header);
  if (destinations) names.push(...destinations[1].split(/[,;]|\s(?:и|and)\s/u).map(name => name.trim()));
  const workspaceIds = [...new Set(names.map(name => labels.get(name.replace(/^[\x60(]|[\x60).]$/g, ''))).filter(Boolean))];
  const count = Math.max(Number(declared?.[1] ?? 0), explicitList ? entries.length : 0, workspaceIds.length);
  if (count < 2 || count > 50) return null;
  return { count, lines: explicitList ? entries.map(e => e.line) : [], workspaceIds };
}

export function batchGuidance(batch, limits) {
  return 'В запросе несколько работ (' + batch.count + '). Один координатор ведёт общий план. ' +
    (batch.workspaceIds.length ? 'Проверь через workspace_list проекты ' + batch.workspaceIds.join(', ') + '. ' : '') +
    (batch.lines.length ? 'Учти все пункты в строках ' + batch.lines.join(', ') + ' через sourceRefs, если доступны briefSources. ' : '') +
    'Передай весь план через submit_plan сразу. Объедини связанные правки одного сервиса, независимые сервисы раздели по исполнителям. ' +
    'Для анализа требований укажи teamRole="analyst", для независимой проверки QA — teamRole="tester". Для работы без правок укажи access="read". ' +
    'Проверку результата свяжи с автором через dependencies. Harness сам назначает независимое ревью изменений. ' +
    'Сверку общих контрактов, интеграцию и отчёт привяжи к их входам, если они нужны. ' +
    'Свободного места дождётся очередь. Лимиты на задачу ' + limits.task + ', всего ' + limits.global + ', тяжёлых проверок ' + limits.checks + '. ' +
    'Для нового обычного плана с точными writePaths используй scopeFromNodes=true без отдельного workScope. ' +
    'При новых фактах меняй только затронутые шаги через revise_plan, не дублируй выполненную работу.';
}

export function batchPlanGap(batch, nodes) {
  if (!batch) return null;
  const missing = batch.workspaceIds.filter(id => !nodes.some(n => !n.kind && n.workspaceId === id));
  if (missing.length) return 'Нет шагов для проектов ' + missing.join(', ') + '.';
  if (nodes.length < 2) return 'Для нескольких поручений предусмотрен только один шаг.';
  return null;
}
