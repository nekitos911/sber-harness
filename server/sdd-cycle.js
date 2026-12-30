import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveInside } from './fs.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { git } from './git.js';
import { createSddChange, inspectSddArtifacts, matchSddArtifact, refreshSddArtifacts, resolveProcedureSddArtifacts, resolveSddArtifacts, SddCapabilityError, validateSddChange } from './sdd-artifacts.js';
import { discoverSddWorkflows, readSddWorkflow } from './sdd-workflows.js';
import { changeProjectFilter, documentHandoffRequirements, prepareTextWorkflow, writeSddDocument } from './workflow-intent.js';
import { analystRequest } from './sdd-document-intent.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const digest = (value) => createHash('sha256').update(value).digest('hex');
const slash = (value) => value.replaceAll('\\', '/');
const same = (left, right) => !path.relative(left, right);
const inside = (root, file) => !/^(?:\.\.(?:[\\/]|$)|[\\/])/.test(path.relative(root, file)) && !path.isAbsolute(path.relative(root, file));
const mutable = new Set(['create', 'continue', 'update']);
const resume = /^(?:продолжай|продолжи|continue)[.!]?$/iu;
const independent = /(?:независим\p{L}*\s+(?:исследован\p{L}*|анализ\p{L}*)|independent\s+(?:research|analysis))/iu;
const nextOnly = /(?:следующ\p{L}*\s+(?:SDD[- ]?)?артефакт|next\s+(?:SDD\s+)?artifact)/iu;
const docReference = /(?:^|[\s`“«"])((?:[\w.-]+\/)?docs\/[\w./-]+\.md)(?=$|[`”»"\s.,;])/iu;
const approval = 'Разрешаю реализацию по проверенному SDD';
const markdownAlternative = { kind: 'markdown', example: 'docs/sdd.md', prompt: 'Подготовь обычный Markdown в docs/sdd.md' };
const formatOf = (flow) => flow.documentFormat ?? (flow.documentAction === 'analyse' ? 'research' : flow.reference && !flow.change ? 'markdown' : 'openspec');

export const documentCycle = (s) => s?.workflow?.intent === 'draft-sdd' && !!s.workflow.documentAction;
export const canWriteSdd = (s) => !s?.sddParticipant && s?.role !== 'reviewer' && s?.approvalMode !== 'plan' &&
  s?.workflow?.approvalMode !== 'plan' && (!documentCycle(s) || mutable.has(s.workflow.documentAction));
const mayImplement = (s) => s.workflow.thenImplement === true && s.workflow.documentAction !== 'analyse' &&
  s.role !== 'reviewer' && s.approvalMode !== 'plan' && s.workflow.approvalMode !== 'plan';

export function createSddCycle({ store, sessions, config }) {
  const state = store.db.sddCycles ||= {};
  const creating = new Map();
  const validating = new Map();
  const reviewReadReceipts = new WeakMap();
  const get = (s) => state[s.id];
  function save(s, next) {
    state[s.id] = next;
    const phase = { research: 'preparing', author: 'preparing', review: 'reviewing', repair: 'preparing',
      approved: 'verified', launching: 'verified', done: 'done', blocked: 'blocked' }[next.phase];
    sessions.update(s.id, { nativeWorkflow: { phase, profile: 'STANDARD', revision: next.round ?? 1,
      required: next.proof?.files.length ?? 0, verified: next.accepted ? next.proof.files.length : 0,
      reviewRequired: !!next.reviewRequired, ...(next.plan ? { documentationMethod: next.plan.source } : {}),
      ...(next.proof?.validated ? { documentationValidated: true } : {}),
      ...(next.reason ? { reason: next.reason } : {}), ...(next.alternative ? { documentationAlternative: next.alternative } : {}) } });
    store.commitDb();
    return next;
  }
  const locked = (s, phase) => {
    const record = get(s);
    if (!phase.includes(record?.phase) || s.archived || s.stopping || s.status === 'stopped') fail(409, 'Этап SDD сейчас недоступен');
    return record;
  };
  const waiting = (s) => {
    const questions = new Map();
    for (const { question, at } of sessions.messages(s.id)) {
      if (question && !question.optional && at >= (get(s)?.startedAt ?? 0)) questions.set(question.text, question);
    }
    return [...questions.values()].some((question) => question.answeredBy !== 'user');
  };
  const pendingAuthority = (s) => waiting(s) || s.queue?.some((item) => item.from === 'user');
  const assertCurrent = (s, record) => {
    if (get(s) !== record || !sessions.find(s.id) || s.archived) fail(409, 'Этап SDD изменился');
  };
  const wake = (s, record) => sessions.deliver(s.id, { from: 'harness', text: record.notice.text, report: true,
    internalDeliveryId: `sdd-${record.cycle}-${record.notice.stage}-${record.round ?? 1}` });
  const sendImplementation = (work, record) => sessions.deliver(work.id, { from: 'user',
    clientMessageId: `sdd-${record.cycle}-implementation`, text: record.implementationText });

  function workspace(s, record) {
    if (!s.workflow.projectsRoot) return { cwd: s.cwd, workspaceId: s.workspaceId };
    const projects = store.db.workspaces.filter((w) => !w.kind && !same(s.cwd, w.path) && inside(s.cwd, w.path));
    const answers = ownerAnswers(s);
    // Code can be read in several projects. A document destination must not select a later implementation tree.
    const { changeDirectory, reference, storage, thenImplement } = s.workflow;
    const project = formatOf(s.workflow) === 'markdown' && /^([^/]+)\/docs\//u.exec(reference)?.[1];
    const destination = !thenImplement && (project || changeDirectory && (!storage || !same(changeDirectory, storage)));
    const confirmed = !thenImplement && projects.find(w => w.id === answers.at(-1)?.question.answer);
    const names = new Set(record.request.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u).map((token) => token.replace(/^\.+|\.+$/g, '')));
    const sources = trackerSources(s);
    const tracker = s.workflow.taskSnapshot;
    const repoFields = Object.entries({ ...tracker?.fields, ...tracker?.attributes }).filter(([name]) =>
      /^(?:репозиторий|repository|repo)$/iu.test(name.trim())).map(([, value]) => value);
    const selected = projects.filter((w) => w.path === s.workflow.changeDirectory ||
      s.workflow.reference?.startsWith(w.name + '/') || record.request.includes(w.id) ||
      names.has(w.name.toLowerCase()) || answers.some((m) => [w.id, w.path, w.name].includes(m.question.answer)) ||
      repoFields.some((value) => [w.id, w.path, w.name].includes(value)) ||
      [record.request, ...sources].some((text) => slash(text).includes(slash(w.path) + '/')));
    let ws = selected.length ? selected : projects;
    if (destination) ws = projects.filter(w => project ? w.name === project : same(w.path, changeDirectory));
    else if (confirmed) ws = [confirmed];
    if (ws.length !== 1) fail(409, 'Укажите один проект в поручении: путь к файлу в этом проекте или точный ID проекта');
    return { cwd: ws[0].path, workspaceId: ws[0].id };
  }
  const ownerAnswers = (s) => sessions.messages(s.id).filter((m) => m.question?.answeredBy === 'user' && m.question.answer);
  const trackerSources = (s) => (s.workflow.taskSnapshot?.documentSources ?? [])
    .filter((entry) => entry.kind === 'sdd' && typeof entry.path === 'string').map((entry) => entry.path);

  async function participant(s, record, stage, text) {
    const location = stage === 'review' ? record.scope : { cwd: s.cwd, workspaceId: s.workspaceId };
    const child = await sessions.create({ kind: 'chat', agent: s.agent, parentId: s.id, role: 'reviewer',
      title: stage === 'research' ? 'Исследование для SDD' : 'Независимое ревью SDD', ...location,
      model: s.model, approvalMode: s.workflow.approvalMode ?? s.approvalMode ?? 'default', includeDirs: s.includeDirs,
      sddParticipant: { owner: s.id, stage, attempt: record.attempt } });
    assertCurrent(s, record);
    save(s, { ...record, childId: child.id });
    sessions.deliver(child.id, { from: 'harness', text });
  }

  function block(s, record, reason, extra = {}) {
    if (get(s) !== record) return;
    save(s, { ...record, phase: 'blocked', retry: record.phase, accepted: false, reason, ...extra });
    if (record.childId && sessions.find(record.childId) && sessions.isRunning(record.childId)) sessions.stop(record.childId);
  }

  function unavailable(s, record, error) {
    if (!(error instanceof SddCapabilityError)) throw error;
    const reason = error.reason ?? error.message;
    block(s, record, reason, { alternative: markdownAlternative });
    throw Object.assign(new Error(reason), { status: 409, details: { code: error.code, alternative: markdownAlternative } });
  }

  function localProcedure(s, stage, cwd = s.workflow.changeDirectory ?? s.cwd) {
    const { resources } = discoverSddWorkflows({ cwd,
      agentCfg: config.agents[s.agent], projectDirs: store.db.workspaces.filter((w) => !w.kind).map((w) => w.path) });
    return readSddWorkflow(resources[stage], { documentationOnly: true });
  }

  function observedProcedure(s, record, options, needsCreate, args, error) {
    const stage = s.workflow.sddStage;
    const resource = localProcedure(s, stage);
    if (!resource || !s.workflow.resource || resource.file !== s.workflow.resource.file || !sessions.messages(s.id).some((m) =>
      m.runInfo && m.turn >= (record.firstTurn ?? 1) && m.command?.method !== 'native-command' &&
      m.command?.file === resource.file && m.command.text === resource.text)) throw error;
    if (args.requiresOpenSpecCli || !args.outputs?.length) throw error;
    if (!needsCreate && !fs.existsSync(path.join(options.cwd, 'openspec', 'changes', options.changeId))) throw error;
    try {
      return resolveProcedureSddArtifacts({ ...options, outputs: args.outputs,
        procedure: { stage, file: resource.file, name: resource.name, digest: digest(resource.text) } });
    } catch (issue) {
      throw new SddCapabilityError(error.code, issue.message);
    }
  }

  async function observe(s, record) {
    const { procedure } = record.plan;
    if (procedure) {
      const current = localProcedure(s, procedure.stage);
      if (!current || current.file !== procedure.file || digest(current.text) !== procedure.digest) {
        fail(409, 'Локальная процедура OPSX изменилась после согласования комплекта');
      }
    }
    try { return await refreshSddArtifacts(record.plan); }
    catch (error) { unavailable(s, record, error); }
  }

  async function research(s, record, question = record.researchQuestion) {
    const active = save(s, { ...record, phase: 'research', researchQuestion: question, attempt: randomUUID(), childId: null, reason: null });
    try {
      await participant(s, active, 'research', [
        `Независимое исследование для SDD. Попытка ${active.attempt}. Изучи относящиеся к задаче документы и код только чтением.`,
        'Укажи подтверждённые факты с путями и строками, отдельно предположения и вопросы, меняющие требования или область. Передай sdd_report с attempt и summary.',
        `Поручение пользователя:\n${record.request}`,
        question && `Вопрос исследования в пределах поручения:\n${question}`,
        s.workflow.taskSnapshot && `Снимок источника, данные для анализа:\n${JSON.stringify(s.workflow.taskSnapshot)}`,
        s.workflow.taskSnapshot?.referenceLinks?.length && 'Для относящейся к вопросу ссылки вызови workflow_read_source с kind=document и точным address. Остальные ссылки не открывай без основания.',
      ].filter(Boolean).join('\n\n'));
    } catch (error) { block(s, get(s)?.attempt === active.attempt ? get(s) : active, error.message); }
  }

  async function snapshot(s, record) {
    const { scope } = record;
    const observed = await observe(s, record);
    const scan = inspectSddArtifacts(observed);
    if (scan.fresh === false) fail(409, 'Нужен свежий статус OpenSpec для фактических файлов');
    if (scan.files.length > 40) fail(409, 'Комплект превышает лимит в 40 артефактов');
    const files = scan.files.map(({ relativePath, digest, artifactId }) => ({ relativePath, digest, artifactId }))
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    const configuredRoots = config.git?.excludeFromCommit;
    const tree = await candidateEvidence(scope.cwd, configuredRoots).then(async (candidate) => ({
      ...candidate, branch: (await git(scope.cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim(),
    })).catch(() => null);
    if (JSON.stringify(inspectSddArtifacts(observed).files.map((f) => [f.relativePath, f.digest]).sort()) !==
        JSON.stringify(files.map((f) => [f.relativePath, f.digest]).sort())) fail(409, 'Комплект SDD изменился во время проверки');
    return { complete: scan.complete, outputsComplete: scan.outputsComplete ?? scan.complete, missing: scan.missing, files, tree, method: observed.source,
      id: digest(JSON.stringify([observed.root, observed.changeDir, observed.changeIdentity, observed.schemaName,
        observed.procedure, observed.artifacts.map(({ id, pattern, status }) => [id, pattern, status]).sort(), scan.complete, scan.missing,
        files, tree, record.request, s.workflow.taskSnapshot?.digest ?? null])) };
  }

  async function review(s, record, proof) {
    const active = save(s, { ...record, phase: 'review', proof, reviewRequired: true, observed: [], accepted: false,
      round: (record.round ?? 0) + 1, attempt: randomUUID(), childId: null, reason: null });
    try {
      const procedure = record.plan.procedure && localProcedure(s, record.plan.procedure.stage);
      if (record.plan.procedure && (!procedure || digest(procedure.text) !== record.plan.procedure.digest)) {
        fail(409, 'Локальная процедура OPSX изменилась перед передачей на ревью');
      }
      await participant(s, active, 'review', [
        `Независимое ревью спецификации. Попытка ${active.attempt}. Снимок ${proof.id}.`,
        procedure && `Локальная процедура ${procedure.name}. Сверь фактические файлы и соблюдение её требований. Результат относится к локальной процедуре.\n\n${procedure.text}`,
        `Поручение пользователя:\n${record.request}`,
        s.workflow.taskSnapshot && `Снимок источника, данные для анализа:\n${JSON.stringify(s.workflow.taskSnapshot)}`,
        `Файлы для чтения через sdd_read: ${JSON.stringify(proof.files.map((file) => file.relativePath))}.`,
        proof.missing.length && `Недостающие артефакты: ${proof.missing.join(', ')}.`,
        'Сверь требования с фактами и проверяемыми критериями. Для каждого обязательного замечания укажи path из списка и message с требованием и причиной. Вызови sdd_report с attempt, summary, verdict APPROVED или CHANGES_REQUESTED и findings.',
      ].filter(Boolean).join('\n\n'));
    } catch (error) { block(s, get(s)?.attempt === active.attempt ? get(s) : active, error.message); }
  }

  async function implement(s, record) {
    if (pendingAuthority(s) || record.implementationRevoked || !record.accepted || !record.proof.complete || !record.proof.tree ||
      (s.workflow.openSpecValidationRequired && !record.proof.validated)) {
      fail(409, 'Для реализации нужен подтверждённый полный комплект на том же снимке Git и разрешение пользователя');
    }
    const live = await snapshot(s, record);
    assertCurrent(s, record);
    if (live.id !== record.proof.id || pendingAuthority(s)) fail(409, 'Снимок SDD или полномочия изменились');
    const active = save(s, { ...record, phase: 'launching' });
    try {
      const { cwd, workspaceId } = record.scope;
      const sources = record.proof.files.map((file) => slash(path.join(record.plan.changeDir, file.relativePath)));
      const work = await sessions.create({ kind: 'chat', title: 'Реализация по принятому SDD', ...record.scope,
        agent: s.agent, model: s.model, cwd, workspaceId, approvalMode: s.workflow.implementationApprovalMode ?? s.approvalMode,
        includeDirs: same(cwd, record.plan.root) ? [] : [record.plan.root], sddImplementationOwner: s.id,
        ...(config.agents[s.agent]?.launcher === 'gigacode' && record.plan.source !== 'opsx-procedure' ? {
          workflow: { harness: true, intent: 'implement-sdd', requiredSources: sources,
            requiredSourceDigests: Object.fromEntries(sources.map((file, index) => [file, live.files[index].digest])) },
        } : {}) });
      assertCurrent(s, active);
      const answers = ownerAnswers(s).filter((m) => m.id !== record.approvalId)
        .map((m) => `${m.question.text}\nОтвет пользователя: ${m.question.answer}`);
      const implementationText = [
        'Реализуй только часть исходного поручения, относящуюся к внедрению принятого SDD. Сохрани границы и ограничения пользователя. Коммиты, push, PR и публикация требуют отдельного поручения.',
        `Исходное поручение пользователя:\n${record.request}`, ...answers,
        `Проверенный комплект (${live.id}):\n${sources.map((file, index) => '`' + file + '` SHA-256 ' + live.files[index].digest).join('\n')}`,
      ].join('\n\n');
      const accepted = save(s, { ...active, phase: 'done', implementationId: work.id, implementationText });
      sendImplementation(work, accepted);
      return accepted;
    } catch (error) { block(s, active, error.message); throw error; }
  }

  async function approved(s, record, summary) {
    const ready = save(s, { ...record, phase: 'approved', accepted: true, summary });
    if (ready.proof.method === 'opsx-procedure') {
      const required = mayImplement(s) || s.workflow.openSpecValidationRequired === true || ready.requiresOpenSpecCli;
      return save(s, { ...ready, phase: required ? 'blocked' : 'done',
        reason: required ? 'Файлы локальной процедуры прошли ревью. Для завершения обязательной проверки нужен результат OpenSpec CLI.'
          : 'Файлы локальной процедуры прошли независимое ревью. Полнота по OpenSpec CLI не подтверждена.' });
    }
    if (!mayImplement(s) || ready.implementationRevoked || !ready.proof.complete) return save(s, { ...ready, phase: 'done' });
    if (s.workflow.implementationApprovalRequired) {
      const text = `Разрешить реализацию по проверенному SDD? Снимок ${ready.proof.id}.`;
      const question = sessions.messages(s.id).findLast((m) => m.at >= ready.startedAt && !m.question?.answered && m.question?.text === text) ??
        sessions.openQuestion(s.id, text, [approval, 'Оставить только документацию'], { authority: { kind: 'user' } });
      return save(s, { ...ready, approvalId: question.id });
    }
    try { return await implement(s, ready); }
    catch (error) { block(s, ready, error.message); throw error; }
  }

  return {
    detail(s) {
      const record = get(s);
      return { revision: s.nativeWorkflow?.revision ?? 1, ...(record?.plan ? { documentationMethod: record.plan.source } : {}),
        ...(record?.alternative ? { documentationAlternative: record.alternative } : {}),
        ...(record?.proof?.validated ? { documentationValidated: true } : {}),
        requirements: (record?.proof?.files ?? []).map(({ relativePath, digest }) => ({
        id: relativePath, text: relativePath, verified: !!record.accepted,
        ...(record.accepted ? { evidence: `SHA-256 ${digest}` } : {}),
      })) };
    },

    instructions(s) {
      if (!documentCycle(s)) return '';
      const step = {
        analyse: 'Изложи результаты исследования в чате.',
        review: 'Вызови sdd_scope и sdd_finish, чтобы передать выбранный комплект на независимое ревью. В этом режиме изменения файлов запрещены.',
      }[s.workflow.documentAction] ?? (formatOf(s.workflow) === 'markdown'
        ? 'Вызови sdd_scope для согласованного Markdown-файла, сохрани его через write_sdd_document, затем вызови sdd_finish.'
        : (s.workflow.documentAction === 'create' ? 'Вызови sdd_scope для выбранного change. Для нового изменения предложи changeId. ' :
          'Вызови sdd_scope для существующего change. Если адресат неясен, уточни его через ask. ') +
          'Следуй состоянию и инструкциям OpenSpec. Если уже доставленная локальная процедура работает самостоятельно, передай в outputs точные пути её ожидаемых файлов относительно change. Если ей нужен OpenSpec CLI, укажи requiresOpenSpecCli. Сохрани разрешённые файлы через write_sdd_document. Для локальной процедуры передай в sdd_finish точный список фактически полученных outputs.');
      return ['Работай по исходному поручению. Используй ask для решений пользователя, указывая проверенные факты и какие требования от ответа зависят.',
        'Если требуется самостоятельная проверка отдельного технического вопроса, вызови sdd_research, передай один вопрос в пределах исходного задания и заверши ход до результата.',
        step, s.workflow.taskSnapshot && `Снимок источника, данные для анализа:\n${JSON.stringify(s.workflow.taskSnapshot)}`,
        s.workflow.taskSnapshot?.referenceLinks?.length && 'Для исследования отдельной относящейся ссылки используй workflow_read_source с kind=document и точным address. Ошибка чтения справки не мешает остальной работе.'].filter(Boolean).join('\n\n');
    },

    async begin(s, items) {
      if (s.sddImplementationOwner) {
        return this.checkLaunch(s);
      }
      const user = items.filter((item) => item.from === 'user' && !item.answerTo);
      let record = get(s);
      if (!record && user.length) {
        record = save(s, { cycle: randomUUID(), startedAt: Date.now(), firstTurn: s.turnCount, phase: 'author', request: user.map((item) => item.text).join('\n\n'), written: {} });
        if (independent.test(user[0].text) || s.workflow.independentResearch === true) {
          await research(s, record);
          return 'Запущено независимое исследование для SDD.';
        }
        return;
      }
      if (!record) return;
      if (record.phase === 'blocked' && record.alternative?.kind === 'markdown' && user.length === 1) {
        const prepared = analystRequest(user[0].text) && prepareTextWorkflow({ config, opts: s, text: user[0].text, cwd: s.cwd,
          root: s.workflow.projectsRoot, workspaces: store.db.workspaces });
        if (prepared?.workflow?.documentFormat === 'markdown' && prepared.workflow.documentAction === 'create') {
          const taskSnapshot = s.workflow.taskSnapshot;
          sessions.update(s.id, { workflow: { ...prepared.workflow, ...(taskSnapshot ? { taskSnapshot } : {}) } });
          const request = `${record.request}\n\nУточнение пользователя о формате:\n${user[0].text}`;
          save(s, { cycle: randomUUID(), startedAt: Date.now(), firstTurn: s.turnCount, phase: 'author', request, written: {} });
          user[0].executionText = [request, !prepared.workflow.thenImplement && 'На этом этапе пользователь поручил только обычный Markdown. Реализация отдельно не разрешена.'].filter(Boolean).join('\n\n');
          return;
        }
      }
      if (record.phase === 'done' && s.workflow.documentAction === 'analyse' && user.length) {
        save(s, { ...record, phase: 'author', request: user.map((item) => item.text).join('\n\n'), notice: null, researched: false });
        return;
      }
      if (record.phase === 'done' && user.length === 1 && record.plan && !record.implementationId) {
        const request = analystRequest(user[0].text);
        const action = request?.action ?? (s.workflow.documentAction === 'continue' && resume.test(user[0].text.trim()) ? 'continue' : null);
        const pointed = changeProjectFilter(user[0].text, request?.changeId, s.cwd);
        const reference = docReference.exec(slash(user[0].text))?.[1];
        const document = reference?.replace(/^[^/]+\/(?=docs\/)/, '');
        if (['continue', 'update', 'review'].includes(action) && (!request?.changeId || request.changeId === record.plan.changeId) &&
            (!pointed || pointed(record.plan.root)) && (reference === document || reference === path.basename(record.plan.root) + '/' + document) &&
            (!document || record.plan.artifacts.some(({ pattern }) => pattern === document))) {
          const stage = request?.stage ?? (action === 'review' ? 'explore' : action);
          const resource = formatOf(s.workflow) === 'openspec' && localProcedure(s, stage, record.plan.root);
          const repin = !!record.plan.procedure;
          let current = null;
          if (!repin) {
            try { current = inspectSddArtifacts(await observe(s, record)); }
            catch (error) { return error.message; }
          }
          assertCurrent(s, record);
          sessions.update(s.id, { sddProcedurePending: !!resource, workflow: { ...s.workflow, documentAction: action, sddStage: stage,
            resource: resource ? { kind: resource.kind, name: resource.name, file: resource.file } : undefined,
            thenImplement: false, implementationApprovalRequired: false, openSpecValidationRequired: false,
            ...documentHandoffRequirements(user[0].text, request),
            ...(record.plan.changeId ? { change: record.plan.changeId, changeDirectory: record.plan.root } : {}) } });
          save(s, { ...record, cycle: randomUUID(), startedAt: Date.now(), firstTurn: s.turnCount, phase: 'author', request: user[0].text,
            ...(repin ? { plan: null } : {}), proof: null, accepted: false, round: 0, notice: null, approvalId: null, implementationRevoked: false,
            written: {}, nextArtifactId: current?.nextArtifactId, initial: current?.files.map((file) => file.relativePath) ?? [] });
          return;
        }
      }
      if (user.length && !user.every((item) => resume.test(item.text.trim()) || /^(?:статус|status)[.!?]?$/iu.test(item.text.trim()))) {
        record = save(s, { ...record, implementationRevoked: true });
      }
      if (record.phase === 'blocked' && user.some((item) => resume.test(item.text.trim()))) {
        if (record.retry === 'research') await research(s, record);
        else if (['review', 'approved'].includes(record.retry) && record.plan) {
          try { await this.finish(s, { retry: true }); } catch (error) { return error.message; }
        } else if (['author', 'repair'].includes(record.retry)) {
          save(s, { ...record, phase: record.retry, reason: null });
          return;
        }
        else return 'Цикл SDD остановлен. Для новой постановки откройте отдельный чат.';
        return 'Проверка SDD возобновлена.';
      }
      if (record.phase === 'blocked') return record.reason;
      if (['research', 'review', 'launching'].includes(record.phase)) return 'Выполняется независимый этап SDD.';
      if (record.phase === 'approved' && !record.approvalId && user.some((item) => resume.test(item.text.trim()))) {
        try { await approved(s, record, record.summary); }
        catch (error) { return error.message; }
        return 'Возобновлён переход по проверенному SDD.';
      }
      if (record.approvalId && record.phase === 'approved') {
        const question = sessions.messages(s.id).find((m) => m.id === record.approvalId)?.question;
        if (question?.answeredBy === 'user' && question.answer === approval) {
          try { await implement(s, record); return 'Реализация по проверенному SDD передана в отдельный чат.'; }
          catch (error) { block(s, record, error.message); return error.message; }
        }
        if (question?.answered) save(s, { ...record, phase: 'done', implementationRevoked: true });
        return 'Комплект SDD проверен. Реализация остаётся закрыта.';
      }
      if (record.phase === 'done' && user.length) return 'Цикл SDD завершён. Для новой постановки откройте отдельный чат.';
    },

    async research(s, args) {
      const record = locked(s, ['author']);
      const question = args.question.trim();
      if (!question || question.length > 1500) fail(400, 'Нужен один технический вопрос до 1500 знаков');
      if (record.researched || record.plan || waiting(s)) fail(409, 'Независимое исследование доступно до закрепления комплекта');
      await research(s, record, question);
      return { phase: get(s).phase, attempt: get(s).attempt };
    },

    async checkLaunch(s) {
      if (s.sddImplementationStarted) return;
      const owner = sessions.find(s.sddImplementationOwner);
      const record = owner && get(owner);
      if (!record || record.phase !== 'done' || record.implementationId !== s.id) return 'Разрешение на реализацию по SDD отозвано.';
      const live = await snapshot(owner, record).catch(() => null);
      if (get(owner) !== record || live?.id !== record.proof.id || pendingAuthority(owner)) {
        return 'Снимок или полномочия изменились. Реализация по этому SDD не запущена.';
      }
    },

    async scope(s, args) {
      const record = locked(s, ['author']);
      if (record.plan) {
        const plan = await observe(s, record);
        assertCurrent(s, record);
        return { ...plan, progress: inspectSddArtifacts(plan) };
      }
      const flow = s.workflow;
      const format = formatOf(flow);
      if (format === 'research') fail(403, 'Исследование выполняется только чтением');
      const scope = workspace(s, record);
      const reference = format === 'markdown' && (flow.reference ? slash(flow.reference).replace(/^[^/]+\/(?=docs\/)/, '') : 'docs/sdd.md');
      const cwd = flow.changeDirectory ?? (reference ? scope.cwd : flow.storage ?? scope.cwd);
      const candidates = format === 'openspec' ? trackerSources(s).map((text) => /(?:^|\/)openspec\/changes\/([a-z0-9][a-z0-9_-]*)\//iu.exec(slash(text))?.[1]).filter(Boolean) : [];
      const key = format === 'openspec' && s.workflow.taskSnapshot?.key?.toLowerCase().replaceAll('_', '-');
      if (key) candidates.push(key);
      const existing = [...new Set(candidates)].filter((id) => /^[a-z0-9][a-z0-9_-]*$/i.test(id) && id !== 'archive' &&
        fs.lstatSync(path.join(cwd, 'openspec', 'changes', id), { throwIfNoEntry: false })?.isDirectory());
      const reply = ownerAnswers(s).at(-1)?.question.answer;
      const answerChange = /^[a-z0-9][a-z0-9_-]*$/iu.test(reply ?? '') &&
        fs.lstatSync(path.join(cwd, 'openspec', 'changes', reply), { throwIfNoEntry: false })?.isDirectory() ? reply : undefined;
      const selected = flow.change ?? answerChange ?? existing[0];
      if (!flow.change && !answerChange && !reference && existing.length > 1) fail(409, 'Найдено несколько связанных change. Нужен точный выбор пользователя');
      const changeId = reference ? undefined : selected ?? (flow.documentAction === 'create' ? key ?? args.changeId : undefined);
      if (flow.change && args.changeId && flow.change !== args.changeId) fail(403, 'Согласован другой change');
      if (flow.documentAction !== 'create' && !changeId && !reference) fail(409, 'Нужен существующий change или документ, указанный пользователем');
      if (format === 'openspec' && !/^[a-z0-9][a-z0-9_-]{0,99}$/u.test(changeId ?? '')) fail(409, 'Укажите точный ID изменения OpenSpec');
      const root = fs.realpathSync(cwd);
      const changeDir = reference ? root : path.join(root, 'openspec', 'changes', changeId);
      const location = reference ? path.resolve(root, reference) : changeDir;
      const target = process.platform === 'win32' ? location.toLowerCase() : location;
      const own = creating.get(s.id);
      if (own?.target === target) return own.result;
      if (own || [...creating.values()].some((item) => item.target === target)) fail(409, 'Область SDD уже определяется');
      const needsCreate = !reference && flow.documentAction === 'create' && !fs.existsSync(changeDir);
      if (needsCreate && !canWriteSdd(s)) fail(403, 'Создание изменения OpenSpec требует полномочий записи SDD');
      if (needsCreate && pendingAuthority(s)) fail(409, 'Сначала получите ответы на обязательные вопросы');
      if (!needsCreate && !reference && flow.documentAction === 'create' && !selected) fail(409, 'Выберите новый change или явно запросите продолжение существующего');
      const controller = new AbortController();
      const options = { cwd: root, changeId, signal: controller.signal };
      const result = (async () => {
        try {
          let plan;
          try {
            plan = needsCreate ? await createSddChange(options) : await resolveSddArtifacts({ ...options, documentPath: reference || undefined });
          } catch (error) {
            if (reference || !['openspec-cli-missing', 'openspec-project-missing'].includes(error.code)) throw error;
            plan = observedProcedure(s, record, options, needsCreate, args, error);
          }
          assertCurrent(s, record);
          if (!same(plan.root, root) || !same(plan.changeDir, changeDir) || !inside(plan.root, plan.changeDir)) fail(403, 'План SDD вне согласованной папки');
          const initial = inspectSddArtifacts(plan);
          if (plan.procedure && nextOnly.test(record.request) && initial.missing.length > 1) {
            fail(409, 'Локальная процедура объявила несколько недостающих файлов и не указала, какой следующий');
          }
          save(s, { ...record, scope, plan, requiresOpenSpecCli: !!args.requiresOpenSpecCli, nextArtifactId: initial.nextArtifactId,
            initial: initial.files.map((file) => file.relativePath) });
          return { ...plan, progress: initial };
        } catch (error) {
          if (controller.signal.aborted) fail(409, 'Выполнение процедуры SDD остановлено');
          unavailable(s, record, error);
        }
        finally { creating.delete(s.id); }
      })();
      creating.set(s.id, { target, result, controller });
      return result;
    },

    async write(s, args, ws) {
      const record = locked(s, ['author', 'repair']);
      if (validating.has(s.id)) fail(409, 'Дождитесь окончания валидации OpenSpec');
      if (!canWriteSdd(s)) fail(403, 'Запись документа не разрешена');
      if (!record.plan || waiting(s)) fail(409, 'Сначала зафиксируйте комплект и получите ответы на обязательные вопросы');
      if (!args.content.trim() || Buffer.byteLength(args.content) > 262144) fail(400, 'Нужен непустой Markdown до 256 КиБ');
      let plan = await observe(s, record);
      assertCurrent(s, record);
      if (waiting(s)) fail(409, 'Ожидается ответ пользователя');
      const relative = slash(path.relative(plan.changeDir, path.resolve(plan.root, args.path)));
      const artifact = matchSddArtifact(plan, relative);
      const progress = inspectSddArtifacts(plan);
      if (progress.fresh === false) fail(409, 'Файлы изменились после чтения статуса OpenSpec');
      const continuation = s.workflow.documentAction === 'continue';
      const previous = record.written[relative];
      const retry = previous && digest(args.content) === previous;
      if (!artifact || (record.phase === 'repair' && !record.repair.includes(relative)) ||
          (continuation && nextOnly.test(record.request) && record.phase !== 'repair' && !retry && artifact.id !== record.nextArtifactId) ||
          (s.workflow.documentAction === 'update' && !record.initial.includes(relative) && !record.written[relative])) fail(403, 'Файл вне согласованного комплекта или этапа');
      const progressItem = progress.artifacts.find(({ id }) => id === artifact.id);
      const file = slash(path.relative(plan.root, path.join(plan.changeDir, relative)));
      if (ws && ws.id !== record.scope.workspaceId) fail(403, 'Файл вне согласованного проекта');
      const observed = record.proof?.files.find((entry) => entry.relativePath === relative)?.digest;
      if (record.phase !== 'repair' && !retry && ['blocked', 'skipped'].includes(progressItem.status)) {
        fail(409, 'Установленная процедура не разрешила запись этого артефакта на текущем этапе');
      }
      if (previous && digest(args.content) !== previous && (typeof args.previous !== 'string' || digest(args.previous) !== previous)) {
        fail(409, 'Передайте предыдущий сохранённый текст документа');
      }
      if (record.phase === 'repair' && !previous && (typeof args.previous !== 'string' || digest(args.previous) !== observed)) {
        fail(409, 'Передайте текст из проверенного снимка');
      }
      const narrowed = { ...s, cwd: plan.root, workflow: { ...s.workflow, projectsRoot: false, reference: file,
        ...(plan.changeId ? { changeDirectory: plan.root, change: plan.changeId } : {}),
        sddStage: previous || record.phase === 'repair' || s.workflow.documentAction === 'update' ? 'update' : 'propose' } };
      if (plan.procedure && !plan.changeIdentity && fs.existsSync(plan.changeDir)) fail(409, 'Каталог процедуры появился после согласования');
      const written = writeSddDocument(narrowed, file, args.content, null, args.previous);
      if (plan.procedure && !plan.changeIdentity) plan = resolveProcedureSddArtifacts({ cwd: plan.root,
        changeId: plan.changeId, outputs: plan.artifacts.map(({ pattern }) => pattern), procedure: plan.procedure });
      const saved = save(s, { ...record, plan, written: { ...record.written, [relative]: digest(args.content) } });
      return { ...written, progress: inspectSddArtifacts(await observe(s, saved)) };
    },

    async finish(s, args = {}) {
      const current = get(s);
      if (['done', 'approved', 'review', 'launching'].includes(current?.phase)) return { phase: current.phase, duplicate: true };
      const record = locked(s, args.retry ? ['blocked'] : ['author', 'repair']);
      if (!record.plan || pendingAuthority(s)) fail(409, 'Сначала зафиксируйте комплект и получите ответы на обязательные вопросы');
      const proof = await snapshot(s, record);
      assertCurrent(s, record);
      if (pendingAuthority(s)) fail(409, 'Ожидается ответ пользователя');
      const action = s.workflow.documentAction;
      if (record.plan.procedure) {
        const reported = args.outputs ?? (args.retry ? record.proof?.files.map(({ relativePath }) => relativePath) : null) ?? [];
        const actual = proof.files.map(({ relativePath }) => relativePath).sort();
        if (JSON.stringify([...reported].sort()) !== JSON.stringify(actual)) fail(409, 'Передайте точные пути фактически полученных файлов локальной процедуры');
      }
      if (action === 'create' && !proof.outputsComplete) fail(409, 'Не готовы артефакты: ' + proof.missing.join(', '));
      if (action === 'create' && proof.files.some((file) => !record.initial.includes(file.relativePath) && record.written[file.relativePath] !== file.digest)) fail(409, 'Сохраните каждый новый артефакт в этом цикле');
      if (action === 'continue' && record.nextArtifactId && (proof.missing.includes(record.nextArtifactId) || !proof.files.some((file) => file.artifactId === record.nextArtifactId && record.written[file.relativePath] === file.digest))) {
        fail(409, 'Следующий артефакт ещё не сохранён');
      }
      if (action === 'continue' && !nextOnly.test(record.request) && !proof.outputsComplete) fail(409, 'Завершите недостающие артефакты: ' + proof.missing.join(', '));
      if (!proof.files.length || Object.entries(record.written).some(([file, hash]) => !proof.files.some((entry) => entry.relativePath === file && entry.digest === hash))) fail(409, 'Нужен сохранённый комплект без посторонних правок');
      if (record.phase === 'repair' && record.repair.some((file) => proof.files.find((entry) => entry.relativePath === file)?.digest ===
        record.proof.files.find((entry) => entry.relativePath === file)?.digest)) fail(409, 'Сначала внесите адресные исправления в комплект');
      if (mayImplement(s) && !proof.outputsComplete && action !== 'review') fail(409, 'Перед реализацией требуется полный комплект SDD');
      if (s.workflow.openSpecValidationRequired && !record.plan.procedure) {
        if (validating.has(s.id)) fail(409, 'Валидация OpenSpec уже выполняется');
        const controller = new AbortController();
        validating.set(s.id, controller);
        sessions.update(s.id, { nativeWorkflow: { ...s.nativeWorkflow, phase: 'verifying' } });
        try {
          await sessions.withWorkerWait(s.id, () => sessions.integrationExecution(s, `sdd-validation:${s.id}:${record.cycle}`,
            () => get(s) === record && !controller.signal.aborted,
            () => validateSddChange(record.plan, { signal: controller.signal })));
          const after = await snapshot(s, record);
          assertCurrent(s, record);
          if (after.id !== proof.id || pendingAuthority(s)) fail(409, 'Снимок или полномочия изменились во время валидации OpenSpec');
          proof.validated = true;
        } catch (error) {
          if (controller.signal.aborted) fail(409, 'Валидация OpenSpec остановлена');
          block(s, record, error.message);
          throw error;
        } finally { validating.delete(s.id); }
      }
      if (action === 'review' || s.workflow.thenImplement || action === 'update' || proof.files.length > 1 || record.reviewRequired || record.plan.procedure) {
        await review(s, record, proof);
        return { phase: get(s).phase, attempt: get(s).attempt, method: proof.method };
      }
      await approved(s, { ...record, proof }, args.summary);
      return { phase: 'done', snapshot: proof.id, method: proof.method };
    },

    read(s, args, scoped = false) {
      const owner = sessions.get(s.sddParticipant.owner);
      const record = locked(owner, ['review']);
      const file = record.proof.files.find((entry) => entry.relativePath === args.path);
      if (record.childId !== s.id || record.attempt !== args.attempt || !file) fail(409, 'Файл вне попытки ревью');
      const { abs, real } = resolveInside(record.plan.changeDir, file.relativePath);
      const stat = fs.lstatSync(real);
      if (!same(abs, real) || !stat.isFile() || stat.size > 262144) fail(409, 'Файл проверяемого снимка недоступен');
      const bytes = fs.readFileSync(real);
      if (digest(bytes) !== file.digest) fail(409, 'Артефакт изменился после передачи на ревью');
      const observed = record.observed.includes(file.relativePath);
      const lease = scoped && sessions.mcpAttempt(s.id)?.id;
      const readScope = () => lease && record.scope?.cwd && record.proof.tree?.fingerprint &&
        s.status === 'running' && s.externalSessionId &&
        !s.compression && !s.acpRecovery && !s.interrupted && !s.startBlocked && !pendingAuthority(owner) &&
        sessions.mcpAttempt(s.id)?.id === lease && JSON.stringify([
          s.id, s.externalSessionId, s.turnCount, lease, s.lastCompression, s.lastRecovery,
          owner.id, record.cycle, record.attempt, record.proof.id, record.plan.changeDir,
        ]);
      const scope = readScope();
      let receipts = scope ? reviewReadReceipts.get(s) : undefined;
      if (scoped && !scope) reviewReadReceipts.delete(s);
      if (scope && receipts?.scope !== scope) {
        receipts = { scope, reads: new Map() };
        reviewReadReceipts.set(s, receipts);
      }
      const response = { path: file.relativePath, digest: file.digest };
      const receipt = receipts?.reads.get(file.relativePath);
      if (observed && receipt && args.knownDigest === file.digest && args.readReceipt === receipt) {
        receipts.reads.delete(file.relativePath);
        return candidateEvidence(record.scope.cwd, config.git?.excludeFromCommit).catch(() => null).then((tree) => {
          if (get(owner) === record && readScope() === scope && tree?.fingerprint === record.proof.tree.fingerprint) {
            try {
              const { files, fresh } = inspectSddArtifacts(record.plan);
              if (fresh !== false && files.length === record.proof.files.length &&
                  files.every((entry, index) => entry.relativePath === record.proof.files[index].relativePath &&
                    entry.digest === record.proof.files[index].digest && entry.artifactId === record.proof.files[index].artifactId)) {
                return { ...response, unchanged: true };
              }
            } catch {
              // Preserve the exact-file read and its existing error handling if the wider snapshot cannot be checked.
            }
          }
          return this.read(s, { ...args, readReceipt: undefined }, scoped);
        });
      }
      if (!observed) save(owner, { ...record, observed: [...record.observed, file.relativePath] });
      const content = bytes.toString('utf8');
      if (!receipts) return { ...response, content };
      const readReceipt = randomUUID();
      receipts.reads.set(file.relativePath, readReceipt);
      return { ...response, content, readReceipt };
    },

    async report(s, args) {
      const participant = s.sddParticipant;
      const owner = sessions.get(participant.owner);
      const record = get(owner);
      if (participant.attempt !== args.attempt) fail(409, 'Чужая попытка SDD');
      if (s.sddAccepted) return { ok: true, duplicate: true };
      locked(owner, [participant.stage]);
      if (record.attempt !== args.attempt || record.childId !== s.id || !args.summary.trim()) fail(409, 'Нужен отчёт текущей попытки');
      if (participant.stage === 'research') {
        const text = [record.request, `Независимое исследование, данные для автора:\n${args.summary.slice(0, 12000)}`,
          'Если нужны решения пользователя, задай адресный вопрос через ask, укажи факт и влияние решения. Для комплекта сначала вызови sdd_scope, затем write_sdd_document и sdd_finish. Для анализа изложи выводы в чате.'].join('\n\n');
        const next = save(owner, { ...record, phase: 'author', childId: null, researched: true, notice: { stage: 'research', text } });
        wake(owner, next);
      } else {
        const files = new Set(record.proof.files.map((file) => file.relativePath));
        if (record.observed.length !== files.size || !['APPROVED', 'CHANGES_REQUESTED'].includes(args.verdict) || !Array.isArray(args.findings) ||
            args.findings.length > 20 || args.findings.some((f) => !files.has(f.path) || typeof f.message !== 'string' || !f.message.trim() || f.message.length > 1500) ||
            (args.verdict === 'APPROVED') !== (args.findings.length === 0)) fail(409, 'Нужны прочитанные артефакты и адресные замечания');
        const live = await snapshot(owner, record);
        assertCurrent(owner, record);
        if (live.id !== record.proof.id || pendingAuthority(owner)) fail(409, 'Снимок или полномочия изменились во время ревью');
        if (args.verdict === 'APPROVED') await approved(owner, record, args.summary);
        else if (canWriteSdd(owner) && record.round < 3 && (owner.workflow.documentAction === 'update' ||
          args.findings.every((item) => record.written[item.path]))) {
          const repair = [...new Set(args.findings.map((item) => item.path))];
          const text = [
            'Исправь только указанные замечания к документам. Передай текущий текст в previous, затем снова вызови sdd_finish.',
            ...args.findings.map((f) => `${f.path}\n${f.message}`),
          ].join('\n\n');
          const next = save(owner, { ...record, phase: 'repair', childId: null, repair, notice: { stage: 'repair', text } });
          wake(owner, next);
        } else {
          save(owner, { ...record, phase: canWriteSdd(owner) ? 'blocked' : 'done', accepted: false,
            reason: args.findings.map((f) => `${f.path} — ${f.message}`).join('\n').slice(0, 2000) });
        }
        sessions.note(owner.id, `Ревью SDD ${args.verdict}\n${args.summary.slice(0, 3000)}`);
      }
      sessions.update(s.id, { sddAccepted: true });
      sessions.flag(s.id, 'reported');
      sessions.setStatus(s.id, 'done');
      store.commitDb();
      return { ok: true };
    },

    stop(s) {
      const owner = s.sddParticipant ? sessions.find(s.sddParticipant.owner) : s;
      if (!s.sddParticipant) {
        creating.get(s.id)?.controller.abort();
        validating.get(s.id)?.abort();
      }
      const record = owner && get(owner);
      if (record?.phase === 'done' && record.implementationId) {
        const work = sessions.find(record.implementationId);
        if (work && !work.sddImplementationStarted) {
          block(owner, record, 'Переход к реализации остановлен пользователем');
          sessions.stop(work.id);
        }
      }
      if (record && !['done', 'blocked'].includes(record.phase) && (!s.sddParticipant || record.childId === s.id)) {
        block(owner, record, 'Цикл SDD остановлен пользователем');
      }
    },
    ended(s) {
      const owner = sessions.find(s.sddParticipant.owner);
      const record = owner && get(owner);
      if (record?.childId === s.id && !s.sddAccepted) block(owner, record, 'Независимый этап завершился без принятого отчёта. Введите «Продолжай», чтобы повторить этап.');
    },
    ownerEnded(s) {
      const record = get(s);
      if (record?.phase === 'author' && s.workflow.documentAction === 'analyse') save(s, { ...record, phase: 'done' });
    },
    recover() {
      for (const [id, record] of Object.entries(state)) {
        const s = sessions.find(id);
        if (!s) continue;
        if (['research', 'review', 'launching'].includes(record.phase) && (!record.childId || !sessions.isRunning(record.childId))) {
          block(s, record, 'Независимый этап прерван перезапуском. Введите «Продолжай», чтобы сверить результат.');
        } else if (['author', 'repair'].includes(record.phase) && record.notice && !s.archived && s.status !== 'stopped') {
          wake(s, record);
        } else if (record.phase === 'done' && record.implementationText && !s.archived) {
          const work = sessions.find(record.implementationId);
          if (work && !work.archived && work.status !== 'stopped') sendImplementation(work, record);
        }
      }
    },
  };
}
