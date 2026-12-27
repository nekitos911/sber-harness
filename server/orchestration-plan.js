import { randomUUID } from 'node:crypto';
import { planMcp, satisfiesMcp } from './required-mcp.js';
import { overlaps, portableKey } from './write-scope.js';

const ACTIVE = new Set(['dispatching', 'running', 'verifying']);
const OWNS_ATTEMPT = new Set([...ACTIVE, 'recovering']);
const BLOCKED = new Set(['failed', 'blocked', 'cancelled']);
const DEPENDENCY_BLOCKED = 'Не принята зависимость';
const terminal = new Set(['accepted', ...BLOCKED]);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// Only pre-dispatch validation may issue a definite not-executed receipt.
// Keep the explanation independent of paths and untrusted job descriptions.
export function rejectPlan(status, message, hint, planAdmission) {
  throw Object.assign(new Error(message), { status, details: {
    code: 'ADMISSION_REJECTED', execution: 'not_executed', retry: 'after_correction', hint,
    ...(planAdmission && { planAdmission }),
  } });
}

// A responsibility within the plan is independent of the provider profile and the permission role.
export const TEAM_ROLES = {
  analyst: ['Аналитик', 'Уточни цель, ограничения и проверяемые критерии. Передай выявленные противоречия и зависимости.'],
  architect: ['Архитектор', 'Согласуй границы компонентов, интерфейсы и совместимость изменений.'],
  developer: ['Разработчик', 'Реализуй свою часть и проверь её тестами. Передай результат и оставшиеся риски.'],
  backend: ['Бэкенд-разработчик', 'Согласуй контракт с потребителями, реализуй серверную часть и проверь её тестами.'],
  frontend: ['Фронтенд-разработчик', 'Сверь контракт с поставщиком данных, реализуй интерфейс и проверь пользовательский сценарий.'],
  designer: ['Дизайнер', 'Проверь сценарий и состояния интерфейса, доступность и согласованность с приложением.'],
  tester: ['Тестировщик', 'Проверь результат по критериям и пограничным случаям. Передай воспроизведение дефекта и проверь исправление.'],
  reviewer: ['Ревьюер', 'Независимо сверь изменения с требованиями и регрессиями, укажи проверяемые замечания.'],
  auditor: ['Аудитор', 'Независимо сверь фактический результат, ограничения и доказательства по каждому требованию.'],
  researcher: ['Исследователь', 'Проверь предположения по источникам и передай подтверждённые факты с ограничениями.'],
  writer: ['Технический писатель', 'Сверь документацию с поведением системы и проверь примеры.'],
  operations: ['Инженер эксплуатации', 'Проверь окружение, воспроизводимость и восстановление. Публикация требует отдельного разрешения.'],
};

export function teamRole(node) {
  if (node.kind === 'integration') return { teamRole: 'integration', teamRoleLabel: 'Интеграция' };
  const key = node.teamRole ?? (node.access === 'write' ? 'developer' : 'researcher');
  return { teamRole: key, teamRoleLabel: TEAM_ROLES[key][0] };
}

function planPaths(value, field, node) {
  if (value == null) return undefined;
  if (node.kind || node.access !== 'write' || !Array.isArray(value) || !value.length || value.length > 128 ||
    value.some((file) => typeof file !== 'string' || file.length > 500)) fail(400, `Неверный ${field} узла ${node.id}`);
  let keys;
  try { keys = value.map(portableKey); } catch { fail(400, `Непереносимый путь в ${field} узла ${node.id}`); }
  if (keys.some((key, index) => keys.slice(0, index).some((other) => overlaps(other, key)))) {
    fail(400, `Пересечение путей в ${field} узла ${node.id}`);
  }
  return [...value].sort();
}

// Only an explicit request can derive a new scope. The caller passes the
// result through the same admission checks as a hand-written workScope.
export function scopeFromNodes(nodes) {
  const areas = new Map();
  for (const n of nodes) {
    if (n.kind || n.access === 'write' && !n.writePaths?.length) rejectPlan(409,
      'Не хватает точных путей для автоматического workScope',
      'Укажи writePaths каждого пишущего узла. Для интеграции передай workScope явно.');
    const row = areas.get(n.workspaceId) ?? { workspaceId: n.workspaceId, access: n.access, criteria: [],
      reason: 'Границы по критериям и файлам назначенных узлов' };
    row.criteria = [...new Set([...row.criteria, ...n.acceptance])];
    if (n.access === 'write') {
      row.access = 'write';
      row.writePaths = [...new Set([...(row.writePaths ?? []), ...n.writePaths, ...(n.checkpointPaths ?? [])])];
    }
    areas.set(n.workspaceId, row);
  }
  for (const row of areas.values()) {
    if (row.access !== 'write') continue;
    const written = new Set(nodes.filter(n => n.workspaceId === row.workspaceId && n.access === 'write').flatMap(n => n.acceptance));
    const review = row.criteria.filter(text => !written.has(text));
    if (review.length) row.readCriteria = review;
  }
  return [...areas.values()];
}

// For a new ordinary plan only. A dependent review can have its own
// acceptance wording. It cannot grant a write path or change a writer's task.
export function withReviewCriteria(input, nodes) {
  if (!Array.isArray(input)) return input;
  return input.map(area => {
    if (area?.access !== 'write' || area.readCriteria !== undefined || !Array.isArray(area.criteria)) return area;
    const writers = nodes.filter(n => n.workspaceId === area.workspaceId && n.access === 'write' && !n.kind);
    if (!writers.length) return area;
    const assigned = new Set(writers.flatMap(n => n.acceptance));
    const checks = nodes.filter(n => n.access === 'read' && n.workspaceId === area.workspaceId &&
      n.dependencies.some(id => writers.some(w => w.id === id)));
    const readCriteria = [...new Set(checks.flatMap(n => n.acceptance).filter(text => !assigned.has(text)))];
    if (!readCriteria.length || !area.criteria.some(text => assigned.has(text))) return area;
    return { ...area, criteria: [...new Set([...area.criteria, ...readCriteria])], readCriteria };
  });
}

