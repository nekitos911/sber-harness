import { insidePath, samePath } from './workspace-paths.js';
import { createHash } from 'node:crypto';
import * as git from './git.js';
import { canRequestMcp, mcpSessionRole, routedCoordinator } from './launchers.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { isPlainProject, plainFolderEvidence } from './plain-folder-evidence.js';
import { isWorkProject } from './work-routing.js';
import { nativeWork } from './native-workflow.js';
import { executionPolicy } from './orchestration-policy.js';
import { planMcp } from './required-mcp.js';
import { scopedOperationCatalog } from './integrations/bound-source.js';
import { extensionCatalog, installedProfiles } from './extension-catalog.js';
import { fail, truncateBytes } from './orchestration-common.js';

export function createContextInspection({
    config, sessions, tasks, routing, mcp, native, db, findWs, gitCfg, isActive,
    conflictOwner, boundTask, planView, loadProfile, profileChoices, assignmentActor, teamMembership, planTeam, descendants, toolAllowed,
}) {
  async function inspectContext(caller, taskId, teamOffset, { skillSearch = false } = {}) {
    const membership = teamMembership(caller);
    if (caller && taskId && !membership && taskId !== caller.taskId &&
        !descendants(caller).some(child => child.taskId === taskId && !child.blindReview)) fail(403, 'Задача вне области чата');
    if (caller?.plan && !membership) fail(403, 'Попытка больше не входит в план');
    if (membership && taskId && taskId !== caller.taskId &&
        (membership.node || !membership.plan.nodes.some(n => n.taskId === taskId))) fail(403, 'Задача вне области плана');
    const task = taskId ? tasks.get(taskId) : caller?.taskId ? tasks.find(caller.taskId) : null;
    if (task && caller?.parentId && caller.taskId !== task.id) fail(403, 'чужая задача вне области исполнителя');
    if (skillSearch) {
      const plan = membership && !membership.node ? membership.plan : null;
      return plan ? { planRef: { id: plan.id, revision: plan.revision } } : {};
    }
    const ws = task && findWs(task.workspaceId);
    const entries = task ? (task.worktrees || []).slice(0, 16) : [];
    if (ws?.isGit && task.branch && !entries.length) {
      const match = (await git.worktrees(ws.path)).find((tree) => tree.branch === task.branch);
      if (match) entries.push({ workspaceId: ws.id, ...match });
    }
    const candidates = membership ? [membership.plan.owner, ...membership.plan.nodes.map(n => n.sessionId)].filter(Boolean)
      .map(id => sessions.find(id)).filter(s => teamMembership(s)?.plan === membership.plan) : db.sessions;
    const related = candidates.filter((session) => !session.virtual && (!caller || !session.blindReview) &&
      (session.id === caller?.id || (task && session.taskId === task.id))).slice(-12);
    const treeInfo = await Promise.all(entries.map(async (tree) => {
      const project = findWs(tree.workspaceId);
      const snapshot = await (isPlainProject(project) ? plainFolderEvidence(project, tree.path, config.git?.excludeFromCommit)
        : candidateEvidence(tree.path, gitCfg().excludeFromCommit)).catch(() => null);
      const owners = candidates.filter((session) => !session.archived && (!caller || !session.blindReview) &&
        (isActive(session) || sessions.cliLive?.(session.id)) &&
        (session.worktreePath || session.cwd) && samePath(session.worktreePath || session.cwd, tree.path)).map((session) => session.id);
      return { workspaceId: tree.workspaceId, branch: tree.branch, path: tree.path, snapshot, owners };
    }));
    const workOwner = conflictOwner(caller);
    return {
      task: task ? { id: task.id, title: task.title, description: task.description, assigned: task.assigneeSessionId, branch: task.branch } : null,
      workRevision: workOwner ? native.state(workOwner).revision : null,
      plan: planView(membership && !membership.node ? membership.plan : null),
      ...(caller && { team: planTeam(caller, { offset: teamOffset }) }),
      ...(caller?.routingId && !caller.parentId ? { workRun: routing.inspect(caller.routingId) } : {}),
      sessions: related.map((session) => ({ id: session.id, role: session.role, status: session.status, archived: session.archived, branch: session.branch,
        report: session.report ? { status: session.report.status, summary: truncateBytes(session.report.summary, 1800) } : null })),
      worktrees: treeInfo,
    };
  }

  // Only versions, never catalogue contents or authorizations. UI and recursive
  // previews must neither consume nor populate a chat's history.
  const discoveryFacts = new WeakMap();
  function inspectFacilities(caller, args, remember = false, { scoped = false, reject = fail } = {}) {
    const { workspace_id, agent, role, profile, read_only, mcp_query, team_offset, known_fact, full_facilities } = args;
    if (team_offset !== undefined && (!Number.isSafeInteger(team_offset) || team_offset < 0)) fail(400, 'Неверное смещение');
    if (known_fact !== undefined && !/^[a-f0-9]{64}$/.test(known_fact)) fail(400, 'Неверная версия сведений о MCP');
    if (mcp_query?.length > 96) fail(400, 'Запрос MCP не должен превышать 96 символов');
    const compact = remember && scoped && caller.atRoot && routedCoordinator(caller) && caller.mcpLease?.id && caller.turnCount > 0;
    const required = planMcp(args.requiredMcp);
    const query = JSON.stringify([workspace_id, agent, role, profile, read_only, mcp_query?.trim().toLowerCase() ?? '', team_offset ?? 0, required]);
    const key = compact ? createHash('sha256').update(query).digest('hex') : 'last';
    const seen = remember ? discoveryFacts.get(caller) ?? new Map() : null;
    const previous = seen?.get(key);
    // A denied or failed preview must not suppress the next successful answer.
    seen?.delete(key);
    const workspace = workspace_id && findWs(workspace_id);
    if (workspace_id && !isWorkProject(workspace)) reject(404, 'Проект не найден',
      'Для предпросмотра возьмите ID проекта без kind из workspace_list. Для текущего чата опустите workspace_id и параметры исполнителя.');
    const member = teamMembership(caller);
    if (caller.plan && !member) fail(403, 'Попытка больше не входит в план');
    const routeScope = caller.workRoute?.workspaceIds ?? [];
    const admitted = nativeWork(caller) ? native.state(caller).workspaceIds ?? [] : [];
    const targets = new Set([caller.workspaceId, ...routeScope, ...admitted,
      ...(member?.plan.nodes.map((node) => node.workspaceId) ?? [])].filter(Boolean));
    if (workspace && !targets.has(workspace.id) && !samePath(caller.cwd, workspace.path) &&
        !(routedCoordinator(caller) && !routeScope.length && !admitted.length && insidePath(caller.cwd, workspace.path))) {
      reject(403, 'Репозиторий вне области текущей работы',
        'Сверьте workRun.workspaceIds в inspect_context({}). Для текущих подключений запросите include_facilities без параметров исполнителя.');
    }
    const agentId = agent ?? caller.agent;
    if (agentId !== caller.agent && !routedCoordinator(caller)) reject(403, 'Профиль другого агента вне области текущего чата',
      'Для текущего агента опустите agent.');
    if (!Object.hasOwn(config.agents, agentId)) reject(404, 'Агент не настроен', 'Для текущего агента опустите agent.');
    const agentCfg = config.agents[agentId];
    const cwd = workspace?.path ?? caller.cwd;
    const workspaceId = workspace?.id ?? caller.workspaceId;
    const current = role === undefined && profile === undefined && read_only === undefined &&
      agentId === caller.agent && samePath(cwd, caller.cwd) && workspaceId === caller.workspaceId;
    if (!current && (caller.parentId || caller.virtual || caller.blindReview || caller.workflowVerifier || caller.sddParticipant ||
        (!toolAllowed('submit_plan', caller) && !toolAllowed('worker_start', caller) && !toolAllowed('worker_run', caller)))) {
      const pending = caller.workAssessment?.turn === caller.turnCount && caller.workAssessment?.result?.state;
      const reason = config.orchestration?.strategy === 'plan' ? 'В режиме планирования запуск исполнителей отключён.'
        : caller.investigationOnly ? 'Этот чат ограничен исследованием без запуска исполнителей.'
        : pending && pending !== 'ready' ? 'Выбор работы ещё не подтверждён.'
        : 'Предпросмотр исполнителя доступен ведущему чату в области работы';
      reject(403, reason, 'Возможности текущего чата покажет inspect_context({include_facilities:true}) без проекта и роли.');
    }
    const selectedRole = role ?? 'worker';
    if (!['worker','reviewer','researcher'].includes(selectedRole)) fail(400, 'Неизвестная роль исполнителя');
    const selected = !current && profile !== undefined ? loadProfile(agentCfg, cwd, profile) : null;
    if (!current && profile !== undefined && !selected) reject(409, 'Профиль не найден в выбранном рабочем пространстве',
      'Запросите тот же проект без profile и сверьте точное имя в facilities.profiles.');
    const needsRead = selectedRole !== 'worker' || selected?.meta.approvalMode === 'plan' || config.orchestration?.strategy === 'plan';
    if (!current && read_only === false && needsRead) reject(409, 'Для этой роли или профиля доступна только работа на чтение',
      'Для предпросмотра этой роли укажите read_only:true.');
    const readOnly = read_only ?? needsRead;
    const routedWriter = !current && !readOnly && routedCoordinator(caller);
    const approved = routedWriter ? routing?.writerApproval(caller, workspaceId) : null;
    if (routedWriter && read_only === false && !approved) reject(409, 'Запись в этот репозиторий не подтверждена маршрутом',
      'Для исследования проекта запросите предпросмотр с read_only:true. Предпросмотр не даёт права на запись.');
    const mode = current ? null : executionPolicy(config, { caller, agent: agentId, profile: !!selected, preset: !!selected,
      readOnly, requested: selected?.meta.approvalMode, delegatedMode: approved && (agentId === caller.agent ? approved : caller.approvalMode || 'default') });
    if (!current && read_only === false && mode.readOnly) reject(409, 'Политика ведущего чата допускает только чтение',
      'Для исследования проекта запросите предпросмотр с read_only:true.');
    const projectDirs = [current && caller.worktreePath || workspace?.path || findWs(workspaceId)?.path || cwd];
    if (required.length && (current || !workspace || selectedRole !== 'worker')) {
      reject(400, 'Для предпросмотра requiredMcp укажите проект и роль исполнителя.',
        'Укажите workspace_id, role="worker" и read_only в соответствии с будущим шагом.');
    }
    const actor = current ? caller : workspace && selectedRole === 'worker' && readOnly ? assignmentActor(caller,
      { workspaceId, access: 'read', profile, teamRole: args.teamRole, requiredMcp: required }, cwd, agentId, selected)
      : { kind: 'chat', agent: agentId, parentId: caller.id,
      cwd, workspaceId, role: selectedRole === 'researcher' ? 'worker' : selectedRole, investigationOnly: selectedRole === 'researcher',
      profile: profile ?? null, readOnly: mode.readOnly, approvalMode: mode.mode, plan: { access: mode.readOnly ? 'read' : 'write' } };
    const catalog = extensionCatalog({ config, mcp, agentId, agentCfg, session: actor, workerSession: current ? undefined : actor,
      cwd, projectDirs, workspaceId, tools: {}, hookAccess: sessions.chatAccess(actor) });
    const operations = toolAllowed('workflow_read_source', actor)
      ? scopedOperationCatalog(config, actor, undefined, { unbound: !boundTask(actor) }).filter(op => op.available) : [];
    const catalogMatch = (name) => !mcp_query || name.toLowerCase().includes(mcp_query.trim().toLowerCase());
    const team = current && mcp_query && toolAllowed('send_message', caller) ? planTeam(caller, { offset: team_offset })?.members ?? [] : [];
    const connections = new Map();
    const peerReads = [];
    for (const candidate of team.filter((item) => item.canMessage)) {
      const peer = sessions.find(candidate.sessionId);
      if (peer && toolAllowed('workflow_read_source', peer)) {
        const reads = scopedOperationCatalog(config, peer, undefined, { unbound: !boundTask(peer) })
          .filter(op => op.available && ['read', 'resource'].includes(op.mode) && (catalogMatch(op.id) || catalogMatch(op.connectionRef)));
        for (const { id, mode } of reads.slice(0, 8)) peerReads.push({ sessionId: peer.id, workspaceId: peer.workspaceId, id, mode });
      }
      if (!peer) continue;
      const peerCatalog = extensionCatalog({ config, mcp, agentId: peer.agent, agentCfg: config.agents[peer.agent],
        session: peer, cwd: peer.cwd, projectDirs: [peer.cwd], workspaceId: peer.workspaceId, tools: {} });
      for (const row of peerCatalog.mcp) {
        if (row.connectionRef && row.available && catalogMatch(row.name)) {
          const ids = connections.get(row.connectionRef) ?? [];
          connections.set(row.connectionRef, [...new Set([...ids, peer.id])]);
        }
      }
    }
    const observed = new Map(current ? (caller.mcpStatus ?? []).map(row => [row.name, row]) : []);
    function observedNames(row) {
      if (row.catalogScope !== 'agent' || !row.available) return [];
      const observation = observed.get(row.name);
      return [...new Set([...(observation?.listed ?? []), ...(observation?.used ?? [])])]
        .filter(tool => typeof tool === 'string' && /^[\w.-]{1,128}$/.test(tool))
        .map(tool => `mcp__${row.name}__${tool}`);
    }
    const rows = catalog.mcp.filter(row => row.catalogScope !== 'overridden').filter(row => catalogMatch(row.name) ||
      observedNames(row).some(catalogMatch) || operations.some(op =>
      op.connectionRef === row.connectionRef && catalogMatch(op.id))).slice(0, 40).map((row) => {
      const { name, enabled, source, catalogScope, reported, verified, reason } = row;
      const mediated = operations.filter((op) => op.connectionRef === row.connectionRef).map(({ id, mode }) => ({ id, mode }));
      const delegated = row.connectionRef && enabled && catalogScope !== 'overridden' ? connections.get(row.connectionRef) ?? [] : [];
      const access = current ? null : row.scopes?.worker;
      const direct = (access?.available ?? row.available) === true;
      const permissionReason = access?.permissionReason ?? row.permissionReason ?? null;
      const deferred = catalogScope === 'agent' && permissionReason === 'on_request' && canRequestMcp(config, actor, name);
      const canEnable = deferred && current && toolAllowed('mcp_enable', caller);
      const assignedTools = actor.plan?.requiredMcp?.filter(req => req.server === name && req.tool).map(req => req.tool);
      return { name, source, catalogScope, enabled: enabled ?? null, configured: source !== 'provider',
        ...(direct && assignedTools?.length && { assignedTools }),
        ...(current && mcp_query && { observedTools: observedNames(row).filter(tool => catalogMatch(name) || catalogMatch(tool)).slice(0, 12) }),
        permitted: direct || deferred || mediated.length > 0,
        reported: current ? reported ?? null : null, verified: current && verified ? { state: verified.state, checkedAt: verified.checkedAt } : null,
        connectionState: current ? row.connectionState ?? 'unknown' : 'unknown', connectionReason: current ? row.connectionReason ?? 'connection_unknown' : 'connection_unknown',
        connectionSource: current ? row.connectionSource ?? 'not_checked' : 'not_checked',
        direct, deferred, canEnable, ...(canEnable && { enableRequest: {
          action: 'enable', server: name, expected_revision: caller.mcpAssignmentRevision ?? 0,
          ...(member && { plan_revision: member.plan.revision }),
        } }), mediated, delegated, reason: direct ? null : reason ?? null, permissionReason };
    });
    const profiles = agentCfg.launcher === 'gigacode' ? catalog.profiles : installedProfiles({ agentCfg, cwd, projectDirs });
    const hooks = catalog.hooks?.map(({ source, extension, event, identity, state }) =>
      ({ source, ...(extension !== undefined && { extension }), event, identity, state }));
    const commands = current && actor.providerCommands ? { turn: actor.providerCommands.turn,
      names: (actor.providerCommands.names ?? []).filter(n => typeof n === 'string' && /^\/?[\w.:-]{1,96}$/.test(n)).slice(0, 40) } : null;
    const result = { commands: current ? commands ?? null : null, hooks: hooks ?? [], agent: agentId, workspaceId, preview: !current,
      role: mcpSessionRole(actor), profile: actor.profile ?? null, readOnly: !!actor.readOnly || actor.plan?.access === 'read' || actor.approvalMode === 'plan' || actor.role === 'reviewer',
      profiles: profiles.map(({ name, source, observed, description, model, role, approvalMode }) =>
        ({ name, source, observed, description, model, role, approvalMode })),
      mcp: rows, harness: { ...catalog.system, ...(current && caller.harnessLink ? caller.harnessLink : {}) },
      peerReads: peerReads.slice(0, 24), scopedOperations: operations.filter((op) => catalogMatch(op.id) || catalogMatch(op.connectionRef))
        .slice(0, 24).map(({ id, mode, connectionRef }) => ({ id, mode, connectionRef })) };
    const failed = row => row.connectionState === 'failed' || row.connectionState === 'disconnected';
    const catalogMiss = !!mcp_query?.trim() && !rows.length && !result.scopedOperations.length && !result.peerReads.length;
    const unavailableHere = !!mcp_query?.trim() && !catalogMiss && !result.peerReads.length && !result.scopedOperations.length &&
      !rows.some(row => row.direct && !failed(row) || row.deferred || row.mediated.length || row.delegated.length);
    if (unavailableHere && current && caller.role === 'coordinator' && !caller.parentId &&
        rows.some(row => row.permissionReason === 'session_restricted') && toolAllowed('submit_plan', caller)) {
      // Use the ordinary prospective-worker policy, including workspace-specific writer approval.
      for (const target of workspace_id ? [workspace_id] : targets) {
        const ws = findWs(target);
        if (!isWorkProject(ws) || routedCoordinator(caller) && !routing?.writerApproval(caller, target)) continue;
        const preview = inspectFacilities(caller, { workspace_id: target, role: 'worker', mcp_query });
        const servers = preview.mcp.filter(row => row.permitted).map(row => row.name);
        if (servers.length) {
          result.workerRoute = { workspaceId: target, role: 'worker', readOnly: preview.readOnly, servers };
          break;
        }
      }
    }
    const blocked = unavailableHere && !result.workerRoute;
    const reason = !blocked ? null : rows.find(row => row.direct && failed(row)) ? 'connection_failed' :
      rows.find(row => !row.direct && row.permissionReason)?.permissionReason || 'no_matching_route';
    const alternatives = blocked || catalogMiss ? {
      operations: operations.slice(0, 8).map(({ id, mode, connectionRef }) => ({ id, mode, connectionRef })),
      profiles: !catalogMiss && !current && !caller.parentId && toolAllowed('submit_plan', caller) && selectedRole === 'worker' &&
        (!member || member.plan.nodes.some(n => n.workspaceId === workspaceId && n.access === (readOnly ? 'read' : 'write')))
        ? profileChoices(caller, { workspaceId, access: readOnly ? 'read' : 'write', requiredMcp: [{ server: mcp_query.trim() }] },
          cwd, agentId, result.profiles) : [],
    } : undefined;
    const next = catalogMiss
      ? 'Совпадений в доступных сведениях нет. Проверьте каталог без mcp_query, затем имя сервера и возможности исполнителя в целевой рабочей области.'
      : result.workerRoute ? 'Назначьте этап исполнителю в рабочей области из workerRoute.'
      : blocked && !current && selectedRole === 'worker' && readOnly && !required.length && reason === 'session_restricted'
      ? 'Для проверки отдельного инструмента без записи в проект передайте в этот же запрос requiredMcp с точными server и tool.'
      : blocked ? alternatives.operations.length ? 'Проверьте назначение разрешённой операции через workflow_read_source(kind="operations").'
      : alternatives.profiles.length ? 'Сверьте профиль для нужного шага через inspect_context с workspace_id, profile, role и read_only.'
      : 'Сохраните причину блокировки. Повторите после изменения доступа, назначения исполнителя или наблюдения CLI.'
      : rows.some(row => row.observedTools?.length) ? 'Для нативного вызова запросите схему через tool_search по точному имени из observedTools.'
      : result.peerReads.length ? 'Отправьте read_request точному участнику с текущей ревизией плана.'
      : result.scopedOperations.length ? 'Для операции используйте workflow_read_source(kind="operation", operation=ID).'
      : rows.some(row => row.canEnable) ? 'Передайте enableRequest в mcp_enable. После применения на границе хода проверьте состояние подключения.' : undefined;
    if (remember && !caller.parentId && !caller.plan) {
      const area = native.workAreaFor(caller, [workspaceId]).find(row => row.workspaceId === workspaceId);
      if (area) result.workArea = area.workArea;
    }
    // Hash only the public projection, after checking the current scope and permissions.
    const visible = JSON.stringify([result, alternatives, blocked, reason, next]);
    const factId = createHash('sha256').update(JSON.stringify([caller.id, caller.turnCount, caller.mcpLease?.id,
      member?.plan.revision, caller.mcpAssignmentRevision, caller.workRoute?.revision, query])).update(visible).digest('hex');
    if (seen) {
      if (seen.size >= 12) seen.delete(seen.keys().next().value);
      seen.set(key, factId);
      discoveryFacts.set(caller, seen);
    }
    // A targeted search still needs its matches (tool names and enable requests).
    // Only collapse the surrounding reference material if it is worth doing so.
    const focused = mcp_query?.trim() && !blocked && !catalogMiss && !result.workerRoute;
    const repeated = previous === factId && (blocked || compact &&
      Buffer.byteLength(focused ? JSON.stringify([result.commands, result.hooks, result.profiles]) : visible) >= 1024);
    if (!full_facilities && (known_fact === undefined ? repeated : known_fact === factId)) return {
      agent: agentId, workspaceId, preview: !current, role: result.role, workArea: result.workArea,
      profile: result.profile, readOnly: result.readOnly, factId, unchanged: true, blocked: !!blocked, reason,
      expand: 'Полная справка по тому же запросу с full_facilities:true.',
      ...(focused && known_fact === undefined && { mcp: rows, scopedOperations: result.scopedOperations, peerReads: result.peerReads, next }),
      ...(catalogMiss && { catalogMatch: false, next }), ...(result.workerRoute && { workerRoute: result.workerRoute, next }),
      ...(blocked && { next: 'Факт уже проверен; дождитесь изменения указанной причины.' }) };
    return { ...result, factId, blocked, reason, ...(catalogMiss && { catalogMatch: false }), alternatives, next };
  }

  return { inspectContext, inspectFacilities };
}
