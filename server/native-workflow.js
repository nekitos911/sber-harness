import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { expandHome } from './config.js';
import { baseId } from './models.js';
import { MAX_TEXT, resolveInside } from './fs.js';
import { git, isService, lineStats, resolveCommit, status as gitStatus } from './git.js';
import { applyObservedFindings, applyObservedResolutions, attemptToolMessages, candidateEvidence, inspectChecklist, installedVerificationOutcome, isOpenSpecValidate, makeEvidenceProbe, openVerificationIssues, outcomeOfProbes, rejectedChecklist, unboundNegativeResults, updateVerificationIssues } from './orchestration-evidence.js';
import { documentObservation } from './document-observation.js';
import { redactHistory } from './acp-recovery.js';
import { reviewForChanges, taskIntakeMethod, taskMethod } from './task-method.js';
import { discoverSddWorkflows, readSddWorkflow, startupSkillPage } from './sdd-workflows.js';
import { smartEnabled } from './smart-features.js';
import { createWorkflowSkillDelivery, presentMethod, stageSkillIndex, workflowSkillPhase } from './workflow-skills.js';
import { runCheck, suggestCheck } from './checks.js';
import { TESTS_REQUIRED } from './check-policy.js';
import { locate } from './runner.js';
import { assertGoalResults, coverPlan, explicitGoalConditions, prepareCoverage, workerBrief } from './work-brief.js';
import { gitIdentity } from './work-routing.js';
import { limiter } from './execution-admission.js';
import { assertPlainPaths, isPlainProject, plainChangedPaths, plainFolderEvidence, plainFolderIdentity, verifyPlainResult } from './plain-folder-evidence.js';
import { samePath } from './workspace-paths.js';
import { assertTransferablePaths } from './work-integration.js';
import { checkWorkScope, prepareWorkScope } from './orchestration-plan.js';
import { originalExternalSdd, sddAddresses, simpleWorkQuestion, specPrRequest, workControlIntent } from './workflow-intent.js';
import { inspectSddArtifacts, resolveSddArtifacts, MAX_SDD_FILE_BYTES, MAX_SDD_TOTAL_BYTES } from './sdd-artifacts.js';
import { readPrDocuments, resolveExternalSdd } from './external-sdd.js';
import { externalDelivery } from './sdd-reader.js';
import { resolveSpecPr } from './integrations/spec-pr.js';
import { readIssueSnapshot } from './integrations/tasks.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const sha = (text) => createHash('sha256').update(text).digest('hex');
const conflictPrefix = 'Противоречие между требованиями: ';
const interruptedCheck = 'Исход проверки перед перезапуском неизвестен; требуется сверка';
const reconcileHint = 'Не удалось подтвердить, где прервалась проверка. Сверьте действия в ленте, файлы и внешние операции. После сверки отдельным сообщением уточните, что можно проверить заново.';
const clarificationDigest = (text) => sha(text.trim().replace(/\s+/gu, ' '));

export const nativeWork = (session) => session?.workflow?.harness === true;
export const needsDifferentModel = record => !!(record?.independentModel || record?.change || record?.method?.guidance?.mode === 'sdd');
export const nativeLead = (session) => nativeWork(session) && (!!session.atRoot || session.role === 'coordinator');