// Scope belongs to the assignment. A profile or teamRole never grants access.
export function prepareWorkScope(input, workspaceIds, criteria, previous) {
  if (!Array.isArray(input) || !input.length || input.length > 50) fail(400, 'Нужны границы работы по проектам в workScope');
  const pending = new Set(workspaceIds);
  const required = new Set(criteria);
  const scope = input.map(row => {
    if (!row || !pending.delete(row.workspaceId) || !['read', 'write'].includes(row.access)) {
      rejectPlan(409, 'Укажите каждый допущенный workspaceId в workScope один раз',
        'Включи в одну строку проекта критерии всех его узлов и точные пути записи. Сверь ID по workspace_list.');
    }
    if (typeof row.reason !== 'string' || !row.reason.trim() || row.reason.length > 1000 ||
        !Array.isArray(row.criteria) || !row.criteria.length || row.criteria.length > 120 ||
        row.criteria.some(text => typeof text !== 'string' || !text.trim() || text.length > 1000)) {
      fail(400, 'Нужны обоснование границ и точные критерии workScope');
    }
    const writePaths = planPaths(row.writePaths, 'writePaths', { id: row.workspaceId, access: row.access });
    if (row.access === 'write' && !writePaths) fail(409, 'Укажите точные файлы записи в workScope.writePaths');
    const values = [...new Set(row.criteria.map(text => text.trim()))].sort();
    if (criteria && values.some(text => !required.has(text))) fail(409, 'Критерий workScope не подтверждён подготовкой задачи');
    const prior = previous?.find(item => item.workspaceId === row.workspaceId);
    const readers = row.readCriteria ?? prior?.readCriteria ?? [];
    if (!Array.isArray(readers) || readers.length && (row.access !== 'write' || readers.some(text => !values.includes(text)))) {
      fail(409, 'Критерии чтения должны входить в общие критерии проекта.');
    }
    const readCriteria = [...new Set(readers)].sort();
    if (readCriteria.length === values.length ||
        prior && JSON.stringify(readCriteria) !== JSON.stringify(prior.readCriteria ?? [])) {
      fail(409, 'Нельзя заменить проверку результата поручением на запись или изменить тип принятого критерия.');
    }
    if (previous && (!prior || prior.access !== row.access || writePaths?.some(file => !prior.writePaths.includes(file)) ||
        values.some(text => !prior.criteria.includes(text)))) fail(409, 'Нельзя расширить зафиксированные границы задания');
    return { workspaceId: row.workspaceId, access: row.access, reason: row.reason.trim(), criteria: values,
      ...(writePaths && { writePaths }), ...(readCriteria.length && { readCriteria }) };
  });
  if (pending.size || [...required].some(text => !scope.some(row => row.criteria.includes(text)))) {
    fail(409, 'В workScope пропущен проект или обязательный критерий задачи');
  }
  return scope;
}

export function checkWorkScope(scope, nodes) {
  if (!scope) return;
  for (const node of nodes) {
    const area = scope.find(item => item.workspaceId === node.workspaceId);
    if (!area || node.access === 'write' && area.access !== 'write') rejectPlan(403, 'Запись вне порученной области проекта',
      'Сверь workspaceId и access каждого узла с его строкой workScope. Сохрани разрешённую область работы.');
    // Integration merges only the checked inputs of this same workspace.
    if (node.access === 'write' && (!node.kind || node.writePaths) && (!node.writePaths?.length ||
        [...node.writePaths, ...(node.checkpointPaths ?? [])].some(file => !area.writePaths.includes(file)))) {
      rejectPlan(403, !node.writePaths?.length ? 'В узле записи отсутствует writePaths' : 'Узел выходит за границы workScope.writePaths',
        'Укажи в nodes[].writePaths точные относительные файлы из workScope.writePaths этого проекта. Проверь также checkpointPaths. Права роли менять не нужно.');
    }
    if (node.acceptance.some(text => !area.criteria.includes(text))) rejectPlan(409, 'Критерий узла вне назначенной области',
      'Сохрани точные формулировки acceptance в criteria строки workScope для того же workspaceId. Для нового обычного плана с writePaths можно указать scopeFromNodes=true без отдельного workScope.');
  }
  for (const area of scope) {
    if (area.criteria.some(text => !nodes.some(node => !node.kind && node.workspaceId === area.workspaceId &&
        node.access === (area.readCriteria?.includes(text) ? 'read' : area.access) && node.acceptance.includes(text)))) {
      rejectPlan(409, 'В плане отсутствует назначенный критерий или тип доступа для ' + area.workspaceId,
        'Критерии проверки на чтение укажи в readCriteria той же строки проекта. Для нового обычного плана с точными writePaths можно передать scopeFromNodes=true без workScope.');
    }
  }
}

export function nodeBaseline(baselines, node) {
  const base = baselines?.[node.workspaceId];
  if (base?.kind !== 'pulls') return base;
  const binding = base.entries.find(row => row.nodeId === node.id);
  if (node.access === 'write' && (!binding || !node.sourcePull ||
      binding.sourcePull.index !== node.sourcePull.index || binding.sourcePull.branch !== node.sourcePull.branch)) {
    fail(409, 'Не подтверждена привязка узла к исходному PR');
  }
  return binding;
}

function canShare(plan, node, other) {
  if (plan.baselines?.[node.workspaceId]?.kind === 'pulls') {
    return !other.unknown && !other.recovery && node.sourcePull?.index !== other.sourcePull?.index &&
      node.sourcePull?.branch !== other.sourcePull?.branch;
  }
  return !!(!other.unknown && other.recovery?.kind !== 'unknown' &&
    plan.baselines?.[node.workspaceId] && node.writePaths && other.writePaths && !node.checkpointPaths && !other.checkpointPaths &&
    plan.nodes.some((n) => n.kind === 'integration' && n.dependencies.includes(node.id) && n.dependencies.includes(other.id)));
}

