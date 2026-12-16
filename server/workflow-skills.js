import { createHash } from 'node:crypto';
import { isSddProcedureName, readSddWorkflow, skillDisabledReason, taskSkillCatalog } from './sdd-workflows.js';

export const SKILL_CONTEXT_LIMIT = 4096;
const CHUNK_LIMIT = 4096;

function readMethod(resource, options) {
  const text = readSddWorkflow(resource, { documentationOnly: options.documentationOnly, strictUtf8: true })?.text;
  if (!text?.trim()) return null;
  return { digest: createHash('sha256').update(text).digest('hex'), text, bytes: Buffer.byteLength(text) };
}
const purposes = {
  brainstorming: /brainstorm|design (?:uncertainty|options|alternatives)|варианты (?:дизайна|архитектуры)/iu,
  'task-requirements-audit': /requirements? audit|compare (?:requirements|specifications)|traceability|сопостав(?:ление|ить) (?:требован|са\b|sdd)|аудит требований/iu,
  'systematic-debugging': /systematic debugging|debugging (?:a |the )?(?:reproducible )?(?:defect|bug|failure)|root cause|reproduce (?:a |the )?(?:bug|failure)|диагностик[аиу] (?:дефект|сбо)|причин[уы] (?:дефект|сбо)/iu,
  'test-driven-development': /test.driven|red.green.refactor|failing test first|разработк[аиу] через тесты/iu,
  'writing-plans': /implementation plan|decompos|декомпозиц|план реализац/iu,
  'dispatching-parallel-agents': /independent (?:tracks|workstreams)|parallel (?:agents|workstreams)|независим[а-я]+ (?:направлени|поток)/iu,
  'requesting-code-review': /(?<!feedback from )\b(?:independent|request\w*) (?:code )?review|независим[а-я]+ ревью/iu,
  'receiving-code-review': /receiv\w+ (?:code )?review|review (?:feedback|findings)|замечани[яй] ревью/iu,
  'verification-before-completion': /verification before completion|fresh verification evidence|проверка перед завершением/iu,
  'api-and-interface-design': /api (?:design|contract)|interface design|контракт[а-я]* (?:api|интерфейс)/iu,
  'security-and-hardening': /security hardening|input validation|безопасность входных данных/iu,
  'java-junit': /\bjunit\b|java (?:unit )?test/iu,
  'java-springboot': /spring boot|\bspringboot\b/iu,
  'ci-cd-and-automation': /ci\/cd|build pipeline|automation pipeline/iu,
  'vercel-react-best-practices': /react performance|react best practices/iu,
};

const procedure = ({ resource, metadata }) => isSddProcedureName(resource.name) || isSddProcedureName(metadata?.name);
const disabledSkills = options => options.disabledSkills ?? options.agentCfg?.disabledSkills;
const declaredFor = (value, wanted) => !value || value.split(/[\s,[\]]+/).some((entry) => entry === wanted);
const eligibleStates = new Set(['recommended', 'excerpt', 'partial', 'full', 'native-observed', 'selected', 'delivered']);
function restriction({ resource, metadata }, phase, options) {
  const reason = skillDisabledReason(resource, metadata, disabledSkills(options));
  if (reason) return 'Навык отключён. ' + reason;
  if (metadata['disable-model-invocation']?.toLowerCase() === 'true') return 'Навык доступен только по явному выбору пользователя.';
  if (!declaredFor(metadata?.stage, phase) || !declaredFor(metadata?.role, options.role)) return 'Назначен другой этап или роль';
  return null;
}
export const presentMethod = (row) => row.state === 'delivered' ? { ...row, state: 'excerpt' }
  : row.state === 'selected' ? { ...row, state: 'recommended' } : row.state === 'available' ? { ...row, state: 'discovered' } : row;