export function createNativeWorkflow({ store, sessions, config, mcp, workspaces, taskFor, refreshTask, checkFor, recordCheck, planFor = () => null, planNodeFor = () => null, childrenFor, assertRetryScope, retryReviewDigest }) {
  const runtimeSourceFloor = Date.now();
  const state = store.db.nativeWorkflows ||= {};
  const liveInput = store.db.nativeWorkflowLiveInput ||= {};
  const v = (s) => state[s.id];
  const inputScope = s => JSON.stringify([s.taskId ?? null, s.plan?.attemptId ?? null]);
  const ownLiveItem = item => item.from === 'user' && !item.planUserInput && !item.answerTo &&
    !item.recorded && !item.report && !item.agentMessage;
  const pendingInput = s => Object.values(liveInput[s.id] ?? {}).filter(item =>
    item.scope === inputScope(s) && !v(s)?.liveDecisions?.[item.messageId]);
  const awaitingReceipt = s => store.db.steerInFlight?.[s.id]?.items.some(ownLiveItem);
  const liveCriteriaFor = (s, record) => Object.values(record?.liveCriteria ?? {}).filter(item => item.scope === inputScope(s));
  const liveInputClear = s => !awaitingReceipt(s) && !pendingInput(s).length;
  function assertLiveInput(s) {
    if (awaitingReceipt(s)) fail(409, 'Дождитесь квитанции доставки сообщения текущего хода');
    if (pendingInput(s).length) fail(409, 'Разберите доставленные сообщения через workflow_verify(liveInput: [])');
  }
  const references = (record) => ({
    revision: record.revision,
    ...(record.externalSdd ? { externalSdd: record.externalSdd } : {}),
    ...(record.warning ? { warning: record.warning } : {}),
    ...(record.sourceInventory ? { sources: record.sourceInventory } : {}),
    ...(record.coverage ? { coverage: record.coverage } : {}),
    ...(record.workScope ? { workScope: record.workScope } : {}),
    issues: Object.values(record.issues ?? {}).map(({ key, state, kind, requirementId, revision, attemptId, observation, tool, probe, actual, resolution }) =>
      ({ id: key, state, kind, requirementId, revision, attemptId, observation, tool, ...(actual !== undefined ? { actual } : {}), ...(probe ? { probe } : {}), ...(resolution ? { resolution: resolution.observation } : {}) })),
    ...(record.lastVerification ? { lastVerification: record.lastVerification } : {}),
    ...(record.previousVerification ? { previousVerification: {
      id: record.previousVerification.id, revision: record.previousVerification.revision, items: record.previousVerification.items,
    } } : {}),
    requirements: record.requirements.map((requirement) => {
      const evidence = record.verification?.passed && record.verification.items.find((item) => item.id === requirement.id);
      const priorEvidence = !evidence && record.carried?.[requirement.id];
      return { ...requirement, verified: !!evidence, ...(evidence ? { evidence: evidence.evidence } : {}),
        ...(priorEvidence ? { priorEvidence } : {}) };
    }),
  });
  const sessionScope = (s) => sha(JSON.stringify([s.cwd, s.worktreePath, s.branch, s.workspaceId, nativeLead(s),
    [...(s.workRoute?.workspaceIds ?? [])].sort(), [...(s.includeDirs ?? [])].sort(), s.plan?.planId, s.plan?.revision, s.plan?.attemptId]));
  const reviewPolicy = (s, record, count = record.reviewCount) => sha(JSON.stringify([
    record.revision, sessionScope(s), record.preparedScope, record.authorityProof, sourceProof(record.sources), record.requirementKeys,
    record.profile, count, record.independentModel === true, record.method?.guidance?.risks ?? [],
    ...(needsDifferentModel(record) ? [baseId(s.cliModel ?? s.model ?? '')] : []),
  ]));
  const authorityProof = (task) => task ? sha(JSON.stringify([task.id, task.title, task.description, task.workspaceId, task.targets,
    task.sourceSnapshot?.authorityDigest ?? task.sourceSnapshot?.digest ?? null])) : null;
  const sourceProof = (sources) => sha(JSON.stringify(sources.map((entry) => JSON.stringify([entry.kind, entry.file ?? entry.path, entry.digest])).sort()));
  const sourceMessageFloor = (s, record) => {
    const user = new Set(record.user ?? []);
    return sessions.messages(s.id).reduce((floor, message) => message.kind === 'user' && message.queueId && user.has(message.queueId)
      ? Math.max(floor, message.at ?? 0) : floor, record.sourceFloor ?? 0);
  };
  const treeProof = (candidate, trees) => {
    const checked = candidate ? [candidate] : trees;
    return checked?.length && checked.every((tree) => tree.cwd && tree.fingerprint)
      ? sha(JSON.stringify(checked.map((tree) => JSON.stringify([tree.cwd, tree.fingerprint])).sort())) : null;
  };
  const planProof = (plan) => plan?.id ? { id: plan.id, revision: plan.revision } : undefined;
  const compatibilityCommand = (workspaceId) => config.checks?.compatibility?.[workspaceId];
  const checkPlainPaths = (root, paths) => assertPlainPaths(paths.map(file =>
    path.relative(root, path.resolve(root, file)).split(path.sep).join('/')), config.git?.excludeFromCommit);
  function checkPlainObservation(root, input) {
    for (const [key, value] of Object.entries(input ?? {})) {
      if (/^(?:path|file|file_path|filepath|filename|cwd|directory|paths|absolute_path|relative_path|dir_path|workspace_path)$/i.test(key)) {
        checkPlainPaths(root, [value].flat().filter(item => typeof item === 'string' && !/^https?:\/\//i.test(item)));
      } else if (value && typeof value === 'object') checkPlainObservation(root, value);
    }
  }
  const compatibilityTrees = (trees) => sha(JSON.stringify(trees.map(({ workspaceId, cwd, head, fingerprint }) =>
    JSON.stringify([workspaceId, cwd, head, fingerprint])).sort()));
  async function contractFiles(comparisons, trees) {
    return Promise.all(comparisons.map(async ({ requirementId, left, right }) => {
      const pair = await Promise.all([left, right].map(async (side) => {
        const matches = trees.filter((tree) => tree.workspaceId === side.workspaceId);
        if (matches.length !== 1) fail(409, 'Нужен один итоговый снимок для ' + side.workspaceId);
        if (matches[0].kind === 'plain') checkPlainPaths(matches[0].cwd, [side.path]);
        assertTransferablePaths([side.path], config.git?.excludeFromCommit ?? []);
        const { abs, real } = resolveInside(matches[0].cwd, side.path);
        if (path.relative(abs, real)) fail(409, 'Файл контракта должен находиться в своём итоговом дереве');
        const handle = await fs.open(real, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
          .catch(() => fail(409, 'Файл контракта недоступен: ' + side.path));
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || !stat.size || stat.size > 256000) fail(409, 'Нужен непустой компактный файл контракта');
          const buffer = Buffer.alloc(stat.size + 1);
          const { bytesRead } = await handle.read(buffer);
          const after = await handle.stat();
          if (bytesRead !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
            fail(409, 'Файл контракта изменился во время чтения');
          }
          return { ...side, file: real, digest: sha(buffer.subarray(0, bytesRead)) };
        } finally { await handle.close(); }
      }));
      return { requirementId, left: pair[0], right: pair[1] };
    }));
  }
  function specificationOnly(verification, input, sources) {
    if (sources.some(({ kind, path, observation }) => kind === 'sdd' && observation && path === input?.url)) return true;
    if (verification.candidate?.kind === 'plain') checkPlainObservation(verification.candidate.cwd, input);
    if (isOpenSpecValidate(input?.command)) return true;
    if (!verification.candidate?.cwd) return false;
    const filename = input?.path ?? input?.absolute_path ?? input?.file_path ?? input?.filePath;
    if (typeof filename !== 'string') return false;
    const resolved = path.resolve(verification.candidate.cwd, filename);
    const relative = path.relative(verification.candidate.cwd, resolved);
    return sources.some(({ kind, file }) => kind === 'sdd' && file && samePath(file, resolved)) ||
      verification.procedures?.some(({ file }) => !path.relative(file, resolved)) ||
      /^openspec[/\\](?:changes|specs)(?:[/\\]|$)/i.test(relative);
  }
  const requiresSddEvidence = record => record.sources.some(({ kind }) => kind === 'sdd');
  const shellMetadata = ({ input, expect }) => (input?.command || input?.cmd) && expect?.path?.length === 1 &&
    ['type', 'version', 'outcome', 'command', 'status', 'directory', 'truncated', 'ok', 'success'].includes(expect.path[0]);

  function previousVerification(record) {
    if (!record?.verification?.passed || (record.verification.resource && !record.verification.openspecProof) ||
        (requiresSddEvidence(record) && !record.verification.requirementEvidence)) return record?.previousVerification;
    const { verification } = record;
    return { id: verification.id, revision: record.revision, scope: record.preparedScope,
      sources: sourceProof(record.sources), tree: treeProof(verification.candidate, verification.trees),
      keys: record.requirementKeys, items: verification.items.map(({ id, evidence }) => ({ id, evidence })) };
  }
  function statusIntent(item) {
    if (item.from !== 'user' || item.answerTo || item.executionText || item.options && Object.keys(item.options).length) return null;
    return workControlIntent(item.text ?? '');
  }
  function statusReply(record) {
    if (record.conflict) return 'Работа ждёт вашего решения по конфликту требований. Сообщите, какой вариант принять.';
    const count = record.verification?.passed ? record.verification.items.length : 0;
    const boundaries = record.requirements.filter(item => item.boundary).length;
    const progress = `Ревизия ${record.revision}. Подтверждено ${count} из ${record.requirements.length} пунктов.` +
      (boundaries ? ` Из них проверок границ задачи — ${boundaries}.` : '');
    const phase = {
      done: 'Работа завершена.', verified: 'Проверка пройдена. Ожидается итоговый отчёт.',
      verifying: 'Идёт проверка.', reviewing: 'Идёт независимое ревью.',
      implementing: 'Этап реализации. Итоговая проверка ещё не пройдена.', preparing: 'Ожидается подготовка требований.',
      blocked: 'Работа приостановлена.', failed: 'Работа завершилась с ошибкой.',
    }[record.phase];
    return [phase, progress, record.reason, record.warning].filter(Boolean).join(' ');
  }
  function retryOffer(s, record) {
    if (!nativeWork(s) || nativeLead(s) || s.plan || s.workflowVerifier || s.workflow?.documentAction || record.change || record.verifyRequired ||
        record.validateRequired || record.conflict || !record.requirements.length || !record.sessionScope || !record.preparedScope) return;
    const interrupted = record.phase === 'blocked' && record.needsReconciliation && record.reason === interruptedCheck;
    const attempt = interrupted ? record.interruptedChecklist : record.phase === 'verifying' && !record.needsReconciliation && record.verification;
    if (attempt?.id && !attempt.verifier && !attempt.resource && !attempt.compatibility && !attempt.checking && !attempt.stopped &&
        !attempt.passed && !attempt.procedures?.length && !attempt.trees && attempt.candidate?.fingerprint &&
        attempt.revision === record.revision && !attempt.planAttemptId) return { retryAttemptId: attempt.id };
    // Older runtimes kept only the tree digest. A new review is mandatory.
    const last = record.lastVerification;
    if (interrupted && !Object.hasOwn(record, 'interruptedChecklist') && !record.verification &&
        last?.outcome === 'unknown' && last.reason === interruptedCheck && last.revision === record.revision &&
        last.actorId === s.id && !last.planAttemptId && last.tree && last.attemptId && !checkFor(s.workspaceId) &&
        record.reviewRequired && record.review?.approved && record.reviewCount && record.methodFingerprint &&
        rejectedChecklist(sessions.messages(s.id), s.id, last.attemptId, last.at)) {
      return { retryAttemptId: last.attemptId, retryRequiresReview: true };
    }
  }
  const publish = (s, record) => {
    const previous = v(s);
    const review = record.review;
    const reports = review && review.revision === record.revision && review.candidate?.fingerprint === record.methodFingerprint
      && review.policy === reviewPolicy(s, record) ? review.completed : [];
    const verify = record.verification?.procedures?.find(p => p.stage === 'verify');
    const retry = retryOffer(s, record);
    const reason = record.needsReconciliation && record.reason === interruptedCheck && !retry ? reconcileHint : record.reason;
    const nativeWorkflow = {
      ...retry,
      phase: record.phase, profile: record.profile, revision: record.revision, required: record.requirements.length,
      methodRevision: record.methodRevision ?? 0,
      verified: record.verification?.passed ? record.verification.items.length : 0, openIssues: openVerificationIssues(record).length, reviewRequired: record.reviewRequired === true,
      ...(record.reviewCount && !nativeLead(s) ? { reviewProgress: { required: record.reviewCount,
        models: reports.map(item => item.model).filter(Boolean) } } : {}),
      ...(record.change ? { change: record.change, verifyName: verify?.name ?? record.verifyProcedure } : {}),
      ...(record.verification?.passed ? { trust: record.verification.trust } : {}),
      ...(record.warning ? { warning: record.warning } : {}),
      ...(reason ? { reason } : {}), ...(record.missingResource ? { missingResource: record.missingResource } : {}),
    };
    state[s.id] = record;
    try { store.commitDb(); }
    catch (error) {
      if (previous) state[s.id] = previous;
      else delete state[s.id];
      throw error;
    }
    sessions.update(s.id, { nativeWorkflow });
  };
  const blank = (revision = 1) => ({ phase: 'preparing', profile: 'FAST', revision, requirements: [], sources: [] });
  const current = (s) => {
    if (!nativeWork(s)) fail(403, 'Нужен нативный workflow Harness');
    return v(s) ?? blank();
  };
  const gitSnapshot = (cwd) => candidateEvidence(cwd, config.git?.excludeFromCommit).catch(() => null);
  const snapshotSlot = limiter(3);
  function plainWorkspace(s) {
    const ws = workspaces().find(item => item.id === s.workspaceId);
    if (isPlainProject(ws)) {
      if (!s.cwd || !path.isAbsolute(s.cwd) || !samePath(s.cwd, ws.path)) fail(409, 'Папка чата не совпадает с зарегистрированным проектом');
      return ws;
    }
    if (s.plainRootId || s.plan?.plainRootId || v(s)?.baseline?.kind === 'plain') fail(409, 'Регистрация проекта без Git изменилась');
    if (ws?.isGit === false) fail(403, 'Для управляемой работы выберите зарегистрированный проект');
    return null;
  }
  async function snapshot(s, files = false, { preserve = false } = {}) {
    const record = v(s);
    try {
      const ws = plainWorkspace(s);
      if (!ws) return gitSnapshot(s.cwd);
      if (s.writerRoot && !samePath(s.writerRoot, ws.path)) fail(409, 'Папка исполнителя не совпадает с проектом');
      const result = await plainFolderEvidence(ws, s.cwd, config.git?.excludeFromCommit, { files, lines: files });
      const expected = [s.plainRootId, s.plan?.plainRootId, s.plan?.baseline?.rootId, record?.baseline?.rootId];
      if (expected.some(id => id && id !== result.rootId)) fail(409, 'Физический корень проекта без Git изменился');
      return result;
    } catch (error) {
      if (!preserve && record?.verification && v(s) === record) {
        publish(s, { ...record, phase: 'blocked', reason: error.message, verification: null, review: null, carried: null });
      }
      throw error;
    }
  }
  // Only the private baseline needs the per-file hashes.
  const proofOf = candidate => candidate?.kind === 'plain'
    ? { kind: 'plain', head: null, rootId: candidate.rootId, fingerprint: candidate.fingerprint } : candidate;
  const pendingFiles = async (root) => (await gitStatus(root, config.git?.excludeFromCommit)).files.filter((item) => !item.service);
  // Keep only digests for existing edits. An unprovable match must not hide a changed file.
  async function pendingVersion(root, file) {
    try {
      const { abs } = resolveInside(root, file.path);
      const stat = await fs.lstat(abs);
      if (stat.isFile() && stat.size <= MAX_TEXT) return file.x + file.y + stat.mode + ':' + sha(await fs.readFile(abs));
    } catch { return undefined; }
  }
  async function riskFloor(s, record, candidate) {
    if ((record.retryOf || record.verification?.retryOf) && candidate.fingerprint !== record.methodFingerprint) {
      fail(409, 'Снимок изменился после запроса повтора. Сверьте изменения перед новой проверкой.');
    }
    if (!record.method?.guidance.scope || candidate.fingerprint === record.methodFingerprint) return record;
    if (record.verification?.checking || record.verification?.verifier) fail(409, 'Финальная проверка уже выполняется');
    const root = record.method.guidance.scope.root;
    const sameTree = candidate.fingerprint === record.baseline?.fingerprint;
    const plain = candidate.kind === 'plain';
    if (plain && !sameTree && (s.readOnly || s.plan?.access === 'read' || s.approvalMode === 'plan')) {
      fail(409, 'Снимок папки изменился во время работы на чтение');
    }
    const before = new Map((sameTree || plain ? [] : record.pendingVersions ?? []).map(([name, version, lines]) => [name, { version, lines }]));
    const files = [];
    let priorLines = 0;
    for (const file of sameTree || plain ? [] : await pendingFiles(root)) {
      const prior = before.get(file.path);
      before.delete(file.path);
      if (prior?.version && prior.version === await pendingVersion(root, file)) continue;
      if (prior) priorLines += prior.lines ?? Infinity;
      if (file.x === '?') resolveInside(root, file.path);
      files.push(file);
    }
    const paths = [...before.keys()];
    const moved = !plain && record.baseline?.head && record.baseline.head !== candidate.head;
    const renamed = files.some((file) => file.status === 'R');
    if (moved || renamed) {
      const { stdout } = await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '-z',
        record.baseline?.head ?? candidate.head, ...(renamed ? [] : [candidate.head]), '--']);
      paths.push(...stdout.split('\0').filter((file) => file && !isService(file, config.git?.excludeFromCommit)));
    }
    // Unversioned files have no HEAD. Count both full versions as a conservative upper bound.
    if (plain) for (const name of plainChangedPaths(record.baseline, candidate)) {
      if (Object.hasOwn(record.baseline.files, name)) priorLines += record.baseline.lines?.[name] ?? Infinity;
      files.push({ path: name, status: Object.hasOwn(candidate.files, name) ? '?' : 'D',
        added: candidate.lines[name] ?? null, removed: 0 });
    }
    const changes = plain ? { files } : await lineStats(root, { files });
    // Both numstats must share a base. The estimate alone cannot waive a review after a rename, commit or revert.
    const known = sameTree || files.length > 0 && !moved && !renamed && !before.size;
    const mode = record.method.guidance.mode;
    const method = await reviewForChanges({ cwd: root, files: changes.files, priorLines: known ? priorLines : Infinity,
      paths: [...(record.methodPaths ?? []).map(file => path.resolve(s.cwd, file)), ...paths],
      risks: record.risks, existingProfile: record.profile,
      requiredReview: record.reviewRequested || !!record.review || record.reviewRequired && !record.method.guidance.automaticReview,
      preferences: config.orchestration, firstCritical: record.firstCritical,
      request: methodRequest(s, { mode, openSpec: record.method.guidance.sddVerify, hasCommit: !!moved,
        hasSpecification: record.sources.some(entry => entry.kind === 'sa' || entry.kind === 'sdd'),
        // A known failed observation must be checked again against the same criterion.
        ambiguous: record.reviewAmbiguous, defect: openVerificationIssues(record).length > 0,
        taskRequirements: !!record.authorityProof, behaviorChanged: !sameTree,
        obvious: record.profile === 'FAST' ? true : undefined }) });
    if (v(s) !== record) fail(409, 'Ревизия изменилась во время оценки изменений');
    if (sameTree) method.guidance.capability = record.method.guidance.capability;
    const next = { ...record, method, profile: method.profile, risks: method.guidance.risks,
      ...(record.verification ? { verification: null, phase: 'implementing' } : {}),
      reviewCount: method.reviewCount, reviewRequired: method.reviewCount > 0, independentModel: method.reviewCount > 1,
      methodFingerprint: candidate.fingerprint, carried: sameTree ? record.carried : undefined };
    publish(s, next);
    return next;
  }
  function captureConflict(s, currentItems = []) {
    const currentIds = new Set(currentItems.map((item) => item.id));
    const prior = sessions.messages(s.id).filter((message) => message.kind === 'user' && message.from === 'user' &&
      typeof message.text === 'string' && !currentIds.has(message.queueId)).map((message) => clarificationDigest(message.text));
    return { at: Date.now(), prior: [...new Set(prior)] };
  }

  const unresolved = (s, record, currentItems) => record?.conflict ??
    (record?.phase === 'blocked' && record.reason?.startsWith(conflictPrefix) ? captureConflict(s, currentItems) : null);

  function humanAnswer(s, conflict) {
    return sessions.messages(s.id).some((message) => {
      const question = message.question;
      return message.kind === 'question' && (!conflict.questionId || message.id === conflict.questionId) &&
        message.at >= conflict.at && !question?.originSessionId && !question?.optional &&
        question?.answeredBy === 'user' && question.answeredAt >= conflict.at && typeof question.answer === 'string' && question.answer.trim() && !question.answer.trim().endsWith('?') &&
        !statusIntent({ from: 'user', text: question.answer });
    });
  }

  const successfulTools = (s, after = 0) => sessions.messages(s.id).filter((m) =>
    m.kind === 'tool' && m.at >= after && m.tool?.status === 'ok' && typeof m.tool.output === 'string' && m.tool.output.trim());
  const projects = () => workspaces().filter(w => !w.kind && (w.isGit || isPlainProject(w)));
  function workAreaFor(s, selected = []) {
    const { workAreaDefault, workAreaByWorkspace: areas } = store.db.prefs ?? {};
    if ((!areas && !workAreaDefault) || !s || s.virtual || s.blindReview || s.independentReview || s.workflowVerifier || s.role === 'reviewer') return [];
    const ids = new Set([s.workspaceId]);
    if (!s.parentId && !s.plan) {
      if (s.taskId) ids.add(taskFor(s)?.workspaceId);
      for (const id of [...(s.workRoute?.workspaceIds ?? []), ...(v(s)?.workspaceIds ?? []), ...selected]) ids.add(id);
    }
    const spaces = workspaces();
    // At the shared root there may be no project yet. Provide only the user's
    // default until a project is selected. A per-project opt-out stays in force.
    if (s.atRoot && !s.parentId && !s.plan && !selected.length && workAreaDefault?.trim() &&
        !spaces.some(w => !w.kind && ids.has(w.id))) return [{ workArea: workAreaDefault }];
    return spaces.flatMap(w => {
      if (w.kind || !ids.has(w.id)) return [];
      const workArea = areas?.[w.id] === undefined ? workAreaDefault : areas[w.id];
      return workArea?.trim() ? [{ workspaceId: w.id, name: w.name, workArea }] : [];
    });
  }
  const skillRole = (s) => s.sddParticipant?.stage === 'research' || s.workflow?.documentAction === 'analyse' ? 'analyst' : s.workflowVerifier ? 'verifier'
    : s.role === 'reviewer' ? 'reviewer' : s.workflow?.intent === 'draft-sdd' ? 'author' : nativeLead(s) || s.role === 'coordinator' ? 'coordinator' : 'implementer';
  const skillOptions = (s) => ({ cwd: s.cwd, agentCfg: config.agents[s.agent], projectDirs: projects().map((w) => w.path),
      role: skillRole(s),
      documentationOnly: s.workflow?.intent === 'draft-sdd' || s.plan?.access === 'read' || !!s.sddParticipant,
      disabledSkills: config.agents[s.agent]?.disabledSkills,
      contextLimit: s.contextLimit, contextTokens: s.context?.tokens, contextEpoch: s.providerAliases?.at(-1)?.retiredAt,
      turn: s.turnCount, nativeSkill: config.agents[s.agent]?.launcher === 'gigacode' &&
        s.providerTools?.turn === s.turnCount && s.providerTools.skill });
  const offerMethod = createWorkflowSkillDelivery({ lookup: v, options: skillOptions,
    publish: (s, record) => {
      state[s.id] = record;
      store.commitDb();
      if (s.nativeWorkflow) sessions.update(s.id, { nativeWorkflow: { ...s.nativeWorkflow, methodRevision: record.methodRevision } });
    },
  });
  // Free chats use the same local catalogue, roles, cursor and size limits.
  // Do not create a workflow or persist excerpts just to read an instruction.
  const chatSkills = new WeakMap();
  const offerChatSkill = createWorkflowSkillDelivery({
    lookup: s => chatSkills.get(s), options: skillOptions,
    publish: (s, record) => chatSkills.set(s, record),
  });
  const methodRequest = (s, fields) => ({ ...fields,
    text: sessions.messages(s.id).findLast((m) => m.kind === 'user' && m.from === 'user')?.text?.slice(0, 4000) ?? '' });
  const documentMethod = (s, cycle) => {
    if (v(s)?.methodCycle !== cycle.cycle) state[s.id] = { ...blank(), profile: 'STANDARD',
      methodCycle: cycle.cycle, methodRevision: v(s)?.methodRevision,
      method: taskIntakeMethod(methodRequest(s, { mode: 'draft-sdd' })) };
  };
  function resolveMethodScope(s) {
    if (s.sddParticipant) {
      const { owner: ownerId, stage, attempt } = s.sddParticipant;
      const owner = sessions.find(ownerId);
      const cycle = store.db.sddCycles?.[ownerId];
      if (!owner || stage !== 'research' || cycle?.attempt !== attempt || cycle.childId !== s.id || cycle.phase !== 'research') return null;
      return { owner, phase: 'requirements', cycle };
    }
    if (s.workflow?.documentAction) {
      const cycle = store.db.sddCycles?.[s.id];
      if (cycle?.phase !== 'author' || cycle.researched) return null;
      return { owner: s, phase: 'requirements', cycle };
    }
    const ownerId = s.workflowVerifier?.owner ?? (s.role === 'reviewer' ? s.parentId : null);
    const owner = ownerId ? sessions.find(ownerId) : s;
    return owner && v(owner) ? { owner, phase: workflowSkillPhase(v(owner), s, owner !== s) } : null;
  }
  function methodScope(s) {
    const scope = resolveMethodScope(s);
    if (scope?.cycle) documentMethod(scope.owner, scope.cycle);
    return scope;
  }
  function resourcesFor(s, record, cwd) {
    const external = !!record.externalSdd;
    const resources = discoverSddWorkflows({ cwd: external ? undefined : cwd, agentCfg: config.agents[s.agent], projectDirs: projects().map((w) => w.path),
      verifyName: record.verifyProcedure, validateName: record.validateProcedure }).resources;
    if (!external) return resources;
    // Installed procedures for historical specs come from the agent profile or configured absolute directories.
    // Exclude any discovered resource physically inside a registered project or the implementation tree.
    const roots = [cwd, ...projects().map(project => project.path)].filter(Boolean);
    return Object.fromEntries(Object.entries(resources).filter(([, resource]) => resource &&
      !roots.some(root => {
        const relative = path.relative(root, resource.file);
        return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
      })));
  }
  function cliProcedure(command) {
    const file = locate('openspec');
    return file && { kind: 'cli', name: 'openspec', file, text: command, invocation: { command } };
  }
  function readChangeProcedure(resource, change, options) {
    const read = readSddWorkflow(resource, options);
    if (read?.kind === 'command' && change) read.invocation.command += ' ' + change;
    return read;
  }
  function applyProcedure(s, record) {
    if (s.workflow.intent === 'draft-sdd' || record.externalSdd) return null;
    const { apply } = resourcesFor(s, record, s.cwd);
    return apply ? readChangeProcedure(apply, record.change) : cliProcedure('openspec instructions apply --change ' + record.change + ' --json');
  }
  function completionProcedures(s, record, cwd) {
    if (!record.change || !cwd || s.workflow.intent === 'draft-sdd') return [];
    const { validate, verify } = resourcesFor(s, record, cwd);
    const procedures = [];
    for (const [stage, resource] of Object.entries({ validate: record.externalSdd ? null : validate, verify })) {
      if (!resource) continue;
      const read = readChangeProcedure(resource, record.change, { strictUtf8: true });
      if (!read?.text.trim()) fail(409, 'Ресурс ' + stage + ' изменился или недоступен');
      procedures.push({ stage, ...read });
    }
    if (!record.externalSdd && !validate && !record.validateProcedure && (!verify || record.validateRequired)) {
      const cli = cliProcedure('openspec validate ' + record.change + ' --strict');
      if (cli) procedures.unshift({ stage: 'validate', ...cli });
    }
    return procedures;
  }
  const pin = ({ stage, name, kind, file, text }) => ({ stage, name, kind, file, digest: sha(text) });
  const verifierReadReceipts = new WeakMap();
  function currentProcedures(s, record) {
    const attempt = record.verification;
    try {
      const live = completionProcedures(s, record, attempt.candidate?.cwd);
      if (JSON.stringify(live.map(pin)) !== JSON.stringify(attempt.procedures ?? []) || (attempt.resource && !live.length)) {
        fail(409, 'Обязательная проверка OpenSpec изменилась или требует повторного подтверждения');
      }
      return live;
    } catch (error) {
      if (v(s) === record) publish(s, { ...record, phase: 'blocked', reason: error.message, verification: null });
      throw error;
    }
  }
  function availability(record, procedures) {
    if (!record.change) return { warning: undefined, missingResource: undefined };
    const expected = record.validateRequired ? ['validate', 'verify'] : ['verify'];
    const missing = expected.filter(stage => !procedures.some(p => p.stage === stage));
    return { missingResource: missing[0], warning: missing.length
      ? 'Недоступны процедуры OPSX: ' + missing.join(', ') + '. Их выполнение не подтверждено.' : undefined };
  }

  function remoteObservation(s, address, record = v(s)) {
    const floor = Math.max(record?.sourceFloor ?? 0, runtimeSourceFloor);
    return sessions.messages(s.id).findLast((m) => {
      if (m.kind !== 'tool' || m.at < floor || !/(?:^|[_.])(?:workflow_read_source|read|read_file|read_url|fetch|fetch_url|get|get_page|get_document|get_task)$/i.test(m.tool?.name)) return false;
      if (m.tool.name.toLowerCase().endsWith('workflow_read_source') && !m.tool.sourceRead) return false;
      const input = m.tool.input?.arguments ?? m.tool.input;
      return input === address || ['address', 'url', 'uri', 'path', 'link', 'href', 'documentUrl', 'pageUrl'].some((key) => input?.[key] === address);
    });
  }

  function readObservation(s, address, record = v(s), authority = taskFor(s)) {
    const observed = remoteObservation(s, address, record);
    const context = { sessionId: s.id, taskId: authority?.id ?? s.taskId ?? s.workflow?.taskSnapshot?.key ?? null,
      revision: nativeWork(s) ? record?.revision ?? v(s)?.revision ?? null : store.db.sddCycles?.[s.id]?.revision ?? s.plan?.revision ?? null,
      snapshotDigest: authority?.sourceSnapshot?.digest ?? s.workflow?.taskSnapshot?.digest ?? null, source: 'document' };
    const result = documentObservation(observed, address, { floor: Math.max(record?.sourceFloor ?? 0, runtimeSourceFloor), context });
    return { ...result, observation: observed?.id, attemptedAt: observed?.at };
  }

  function linkedSources(s, record, authority = taskFor(s)) {
    const snapshot = authority?.sourceSnapshot ?? s.workflow?.taskSnapshot;
    const listed = snapshot?.referenceLinks ?? authority?.externalLinks ?? [];
    return listed.filter((item) => typeof item?.url === 'string').map(({ url, status, reason, name }) => {
      const current = status === 'not-applicable' && reason === 'Ссылка не обозначена как обязательная СА или SDD' ? 'unknown' : status;
      const classification = ['unknown', 'potential', 'reference', 'not-applicable'].includes(current) ? current : 'unknown';
      const read = classification !== 'not-applicable' ? readObservation(s, url, record, authority) : null;
      return { kind: 'link', path: url, label: name, classification,
        ...(read?.status === 'read' ? { status: 'read', observedAt: read.readAt, digest: read.digest }
          : read?.observation ? { status: 'unavailable', attemptedAt: read.attemptedAt, reason: read.reason } : { status: classification, reason }) };
    });
  }

  function pinnedReferences(source) {
    const prefix = 'openspec/changes/' + source?.change + '/';
    return source?.references?.map(({ path }) => path.slice(prefix.length));
  }

  async function pullSource(s, record, { change, referencePaths } = {}) {
    const address = s.workflow.automaticSdd?.specPr;
    const expected = record.externalSdd;
    const requested = () => sessions.messages(s.id).filter(m => m.kind === 'user' && m.from === 'user' && m.id &&
      !m.answerTo && !m.agentMessage && !m.imported && record.user.includes(m.queueId) &&
      specPrRequest(m.requestText ?? m.displayText ?? m.text));
    const first = requested()[0];
    const authorize = () => {
      const inputs = requested();
      if (!address || !first || !nativeWork(s) || s.parentId || s.stopping || s.archived || s.continuedTo ||
          s.investigationOnly || sessions.find(s.id) !== s || v(s) !== record ||
          inputs[0]?.id !== first.id || inputs.some(m => specPrRequest(m.requestText ?? m.displayText ?? m.text) !== address) ||
          (expected && (!expected.pr || expected.sourceMessageId !== first.id))) {
        fail(409, 'Проверьте исходное поручение и ссылку на PR с требованиями.');
      }
    };
    authorize();
    const pr = await resolveSpecPr({ config, mcp, actor: s, projects: projects(), address,
      expected: expected?.pr, authorize, inventory: true });
    const selected = change ?? expected?.change ?? (pr.changes.length === 1 ? pr.changes[0] : null);
    if (!selected && pr.changes.length) return { changeCandidates: pr.changes };
    if (selected && !pr.changes.includes(selected)) fail(409, 'Этот комплект OpenSpec не изменён в указанном PR.');
    if (!selected && referencePaths != null) fail(409, 'Для обычных документов из PR не передавайте referencePaths.');
    const result = !selected ? await readPrDocuments(pr, projects(), first.id)
      : await resolveExternalSdd({ repository: pr.repositoryName, change: selected,
      commitPrefix: pr.commit, referencePaths: referencePaths ?? pinnedReferences(expected) }, projects(), first.id);
    authorize();
    const source = result.externalSdd;
    if (source.commit !== pr.commit || source.workspaceId !== pr.workspaceId ||
        expected && (source.digest !== expected.digest || selected !== (expected.change ?? null))) {
      fail(409, 'Источник требований изменился после чтения PR.');
    }
    source.pr = pr;
    return result;
  }

  async function externalSource(s, record, options = {}) {
    if (record.externalSdd?.pr || s.workflow.automaticSdd?.specPr) return pullSource(s, record, options);
    const referencePaths = options.referencePaths ?? pinnedReferences(record.externalSdd);
    if (record.externalSdd?.revision) {
      const { repository, change, revision, sourceMessageId, digest, workspaceId } = record.externalSdd;
      const result = await readGitChange({ repository, change, revision, sourceMessageId, referencePaths });
      if (result.externalSdd.digest !== digest || result.externalSdd.workspaceId !== workspaceId) {
        fail(409, 'Источник или версия внешнего комплекта OpenSpec изменились после подготовки');
      }
      return result;
    }
    const expected = s.workflow.automaticSdd;
    const claims = sessions.messages(s.id).flatMap(message => {
      if (message.kind !== 'user' || message.from !== 'user' || !message.queueId ||
          !record.user?.includes(message.queueId) || !message.id || message.answerTo || message.agentMessage) return [];
      const request = originalExternalSdd(message.text);
      return request?.external ? [{ request, id: message.id }] : [];
    });
    const match = claims.find(({ id }) => !record.externalSdd || id === record.externalSdd.sourceMessageId);
    if (!expected?.external || !match || claims.some(({ request }) =>
      request.repository !== expected.repository || request.change !== expected.change || request.commitPrefix !== expected.commitPrefix)) {
      fail(409, 'Не подтверждены репозиторий и ревизия внешнего OpenSpec change в исходном поручении');
    }
    const result = await resolveExternalSdd({ ...match.request, referencePaths }, projects(), match.id);
    const pinned = record.externalSdd;
    if (pinned && (result.externalSdd.digest !== pinned.digest || result.externalSdd.sourceMessageId !== pinned.sourceMessageId)) {
      fail(409, 'Источник или версия внешнего комплекта OpenSpec изменились после подготовки');
    }
    return result;
  }

  async function readGitChange({ repository, change, revision, sourceMessageId, referencePaths }) {
    const ref = revision.startsWith('refs/') ? { branch: revision } : { commitPrefix: revision.toLowerCase() };
    const result = await resolveExternalSdd({ repository, change, ...ref, referencePaths }, projects(), sourceMessageId);
    result.externalSdd.revision = revision;
    return result;
  }

  async function source(s, input, cwd, { directory = false, expectedFile, sourceFloor, artifactId } = {}) {
    if (typeof input?.path !== 'string' || !input.path || !['sa', 'sdd'].includes(input.kind) || input.path.length > 2000) fail(400, 'Источник должен быть СА или SDD');
    if (!directory && /^https?:\/\//i.test(input.path)) {
      let url;
      try { url = new URL(input.path); } catch { fail(400, 'Некорректная ссылка на источник'); }
      if (url.username || url.password || [...url.searchParams.keys()].some((key) => /token|secret|password|credential|^api[_-]?key$/i.test(key))) fail(400, 'Источник не должен содержать учётные данные');
      const read = readObservation(s, input.path, sourceFloor === undefined ? undefined : { sourceFloor });
      if (read.status !== 'read') fail(409, read.reason);
      const mentionedChange = input.kind === 'sdd' ? /\/openspec\/changes\/([a-z0-9][a-z0-9_-]*)\//i.exec(url.pathname)?.[1] : undefined;
      return { kind: input.kind, path: input.path, digest: read.digest, observation: read.observation, observedAt: read.readAt,
        ...(mentionedChange ? { mentionedChange } : {}), lines: normativeLines(read.body, input.kind, url.pathname) };
    }
    const original = input.path.replaceAll('\\', '/');
    const unsafe = (file) => file.split(/[\\/]/).some((part) =>
      part === '..' || (part !== '.' && part.startsWith('.')) || /^(?:(?:node_modules|archive)$|(?:harness[.]config|full-task|secrets?|credentials?|private[-_]config)(?:[._-]|$))/i.test(part) ||
      /[\x00-\x1f<>:"|?*]|[. ]$/.test(part === '.' ? '' : part));
    const forbidden = (file) => unsafe(file.slice(path.parse(file).root.length));
    const textFile = /\.(?:md|txt)$/i;
    if (/^\/\//.test(original) || forbidden(original) || (!directory && !textFile.test(original))) fail(400, 'Нужен безопасный текстовый источник СА или SDD');

    const registered = projects();
    const workspace = input.workspaceId == null ? null : registered.find((item) => item.id === input.workspaceId);
    if (input.workspaceId != null && !workspace) fail(400, 'Источник требует точный ID зарегистрированного репозитория');
    const configured = config.agents[s.agent]?.sddStorage;
    const storage = typeof configured === 'string' && configured.trim() ? path.resolve(cwd, expandHome(configured)) : null;
    const absolute = path.isAbsolute(original);
    const shared = (s.atRoot && path.relative(s.cwd, cwd) === '') || workspaces().some((item) => item.kind === 'root' && path.relative(item.path, cwd) === '');
    const working = shared ? null : cwd;
    const roots = workspace ? [workspace.path] : [
      working, storage, ...(s.includeDirs ?? []), ...(absolute || !working ? registered.map((item) => item.path) : []),
    ];
    const usable = [...new Set(roots.filter((root) => typeof root === 'string' && path.isAbsolute(root) && !/^[\\/]{2}/.test(root) && !forbidden(root)))];
    const inside = (relative) => relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    const found = new Map();
    let scoped = false;
    for (const root of usable) {
      const actual = await fs.realpath(root).catch(() => null);
      if (!actual || forbidden(actual)) continue;
      const aliases = [root, actual];
      const relative = absolute ? aliases.map((alias) => path.relative(alias, original)).find(inside) : original;
      if (relative === undefined) continue;
      scoped = true;
      const checked = resolveInside(actual, relative);
      for (const project of registered) if (isPlainProject(project) && inside(path.relative(project.path, checked.abs))) {
        checkPlainPaths(project.path, [checked.abs, checked.real]);
      }
      if (forbidden(checked.real) || (!directory && !textFile.test(checked.real))) fail(400, 'Нужен безопасный текстовый источник СА или SDD');
      const stat = await fs.stat(checked.real).catch(() => null);
      if (directory ? stat?.isDirectory() : stat?.isFile()) found.set(checked.real, { ...checked, relative, stat });
    }
    if (!scoped) fail(400, 'Источник вне проверенных папок');
    if (found.size !== 1) fail(409, found.size
      ? 'Укажите точный путь к неоднозначному источнику: ' + [...found.keys()].slice(0, 5).join(', ')
      : 'Нужен доступный компактный текстовый источник');
    const [{ real: file, abs, root, relative, stat }] = found.values();
    if (expectedFile && file !== expectedFile) fail(409, 'Физический путь источника изменился');
    const changePattern = /^(.*[/\\]openspec[/\\]changes[/\\]([a-z0-9][a-z0-9_-]*))(?=[/\\]|$)/i;
    const physical = input.kind === 'sdd' && changePattern.exec(file);
    const addressed = input.kind === 'sdd' && changePattern.exec(abs);
    if (addressed && (!physical || path.relative(addressed[1], physical[1]) !== '')) fail(409, 'Путь OpenSpec ведёт в другой каталог change');
    const change = physical ? { change: physical[2], changeDirectory: physical[1] } : {};
    if (directory) return change;
    if (stat.size > MAX_SDD_FILE_BYTES) fail(409, 'Для проверки нужен документ размером до 256 КиБ.');
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => fail(409, 'Источник недоступен для чтения'));
    let bytes;
    try {
      const current = await handle.stat();
      const resolved = resolveInside(root, relative);
      if (resolved.real !== file || !current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.size > MAX_SDD_FILE_BYTES) fail(409, 'Источник изменился во время чтения');
      bytes = Buffer.alloc(current.size + 1);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead !== current.size) fail(409, 'Источник изменился во время чтения');
      bytes = bytes.subarray(0, bytesRead);
    } finally { await handle.close(); }
    if (input.revision != null) {
      const repo = workspace ?? registered.find(ws => samePath(ws.path, root));
      const revision = input.revision;
      if (!repo?.isGit || !samePath(repo.path, root) || input.kind !== 'sdd' || change.changeDirectory ||
          typeof revision !== 'string' || !/^(?:[0-9a-f]{7,64}|HEAD|refs\/(?:heads|remotes)\/[\w./-]{1,200})$/i.test(revision)) {
        fail(409, 'Для локального документа опустите revision. Для сверки укажите репозиторий и точный коммит или локальную ссылку Git.');
      }
      const commit = await resolveCommit(root, revision);
      const address = path.relative(root, file).split(path.sep).join('/');
      const blob = commit && await git(root, ['cat-file', 'blob', commit + ':' + address], { maxBuffer: MAX_SDD_FILE_BYTES }).catch(() => null);
      if (!blob || blob.stdout.replaceAll('\r\n', '\n') !== bytes.toString('utf8').replaceAll('\r\n', '\n')) {
        fail(409, 'Содержимое документа не совпадает с указанной ревизией или файл в ней недоступен. Сверьте путь и коммит.');
      }
    }
    return { kind: input.kind, path: input.path, file, workspaceId: workspace?.id, ...change,
      digest: sha(bytes), lines: normativeLines(bytes.toString('utf8'), input.kind, file, artifactId) };
  }

  async function changeCandidates(s, cwd) {
    const configured = config.agents[s.agent]?.sddStorage;
    const roots = [cwd, ...(nativeLead(s) ? projects().map(ws => ws.path) : []),
      configured && path.resolve(cwd, expandHome(configured))].filter(Boolean);
    const candidates = new Set();
    for (const root of new Set(roots)) {
      const listing = await Promise.resolve().then(() =>
        fs.readdir(resolveInside(root, 'openspec/changes').real, { withFileTypes: true })).catch(() => []);
      for (const { name } of listing.filter(entry => entry.isDirectory()).slice(0, 20)) {
        if (name.toLowerCase() === 'archive' || !/^[a-z0-9][a-z0-9_-]*$/i.test(name)) continue;
        const address = path.join(root, 'openspec', 'changes', name);
        const found = await source(s, { kind: 'sdd', path: address }, cwd, { directory: true }).catch(() => null);
        if (found?.changeDirectory) candidates.add(found.changeDirectory);
        if (candidates.size >= 12) return [...candidates];
      }
    }
    return [...candidates];
  }

  async function changeArtifacts({ changeDirectory, change }, previous) {
    const root = path.dirname(path.dirname(path.dirname(changeDirectory)));
    const plan = await resolveSddArtifacts({ cwd: root, changeId: change }).catch((error) => {
      if (error.code !== 'openspec-cli-missing') throw error;
      return null;
    });
    if (plan) {
      const inventory = inspectSddArtifacts(plan);
      if (!samePath(plan.changeDir, changeDirectory) || !inventory.complete ||
          inventory.artifacts.some(({ id, status }) => status !== 'skipped' && !inventory.files.some(file => file.artifactId === id))) {
        fail(409, 'Нужен полный актуальный комплект OpenSpec');
      }
      return { method: plan.schemaName, files: inventory.files.map(({ relativePath, digest, artifactId }) =>
        artifactId === 'tasks' && !/(?:^|\/)tasks\.md$/i.test(relativePath)
          ? [relativePath, digest, artifactId] : [relativePath, digest]) };
    }
    if (previous && previous.method !== null) fail(409, 'Для повторной сверки комплекта нужен OpenSpec');
    const listing = await fs.readdir(changeDirectory, { withFileTypes: true });
    const files = ['tasks.md', ...['proposal.md', 'design.md', 'spec.md'].filter(name => listing.some(entry => entry.name === name))];
    if (listing.some(entry => entry.name === 'specs')) {
      const specs = resolveInside(changeDirectory, 'specs');
      if (!samePath(specs.real, specs.abs)) fail(409, 'Каталог specs должен находиться внутри выбранного change');
      const capabilities = await fs.readdir(specs.real, { withFileTypes: true });
      const names = capabilities.filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => entry.name);
      if (!names.length) fail(409, 'В каталоге specs нет спецификаций change');
      files.push(...names.map(name => 'specs/' + name + '/spec.md'));
    }
    let total = 0;
    for (const file of files) {
      const source = resolveInside(changeDirectory, file);
      const stat = await fs.lstat(source.abs).catch(() => null);
      if (!stat?.isFile() || !samePath(source.real, source.abs)) fail(409, 'Нужен полный актуальный комплект OpenSpec');
      total += stat.size;
      if (stat.size > MAX_SDD_FILE_BYTES || total > MAX_SDD_TOTAL_BYTES) fail(409, 'Лимит OpenSpec — 256 КиБ на документ и 1 МиБ на комплект.');
    }
    return { method: null, files: files.sort().map(file => [file, null]) };
  }

  function normativeLines(text, kind, file, artifactId) {
    const output = [];
    const tasks = kind === 'sdd' && (artifactId === 'tasks' || /(?:^|[/\\])tasks\.md$/i.test(file));
    const record = (line, value) => output.push({ line, text: redactHistory(value).slice(0, 360) });
    const markdown = text.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => comment.replace(/[^\r\n]/g, ' '));
    const lines = markdown.split(/\r?\n/);
    const openSpecFile = /(?:^|[/\\])openspec[/\\]changes[/\\]/i.test(file);
    const bareList = !openSpecFile && lines.every((line) => !line.trim() || /^ {0,3}(?:[-+*]|\d+[.)])\s/.test(line));
    const cell = (line) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((text) => text.trim());
    const requirementHeader = /^(?:requirements?|acceptance(?: criteria)?|criteria|требовани[ея]|критери[йи](?: при[её]мки)?)$/iu;
    const normativeHeading = /^(?:(?:functional |non-functional |функциональные |нефункциональные )?(?:requirements|требования)|acceptance criteria|критерии(?: при[её]мки)?|[СC][АA]|SA)(?:\s*[:.]|$)/iu;
    const gherkin = /^ {0,3}(?:[-*+]\s+)?(?:\*\*)?(GIVEN|WHEN|THEN|AND|BUT):?(?:\*\*)?:?\s+(.+)/;
    let fence, requirement, scenario, table;
    let criteria = false;
    const flush = () => {
      const when = scenario?.steps.findIndex(([key]) => key === 'WHEN') ?? -1;
      if (when >= 0 && scenario.steps.some(([key], index) => index > when && key === 'THEN')) {
        record(scenario.line, 'Scenario: ' + scenario.title + ' — ' + scenario.steps.map(([word, body]) => word + ' ' + body).join('; '));
      }
      scenario = null;
    };
    for (const [index, raw] of lines.entries()) {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
      if (fence) {
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
        continue;
      }
      if (marker) { fence = marker[1]; table = null; continue; }
      if (/^(?: {4}|\t)/.test(raw)) continue;
      const line = raw.trim();
      const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (heading) {
        flush();
        const title = heading[2].replace(/^\d+(?:\.\d+)*[.)]?\s+/, '');
        if (heading[1].length <= 3) requirement = kind === 'sdd' && heading[1].length === 3 && /^Requirement:\s*\S/i.test(title);
        if (requirement && heading[1].length === 4 && /^Scenario:?\s+\S/i.test(title)) {
          scenario = { title: title.replace(/^Scenario:?\s+/i, ''), line: index + 1, steps: [] };
        }
        criteria = !openSpecFile && normativeHeading.test(title);
        table = null;
        continue;
      }
      if (scenario) {
        const step = gherkin.exec(raw);
        if (step) scenario.steps.push([step[1], step[2]]);
        continue;
      }
      if (line.includes('|')) {
        const columns = cell(line);
        const header = cell(lines[index + 1] ?? '');
        if (columns.length > 1 && header.length === columns.length && header.every((item) => /^:?-{3,}:?$/.test(item))) {
          table = { length: columns.length, text: columns.findIndex((column) => requirementHeader.test(column)), id: columns.findIndex((column) => /^(?:id|key|код|№)$/i.test(column)), divider: index + 1 };
          continue;
        }
        if (table && table.divider !== index && columns.length === table.length && columns[table.text]) {
          record(index + 1, [columns[table.id], columns[table.text]].filter(Boolean).join(': '));
        }
        continue;
      }
      table = null;
      const checkbox = /^[-*+]\s+\[[ xX]\]\s+(\S.*)$/.exec(line);
      const item = (tasks || criteria || bareList) && checkbox ||
        (criteria || bareList) && /^(?:[-*+]|\d+[.)])\s+(\S.*)$/.exec(line);
      if (item) record(index + 1, item[1]);
      else if (requirement && /\b(?:SHALL|MUST|SHOULD)\b/.test(line.replace(/`[^`]*`/g, ''))) record(index + 1, line.replace(/^[-*+]\s+/, ''));
    }
    flush();
    return output;
  }

  async function confirmLinkedTask(s, record) {
    const snapshot = s.workflow?.taskSnapshot;
    if (!nativeWork(s) || !snapshot || taskFor(s)?.sourceSnapshot) return;
    const currentTask = await readIssueSnapshot({ config, mcp, ref: snapshot.ref }).catch(() => null);
    if (v(s) !== record || s.workflow?.taskSnapshot !== snapshot || !currentTask ||
        currentTask.key !== snapshot.key || currentTask.digest !== snapshot.digest) {
      fail(409, 'Карточка или её источники изменились либо недоступны. Сверьте актуальную задачу перед продолжением.');
    }
  }

  async function unchanged(s, record, { refresh = false } = {}) {
    if (refresh) await confirmLinkedTask(s, record);
    if (refresh && taskFor(s) && refreshTask) {
      try { await refreshTask(taskFor(s)); }
      catch { fail(409, 'Не удалось обновить задачу и её источники в OneWork'); }
    }
    if ((record.verification?.retryOf && record.verification.taskProof !== authorityProof(taskFor(s))) ||
      (record.sessionScope && record.sessionScope !== sessionScope(s)) ||
      (record.authorityProof && record.authorityProof !== authorityProof(taskFor(s)))) fail(409, 'Область задачи изменилась после подготовки');
    if (record.externalSdd) await externalSource(s, record);
    if (record.wholeChange) {
      const current = await changeArtifacts(record, record.wholeChange);
      if (JSON.stringify(current) !== JSON.stringify(record.wholeChange)) fail(409, 'Состав или версия комплекта OpenSpec изменились');
    }
    for (const entry of record.sources) {
      if (entry.file) {
        const cwd = nativeLead(s) && record.workspaceIds?.length === 1 ? projects().find((ws) => ws.id === record.workspaceIds[0])?.path : s.cwd;
        const current = await source(s, entry, cwd, { expectedFile: entry.file }).catch(() => null);
        if (!current || current.digest !== entry.digest) fail(409, 'СА или SDD изменился после подготовки');
      }
      if (entry.observation) {
        const read = readObservation(s, entry.path, record);
        if (read.status !== 'read') fail(409, 'Перечитайте удалённый источник: ' + read.reason);
        if (read.digest !== entry.digest) fail(409, 'Содержимое удалённого СА или SDD изменилось');
      }
    }
  }

  function verifyScope(s, record, attempt, actor) {
    return { revision: record.revision, attemptId: attempt.id, planAttemptId: s.plan?.attemptId ?? null,
      tree: treeProof(attempt.candidate, attempt.trees), actorId: actor.id, at: Date.now() };
  }

  const retryKey = attemptId => 'workflow-retry:' + attemptId;
  function assertTaskCurrent(s, record, attempt) {
    const task = taskFor(s);
    if (s.taskId && (!task || task.assigneeSessionId !== s.id || task.hidden || task.status === 'done' ||
        ['running', 'interrupted'].includes(task.checks?.state))) fail(409, 'Сначала сверьте состояние задачи и назначение исполнителя');
    const authority = authorityProof(task);
    if (attempt?.taskProof !== undefined && attempt.taskProof !== authority ||
        record.authorityProof && record.authorityProof !== authority ||
        record.sessionScope && record.sessionScope !== sessionScope(s)) fail(409, 'Область задачи изменилась после подготовки');
    if (record.reviewRequired && record.review?.approved && s.taskId && !nativeLead(s)) {
      const round = task.review;
      const last = record.review.completed?.at(-1);
      if (!last || round?.state !== 'approved' || round.workerSessionId !== s.id || round.nativePolicy !== record.review.policy ||
          round.attempt !== last.attempt || round.reviewerSessionId !== last.id ||
          attempt?.reviewInput && attempt.reviewInput !== round.inputDigest) fail(409, 'Раунд независимого ревью изменился');
    }
  }

  function assertFinishCurrent(s, record) {
    assertLiveInput(s);
    if (v(s) !== record || !record.verification?.passed || s.stopping || s.status === 'stopped' || s.archived ||
        (record.verification.planAttemptId ?? null) !== (s.plan?.attemptId ?? null)) fail(409, 'Попытка изменилась во время приёмки');
    assertTaskCurrent(s, record, record.verification);
    const command = !nativeLead(s) && checkFor(s.workspaceId);
    if (record.verification.checkPolicy !== undefined && record.verification.checkPolicy !== (command ? sha(command) : null)) {
      fail(409, 'Настроенная проверка проекта изменилась после проверки');
    }
    if (!nativeLead(s) && record.reviewRequired && record.review?.policy !== reviewPolicy(s, record)) {
      fail(409, 'Независимое ревью результата устарело');
    }
  }

  function retainFailures(s, record, attempt, failures) {
    const issues = updateVerificationIssues(record.issues, failures, verifyScope(s, record, attempt, s));
    for (const issue of openVerificationIssues(record)) issues[issue.key] = issue;
    return issues;
  }

  function assertRetryReady(s, record, attemptId, item) {
    if (sessions.find(s.id) !== s || v(s) !== record || !nativeWork(s) || retryOffer(s, record)?.retryAttemptId !== attemptId) {
      fail(409, 'Попытка проверки устарела или требует отдельной сверки');
    }
    assertRetryScope(s);
    assertLiveInput(s);
    assertTaskCurrent(s, record, record.interruptedChecklist ?? record.verification);
    if (s.kind !== 'chat' || s.archived || s.readOnly || s.stopping || s.turnClosing || s.waitingFor || s.openQuestionCount ||
        s.deferredQuestionCount || s.pendingPlanQuestions?.length || s.startWait || s.startRetryAt > Date.now() ||
        s.pendingQuestion || s.acpRecovery || s.interrupted || s.reconciliation || s.startBlocked || s.modelBlocked ||
        s.sandboxBlocked || s.workerLiveness?.state === 'unverifiable' || s.bgShells?.length || s.investigationOnly ||
        s.approvalMode === 'plan' || config.orchestration?.strategy === 'plan' || s.continuedTo || s.report || s.queue.length ||
        Object.values(store.db.deliveryBySession?.[s.id] ?? {}).some(row => row.state === 'unknown_delivery' && !row.retiredAcp)) {
      fail(409, 'Сначала завершите текущую работу и сверьте неподтверждённые действия и сообщения');
    }
    if (item) {
      const receipt = sessions.readDelivery(s.id, item.clientMessageId, retryKey(attemptId))?.receipt;
      if (!receipt || receipt.id !== item.id || !['queued', 'dispatching'].includes(receipt.state)) fail(409, 'Доставка повтора изменилась');
    } else if (s.status !== 'idle' || sessions.isRunning(s.id) || sessions.executionQueued(s.id)) fail(409, 'Дождитесь простоя чата');
  }

  // Admission is read-only. Revalidate at the queue boundary, then replace
  // only the checklist. No command, tool result or success is replayed.
  async function retryChecklist(s, attemptId, item) {
    const record = current(s);
    assertRetryReady(s, record, attemptId, item);
    const attempt = record.interruptedChecklist ?? record.verification;
    const legacy = !attempt;
    const task = taskFor(s);
    const authority = authorityProof(task);
    const goalDigest = sha(JSON.stringify(record.requirements));
    const candidate = attempt?.candidate ?? { ...record.review.candidate, cwd: s.cwd };
    if (!record.requirements.every(r => record.requirementKeys?.[r.id]) || candidate.cwd !== s.cwd ||
        candidate.fingerprint !== record.methodFingerprint || attempt && attempt.goalDigest !== goalDigest) fail(409, 'Задача, критерии или область проверки изменились');
    if (record.needsReconciliation && (record.lastVerification?.attemptId !== attemptId ||
        record.lastVerification.tree !== treeProof(candidate))) fail(409, 'Прерванная попытка не соответствует снимку');
    const review = record.review;
    const round = task?.review;
    if (record.reviewRequired || record.reviewCount || record.reviewRequested || review) {
      if (!record.reviewRequired || !record.reviewCount || !review?.approved || review.revision !== record.revision ||
          review.policy !== reviewPolicy(s, record) || review.candidate?.fingerprint !== candidate.fingerprint ||
          review.completed?.length !== record.reviewCount || !review.completed.every(reviewer => reviewer.id && reviewer.id !== s.id &&
            reviewer.policy === review.policy && record.requirements.every(({ id }) =>
              reviewer.criteria?.some(c => c.id === id && c.key === record.requirementKeys[id]))) ||
          !round?.inputDigest || await retryReviewDigest(s, candidate).catch(() => null) !== round.inputDigest) {
        fail(409, 'Независимое ревью не подтверждает текущие требования и снимок');
      }
    }
    await unchanged(s, record);
    const live = await snapshot(s, false, { preserve: true });
    const command = checkFor(s.workspaceId);
    if (!live || live.fingerprint !== candidate.fingerprint || live.rootId !== candidate.rootId ||
        sessionScope(s) !== record.sessionScope || authorityProof(taskFor(s)) !== authority || taskFor(s)?.review !== round ||
        (command ? sha(command) : null) !== (attempt?.checkPolicy ?? null)) {
      fail(409, 'Снимок, область или команда проверки изменились. Сверьте результат и начните новую проверку.');
    }
    assertRetryReady(s, record, attemptId, item);
    const observations = legacy ? null : inspectChecklist(attempt, s, sessions.messages(s.id));
    if (observations?.unresolved) fail(409, 'Сначала сверьте незавершённые вызовы и несопоставленные отрицательные результаты');
    if (!item) return legacy;
    const old = record.lastVerification?.attemptId === attemptId ? record.lastVerification :
      { ...verifyScope(s, record, attempt, s), outcome: 'unknown', reason: 'Пользователь запросил повтор итоговой проверки' };
    const next = { ...record, needsReconciliation: undefined, interruptedChecklist: undefined, reason: undefined, carried: undefined,
      lastVerification: old, verification: null };
    if (legacy) {
      publish(s, { ...next, phase: 'implementing', revision: record.revision + 1, review: null, reviewRequested: true,
        authorityProof: authority, retryOf: attemptId });
      return;
    }
    const issues = retainFailures(s, record, attempt, observations.failures);
    const verification = { id: randomUUID(), retryOf: attemptId, revision: record.revision, planAttemptId: null, turn: s.turnCount,
      reviewInput: round?.inputDigest,
      goalDigest, taskProof: authority, candidate, at: Date.now(), checkPolicy: attempt.checkPolicy, procedures: [], resource: null, trees: null };
    publish(s, { ...next, phase: 'verifying', verification, issues });
  }

  function failure(s, record, attempt, outcomes, actor, reason, findings = []) {
    const scope = verifyScope(s, record, attempt, actor);
    const issues = updateVerificationIssues(record.issues, outcomes, scope);
    const open = openVerificationIssues({ issues });
    const issueIds = open.filter((issue) => issue.kind !== 'infrastructure').map(({ key }) => key).sort();
    const outcome = issueIds.length ? 'failed' : 'unknown';
    const key = sha(JSON.stringify([scope.tree, issueIds]));
    const canRepair = !nativeLead(s) && !s.readOnly && !s.archived && !s.stopping && s.status !== 'stopped' && !attempt.stopped &&
      issueIds.length > 0 && outcomes.some((item) => item.state === 'failed') && (record.repairRuns ?? 0) < 2 &&
      !record.repairKeys?.includes(key);
    const repairRuns = (record.repairRuns ?? 0) + Number(canRepair);
    const repair = canRepair ? { id: 'repair-' + sha(JSON.stringify([s.id, scope.revision, repairRuns, key])), issueIds, revision: record.revision } : null;
    const phase = repair ? 'implementing' : 'blocked';
    const note = open.length && !repair ? `${reason}. Остались открытые замечания. Автоматический повтор не назначен.` : reason;
    publish(s, { ...record, phase, reason: note, issues, verification: null, repair: repair ?? record.repair, repairRuns,
      repairKeys: repair ? [...(record.repairKeys ?? []), key] : record.repairKeys,
      lastVerification: { ...scope, outcome, reason: note,
        findings: findings.filter((item) => typeof item?.message === 'string').slice(0, 20)
          .map(({ severity, message }) => ({ severity, message: redactHistory(message).slice(0, 300) })) } });
    return { ...references(current(s)), phase, outcome, ...(repair ? { repair: repair.id } : {}) };
  }

  return {
    workAreaFor,
    assertFinishCurrent,
    async retryVerification(s, attemptId, clientMessageId) {
      const routeKey = retryKey(attemptId);
      const replay = () => {
        if (!sessions.readDelivery(s.id, clientMessageId)) return;
        return sessions.readDelivery(s.id, clientMessageId, routeKey) ?? fail(409, 'ID уже принадлежит другой доставке');
      };
      const prior = replay();
      if (prior) return prior;
      const record = current(s);
      let legacy;
      try { legacy = await retryChecklist(s, attemptId); }
      catch (error) {
        const concurrent = replay();
        if (concurrent) return concurrent;
        throw error;
      }
      const concurrent = replay();
      if (concurrent) return concurrent;
      assertRetryReady(s, record, attemptId);
      const text = legacy ? 'Повтори независимое ревью и итоговую проверку по прежним требованиям.' :
        'Повтори итоговую проверку по прежним требованиям.';
      return sessions.deliver(s.id, { from: 'user', text, clientMessageId, deliveryMode: 'queue', routeKey,
        verificationRetry: attemptId, executionText: [text,
          'Не редактируй файлы и не повторяй операции с побочными эффектами. Если исход действия неизвестен, остановись и сообщи об этом.',
          'Требования уже подготовлены. Вызови workflow_begin_verify. Если назначено независимое ревью, дождись одобрения и снова вызови workflow_begin_verify.',
          'Зарегистрируй новые workflow_expect для всех пунктов. Выполни только безопасные проверки на текущем снимке. Передай в workflow_verify все пункты со свежими результатами этого хода. Только после passed сдай worker_done.',
        ].join('\n') });
    },
    assertLiveInput,
    liveInputClear,
    noteSteer(s, items) {
      if (!nativeWork(s)) return;
      const queues = new Set(items.filter(ownLiveItem).map(item => item.id));
      if (!queues.size) return;
      const previous = liveInput[s.id];
      const next = { ...previous };
      for (const message of sessions.messages(s.id)) {
        if (queues.has(message.queueId) && message.kind === 'user' && message.from === 'user' &&
            message.deliveryVia === 'mcp' && message.deliveryState === 'completed' && !next[message.id]) {
          next[message.id] = { messageId: message.id, queueId: message.queueId, scope: inputScope(s) };
        }
      }
      if (Object.keys(next).length === Object.keys(previous ?? {}).length) return;
      liveInput[s.id] = next;
      try { store.commitDb(); }
      catch (error) {
        if (previous) liveInput[s.id] = previous;
        else delete liveInput[s.id];
        throw error;
      }
    },
    classifyLiveInput(s, decisions) {
      const record = current(s);
      if (awaitingReceipt(s)) fail(409, 'Дождитесь квитанции доставки сообщения текущего хода');
      const pending = new Map(pendingInput(s).map(item => [item.messageId, item]));
      const list = () => [...pending.keys()].slice(0, 48).map(messageId => ({ messageId }));
      if (!decisions.length) return { revision: record.revision, pending: list() };
      const messages = new Map(sessions.messages(s.id).map(message => [message.id, message]));
      const classified = { ...record.liveDecisions };
      const requirements = { ...record.liveCriteria };
      const accepted = [];
      let updated = false;
      for (const { messageId, kind, criteria, replaces = [] } of decisions) {
        const key = sha(JSON.stringify([kind, criteria, replaces]));
        if (classified[messageId]?.scope === inputScope(s) && classified[messageId].key === key) continue;
        const item = pending.get(messageId);
        const message = messages.get(messageId);
        if (!item || message?.queueId !== item.queueId || message.deliveryState !== 'completed') {
          fail(409, 'Нужен ID доставленного сообщения текущей задачи');
        }
        if (kind === 'requirement') {
          if (!criteria?.length || criteria.some(text => !text.trim() || redactHistory(text) !== text)) fail(400, 'Укажите проверяемые критерии');
          if (replaces.some(id => requirements[id]?.scope !== item.scope)) fail(409, 'Заменить можно только действующее требование текущей задачи');
          for (const id of replaces) delete requirements[id];
          requirements[messageId] = { scope: item.scope, criteria, sourceRefs: [{ messageId, fromLine: 1,
            toLine: message.text.split('\n').length, digest: sha(message.text) }] };
          accepted.push(message);
        } else if (criteria !== undefined || replaces.length) fail(400, 'Для контекста достаточно ID сообщения и kind');
        classified[messageId] = { key, scope: item.scope };
        pending.delete(messageId);
        updated = true;
      }
      if (!updated) return { revision: record.revision, pending: list(), duplicate: true };
      if (record.verification?.checking) fail(409, 'Дождитесь результата выполняемой проверки и повторите разбор сообщений');
      if (accepted.length) {
        const addresses = accepted.map(({ text }) => sddAddresses(text));
        const targets = addresses.flatMap(item => item.files);
        const directories = addresses.flatMap(item => item.directories);
        publish(s, { ...record, liveDecisions: classified, liveCriteria: requirements, liveReprepare: true,
          phase: 'preparing', revision: record.revision + 1, user: [...new Set([...(record.user ?? []), ...accepted.map(m => m.queueId)])],
          ...(targets.length ? { targets: [...new Set([...(record.targets ?? s.workflow.requiredSources ?? []), ...targets])] } : {}),
          ...(directories.length ? { changePaths: [...new Set([...(record.changePaths ?? s.workflow.requiredChangePaths ?? []), ...directories])] } : {}),
          requirements: [], verification: null, review: null, repair: null, carried: null,
          lastVerification: null, previousVerification: null, reason: 'Учтено новое требование. Подготовьте критерии текущей ревизии.' });
      } else {
        const previous = record.liveDecisions;
        record.liveDecisions = classified;
        if (v(s)) {
          try { store.commitDb(); }
          catch (error) { record.liveDecisions = previous; throw error; }
        } else publish(s, record);
      }
      return { revision: current(s).revision, pending: list(),
        outcome: accepted.length ? 'requirements_changed' : 'context_recorded' };
    },
    async readExternalSdd(s) {
      const record = v(s);
      if (!record?.externalSdd) return null;
      const read = await externalSource(s, record);
      if (v(s) !== record) fail(409, 'Ревизия постановки изменилась');
      return read;
    },
    detail(s, diagnostics = false) {
      if (!nativeWork(s) && s?.workflow?.intent !== 'draft-sdd') return null;
      const record = v(s) ?? blank();
      const facts = references(record);
      if (!diagnostics) return facts;
      const listed = linkedSources(s, record);
      const inventory = (record.sourceInventory?.filter((item) => item.kind && item.kind !== 'link') ??
        record.sources.map(({ kind, path }) => ({ kind, path }))).map((item) => {
        if (!item.observedAt || !/^https?:\/\//i.test(item.path)) return item;
        const current = readObservation(s, item.path, record);
        if (current.status !== 'read') return { ...item, status: 'unavailable', reason: current.reason, attemptedAt: current.attemptedAt };
        if (current.digest !== item.digest) return { ...item, status: 'stale', reason: 'Содержимое источника изменилось после подготовки' };
        return { ...item, observedAt: current.readAt };
      });
      const fromTracker = (taskFor(s)?.documentSources ?? s.workflow?.taskSnapshot?.documentSources ?? []).map((item) => ({ ...item, classification: 'required' }));
      return { ...facts, ...retryOffer(s, record), profile: record.profile, mode: record.method?.guidance.mode, risks: record.method?.guidance.risks,
        change: record.change ?? s.workflow?.change, authority: record.authority === 'user' ? null : record.authority,
        sources: [...inventory, ...fromTracker.filter((item) => !inventory.some(({ path, kind }) => path === item.path && kind === item.kind)),
          ...listed.filter((item) => !inventory.some(({ path }) => path === item.path))],
        skills: Object.entries(record.methodStages ?? {}).flatMap(([scope, rows]) =>
          rows.map(({ scope: _scope, contentBytes, nativeTurn, listed, ...row }) =>
            ({ ...presentMethod(row), id: `${scope}:${row.source ?? row.name}` }))) };
    },
    manualSkillContext(s) {
      if (!s || s.kind !== 'chat' || s.archived || s.virtual) return undefined;
      const scope = resolveMethodScope(s);
      if (!scope?.phase || scope.owner.archived) return undefined;
      const nativeRole = nativeWork(s) || s.sddParticipant || s.workflowVerifier ||
        s.workflow?.intent === 'draft-sdd' || s.role === 'reviewer';
      if (!nativeRole) return undefined;
      return { role: skillRole(s), phase: scope.phase === 'review-feedback' ? 'review' : scope.phase };
    },
    skillSelection(s, phase) {
      if (!smartEnabled(config, 'skills') || !nativeWork(s) || s.investigationOnly || s.acpRecovery ||
          s.blindReview || s.workflowVerifier || s.sddParticipant || s.workflow?.intent === 'draft-sdd' ||
          sessions.hooks?.workspaceToolAllowed?.(s, 'workflow_skill') === false) return;
      return stageSkillIndex(skillOptions(s), phase);
    },
    methodPrompt(s) {
      if (!smartEnabled(config, 'skills')) return null;
      const scope = methodScope(s);
      const offered = scope && offerMethod(scope.owner, s, scope.phase, 'prompt');
      if (offered || !scope?.phase || s.externalSessionId && s.turnCount > 1) return offered;
      const selection = this.skillSelection(s, scope.phase);
      if (!selection) return offered;
      return { text: '[harness] ' + selection.action + '\n' + JSON.stringify({
        skillPhase: selection.phase, catalogPreview: selection.items, more: !!selection.more }) };
    },
    methodObserved(s, tool) {
      if (!smartEnabled(config, 'skills')) return;
      const scope = methodScope(s);
      if (scope) offerMethod.observe(scope.owner, s, scope.phase, tool);
    },
    methodResponse(s, phase, { continuationOnly = false } = {}) {
      if (!s || s.investigationOnly || !smartEnabled(config, 'skills')) return undefined;
      const scope = continuationOnly ? methodScope(s) : { owner: s, phase };
      const result = scope && offerMethod(scope.owner, s, scope.phase, 'tool-response', undefined, { continuationOnly });
      if (!result) return undefined;
      const { confirm, release, ...context } = result;
      confirm?.();
      return context;
    },
    async beginTurn(s, items) {
      const retry = items.find(item => item.verificationRetry);
      if (retry) {
        try {
          if (items.length !== 1 || retry.from !== 'user') fail(409, 'Проверку нужно начать отдельным ходом');
          await retryChecklist(s, retry.verificationRetry, retry);
        } catch (error) {
          return 'Повтор проверки не запущен. ' + (error.status === 409 ? error.message : 'Не удалось сверить состояние задачи.');
        }
        return;
      }
      if (!nativeWork(s)) {
        if (s.workflow?.intent === 'draft-sdd' && !v(s)) publish(s, { ...blank(), profile: 'STANDARD',
          method: taskIntakeMethod(methodRequest(s, { mode: 'draft-sdd' })),
          ...(s.workflow.missingResource ? { missingResource: s.workflow.missingResource } : {}) });
        return;
      }
      const previous = v(s);
      const fresh = items.filter((item) => item.from === 'user' && !item.planUserInput && !item.recorded && !previous?.user?.includes(item.id));
      // An explanation is answered by the provider. Keep the accepted revision
      // only while its scope, sources and working tree still match.
      const requirements = fresh.filter(item => !statusIntent(item) && !(previous?.phase === 'done' &&
        !item.answerTo && !item.executionText && !item.agentMessage && !item.options &&
        simpleWorkQuestion(item.requestText ?? item.text ?? '')));
      const local = previous && items.length && items.every(statusIntent);
      const onlyStatus = local && items.every((item) => statusIntent(item) === 'status');
      if (local && previous.needsReconciliation) {
        return retryOffer(s, previous) ? statusReply(previous) + ' Сверьте действия и запустите повторную проверку в разделе «Обзор».' : reconcileHint;
      }
      const conflict = unresolved(s, previous, fresh);
      const answered = conflict && humanAnswer(s, conflict);
      if (conflict && !answered && (conflict.questionId || !requirements.some((item) => !item.answerTo && item.text?.trim() &&
        !item.text.trim().endsWith('?') && !conflict.prior.includes(clarificationDigest(item.text))))) {
        const waiting = previous.conflict ? previous : { ...previous, conflict, requirements: [], verification: null, carried: null };
        if (waiting !== previous) publish(s, waiting);
        if (local) return statusReply(waiting);
        return;
      }
      if (previous && !answered && !fresh.length && !local) return;
      const scope = sessionScope(s);
      let baseline;
      let drift = false;
      if (previous && !answered && !requirements.length) {
        const checked = previous.verification;
        drift = (!!previous.sessionScope && previous.sessionScope !== scope) ||
          (!!checked?.passed && !treeProof(checked.candidate, checked.trees));
        if (!drift) drift = !await unchanged(s, previous).then(() => true, () => false);
        if (!drift && checked?.candidate) {
          baseline = await snapshot(s, true);
          drift = checked.candidate.cwd !== s.cwd || !baseline || baseline.fingerprint !== checked.candidate.fingerprint;
        } else if (!drift && checked?.trees?.length) {
          const trees = await this.acceptedTrees(s).catch(() => null);
          drift = treeProof(null, trees) !== treeProof(null, checked.trees);
        }
        if (v(s) !== previous || sessionScope(s) !== scope) return this.beginTurn(s, items);
        if (!drift) {
          if (local && retryOffer(s, previous)) return 'Итоговая проверка не завершена. Сверьте действия в ленте и выберите «Повторить проверку» в разделе «Обзор».';
          return local && (onlyStatus || ['done', 'verifying', 'reviewing'].includes(previous.phase)) ? statusReply(previous) : undefined;
        }
      }
      if (!nativeLead(s) && baseline === undefined) baseline = await snapshot(s, true);
      if (v(s) !== previous || sessionScope(s) !== scope) return this.beginTurn(s, items);
      const prior = previousVerification(previous);
      const record = {
        ...blank((previous?.revision ?? 0) + 1), ...(previous ? { profile: previous.profile, followUp: true } : {}),
        ...(previous?.liveDecisions ? { liveDecisions: previous.liveDecisions, liveCriteria: previous.liveCriteria } : {}),
        sessionScope: scope, user: [...(previous?.user ?? []), ...fresh.map((item) => item.id)],
        ...(previous?.reviewRequested ? { reviewRequested: true } : {}),
        ...(previous?.firstCritical ? { firstCritical: true } : {}),
        ...(previous?.risks ? { risks: previous.risks } : previous?.method?.guidance?.risks ? { risks: previous.method.guidance.risks } : {}),
        ...(prior ? { previousVerification: prior } : {}), ...(baseline !== undefined ? { baseline } : {}),
        ...(previous?.goalConditions ? { goalConditions: previous.goalConditions } : {}),
        ...(previous?.coverage ? { coverage: previous.coverage } : {}),
        ...(previous?.workScope && !requirements.length && !answered ? { workScope: previous.workScope } : {}),
        ...(previous?.verifyProcedure && !previous.defaultVerify ? { verifyProcedure: previous.verifyProcedure } : {}),
        ...(previous?.verifyRequired ? { verifyRequired: true } : {}),
        ...(previous?.validateProcedure ? { validateProcedure: previous.validateProcedure } : {}),
        ...(previous?.validateRequired ? { validateRequired: true } : {}),
        ...(previous?.issues ? { issues: previous.issues } : {}),
      };
      record.sourceFloor = sourceMessageFloor(s, { ...record, sourceFloor: previous?.sourceFloor });
      const addresses = requirements.map(({ text }) => sddAddresses(text));
      const selected = addresses.flatMap(({ files }) => files);
      const changePaths = addresses.flatMap(({ directories }) => directories);
      record.targets = selected.length || changePaths.length ? [...new Set(selected)] : previous?.targets;
      record.changePaths = selected.length || changePaths.length ? [...new Set(changePaths)] : previous?.changePaths ?? s.workflow.requiredChangePaths ?? [];
      record.method = taskIntakeMethod(methodRequest(s, {
        mode: s.plan?.access === 'read' ? 'draft-sdd' : 'normal', taskRequirements: !!s.taskId || !!record.targets?.length || !!record.changePaths.length,
      }));
      if (drift) record.reason = 'Снимок, область или источник изменились. Нужно заново подготовить и проверить результат.';
      if (previous?.phase === 'done') s.report = null;
      publish(s, record);
      if (onlyStatus) return statusReply(record);
    },
    recover() {
      for (const [id, record] of Object.entries(state)) {
        const session = sessions.find(id);
        if (session?.workflow?.documentAction) continue;
        if (session && record.phase !== 'done' && record.verification?.passed && record.verification.evidenceVersion !== 1) {
          const reason = 'Для завершения нужна проверка с подтверждёнными результатами по пунктам';
          publish(session, { ...record, phase: 'blocked', reason, verification: null, previousVerification: previousVerification(record),
            lastVerification: { ...verifyScope(session, record, record.verification, session), outcome: 'unknown', reason } });
        } else if (session && (record.verification?.checking || (record.phase === 'verifying' && record.verification && !sessions.isRunning(record.verification.verifier ?? session.id)))) {
          const reason = interruptedCheck;
          publish(session, { ...record, phase: 'blocked', reason, needsReconciliation: true, verification: null,
            interruptedChecklist: retryOffer(session, record) ? record.verification : null,
            lastVerification: { ...verifyScope(session, record, record.verification, session), outcome: 'unknown', reason } });
        } else if (session) {
          const retry = retryOffer(session, record);
          const summary = session.nativeWorkflow;
          if (summary?.phase !== record.phase || summary?.revision !== record.revision ||
              record.needsReconciliation && summary?.reason === interruptedCheck && !retry ||
              summary?.retryAttemptId !== retry?.retryAttemptId) publish(session, record);
        }
      }
    },
    holdConflict(s, question, expectedRevision) {
      const record = current(s);
      if (record.revision !== expectedRevision || ['done', 'failed'].includes(record.phase)) fail(409, 'Ревизия постановки изменилась');
      publish(s, { ...record, phase: 'blocked', conflict: { ...captureConflict(s), at: question.at, questionId: question.id },
        requirements: [], verification: null, carried: null,
        reason: conflictPrefix + redactHistory(question.question.text).slice(0, 240) });
    },
    async prepare(s, args) {
      assertLiveInput(s);
      let record = current(s);
      if (record.needsReconciliation) fail(409, 'Сначала сверьте исход прерванной проверки');
      const preparationBaseline = record.liveReprepare && record.baseline && !nativeLead(s) ? await snapshot(s) : record.baseline;
      const conflict = unresolved(s, record);
      if (conflict) {
        if (!record.conflict) publish(s, { ...record, conflict, requirements: [], verification: null });
        // A blocking question may be answered while the same provider turn is still running.
        await this.beginTurn(s, []);
        record = current(s);
        if (record.conflict) fail(409, 'Нужен ответ пользователя на конфликт требований');
      }
      const completingCoverage = nativeLead(s) && !!args.coverage && !record.coverage && record.phase === 'implementing' &&
        !planFor(s.id) && !childrenFor(s.id).length;
      const retiringInTurn = nativeLead(s) && record.coverage && record.phase === 'implementing' && !args.conflict &&
        Array.isArray(args.coverage?.retire) && args.coverage.retire.length > 0;
      if (!['preparing', 'blocked'].includes(record.phase) && !completingCoverage && !retiringInTurn) fail(409, 'Подготовка уже зафиксирована');
      if (args.conflict) {
        publish(s, { ...record, phase: 'blocked', conflict: captureConflict(s), requirements: [], verification: null,
          reason: conflictPrefix + redactHistory(String(args.conflict)).slice(0, 240) });
        return this.detail(s);
      }
      const ids = [...new Set(args.workspaceIds || [])];
      if ((retiringInTurn || record.liveReprepare && record.workspaceIds) &&
          JSON.stringify([...ids].sort()) !== JSON.stringify([...record.workspaceIds].sort())) {
        fail(409, 'Отмена пункта в текущем ходе сохраняет область плана');
      }
      if (nativeLead(s) && (!ids.length || ids.some((id) => !projects().some((ws) => ws.id === id)))) fail(400, 'Выберите точные ID зарегистрированных проектов');
      if (!nativeLead(s)) {
        if (plainWorkspace(s) && record.baseline?.kind !== 'plain') fail(409, 'Нет исходного снимка проекта без Git');
        if (!record.baseline && !projects().some(ws => ws.id === s.workspaceId)) fail(403, 'Нужен зарегистрированный проект');
      }
      const scoped = s.workRoute?.workspaceIds ?? [];
      if (scoped.length && ids.some((id) => !scoped.includes(id))) fail(403, 'Репозиторий вне выбранной области');
      if (!nativeLead(s) && ids.some((id) => id !== s.workspaceId)) fail(403, 'Чужой репозиторий вне области исполнителя');
      const automaticSdd = s.workflow.automaticSdd;
      let historical;
      if (automaticSdd?.external || automaticSdd?.specPr) {
        try {
          historical = await externalSource(s, record, { change: args.change, referencePaths: args.referencePaths });
          if (historical.changeCandidates) {
            const reason = 'В PR изменено несколько комплектов OpenSpec. Сверьте задачу и укажите один change.';
            publish(s, { ...record, phase: 'blocked', reason });
            return { ...this.detail(s), needsChange: true, changeCandidates: historical.changeCandidates, reason };
          }
        } catch (error) {
          if (v(s) !== record && v(s)) fail(409, 'Ревизия постановки изменилась');
          const reason = [403, 409].includes(error.status) ? error.message : 'Внешний комплект OpenSpec недоступен для чтения';
          publish(s, { ...record, phase: 'blocked', requirements: [], verification: null, reason });
          return { ...this.detail(s), needsChange: true, changeCandidates: [], reason };
        }
      }
      const plainRoots = {};
      if (nativeLead(s)) {
        for (const ws of projects().filter(ws => ids.includes(ws.id) && isPlainProject(ws))) {
          plainRoots[ws.id] = (await plainFolderIdentity(ws)).rootId;
        }
      }
      if (!Array.isArray(args.sources) || args.sources.length > Math.max(12, s.workflow.requiredSources?.length ?? 0) || !Array.isArray(args.criteria) || !args.criteria.length ||
        args.criteria.length > 48 || args.criteria.some((item) => typeof item !== 'string' || !item.trim() || item.length > 360)) fail(400, 'Нужны источники и непустые поштучные критерии');
      const cwd = nativeLead(s) && ids.length === 1 ? projects().find((ws) => ws.id === ids[0]).path : s.cwd;
      let authority = taskFor(s);
      await confirmLinkedTask(s, record);
      if (authority && refreshTask) {
        try {
          authority = await refreshTask(authority);
        } catch {
          if (v(s) !== record && v(s)) fail(409, 'Ревизия постановки изменилась');
          const sourceInventory = (authority.documentSources ?? []).map((item) => ({ ...item, status: 'unavailable' }));
          const reason = 'Не удалось обновить задачу и её источники в OneWork';
          publish(s, { ...record, phase: 'blocked', sourceInventory, reason });
          fail(409, reason);
        }
      }
      const needsCoverage = nativeLead(s) && (ids.length > 1 || record.coverage || args.coverage != null);
      if (needsCoverage && !record.coverage && !args.coverage) fail(409, 'Разберите исходные сообщения и укажите coverage перед допуском плана');
      const coverage = needsCoverage && prepareCoverage(sessions.messages(s.id), record.user, record.coverage, args.coverage ?? {}, ids);
      const sourceFloor = sourceMessageFloor(s, record);
      const discovered = authority?.documentSources ?? s.workflow.taskSnapshot?.documentSources ?? [];
      const references = linkedSources(s, { ...record, sourceFloor }, authority);
      const related = (authority?.sourceSnapshot ?? s.workflow.taskSnapshot)?.related ?? [];
      if ((authority?.sourceSnapshot ?? s.workflow.taskSnapshot)?.linksStatus === 'unavailable' ||
          related.some((item) => item.status === 'unavailable' || item.kind && !item.description?.trim() && !item.sources?.length)) {
        const reason = 'Связанная задача с обязательным источником СА или SDD недоступна';
        if (v(s) !== record && v(s)) fail(409, 'Ревизия постановки изменилась');
        publish(s, { ...record, phase: 'blocked', reason, sourceInventory: [...discovered, ...references] });
        fail(409, reason);
      }
      if (args.sources.some((entry) => !entry || typeof entry.path !== 'string')) fail(400, 'Источник должен содержать путь');
      const configuredTargets = s.workflow.requiredSources ?? [s.workflow.requiredSource].filter(Boolean);
      const targets = [...new Set([...(record.targets ?? configuredTargets),
        ...configuredTargets.filter(target => s.workflow.requiredSourceDigests?.[target])])];
      const gitSources = args.sources.filter(entry => entry.revision != null &&
        (/^openspec[\\/]changes[\\/]/i.test(entry.path) || !/\.(?:md|txt)$/i.test(entry.path) || /^https?:/i.test(entry.path)));
      if (gitSources.length) {
        const entry = gitSources[0];
        const repo = projects().find(ws => ws.id === entry.workspaceId && ws.isGit);
        // The exact member path is checked against the pinned inventory below.
        const changePath = /^openspec\/changes\/([a-z0-9_-]+)(?:\/.+\.md)?$/;
        const changeId = changePath.exec(entry.path)?.[1];
        const request = sessions.messages(s.id).find(m => m.kind === 'user' && m.from === 'user' &&
          !m.answerTo && !m.agentMessage && !m.imported && record.user?.includes(m.queueId));
        if ((!s.atRoot || !nativeLead(s)) && !historical || s.parentId || !repo || !request || !changeId ||
            typeof entry.revision !== 'string' || gitSources.some(e => e.workspaceId !== entry.workspaceId ||
              e.kind !== 'sdd' || e.required === false || e.revision !== entry.revision ||
              changePath.exec(e.path)?.[1] !== changeId)) {
          fail(409, 'Укажите один внешний SDD из зарегистрированного проекта с точной ревизией и путём openspec/changes/<change>');
        }
        const selected = await readGitChange({ repository: repo.name, change: changeId, revision: entry.revision,
          referencePaths: args.referencePaths ?? pinnedReferences(historical?.externalSdd ?? record.externalSdd),
          sourceMessageId: historical?.externalSdd.sourceMessageId ?? request.id });
        if (historical && historical.externalSdd.digest !== selected.externalSdd.digest)
          fail(409, 'Переданная ревизия SDD не совпадает с исходным поручением. Сверьте проект, изменение и коммит.');
        historical ??= selected;
        if (gitSources.some(e => e.path !== 'openspec/changes/' + changeId && !historical.artifacts.some(a => a.path === e.path))) {
          fail(409, 'Указанный файл отсутствует в комплекте SDD на этой ревизии');
        }
        if (historical.externalSdd.workspaceId !== entry.workspaceId ||
            record.externalSdd && record.externalSdd.digest !== historical.externalSdd.digest) fail(409, 'Источник SDD изменился');
      }
      const requested = new Map([...args.sources.filter(entry => !gitSources.includes(entry)).map((entry) => {
        const classification = references.find(({ path }) => path === entry.path)?.classification;
        if (classification === 'not-applicable' || classification === 'reference' && entry.required !== true) return { ...entry, required: false };
        return entry;
      }), ...discovered.filter((item) => item.required)]
        .map((entry) => [entry.kind + ':' + entry.path, entry]));
      if (!requested.size && !gitSources.length && !historical && targets.length === 1 &&
          /\.(?:md|txt)$/i.test(targets[0]) && !/^(?:https?:|openspec[\\/]changes[\\/])/i.test(targets[0])) {
        requested.set('sdd:' + targets[0], { kind: 'sdd', path: targets[0], required: true });
      }
      if (requested.size > 12) fail(409, 'Разделите задачу с большим числом источников');
      const externalSdd = historical?.externalSdd;
      if (args.referencePaths != null && !externalSdd) fail(400, 'referencePaths применимы только к закреплённому комплекту OpenSpec.');
      if (externalSdd && ([...requested.values()].some(entry => entry.kind === 'sdd' && entry.required !== false) ||
        (record.changePaths ?? s.workflow.requiredChangePaths ?? []).length || (record.targets ?? s.workflow.requiredSources ?? []).length ||
        s.workflow.requiredSource || related.some(item => item.kind === 'sdd'))) {
        fail(409, 'Поручение содержит другой обязательный источник SDD. Подтвердите единственный комплект OpenSpec.');
      }
      const attempts = await Promise.allSettled([...requested.values()].map((entry) => source(s, entry, cwd, { sourceFloor })));
      const sourceInventory = [...requested.values()].map((entry, index) => {
        const loaded = attempts[index];
        const classification = entry.required === false ? references.find((item) => item.path === entry.path)?.classification ?? 'reference' : 'required';
        return { kind: entry.kind, path: entry.path, ...(entry.label ? { label: entry.label } : {}), classification,
          required: entry.required !== false, ...(loaded.status === 'fulfilled'
            ? { status: 'read', digest: loaded.value.digest, ...(loaded.value.observedAt ? { observedAt: loaded.value.observedAt } : {}) }
            : { status: 'unavailable', reason: loaded.reason.message }) };
      });
      sourceInventory.push(...references.filter((item) => !sourceInventory.some((entry) => entry.path === item.path)));
      const missing = attempts.find((item, index) => item.status === 'rejected' && sourceInventory[index].required);
      if (missing) {
        if (v(s) !== record && v(s)) fail(409, 'Ревизия постановки изменилась');
        publish(s, { ...record, phase: 'blocked', reason: missing.reason.message, sourceInventory, sourceFloor });
        throw missing.reason;
      }
      const entries = attempts.flatMap((item, index) => item.status === 'fulfilled' && sourceInventory[index].required ? [item.value] : []);
      if (externalSdd) {
        for (const [index, artifact] of historical.artifacts.entries()) {
          const address = 'git:' + externalSdd.repository + '@' + externalSdd.commit + ':' + artifact.path;
          const artifactDigest = externalSdd.artifacts[index].sha256;
          entries.push({ kind: 'sdd', path: address, digest: artifactDigest,
            lines: normativeLines(artifact.text, 'sdd', artifact.path, artifact.artifactId) });
          sourceInventory.push({ kind: 'sdd', path: address, digest: artifactDigest, status: 'read', classification: 'required', required: true });
        }
      }
      for (const item of related) if (item.kind && item.description?.trim()) {
        const address = 'OneWork:' + item.key;
        entries.push({ kind: item.kind, path: address, digest: sha(item.description), lines: normativeLines(item.description, item.kind, '') });
        sourceInventory.push({ kind: item.kind, path: address, status: 'read', classification: 'required', required: true,
          observedAt: (authority?.sourceSnapshot ?? s.workflow.taskSnapshot).readAt, digest: sha(item.description) });
      }
      const changes = new Map(entries.filter((entry) => entry.changeDirectory).map((entry) => [entry.changeDirectory, entry]));
      if (changes.size > 1) fail(409, 'Несколько каталогов OpenSpec change: уточните, какой относится к задаче');
      let { change = null, changeDirectory = null } = changes.values().next().value ?? {};
      if (externalSdd) change = externalSdd.change ?? null;
      const named = new Set(entries.map((entry) => entry.change ?? entry.mentionedChange).filter(Boolean));
      if (externalSdd && change) named.add(change);
      if (named.size > 1) fail(409, 'Несколько OpenSpec change: уточните, какой относится к задаче');
      if (automaticSdd && entries.some(({ mentionedChange }) => mentionedChange)) {
        publish(s, { ...record, phase: 'blocked', requirements: [], verification: null, sourceInventory,
          reason: 'Не подтверждены происхождение и версия внешнего комплекта OpenSpec' });
        return { ...this.detail(s), needsChange: true, changeCandidates: [] };
      }
      if (args.change != null) {
        if (typeof args.change !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(args.change) || args.change.toLowerCase() === 'archive' ||
          (named.size && !named.has(args.change))) fail(409, 'Указанный change не совпадает с выбранным SDD');
      }
      const directories = record.changePaths ?? s.workflow.requiredChangePaths ?? [];
      for (const address of directories) {
        const pinned = await source(s, { kind: 'sdd', path: address }, cwd, { directory: true });
        if ((changeDirectory && !samePath(changeDirectory, pinned.changeDirectory)) || args.change && args.change !== pinned.change ||
            named.size && !named.has(pinned.change)) fail(409, 'Укажите один точный каталог OpenSpec change');
        ({ change, changeDirectory } = pinned);
      }
      if (args.change && !change && !automaticSdd && entries.some(({ kind }) => kind === 'sdd')) {
        ({ change, changeDirectory } = await source(s, { kind: 'sdd', path: `openspec/changes/${args.change}` }, cwd, { directory: true }));
      }
      if (automaticSdd?.change && change && automaticSdd.change !== change) {
        fail(409, 'Подтвердите именно указанный пользователем OpenSpec change');
      }
      const automaticVerify = !!externalSdd?.change || !!automaticSdd && (!!change || !!automaticSdd.change || named.size > 0 || args.change != null);
      let wholeChange;
      if (changeDirectory && (automaticVerify || directories.length || !targets.length)) {
        const proof = await changeArtifacts({ change, changeDirectory });
        for (const [file, digest, artifactId] of proof.files) {
          const address = path.join(changeDirectory, file);
          const scanned = await source(s, { kind: 'sdd', path: address }, cwd, { expectedFile: address, artifactId });
          if (digest && scanned.digest !== digest) fail(409, 'Комплект OpenSpec изменился во время чтения');
          const present = entries.find(entry => entry.file && samePath(entry.file, address) && entry.kind === 'sdd');
          if (present && present.digest !== scanned.digest) fail(409, 'Комплект OpenSpec изменился во время чтения');
          if (present && artifactId) present.lines = scanned.lines;
          if (!present) {
            entries.push(scanned);
            sourceInventory.push({ kind: 'sdd', path: scanned.path, digest: scanned.digest, status: 'read', classification: 'required', required: true });
          }
        }
        wholeChange = proof;
        if (entries.length > 40) fail(409, 'Разделите задачу с большим числом источников');
      }
      const sd = entries.some((entry) => entry.kind === 'sdd');
      const sa = entries.some((entry) => entry.kind === 'sa');
      if ((s.workflow.intent === 'implement-sdd' || targets.length) && !sd && !automaticVerify) fail(409, 'Сначала прочитайте указанный SDD');
      for (const target of targets) {
        const pinned = await source(s, { kind: 'sdd', path: target }, cwd, { sourceFloor });
        const digest = s.workflow.requiredSourceDigests?.[target] ?? pinned.digest;
        if (!entries.some((entry) => entry.kind === 'sdd' && entry.digest === digest &&
          (pinned.file ? entry.file && samePath(entry.file, pinned.file) : !entry.file && entry.path === pinned.path))) {
          fail(409, 'Подтвердите каждый указанный источник SDD');
        }
      }
        if (v(s) !== record && v(s)) fail(409, 'Ревизия постановки изменилась');
      const planNode = planNodeFor(s);
      if (planNode?.plainBaseline && !record.followUp && record.baseline?.fingerprint !== planNode.plainBaseline.fingerprint) {
        fail(409, 'Входной снимок папки изменился до начала работы узла');
      }
      const admittedCriteria = planNode?.acceptance ?? [];
      const liveMessages = liveInput[s.id] ?? {};
      const goalConditions = explicitGoalConditions(sessions.messages(s.id).filter((m) =>
        !liveMessages[m.id] && (!m.queueId || record.user?.includes(m.queueId))), authority?.description || s.workflow.taskSnapshot?.description, args.criteria, record.goalConditions, nativeLead(s) ? planFor(s.id) : undefined);
      const liveCriteria = liveCriteriaFor(s, record);
      const criteria = [...new Set([...args.criteria, ...admittedCriteria, ...goalConditions.map((item) => item.criterion),
        ...liveCriteria.flatMap(item => item.criteria)])];
      const required = criteria.map((text, index) => {
        const sourceRefs = liveCriteria.filter(item => item.criteria.includes(text)).flatMap(item => item.sourceRefs);
        return { id: `task:${index + 1}`, text: redactHistory(text).slice(0, 360), ...(sourceRefs.length ? { sourceRefs } : {}) };
      });
      for (const [index, entry] of entries.entries()) {
        for (const item of entry.lines) required.push({ id: `${entry.kind}:${index + 1}:${item.line}`, text: item.text, source: { path: entry.path, line: item.line } });
      }
      if (coverage) for (const item of coverage.requirements) {
        required.push({ id: 'coverage:' + item.id, text: item.criterion, sourceRefs: item.sourceRefs });
      }
      if (required.length > 120) {
        const covered = coverage ? coverage.requirements.length : 0;
        const documents = required.length - criteria.length - covered;
        fail(409, `Получено ${required.length} пунктов при лимите 120 (критерии ${criteria.length}, документы ${documents}, покрытие ${covered}). Уберите дубли или разделите работу на проверяемые этапы без потери требований.`);
      }
      if (args.workScope != null && !nativeLead(s)) fail(403, 'Границы команды задаёт только ведущий чат');
      const priorScope = record.workScope ?? (nativeLead(s) ? planFor(s.id)?.workScope : undefined);
      const scopedTeam = nativeLead(s) && !s.investigationOnly && s.approvalMode !== 'plan' && workAreaFor(s, ids).length > 0;
      const boundaries = args.workScope ?? priorScope;
      if (scopedTeam && !boundaries) fail(409, 'Для выбранных проектов укажите workScope в workflow_prepare');
      const workScope = boundaries && prepareWorkScope(boundaries, ids,
        [...criteria, ...(coverage?.requirements ?? []).map(item => item.criterion)], priorScope);
      if (workScope) assertTransferablePaths(workScope.flatMap(row => row.writePaths ?? []), config.git?.excludeFromCommit ?? []);
      for (const area of workScope ?? []) if (plainRoots[area.workspaceId]) {
        assertPlainPaths(area.writePaths ?? [], config.git?.excludeFromCommit);
      }
      let requestedVerify = new Set();
      let requestedValidate = new Set();
      for (const message of sessions.messages(s.id)) {
        if (message.kind !== 'user' || message.from !== 'user' || typeof message.text !== 'string' ||
            message.queueId && !record.user?.includes(message.queueId)) continue;
        const verifyNames = new Set();
        const validateNames = new Set();
        const required = /(?:^|[.!?;,\n]|\s(?:и|затем|потом|and|then)\s+)\s*(?:(?:обязательно\s+)?(?:выполни|запусти|используй|проверь\s+через|run|require)|обязательно|обязательная\s+(?:проверка|процедура))\s+/giu;
        const commands = [...message.text.matchAll(required)].map(match => message.text.slice(match.index + match[0].length));
        if (message.answerTo && !commands.length) commands.push(message.text.trim());
        for (let rest of commands) {
          while (rest) {
            const procedure = /^[\x60"«]?\/?((?:opsx|openspec)[-:](?:verify|validate)(?:-change)?)[\x60"»]?(?=$|[\s.,!?])/iu.exec(rest);
            if (!procedure) break;
            const name = procedure[1].toLowerCase();
            rest = rest.slice(procedure[0].length);
            if (!/^\s*,?\s*(?:если\s+(?:есть|доступн)|при наличии|if available)/iu.test(rest)) {
              (name.includes('validate') ? validateNames : verifyNames).add(name);
            }
            const join = /^\s*(?:,|и|and)\s+/iu.exec(rest);
            if (!join) break;
            rest = rest.slice(join[0].length);
          }
        }
        if (verifyNames.size) requestedVerify = verifyNames;
        if (validateNames.size) requestedValidate = validateNames;
      }
      const selectedNames = new Set([...(requestedVerify.size || record.defaultVerify ? requestedVerify : [record.verifyProcedure]), args.verifyProcedure].filter(value => value != null));
      const validations = new Set([...(requestedValidate.size ? requestedValidate : [record.validateProcedure]), args.validateProcedure].filter(value => value != null));
      if ([...selectedNames].some((name) => typeof name !== 'string' || !/^(?:opsx[-:]verify|openspec[-:]verify(?:-change)?)$/.test(name))) {
        fail(400, 'Укажите точное имя процедуры OpenSpec verify');
      }
      if (selectedNames.size > 1) fail(409, 'Уточните, какая процедура OpenSpec verify обязательна');
      const defaultVerify = !selectedNames.size && !!change && !!(authority?.sourceSnapshot || s.workflow.taskSnapshot);
      const [verifyProcedure = defaultVerify ? 'opsx-verify' : undefined] = selectedNames;
      if ([...validations].some(name => typeof name !== 'string' || !/^(?:opsx[-:]validate|openspec[-:]validate-change)$/.test(name))) {
        fail(400, 'Укажите точное имя процедуры OpenSpec validate');
      }
      if (validations.size > 1) fail(409, 'Уточните, какая процедура OpenSpec validate обязательна');
      const [validateProcedure] = validations;
      const verifyRequired = automaticVerify || !!verifyProcedure || record.verifyRequired === true || args.verifyRequired === true;
      const validateRequired = !!validateProcedure || record.validateRequired === true || args.validateRequired === true;
      const openSpec = verifyRequired || validateRequired || !!change || args.change != null || entries.some(({ change, mentionedChange }) => change || mentionedChange);
      const paths = [...new Set([...(planNode?.writePaths ?? []), ...(args.paths ?? [])])];
      if (record.baseline?.kind === 'plain' || ids.length === 1 && plainRoots[ids[0]]) checkPlainPaths(cwd, paths);
      const method = taskMethod({ cwd, paths, risks: [...(record.risks ?? record.method?.guidance?.risks ?? []), ...(args.risks ?? [])],
        firstCritical: record.firstCritical === true,
        requestedCrossReview: args.independentModel === true, preferences: config.orchestration,
        requiredReview: args.reviewRequired === true || record.reviewRequested === true,
        existingProfile: record.profile, profileFloor: [s.workflow.profile, args.profile],
        request: methodRequest(s, { openSpec, mode: sd || args.change ? 'sdd' : record.followUp ? 'follow-up' : 'normal', taskRequirements: !!(authority || s.workflow.taskSnapshot),
          hasSpecification: sa || sd, ambiguous: args.obvious === false,
          defect: openVerificationIssues(record).some((issue) => issue.kind !== 'infrastructure'),
          independentTracks: nativeLead(s) ? ids.length : 0, obvious: args.obvious, estimatedLines: args.estimatedLines }) });
      if (method.guidance.scope.confirmExpansion) fail(409, 'Пути реализации требуют согласования области');
      let pendingVersions = record.liveReprepare ? record.pendingVersions : undefined;
      if (!nativeLead(s) && record.baseline?.kind === 'plain') {
        if ((await snapshot(s)).fingerprint !== preparationBaseline?.fingerprint) fail(409, 'Файлы проекта изменились до фиксации источников');
      } else if (!nativeLead(s) && record.baseline && !pendingVersions) {
        const root = method.guidance.scope.root;
        const pending = (await pendingFiles(root)).slice(0, 200);
        const tracked = pending.filter(file => file.x !== '?' && file.status !== 'R');
        const counts = new Map((await lineStats(root, { files: tracked })).files.map(({ path, added, removed }) =>
          [path, added != null && removed != null ? added + removed : null]));
        pendingVersions = [];
        for (const file of pending) {
          const version = await pendingVersion(root, file);
          pendingVersions.push([file.path, version, version && counts.get(file.path)]);
        }
      }
      if (!nativeLead(s) && record.baseline?.kind !== 'plain' && record.baseline &&
          (!preparationBaseline || (await snapshot(s))?.fingerprint !== preparationBaseline.fingerprint)) {
        fail(409, 'Рабочее дерево изменилось до фиксации источников');
      }
      const profile = method.profile;
      const provedAuthority = authorityProof(authority);
      const preparedScope = sha(JSON.stringify([sessionScope(s), [...ids].sort(), [...new Set(paths.filter((file) => typeof file === 'string' && file.trim()).map((file) => path.resolve(cwd, file)))].sort(),
        provedAuthority, changeDirectory, profile, verifyRequired, verifyProcedure, validateRequired, validateProcedure, method.reviewCount,
        ...(s.workflow.taskSnapshot ? [s.workflow.taskSnapshot.digest] : []),
        ...(externalSdd ? [externalSdd.digest, externalSdd.sourceMessageId] : [])]));
      const requirementKeys = Object.fromEntries(required.map((item, index) => [item.id,
        sha(JSON.stringify(item.source || item.sourceRefs ? [item.source ?? item.sourceRefs, item.text] : criteria[index]))]));
      const prior = record.previousVerification;
      let carried;
      if (prior?.tree && prior.scope === preparedScope && prior.sources === sourceProof(entries)) {
        const candidate = !nativeLead(s) && await snapshot(s);
        const trees = nativeLead(s) && await this.acceptedTrees(s).catch(() => null);
        const tree = treeProof(candidate ? { ...candidate, cwd: s.cwd } : null, trees);
        if (tree === prior.tree) carried = Object.fromEntries(prior.items.filter(({ id }) =>
          prior.keys?.[id] && prior.keys[id] === requirementKeys[id]).map((item) => [item.id, item]));
      }
      // Carried observations are a starting point only. The new revision still needs its own verification.
      if (carried && required.every(({ id }) => carried[id]?.evidence) && !openVerificationIssues(record).length) {
        method.guidance.capability = 'preserve-and-verify';
      }
      const next = { ...record, liveReprepare: undefined, goalConditions, ...(coverage ? { coverage } : {}), ...(workScope && { workScope }),
        ...(retiringInTurn ? { revision: record.revision + 1, review: null } : {}),
        change, changeDirectory, wholeChange, externalSdd, automaticVerify, verifyRequired, verifyProcedure, defaultVerify, validateRequired, validateProcedure, phase: 'implementing',
        reason: undefined, warning: undefined, missingResource: undefined, profile, method,
        risks: method.guidance.risks, methodPaths: paths, pendingVersions, reviewAmbiguous: args.obvious === false,
        methodFingerprint: method.reviewCount ? undefined : record.baseline?.fingerprint,
        reviewRequested: record.reviewRequested || args.reviewRequired === true, plainRoots,
        reviewCount: method.reviewCount, reviewRequired: method.reviewCount > 0, independentModel: method.reviewCount > 1, workspaceIds: ids,
        requirements: required, sources: entries, sourceInventory, sourceFloor, authority: authority?.id ?? 'user', authorityProof: provedAuthority, verification: null, preparedScope, requirementKeys, carried,
        sessionScope: sessionScope(s) };
      assertLiveInput(s);
      if (v(s) !== record && v(s)) fail(409, 'Ревизия постановки изменилась');
      if ((verifyRequired || validateRequired || named.size || args.change) && !next.change) {
        publish(s, { ...next, phase: 'blocked', reason: 'Не подтверждён ID OpenSpec change для обязательной проверки' });
        return { ...this.detail(s), method, profile, needsChange: true,
          changeCandidates: automaticVerify ? [] : await changeCandidates(s, cwd) };
      }
      // An optional audit of a shared SDD can distinguish other assignments.
      // Keep every item verifiable, including the decision to limit the scope.
      if (sd && (sa || args.audit != null)) {
        const audit = Array.isArray(args.audit) ? new Map(args.audit.map((entry) => [entry?.id, entry])) : null;
        if (!audit?.size) {
          publish(s, { ...next, phase: 'preparing', reason: 'Сопоставьте СА, SDD и исходный код по каждому пункту' });
          return { ...this.detail(s), phase: 'preparing', auditRequired: true, method, changeDirectory, ...externalDelivery(historical) };
        }
        if (audit.size !== args.audit.length || audit.size !== required.length || !required.every((item) => audit.has(item.id))) fail(409, 'В таблице СА↔SDD↔код пропущен или повторён пункт');
        const inventory = [];
        const byId = new Map(required.map(item => [item.id, item]));
        const decisions = new Set(['implement', 'as-sa', 'sdd-clarification', 'already-done', 'out-of-scope']);
        for (const [id, entry] of audit) {
          const item = byId.get(id);
          if (entry.decision === 'out-of-scope' && (!item.source || criteria.includes(item.text) ||
              coverage?.requirements?.some(row => row.criterion === item.text))) {
            fail(409, 'Зона работы не отменяет обязательное требование ' + id);
          }
          if (!decisions.has(entry.decision) || typeof entry.reason !== 'string' || !entry.reason.trim() ||
            typeof entry.code !== 'string' || !entry.code.trim() || entry.code.length > 500) fail(400, `Нужно решение и привязка к коду: ${id}`);
          if (record.baseline?.kind === 'plain' || ids.length === 1 && plainRoots[ids[0]]) checkPlainPaths(cwd, [entry.code]);
          const address = resolveInside(cwd, entry.code).real;
          const stat = await fs.stat(address).catch(() => null);
          if (!stat?.isFile() || stat.size > 2000000) fail(409, `Не подтверждён файл исходного кода: ${id}`);
          const codeDigest = sha(await fs.readFile(address));
          if (entry.decision === 'out-of-scope') {
            const reason = redactHistory(entry.reason.trim()).slice(0, 360);
            item.boundary = { original: item.text, reason, code: entry.code };
            item.text = ('Проверить границу задачи без реализации чужой части: ' + item.text + '. Обоснование: ' + reason).slice(0, 360);
            requirementKeys[id] = sha(JSON.stringify([requirementKeys[id], item.boundary, codeDigest]));
            if (carried) delete carried[id];
          }
          inventory.push({ ...entry, codeDigest });
        }
        next.audit = inventory;
      }
      assertLiveInput(s);
      if (v(s) !== record && v(s)) fail(409, 'Ревизия постановки изменилась');
      publish(s, { ...next, ...availability(next, completionProcedures(s, next, cwd)) });
      const apply = next.change && !nativeLead(s) && applyProcedure(s, next);
      return { ...this.detail(s), method, profile, ...externalDelivery(historical),
        ...(changeDirectory ? { changeDirectory } : {}), ...(apply ? { apply: { kind: apply.kind, name: apply.name } } : {}) };
    },
    skill(s, args) {
      if (args.phase === 'profile') {
        if (s.workflowVerifier || s.blindReview || s.acpRecovery || !smartEnabled(config, 'skills') ||
            !sessions.mcpAttempt(s.id)?.id || s.status !== 'running' || s.stopping) fail(403, 'Нет активного поручения');
        return startupSkillPage(config.agents[s.agent], args, undefined, undefined, undefined, this.manualSkillContext(s))
          ?? { available: false, reason: 'Личная методика недоступна или изменилась. Уточните её версию перед продолжением.' };
      }
      if (!s.workflow && !s.workflowVerifier && !s.blindReview && !s.sddParticipant && s.launcherId === 'gigacode') {
        const lease = sessions.mcpAttempt(s.id)?.id;
        if (!lease || s.status !== 'running' || s.stopping || !smartEnabled(config, 'skills')) fail(403, 'Нет активной попытки для чтения навыка');
        if (!['requirements', 'implementation', 'review', 'completion'].includes(args.phase)) fail(400, 'Неизвестный этап методики');
        if (!args.reason?.trim() && !args.digest) fail(400, 'Укажите, зачем этот навык нужен для текущей задачи');
        if (chatSkills.get(s)?.lease !== lease) chatSkills.set(s, { lease, revision: s.turnCount });
        const found = offerChatSkill(s, s, args.phase, 'workflow-skill', args);
        if (!found) return { available: false, reason: 'Проверьте точное имя через inspect_context с параметром skill_query.' };
        const { confirm, release, ...result } = found;
        confirm?.();
        return result;
      }
      const record = v(s);
      if (record && args.name === 'apply' && args.phase === 'implementation' && record.phase === 'implementing' && record.change && nativeWork(s) && !nativeLead(s)) {
        const read = applyProcedure(s, record);
        if (!read) return { available: false, name: 'apply' };
        publish(s, { ...record, loadedSkills: [...new Set([...(record.loadedSkills ?? []), 'apply'])] });
        return { available: true, ...read };
      }
      const scope = methodScope(s);
      let request = smartEnabled(config, 'skills') ? args : { ...args, reason: undefined };
      // The workflow owns the current phase. A fresh exact selection is checked
      // against that scope even if the agent guessed the label of a later stage.
      const phase = scope?.phase === 'review-feedback' ? 'review' : scope?.phase;
      if (scope?.owner === s && phase && request.reason?.trim() && !args.digest && !args.offset &&
          !s.sddParticipant && !s.blindReview && !s.workflowVerifier && args.phase !== phase) {
        request = { ...args, phase };
      }
      const found = scope && offerMethod(scope.owner, s, scope.phase, 'workflow-skill', request);
      if (!found) fail(403, 'Навык не относится к выбранному этапу задачи');
      const { confirm, release, ...result } = found;
      confirm?.();
      return request.phase !== args.phase ? { ...result, phase: request.phase } : result;
    },
    async beginReview(s, { requested = false, retry = false } = {}) {
      let record = current(s);
      if (nativeLead(s)) {
        if (requested) fail(409, 'Ревью назначается исполнителю с конкретным рабочим деревом');
        return null;
      }
      if (record.phase === 'reviewing' && !retry) return { pending: true };
      if (!record.requirements.length || ['preparing', 'done', 'failed'].includes(record.phase) || record.needsReconciliation) {
        fail(409, 'Нет подготовленного результата для независимого ревью');
      }
      await unchanged(s, record);
      const candidate = await snapshot(s, true);
      if (!candidate) fail(409, 'Не удалось зафиксировать дерево для независимого ревью');
      if (v(s) !== record) fail(409, 'Ревизия изменилась');
      record = await riskFloor(s, record, candidate);
      if (!requested && !record.reviewRequired) return null;
      const count = Math.max(record.reviewCount ?? 0, requested ? 1 : 0);
      const policy = reviewPolicy(s, record, count);
      const same = record.review?.candidate.fingerprint === candidate.fingerprint && record.review.policy === policy;
      if (same && record.review.approved && record.review.completed.length >= count) return null;
      if (record.phase === 'verifying' && (record.verification?.checking || record.verification?.verifier)) {
        fail(409, 'Финальная проверка уже выполняется');
      }
      const review = { revision: record.revision, policy, candidate: proofOf(candidate), approved: false, completed: same ? record.review.completed : [] };
      publish(s, { ...record, reviewRequested: record.reviewRequested || requested, reviewRequired: true,
        reviewCount: count, phase: 'reviewing', review, verification: null });
      return { pending: false };
    },
    async acceptReview(s, ids, readReviewer) {
      const record = current(s);
      if (record.phase !== 'reviewing' || !record.review || record.review.policy !== reviewPolicy(s, record) || !record.requirements.every((item) => ids?.includes(item.id))) {
        fail(409, 'Ревью не подтвердило каждый пункт текущей ревизии');
      }
      await unchanged(s, record);
      if ((await snapshot(s))?.fingerprint !== record.review.candidate.fingerprint || v(s) !== record) {
        fail(409, 'Снимок изменился после назначения ревью');
      }
      const reviewer = readReviewer();
      const previous = record.review.completed;
      if (previous.some((item) => item.id === reviewer.id) || record.independentModel &&
        (!reviewer.observed || !reviewer.family || !reviewer.providerSession || previous.some((item) =>
          !item.observed || !item.family || !item.providerSession || item.family === reviewer.family || item.providerSession === reviewer.providerSession))) {
        fail(409, 'Кросс-ревью требует разные сессии и подтверждённые семьи моделей');
      }
      const criteria = record.requirements.map(({ id }) => ({ id, key: record.requirementKeys?.[id] ?? id }));
      const completed = [...previous, { ...reviewer, criteria }];
      const approved = completed.length >= record.reviewCount;
      publish(s, { ...record, phase: 'implementing', review: { ...record.review, approved, completed } });
      return { approved };
    },
    criticalReview(s) {
      const record = current(s);
      publish(s, { ...record, firstCritical: true, reviewCount: 2, reviewRequired: true, independentModel: true });
    },
    checkPlan(s, nodes) {
      if (!nativeLead(s)) return nodes;
      const record = current(s);
      checkWorkScope(record.workScope, nodes);
      const complex = nodes.length > 1;
      if (complex && !record.coverage) fail(409, 'Подготовьте покрытие исходных требований перед допуском плана');
      if (!record.coverage) return nodes;
      if (record.phase === 'preparing' || record.conflict) fail(409, 'Нужно заново подготовить исходные требования');
      const messages = sessions.messages(s.id);
      prepareCoverage(messages, record.user, record.coverage, {}, record.workspaceIds);
      const covered = coverPlan(nodes, record.coverage);
      for (const node of covered) workerBrief(messages, node);
      return covered;
    },
    async acceptedTrees(s) {
      const plan = planFor(s.id);
      const children = childrenFor(s.id);
      let trees;
      if (plan) {
        if (!plan.nodes.length || !plan.nodes.every((node) => node.state === 'accepted')) fail(409, 'Не все результаты исполнения приняты');
        if (v(s)) this.checkPlan(s, plan.nodes);
        const record = v(s);
        const liveGoals = liveCriteriaFor(s, record).flatMap(({ criteria, sourceRefs: [ref] }) =>
          criteria.map(criterion => ({ criterion, messageId: ref.messageId, line: ref.fromLine })));
        assertGoalResults(plan, record?.goalConditions ?? [], record?.coverage);
        assertGoalResults(plan, liveGoals, record?.coverage, true);
        const groups = new Map();
        for (const node of plan.nodes) {
          if (!groups.has(node.workspaceId)) groups.set(node.workspaceId, []);
          groups.get(node.workspaceId).push(node);
        }
        const repositories = new Set();
        const verifyGroup = async ([workspaceId, nodes]) => {
          const workspace = projects().find((item) => item.id === workspaceId);
          if (isPlainProject(workspace)) {
            const command = checkFor(workspaceId);
            const result = await verifyPlainResult(plan, workspace, command, config.git?.excludeFromCommit);
            const prepared = v(s)?.plainRoots;
            if ((prepared && prepared[workspaceId] !== result.rootId) || repositories.has(result.rootId)) {
              fail(409, 'Папка проекта не совпадает с выбранной при подготовке');
            }
            repositories.add(result.rootId);
            if (checkFor(workspaceId) !== command) fail(409, 'Команда проверки проекта изменилась');
            if (!command) for (const node of nodes.filter(n => n.access === 'write')) {
              if (!node.evidence.trust || !node.evidence.checks?.some(check => check.id && check.evidence)) {
                fail(409, 'Нет доказательств проверки узла ' + node.id);
              }
            }
            return [{ ...result, workspaceId }];
          }
          if (plan.baselines?.[workspaceId]?.kind === 'plain' || v(s)?.plainRoots?.[workspaceId]) fail(409, 'Изменилась регистрация проекта без Git');
          const repo = workspace && await gitIdentity(workspace.path).catch(() => null);
          if (!repo || repositories.has(repo.repo)) fail(409, 'Неоднозначная регистрация Git-репозитория ' + workspaceId);
          repositories.add(repo.repo);
          const writers = nodes.filter((node) => node.access === 'write');
          const writerTrees = new Set();
          for (const node of nodes) {
            for (const tree of node.evidence?.candidates ?? []) {
              const identity = await gitIdentity(tree.cwd).catch(() => null);
              if (!identity || identity.repo !== repo.repo) fail(409, 'Снимок находится вне зарегистрированного репозитория ' + workspaceId);
              if (node.access === 'write') {
                if (writerTrees.has(identity.tree)) fail(409, 'У принятых writers совпадает рабочее дерево');
                writerTrees.add(identity.tree);
              }
              if (!tree.fingerprint || (await gitSnapshot(tree.cwd))?.fingerprint !== tree.fingerprint) fail(409, 'Снимок результата изменился после приёмки');
            }
          }
          if (writers.some((node) => node.evidence?.candidates?.length !== 1)) fail(409, 'У принятого исполнителя нет однозначного снимка');
          if (writers.length <= 1) {
            const results = (writers.length ? writers : nodes).flatMap((node) => (node.evidence?.candidates ?? []).map((tree) => ({ ...tree, workspaceId })));
            if (!results.length) fail(409, 'Нет подтверждённого снимка для ' + workspaceId);
            return results;
          }
          const byId = new Map(writers.map((node) => [node.id, node]));
          const checkedIntegration = (node) => {
            const tree = node.evidence.candidates[0];
            const command = checkFor(node.workspaceId);
            return node.kind === 'integration' && node.integration?.created && node.integration.cwd === tree.cwd &&
              node.evidence.checks?.some((check) => check.cwd === tree.cwd && check.ok && check.state === 'passed' &&
                (!node.integration.verificationVersion || check.fingerprint === tree.fingerprint && check.head === tree.head && command && check.commandDigest === sha(command)));
          };
          const lineage = (node, visited = new Set()) => {
            if (visited.has(node.id)) return { ids: [], integrated: false };
            visited.add(node.id);
            const integrated = checkedIntegration(node);
            const linked = (node.dependencies ?? []).map((id) => byId.get(id)).filter((dep) => {
              if (!dep) return false;
              const candidate = dep.evidence.candidates[0];
              return integrated || node.checkpoint?.after && node.checkpoint.source === candidate.cwd &&
                node.checkpoint.sourceDigest === candidate.fingerprint;
            }).map((dep) => lineage(dep, visited));
            return { ids: [node.id, ...linked.flatMap((entry) => entry.ids)], integrated: integrated || linked.some((entry) => entry.integrated) };
          };
          const final = writers.filter((node) => {
            const proof = lineage(node);
            return proof.integrated && proof.ids.length === writers.length;
          });
          if (final.length !== 1) fail(409, 'Нужен один принятый снимок после проверенной интеграции для ' + workspaceId);
          return [{ ...final[0].evidence.candidates[0], workspaceId }];
        };
        // Keep each repository sequential. Drain started reads before returning a failed snapshot.
        const checked = await Promise.allSettled([...groups].map(group => snapshotSlot(() => verifyGroup(group))));
        trees = checked.flatMap(result => {
          if (result.status === 'rejected') throw result.reason;
          return result.value;
        });
      } else {
        trees = children.length === 1 && children[0].nativeWorkflow?.phase === 'done' ? [v(children[0])?.verification?.candidate].filter(Boolean) : [];
        const liveCriteria = liveCriteriaFor(s, v(s)).flatMap(item => item.criteria);
        if (liveCriteria.length) {
          const checked = children.length === 1 && this.detail(children[0])?.requirements.filter(item => item.verified);
          if (!checked || liveCriteria.some(text => !checked.some(item => item.text === text))) {
            fail(409, 'Нет подтверждённого результата исполнителя по новому требованию');
          }
        }
        for (const tree of trees) if (!tree.fingerprint || (await snapshot(children[0]))?.fingerprint !== tree.fingerprint) fail(409, 'Снимок результата изменился после приёмки');
      }
      if (!trees.length) fail(409, 'Не все результаты исполнения приняты');
      return trees;
    },
    async beginVerify(s) {
      let record = current(s);
      if (record.needsReconciliation || (!['implementing', 'verifying'].includes(record.phase) &&
          !(record.phase === 'blocked' && record.requirements.length))) fail(409, 'Сначала подготовьте источники или разрешите неизвестный исход');
      if (record.verification?.checking || record.verification?.verifier) fail(409, 'Проверка уже запущена');
      const attempt = record.phase === 'verifying' && record.verification;
      if (attempt?.resource || attempt?.compatibility?.comparisons) fail(409, 'Проверяющая попытка уже запускается');
      await unchanged(s, record, { refresh: true });
      const planStamp = nativeLead(s) ? planProof(planFor(s.id)) : undefined;
      const trees = nativeLead(s) ? await this.acceptedTrees(s) : null;
      if (planStamp && JSON.stringify(planProof(planFor(s.id))) !== JSON.stringify(planStamp)) fail(409, 'План изменился при снятии снимков');
      const candidate = trees ? null : await snapshot(s, true);
      if (!candidate && !trees) fail(409, 'Не удалось зафиксировать проверяемое рабочее дерево');
      if (v(s) !== record) fail(409, 'Ревизия изменилась до проверки');
      if (record.automaticVerify && trees?.length > 1) {
        const reason = 'Для обязательной проверки OpenSpec нужны отдельные проверяющие попытки для итоговых деревьев';
        publish(s, { ...record, phase: 'blocked', reason, verification: null });
        fail(409, reason);
      }
      if (attempt && (candidate ? candidate.fingerprint === attempt.candidate?.fingerprint :
        treeProof(null, trees) === treeProof(null, attempt.trees) && JSON.stringify(planStamp) === JSON.stringify(attempt.plan))) {
        return { id: attempt.id, requirements: references(record).requirements, resource: null, candidate: attempt.candidate,
          ...(record.warning ? { warning: record.warning } : {}),
          compatibility: attempt.compatibility, trees: attempt.trees, method: 'checklist' };
      }
      if (candidate) record = await riskFloor(s, record, candidate);
      if (record.reviewRequired && !trees && (!record.review?.approved || record.review.policy !== reviewPolicy(s, record) || record.review.candidate.fingerprint !== candidate.fingerprint)) {
        fail(409, 'Финальную проверку нужно выполнить после независимого ревью этого снимка');
      }
      let verifyTree = candidate && { cwd: s.cwd, ...proofOf(candidate) };
      if (!record.change && (record.verifyRequired || record.validateRequired || record.sources.some(entry => entry.mentionedChange))) {
        publish(s, { ...record, phase: 'blocked', missingResource: undefined, reason: 'Не подтверждён ID OpenSpec change для обязательной проверки' });
        fail(409, 'Сначала подтвердите ID OpenSpec change для обязательной проверки');
      }
      if (record.externalSdd) {
        verifyTree = verifyTree ?? (trees?.length === 1 ? trees[0] : null);
        if (!verifyTree?.cwd || !verifyTree.fingerprint) fail(409, 'Нужен подтверждённый итоговый снимок реализации для внешнего OpenSpec');
      } else if (record.change) {
        const matching = [];
        const origin = record.automaticVerify && path.dirname(path.dirname(path.dirname(record.changeDirectory)));
        const originRepo = origin && await gitIdentity(origin).catch(() => null);
        for (const tree of trees ?? [verifyTree]) {
          if (origin && !samePath(origin, tree.cwd)) {
            const candidateRepo = originRepo && await gitIdentity(tree.cwd).catch(() => null);
            if (!candidateRepo || candidateRepo.repo !== originRepo.repo) continue;
          }
          const relative = 'openspec/changes/' + record.change;
          const directory = resolveInside(tree.cwd, relative);
          if (path.relative(directory.abs, directory.real) || !await fs.stat(directory.real).then((st) => st.isDirectory(), () => false)) continue;
          if (record.automaticVerify && !samePath(directory.real, record.changeDirectory)) {
            const inventory = await changeArtifacts({ change: record.change, changeDirectory: directory.real }, record.wholeChange);
            if (inventory.method !== record.wholeChange.method ||
                JSON.stringify(inventory.files.map(([file]) => file).sort()) !==
                JSON.stringify(record.wholeChange.files.map(([file]) => file).sort())) continue;
          }
          const entries = record.sources.filter((entry) => entry.changeDirectory || entry.mentionedChange);
          let same = true;
          for (const entry of entries) {
            const artifactPath = entry.file ? path.relative(entry.changeDirectory, entry.file) :
              new URL(entry.path).pathname.split('/' + relative + '/').at(-1);
            const artifact = resolveInside(directory.real, artifactPath);
            const current = await source(s, { kind: 'sdd', path: artifact.real }, tree.cwd, { expectedFile: artifact.abs }).catch(() => null);
            if (!current || current.digest !== entry.digest) {
              same = false;
              break;
            }
          }
          if (same) matching.push(tree);
        }
        if (matching.length !== 1) {
          const reason = 'Не найдено единственное итоговое дерево с подтверждёнными артефактами OpenSpec';
          publish(s, { ...record, phase: 'blocked', reason });
          fail(409, reason);
        }
        verifyTree = matching[0];
      }
      const procedures = completionProcedures(s, record, verifyTree?.cwd);
      const status = availability(record, procedures);
      for (const stage of ['validate', 'verify']) {
        if (!record[stage + 'Required'] || procedures.some(p => p.stage === stage)) continue;
        const name = record[stage + 'Procedure'];
        const reason = name ? 'Обязательная процедура /' + name + ' недоступна' : 'Обязательная OpenSpec ' + stage + ' недоступна';
        publish(s, { ...record, ...status, phase: 'blocked', missingResource: stage, reason });
        fail(409, reason);
      }
      let compatibility;
      const decision = record.coverage?.compatibility;
      if (trees && new Set(trees.map((tree) => tree.workspaceId)).size > 1 && decision?.mode === 'required') {
        const owner = trees.filter((tree) => tree.workspaceId === decision.workspaceId);
        const command = compatibilityCommand(decision.workspaceId);
        const comparisons = decision.comparisons;
        if (owner.length !== 1 || (!comparisons?.length && (typeof command !== 'string' || !command.trim()))) {
          const reason = 'Настройте проверку совместимости или укажите сравнимые файлы контракта для ' + decision.workspaceId;
          publish(s, { ...record, phase: 'blocked', reason });
          fail(409, reason);
        }
        if (comparisons?.length) {
          const compared = new Set(comparisons.flatMap((item) => [item.left.workspaceId, item.right.workspaceId]));
          if (trees.some((tree) => !compared.has(tree.workspaceId))) fail(409, 'Сравнения должны охватывать все проверяемые репозитории');
        }
        compatibility = { ...decision, cwd: owner[0].cwd, treesDigest: compatibilityTrees(trees), ...(comparisons?.length
          ? { comparisons: await contractFiles(comparisons, trees) } : { commandDigest: sha(command) }) };
      }
      if (procedures.length && compatibility?.comparisons && path.relative(verifyTree.cwd, compatibility.cwd)) {
        fail(409, 'Проверка OpenSpec и сравнение контрактов должны относиться к одному ответственному дереву');
      }
      const configured = !nativeLead(s) && checkFor(s.workspaceId);
      const checkPolicy = configured ? sha(configured) : null;
      const pinned = procedures.map(pin);
      const verification = { checkPolicy, taskProof: authorityProof(taskFor(s)), turn: s.turnCount, reviewInput: taskFor(s)?.review?.inputDigest,
        goalDigest: sha(JSON.stringify(record.requirements)), id: randomUUID(), revision: record.revision, planAttemptId: s.plan?.attemptId ?? null, at: Date.now(), ...(planStamp ? { plan: planStamp } : {}), ...(compatibility ? { compatibility } : {}), candidate: verifyTree, trees,
        procedures: pinned, resource: pinned[0] ?? null, ...(record.retryOf && { retryOf: record.retryOf }) };
      if (v(s) !== record) fail(409, 'Ревизия изменилась до проверки');
      publish(s, { ...record, ...status, phase: 'verifying', reason: undefined, verification, retryOf: undefined });
      const candidates = !configured && !nativeLead(s) ? (record.method?.checks ?? []).filter((check) => check.command) : [];
      const discovered = !configured && !nativeLead(s) && !candidates.some(({ name }) => name.startsWith('ts-')) && suggestCheck(s.cwd);
      return { id: verification.id, ...(discovered || candidates.length ? { suggestedChecks: {
        ...(discovered ? { project: discovered } : {}), candidates, execution: 'agent-permissions',
      } } : {}), requirements: references(record).requirements, ...status, procedures, resource: procedures[0] ?? null, change: record.change,
        ...(record.externalSdd ? { externalSdd: record.externalSdd } : {}),
        candidate: verification.candidate, ...(compatibility ? { compatibility, trees } : {}), method: procedures.length ? 'installed' : compatibility?.comparisons ? 'compatibility' : 'checklist' };
    },
    bindVerifier(s, id, verifier) {
      const record = current(s);
      if (record.verification?.id !== id || record.phase !== 'verifying' || record.verification.verifier) fail(409, 'Попытка verify устарела');
      publish(s, { ...record, verification: { ...record.verification, verifier } });
    },
    verifierMethod(s, args, actor, scoped = false) {
      const record = current(s);
      const attempt = record.verification;
      if (record.phase !== 'verifying' || !attempt || attempt.id !== args.id || attempt.verifier !== actor.id ||
        actor.cwd !== attempt.candidate?.cwd || attempt.checking || attempt.stopped || !actor.mcpLease?.id ||
        args.phase !== 'completion') fail(409, 'Нужна точная процедура назначенной проверяющей попытки');
      if (!/^(?:opsx|openspec)[-:]/iu.test(args.name)) return this.skill(actor, args);
      const procedures = currentProcedures(s, record);
      const live = procedures.find(p => p.name === args.name && p.kind !== 'cli');
      if (!live) {
        fail(409, 'Нужна точная процедура назначенной проверяющей попытки');
      }
      const procedure = { id: attempt.id, actor: actor.id, turn: actor.turnCount, lease: actor.mcpLease.id,
        digest: sha(live.text), file: live.file, at: Date.now() };
      const readScope = () => scoped && live.stage === 'verify' && attempt.candidate?.fingerprint &&
        attempt.candidate.kind !== 'plain' && actor.status === 'running' && actor.externalSessionId &&
        !actor.compression && !actor.acpRecovery && !actor.interrupted && !actor.startBlocked &&
        sessions.mcpAttempt(actor.id)?.id === procedure.lease && JSON.stringify([
          actor.id, actor.externalSessionId, actor.turnCount, procedure.lease, actor.lastCompression, actor.lastRecovery,
          attempt.id, record.revision, record.methodRevision, record.change, actor.cwd, attempt.candidate?.fingerprint,
        ]);
      const scope = readScope();
      let receipts = scope ? verifierReadReceipts.get(actor) : undefined;
      if (scoped && !scope) verifierReadReceipts.delete(actor);
      if (scope && receipts?.scope !== scope) {
        receipts = { scope, reads: new Map() };
        verifierReadReceipts.set(actor, receipts);
      }
      const prior = attempt.deliveries?.[live.stage];
      const sameDelivery = prior?.actor === procedure.actor && prior.turn === procedure.turn && prior.lease === procedure.lease;
      if (!sameDelivery) {
        publish(s, { ...record, verification: { ...attempt, deliveries: { ...attempt.deliveries, [live.stage]: procedure } } });
      }
      const next = procedures[procedures.indexOf(live) + 1];
      const nextAction = live.stage === 'validate' && [
        'Выполните валидацию для ' + record.change + '. Если точная команда не указана, запустите openspec validate ' + record.change + ' --strict.',
        next && 'Затем загрузите через workflow_skill с phase="completion" и выполните ' + next.name,
      ].filter(Boolean).join(' ');
      const result = { found: true, ...live, ...(nextAction ? { nextAction } : {}) };
      const receipt = receipts?.reads.get(live.stage);
      if (sameDelivery && prior.digest === procedure.digest && prior.file === procedure.file &&
          receipt?.name === live.name && args.knownDigest === procedure.digest && args.readReceipt === receipt.id &&
          !args.offset) {
        receipts.reads.delete(live.stage);
        return gitSnapshot(actor.cwd).then((candidate) => {
          if (v(s) === record && readScope() === scope && candidate?.fingerprint === attempt.candidate.fingerprint) {
            currentProcedures(s, record);
            return { found: true, stage: live.stage, name: live.name, digest: procedure.digest, unchanged: true,
              ...(nextAction ? { nextAction } : {}) };
          }
          return this.verifierMethod(s, { ...args, readReceipt: undefined }, actor, scoped);
        });
      }
      if (!receipts || args.offset) return result;
      const readReceipt = randomUUID();
      receipts.reads.set(live.stage, { name: live.name, id: readReceipt });
      return { ...result, digest: procedure.digest, readReceipt };
    },
    expect(s, args, actor = s) {
      const record = current(s);
      const attempt = record.verification;
      if (record.phase !== 'verifying' || !attempt || attempt.id !== args.id || attempt.checking || attempt.stopped ||
          attempt.revision !== record.revision || attempt.planAttemptId !== (s.plan?.attemptId ?? null)) fail(409, 'Нужна актуальная попытка проверки');
      const contract = attempt.compatibility?.comparisons;
      if ((attempt.resource || contract) ? attempt.verifier !== actor.id || actor.cwd !== (contract ? attempt.compatibility.cwd : attempt.candidate?.cwd)
        : actor.id !== s.id) fail(403, 'Чужая проверка');
      if (specificationOnly(attempt, args.input, record.sources)) fail(400, 'Чтение или валидация спецификации не подтверждает критерий реализации');
      if (attempt.procedures?.some(({ stage, kind }) => kind !== 'cli' &&
        (attempt.deliveries?.[stage]?.turn !== actor.turnCount || attempt.deliveries?.[stage]?.lease !== actor.mcpLease?.id))) {
        fail(409, 'Сначала прочитайте назначенную процедуру через workflow_skill');
      }
      const requirementKey = record.requirementKeys?.[args.requirementId];
      const probe = requirementKey && makeEvidenceProbe(args, requirementKey, actor, sessions.messages(actor.id), attempt.candidate?.cwd ?? actor.cwd);
      if (!requirementKey) fail(400, 'Неизвестный requirementId. Используйте id пункта из requirements текущей попытки.');
      if (!probe?.lease || requiresSddEvidence(record) && shellMetadata(probe)) fail(400,
        'Укажите точный вызов и проверяемое значение требования. Технический успех инструмента не подходит. ' +
        'Для run_shell_command проверяйте expect.path=["$text"] и строку результата теста. Для mcp__harness__workspace_ops укажите input={action:"read",path:"…"} и expect.path=["content"]. После регистрации выполните тот же вызов.');
      const probes = attempt.probes ?? {};
      if (!attempt.resource && !contract && !nativeLead(s) && !s.plan &&
          Object.values(probes).some(old => old.turn !== probe.turn || old.lease !== probe.lease)) {
        fail(409, 'Регистрации остались в другом ходе. Сверьте действия и запустите повторную проверку в разделе «Обзор».');
      }
      // The stable key links repairs across attempts. A retry's public
      // registration ID must not resolve an old report against new evidence.
      if (attempt.retryOf) probe.ref = sha(JSON.stringify([attempt.id, probe.key]));
      if (probes[probe.key]) return { id: probe.ref ?? probe.key, requirementId: probe.requirementId, duplicate: true };
      if (Object.keys(probes).length >= 120) fail(409, 'Слишком много проверок в попытке');
      publish(s, { ...record, verification: { ...attempt, probes: { ...probes, [probe.key]: probe } } });
      return { id: probe.ref ?? probe.key, requirementId: probe.requirementId };
    },
    async verify(s, args, actor = s) {
      assertLiveInput(s);
      const record = current(s);
      const verification = record.verification;
      if (record.phase !== 'verifying' || !verification || args.id !== verification.id || verification.checking || verification.stopped ||
          verification.revision !== record.revision || verification.planAttemptId !== (s.plan?.attemptId ?? null)) fail(409, 'Нужна актуальная попытка проверки');
      const contract = verification.compatibility?.comparisons;
      if ((verification.resource || contract) && (verification.verifier !== actor.id || actor.id === s.id ||
        actor.cwd !== (contract ? verification.compatibility.cwd : verification.candidate?.cwd))) {
        fail(403, 'Результат принимает только назначенная проверяющая попытка');
      }
      if (!verification.resource && !contract && actor.id !== s.id) fail(403, 'Чужая проверка');
      if (verification.resource && !Array.isArray(args.findings)) fail(400, 'Нужны структурированные findings проверяющего OpenSpec');
      const findings = args.findings ?? [];
      if (!Array.isArray(findings) || !findings.every((item) => item && ['CRITICAL', 'HIGH', 'WARNING', 'SUGGESTION'].includes(item.severity) && typeof item.message === 'string' && item.message.trim())) {
        fail(400, 'Нужны структурированные findings проверяющего');
      }
      const resolutions = args.resolutions ?? [];
      if (!Array.isArray(resolutions) || resolutions.length > 120 || resolutions.some((item) => !item ||
        !['issueId', 'observation', 'quote'].every((key) => typeof item[key] === 'string'))) fail(400, 'Нужны ссылки на свежие наблюдения устранённых замечаний');
      await unchanged(s, record);
      if (verification.plan && JSON.stringify(verification.plan) !== JSON.stringify(planProof(planFor(s.id)))) fail(409, 'План изменился после начала проверки');
      if (nativeLead(s)) {
        if (treeProof(null, await this.acceptedTrees(s)) !== treeProof(null, verification.trees)) fail(409, 'Снимки результатов изменились во время проверки');
      } else if ((await snapshot(s))?.fingerprint !== verification.candidate?.fingerprint) {
        if (v(s) === record) publish(s, { ...record, phase: 'blocked', verification: null, reason: 'Снимок изменился во время проверки' });
        fail(409, 'Снимок изменился во время проверки');
      }
      if (v(s) !== record) fail(409, 'Ревизия изменилась во время проверки');
      assertLiveInput(s);
      const messages = sessions.messages(actor.id);
      const outcomes = outcomeOfProbes(verification, actor, messages);
      applyObservedFindings(outcomes, findings);
      applyObservedResolutions(outcomes, record.issues, resolutions);
      const scope = verifyScope(s, record, verification, actor);
      let specificationValidation;
      const validationObservations = new Set();
      const verifyObservations = new Set();
      const procedures = currentProcedures(s, record);
      for (const live of procedures) {
        const bound = { ...verification, procedure: verification.deliveries?.[live.stage], resourceDigest: sha(live.text) };
        let gate = installedVerificationOutcome(messages, bound, actor, live, record.change);
        if (!gate.loaded) fail(409, 'Проверяющий не прочитал назначенную процедуру ' + live.name);
        // Загрузка инструкции без наблюдаемого запуска не подтверждает валидацию.
        if (live.stage === 'validate' && live.kind !== 'cli' && gate.passed &&
            (!gate.outcomes.length || isOpenSpecValidate(live.text))) {
          for (const item of gate.outcomes) validationObservations.add(item.observation);
          outcomes.push(...gate.outcomes);
          gate = installedVerificationOutcome(messages, bound, actor, { kind: 'cli', name: live.name }, record.change);
        }
        outcomes.push(...gate.outcomes);
        if (!gate.passed) return failure(s, record, verification, outcomes, actor, live.stage === 'validate'
          ? 'Обязательная валидация спецификации OpenSpec не подтверждена'
          : 'Нет подтверждённого успешного выполнения обязательной процедуры verify', findings);
        if (live.stage === 'validate') {
          for (const item of gate.outcomes) validationObservations.add(item.observation);
          specificationValidation = gate.outcomes[0].observation;
        } else if (live.stage === 'verify') {
          for (const item of gate.outcomes) verifyObservations.add(item.observation);
        }
      }
      const unbound = unboundNegativeResults(messages, verification, actor, outcomes);
      if (unbound.length) {
        return failure(s, record, verification, outcomes, actor, 'Исход отрицательных наблюдений не сопоставлен: ' + unbound.slice(0, 10).join(', '), findings);
      }
      if (outcomes.some((item) => item.state === 'unavailable') && !outcomes.some((item) => item.state === 'failed')) {
        return failure(s, record, verification, outcomes, actor, 'Проверяемый сервис временно недоступен. Повторите ту же проверку.', findings);
      }
      if (args.outcome !== 'passed' || outcomes.some((item) => item.state === 'failed') || findings.some((item) => ['HIGH', 'CRITICAL'].includes(item.severity))) {
        return failure(s, record, verification, outcomes, actor, 'Проверка выявила расхождение или результат не подтверждён', findings);
      }
      const expected = new Set(record.requirements.map((item) => item.id));
      const items = Array.isArray(args.items) && new Map(args.items.map((item) => [item?.id, item]));
      if (!items || args.items.length !== expected.size || items.size !== expected.size || [...items.keys()].some((id) => !expected.has(id))) {
        const missing = [...expected].filter(id => !items || !items.has(id));
        fail(409, 'Проверьте каждый обязательный пункт. Передайте все ' + expected.size + ' пунктов в одном items без повторов.' +
          (missing.length ? ' Пропущены: ' + missing.slice(0, 12).join(', ') + '.' : ' Сверьте id с требованиями этой попытки.'));
      }
      const check = !nativeLead(s) && checkFor(s.workspaceId);
      if (verification.checkPolicy !== undefined && verification.checkPolicy !== (check ? sha(check) : null)) {
        const reason = 'Настроенная проверка проекта изменилась после начала попытки';
        publish(s, { ...record, phase: 'blocked', reason, verification: null });
        fail(409, reason);
      }
      const needsReview = !nativeLead(s) && record.reviewRequired;
      const review = needsReview ? record.review : null;
      if (needsReview && (!review?.approved || review.policy !== reviewPolicy(s, record) || review.revision !== record.revision ||
          review.candidate?.fingerprint !== verification.candidate?.fingerprint)) fail(409, 'Нужна актуальная независимая оценка критериев');
      const evidence = [];
      const specification = requiresSddEvidence(record);
      const readMessages = contract && attemptToolMessages(messages, verification, actor);
      for (const [id, item] of items) {
        const refs = item.evidence ?? [];
        if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== 'string')) fail(400, 'evidence: нужны ID наблюдений');
        // A probe is only a reference. Resolve it against this actor, lease,
        // requirement and snapshot. An expectation alone proves nothing.
        const ids = refs.map(ref => outcomes.find(p => p.requirementId === id && (p.ref ?? p.key) === ref && p.state === 'passed')?.observation ?? ref);
        const matched = outcomes.filter((entry) => entry.state === 'passed' && entry.requirementId === id && ids.includes(entry.observation) &&
          !validationObservations.has(entry.observation) && !specificationOnly(verification, entry.input, record.sources) &&
          !(specification && shellMetadata(entry)));
        const supporting = outcomes.filter((entry) => entry.state === 'supporting' && entry.requirementId === id && ids.includes(entry.observation));
        if ([...matched, ...supporting].some(entry => entry.warnings) && !item.note?.trim()) {
          fail(409, 'В ответе есть предупреждения. Для ' + id + ' укажи в items[].note их влияние на требование. Если оно нарушено, исправь причину и проверь снова.');
        }
        const reads = new Set();
        for (const pair of contract?.filter(({ requirementId }) => id === 'coverage:' + requirementId) ?? []) {
          for (const { file } of [pair.left, pair.right]) {
            const read = readMessages.find((message) => {
              if (!ids.includes(message.id) || message.tool.status !== 'ok' || !message.tool.output?.trim() ||
                  !/(?:^|[_.])read_file$/i.test(message.tool.name)) return false;
              const input = message.tool.input;
              const requested = input?.path ?? input?.absolute_path ?? input?.file_path ?? input?.filePath;
              return typeof requested === 'string' && path.isAbsolute(requested) && !path.relative(file, requested);
            });
            if (!read) fail(409, 'Нужно наблюдение чтения обоих файлов по критерию ' + pair.requirementId);
            reads.add(read.id);
          }
        }
        if (ids.length !== new Set([...reads, ...[...matched, ...supporting].map((entry) => entry.observation)]).size) {
          const current = outcomes.filter(p => p.requirementId === id && refs.includes(p.ref ?? p.key));
          const hint = current.some(p => p.state === 'unknown' && !p.observation)
            ? 'Нет совпадающего вызова после workflow_expect в этом ходе. Сверьте имя инструмента и все параметры. Повторять можно только безопасную проверку без побочных эффектов.'
            : current.some(p => p.state === 'unknown')
              ? 'Вызов найден, но результат не подтверждён. Сверьте полноту ответа и expect.path. Для обычного текста нужен ["$text"].'
              : 'Каждый результат укажите один раз. Используйте ID успешной проверки этого пункта и текущей попытки.';
          fail(409, `Чужое, устаревшее или неподтверждённое наблюдение пункта ${id}. ${hint}`);
        }
        const projectCheck = !specification && !!check && item.projectCheck === true;
        if ((specification || verification.resource) && !matched.length && !reads.size) fail(409,
          `Результат пункта ${id} не подтверждён наблюдением реализации. Зарегистрируйте workflow_expect для этого пункта, выполните тот же вызов в своём чате и передайте полученный ID проверки в evidence.`);
        if (!verification.resource && !matched.length && !projectCheck && !nativeLead(s)) {
          fail(409, `Результат пункта ${id} не подтверждён наблюдением`);
        }
        const reviewedBy = review?.completed?.filter((item) => !item.criteria || item.criteria.some((criterion) =>
          criterion.id === id && criterion.key === (record.requirementKeys?.[id] ?? id))).map((item) => item.id);
        if (review && (reviewedBy?.length ?? 0) < record.reviewCount) fail(409, `Нужно независимое подтверждение критерия ${id}`);
        evidence.push({ id, ...(reviewedBy?.length ? { reviewedBy } : {}), evidence: matched.length ? `наблюдение ${matched.map((entry) => entry.observation).join(', ')}` :
          projectCheck ? 'сопоставленная проверка проекта: exit 0' : reads.size ? `сравнение файлов: ${[...reads].join(', ')}` : 'принятый снимок Harness',
          ...(matched.length ? { observations: matched.map(({ key, observation }) => ({ key, observation })) } : {}) });
      }
      if (record.automaticVerify && !evidence.some(item => item.observations?.some(ref => verifyObservations.has(ref.observation)))) {
        return failure(s, record, verification, outcomes, actor, 'Процедура verify не дала наблюдения реализации по критерию SDD', findings);
      }
      if (outcomes.some((item) => item.state === 'unknown')) return failure(s, record, verification, outcomes, actor, 'Часть проверок не дала интерпретируемого результата', findings);
      const checking = { ...record, verification: { ...verification, checking: true } };
      publish(s, checking);
      const active = () => v(s) === checking && !s.stopping && s.status !== 'stopped' && !actor.stopping && actor.status !== 'stopped';
      const runProjectCheck = (args) => sessions.withWorkerWait(actor.id, () => sessions.integrationExecution(s, 'native-check:' + verification.id,
        active, async () => {
          // A queued check must not start in a replacement folder, even when its files have identical contents.
          const target = nativeLead(s) ? verification.trees?.find(tree => samePath(tree.cwd, args.cwd)) : verification.candidate;
          if (target?.kind === 'plain') {
            const id = target.workspaceId ?? s.workspaceId;
            const ws = workspaces().find(item => item.id === id);
            const live = await plainFolderEvidence(ws, args.cwd, config.git?.excludeFromCommit);
            if (!active() || live.fingerprint !== target.fingerprint ||
                args.command !== (nativeLead(s) ? compatibilityCommand(id) : checkFor(id))) fail(409, 'Папка или команда изменились до запуска проверки');
          }
          const outcome = await runCheck({ ...args, skipTests: sessions.skipTests?.(s) || sessions.skipTests?.(actor),
            timeoutMs: (config.checks?.timeoutMin ?? 15) * 60000 });
          if (outcome.skipped) fail(409, TESTS_REQUIRED);
          return outcome;
        }));
      let result;
      try {
        result = check && await runProjectCheck({ cwd: s.cwd, command: check });
        if (v(s) !== checking) fail(409, 'Ревизия изменилась во время проверки');
        if (contract) {
          const proof = verification.compatibility;
          const trees = await this.acceptedTrees(s);
          if (compatibilityTrees(trees) !== proof.treesDigest ||
            JSON.stringify(await contractFiles(contract, trees)) !== JSON.stringify(contract)) {
            fail(409, 'Набор снимков или файлы контракта изменились');
          }
          const mismatch = contract.find(({ left, right }) => left.digest !== right.digest);
          if (mismatch) fail(409, 'Контракты различаются по критерию ' + mismatch.requirementId + ' (' + proof.reason + ')');
        } else if (verification.compatibility) {
          const proof = verification.compatibility;
          const command = compatibilityCommand(proof.workspaceId);
          const trees = await this.acceptedTrees(s);
          if (!command || sha(command) !== proof.commandDigest || compatibilityTrees(trees) !== proof.treesDigest) {
            fail(409, 'Изменилась команда или набор деревьев для проверки совместимости');
          }
          if (v(s) !== checking) fail(409, 'Ревизия изменилась во время проверки');
          const checked = await runProjectCheck({ cwd: proof.cwd, command, env: {
            HARNESS_COMPATIBILITY_CANDIDATES: JSON.stringify(trees), HARNESS_COMPATIBILITY_DIGEST: proof.treesDigest,
          } });
          if (!checked.ok || !checked.output.split(/\r?\n/).some((line) => line.trim() === 'HARNESS_COMPATIBILITY_OK ' + proof.treesDigest)) {
            fail(409, 'Совместимость ' + proof.workspaceId + ' не подтверждена (' + proof.reason + ', код ' + checked.code + ')');
          }
          if (compatibilityCommand(proof.workspaceId) !== command) fail(409, 'Команда проверки совместимости изменилась');
        }
        if (nativeLead(s)) {
          const trees = await this.acceptedTrees(s);
          if (verification.plan && JSON.stringify(verification.plan) !== JSON.stringify(planProof(planFor(s.id)))) fail(409, 'План изменился во время проверки');
          if (treeProof(null, trees) !== scope.tree) fail(409, 'Снимки результатов изменились во время проверки');
        } else if ((await snapshot(s))?.fingerprint !== verification.candidate?.fingerprint) fail(409, 'Снимок изменился во время проверки');
        if (check && checkFor(s.workspaceId) !== check) fail(409, 'Настроенная проверка проекта изменилась во время выполнения');
        await unchanged(s, record);
      } catch (error) {
        if (v(s) === checking) publish(s, { ...record, phase: 'blocked', reason: error.message, verification: null });
        throw error;
      }
      if (v(s) !== checking) fail(409, 'Ревизия изменилась во время проверки');
      if (result) recordCheck?.(s.workspaceId, { cwd: s.cwd, command: check, code: result.code, ms: result.ms,
        ok: result.ok, scope: 'worktree', head: verification.candidate?.head ?? null, fingerprint: verification.candidate?.fingerprint, timedOut: result.timedOut, at: Date.now(),
        state: result.ok ? 'passed' : result.timedOut ? 'cancelled' : 'failed' });
      const projectResult = result && { key: sha(JSON.stringify(['project-check', check])), observation: `project-check:${verification.id}:${result.code}`,
        tool: 'project-check', actual: result.code, state: result.ok ? 'passed' : result.timedOut || result.code == null ? 'unknown' : 'failed' };
      if (!liveInputClear(s)) {
        // A pending message blocks acceptance, not the already observed exit
        // code. Do not schedule repair or resolve prior defects from this run.
        if (projectResult?.state === 'failed') publish(s, { ...record, issues: retainFailures(s, record, verification, [projectResult]) });
        else if (projectResult?.state === 'unknown') publish(s, { ...record, phase: 'blocked', needsReconciliation: true,
          verification: null, reason: 'Исход команды проверки неизвестен. Сверьте результат перед продолжением.' });
        else publish(s, record);
        assertLiveInput(s);
      }
      if (projectResult) outcomes.push(projectResult);
      if (result && !result.ok) return failure(s, record, verification, outcomes, actor, 'Настроенная проверка проекта не пройдена', findings);
      const issues = updateVerificationIssues(record.issues, outcomes, scope);
      if (openVerificationIssues({ issues }).length) return failure(s, record, verification, outcomes, actor, 'Для открытых замечаний нужна сопоставленная проверка после исправления', findings);
      const trust = procedures.some(p => p.stage === 'verify') ? 'observed-verify' : specificationValidation ? 'spec-validation-and-observed-tools' : verification.compatibility ? 'compatibility-check' : specification ? 'observed-tools' : result ? 'local-check' : nativeLead(s) ? 'accepted-results' : 'observed-tools';
      publish(s, { ...record, phase: 'verified', reason: undefined, issues, repair: null, lastVerification: { ...scope, outcome: 'passed' },
        verification: { ...verification, passed: true, trust, evidenceVersion: 1, requirementEvidence: specification, items: evidence,
          ...(result && (verification.candidate?.kind === 'plain' || planNodeFor(s)?.integration?.outcome) && { integrationCheck: {
            ...verification.candidate, commandDigest: sha(check), ok: true, code: result.code, ms: result.ms, state: 'passed' } }),
          ...(verification.resource ? { openspecProof: 1 } : {}), ...(specificationValidation ? { specificationValidation } : {}),
          ...(record.automaticVerify && trust === 'observed-verify' ? { implementationVerifier: actor.id } : {}) } });
      return { ...this.detail(s), outcome: 'passed', trust, ...(specificationValidation ? { specificationValidation } : {}), method: verification.resource ? 'installed' : contract ? 'compatibility' : 'checklist' };
    },
    repair(s) {
      const record = current(s);
      const repair = record.repair;
      if (!repair || repair.paused || repair.revision !== record.revision || s.archived || s.stopping || s.status === 'stopped' || s.acpRecovery) return null;
      const issues = openVerificationIssues(record).filter((issue) => repair.issueIds.includes(issue.key));
      if (!issues.length) return null;
      return { id: repair.id, text: [
        `Harness: требуется доработка ревизии ${record.revision}.`,
        ...issues.slice(0, 10).map((issue) => `- ${issue.requirementId ?? 'Обязательная проверка'}: ${record.requirements.find((item) => item.id === issue.requirementId)?.text ?? issue.tool}. Наблюдение ${issue.observation}.` +
          (issue.actual !== undefined ? ` Фактическое значение ${JSON.stringify(issue.actual)}.` : '') +
          (issue.probe ? ` Повтори ${issue.tool} ${JSON.stringify(issue.probe.input).slice(0, 800)} с условием ${JSON.stringify(issue.probe.expect)}.` : '')),
        ...(issues.length > 10 ? ['Остальные замечания доступны в деталях workflow.'] : []),
        'Исправь только связанный дефект, снова запусти workflow_begin_verify и повтори ту же зарегистрированную проверку на новом снимке. Для текстового замечания передай resolutions с ID замечания, свежим наблюдением и точной подтверждающей цитатой. При невозможности подтверди блокер.',
      ].join('\n') };
    },
    interruptVerify(s, id, reason) {
      const record = v(s);
      if (record?.phase !== 'verifying' || record.verification?.id !== id) return;
      publish(s, { ...record, phase: 'blocked', verification: null, reason,
        lastVerification: { ...verifyScope(s, record, record.verification, s), outcome: 'unknown', reason } });
    },
    pauseRepair(s) {
      if (!nativeWork(s)) return;
      const record = v(s);
      if (!record || record.phase === 'done') return;
      const repair = record.repair && { ...record.repair, paused: true };
      if (!repair && record.phase !== 'verifying') return;
      const attempt = record.phase === 'verifying' && record.verification;
      if (attempt && !attempt.verifier && !attempt.resource && !attempt.compatibility && !nativeLead(s)) {
        const { failures, unresolved } = inspectChecklist(attempt, s, sessions.messages(s.id));
        const issues = retainFailures(s, record, attempt, failures);
        const pending = unresolved || attempt.checking;
        const reason = pending ? 'Проверка остановлена. Сверьте незавершённые вызовы перед продолжением.' : 'Остановлено пользователем';
        publish(s, { ...record, repair, issues, phase: 'blocked', reason, verification: null,
          ...(pending && { needsReconciliation: true }),
          lastVerification: { ...verifyScope(s, record, attempt, s), outcome: failures.some(f => f.state === 'failed') ? 'failed' : 'unknown', reason } });
        return;
      }
      publish(s, { ...record, repair, phase: 'blocked', reason: 'Остановлено пользователем', verification: null });
    },
    async readyToFinish(s) {
      assertLiveInput(s);
      const record = current(s);
      if (!['verified', 'reviewing'].includes(record.phase) || !record.verification?.passed || record.verification.evidenceVersion !== 1 || openVerificationIssues(record).length) fail(409, 'Нет подтверждённой проверки реализации');
      const proof = record.verification;
      if (requiresSddEvidence(record) && !proof.requirementEvidence) fail(409, 'Повторите проверку каждого критерия SDD по свежим наблюдениям');
      const proved = new Set((proof.items ?? []).filter((item) => item.evidence).map((item) => item.id));
      if (record.conflict || record.needsReconciliation || proof.revision !== record.revision ||
        (proof.planAttemptId ?? null) !== (s.plan?.attemptId ?? null) ||
        proof.goalDigest && proof.goalDigest !== sha(JSON.stringify(record.requirements)) ||
        !record.requirements.length || record.requirements.some((item) => !proved.has(item.id))) {
        fail(409, 'Проверка не подтверждает все условия текущей цели и попытки');
      }
      if (!nativeLead(s) && record.reviewRequired && (!record.review?.approved || record.review.policy !== reviewPolicy(s, record) ||
          record.review.completed.length < record.reviewCount || record.review.candidate.fingerprint !== record.verification.candidate?.fingerprint)) {
        fail(409, 'Независимое ревью результата устарело');
      }
      await unchanged(s, record, { refresh: true });
      const configured = !nativeLead(s) && checkFor(s.workspaceId);
      if (record.verification.checkPolicy !== undefined && record.verification.checkPolicy !== (configured ? sha(configured) : null)) {
        const reason = 'Настроенная проверка проекта изменилась после проверки';
        if (v(s) === record) publish(s, { ...record, phase: 'blocked', reason, previousVerification: previousVerification(record), verification: null });
        fail(409, reason);
      }
      if (record.change || record.verifyRequired || record.validateRequired || record.verification.resource) {
        const proof = record.verification;
        const procedures = currentProcedures(s, record);
        if ((proof.resource && (proof.openspecProof !== 1 || !procedures.length)) ||
            (record.verifyRequired && !procedures.some(p => p.stage === 'verify')) ||
            (record.automaticVerify && (!proof.implementationVerifier || proof.implementationVerifier !== proof.verifier ||
              proof.implementationVerifier === s.id)) ||
            ((record.validateRequired || procedures.some(p => p.stage === 'validate')) && !proof.specificationValidation)) {
          const reason = 'Обязательная проверка OpenSpec изменилась или требует повторного подтверждения';
          if (v(s) === record) publish(s, { ...record, phase: 'blocked', reason, previousVerification: previousVerification(record), verification: null });
          fail(409, reason);
        }
      }
      if (nativeLead(s)) {
        const trees = await this.acceptedTrees(s);
        if (record.verification.plan && JSON.stringify(record.verification.plan) !== JSON.stringify(planProof(planFor(s.id)))) fail(409, 'План изменился после проверки');
        if (treeProof(null, trees) !== treeProof(null, record.verification.trees)) fail(409, 'Снимки результатов изменились после проверки');
        const proof = record.verification.compatibility;
        if (new Set(trees.map((tree) => tree.workspaceId)).size > 1 && record.coverage?.compatibility?.mode === 'required' &&
          (!proof || compatibilityTrees(trees) !== proof.treesDigest || (!proof.comparisons &&
            sha(compatibilityCommand(proof.workspaceId) ?? '') !== proof.commandDigest))) {
          fail(409, 'Доказательство проверки совместимости устарело');
        }
        if (proof?.comparisons && JSON.stringify(await contractFiles(proof.comparisons, trees)) !== JSON.stringify(proof.comparisons)) {
          fail(409, 'Файлы контракта изменились после проверки');
        }
      }
      const drift = !nativeLead(s) && (await snapshot(s))?.fingerprint !== record.verification.candidate?.fingerprint;
      if (v(s) !== record) fail(409, 'Ревизия изменилась после проверки');
      assertLiveInput(s);
      if (drift) {
        const reason = 'Снимок изменился после проверки';
        publish(s, { ...record, phase: 'blocked', reason, previousVerification: previousVerification(record), verification: null });
        fail(409, reason);
      }
      assertFinishCurrent(s, record);
      return record;
    },
    mark(s, phase, reason) {
      const record = current(s);
      publish(s, { ...record, phase, reason });
    },
    invalidateForClarification(s, planId, revision) {
      const record = current(s);
      if (record.userClarification?.planId === planId && record.userClarification.revision >= revision) return;
      publish(s, { ...record, revision: record.revision + 1, phase: 'blocked',
        reason: 'Пользователь уточнил требования плана. Нужен пересмотр затронутых узлов.',
        userClarification: { planId, revision }, previousVerification: previousVerification(record), verification: null, review: null });
    },
    committed(s, record) {
      if (v(s) !== record) fail(409, 'Приёмка оригинала изменилась');
      publish(s, { ...record, phase: 'implementing', reason: 'Проверьте точный HEAD после фиксации проверенных файлов',
        previousVerification: previousVerification(record), verification: null, review: null });
    },
    reserveDirect(s, key) {
      const record = current(s);
      if (record.directLaunch && record.directLaunch !== key) fail(409, 'Для этого workflow уже зарезервирован один writer');
      if (!record.directLaunch) publish(s, { ...record, directLaunch: key });
    },
    state: current,
  };
}