export function validatePlan(nodes, workspaceExists, baselines) {
  if (!Array.isArray(nodes) || !nodes.length) fail(400, 'План должен содержать хотя бы один узел');
  if (nodes.length > 50 && !nodes.every(node => node?.taskId)) fail(400, 'Для плана свыше 50 узлов привяжите существующие карточки');
  const ids = new Set();
  const cleaned = nodes.map((node, index) => {
    if (!node || !/^[a-zA-Z0-9_-]{1,48}$/.test(node.id ?? '') || ids.has(node.id)) fail(400, 'Нужен уникальный ID узла');
    if (typeof node.goal !== 'string' || !node.goal.trim() || node.goal.length > 12000) fail(400, `Нет задания для ${node.id}`);
    if (typeof node.workspaceId !== 'string' || !workspaceExists(node.workspaceId)) rejectPlan(400, `Неизвестный workspace для ${node.id}`,
      'Возьми ID проекта из workspace_list. Общая папка не является проектом. Не подставляй чужое дерево для внешних отчётов. Для передачи результата используй зону temp и keep.');
    if (!['read', 'write'].includes(node.access)) fail(400, `Выбери access: read или write для ${node.id}`);
    if (node.read_only != null && (typeof node.read_only !== 'boolean' || node.read_only && node.access !== 'read')) {
      fail(400, 'read_only задаётся только для шага без правок');
    }
    if (node.teamRole != null && (node.kind || typeof node.teamRole !== 'string' || !Object.hasOwn(TEAM_ROLES, node.teamRole))) {
      fail(400, 'Неизвестная роль исполнителя или служебный шаг интеграции');
    }
    if (node.access !== 'read' && ['reviewer', 'auditor'].includes(node.teamRole)) fail(400, 'Независимое ревью и аудит требуют доступа только для чтения');
    if (node.baseRevision != null && (node.access !== 'write' || node.kind || typeof node.baseRevision !== 'string' ||
        !/^[a-f0-9]{7,64}$/i.test(node.baseRevision))) fail(400, 'baseRevision требует SHA исходного коммита для записи');
    const pull = node.sourcePull;
    if (node.useProjectBase != null && (typeof node.useProjectBase !== 'boolean' || node.useProjectBase &&
        (node.access !== 'write' || node.kind || node.baseRevision || pull || node.checkpointPaths))) {
      fail(400, 'useProjectBase допустим только для обычной записи без sourcePull, baseRevision и checkpointPaths');
    }
    if (pull !== undefined && (node.access !== 'write' || node.kind || node.baseRevision || !Number.isSafeInteger(pull?.index) ||
        pull.index < 1 || typeof pull.branch !== 'string' || !pull.branch || pull.branch.length > 1024 ||
        /[\s\p{Cc}]/u.test(pull.branch))) fail(400, 'sourcePull требует номер PR и исходную ветку пишущего узла без baseRevision');
    const suggestions = Array.isArray(node.suggestedSkills) ? node.suggestedSkills.filter(name =>
      typeof name === 'string' && /^[a-z0-9][\w.-]{0,79}(?::[a-z0-9][\w.-]{0,79})?$/i.test(name)) : [];
    if (node.kind != null && (node.kind !== 'integration' || node.access !== 'write' || node.profile || node.taskId)) {
      fail(400, 'Узел integration требует access: write, без профиля и карточки');
    }
    if (!Array.isArray(node.acceptance) || !node.acceptance.length || node.acceptance.length > 16 ||
        !node.acceptance.every((value) => typeof value === 'string' && value.trim() && value.length <= 500)) fail(400, `Нет критериев приёмки для ${node.id}`);
    const requirementIds = node.requirementIds ?? [];
    if (!Array.isArray(requirementIds) || requirementIds.length > 48 || new Set(requirementIds).size !== requirementIds.length ||
      requirementIds.some((id) => typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(id))) fail(400, 'Неверные ID требований узла');
    const deps = node.dependencies ?? [];
    if (!Array.isArray(deps) || !deps.every((id) => typeof id === 'string') || new Set(deps).size !== deps.length) fail(400, `Неверные зависимости ${node.id}`);
    if (node.profile != null && (typeof node.profile !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(node.profile))) fail(400, `Неверный профиль ${node.id}`);
    const rejectMcp = (field, hint) => rejectPlan(400, `Ошибка в nodes[${index}].${field}.`, hint);
    const requiredMcp = planMcp(node.requiredMcp ?? undefined, 'requiredMcp', rejectMcp);
    const optionalMcp = planMcp(node.optionalMcp ?? undefined, 'optionalMcp', rejectMcp);
    if (node.kind && (requiredMcp.length || optionalMcp.length)) rejectMcp(requiredMcp.length ? 'requiredMcp' : 'optionalMcp',
      'Назначьте MCP узлу исполнителя, который вызывает инструмент.');
    if (node.agent != null && (node.kind || typeof node.agent !== 'string' || !/^[\w.-]{1,80}$/.test(node.agent) || !requiredMcp.length)) fail(400, 'Выбор альтернативного агента требует узла с requiredMcp');
    if (node.taskId != null && (typeof node.taskId !== 'string' || !node.taskId.trim())) fail(400, `Неверная карточка узла ${node.id}`);
    if (node.sourceRefs != null && (!Array.isArray(node.sourceRefs) || node.sourceRefs.length > 12 || !node.sourceRefs.every((ref) =>
      ref && typeof ref.messageId === 'string' && /^m_[a-z0-9]{1,48}$/i.test(ref.messageId) &&
      Number.isSafeInteger(ref.fromLine) && Number.isSafeInteger(ref.toLine) && ref.fromLine >= 1 && ref.toLine >= ref.fromLine &&
      (ref.digest == null || /^[a-f0-9]{64}$/.test(ref.digest))))) fail(400, 'Неверные sourceRefs');
    if (node.hypotheses != null && (!Array.isArray(node.hypotheses) || node.hypotheses.length > 8 ||
      !node.hypotheses.every((item) => typeof item === 'string' && item.trim() && item.length <= 500))) fail(400, 'Неверные hypotheses');
    const writePaths = planPaths(node.writePaths, 'writePaths', node);
    const checkpointPaths = planPaths(node.checkpointPaths, 'checkpointPaths', node);
    ids.add(node.id);
    return {
      id: node.id, goal: node.goal.trim(),
      ...(node.baseRevision && { baseRevision: node.baseRevision.toLowerCase() }),
      ...(pull && { sourcePull: { index: pull.index, branch: pull.branch } }),
      ...(node.useProjectBase && { useProjectBase: true }),
      ...(suggestions.length && { suggestedSkills: [...new Set(suggestions)].slice(0, 16) }),
      ...(node.teamRole && { teamRole: node.teamRole }),
      ...(node.read_only && { read_only: true }),
      ...(optionalMcp.length ? { optionalMcp } : {}),
      ...(requiredMcp.length ? { requiredMcp } : {}),
      ...(node.agent && { agent: node.agent }),
      ...(requirementIds.length ? { requirementIds: [...requirementIds].sort() } : {}),
      ...(writePaths ? { writePaths } : {}), ...(checkpointPaths ? { checkpointPaths } : {}),
      ...(node.sourceRefs?.length ? { sourceRefs: node.sourceRefs.map(({ messageId, fromLine, toLine, digest }) => ({ messageId, fromLine, toLine, ...(digest ? { digest } : {}) })) } : {}),
      ...(node.hypotheses?.length ? { hypotheses: node.hypotheses } : {}),
      acceptance: [...new Set(node.acceptance.map((s) => s.trim()))],
      ...(node.kind ? { kind: node.kind } : {}), dependencies: deps, workspaceId: node.workspaceId, access: node.access, profile: node.profile ?? null, taskId: node.taskId ?? null,
    };
  });
  const byId = new Map(cleaned.map((node) => [node.id, node]));
  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) fail(400, `Цикл зависимостей у узла ${id}`);
    if (visited.has(id)) return;
    if (!byId.has(id)) fail(400, `Неизвестная зависимость ${id}`);
    visiting.add(id);
    byId.get(id).dependencies.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  };
  byId.forEach((_, id) => visit(id));
  const dependsOn = (node, id) => {
    const rest = [...node.dependencies];
    const seen = new Set();
    while (rest.length) {
      const current = rest.pop();
      if (current === id) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      rest.push(...byId.get(current).dependencies);
    }
    return false;
  };
  for (const node of cleaned) {
    // Two changes to the same live directory need an explicit order, even for disjoint filenames.
    if (baselines?.[node.workspaceId]?.kind === 'plain' && node.access === 'write' &&
        cleaned.some(other => other !== node && other.workspaceId === node.workspaceId && other.access === 'write' &&
          !dependsOn(node, other.id) && !dependsOn(other, node.id))) {
      fail(409, 'Свяжите шаги записи в одну папку без Git через dependencies');
    }
    if (node.checkpointPaths && (!node.writePaths ||
      node.dependencies.map((id) => byId.get(id)).filter((dep) => dep.workspaceId === node.workspaceId && dep.access === 'write').length !== 1)) {
      fail(400, 'checkpointPaths требует writePaths и одну зависимость записи из этого workspace');
    }
    if (node.kind !== 'integration') continue;
    const sources = node.dependencies.map((id) => byId.get(id));
    if (sources.length < 2 || sources.some((source) => source.kind || source.access !== 'write' || source.workspaceId !== node.workspaceId)) {
      fail(400, 'Узлу integration нужны минимум два узла записи из одного workspace');
    }
    const scoped = sources.filter(source => source.writePaths);
    if (scoped.length > 1 && scoped.some(source => cleaned.some(prior => prior.access === 'write' &&
      prior.workspaceId === node.workspaceId && dependsOn(source, prior.id)))) {
      fail(409, 'Параллельные источники интеграции должны начинаться с одной независимой базы');
    }
  }
  const taskIds = cleaned.map((node) => node.taskId).filter(Boolean);
  if (new Set(taskIds).size !== taskIds.length) fail(400, 'Одна карточка может входить только в один узел плана');
  return cleaned;
}