export function workflowSkillSelection({ names, phase, options, refresh = false }) {
  const unique = [...new Set(names)].slice(0, 12);
  const found = unique.length ? taskSkillCatalog(options, { refresh }).filter(entry => !procedure(entry)) : [];
  const reported = new Set();
  const materials = new Map();
  const rows = [];
  for (const purpose of unique) {
    const matches = found.filter(({ resource, metadata }) => resource.name === purpose ||
      resource.name.endsWith(':' + purpose) && metadata?.name === purpose ||
      metadata?.purpose && declaredFor(metadata.purpose, purpose) ||
      Object.hasOwn(purposes, purpose) && purposes[purpose].test((metadata?.description ?? '').slice(0, 600)))
      .sort((a, b) => Number(b.resource.name === purpose) - Number(a.resource.name === purpose));
    if (!matches.length) rows.push({ name: purpose, phase, state: 'unavailable', reason: 'Установленная методика по назначению не найдена' });
    for (const { resource, metadata, native } of matches.slice(0, 6)) {
      if (reported.has(resource.file)) continue;
      reported.add(resource.file);
      const row = { name: resource.name, purpose, phase, source: resource.file };
      const reason = restriction({ resource, metadata }, phase, options);
      if (reason) {
        rows.push({ ...row, state: 'skipped', reason });
      } else {
        const material = metadata && readMethod(resource, options);
        if (!material) rows.push({ ...row, state: 'unavailable', reason: 'Локальная методика недоступна для чтения или изменилась' });
        else {
          rows.push({ ...row, digest: material.digest, totalBytes: material.bytes, state: 'recommended' });
          materials.set(row.source, { ...material, native });
        }
      }
      if (rows.length >= 24) break;
    }
  }
  for (const entry of found.filter(({ resource, metadata }) => !reported.has(resource.file) && metadata?.stage &&
    declaredFor(metadata.stage, phase) && declaredFor(metadata.role, options.role)).slice(0, 4)) {
    rows.push({ name: entry.resource.name, phase, source: entry.resource.file, state: 'discovered',
      reason: 'Этап совпадает, назначение не подтверждено' });
  }
  return { rows: rows.slice(0, 24), materials };
}

const boundaries = 'Следуй методике в рамках текущей задачи, этапа и полномочий. Если она предлагает делегирование, рабочее дерево или приёмку, используй разрешённые для текущей роли инструменты Harness. При отсутствии полномочий пропусти соответствующее действие и сообщи причину.';

export function workflowSkillPhase(record, recipient, foreign) {
  if (foreign) {
    if (recipient.workflowVerifier) return record.phase === 'verifying' && record.verification?.verifier === recipient.id ? 'completion' : null;
    return recipient.role === 'reviewer' && record.phase === 'reviewing' ? 'review' : null;
  }
  if (record.phase === 'preparing') return 'requirements';
  if (record.phase === 'implementing') return record.review && !record.review.approved && record.reason ? 'review-feedback' : 'implementation';
  if (record.phase === 'verifying' || record.phase === 'verified') return 'completion';
  return null;
}

function chunkAt(material, offset, budget) {
  const bytes = Buffer.from(material.text);
  let end = Math.min(offset + budget, bytes.length);
  while (end < bytes.length && (bytes[end] & 0xC0) === 0x80) end--;
  return { text: bytes.toString('utf8', offset, end), end, nextOffset: end < bytes.length ? end : null };
}

function chunkBudget(context) {
  if (!(context.contextLimit > 0) || !Number.isFinite(context.contextTokens)) return CHUNK_LIMIT;
  return Math.max(0, Math.min(CHUNK_LIMIT, (context.contextLimit - context.contextTokens - 1024) * 2));
}

