import { randomUUID } from 'node:crypto';

const ACTIVE = new Set(['dispatching', 'running', 'verifying']);
const BLOCKED = new Set(['failed', 'blocked', 'cancelled']);
const terminal = new Set(['accepted', ...BLOCKED]);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

export function validatePlan(nodes, workspaceExists) {
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 24) fail(400, 'План должен содержать от 1 до 24 узлов');
  const ids = new Set();
  const cleaned = nodes.map((node) => {
    if (!node || !/^[a-zA-Z0-9_-]{1,48}$/.test(node.id ?? '') || ids.has(node.id)) fail(400, 'Нужен уникальный ID узла');
    if (typeof node.goal !== 'string' || !node.goal.trim() || node.goal.length > 12000) fail(400, `Нет задания для ${node.id}`);
    if (typeof node.workspaceId !== 'string' || !workspaceExists(node.workspaceId)) fail(400, `Неизвестный workspace для ${node.id}`);
    if (!['read', 'write'].includes(node.access)) fail(400, `Выбери access: read или write для ${node.id}`);
    if (node.kind != null && (node.kind !== 'integration' || node.access !== 'write' || node.profile || node.taskId)) {
      fail(400, 'Узел integration требует access: write, без профиля и карточки');
    }
    if (!Array.isArray(node.acceptance) || !node.acceptance.length || node.acceptance.length > 16 ||
        !node.acceptance.every((value) => typeof value === 'string' && value.trim() && value.length <= 500)) fail(400, `Нет критериев приёмки для ${node.id}`);
    const deps = node.dependencies ?? [];
    if (!Array.isArray(deps) || !deps.every((id) => typeof id === 'string') || new Set(deps).size !== deps.length) fail(400, `Неверные зависимости ${node.id}`);
    if (node.profile != null && (typeof node.profile !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(node.profile))) fail(400, `Неверный профиль ${node.id}`);
    if (node.taskId != null && (typeof node.taskId !== 'string' || !node.taskId.trim())) fail(400, `Неверная карточка узла ${node.id}`);
    if (node.sourceRefs != null && (!Array.isArray(node.sourceRefs) || node.sourceRefs.length > 12 || !node.sourceRefs.every((ref) =>
      ref && typeof ref.messageId === 'string' && /^m_[a-z0-9]{1,48}$/i.test(ref.messageId) &&
      Number.isSafeInteger(ref.fromLine) && Number.isSafeInteger(ref.toLine) && ref.fromLine >= 1 && ref.toLine >= ref.fromLine &&
      (ref.digest == null || /^[a-f0-9]{64}$/.test(ref.digest))))) fail(400, 'Неверные sourceRefs');
    if (node.hypotheses != null && (!Array.isArray(node.hypotheses) || node.hypotheses.length > 8 ||
      !node.hypotheses.every((item) => typeof item === 'string' && item.trim() && item.length <= 500))) fail(400, 'Неверные hypotheses');
    ids.add(node.id);
    return {
      id: node.id, goal: node.goal.trim(),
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
  for (const node of cleaned) {
    if (node.kind !== 'integration') continue;
    const sources = node.dependencies.map((id) => byId.get(id));
    if (sources.length < 2 || sources.some((source) => source.kind || source.access !== 'write' || source.workspaceId !== node.workspaceId)) {
      fail(400, 'Узлу integration нужны минимум два узла записи из одного workspace');
    }
  }
  const taskIds = cleaned.map((node) => node.taskId).filter(Boolean);
  if (new Set(taskIds).size !== taskIds.length) fail(400, 'Одна карточка может входить только в один узел плана');
  return cleaned;
}

export function createScheduler({ records, save, allowedWorkspace, launch, canLaunch = () => true, checkpoint = () => {}, onSettled = () => {}, globalLimit = 4, runLimit = 3 }) {
  let draining;
  let wake = false;
  const plans = () => Object.values(records);
  const dependency = (plan, id) => plan.nodes.find((node) => node.id === id);
  const active = (plan) => plan.nodes.filter((node) => ACTIVE.has(node.state));
  const ownerPlan = (owner) => plans().find((plan) => plan.owner === owner);

  function tick() {
    wake = true;
    if (draining) return;
    draining = Promise.resolve().then(async () => {
      while (wake) {
        wake = false;
        const batch = [];
        let available = globalLimit - plans().reduce((sum, plan) => sum + active(plan).length, 0);
        for (const plan of plans()) {
          let allowed = Math.min(available, runLimit - active(plan).length);
          for (const node of plan.nodes) {
            if (node.state !== 'pending') continue;
            const deps = node.dependencies.map((id) => dependency(plan, id));
            if (deps.some((dep) => BLOCKED.has(dep.state))) {
              node.state = 'blocked';
              node.reason = 'Не принята зависимость';
              save(plan);
              wake = true;
              continue;
            }
            const ownsRepo = node.access === 'write' && plans().some((run) => active(run).some((other) => other.access === 'write' && other.workspaceId === node.workspaceId));
            if (allowed <= 0 || ownsRepo || !deps.every((dep) => dep.state === 'accepted') || !canLaunch(node, deps)) continue;
            node.attemptId = randomUUID();
            node.attemptRevision = plan.revision;
            node.state = 'dispatching';
            save(plan);
            allowed--;
            available--;
            batch.push(Promise.resolve().then(() => {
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
            }));
          }
        }
        await Promise.all(batch);
        for (const plan of plans()) {
          if (!plan.settledAt && plan.nodes.every((node) => terminal.has(node.state))) {
            plan.settledAt = Date.now();
            save(plan);
            onSettled(plan);
          }
        }
        if (batch.length) wake = true;
      }
    }).finally(() => {
      draining = null;
      if (wake) tick();
    });
  }

  return {
    submit(owner, input, baselines) {
      const nodes = validatePlan(input, allowedWorkspace);
      const signature = JSON.stringify(nodes);
      const existing = ownerPlan(owner);
      if (existing?.signature === signature) return existing;
      if (existing) fail(409, 'В этом чате уже принят план. Изменение требует отдельной ревизии');
      const plan = { id: randomUUID(), owner, revision: 1, signature, ...(baselines ? { baselines } : {}), nodes: nodes.map((node) => ({ ...node, state: 'pending' })) };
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
    revise(owner, expectedRevision, input, baselines) {
      const plan = ownerPlan(owner);
      if (!plan || plan.revision !== expectedRevision) fail(409, 'План уже изменился');
      const nodes = validatePlan(input, allowedWorkspace);
      const signature = JSON.stringify(nodes);
      if (signature === plan.signature) return plan;
      const previous = new Map(JSON.parse(plan.signature).map((node) => [node.id, JSON.stringify(node)]));
      const next = new Map(nodes.map((node) => [node.id, node]));
      const affected = new Set(plan.nodes.filter((node) => previous.get(node.id) !== JSON.stringify(next.get(node.id))).map((node) => node.id));
      for (const node of nodes) if (!previous.has(node.id)) affected.add(node.id);
      let changed;
      do {
        changed = false;
        for (const node of nodes) if (!affected.has(node.id) && node.dependencies.some((id) => affected.has(id))) {
          affected.add(node.id);
          changed = true;
        }
      } while (changed);
      if (plan.nodes.some((node) => affected.has(node.id) && (ACTIVE.has(node.state) || node.unknown))) {
        fail(409, 'Останови затронутые попытки и проверь неизвестные эффекты перед пересмотром');
      }
      const history = [...(plan.history ?? []), { revision: plan.revision, nodes: plan.nodes.filter((node) => affected.has(node.id)) }].slice(-8);
      const fresh = nodes.map((node) => affected.has(node.id) ? { ...node, state: 'pending' } : dependency(plan, node.id));
      Object.assign(plan, { revision: plan.revision + 1, nodes: fresh, signature, history, ...(baselines ? { baselines } : {}), settledAt: null });
      save(plan);
      tick();
      return plan;
    },
    ownerPlan,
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
      if (node.kind !== 'integration' || node.state !== 'dispatching' || records[plan.id] !== plan || !plan.nodes.includes(node)) {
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
      if (terminal.has(node.state)) return node;
      if (!['verifying', ...terminal].includes(meta.outcome)) fail(400, 'Неизвестный результат попытки');
      Object.assign(node, { state: meta.outcome, evidence: meta.evidence ?? null, reason: meta.reason ?? null });
      save(plan);
      tick();
      return node;
    },
    recover(state = () => null) {
      for (const plan of plans()) {
        for (const node of plan.nodes) {
          if (node.state === 'dispatching' || (ACTIVE.has(node.state) && state(node) === 'missing')) {
            node.state = 'blocked';
            node.reason = 'Эффект запуска до перезапуска неизвестен' +
              (node.integration ? `. Проверьте подготовленный путь: ${node.integration.cwd}` : '');
            node.unknown = true;
          }
        }
        save(plan);
      }
      tick();
    },
    wake: tick,
    async drain() {
      while (draining) await draining;
    },
  };
}
