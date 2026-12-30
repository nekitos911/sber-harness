import { createHash } from 'node:crypto';
import { fail } from './orchestration-common.js';
import { discoverSddWorkflows, readSddWorkflow, resolveSddWorkflow, sddProcedureAccess } from './sdd-workflows.js';
import { existingVerifyScope, lifecycleSnapshot, sddProcedureScope } from './sdd-artifacts.js';
import { canWriteSdd } from './sdd-cycle.js';
import { documentationOnly, simpleWorkQuestion } from './workflow-intent.js';
import { outsideClipboard } from './clipboard-attachments.js';
import { documentProcedurePrompt } from './launchers.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const reads = new Set(['explore', 'validate', 'verify']);
const authoring = new Set(['new', 'propose', 'continue', 'update', 'ff']);
const lifecycle = new Set(['sync', 'archive']);

export function createSddProcedures({ sessions, config, db, native, assertWorkUnblocked, readableRootProjects }) {
  const deliveries = new WeakMap();

  function currentTurn(s) {
    if (!deliveries.has(s) || deliveries.get(s).turn !== s.turnCount) deliveries.set(s, { turn: s.turnCount, items: new Map() });
    return deliveries.get(s).items;
  }

  function context(s) {
    const agentCfg = config.agents[s.agent];
    if (!agentCfg || agentCfg.enabled === false) fail(403, 'Агент недоступен');
    const docs = documentationOnly(s);
    const cycle = docs && db.sddCycles?.[s.id];
    const work = !docs && s.workflow?.harness ? native.state(s) : null;
    const cwd = cycle?.plan?.root ?? (docs ? s.workflow.changeDirectory ?? s.cwd : s.cwd);
    const options = { cwd, agentCfg, projectDirs: [cwd], verifyName: work?.verifyProcedure, validateName: work?.validateProcedure };
    const change = cycle?.plan?.changeId ?? work?.change ?? s.workflow?.change ?? null;
    const question = !s.workflow && simpleWorkQuestion(userRequest(s)?.requestText ?? '');
    const restricted = s.investigationOnly || s.role === 'reviewer' || s.plan?.access === 'read' ||
      (s.approvalMode ?? agentCfg.approvalMode) === 'plan' || config.orchestration?.strategy === 'plan';
    function access(stage) {
      if (reads.has(stage)) return 'read';
      if (restricted) return null;
      if (docs) {
        if (!authoring.has(stage) || !canWriteSdd(s) || s.workflow.documentFormat === 'markdown') return null;
        return stage === s.workflow.sddStage || (s.workflow.sddStage === 'propose' && ['new', 'ff'].includes(stage))
          ? 'documentation' : null;
      }
      if (s.readOnly || s.atRoot || s.routingId || s.workRoute?.executionMode === 'plan') return null;
      // Sync and archive have a separate, explicit user confirmation gate.
      if (question && !lifecycle.has(stage)) return null;
      if (authoring.has(stage)) return 'documentation';
      if (stage === 'apply' && (!work || work.phase === 'implementing' && work.change)) return 'implementation';
      if (lifecycle.has(stage) && !s.parentId && !s.plan && !s.orchestrationPlan && !s.origin && !s.system && !s.sddImplementationOwner) return 'lifecycle';
      return null;
    }
    return { options, change, access };
  }

  function selectScope(s, cwd, stage, change, workspaceId) {
    const shared = stage === 'verify' && change && s.atRoot && !s.parentId && !s.plan && !s.workflow &&
      !s.system && !s.origin && !s.orchestrationPlan && !s.workRoute?.planId;
    const projects = shared ? readableRootProjects(s) : [];
    if (workspaceId !== undefined && !projects.some(ws => ws.id === workspaceId)) {
      fail(403, 'Выбор проекта доступен только для проверки в разрешённой области общей папки.');
    }
    if (!projects.length) return sddProcedureScope(cwd, change, stage);
    const matches = [];
    if (workspaceId === undefined) {
      const local = existingVerifyScope(cwd, change);
      if (local) matches.push(local);
    }
    for (const ws of projects) {
      if (workspaceId !== undefined && ws.id !== workspaceId) continue;
      try {
        const scope = existingVerifyScope(ws.path, change);
        if (scope) matches.push({ ...scope, workspaceId: ws.id });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    if (!matches.length) fail(409, 'Такого change нет в доступных проектах. Сверьте ID и проект спецификации через workspace_list.');
    if (matches.length !== 1) fail(409, 'Такой change есть в нескольких проектах. Укажите точный workspace_id проекта спецификации из workspace_list.');
    return matches[0];
  }

  function userRequest(s) {
    const messages = sessions.messages(s.id);
    const last = messages.findLast(m => m.kind === 'user');
    if (!last || last.from !== 'user' || last.turn !== s.turnCount || last.imported || s.queue?.some(q => q.from === 'user')) return null;
    const source = last.answerTo ? messages.findLast(m => m.kind === 'user' && m.from === 'user' && !m.answerTo) : last;
    if (!source?.queueId || source.imported || !source.requestText?.trim() || source.agentMessage || source.reply ||
        outsideClipboard(source.requestText) !== source.requestText) return null;
    if (source.clientMessageId) {
      const receipt = sessions.readDelivery(s.id, source.clientMessageId)?.receipt;
      if (receipt?.id !== source.queueId || receipt.state === 'cancelled') return null;
    }
    if (last.answerTo && !messages.some(m => m.id === last.answerTo && m.question?.authority?.procedure?.source === source.id)) return null;
    return source;
  }

  function authorize(s, args, scope, resource, hash) {
    const source = userRequest(s);
    if (!source || args.source_message_id !== source.id) fail(403, 'Нужен ID актуального поручения пользователя в этом чате');
    const exact = '/' + args.name + ' ' + scope.changeId;
    if (source.turn === s.turnCount && source.requestText.trim() === exact) return;
    const key = digest(JSON.stringify([s.id, source.id, scope.root, scope.rootIdentity, scope.changeId, scope.changeIdentity,
      resource.stage, resource.kind, resource.name, resource.file, hash]));
    const prior = sessions.messages(s.id).findLast(m => m.question?.authority?.procedure?.source === source.id &&
      !m.question.originSessionId && m.question.authority.kind === 'user');
    const approve = args.stage === 'sync' ? 'Синхронизировать' : 'Архивировать';
    if (prior) {
      const q = prior.question;
      if (q.authority.procedure.key !== key) fail(409, 'Поручение, процедура или область изменились. Нужно новое подтверждение.');
      if (q.answered) {
        if (q.answeredBy !== 'user' || q.answer !== approve || q.resolved) fail(403, 'Операция не подтверждена пользователем');
        return;
      }
    }
    const deferredUser = sessions.autonomy(s) === 'no_questions';
    const question = prior ?? sessions.openQuestion(s.id, approve + ' изменение OpenSpec «' + scope.changeId +
      '» в ' + scope.root + ' через ' + resource.name + '?', [approve, 'Отмена'],
      { authority: { kind: 'user', procedure: { source: source.id, key } }, deferredUser });
    return { state: deferredUser ? 'blocked' : 'needs_user', questionId: question.id, expectedTurn: question.turn, execution: 'not_started' };
  }

  function inspect(s) {
    const { options, change, access } = context(s);
    const { catalog } = discoverSddWorkflows({ ...options, includeCatalog: true });
    const entries = catalog.filter(r => access(r.stage) && sddProcedureAccess(r, options.agentCfg));
    const observations = [];
    for (const { base, scope, before, channel, offset } of currentTurn(s).values()) {
      if (access(base.stage) !== base.access) continue;
      if (scope.workspaceId) {
        try {
          const current = selectScope(s, options.cwd, base.stage, base.change, scope.workspaceId);
          if (current.rootIdentity !== scope.rootIdentity || current.changeIdentity !== scope.changeIdentity) continue;
        } catch { continue; }
      } else if (options.cwd !== base.cwd) continue;
      const { stage, kind, name } = base;
      const fact = { stage, kind, name, change: base.change, channel, execution: 'unconfirmed' };
      if (scope.workspaceId) fact.workspaceId = scope.workspaceId;
      if (kind === 'skill' && channel === 'invocation') {
        const loaded = sessions.messages(s.id).slice(offset).findLast(m => m.turn === s.turnCount && m.sessionId === s.id &&
          m.kind === 'tool' && m.tool?.name === 'skill' && m.tool.input?.skill === name && m.tool.status === 'ok' &&
          typeof m.tool.output === 'string' && (m.tool.output.trim() === 'Skill ' + name + ' loaded' || digest(m.tool.output) === base.digest));
        if (loaded) fact.skillLoaded = loaded.id;
      }
      if (before) {
        try { fact.files = lifecycleSnapshot(scope, stage, before); }
        catch { fact.files = { unavailable: true }; }
      }
      observations.push(fact);
    }
    // Discovery already orders by project and profile. Pick only after access filtering.
    const offered = new Set();
    return { change, sourceMessageId: userRequest(s)?.id ?? null, observations,
      instruction: 'По цели поручения выбери доступный этап. Для реализации нужен apply, для сверки кода — verify, validate проверяет только спецификацию. ' +
        'Если процедура не назначена, выбери preferred и передай в workflow_procedure только stage, kind, name и точный change. ' +
        'Для переноса принятых изменений в основные спецификации (sync) и архива нужен отдельный запрос и source_message_id. ' +
        'После sync изменение остаётся активным. Не запускай archive для синхронизации, даже временно. ' +
        'При неясности уточни цель и источник. Уважай needs_user и blocked. Выполни invocation или text и подтверди результат.',
      catalog: entries.map(({ stage, kind, name }) => {
        const preferred = !offered.has(stage);
        offered.add(stage);
        return { stage, kind, name, access: access(stage), preferred };
      }) };
  }

  function select(s, args) {
    const { options, change, access } = context(s);
    const mode = access(args.stage);
    if (!mode) fail(403, 'Процедура вне полномочий текущей роли');
    if (s.stopping || s.turnClosing || s.interrupted || s.startBlocked || !sessions.isRunning(s.id)) fail(409, 'Нужен действующий ход');
    if (mode !== 'read') assertWorkUnblocked(s);
    if (args.change !== undefined && (!args.change || change && args.change !== change)) fail(409, 'Укажите точный change текущей задачи');
    const scope = selectScope(s, options.cwd, args.stage, args.change ?? change, args.workspace_id);
    const hit = resolveSddWorkflow(options, args);
    if (!hit) fail(404, 'Точная процедура OpenSpec недоступна в этой области');
    const allowed = sddProcedureAccess(hit, options.agentCfg);
    if (!allowed) fail(403, 'Процедура выключена или недоступна');
    const resource = readSddWorkflow(hit, { documentationOnly: mode === 'documentation' || mode === 'read', strictUtf8: true });
    if (!resource?.text.trim()) fail(409, 'Процедура изменилась или недоступна');
    const { name, kind, stage, text, invocation } = resource;
    if (kind === 'command' && /[!@]\{/.test(text)) fail(403, 'Подстановки команд и файлов недоступны');
    const hash = digest(text);
    if (mode === 'lifecycle') {
      const waiting = authorize(s, args, scope, resource, hash);
      if (waiting) return waiting;
    }
    const base = { name, kind, stage, access: mode, change: scope.changeId ?? null, cwd: scope.root,
      changeDir: scope.changeDir, digest: hash, execution: 'unconfirmed',
      ...(scope.workspaceId && { workspaceId: scope.workspaceId,
        instruction: 'Выполни процедуру вручную по text. Рабочая папка чата не менялась. Для OpenSpec используй cwd из ответа, код проверяй в назначенных деревьях реализации.' }) };
    const key = JSON.stringify([kind, name, scope.workspaceId]);
    const items = currentTurn(s);
    const prior = items.get(key);
    const supplied = !scope.workspaceId && sessions.messages(s.id).some(m => m.turn === s.turnCount && m.command?.file === hit.file &&
      m.command.name === name && m.command.text === text && m.runInfo);
    const same = prior && prior.base.digest === hash && prior.base.change === base.change &&
      prior.scope.rootIdentity === scope.rootIdentity && prior.scope.changeIdentity === scope.changeIdentity;
    if (args.delivery !== 'inline' && (same || supplied && mode !== 'lifecycle')) return { ...base, state: 'already_delivered' };
    const advertised = kind === 'skill' ? s.providerTools?.turn === s.turnCount && s.providerTools.skill
      : s.providerCommands?.turn === s.turnCount && s.providerCommands.names.some(n => n === name || n === '/' + name);
    const channel = !scope.workspaceId && allowed.native && advertised && args.delivery !== 'inline' ? 'invocation' : 'inline';
    const before = same ? prior.before : mode === 'lifecycle' && lifecycleSnapshot(scope, stage);
    items.set(key, { base, scope, before, channel, offset: sessions.messages(s.id).length, source: args.source_message_id });
    if (supplied && args.delivery !== 'inline') return { ...base, state: 'already_delivered' };
    if (channel === 'invocation') return { ...base, state: 'invocation',
      invocation: kind === 'skill' ? invocation : { command: [invocation.command, scope.changeId].filter(Boolean).join(' ') } };
    const expanded = kind === 'command' && documentProcedurePrompt(resource, scope.changeId ?? '', '', options.agentCfg.expandCommands !== false);
    return { ...base, state: 'inline', text: expanded?.method === 'expanded-command' ? expanded.prompt : text };
  }
  function archiveAllowed(s, change, command, beforeRun) {
    if (!change || s.stopping || s.interrupted || s.startBlocked || !sessions.isRunning(s.id)) return false;
    const source = userRequest(s);
    if (!source || context(s).access('archive') !== 'lifecycle') return false;
    if (source.turn === s.turnCount && source.requestText.trim() === command.trim()) return true;
    for (const entry of currentTurn(s).values()) {
      if (entry.source !== source.id || entry.base.stage !== 'archive' ||
          entry.base.change !== change || entry.base.cwd !== s.cwd) continue;
      // The exact directory must still exist before granting execution. It can move during a real archive.
      if (!beforeRun || lifecycleSnapshot(entry.scope, 'archive').active) return true;
    }
    return false;
  }
  return { inspect, select, archiveAllowed };
}