export function createWorkflowSkillDelivery({ options, lookup, publish }) {
  const pending = new WeakMap();
  const wantedFor = (record, phase) => phase === 'review-feedback' ? ['receiving-code-review']
    : phase === 'review' ? ['requesting-code-review'] : record.method?.skillsByPhase?.[phase] ?? [];
  const contextStamp = (record, context, names) => JSON.stringify([record.revision, context.cwd, context.role,
    context.documentationOnly, context.contextEpoch, disabledSkills(context), context.agentCfg?.skillsDir, names]);
  // Reselect older recommendations while preserving delivery progress for the same source and scope.
  const selectionStamp = (record, context, names) => 'catalog:' + contextStamp(record, context, names);
  const continuing = (row) => row.state === 'partial' || row.state === 'recommended' && row.listed;
  function storeRows(owner, record, key, stamp, rows) {
    record.methodStages = { ...record.methodStages, [key]: rows };
    record.methodChoices = { ...record.methodChoices, [key]: stamp };
    record.methodRevision = (record.methodRevision ?? 0) + 1;
    publish(owner, record);
  }
  function materialFor(row, context) {
    const entry = taskSkillCatalog(context).find((item) => item.resource.file === row.source && item.resource.name === row.name);
    if (!entry || procedure(entry) || restriction(entry, row.phase, context)) return null;
    const material = readMethod(entry.resource, context);
    return material?.digest === row.digest ? { ...material, native: entry.native } : null;
  }
  const recommendationsOf = (rows) => rows.filter((row) => eligibleStates.has(row.state)).map(presentMethod);
  function offer(owner, recipient, phase, channel, requested, { continuationOnly = false } = {}) {
    const record = lookup(owner);
    if (!record || !phase) return null;
    const phaseName = phase === 'review-feedback' ? 'review' : phase;
    if (requested && requested.phase !== phaseName) return null;
    const context = options(recipient);
    const names = context.documentationOnly && ['implementation', 'review-feedback'].includes(phase) ? [] : wantedFor(record, phase);
    if (!names.length && !requested && !continuationOnly) return null;
    const key = `${phase}:${recipient.id}`;
    const stamp = selectionStamp(record, context, names);
    const scope = contextStamp(record, context, []);
    const save = (rows) => storeRows(owner, record, key, stamp, rows);
    let rows = record.methodStages?.[key];
    let materials;
    const selectRows = (refresh = false) => {
      const current = workflowSkillSelection({ names, phase: phaseName, options: context, refresh });
      materials = current.materials;
      const prior = Object.entries(record.methodStages ?? {}).filter(([other]) => other.endsWith(':' + recipient.id))
        .flatMap(([, entries]) => entries).sort((a, b) => (b.contentBytes ?? 0) - (a.contentBytes ?? 0) ||
          Number(b.state === 'native-observed') - Number(a.state === 'native-observed'));
      rows = current.rows.map((row) => {
        const same = row.digest && prior.find((item) => item.name === row.name && item.source === row.source && item.digest === row.digest &&
          (item.scope === scope || !item.scope && item.state === 'delivered' && item.phase === row.phase));
        return same ? { ...row, ...presentMethod(same), phase: row.phase, purpose: row.purpose, scope } : { ...row, scope };
      });
      save(rows);
    };
    if (continuationOnly && !rows?.some(continuing)) return null;
    if (!rows || record.methodChoices?.[key] !== stamp) {
      if (!names.length && !requested?.reason?.trim()) return null;
      selectRows();
    }
    // The agent can choose an exact registered skill outside the suggestions. A reason is not an access grant.
    if (requested?.reason?.trim() && !recommendationsOf(rows).some(row => row.name === requested.name)) {
      const name = requested.name;
      if (recipient.workflowVerifier || recipient.blindReview) return null;
      const entry = taskSkillCatalog(context).find(it => it.resource.name === name);
      if (!entry || procedure(entry)) return null;
      const why = restriction(entry, phaseName, context);
      if (why) return { available: false, name, reason: why };
      if (rows.filter(row => row.agentSelected).length >= 3) return { available: false, name, reason: 'Уже выбраны три дополнительные методики для этапа' };
      const material = readMethod(entry.resource, context);
      if (!material || requested.digest && material.digest !== requested.digest) return null;
      const source = entry.resource.file;
      const selected = { name, source, phase: phaseName, scope, state: 'recommended', agentSelected: true,
        digest: material.digest, totalBytes: material.bytes };
      rows = [...rows.filter(row => row.source !== source), selected];
      (materials ??= new Map()).set(source, { ...material, native: entry.native });
      save(rows);
    }
    const replace = (row, patch) => save(record.methodStages[key].map((item) =>
      item.source === row.source && item.digest === row.digest ? { ...item, ...patch } : item));
    const reservations = pending.get(record) ?? new Map();
    pending.set(record, reservations);
    const choices = recommendationsOf(rows);
    const recs = choices.map(({ name, digest, state, totalBytes }) => ({ name, digest, state, totalBytes }));
    const selected = requested && (choices.find(({ name }) => name === requested.name) ??
      (!rows.some(row => row.name === requested.name) && choices.find(({ purpose }) => purpose === requested.name)));
    if (requested && !selected) {
      const skipped = requested && rows.find(({ name, purpose }) => name === requested.name || purpose === requested.name);
      return skipped ? { available: false, name: requested.name, reason: skipped.reason } : null;
    }
    const getMaterial = (row) => materials?.get(row.source) ?? materialFor(row, context);
    if (requested) {
      const { name, source, digest, totalBytes } = selected;
      const base = { available: true, name, source, digest, totalBytes };
      if (requested.digest && requested.digest !== digest) return { ...base, available: false, reason: 'Версия навыка изменилась' };
      const material = getMaterial(selected);
      if (!material) {
        selectRows(true);
        const current = rows.find((row) => row.source === source && row.name === name);
        return { ...base, available: false, reason: 'Источник не подтверждён или изменился',
          ...(current?.digest && current.digest !== digest && { currentDigest: current.digest, nextOffset: 0 }) };
      }
      if (['full', 'native-observed'].includes(selected.state)) return { ...base, alreadyDelivered: true, state: selected.state };
      const reservation = reservations.get(key);
      if (reservation?.has(source)) return { ...base, inPrompt: true };
      if (material.native && context.nativeSkill && material.bytes <= chunkBudget(context) &&
          requested.delivery !== 'inline' && !requested.offset && selected.state !== 'partial') {
        if (selected.nativeTurn === context.turn) return { ...base, inNative: true, state: selected.state };
        replace(selected, { nativeTurn: context.turn, listed: true });
        return { ...base, state: selected.state, invocation: { tool: 'skill', args: { skill: name } }, instruction: boundaries };
      }
      const offset = requested.offset ?? 0;
      const cursor = selected.contentBytes ?? 0;
      if (offset !== cursor) return { ...base, alreadyDelivered: offset < cursor, nextOffset: cursor,
        ...(offset > cursor && { available: false, reason: 'Запросите следующую часть по nextOffset' }) };
      const budget = chunkBudget(context);
      if (budget < 256) return { ...base, available: false, nextOffset: cursor, reason: 'Недостаточно места в текущем контексте' };
      const part = chunkAt(material, offset, budget);
      const state = part.nextOffset === null ? 'full' : 'partial';
      const confirm = () => {
        if (lookup(owner) !== record || record.methodChoices[key] !== stamp) return;
        const current = record.methodStages[key].find((row) => row.source === source && row.digest === digest);
        if ((current?.contentBytes ?? 0) !== offset || current?.state === 'native-observed') return;
        replace(selected, { state, channel, bytes: part.end, contentBytes: part.end, nativeTurn: null, listed: false });
      };
      return { ...base, text: part.text, offset, nextOffset: part.nextOffset, state, instruction: boundaries, confirm };
    }
    if (!choices.length) return null;
    if (reservations.has(key)) return { recommendations: recs };
    const primary = new Map();
    for (const row of choices) if (!primary.has(row.purpose)) primary.set(row.purpose, row);
    const selectedRows = [...primary.values()].filter((row) => continuationOnly ? continuing(row) :
      continuing(row) || ['recommended', 'excerpt'].includes(row.state)).slice(0, 3);
    const intro = `${boundaries}\n`;
    const perSkill = Math.floor((chunkBudget(context) - Buffer.byteLength(intro) - 8) / selectedRows.length);
    if (!selectedRows.length || perSkill < 384) return { recommendations: recs };
    const entries = [];
    for (const row of selectedRows) {
      const material = getMaterial(row);
      if (!material) continue;
      const heading = `[Методика Harness: ${row.name}]\n`;
      const continuation = `\nПродолжи через workflow_skill с именем ${row.name}, phase ${phaseName} и полученными nextOffset и digest.`;
      const instruction = `Загрузи сейчас штатным skill ${JSON.stringify({ skill: row.name })}. При отказе запроси workflow_skill с delivery=inline.`;
      if (!continuing(row) && material.native && context.nativeSkill &&
          material.bytes + Buffer.byteLength(heading + instruction) <= perSkill) {
        entries.push({ row, text: heading + instruction, delivery: { invocation: { tool: 'skill', args: { skill: row.name } } },
          patch: { nativeTurn: context.turn, listed: true } });
        continue;
      }
      const limit = perSkill - Buffer.byteLength(heading + continuation) - 125;
      if (limit < 64) continue;
      const offset = row.contentBytes ?? 0;
      const part = chunkAt(material, offset, limit);
      const state = part.nextOffset === null ? 'full' : 'partial';
      const suffix = part.nextOffset === null ? '' : continuation + ` nextOffset=${part.nextOffset}; digest=${row.digest}`;
      entries.push({ row, text: heading + part.text + suffix, delivery: { state, offset, nextOffset: part.nextOffset },
        patch: { state, channel, bytes: part.end, contentBytes: part.end, nativeTurn: null, listed: false } });
    }
    if (!entries.length) return { recommendations: recs };
    const reservation = new Map(entries.map(({ row, patch }) => [row.source, { row, patch }]));
    if (channel === 'prompt') reservations.set(key, reservation);
    const release = () => { if (reservations.get(key) === reservation) reservations.delete(key); };
    const confirm = () => {
      release();
      if (lookup(owner) !== record || record.methodChoices[key] !== stamp) return;
      let changed = false;
      const current = record.methodStages[key].map((row) => {
        const forwarded = reservation.get(row.source);
        if (!forwarded || forwarded.row.digest !== row.digest || presentMethod(row).state !== forwarded.row.state ||
            row.contentBytes !== forwarded.row.contentBytes || row.nativeTurn !== forwarded.row.nativeTurn ||
            row.listed !== forwarded.row.listed) return row;
        changed = true;
        return { ...row, ...forwarded.patch };
      });
      if (changed) save(current);
    };
    return { name: entries[0].row.name, text: intro + entries.map((entry) => entry.text).join('\n\n'),
      deliveries: entries.map(({ row, delivery }) => ({ name: row.name, digest: row.digest, ...delivery })),
      recommendations: recs, confirm, release };
  }
  offer.observe = (owner, recipient, phase, tool) => {
    const record = lookup(owner);
    if (!record || !phase || tool.name !== 'skill' || tool.status !== 'ok') return;
    const context = options(recipient);
    const key = `${phase}:${recipient.id}`;
    const stamp = selectionStamp(record, context, wantedFor(record, phase));
    if (!context.nativeSkill || record.methodChoices?.[key] !== stamp) return;
    const rows = record.methodStages[key];
    const name = tool.input?.skill;
    const row = rows.find((item) => item.name === name && item.nativeTurn === context.turn);
    const material = row && materialFor(row, context);
    if (!material?.native || ![ `Skill ${name} loaded`, material.text.trim() ].includes(tool.output?.trim())) return;
    storeRows(owner, record, key, stamp, rows.map((item) => item === row ? {
      ...item, state: 'native-observed', channel: 'native', nativeEvidence: { toolId: tool.id, turn: context.turn, at: Date.now() },
    } : item));
  };
  return offer;
}
