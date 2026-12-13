import { randomUUID } from 'node:crypto';
import { planMcp } from './required-mcp.js';
import { overlaps, portableKey } from './write-scope.js';

const ACTIVE = new Set(['dispatching', 'running', 'verifying']);
const OWNS_ATTEMPT = new Set([...ACTIVE, 'recovering']);
const BLOCKED = new Set(['failed', 'blocked', 'cancelled']);
const terminal = new Set(['accepted', ...BLOCKED]);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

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

// Scope belongs to the assignment. A profile or teamRole never grants access.
export function prepareWorkScope(input, workspaceIds, criteria, previous) {
  if (!Array.isArray(input) || !input.length || input.length > 50) fail(400, 'Нужны границы работы по проектам в workScope');
  const pending = new Set(workspaceIds);
  const required = new Set(criteria);
  const scope = input.map(row => {
    if (!row || !pending.delete(row.workspaceId) || !['read', 'write'].includes(row.access)) {
      fail(409, 'Укажите каждый допущенный workspaceId в workScope один раз');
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
    if (previous && (!prior || prior.access !== row.access || writePaths?.some(file => !prior.writePaths.includes(file)) ||
        values.some(text => !prior.criteria.includes(text)))) fail(409, 'Нельзя расширить зафиксированные границы задания');
    return { workspaceId: row.workspaceId, access: row.access, reason: row.reason.trim(), criteria: values,
      ...(writePaths && { writePaths }) };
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
    if (!area || node.access === 'write' && area.access !== 'write') fail(403, 'Запись вне порученной области проекта');
    // Integration merges only the checked inputs of this same workspace.
    if (node.access === 'write' && (!node.kind || node.writePaths) && (!node.writePaths?.length ||
        [...node.writePaths, ...(node.checkpointPaths ?? [])].some(file => !area.writePaths.includes(file)))) {
      fail(403, 'Узел выходит за границы workScope.writePaths');
    }
    if (node.acceptance.some(text => !area.criteria.includes(text))) fail(409, 'Критерий узла вне назначенной области');
  }
  for (const area of scope) {
    if (area.criteria.some(text => !nodes.some(node => !node.kind && node.workspaceId === area.workspaceId &&
        node.access === area.access && node.acceptance.includes(text)))) {
      fail(409, 'В плане отсутствует назначенный критерий или тип доступа для ' + area.workspaceId);
    }
  }
}

function canShare(plan, node, other) {
  return !!(!other.unknown && other.recovery?.kind !== 'unknown' &&
    plan.baselines?.[node.workspaceId] && node.writePaths && other.writePaths && !node.checkpointPaths && !other.checkpointPaths &&
    plan.nodes.some((n) => n.kind === 'integration' && n.dependencies.includes(node.id) && n.dependencies.includes(other.id)));
}

export function validatePlan(nodes, workspaceExists, baselines) {
  if (!Array.isArray(nodes) || !nodes.length) fail(400, 'План должен содержать хотя бы один узел');
  if (nodes.length > 50 && !nodes.every(node => node?.taskId)) fail(400, 'Для плана свыше 50 узлов привяжите существующие карточки');
  const ids = new Set();
  const cleaned = nodes.map((node) => {
    if (!node || !/^[a-zA-Z0-9_-]{1,48}$/.test(node.id ?? '') || ids.has(node.id)) fail(400, 'Нужен уникальный ID узла');
    if (typeof node.goal !== 'string' || !node.goal.trim() || node.goal.length > 12000) fail(400, `Нет задания для ${node.id}`);
    if (typeof node.workspaceId !== 'string' || !workspaceExists(node.workspaceId)) fail(400, `Неизвестный workspace для ${node.id}`);
    if (!['read', 'write'].includes(node.access)) fail(400, `Выбери access: read или write для ${node.id}`);
    if (node.teamRole != null && (node.kind || typeof node.teamRole !== 'string' || !Object.hasOwn(TEAM_ROLES, node.teamRole))) {
      fail(400, 'Неизвестная роль исполнителя или служебный шаг интеграции');
    }
    if (node.access !== 'read' && ['reviewer', 'auditor'].includes(node.teamRole)) fail(400, 'Независимое ревью и аудит требуют доступа только для чтения');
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
    if (node.agent != null && (node.kind || typeof node.agent !== 'string' || !/^[\w.-]{1,80}$/.test(node.agent) || !node.requiredMcp?.length)) fail(400, 'Выбор альтернативного агента требует узла с requiredMcp');
    if (node.taskId != null && (typeof node.taskId !== 'string' || !node.taskId.trim())) fail(400, `Неверная карточка узла ${node.id}`);
    if (node.sourceRefs != null && (!Array.isArray(node.sourceRefs) || node.sourceRefs.length > 12 || !node.sourceRefs.every((ref) =>
      ref && typeof ref.messageId === 'string' && /^m_[a-z0-9]{1,48}$/i.test(ref.messageId) &&
      Number.isSafeInteger(ref.fromLine) && Number.isSafeInteger(ref.toLine) && ref.fromLine >= 1 && ref.toLine >= ref.fromLine &&
      (ref.digest == null || /^[a-f0-9]{64}$/.test(ref.digest))))) fail(400, 'Неверные sourceRefs');
    if (node.hypotheses != null && (!Array.isArray(node.hypotheses) || node.hypotheses.length > 8 ||
      !node.hypotheses.every((item) => typeof item === 'string' && item.trim() && item.length <= 500))) fail(400, 'Неверные hypotheses');
    const requiredMcp = planMcp(node.requiredMcp);
    const optionalMcp = planMcp(node.optionalMcp, 'optionalMcp');
    if (node.kind && (requiredMcp.length || optionalMcp.length)) fail(400, 'Назначьте MCP узлу исполнителя, который вызывает инструмент');
    const writePaths = planPaths(node.writePaths, 'writePaths', node);
    const checkpointPaths = planPaths(node.checkpointPaths, 'checkpointPaths', node);
    ids.add(node.id);
    return {
      id: node.id, goal: node.goal.trim(),
      ...(node.teamRole && { teamRole: node.teamRole }),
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

export function createScheduler({ records, save, allowedWorkspace, launch, checkProfile = () => null, canLaunch = () => true, independentWriters = () => false, writerHeld = () => false, parked = () => false, checkpoint = () => {}, onSettled = () => {}, globalLimit = 4, runLimit = 3, startPaused = false }) {
  let draining;
  let wake = false;
  let lastStarted;
  const launches = new Set();
  let paused = startPaused;
  const limit = (value) => typeof value === 'function' ? value() : value;
  const plans = () => Object.values(records);
  const dependency = (plan, id) => plan.nodes.find((node) => node.id === id);
  const slots = (plan) => plan.nodes.filter((node) => ACTIVE.has(node.state) && !parked(node)).length;
  const ownerPlan = (owner) => plans().find((plan) => plan.owner === owner);
  const pendingNode = (owner, node) => {
    const profileIssue = checkProfile(owner, node);
    return profileIssue ? { ...node, state: 'blocked', reason: profileIssue.reason, profileIssue } : {
      ...node, goalAdmittedAt: Date.now(), ...(node.kind === 'integration' && { integrationVersion: 2 }), state: 'pending' };
  };

  function tick() {
    wake = true;
    if (paused || draining) return;
    draining = Promise.resolve().then(async () => {
      while (wake) {
        wake = false;
        let started = false;
        const current = plans().filter(plan => !plan.settledAt);
        let available = limit(globalLimit) - current.reduce((sum, plan) => sum + slots(plan), 0);
        const offset = current.findIndex((plan) => plan.id === lastStarted) + 1;
        for (const plan of [...current.slice(offset), ...current.slice(0, offset)]) {
          let allowed = Math.min(available, limit(runLimit) - slots(plan), current.length > 1 ? 1 : Infinity);
          let waitsChanged = false;
          const waiting = (node, reason) => {
            if (node.waitReason === reason) return;
            node.waitReason = reason;
            waitsChanged = true;
          };
          for (const node of plan.nodes) {
            if (node.state !== 'pending' || node.clarification) continue;
            const deps = node.dependencies.map((id) => dependency(plan, id));
            if (deps.some((dep) => BLOCKED.has(dep.state) && !dep.unknown)) {
              node.state = 'blocked';
              node.reason = 'Не принята зависимость';
              save(plan);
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
              if (exclusive.length && !await independentWriters(node, exclusive)) {
                waiting(node, 'writer');
                continue;
              }
              permitted = await canLaunch(node, deps, plan, leases);
            }
            catch (error) {
              if (plan.nodes.includes(node) && node.state === 'pending') {
                node.state = 'blocked';
                node.reason = error.message;
                save(plan);
                wake = true;
              }
              continue;
            }
            if (!plan.nodes.includes(node) || node.state !== 'pending' ||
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
              }
            }).finally(() => { launches.delete(launching); tick(); });
            launches.add(launching);
          }
          if (waitsChanged) save(plan);
        }
        for (const plan of plans()) {
          if (!plan.settledAt && plan.nodes.every((node) => terminal.has(node.state) && !node.unknown)) {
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
    submit(owner, input, baselines, targets, goalConditions = [], workScope) {
      const nodes = validatePlan(input, allowedWorkspace, baselines);
      const signature = JSON.stringify(nodes);
      const existing = ownerPlan(owner);
      checkWorkScope(existing?.workScope ?? workScope, nodes);
      if (existing?.signature === signature) { tick(); return existing; }
      if (existing) fail(409, 'В этом чате уже принят план. Изменение требует отдельной ревизии');
      const plan = { id: randomUUID(), owner, revision: 1, signature, ...(goalConditions.length && { goalConditions }), ...(targets ? { targets } : {}), ...(baselines ? { baselines } : {}), nodes: nodes.map((node) => pendingNode(owner, node)) };
      if (workScope) plan.workScope = workScope;
      records[plan.id] = plan;
      try {
        checkpoint();
      } catch (error) {
        delete records[plan.id];
        throw error;
      }
      save(plan);
      tick();
      return plan;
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
      const previous = new Map(JSON.parse(plan.signature).map((node) => [node.id, JSON.stringify(node)]));
      const next = new Map(nodes.map((node) => [node.id, node]));
      const affected = new Set(plan.nodes.filter((node) => previous.get(node.id) !== JSON.stringify(next.get(node.id))).map((node) => node.id));
      if (retryMcp) affected.add(retryMcp);
      for (const node of nodes) if (!previous.has(node.id)) affected.add(node.id);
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
      const history = [...(plan.history ?? []), { revision: plan.revision, nodes: plan.nodes.filter((node) => affected.has(node.id)) }].slice(-8);
      const fresh = nodes.map(node => {
        const old = dependency(plan, node.id);
        if (!affected.has(node.id)) return old;
        const sameCard = old?.taskId && old.workspaceId === node.workspaceId && node.access === 'write' && !node.kind;
        const pending = pendingNode(owner, sameCard && !node.taskId ? { ...node, taskId: old.taskId } : node);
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
      try { checkpoint(); }
      catch (error) {
        Object.assign(plan, previous);
        rows.forEach((candidate, index) => Object.assign(candidate, snapshots[index]));
        throw error;
      }
      save(plan);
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
        fact.state === 'passed' && fact.observation && fact.attemptId === node.attemptId && fact.server === req.server &&
        fact.tool === req.tool && fact.artifactPath === req.artifactPath && fact.operation === req.operation &&
        JSON.stringify(fact.expect) === JSON.stringify(req.expect)))) fail(409, 'Нет подтверждения requiredMcp этой попытки');
      if (meta.outcome === 'cancelled' && node.recovery?.kind === 'unknown') node.unknown = true;
      Object.assign(node, { state: meta.outcome, evidence: meta.evidence ?? null, reason: meta.reason ?? null });
      delete node.recovery;
      save(plan);
      tick();
      return node;
    },
    async recover(inspect) {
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
          if (result && plan.nodes.includes(node) && node.state === previous && node.attemptId === attempt) Object.assign(node, result);
        }
        save(plan);
      }
      checkpoint();
      paused = false;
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
      while (draining || launches.size) await Promise.all([draining, ...launches]);
    },
  };
}