export function createScheduler({ records, save, allowedWorkspace, launch, checkProfile = () => null, canLaunch = () => true, independentWriters = () => false, writerHeld = () => false, parked = () => false, checkpoint = () => {}, onSettled = () => {}, onTerminal = () => {}, globalLimit = 4, runLimit = 3, startPaused = false }) {
  let draining;
  let wake = false;
  let lastStarted;
  const launches = new Map();
  let recoveries = 0;
  let paused = startPaused;
  const limit = (value) => typeof value === 'function' ? value() : value;
  const plans = () => Object.values(records);
  const dependency = (plan, id) => plan.nodes.find((node) => node.id === id);
  const slots = (plan) => plan.nodes.filter((node) => ACTIVE.has(node.state) && !parked(node)).length;
  const ownerPlan = (owner) => plans().find((plan) => plan.owner === owner);
  const pending = (node) => node.state === 'pending' && !node.clarification;
  const canSettle = (plan) => plan.nodes.every((node) => terminal.has(node.state) && !node.unknown);
  const pendingNode = (owner, node, baselines) => {
    const base = nodeBaseline(baselines, node);
    if (node.access === 'write' && base?.kind === 'unverifiedPull') {
      return { ...node, state: 'blocked', reason: base.reason };
    }
    const profileIssue = checkProfile(owner, node);
    return profileIssue ? { ...node, state: 'blocked', reason: profileIssue.reason, profileIssue } : {
      ...node, goalAdmittedAt: Date.now(), ...(node.kind === 'integration' && { integrationVersion: 2 }), state: 'pending' };
  };

  function tick() {
    wake = true;
    if (paused || draining) return;
    if (!plans().some(plan => !plan.settledAt && (plan.nodes.some(pending) || canSettle(plan)))) {
      wake = false;
      return;
    }
    draining = Promise.resolve().then(async () => {
      while (wake) {
        wake = false;
        let started = false;
        const current = plans().filter(plan => !plan.settledAt);
        let available = limit(globalLimit) - current.reduce((sum, plan) => sum + slots(plan), 0);
        const offset = current.findIndex((plan) => plan.id === lastStarted) + 1;
        for (const plan of [...current.slice(offset), ...current.slice(0, offset)]) {
          const { nodes, revision } = plan;
          const isCurrent = () => records[plan.id] === plan && plan.nodes === nodes && plan.revision === revision;
          let allowed = Math.min(available, limit(runLimit) - slots(plan), current.length > 1 ? 1 : Infinity);
          let waitsChanged = false;
          const waiting = (node, reason) => {
            if (node.waitReason === reason) return;
            node.waitReason = reason;
            waitsChanged = true;
          };
          // Keep the displayed order stable. Finish a ready review before
          // allocating the same slot to a new independent service.
          const reviewReady = n => pending(n) && n.access === 'read' && n.dependencies.length &&
            ['reviewer', 'tester', 'auditor'].includes(n.teamRole) && n.dependencies.every(id => dependency(plan, id).state === 'accepted');
          const order = nodes.some(reviewReady) ? [...nodes].sort((a, b) => Number(!!reviewReady(b)) - Number(!!reviewReady(a))) : nodes;
          for (const node of order) {
            if (!isCurrent()) break;
            if (!pending(node)) continue;
            const deps = node.dependencies.map((id) => dependency(plan, id));
            if (deps.some((dep) => BLOCKED.has(dep.state) && !dep.unknown)) {
              node.state = 'blocked';
              node.reason = DEPENDENCY_BLOCKED;
              save(plan);
              onTerminal(plan, node);
              wake = true;
              continue;
            }
            if (!deps.every((dep) => dep.state === 'accepted')) { waiting(node, 'dependency'); continue; }
            if (allowed <= 0) { waiting(node, 'slot'); continue; }
            const leases = node.access === 'write' ? plans().flatMap((run) => run.nodes
              .filter((other) => other.access === 'write' && (OWNS_ATTEMPT.has(other.state) || other.unknown ||
                other !== node && writerHeld(other, node)))
              .map((other) => ({ run, other }))) : [];
            let permitted;
            try {
              const exclusive = leases.filter(({ run, other }) => other.workspaceId === node.workspaceId && (run !== plan || !canShare(plan, node, other)));
              if (exclusive.length) {
                const independent = await independentWriters(node, exclusive);
                if (!isCurrent()) { wake = true; break; }
                if (!independent) { waiting(node, 'writer'); continue; }
              }
              permitted = await canLaunch(node, deps, plan, leases);
            }
            catch (error) {
              if (!isCurrent()) { wake = true; break; }
              if (node.state === 'pending') {
                node.state = 'blocked';
                node.reason = error.message;
                save(plan);
                onTerminal(plan, node);
                wake = true;
              }
              continue;
            }
            if (!isCurrent()) { wake = true; break; }
            if (node.state !== 'pending' || node.clarification ||
              !node.dependencies.every((id) => dependency(plan, id)?.state === 'accepted')) continue;
            if (!permitted) { waiting(node, node.mcpRequirements?.some((row) => row.state === 'denied') ? 'required_mcp' : 'admission'); continue; }
            delete node.waitReason;
            node.attemptId = randomUUID();
            node.attemptRevision = plan.revision;
            node.state = 'dispatching';
            save(plan);
            allowed--;
            available--;
            lastStarted = plan.id;
            started = true;
            const launching = Promise.resolve().then(() => {
              checkpoint();
              return launch(plan.owner, node, plan);
            }).then((sid) => {
              if (node.state === 'dispatching') {
                node.sessionId = sid;
                node.state = 'running';
                save(plan);
              }
            }).catch((error) => {
              if (node.state === 'dispatching') {
                node.state = 'blocked';
                node.reason = error.message;
                save(plan);
                onTerminal(plan, node);
              }
            }).finally(() => { launches.delete(launching); tick(); });
            launches.set(launching, node);
          }
          if (waitsChanged && isCurrent()) save(plan);
        }
        for (const plan of plans()) {
          if (!plan.settledAt && canSettle(plan)) {
            plan.settledAt = Date.now();
            save(plan);
            onSettled(plan);
          }
        }
        if (started && available > 0) wake = true;
      }
    }).finally(() => {
      draining = null;
      if (wake) tick();
    });
  }

  return {
    hasUpdateActivity: () => !!draining || launches.size > 0 || recoveries > 0,
    async waitForPeer(plan, caller) {
      // Only wait for a sibling that already has a slot. Pending work may depend on the caller.
      if (plan.nodes.some(n => n !== caller && n.state === 'running' && n.sessionId)) return;
      const peers = [];
      for (const [launch, node] of launches) {
        if (node !== caller && node.state === 'dispatching' && plan.nodes.includes(node)) peers.push(launch);
      }
      if (!peers.length) return;
      let timeout;
      try {
        await Promise.race([...peers, new Promise(resolve => { timeout = setTimeout(resolve, 12000); })]);
      } finally { clearTimeout(timeout); }
    },
    cancelPending(plan) {
      // An in-flight launch still needs its dispatch reservation to attach.
      // Revoking it here prevents a late launch after Stop or a new message.
      const cancelled = plan.nodes.filter(n => n.state === 'pending' || n.state === 'dispatching' && !n.sessionId && n.kind !== 'integration');
      if (!cancelled.length) return;
      for (const node of cancelled) {
        node.state = 'cancelled';
        node.reason = 'Команда остановлена пользователем';
        delete node.waitReason;
      }
      save(plan);
      for (const node of cancelled) onTerminal(plan, node);
      tick();
    },
    submit(owner, input, baselines, targets, goalConditions = [], workScope) {
      const nodes = validatePlan(input, allowedWorkspace, baselines);
      const signature = JSON.stringify(nodes);
      const existing = ownerPlan(owner);
      checkWorkScope(existing?.workScope ?? workScope, nodes);
      if (existing?.signature === signature) { tick(); return existing; }
      if (existing) fail(409, 'В этом чате уже принят план. Изменение требует отдельной ревизии. Сверьте plan_status и передайте обновлённые nodes в revise_plan с revision=' + existing.revision);
      const plan = { id: randomUUID(), owner, revision: 1, signature, ...(goalConditions.length && { goalConditions }), ...(targets ? { targets } : {}), ...(baselines ? { baselines } : {}), nodes: nodes.map((node) => pendingNode(owner, node, baselines)) };
      if (workScope) plan.workScope = workScope;
      records[plan.id] = plan;
      try {
        checkpoint();
      } catch (error) {
        delete records[plan.id];
        throw error;
      }
      save(plan);
      for (const node of plan.nodes) if (terminal.has(node.state)) onTerminal(plan, node);
      tick();
      return plan;
    },
    retry(owner, expectedRevision, ids, canRepeat = () => true, sourceId, checked) {
      const plan = ownerPlan(owner);
      if (!plan || plan.revision !== expectedRevision) fail(409, 'План изменился. Обновите plan_status.');
      if (!Array.isArray(ids) || !ids.length || ids.length > 50 || new Set(ids).size !== ids.length ||
          !ids.every(id => typeof id === 'string' && id)) fail(400, 'Перечислите ID повторяемых шагов без дублей');
      const selected = new Set(ids);
      for (const id of selected) {
        const node = dependency(plan, id);
        if (!node || !BLOCKED.has(node.state) || node.unknown || node.recovery || node.clarification ||
            node.kind || node.integration || !canRepeat(node)) fail(409, 'Шаг недоступен для повтора. Сверьте plan_status и последнюю попытку.');
      }
      // Requeue only consumers skipped because of a failed prerequisite.
      // A stopped attempt is never replayed implicitly.
      let added;
      do {
        added = false;
        for (const node of plan.nodes) {
          if (selected.has(node.id) || !node.dependencies.some(id => selected.has(id))) continue;
          if (node.state === 'blocked' && !node.sessionId && !node.attemptId && !node.unknown && !node.clarification &&
              node.reason === DEPENDENCY_BLOCKED) {
            selected.add(node.id);
            added = true;
          } else if (node.unknown || node.state === 'accepted' || OWNS_ATTEMPT.has(node.state)) {
            fail(409, 'Зависимый шаг уже получил результат или выполняется. Сверьте plan_status.');
          }
        }
      } while (added);
      const definitions = validatePlan(JSON.parse(plan.signature), allowedWorkspace, plan.baselines);
      checkWorkScope(plan.workScope, definitions);
      // A retry can acquire a missing PR tip, never rebase previously admitted work.
      let baselines = plan.baselines;
      for (const node of definitions) {
        if (!selected.has(node.id) || nodeBaseline(baselines, node)?.kind !== 'unverifiedPull') continue;
        const fresh = nodeBaseline(checked, node);
        if (fresh?.kind === 'git' && fresh.sourcePull) baselines = { ...baselines, [node.workspaceId]: checked[node.workspaceId] };
      }
      return this.replaceAttempts(plan, definitions, selected, { retry: true, sourceId, baselines });
    },
    rework(owner, expectedRevision, attempts, instructions, sourceId) {
      const plan = ownerPlan(owner);
      if (!plan?.settledAt || plan.revision !== expectedRevision || !attempts.size) fail(409, 'План изменился. Обновите plan_status.');
      for (const [id, attempt] of attempts) {
        const prior = dependency(plan, id);
        if (prior?.state !== 'accepted' || prior.access !== 'write' || prior.kind || !prior.attemptId ||
            prior.attemptId !== attempt || prior.retrySource === sourceId) fail(409, 'Выберите принятую попытку исполнителя.');
      }
      const definitions = validatePlan(JSON.parse(plan.signature), allowedWorkspace, plan.baselines);
      checkWorkScope(plan.workScope, definitions);
      const affected = new Set(attempts.keys());
      for (let size = 0; size !== affected.size;) {
        size = affected.size;
        for (const n of plan.nodes) if (n.dependencies.some(dep => affected.has(dep))) affected.add(n.id);
      }
      for (const n of plan.nodes) if (affected.has(n.id) && (!terminal.has(n.state) || n.unknown ||
          n.recovery || n.clarification || n.kind || !attempts.has(n.id) && n.access !== 'read' ||
          attempts.has(n.id) && n.dependencies.some(dep => affected.has(dep)))) {
        fail(409, 'Доработка требует сверки зависимой записи, интеграции или неизвестной попытки.');
      }
      return this.replaceAttempts(plan, definitions, affected, { rework: attempts, instructions, sourceId });
    },
    revise(owner, expectedRevision, input, baselines, retryMcp, goalConditions, outstanding, workScope) {
      const plan = ownerPlan(owner);
      if (!plan || plan.revision !== expectedRevision) fail(409, 'План уже изменился');
      const nodes = validatePlan(input, allowedWorkspace, baselines);
      checkWorkScope(plan.workScope ?? workScope, nodes);
      const signature = JSON.stringify(nodes);
      if (retryMcp !== undefined) {
        const node = dependency(plan, retryMcp);
        const staleAcceptance = node?.state === 'accepted' && node.requiredMcp?.some(req => req.artifactPath);
        if (!node?.requiredMcp || node.unknown || !staleAcceptance && !['blocked', 'failed'].includes(node.state) || !node.mcpEvidenceMissing) {
          fail(409, 'Повтор требует завершённой попытки узла с неподтверждённым requiredMcp');
        }
      }
      if (!retryMcp && signature === plan.signature) { tick(); return plan; }
      // plan_status spells out the default responsibility even when the author omitted it.
      const definition = node => [node.id, JSON.stringify({ teamRole: teamRole(node).teamRole, ...node })];
      const previous = new Map(JSON.parse(plan.signature).map(definition));
      const next = new Map(nodes.map(definition));
      const affected = new Set(plan.nodes.filter((node) => previous.get(node.id) !== next.get(node.id)).map((node) => node.id));
      if (retryMcp) affected.add(retryMcp);
      for (const node of nodes) if (!previous.has(node.id)) affected.add(node.id);
      if (!affected.size && nodes.every((node, i) => node.id === plan.nodes[i].id)) { tick(); return plan; }
      let changed;
      do {
        changed = false;
        for (const node of nodes) if (!affected.has(node.id) && node.dependencies.some((id) => affected.has(id))) {
          affected.add(node.id);
          changed = true;
        }
      } while (changed);
      if (plan.nodes.some((node) => affected.has(node.id) && (OWNS_ATTEMPT.has(node.state) || node.unknown))) {
        fail(409, 'Останови затронутые попытки и проверь неизвестные эффекты перед пересмотром');
      }
      return this.replaceAttempts(plan, nodes, affected, { signature, goalConditions, baselines, outstanding, workScope });
    },
    replaceAttempts(plan, nodes, affected, { signature = plan.signature, goalConditions, baselines, outstanding, workScope, retry, sourceId, rework, instructions }) {
      const owner = plan.owner;
      const history = [...(plan.history ?? []), { revision: plan.revision, nodes: plan.nodes.filter((node) => affected.has(node.id)) }].slice(-8);
      const fresh = nodes.map(node => {
        const old = dependency(plan, node.id);
        if (!affected.has(node.id)) return old;
        const sameCard = old?.taskId && old.workspaceId === node.workspaceId && node.access === 'write' && !node.kind;
        const pending = pendingNode(owner, sameCard && !node.taskId ? { ...node, taskId: old.taskId } : node, baselines ?? plan.baselines);
        if (rework?.has(node.id)) {
          pending.rework = { attemptId: old.attemptId, base: old.writerBase, tree: old.writerTree, instructions };
          pending.retrySource = sourceId;
          pending.dispatchSource = old.dispatchSource;
        } else if (rework && (old.state !== 'accepted' || !['reviewer', 'auditor'].includes(node.teamRole) ||
            node.requiredMcp?.length || node.optionalMcp?.length)) {
          pending.state = 'blocked';
          pending.retrySource = sourceId;
          pending.reason = 'После доработки нужен отдельный запуск зависимого шага. Сверьте результат предыдущей попытки.';
        }
        if (retry && old?.priorFailureCriteria) pending.priorFailureCriteria = old.priorFailureCriteria;
        if (retry && old?.attemptId) pending.retryOfAttempt = old.attemptId;
        if (retry && sourceId) pending.retrySource = sourceId;
        if (outstanding?.has(node.id)) pending.priorFailureCriteria = [...outstanding.get(node.id)];
        return pending;
      });
      const prior = { revision: plan.revision, nodes: plan.nodes, signature: plan.signature, history: plan.history, goalConditions: plan.goalConditions, workScope: plan.workScope,
        baselines: plan.baselines, settledAt: plan.settledAt };
      if (!plan.workScope && workScope) plan.workScope = workScope;
      Object.assign(plan, { revision: plan.revision + 1, nodes: fresh, signature, history, ...(goalConditions && { goalConditions }), ...(baselines ? { baselines } : {}), settledAt: null });
      try { checkpoint(); }
      catch (error) { Object.assign(plan, prior); throw error; }
      save(plan);
      for (const node of fresh) if (affected.has(node.id) && terminal.has(node.state)) onTerminal(plan, node);
      tick();
      return plan;
    },
    ownerPlan,
    clarify(meta, input) {
      const { plan, node } = this.assert(meta);
      if (plan.clarifications?.[input.id]) return plan.clarifications[input.id];
      const affected = new Set([node.id]);
      for (let size = 0; size !== affected.size;) {
        size = affected.size;
        for (const candidate of plan.nodes) if (candidate.dependencies.some((id) => affected.has(id))) affected.add(candidate.id);
      }
      const previous = { revision: plan.revision, settledAt: plan.settledAt, clarifications: plan.clarifications };
      const rows = plan.nodes.filter((candidate) => affected.has(candidate.id));
      const snapshots = rows.map((candidate) => ({ state: candidate.state, evidence: candidate.evidence, reason: candidate.reason,
        clarification: candidate.clarification, invalidatedEvidence: candidate.invalidatedEvidence }));
      const event = { ...input, at: Date.now(), revision: plan.revision + 1, affected: [...affected] };
      for (const candidate of rows) {
        candidate.clarification = event.id;
        if (candidate.evidence) candidate.invalidatedEvidence = candidate.evidence;
        candidate.evidence = null;
        if (candidate.state === 'accepted' || candidate.state === 'pending') candidate.state = 'blocked';
        candidate.reason = 'Требования уточнены пользователем. Координатору нужно пересмотреть затронутые узлы.';
      }
      Object.assign(plan, { revision: event.revision, settledAt: null, clarifications: { ...plan.clarifications, [event.id]: event } });
      // The caller has staged the addressed receipt in the same DB checkpoint.
      try { checkpoint(); }
      catch (error) {
        Object.assign(plan, previous);
        rows.forEach((candidate, index) => Object.assign(candidate, snapshots[index]));
        throw error;
      }
      try {
        save(plan);
        for (const node of rows) if (terminal.has(node.state)) onTerminal(plan, node);
      } catch (error) {
        console.error('[plan] clarification notifications:', error.message);
      }
      return event;
    },
    get(planId, nodeId) {
      const plan = records[planId];
      const node = plan && dependency(plan, nodeId);
      return node ? { plan, node } : null;
    },
    assert(meta) {
      const entry = this.get(meta.planId, meta.nodeId);
      if (!entry || entry.node.attemptId !== meta.attemptId || entry.node.sessionId !== meta.sessionId || (meta.revision != null && entry.node.attemptRevision !== meta.revision)) fail(409, 'Неактуальная попытка узла');
      return entry;
    },
    attach(planId, nodeId, attemptId, sessionId) {
      const entry = this.get(planId, nodeId);
      if (entry?.node.state !== 'dispatching' || entry.node.attemptId !== attemptId) fail(409, 'Нет резерва для попытки');
      Object.assign(entry.node, { sessionId, state: 'running' });
      save(entry.plan);
    },
    note(meta, reason) {
      const { plan, node } = this.assert(meta);
      if (!terminal.has(node.state)) {
        node.reason = reason;
        save(plan);
      }
    },
    finishIntegration(plan, node, evidence) {
      if (node.unknown || !node.dependencies.every((id) => {
        const dep = dependency(plan, id);
        return dep?.state === 'accepted' && !dep.unknown && !dep.clarification;
      })) fail(409, 'Не подтверждены обязательные зависимости');
      if (node.kind !== 'integration' || node.state !== 'dispatching' || node.clarification ||
          records[plan.id] !== plan || !plan.nodes.includes(node)) {
        fail(409, 'Попытка интеграции уже неактуальна');
      }
      Object.assign(node, { state: 'accepted', evidence });
      try { checkpoint(); }
      catch (error) {
        node.state = 'dispatching';
        delete node.evidence;
        throw error;
      }
      save(plan);
      onTerminal(plan, node);
      tick();
    },
    settle(meta) {
      const { plan, node } = this.assert(meta);
      if (node.clarification && ['accepted', 'verifying'].includes(meta.outcome)) fail(409, 'Нужен пересмотр требований координатором');
      if (terminal.has(node.state)) return node;
      if (!['verifying', ...terminal].includes(meta.outcome)) fail(400, 'Неизвестный результат попытки');
      if (['accepted', 'verifying'].includes(meta.outcome) && (node.unknown || !node.dependencies.every((id) => {
        const dep = dependency(plan, id);
        return dep?.state === 'accepted' && !dep.unknown && !dep.clarification;
      }))) fail(409, 'Не подтверждены обязательные зависимости узла');
      if (meta.outcome === 'accepted' && node.requiredMcp && !node.requiredMcp.every((req) => meta.evidence?.requiredMcp?.some((fact) =>
        satisfiesMcp(fact) && fact.purpose === req.purpose && fact.observation && fact.attemptId === node.attemptId && fact.server === req.server &&
        fact.tool === req.tool && fact.artifactPath === req.artifactPath && fact.operation === req.operation &&
        JSON.stringify(fact.expect) === JSON.stringify(req.expect)))) fail(409, 'Нет подтверждения requiredMcp этой попытки');
      if (meta.outcome === 'cancelled' && node.recovery?.kind === 'unknown') node.unknown = true;
      Object.assign(node, { state: meta.outcome, evidence: meta.evidence ?? null, reason: meta.reason ?? null });
      delete node.recovery;
      save(plan);
      if (terminal.has(node.state)) onTerminal(plan, node);
      tick();
      return node;
    },
    async recover(inspect) {
      recoveries++;
      try {
        const completed = [];
        for (const plan of plans()) {
          for (const node of plan.nodes) {
            if (!OWNS_ATTEMPT.has(node.state)) continue;
            const attempt = node.attemptId;
            const previous = node.state;
            let result;
            if (inspect) result = await inspect(plan, node);
            if (!result && (previous === 'dispatching' || !node.sessionId)) {
              const candidate = node.integration ?? node.checkpoint;
              result = { state: 'blocked', unknown: true,
                reason: 'Эффект запуска до перезапуска неизвестен' +
                  (candidate ? `. Проверьте подготовленный путь: ${candidate.cwd}` : '') };
            }
            if (result && records[plan.id] === plan && plan.nodes.includes(node) && node.state === previous && node.attemptId === attempt) {
              Object.assign(node, result);
              if (terminal.has(node.state)) completed.push({ plan, node });
            }
          }
          save(plan);
        }
        checkpoint();
        for (const { plan, node } of completed) {
          if (records[plan.id] === plan && plan.nodes.includes(node) && terminal.has(node.state)) onTerminal(plan, node);
        }
        paused = false;
        tick();
      } finally { recoveries--; }
    },
    interrupt(meta, kind, reason) {
      const { plan, node } = this.assert(meta);
      if (!['running', 'verifying'].includes(node.state)) return;
      node.recovery = { previous: node.state, kind };
      node.state = 'recovering';
      node.reason = reason;
      save(plan);
      tick();
    },
    resume(meta) {
      const { plan, node } = this.assert(meta);
      if (node.state !== 'recovering') return;
      node.state = node.recovery?.previous === 'verifying' ? 'verifying' : 'running';
      node.reason = null;
      delete node.recovery;
      save(plan);
      tick();
    },
    wake: tick,
    async drain() {
      while (draining || launches.size) await Promise.all([draining, ...launches.keys()]);
    },
  };
}
