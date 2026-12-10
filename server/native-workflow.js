import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { expandHome } from './config.js';
import { resolveInside } from './fs.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { redactHistory } from './acp-recovery.js';
import { taskMethod } from './task-method.js';
import { discoverSddWorkflows, discoverTaskSkills, readSddWorkflow } from './sdd-workflows.js';
import { runCheck } from './checks.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const sddPaths = (text) => {
  const pattern = /(?<=^|[\s([{])(?:`([^`\r\n]+)`|"([^"\r\n]+)"|«([^»\r\n]+)»|<([^>\r\n]+)>|([^\s)\]>"`«»]+))/gm;
  const paths = [...(text ?? '').matchAll(pattern)].map((match) => {
    const raw = match.slice(1).find(Boolean)?.replace(/[.,;:!?]+$/, '') ?? '';
    return /^https?:\/\//i.test(raw) ? raw : raw.replaceAll('\\', '/').replace(/\/+/g, '/');
  });
  return [...new Set(paths.filter((file) => /(?:^|\/)openspec\/changes\/[a-z0-9][a-z0-9_-]*\/[^/?#]+(?:\/[^/?#]+)*\.md$/i.test(file)))];
};
const sha = (text) => createHash('sha256').update(text).digest('hex');
const conflictPrefix = 'Противоречие между требованиями: ';
const clarificationDigest = (text) => sha(text.trim().replace(/\s+/gu, ' '));

export const nativeWork = (session) => session?.workflow?.harness === true;
export const nativeLead = (session) => nativeWork(session) && (!!session.atRoot || !!session.routingId || session.role === 'coordinator');

export const NATIVE_INSTRUCTIONS = [
  '[harness] Реализация ведётся штатным workflow Harness. Исходная задача или СА задаёт цель, SDD уточняет реализацию. Сопоставь источники и код до правок. При содержательном противоречии вызови workflow_prepare с conflict и попроси уточнить, не выбирай молча.',
  'Вызови workflow_prepare с прочитанными источниками sa/sdd и критериями. Для выбранного change загрузи доступную процедуру apply через workflow_skill в этапе implementation. Отсутствие SА или SDD не останавливает обычную реализацию. Для сложного случая с несколькими репозиториями используется один submit_plan; для одного репозитория в общей папке запроси одного writer через worker_start. Общую папку не редактируй.',
  'После реализации вызови workflow_begin_verify, выполни выбранную проверку и workflow_verify с каждым результатом. Затем worker_done. Ни ссылка, ни заявление об успехе не заменяют результат проверки. Если проверка не сошлась, не заявляй DONE. Не публикуй, не архивируй и не меняй статус трекера самостоятельно.',
].join('\n');

export function createNativeWorkflow({ store, sessions, config, workspaces, taskFor, checkFor, planFor, childrenFor }) {
  const state = store.db.nativeWorkflows ||= {};
  const v = (s) => state[s.id];
  const references = (record) => ({
    revision: record.revision,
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
  const authorityProof = (task) => task ? sha(JSON.stringify([task.id, task.title, task.description, task.workspaceId, task.targets])) : null;
  const sourceProof = (sources) => sha(JSON.stringify(sources.map((entry) => JSON.stringify([entry.kind, entry.file ?? entry.path, entry.digest])).sort()));
  const treeProof = (candidate, trees) => {
    const checked = candidate ? [candidate] : trees;
    return checked?.length && checked.every((tree) => tree.cwd && tree.fingerprint)
      ? sha(JSON.stringify(checked.map((tree) => JSON.stringify([tree.cwd, tree.fingerprint])).sort())) : null;
  };
  function previousVerification(record) {
    if (!record?.verification?.passed) return record?.previousVerification;
    const { verification } = record;
    return { id: verification.id, revision: record.revision, scope: record.preparedScope,
      sources: sourceProof(record.sources), tree: treeProof(verification.candidate, verification.trees),
      keys: record.requirementKeys, items: verification.items.map(({ id, evidence }) => ({ id, evidence })) };
  }
  function statusIntent(item) {
    if (item.from !== 'user' || item.answerTo || item.executionText || item.options && Object.keys(item.options).length) return null;
    const text = item.text?.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!?…]+$/, '');
    if (/^(?:статус|как статус|какой статус|как дела|покажи (?:текущий )?статус|что уже сделано|status|what is the status|show status)$/.test(text)) return 'status';
    if (/^(?:продолжай|продолжи|продолжить|продолжай работу|продолжи работу|continue|keep going)$/.test(text)) return 'continue';
    return null;
  }
  function statusReply(record) {
    if (record.conflict) return 'Работа ждёт вашего решения по конфликту требований. Сообщите, какой вариант принять.';
    const count = record.verification?.passed ? record.verification.items.length : 0;
    const progress = `Ревизия ${record.revision}. Подтверждено ${count} из ${record.requirements.length} пунктов.`;
    const phase = {
      done: 'Работа завершена.', verified: 'Проверка пройдена. Ожидается итоговый отчёт.',
      verifying: 'Идёт проверка.', reviewing: 'Идёт независимое ревью.',
      implementing: 'Этап реализации. Итоговая проверка ещё не пройдена.', preparing: 'Ожидается подготовка требований.',
      blocked: 'Работа приостановлена.', failed: 'Работа завершилась с ошибкой.',
    }[record.phase];
    return [phase, progress, record.reason].filter(Boolean).join(' ');
  }
  const publish = (s, record) => {
    state[s.id] = record;
    const nativeWorkflow = {
      phase: record.phase, profile: record.profile, revision: record.revision, required: record.requirements.length,
      verified: record.verification?.passed ? record.verification.items.length : 0, reviewRequired: record.reviewRequired === true,
      ...(record.verification?.passed ? { trust: record.verification.trust } : {}),
      ...(record.reason ? { reason: record.reason } : {}), ...(record.missingResource ? { missingResource: record.missingResource } : {}),
    };
    store.commitDb();
    sessions.update(s.id, { nativeWorkflow });
  };
  const blank = (revision = 1) => ({ phase: 'preparing', profile: 'FAST', revision, requirements: [], sources: [] });
  const current = (s) => {
    if (!nativeWork(s)) fail(403, 'Нужен нативный workflow Harness');
    return v(s) ?? blank();
  };
  const snapshot = (cwd) => candidateEvidence(cwd, config.git?.excludeFromCommit).catch(() => null);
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
      return message.kind === 'question' && message.at >= conflict.at && !question?.originSessionId && !question?.optional &&
        question?.answeredBy === 'user' && question.answeredAt >= conflict.at && typeof question.answer === 'string' && question.answer.trim() && !question.answer.trim().endsWith('?') &&
        !statusIntent({ from: 'user', text: question.answer });
    });
  }

  const successfulTools = (s, after = 0) => sessions.messages(s.id).filter((m) =>
    m.kind === 'tool' && m.at >= after && m.tool?.status === 'ok' && typeof m.tool.output === 'string' && m.tool.output.trim());
  const toolArgs = (m) => { try { return JSON.stringify(m.tool.input); } catch { return ''; } };
  const observed = (s, references, after) => {
    const tools = successfulTools(s, after);
    return [...new Set(references || [])].map((id) => {
      const match = tools.find((m) => m.id === id);
      if (!match) fail(409, 'Нужно успешное наблюдаемое действие текущего чата после начала проверки');
      return match;
    });
  };
  const projects = () => workspaces().filter((w) => w.isGit && !w.kind);
  const resolved = (s, record, stage) => {
    const ws = projects().find((w) => w.id === record.workspaceIds?.[0]);
    const cwd = nativeLead(s) && ws ? ws.path : s.cwd;
    const { resources } = discoverSddWorkflows({ cwd, agentCfg: config.agents[s.agent], projectDirs: projects().map((w) => w.path) });
    const resource = resources[stage];
    return { resource, read: resource && readSddWorkflow(resource, { documentationOnly: s.workflow.intent === 'draft-sdd' }) };
  };

  async function source(s, input, cwd, { directory = false, expectedFile } = {}) {
    if (typeof input?.path !== 'string' || !input.path || !['sa', 'sdd'].includes(input.kind) || input.path.length > 2000) fail(400, 'Источник должен быть СА или SDD');
    if (!directory && /^https?:\/\//i.test(input.path)) {
      let url;
      try { url = new URL(input.path); } catch { fail(400, 'Некорректная ссылка на источник'); }
      if (url.username || url.password || [...url.searchParams.keys()].some((key) => /token|secret|password|credential|^api[_-]?key$/i.test(key))) fail(400, 'Источник не должен содержать учётные данные');
      const read = successfulTools(s).findLast((m) => /(?:^|[_.])(?:read|read_file|read_url|fetch|fetch_url|get|get_page|get_document|get_task)$/i.test(m.tool.name) && toolArgs(m)?.includes(JSON.stringify(input.path)));
      if (!read || Buffer.byteLength(read.tool.output) > 256000) fail(409, 'Ссылка не подтверждает чтение источника: нужен компактный результат инструмента');
      const mentionedChange = input.kind === 'sdd' ? /\/openspec\/changes\/([a-z0-9][a-z0-9_-]*)\//i.exec(url.pathname)?.[1] : undefined;
      return { kind: input.kind, path: input.path, digest: sha(read.tool.output), observation: read.id,
        ...(mentionedChange ? { mentionedChange } : {}), lines: normativeLines(read.tool.output, input.kind, url.pathname) };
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
      if (forbidden(checked.real) || (!directory && !textFile.test(checked.real))) fail(400, 'Нужен безопасный текстовый источник СА или SDD');
      const stat = await fs.stat(checked.real).catch(() => null);
      if (directory ? stat?.isDirectory() : stat?.isFile()) found.set(checked.real, { ...checked, relative, stat });
    }
    if (!scoped) fail(400, 'Источник вне проверенных папок');
    if (found.size !== 1) fail(409, found.size ? 'Укажите точный путь к неоднозначному источнику' : 'Нужен доступный компактный текстовый источник');
    const [{ real: file, abs, root, relative, stat }] = found.values();
    if (expectedFile && file !== expectedFile) fail(409, 'Физический путь источника изменился');
    const changePattern = /^(.*[/\\]openspec[/\\]changes[/\\]([a-z0-9][a-z0-9_-]*))(?=[/\\]|$)/i;
    const physical = input.kind === 'sdd' && changePattern.exec(file);
    const addressed = input.kind === 'sdd' && changePattern.exec(abs);
    if (addressed && (!physical || path.relative(addressed[1], physical[1]) !== '')) fail(409, 'Путь OpenSpec ведёт в другой каталог change');
    const change = physical ? { change: physical[2], changeDirectory: physical[1] } : {};
    if (directory) return change;
    if (stat.size > 256000) fail(409, 'Нужен доступный компактный текстовый источник');
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => fail(409, 'Источник недоступен для чтения'));
    let bytes;
    try {
      const current = await handle.stat();
      const resolved = resolveInside(root, relative);
      if (resolved.real !== file || !current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.size > 256000) fail(409, 'Источник изменился во время чтения');
      bytes = Buffer.alloc(current.size + 1);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead !== current.size) fail(409, 'Источник изменился во время чтения');
      bytes = bytes.subarray(0, bytesRead);
    } finally { await handle.close(); }
    return { kind: input.kind, path: input.path, file, workspaceId: workspace?.id, ...change,
      digest: sha(bytes), lines: normativeLines(bytes.toString('utf8'), input.kind, file) };
  }

  function normativeLines(text, kind, file) {
    const output = [];
    const tasks = kind === 'sdd' && /(?:^|[/\\])tasks\.md$/i.test(file);
    const record = (line, value) => output.push({ line, text: redactHistory(value).slice(0, 360) });
    const markdown = text.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => comment.replace(/[^\r\n]/g, ' '));
    const lines = markdown.split(/\r?\n/);
    const bareList = kind === 'sa' && lines.every((line) => !line.trim() || /^ {0,3}(?:[-+*]|\d+[.)])\s/.test(line));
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
        criteria = kind === 'sa' && normativeHeading.test(title);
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

  async function unchanged(s, record) {
    if ((record.sessionScope && record.sessionScope !== sessionScope(s)) ||
      (record.authorityProof && record.authorityProof !== authorityProof(taskFor(s)))) fail(409, 'Область задачи изменилась после подготовки');
    for (const entry of record.sources) {
      if (entry.file) {
        const cwd = nativeLead(s) && record.workspaceIds?.length === 1 ? projects().find((ws) => ws.id === record.workspaceIds[0])?.path : s.cwd;
        const current = await source(s, entry, cwd, { expectedFile: entry.file }).catch(() => null);
        if (!current || current.digest !== entry.digest) fail(409, 'СА или SDD изменился после подготовки');
      }
      if (entry.observation && !successfulTools(s).some((m) => m.id === entry.observation && sha(m.tool.output) === entry.digest)) {
        fail(409, 'Наблюдение источника больше не совпадает');
      }
    }
  }

  return {
    detail(s) { return nativeWork(s) || s?.workflow?.intent === 'draft-sdd' ? references(v(s) ?? blank()) : null; },
    async beginTurn(s, items) {
      if (!nativeWork(s)) {
        if (s.workflow?.intent === 'draft-sdd' && !v(s)) publish(s, { ...blank(), profile: 'STANDARD',
          ...(s.workflow.missingResource ? { missingResource: s.workflow.missingResource } : {}) });
        return;
      }
      const previous = v(s);
      const fresh = items.filter((item) => item.from === 'user' && !item.recorded && !previous?.user?.includes(item.id));
      const requirements = fresh.filter((item) => !statusIntent(item));
      const local = previous && items.length && items.every(statusIntent);
      const onlyStatus = local && items.every((item) => statusIntent(item) === 'status');
      const conflict = unresolved(s, previous, fresh);
      const answered = conflict && humanAnswer(s, conflict);
      if (conflict && !answered && !requirements.some((item) => !item.answerTo && item.text?.trim() &&
        !item.text.trim().endsWith('?') && !conflict.prior.includes(clarificationDigest(item.text)))) {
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
          baseline = await snapshot(s.cwd);
          drift = checked.candidate.cwd !== s.cwd || !baseline || baseline.fingerprint !== checked.candidate.fingerprint;
        } else if (!drift && checked?.trees?.length) {
          const trees = await this.acceptedTrees(s).catch(() => null);
          drift = treeProof(null, trees) !== treeProof(null, checked.trees);
        }
        if (v(s) !== previous || sessionScope(s) !== scope) return this.beginTurn(s, items);
        if (!drift) {
          return local && (onlyStatus || ['done', 'verifying', 'reviewing'].includes(previous.phase)) ? statusReply(previous) : undefined;
        }
      }
      if (!nativeLead(s) && baseline === undefined) baseline = await snapshot(s.cwd);
      if (v(s) !== previous || sessionScope(s) !== scope) return this.beginTurn(s, items);
      const prior = previousVerification(previous);
      const record = {
        ...blank((previous?.revision ?? 0) + 1), ...(previous ? { profile: previous.profile, followUp: true } : {}),
        sessionScope: scope, user: [...(previous?.user ?? []), ...fresh.map((item) => item.id)],
        ...(prior ? { previousVerification: prior } : {}), ...(baseline !== undefined ? { baseline } : {}),
      };
      const selected = requirements.flatMap((item) => sddPaths(item.text));
      record.targets = selected.length ? [...new Set(selected)] : previous?.targets ?? [];
      if (drift) record.reason = 'Снимок, область или источник изменились. Нужно заново подготовить и проверить результат.';
      if (previous?.phase === 'done') s.report = null;
      publish(s, record);
      if (onlyStatus) return statusReply(record);
    },
    recover() {
      for (const [id, record] of Object.entries(state)) {
        const session = sessions.find(id);
        if (session && (record.verification?.checking || (record.phase === 'verifying' && record.verification?.verifier && !sessions.isRunning(record.verification.verifier)))) {
          publish(session, { ...record, phase: 'blocked', reason: 'Исход проверки перед перезапуском неизвестен; требуется сверка', needsReconciliation: true, verification: null });
        } else if (session && (session.nativeWorkflow?.phase !== record.phase || session.nativeWorkflow?.revision !== record.revision)) publish(session, record);
      }
    },
    async prepare(s, args) {
      let record = current(s);
      const conflict = unresolved(s, record);
      if (conflict) {
        if (!record.conflict) publish(s, { ...record, conflict, requirements: [], verification: null });
        // A blocking question may be answered while the same provider turn is still running.
        await this.beginTurn(s, []);
        record = current(s);
        if (record.conflict) fail(409, 'Нужен ответ пользователя на конфликт требований');
      }
      if (!['preparing', 'blocked'].includes(record.phase)) fail(409, 'Подготовка уже зафиксирована');
      if (args.conflict) {
        publish(s, { ...record, phase: 'blocked', conflict: captureConflict(s), requirements: [], verification: null,
          reason: conflictPrefix + redactHistory(String(args.conflict)).slice(0, 240) });
        return this.detail(s);
      }
      const ids = [...new Set(args.workspaceIds || [])];
      if (nativeLead(s) && (!ids.length || ids.some((id) => !projects().some((ws) => ws.id === id)))) fail(400, 'Выберите точные ID зарегистрированных репозиториев');
      const scoped = s.workRoute?.workspaceIds ?? [];
      if (scoped.length && ids.some((id) => !scoped.includes(id))) fail(403, 'Репозиторий вне выбранной области');
      if (!nativeLead(s) && ids.some((id) => id !== s.workspaceId)) fail(403, 'Чужой репозиторий вне области исполнителя');
      if (!Array.isArray(args.sources) || args.sources.length > 12 || !Array.isArray(args.criteria) || !args.criteria.length ||
        args.criteria.length > 48 || args.criteria.some((item) => typeof item !== 'string' || !item.trim() || item.length > 360)) fail(400, 'Нужны источники и непустые поштучные критерии');
      const cwd = nativeLead(s) && ids.length === 1 ? projects().find((ws) => ws.id === ids[0]).path : s.cwd;
      const authority = taskFor(s);
      const entries = await Promise.all(args.sources.map((entry) => source(s, entry, cwd)));
      const sd = entries.some((entry) => entry.kind === 'sdd');
      const sa = entries.some((entry) => entry.kind === 'sa');
      const targets = record.targets?.length ? record.targets : [s.workflow.requiredSource].filter(Boolean);
      if ((s.workflow.intent === 'implement-sdd' || targets.length) && !sd) fail(409, 'Сначала прочитайте указанный SDD');
      const normalize = (value) => value.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/(?<!:)\/+/g, '/');
      const comparable = (value) => process.platform === 'win32' && !/^https?:\/\//i.test(value) ? normalize(value).toLowerCase() : normalize(value);
      if (targets.some((target) => !entries.some((entry) => {
        if (entry.kind !== 'sdd') return false;
        const want = comparable(target);
        return [entry.path, entry.file].filter(Boolean).map(comparable).some((file) => file === want ||
          (!path.isAbsolute(target) && !/^https?:\/\//i.test(target) && entry.file && file.endsWith('/' + want)));
      }))) fail(409, 'Подтвердите каждый указанный источник SDD');
      if (!nativeLead(s) && record.baseline && (await snapshot(s.cwd))?.fingerprint !== record.baseline.fingerprint) {
        fail(409, 'Рабочее дерево изменилось до фиксации источников');
      }
        if (v(s) !== record && v(s)) fail(409, 'Ревизия постановки изменилась');
      const required = args.criteria.map((text, index) => ({ id: `task:${index + 1}`, text: redactHistory(text).slice(0, 360) }));
      for (const [index, entry] of entries.entries()) {
        for (const item of entry.lines) required.push({ id: `${entry.kind}:${index + 1}:${item.line}`, text: item.text, source: { path: entry.path, line: item.line } });
      }
      if (required.length > 120) fail(409, 'Разделите большую постановку на проверяемые узлы');
      const method = taskMethod({ cwd, paths: args.paths ?? [], risks: args.risks,
        requestedCrossReview: args.independentModel === true,
        existingProfile: s.workflow.profile || args.profile || record.profile,
        request: { mode: sd ? 'sdd' : record.followUp ? 'follow-up' : 'normal', text: authority?.id ?? '',
          obvious: args.obvious === true, estimatedLines: args.estimatedLines } });
      if (method.guidance.scope.confirmExpansion) fail(409, 'Пути реализации требуют согласования области');
      const profile = method.profile;
      const changes = new Map(entries.filter((entry) => entry.changeDirectory).map((entry) => [entry.changeDirectory, entry]));
      if (changes.size > 1) fail(409, 'Несколько каталогов OpenSpec change: уточните, какой относится к задаче');
      let { change = null, changeDirectory = null } = changes.values().next().value ?? {};
      const named = new Set(entries.map((entry) => entry.change ?? entry.mentionedChange).filter(Boolean));
      if (named.size > 1) fail(409, 'Несколько OpenSpec change: уточните, какой относится к задаче');
      if (args.change != null) {
        if (typeof args.change !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(args.change) || args.change.toLowerCase() === 'archive' ||
          (named.size && !named.has(args.change))) fail(409, 'Указанный change не совпадает с выбранным SDD');
        if (!change) ({ change, changeDirectory } = await source(s, { kind: 'sdd', path: `openspec/changes/${args.change}` }, cwd, { directory: true }));
      }
      const verifyRequired = args.verifyRequired === true || sd;
      const provedAuthority = authorityProof(authority);
      const preparedScope = sha(JSON.stringify([sessionScope(s), [...ids].sort(), [...new Set((args.paths ?? []).filter((file) => typeof file === 'string' && file.trim()).map((file) => path.resolve(cwd, file)))].sort(),
        provedAuthority, changeDirectory, profile, verifyRequired, method.reviewCount]));
      const requirementKeys = Object.fromEntries(required.map((item, index) => [item.id,
        sha(JSON.stringify(item.source ? [item.source, item.text] : args.criteria[index]))]));
      const prior = record.previousVerification;
      let carried;
      if (prior?.tree && prior.scope === preparedScope && prior.sources === sourceProof(entries)) {
        const candidate = !nativeLead(s) && await snapshot(s.cwd);
        const trees = nativeLead(s) && await this.acceptedTrees(s).catch(() => null);
        const tree = treeProof(candidate ? { ...candidate, cwd: s.cwd } : null, trees);
        if (tree === prior.tree) carried = Object.fromEntries(prior.items.filter(({ id }) =>
          prior.keys?.[id] && prior.keys[id] === requirementKeys[id]).map((item) => [item.id, item]));
      }
      const next = { ...record, change, changeDirectory, verifyRequired, phase: 'implementing', reason: undefined, profile, method,
        reviewCount: method.reviewCount, reviewRequired: method.reviewCount > 0, independentModel: method.reviewCount > 1, workspaceIds: ids,
        requirements: required, sources: entries, authority: authority?.id ?? 'user', authorityProof: provedAuthority, verification: null, preparedScope, requirementKeys, carried,
        sessionScope: sessionScope(s) };
      if (next.verifyRequired && !next.change) {
        publish(s, { ...next, phase: 'blocked', reason: 'Не подтверждён ID OpenSpec change для обязательной проверки' });
        return { ...this.detail(s), method, profile, needsChange: true };
      }
      if (sa && sd) {
        const [auditSkill] = discoverTaskSkills(['task-requirements-audit'],
          { cwd, agentCfg: config.agents[s.agent], projectDirs: projects().map((w) => w.path) });
        if (args.audit && auditSkill && readSddWorkflow(auditSkill) && !record.loadedSkills?.includes('task-requirements-audit')) {
          fail(409, 'Загрузите установленный task-requirements-audit для подготовленной таблицы');
        }
        const audit = Array.isArray(args.audit) ? new Map(args.audit.map((entry) => [entry?.id, entry])) : null;
        if (!audit) {
          publish(s, { ...next, phase: 'preparing', reason: 'Сопоставьте СА, SDD и исходный код по каждому пункту' });
          return { ...this.detail(s), phase: 'preparing', auditRequired: true, method, changeDirectory };
        }
        if (audit.size !== required.length || !required.every((item) => audit.has(item.id))) fail(409, 'В таблице СА↔SDD↔код пропущен пункт');
        const inventory = [];
        const decisions = new Set(['implement', 'as-sa', 'sdd-clarification', 'already-done', 'out-of-scope']);
        for (const [id, entry] of audit) {
          if (!decisions.has(entry.decision) || typeof entry.reason !== 'string' || !entry.reason.trim() ||
            typeof entry.code !== 'string' || !entry.code.trim() || entry.code.length > 500) fail(400, `Нужно решение и привязка к коду: ${id}`);
          const address = resolveInside(cwd, entry.code).real;
          const stat = await fs.stat(address).catch(() => null);
          if (!stat?.isFile() || stat.size > 2000000) fail(409, `Не подтверждён файл исходного кода: ${id}`);
          inventory.push({ ...entry, codeDigest: sha(await fs.readFile(address)) });
        }
        next.audit = inventory;
      }
      if (v(s) !== record && v(s)) fail(409, 'Ревизия постановки изменилась');
      publish(s, next);
      const apply = next.change && !nativeLead(s) && resolved(s, next, 'apply').resource;
      return { ...this.detail(s), method, profile, ...(changeDirectory ? { changeDirectory } : {}), ...(next.verifyRequired && !next.change ? { needsChange: true } : {}), ...(apply ? { apply: { kind: apply.kind, name: apply.name } } : {}) };
    },
    skill(s, args) {
      const record = current(s);
      if (args.name === 'apply' && args.phase === 'implementation' && record.phase === 'implementing' && record.change && !nativeLead(s)) {
        const { read } = resolved(s, record, 'apply');
        if (!read) return { available: false, name: 'apply' };
        publish(s, { ...record, loadedSkills: [...new Set([...(record.loadedSkills ?? []), 'apply'])] });
        return { available: true, ...read };
      }
      const phases = { requirements: ['preparing', 'blocked'], implementation: ['implementing'], review: ['reviewing'], completion: ['verifying', 'verified'] };
      if (!phases[args.phase]?.includes(record.phase) || !record.method?.skillsByPhase?.[args.phase]?.includes(args.name)) fail(403, 'Навык не относится к выбранному этапу задачи');
      const [descriptor] = discoverTaskSkills([args.name], { cwd: s.cwd, agentCfg: config.agents[s.agent], projectDirs: projects().map((w) => w.path) });
      const read = descriptor && readSddWorkflow(descriptor);
      if (!read) return { available: false, name: args.name };
      publish(s, { ...record, loadedSkills: [...new Set([...(record.loadedSkills ?? []), args.name])] });
      return { available: true, ...read };
    },
    async beginReview(s) {
      const record = current(s);
      if (nativeLead(s) || !record.reviewRequired) return null;
      if (record.phase === 'reviewing') return { pending: true };
      if (!record.requirements.length) fail(409, 'Сначала подготовьте источники');
      if (record.change && resolved(s, record, 'apply').read && !record.loadedSkills?.includes('apply')) {
        fail(409, 'До ревью загрузите выбранную процедуру apply через workflow_skill');
      }
      await unchanged(s, record);
      const candidate = await snapshot(s.cwd);
      if (!candidate) fail(409, 'Не удалось зафиксировать дерево для независимого ревью');
      if (v(s) !== record) fail(409, 'Ревизия изменилась');
      if (record.review?.approved && record.review.candidate.fingerprint === candidate.fingerprint) return null;
      const prior = record.review?.candidate.fingerprint === candidate.fingerprint ? record.review.completed ?? [] : [];
      const review = { revision: record.revision, candidate, approved: false, completed: prior };
      publish(s, { ...record, phase: 'reviewing', review, verification: null });
      return { pending: false };
    },
    async acceptReview(s, ids, readReviewer) {
      const record = current(s);
      if (record.phase !== 'reviewing' || !record.review || !record.requirements.every((item) => ids?.includes(item.id))) {
        fail(409, 'Ревью не подтвердило каждый пункт текущей ревизии');
      }
      await unchanged(s, record);
      if ((await snapshot(s.cwd))?.fingerprint !== record.review.candidate.fingerprint || v(s) !== record) {
        fail(409, 'Снимок изменился после назначения ревью');
      }
      const reviewer = readReviewer();
      const previous = record.review.completed;
      if (previous.some((item) => item.id === reviewer.id) || record.independentModel &&
        (!reviewer.observed || !reviewer.family || !reviewer.providerSession || previous.some((item) =>
          !item.observed || !item.family || !item.providerSession || item.family === reviewer.family || item.providerSession === reviewer.providerSession))) {
        fail(409, 'Кросс-ревью требует разные сессии и подтверждённые семьи моделей');
      }
      const completed = [...previous, reviewer];
      const approved = completed.length >= record.reviewCount;
      publish(s, { ...record, phase: 'implementing', review: { ...record.review, approved, completed } });
      return { approved };
    },
    criticalReview(s) {
      const record = current(s);
      publish(s, { ...record, reviewCount: 2, reviewRequired: true, independentModel: true });
    },
    async acceptedTrees(s) {
      const plan = planFor(s.id);
      const children = childrenFor(s.id);
      const trees = plan
        ? (plan.nodes.length && plan.nodes.every((node) => node.state === 'accepted') ? plan.nodes.flatMap((node) => node.evidence?.candidates ?? []) : [])
        : children.length === 1 && children[0].nativeWorkflow?.phase === 'done' ? [v(children[0])?.verification?.candidate].filter(Boolean) : [];
      if (!trees.length) fail(409, 'Не все результаты исполнения приняты');
      for (const tree of trees) {
        if ((await snapshot(tree.cwd))?.fingerprint !== tree.fingerprint) fail(409, 'Снимок результата изменился после приёмки');
      }
      return trees;
    },
    async beginVerify(s) {
      const record = current(s);
      if (record.needsReconciliation || (!['implementing', 'verifying'].includes(record.phase) &&
          !(record.phase === 'blocked' && record.requirements.length))) fail(409, 'Сначала подготовьте источники или разрешите неизвестный исход');
      if (record.verification?.checking || record.verification?.verifier) fail(409, 'Проверка уже запущена');
      await unchanged(s, record);
      const trees = nativeLead(s) ? await this.acceptedTrees(s) : null;
      const candidate = trees ? null : await snapshot(s.cwd);
      if (!candidate && !trees) fail(409, 'Не удалось зафиксировать проверяемое рабочее дерево');
      if (record.reviewRequired && !trees && (!record.review?.approved || record.review.candidate.fingerprint !== candidate.fingerprint)) {
        fail(409, 'Финальную проверку нужно выполнить после независимого ревью этого снимка');
      }
      const selected = record.change && !trees ? resolved(s, record, 'verify') : {};
      if (selected.resource && !selected.read) fail(409, 'Ресурс verify изменился или недоступен');
      if (record.verifyRequired && !trees && !record.change) {
        publish(s, { ...record, phase: 'blocked', missingResource: undefined, reason: 'Не подтверждён ID OpenSpec change для обязательной проверки' });
        fail(409, 'Сначала подтвердите ID OpenSpec change для обязательной проверки');
      }
      if (record.verifyRequired && !trees && !selected.resource) {
        publish(s, { ...record, phase: 'blocked', missingResource: 'verify', reason: 'Обязательная OpenSpec verify недоступна' });
        fail(409, 'Обязательная OpenSpec verify недоступна');
      }
      const verification = { id: randomUUID(), at: Date.now(), candidate: candidate && { cwd: s.cwd, ...candidate }, trees, resource: selected.resource ?? null,
        resourceDigest: selected.read ? sha(selected.read.text) : null };
      if (v(s) !== record) fail(409, 'Ревизия изменилась до проверки');
      publish(s, { ...record, phase: 'verifying', verification,
        missingResource: record.change && !trees && !selected.resource ? 'verify' : undefined });
      return { id: verification.id, requirements: references(record).requirements, resource: selected.read ?? null, change: record.change,
        candidate: verification.candidate, method: selected.resource ? 'installed' : 'checklist' };
    },
    bindVerifier(s, id, verifier) {
      const record = current(s);
      if (record.verification?.id !== id || record.phase !== 'verifying' || record.verification.verifier) fail(409, 'Попытка verify устарела');
      publish(s, { ...record, verification: { ...record.verification, verifier } });
    },
    async verify(s, args, actor = s) {
      const record = current(s);
      const verification = record.verification;
      if (record.phase !== 'verifying' || !verification || args.id !== verification.id || verification.checking) fail(409, 'Нужна актуальная попытка проверки');
      if (verification.resource && (verification.verifier !== actor.id || actor.id === s.id || actor.cwd !== verification.candidate?.cwd)) fail(403, 'Результат установленной процедуры принимает только её проверяющая попытка');
      if (!verification.resource && actor.id !== s.id) fail(403, 'Чужая проверка');
      if (args.outcome !== 'passed') {
        publish(s, { ...record, phase: 'blocked', reason: 'Реализация не прошла проверку', verification: null });
        return this.detail(s);
      }
      const expected = new Set(record.requirements.map((item) => item.id));
      const items = Array.isArray(args.items) && new Map(args.items.map((item) => [item?.id, item]));
      if (!items || args.items.length !== expected.size || items.size !== expected.size || [...items.keys()].some((id) => !expected.has(id))) {
        fail(409, 'Проверьте каждый обязательный пункт');
      }
      await unchanged(s, record);
      const check = !nativeLead(s) && checkFor(s.workspaceId);
      if (s.plan?.access === 'write' && !check) fail(409, 'Для узла записи не настроена обязательная проверка');
      const started = verification.at;
      const all = successfulTools(actor, started);
      const evidence = [];
      let exactCommands = [];
      if (verification.resource) {
        if (!Array.isArray(args.findings) || !args.findings.every((item) => item && ['CRITICAL', 'HIGH', 'WARNING', 'SUGGESTION'].includes(item.severity) && typeof item.message === 'string')) fail(400, 'Нужны структурированные findings проверяющего');
        if (args.findings.some((item) => item.severity === 'CRITICAL' || item.severity === 'HIGH')) {
          publish(s, { ...record, phase: 'blocked', reason: 'Остались CRITICAL/HIGH замечания verify', verification: null });
          fail(409, 'Остались CRITICAL/HIGH замечания verify');
        }
        const live = resolved(s, record, 'verify').read;
        if (!live || sha(live.text) !== verification.resourceDigest || live.file !== verification.resource.file || live.kind !== verification.resource.kind) fail(409, 'Ресурс verify изменился');
        if (live.kind === 'skill' && !all.some((m) => /(?:^|[_.])skill$/i.test(m.tool.name) && toolArgs(m)?.includes(`"${live.name}"`))) {
          fail(409, 'Проверяющий не загрузил выбранный навык verify');
        }
        exactCommands = live.text.split(/\r?\n/).map((line) => line.trim()).filter((line) =>
          /^(?:node|openspec)\s/.test(line) && line.includes(record.change));
      }
      for (const [id, item] of items) {
        const tools = observed(actor, item.evidence, started);
        if (verification.resource) {
          const shell = tools.filter((m) => /(?:shell|exec)/i.test(m.tool.name))
            .map((m) => m.tool.input?.command).filter((command) => typeof command === 'string').map((command) => command.trim());
          const ran = shell.some((command) => exactCommands.includes(command) || (command.startsWith(`openspec validate ${record.change}`) &&
            /^(?:\s+--strict)?$/.test(command.slice(`openspec validate ${record.change}`.length))));
          const instructions = shell.some((command) => command === `openspec instructions verify --change ${record.change}` ||
            command === `openspec instructions verify --change ${record.change} --json`);
          const checkedCode = tools.some((message) => /read|search|glob|grep/i.test(message.tool.name) &&
            !/openspec[/\\]changes[/\\]/i.test(toolArgs(message) ?? ''));
          if (!ran && !(instructions && checkedCode)) fail(409, `Нет наблюдаемого запуска выбранного verify для пункта ${id}`);
        }
        if (!verification.resource && !nativeLead(s) && !check && !tools.length &&
          (record.profile !== 'FAST' || verification.candidate?.fingerprint === record.baseline?.fingerprint || typeof item.note !== 'string' || !item.note.trim())) fail(409, `Нет наблюдения для пункта ${id}`);
        evidence.push({ id, evidence: tools.length ? `наблюдение ${tools.at(-1).id}` : check ? 'проверка проекта: exit 0' :
          nativeLead(s) ? 'принятый снимок Harness' : redactHistory(item.note).slice(0, 180) });
      }
      if (v(s) !== record) fail(409, 'Ревизия изменилась во время проверки');
      const checking = { ...record, verification: { ...verification, checking: true } };
      publish(s, checking);
      const result = check && await runCheck({ cwd: s.cwd, command: check, timeoutMs: (config.checks?.timeoutMin ?? 15) * 60000 });
      if (v(s) !== checking) fail(409, 'Ревизия изменилась во время проверки');
      try {
        if (result && !result.ok) fail(409, 'Команда проверки завершилась с ошибкой');
        if (nativeLead(s)) {
          if (treeProof(null, await this.acceptedTrees(s)) !== treeProof(null, verification.trees)) fail(409, 'Снимки результатов изменились во время проверки');
        } else if ((await snapshot(s.cwd))?.fingerprint !== verification.candidate?.fingerprint) fail(409, 'Снимок изменился во время проверки');
        await unchanged(s, record);
      } catch (error) {
        if (v(s) === checking) publish(s, { ...record, phase: 'blocked', reason: error.message, verification: null });
        throw error;
      }
      if (v(s) !== checking) fail(409, 'Ревизия изменилась во время проверки');
      const trust = verification.resource ? 'observed-verify' : result ? 'local-check' : nativeLead(s) ? 'accepted-results' : 'agent-checklist';
      publish(s, { ...record, phase: 'verified', verification: { ...verification, passed: true, trust, items: evidence } });
      return { ...this.detail(s), trust, method: verification.resource ? 'installed' : 'checklist' };
    },
    async readyToFinish(s) {
      const record = current(s);
      if (!['verified', 'reviewing'].includes(record.phase) || !record.verification?.passed) fail(409, 'Нет подтверждённой проверки реализации');
      await unchanged(s, record);
      if (nativeLead(s) && treeProof(null, await this.acceptedTrees(s)) !== treeProof(null, record.verification.trees)) fail(409, 'Снимки результатов изменились после проверки');
      if (!nativeLead(s) && (await snapshot(s.cwd))?.fingerprint !== record.verification.candidate?.fingerprint) fail(409, 'Снимок изменился после проверки');
      if (v(s) !== record) fail(409, 'Ревизия изменилась после проверки');
      return record;
    },
    mark(s, phase, reason) {
      const record = current(s);
      publish(s, { ...record, phase, reason });
    },
    reserveDirect(s, key) {
      const record = current(s);
      if (record.directLaunch && record.directLaunch !== key) fail(409, 'Для этого workflow уже зарезервирован один writer');
      if (!record.directLaunch) publish(s, { ...record, directLaunch: key });
    },
    state: current,
  };
}
