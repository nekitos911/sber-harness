import { samePath, insidePath } from './workspace-paths.js';
import { outsideClipboard } from './clipboard-attachments.js';
import fs from 'node:fs';
import { titleFrom } from './sessions.js';
import { exactTaskIntent } from './task-intent.js';
import { fullTaskCommand, gitIdentity } from './work-routing.js';
import * as git from './git.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { resolveReleases, releasePlanLine, listReleases, targetRequest, resolveTargetPlan, releaseContextReply, blocksReleaseAuthority, targetBranchHeads, authorizesLocalTargetAdjustment } from './releases.js';
import { fail, pick } from './route-validation.js';

export function registerReleaseRoutes({ route, config, store, tasks, sessions, routing, orch, projectSettings, getWs, existingTask, trackerOnStart }) {
  const { db } = store;

  // ---- release references in what the user writes («релиз 54», «1.54.1», «rel154», «только в релиз 54») ----
  const gitRepos = (ws) => (ws && !ws.kind ? [ws] : db.workspaces).filter((w) => w.isGit && !w.kind);
  // the «＋ релиз» picker: release branches of a workspace (or of every repo), newest first
  route('GET', '/api/releases', ({ query }) => {
    const limit = query.limit === undefined ? 10 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail(400, 'limit: целое число 1..100');
    return listReleases(gitRepos(query.workspaceId ? getWs(query.workspaceId) : null), limit);
  });
  route('GET', '/api/releases/resolve', async ({ query }) => {
    const ws = query.workspaceId ? getWs(query.workspaceId) : null;
    if (query.preview === '1') {
      const text = query.text || '';
      const ref = exactTaskIntent(text, config.integrations.tasks?.urlTemplate, existingTask, true);
      const task = query.taskId ? tasks.get(query.taskId) : existingTask(ref?.ref);
      const { refs, targets, base, publishTargets, releaseWarning, choices, name } = await planReleases(
        ref ? ref.notes : text, '', task, null, ws?.id ?? task?.workspaceId, { directive: query.directive === '1' || !!ref });
      return { refs, targets, base, publishTargets, releaseWarning, choices, repository: name };
    }
    return resolveReleases(query.text || '', gitRepos(ws));
  });
  const releaseBase = (task, workspaceId) => !task?.targetsAuto && task?.targets?.[0] || projectSettings.baseFor(workspaceId);
  const targetNotes = (notes, plan) => [notes, releasePlanLine(plan)].filter(Boolean).join('\n\n');
  async function planReleases(text, notes, task, explicit = null, workspaceId = task?.workspaceId, { directive = false } = {}) {
    const owner = releaseContextReply(text) && task?.assigneeSessionId && sessions.find(task.assigneeSessionId);
    const prior = owner && latestReleaseUser(owner);
    const previous = trustedReleaseUser(owner, prior) ? releaseUserText(prior) : undefined;
    const request = targetRequest(text, { explicit, directive, previousText: previous,
      activeRelease: !!task?.targets?.length && !task.targetsAuto });
    const ws = workspaceId ? getWs(workspaceId) : null;
    const bound = task?.workspaceId ? getWs(task.workspaceId) : null;
    const base = releaseBase(task, (ws?.kind ? null : ws?.id) ?? bound?.id);
    if (!request || !explicit && !request.refs.length && !request.transfer && !request.needsBase && (!task || task.targetsAuto) ||
        request.contextual && (task?.targetsAuto || task?.targets?.length !== 2)) return { notes, base, refs: [], targets: null };

    const repoName = /(?:^|[^\p{L}\p{N}_])(?:репозитор(?:ий|ия|ии|ию)|repo(?:sitory)?|project|проект(?:е|а)?)\s*[:=]?\s*(?:[`"«]([^`"»]+)[`"»]|([\p{L}\p{N}_.-]+))/iu.exec(text);
    const namedRepo = (repoName?.[1] ?? repoName?.[2])?.replace(/\.$/, '');
    const lockedBase = task?.branch || task?.worktrees?.length ? task.targets[0] : null;
    const scoped = lockedBase && bound ? bound : ws && !ws.kind ? ws : bound;
    const repos = gitRepos(scoped).filter((r) => !namedRepo || r.name === namedRepo || r.id === namedRepo);
    const rows = await Promise.all(repos.map(async (repo) => {
      const base = releaseBase(task, repo.id);
      const plan = await resolveTargetPlan(request, repo, { base, previous: task?.targetsAuto ? [] : task?.targets,
        priorPrs: task?.publishTargets, priorExclusions: task?.publishExclusions, lockedBase });
      return { ...plan, base, workspaceId: repo.id, name: repo.name };
    }));
    const valid = rows.filter((row) => row.targets?.length && (!lockedBase || lockedBase === row.targets[0]));
    if (valid.length === 1) return { ...valid[0], notes: targetNotes(notes, valid[0]) };

    const refs = rows.length === 1 ? rows[0].refs : request.refs.map((ref) => ({ phrase: ref.phrase, branch: null,
      candidates: [...new Set(rows.flatMap((row) => row.refs.filter((r) => r.phrase === ref.phrase).flatMap((r) => r.candidates)))] }));
    const choices = valid.slice(0, 6).map((row) => {
      const label = valid.filter((other) => row.name === other.name).length > 1 ? `${row.name} (${row.workspaceId})` : row.name;
      return { label: `${label} · ${row.targets.join(' → ')}`, workspaceId: row.workspaceId, targets: row.targets, publishTargets: row.publishTargets };
    });
    const alternatives = [...new Set(refs.flatMap((ref) => ref.candidates))];
    const multi = request.transfer || valid.some(row => row.targets.length > 1) || request.refs.length > 1;
    const releaseWarning = lockedBase && rows.some((row) => row.targets?.[0] !== lockedBase && row.targets?.length)
      ? `Рабочее дерево задачи основано на ${lockedBase}. Какие целевые ветки использовать, начиная с ${lockedBase}?`
      : choices.length ? (multi ? 'В каком репозитории выполнить работу и перенос?' : 'В каком репозитории выполнить работу?')
        : `Какие существующие ветки использовать${alternatives.length ? ` (${alternatives.join(', ')})` : ''}? ` +
          (multi ? 'Укажите `репозиторий: основная, перенос`.' : 'Укажите `репозиторий: ветка`.');
    const withdrawTargets = [...new Set(rows.flatMap((row) => row.withdrawTargets))];
    const publishExclusions = rows.length === 1 ? rows[0].publishExclusions : undefined;
    return { notes, base, refs, targets: null, releaseWarning, choices, withdrawTargets, publishExclusions };
  }
  const targetsOf = (v) => {
    if (v == null) return null;
    if (!Array.isArray(v) || !v.length || v.some((b) => typeof b !== 'string' || !b.trim())) fail(400, 'targets: непустой массив веток');
    return v.map((b) => b.trim());
  };

  const releaseOptions = (opts) => pick(opts, ['agent', 'approvalMode', 'autonomy', 'model', 'includeDirs', 'title']);
  const releasePatch = (plan) => ({ targets: plan.targets, workspaceId: plan.workspaceId,
    ...(plan.publishTargets !== undefined ? { publishTargets: plan.publishTargets } : {}),
    ...(plan.publishExclusions !== undefined ? { publishExclusions: plan.publishExclusions } : {}) });
  const latestReleaseUser = (session) => sessions.messages(session.id).findLast((m) => m.kind === 'user' && m.from === 'user' && !m.answerTo);
  const releaseUserText = (source) => outsideClipboard(source.requestText ?? source.displayText ?? source.text).trim();
  function trustedReleaseUser(session, source) {
    if (!source?.queueId) return false;
    if (!source.clientMessageId) return typeof source.requestText === 'string';
    const receipt = sessions.readDelivery(session.id, source.clientMessageId)?.receipt;
    return receipt?.id === source.queueId && receipt.state !== 'cancelled';
  }
  const releaseProposalLocks = new Set();
  const sameReleaseValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const sameReleaseArgs = (a, b) => sameReleaseValue(Object.entries(a).sort(), Object.entries(b).sort());
  const releaseProposalRevision = (task, actor) => task?.updatedAt ?? actor.turnCount;

  function releaseProposalSource(args, actor) {
    const task = args.task_id ? tasks.get(args.task_id) : null;
    const root = actor?.atRoot && routing.rootFor(actor.cwd, actor.workspaceId);
    const repo = getWs(args.workspace_id);
    if (!actor || actor.archived || actor.virtual || actor.continuedTo || actor.investigationOnly || actor.readOnly && !root || actor.approvalMode === 'plan' ||
        (actor.taskId ?? null) !== (task?.id ?? null) || task && (task.assigneeSessionId !== actor.id || task.workspaceId !== args.workspace_id) ||
        !repo.isGit || (root ? task || !args.work_run_id || !insidePath(root.path, repo.path) : actor.workspaceId !== args.workspace_id) ||
        !task && (actor.parentId || args.operation !== 'implement') ||
        (actor.routingId ?? null) !== (args.work_run_id ?? null)) fail(403, 'Предложение вне текущей задачи, WorkRun или репозитория');
    if (args.work_run_id) {
      const run = routing.inspect(args.work_run_id);
      if (!run || run.state !== 'ready' || run.strategy === 'direct' || (run.taskId ?? null) !== (task?.id ?? null) ||
          run.workspaceIds?.length && !run.workspaceIds.includes(args.workspace_id)) fail(403, 'WorkRun не подтвердил задачу и репозиторий');
    }
    const source = latestReleaseUser(actor);
    if (!source || source.turn !== actor.turnCount || source.id !== args.source_message_id || !trustedReleaseUser(actor, source) ||
        actor.queue?.some((item) => item.from === 'user' && item.id !== source.queueId)) fail(409, 'Нужен последний реальный user message ID текущего чата');
    return { task, source, text: releaseUserText(source) };
  }

  // On demand only. Branch names and cached PR observations are evidence, never authority.
  async function inspectTargets(actor, args) {
    const workspace_id = args.workspace_id ?? actor.workspaceId;
    const source = latestReleaseUser(actor);
    const input = {
      workspace_id, source_message_id: source?.id,
      ...(actor.taskId && { task_id: actor.taskId }),
      ...(actor.routingId && { work_run_id: actor.routingId }),
    };
    const { task } = releaseProposalSource({ ...input, operation: 'implement' }, actor);
    const repo = getWs(workspace_id);
    const revision = releaseProposalRevision(task, actor);
    const [heads, head] = await Promise.all([
      targetBranchHeads(repo.path), git.resolveCommit(actor.atRoot ? repo.path : actor.cwd, 'HEAD'),
    ]);
    if (!head || revision !== releaseProposalRevision(releaseProposalSource({ ...input, operation: 'implement' }, actor).task, actor)) {
      fail(409, 'Исходная ветка или задача изменились. Обновите список целей.');
    }
    const primary = releaseBase(task, workspace_id);
    const query = args.target_query?.toLowerCase().trim() || '';
    const branches = new Set();
    for (const ref of heads.keys()) {
      const prefix = ref.startsWith('refs/heads/') ? 'refs/heads/' : 'refs/remotes/origin/';
      const name = ref.slice(prefix.length);
      if (name.toLowerCase().includes(query)) branches.add(name);
    }
    return {
      proposalBase: { ...input, expected_head: head, expected_revision: revision, primary },
      targets: task?.targets ?? [], publicationRequested: task?.publishTargets ?? [],
      excluded: task?.publishExclusions ?? [],
      branches: [...branches].slice(0, 40), matchingCount: branches.size,
      previous: (task?.ports ?? []).filter(p => !p.workspaceId || p.workspaceId === workspace_id)
        .slice(0, 16).map(p => ({ target: p.target, state: p.status, pr: p.pr?.state ?? null })),
      primaryPr: task?.pr?.state ?? null,
    };
  }

  async function releaseProposalHeads(task, actor, args, targets) {
    const ws = getWs(args.workspace_id);
    const cwd = actor.atRoot ? ws.path : actor.cwd;
    const [registered, worktree, head, branch, list] = await Promise.all([
      gitIdentity(ws.path), gitIdentity(cwd), git.resolveCommit(cwd, 'HEAD'), git.currentBranch(cwd), git.worktrees(ws.path),
    ]);
    if (!head || head !== args.expected_head || worktree.repo !== registered.repo ||
        task && (worktree.tree === registered.tree || branch !== task.branch) ||
        !list.some((tree) => samePath(tree.path, worktree.tree) && tree.branch === branch)) fail(409, 'Исходный HEAD или рабочее дерево изменились');
    const heads = await targetBranchHeads(ws.path);
    return targets.map((target) => {
      const local = 'refs/heads/' + target;
      const ref = heads.has(local) ? local : 'refs/remotes/origin/' + target;
      const sha = heads.get(ref);
      if (!sha) fail(422, `Не найдена точная ветка ${target}`);
      return [target, ref, sha];
    });
  }

  async function applyReleaseProposal(actor, task, proposal) {
    if (!task) {
      const { text } = releaseProposalSource(proposal.args, actor);
      const created = proposal.createdTaskId ? tasks.get(proposal.createdTaskId) : tasks.create({
        title: titleFrom(text) || 'Задача', description: text, ...releasePatch(proposal.plan),
      }, 'harness');
      sessions.update(actor.id, { releaseProposal: { ...proposal, createdTaskId: created.id } });
      store.flush();
      const { session } = await startReleaseTask(proposal.plan, text, '', { ...actor, model: undefined }, { task: created });
      const result = { status: 'applied', taskId: created.id, sessionId: session.id, targets: created.targets, publishTargets: created.publishTargets ?? [] };
      sessions.update(actor.id, { continuedTo: session.id, releaseProposal: { ...proposal, state: 'applied', result } });
      store.flush();
      return result;
    }
    const fields = releasePatch(proposal.plan);
    if (!sameReleaseValue(task.targets, fields.targets) || !sameReleaseValue(task.publishTargets ?? [], fields.publishTargets ?? []) ||
        fields.publishExclusions && !sameReleaseValue(task.publishExclusions ?? [], fields.publishExclusions)) {
      tasks.update(task.id, fields, 'harness');
    }
    const result = { status: 'applied', targets: task.targets, publishTargets: task.publishTargets ?? [], updateTargets: proposal.plan.updateTargets ?? [] };
    sessions.update(actor.id, { releaseProposal: { ...proposal, state: 'applied', result, revision: task.updatedAt } });
    store.flush();
    if (proposal.args.operation === 'port') {
      result.delivery = await resumeReleaseDelivery(task, actor, proposal.plan);
      sessions.update(actor.id, { releaseProposal: { ...actor.releaseProposal, result, revision: task.updatedAt } });
      store.flush();
    }
    return result;
  }

  async function proposeReleaseTargets(args, actor) {
    const { task, text } = releaseProposalSource(args, actor);
    const lock = task?.id ?? actor.id;
    if (releaseProposalLocks.has(lock)) fail(409, 'Предложение по целям уже проверяется');
    releaseProposalLocks.add(lock);
    try {
      const previous = actor.releaseProposal;
      if (previous?.args.source_message_id === args.source_message_id && !sameReleaseArgs(previous.args, args)) fail(409, 'Для этого сообщения уже принято другое предложение');
      if (releaseProposalRevision(task, actor) !== (previous?.args.source_message_id === args.source_message_id ? previous.revision : args.expected_revision)) fail(409, 'Ревизия задачи изменилась');
      if (blocksReleaseAuthority(text)) return { status: 'not_authorized' };
      const primary = args.primary ?? task?.targets[0] ?? projectSettings.baseFor(args.workspace_id);
      const currentTargets = task?.targets ?? [];
      const remove = new Set(args.remove ?? []);
      const targets = [...new Set([primary, ...currentTargets.filter((target) => !remove.has(target)), ...(args.add ?? [])])];
      const requested = [...new Set(args.publish ?? [])];
      if (task && primary !== task.targets[0] || remove.has(primary)) fail(409, 'Основная ветка существующего рабочего дерева зафиксирована');
      if (targets.length > 16 || requested.some((target) => !targets.includes(target)) || [...remove].some((target) => !currentTargets.includes(target)) ||
          !task && args.publication === 'update-only' ||
          args.publication === 'prepare' && requested.length || args.publication !== 'prepare' && !requested.length ||
          [...targets, ...remove].some((target) => !target || target !== target.trim() || /^(?:refs\/|origin\/)/u.test(target))) fail(400, 'Укажите точные имена веток и область PR');
      const heads = await releaseProposalHeads(task, actor, args, [...new Set([...targets, ...remove])]);
      const request = targetRequest(text);
      const direct = request && await resolveTargetPlan(request, getWs(args.workspace_id), { base: primary, previous: currentTargets, priorExclusions: task?.publishExclusions });
      if (releaseProposalRevision(releaseProposalSource(args, actor).task, actor) !== (previous?.args.source_message_id === args.source_message_id ? previous.revision : args.expected_revision)) fail(409, 'Ревизия задачи изменилась');
      if (previous?.args.source_message_id === args.source_message_id) {
        if (!sameReleaseValue(previous.heads, heads)) fail(409, 'Git refs предложения изменились');
        return previous.result;
      }
      const targetMatch = sameReleaseValue(currentTargets, targets) || sameReleaseValue(direct?.targets, targets);
      const granted = args.publication === 'prepare' || requested.every((target) =>
        (args.publication === 'create' ? direct?.publishTargets : direct?.updateTargets)?.includes(target));
      const publishTargets = targets.filter((target) => task?.publishTargets?.includes(target) || args.publication === 'create' && requested.includes(target));
      const plan = { targets, workspaceId: args.workspace_id, publishTargets, updateTargets: args.publication === 'update-only' ? requested : [],
        publishExclusions: args.publication === 'create' ? task?.publishExclusions?.filter((target) => !requested.includes(target)) : undefined };
      const proposal = { args, plan, heads, revision: releaseProposalRevision(task, actor) };
      const localAdjustment = task && !task.targetsAuto && args.publication === 'prepare' &&
        targets.every((target) => currentTargets.includes(target)) && authorizesLocalTargetAdjustment(text);
      if (task && (localAdjustment || targetMatch && granted && direct?.operation && (args.operation === 'port' || direct.operation === 'implement'))) {
        return await applyReleaseProposal(actor, task, proposal);
      }
      if (previous?.state === 'pending') sessions.expireQuestion(actor.id, previous.questionId, 'superseded');
      const action = { prepare: 'Подготовить цели', create: 'Создать PR', 'update-only': 'Обновить существующие PR' }[args.publication];
      const verb = args.operation === 'port' ? 'Перенести готовые изменения' : 'Внести новую правку';
      const prompt = `${verb} в ${getWs(args.workspace_id).name} по плану ${targets.join(' → ')}? ${action}${requested.length ? ` в ${requested.join(', ')}` : ''}.`;
      const q = sessions.openQuestion(actor.id, prompt, [{ label: 'Подтвердить план', value: 'confirm-targets' }], { source: 'routing', optional: true });
      const result = { status: 'needs_confirmation', questionId: q.id };
      sessions.update(actor.id, { releaseProposal: { ...proposal, state: 'pending', questionId: q.id, turn: q.turn, result } });
      store.flush();
      return result;
    } finally { releaseProposalLocks.delete(lock); }
  }

  async function answerReleaseProposal(actor, answer) {
    const proposal = actor.releaseProposal;
    if (!proposal || proposal.questionId !== answer.questionId || proposal.turn !== answer.expectedTurn) fail(409, 'Вопрос о целях изменился');
    if (proposal.state !== 'pending') return proposal.result;
    if (answer.skip) {
      sessions.expireQuestion(actor.id, proposal.questionId, 'skipped');
      sessions.update(actor.id, { releaseProposal: { ...proposal, state: 'skipped', result: { status: 'skipped' } } });
      store.flush();
      return { status: 'skipped' };
    }
    if (!['confirm-targets', 'Подтвердить план'].includes(answer.answer)) fail(422, 'Выберите подтверждение плана или пропустите вопрос');
    const { task } = releaseProposalSource(proposal.args, actor);
    const lock = task?.id ?? actor.id;
    if (releaseProposalRevision(task, actor) !== proposal.revision || releaseProposalLocks.has(lock)) fail(409, 'Ревизия задачи изменилась');
    releaseProposalLocks.add(lock);
    try {
      const heads = await releaseProposalHeads(task, actor, proposal.args, proposal.heads.map(([target]) => target));
      if (!sameReleaseValue(heads, proposal.heads) || releaseProposalRevision(task, actor) !== proposal.revision) fail(409, 'Git refs или ревизия задачи изменились');
      releaseProposalSource(proposal.args, actor);
      const result = await applyReleaseProposal(actor, task, proposal);
      sessions.completeRouteQuestion(actor.id, proposal.questionId, answer.answer);
      return result;
    } finally { releaseProposalLocks.delete(lock); }
  }

  async function resumeReleaseDelivery(task, actor, plan = {}) {
    const run = db.targetDeliveries?.[task.id];
    if (!run || run.owner !== actor.id || run.sourceChanged || run.sourceRepair || !run.sources.length || run.targets[0] !== task.targets[0]) return 'awaiting_evidence';
    const old = JSON.parse(run.selection);
    if (old[0] !== task.workspaceId || old[1] !== task.branch || old[4] !== task.description || old[5] !== (task.sourceSnapshot?.digest ?? null)) return 'awaiting_evidence';
    try {
      if (plan.updateTargets?.length) {
        await orch.delivery.updateExisting(task, plan.updateTargets);
        return 'existing_updated';
      }
      const evidence = await Promise.all(run.sources.map(async (source) => {
        const current = await candidateEvidence(source.cwd, config.git.excludeFromCommit);
        if (current.head !== source.head || current.fingerprint !== source.evidence) fail(409, 'Проверенный исходный снимок изменился');
        return { ...current, workspaceId: source.workspaceId };
      }));
      await orch.delivery.start(task, actor, evidence, run.completion);
      return 'scheduled';
    } catch (error) {
      sessions.note(actor.id, `Перенос готовых изменений ожидает проверки: ${error.message}`);
      return 'awaiting_evidence';
    }
  }

  async function askRelease(where, pending, plan, current) {
    const task = pending.taskId && tasks.get(pending.taskId);
    if (task && plan.withdrawTargets?.length) {
      tasks.update(task.id, { publishTargets: (task.publishTargets ?? []).filter((target) => !plan.withdrawTargets.includes(target)),
        ...(plan.publishExclusions ? { publishExclusions: plan.publishExclusions } : {}) }, 'harness');
    }
    const s = current || await sessions.create({ ...releaseOptions(pending.body), userModelOverride: pending.body.model, kind: 'chat', cwd: where.path, workspaceId: where.id,
      autonomy: pending.kind === 'handoff' || pending.kind === 'message' ? pending.body.autonomy : undefined,
      title: titleFrom(pending.text), deferSetup: true });
    if (s.releaseIntake) return { session: s, releaseWarning: plan.releaseWarning };
    const msg = sessions.openQuestion(s.id, plan.releaseWarning, plan.choices.map(({ label }) => ({ label })), { source: 'routing', optional: true });
    sessions.update(s.id, { releaseIntake: { ...pending, whereId: where.id, questionId: msg.id, turn: msg.turn, choices: plan.choices } });
    store.flush();
    return { session: sessions.view(s), releaseWarning: plan.releaseWarning };
  }

  async function startReleaseTask(plan, input, notes, opts, { task, initial } = {}) {
    if (initial?.cancelled()) fail(409, 'Передача задачи отменена');
    task = task ? tasks.update(task.id, releasePatch(plan), 'harness') : tasks.create({
      title: titleFrom(input) || 'Задача', description: input, ...releasePatch(plan),
    }, 'harness');
    const owner = task.assigneeSessionId && sessions.find(task.assigneeSessionId);
    if (owner && ['port', 'publish', 'update'].includes(plan.operation) && orch.delivery.hasRun(task)) {
      if (initial) initial.send(owner, undefined, true);
      else sessions.recordUserRequest(owner.id, { text: input });
      const delivery = plan.operation === 'update' && !plan.updateTargets?.length ? 'awaiting_existing_scope' : await resumeReleaseDelivery(task, owner, plan);
      sessions.note(owner.id, delivery === 'awaiting_evidence' ? 'План сохранён. Нужна актуальная проверка исходных изменений или существующего PR.' : targetNotes(notes, plan));
      return { session: owner, task: tasks.get(task.id), delivery };
    }
    const s = await orch.start(task.id, { ...releaseOptions(opts), workspaceId: plan.workspaceId, notes: targetNotes(notes, plan), initial,
      nativeStart: !fullTaskCommand(input) });
    if (!s.jumped) await trackerOnStart(tasks.get(task.id));
    else if (initial) initial.send(s, [input, targetNotes(notes, plan)].filter(Boolean).join('\n\n'));
    else if (!fullTaskCommand(input)) sessions.deliver(s.id, { from: 'user', text: input, requestText: input, executionText: [input, targetNotes(notes, plan)].filter(Boolean).join('\n\n') });
    return { session: s, task: tasks.get(task.id) };
  }
  function releaseScopeTask(text, scope, session) {
    const mentioned = /^(?:продолжи(?:ть)?\s+(?:(?:работу\s+над\s+)?задач[уе]й?|работу)|(?:continue|resume)\s+(?:the\s+)?(?:task|work))\s+([A-Z][A-Z0-9_]*-\d+)(?![\w-])/iu.exec(text.trim());
    return existingTask(session?.taskId ?? scope?.taskId)
      ?? existingTask(scope?.sessionId ? sessions.find(scope.sessionId)?.taskId : null)
      ?? existingTask(scope?.workRunId ? routing.inspect(scope.workRunId)?.taskId : null)
      ?? existingTask(mentioned?.[1].toUpperCase());
  }
  function openReleaseInput(where, text, opts, plan, current, scope, delivery) {
    const task = releaseScopeTask(delivery?.displayText ?? text, scope, current);
    const startOptions = releaseOptions(current ? { ...opts, model: undefined, autonomy: undefined } : opts);
    return routing.open(where, text, {
      ...startOptions, originalText: text, userRequest: true,
      startTask: ({ cancelled, send }) => {
        if (cancelled()) fail(409, 'Передача задачи отменена');
        if (plan.releaseWarning) return askRelease(where, { kind: 'message', text, taskId: task?.id, body: startOptions }, plan, current);
        return startReleaseTask(plan, text, '', startOptions, { task, initial: { cancelled, send, includeDirs: [...(opts.includeDirs || []),
          ...(current && fs.existsSync(sessions.attachmentsDir(current.id)) ? [sessions.attachmentsDir(current.id)] : [])] } });
      },
    }, scope, current, delivery);
  }

  return {
    planReleases, targetsOf, gitRepos, releasePatch, targetNotes, askRelease, startReleaseTask,
    releaseScopeTask, openReleaseInput, answerReleaseProposal, proposeReleaseTargets, inspectTargets,
  };
}
