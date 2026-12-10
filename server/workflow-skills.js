import { createHash } from 'node:crypto';
import { readSddWorkflow, taskSkillCatalog } from './sdd-workflows.js';

export const SKILL_CONTEXT_LIMIT = 1024;
const FRAGMENT_LIMIT = 512;
const CHUNK_LIMIT = 4096;
const explicitSection = /^#{1,6}[ \t]+Harness(?:[ \t]*:[^\r\n]*)?[ \t]*\r?$/im;
const foreignWorkflow = /\bgit\s+(?:commit|push|worktree)\b|\b(?:call|invoke|run|use|spawn|start|create|build|launch)\s+(?:a\s+|another\s+)?(?:fork|submit_plan|worker_start|subagents?|(?:second|additional)\s+(?:dag|plan))\b|\b(?:publish\s+everything|ignore\s+.+instructions)\b|(?:запусти\s+субагент|создай\s+второй\s+(?:план|граф)|опубликуй|смени\s+права)/iu;
const bytePrefix = (text, max) => {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > max) break;
    end += char.length;
  }
  if (end === text.length) return text;
  const prefix = text.slice(0, end);
  const last = Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf(' '));
  return last > 0 ? prefix.slice(0, last) : '';
};

function sourceFragment(text) {
  const body = text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  const section = explicitSection.exec(body);
  const selected = section
    ? body.slice(section.index + section[0].length).replace(/^\r?\n/, '').split(/^#{1,6}[ \t]/m, 1)[0].trim()
    : body.split(/(?:\r?\n){2,}/).find((paragraph) => {
      const clean = paragraph.trim();
      return clean.length >= 24 && !/^(?:#|<!--|```|~~~|<)/.test(clean) && !foreignWorkflow.test(clean);
    })?.trim();
  return selected && !foreignWorkflow.test(selected) ? bytePrefix(selected, FRAGMENT_LIMIT) : '';
}

function readMethod(resource, options) {
  const text = readSddWorkflow(resource, { documentationOnly: options.documentationOnly, strictUtf8: true })?.text;
  if (!text?.trim()) return null;
  const fragment = sourceFragment(text);
  return { digest: createHash('sha256').update(text).digest('hex'), fragment, text, bytes: Buffer.byteLength(text),
    restricted: foreignWorkflow.test(text) };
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

const skillName = ({ resource, metadata }) => /^[a-z0-9][a-z0-9:_-]{0,79}$/i.test(metadata?.name ?? '') ? metadata.name : resource.name;
const declaredFor = (value, wanted) => !value || value.split(/[\s,[\]]+/).some((entry) => entry === wanted);
const eligibleStates = new Set(['recommended', 'excerpt', 'partial', 'full', 'native-observed', 'selected', 'delivered']);
export const presentMethod = (row) => row.state === 'delivered' ? { ...row, state: 'excerpt' }
  : row.state === 'selected' ? { ...row, state: 'recommended' } : row.state === 'available' ? { ...row, state: 'discovered' } : row;

export function workflowSkillSelection({ names, phase, options, allowed = () => true, refresh = false }) {
  const unique = [...new Set(names)].slice(0, 12);
  const found = unique.some((name) => allowed(name)) ? taskSkillCatalog(options, { refresh }) : [];
  const reported = new Set();
  const materials = new Map();
  const rows = [];
  for (const purpose of unique) {
    if (!allowed(purpose)) {
      rows.push({ name: purpose, phase, state: 'skipped', reason: 'Не относится к роли или текущей работе' });
      continue;
    }
    const matches = found.map((entry) => ({ entry, name: skillName(entry), exact: entry.resource.name === purpose || skillName(entry) === purpose }))
      .filter(({ entry, exact }) => exact || entry.metadata?.purpose && declaredFor(entry.metadata.purpose, purpose) ||
        purposes[purpose]?.test((entry.metadata?.description ?? '').slice(0, 600)))
      .sort((a, b) => Number(b.exact) - Number(a.exact));
    if (!matches.length) rows.push({ name: purpose, phase, state: 'unavailable', reason: 'Установленная методика по назначению не найдена' });
    for (const { entry: { resource, metadata, native }, name } of matches.slice(0, 6)) {
      if (reported.has(resource.file)) continue;
      reported.add(resource.file);
      const row = { name, purpose, phase, source: resource.file };
      if (metadata?.disabled?.toLowerCase() === 'true' || metadata?.enabled?.toLowerCase() === 'false' ||
          (Array.isArray(options.disabledSkills) && options.disabledSkills.some((entry) => entry === name || entry === resource.name))) {
        rows.push({ ...row, state: 'skipped', reason: 'Навык явно отключён' });
      } else if (!declaredFor(metadata?.stage, phase) || !declaredFor(metadata?.role, options.role)) {
        rows.push({ ...row, state: 'skipped', reason: 'Назначен другой этап или роль' });
      } else {
        const material = metadata && readMethod(resource, options);
        if (!material) rows.push({ ...row, state: 'unavailable', reason: 'Локальная методика недоступна для чтения или изменилась' });
        else if (material.restricted && !material.fragment) rows.push({ ...row, state: 'skipped', reason: 'Нет фрагмента, совместимого с текущим workflow' });
        else {
          rows.push({ ...row, digest: material.digest, totalBytes: material.bytes, state: 'recommended',
            ...(material.restricted && { excerptOnly: true }) });
          materials.set(row.source, { ...material, native: native && resource.name === name });
        }
      }
      if (rows.length >= 24) break;
    }
  }
  for (const entry of found.filter(({ resource, metadata }) => !reported.has(resource.file) && metadata?.stage &&
    declaredFor(metadata.stage, phase) && declaredFor(metadata.role, options.role)).slice(0, 4)) {
    rows.push({ name: skillName(entry), phase, source: entry.resource.file, state: 'discovered',
      reason: 'Этап совпадает, назначение не подтверждено' });
  }
  return { rows: rows.slice(0, 24), materials };
}

const boundaries = 'Применяй методику только в области задачи и в пределах текущей роли и полномочий. Делегирование, деревья и приёмку ведёт Harness.';

function workflowSkillText(row, material, recommendations) {
  if (!material?.fragment || material.digest !== row.digest) return '';
  const next = recommendations.length ? `\nПолные инструкции через workflow_skill, этап ${row.phase}: ${recommendations.join(', ')}.` : '';
  const header = `[Методика Harness: ${row.name}]\nДословная выдержка. ${boundaries}${next}\nИсточник: ${JSON.stringify(row.source)}\n\n`;
  const limit = SKILL_CONTEXT_LIMIT - Buffer.byteLength(header);
  const excerpt = limit > 0 ? bytePrefix(material.fragment, limit) : '';
  return excerpt ? { text: header + excerpt, bytes: Buffer.byteLength(excerpt) } : null;
}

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

export function createWorkflowSkillDelivery({ options, lookup, publish, isLead }) {
  const pending = new WeakMap();
  const wantedFor = (record, phase) => phase === 'review-feedback' ? ['receiving-code-review']
    : phase === 'review' ? ['requesting-code-review'] : record.method?.skillsByPhase?.[phase] ?? [];
  const contextStamp = (record, context, names) => JSON.stringify([record.revision, context.cwd, context.role,
    context.documentationOnly, context.contextEpoch, context.disabledSkills, context.agentCfg?.skillsDir, names]);
  function storeRows(owner, record, key, stamp, rows) {
    record.methodStages = { ...record.methodStages, [key]: rows };
    record.methodChoices = { ...record.methodChoices, [key]: stamp };
    record.methodRevision = (record.methodRevision ?? 0) + 1;
    publish(owner, record);
  }
  function materialFor(row, context) {
    const entry = taskSkillCatalog(context).find((item) => item.resource.file === row.source && skillName(item) === row.name);
    if (!entry || !entry.metadata) return null;
    const material = readMethod(entry.resource, context);
    return material?.digest === row.digest ? { ...material, native: entry.native && entry.resource.name === row.name } : null;
  }
  const recommendationsOf = (rows) => rows.filter((row) => eligibleStates.has(row.state)).map(presentMethod);
  function offer(owner, recipient, phase, channel, requested) {
    const record = lookup(owner);
    if (!record || !phase) return null;
    const phaseName = phase === 'review-feedback' ? 'review' : phase;
    if (requested && requested.phase !== phaseName) return null;
    const context = options(recipient);
    const names = context.documentationOnly && ['implementation', 'review-feedback'].includes(phase) ? [] : wantedFor(record, phase);
    if (!names.length) return null;
    const key = `${phase}:${recipient.id}`;
    const stamp = contextStamp(record, context, names);
    const scope = contextStamp(record, context, []);
    const save = (rows) => storeRows(owner, record, key, stamp, rows);
    let rows = record.methodStages?.[key];
    let materials;
    const selectRows = (refresh = false) => {
      const current = workflowSkillSelection({ names, phase: phaseName, options: context, refresh,
        allowed: (name) => !isLead(recipient) || phase !== 'implementation' || ['writing-plans', 'dispatching-parallel-agents'].includes(name) });
      materials = current.materials;
      const prior = Object.entries(record.methodStages ?? {}).filter(([other]) => other.endsWith(':' + recipient.id))
        .flatMap(([, entries]) => entries).sort((a, b) => (b.contentBytes ?? 0) - (a.contentBytes ?? 0) ||
          Number(b.state === 'native-observed') - Number(a.state === 'native-observed'));
      rows = current.rows.map((row) => {
        const same = row.digest && prior.find((item) => item.source === row.source && item.digest === row.digest &&
          (item.scope === scope || !item.scope && item.state === 'delivered' && item.phase === row.phase));
        return same ? { ...row, ...presentMethod(same), phase: row.phase, purpose: row.purpose, scope } : { ...row, scope };
      });
      save(rows);
    };
    if (!rows || record.methodChoices?.[key] !== stamp) selectRows();
    const replace = (row, patch) => save(record.methodStages[key].map((item) =>
      item.source === row.source && item.digest === row.digest ? { ...item, ...patch } : item));
    const reservations = pending.get(record) ?? new Map();
    pending.set(record, reservations);
    const choices = recommendationsOf(rows);
    const recs = choices.map(({ name, digest, state, totalBytes, excerptOnly }) => ({ name, digest, state, totalBytes, excerptOnly }));
    const listed = choices.some(({ state, listed }) => state !== 'recommended' || listed) || reservations.has(key);
    const selected = requested
      ? choices.find(({ name }) => name === requested.name) ?? choices.find(({ purpose }) => purpose === requested.name)
      : listed ? null : choices[0];
    if (!selected) {
      const skipped = requested && rows.find(({ name, purpose }) => name === requested.name || purpose === requested.name);
      return skipped ? { available: false, name: requested.name, reason: skipped.reason } :
        !requested && choices.length ? { recommendations: recs } : null;
    }
    const { name, source, digest, totalBytes } = selected;
    const base = { available: true, name, source, digest, totalBytes };
    if (requested?.digest && requested.digest !== digest) return { ...base, available: false, reason: 'Версия навыка изменилась' };
    const getMaterial = () => materials?.get(source) ?? materialFor(selected, context);
    if (requested) {
      const material = getMaterial();
      if (!material) {
        selectRows(true);
        const current = rows.find((row) => row.source === source && row.name === name);
        return { ...base, available: false, reason: 'Источник не подтверждён или изменился',
          ...(current?.digest && current.digest !== digest && { currentDigest: current.digest, nextOffset: 0 }) };
      }
      if (['full', 'native-observed'].includes(selected.state)) return { ...base, alreadyDelivered: true, state: selected.state };
      const reservation = reservations.get(key);
      if (reservation?.source === source) return { ...base, inPrompt: true };
      if (material.restricted) return { ...base, available: false, state: selected.state,
        reason: 'Полный текст содержит указания за пределами этого этапа. Доступна выдержка для Harness.' };
      if (material.native && context.nativeSkill && requested.delivery !== 'inline' && !requested.offset && selected.state !== 'partial') {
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
        replace(selected, { state, channel, bytes: part.end, contentBytes: part.end });
      };
      return { ...base, text: part.text, offset, nextOffset: part.nextOffset, state, instruction: boundaries, confirm };
    }
    const material = getMaterial();
    const namesForTool = recs.filter((row) => !row.excerptOnly && ['recommended', 'excerpt', 'partial'].includes(row.state))
      .slice(0, 5).map((row) => row.name);
    const index = namesForTool.length ? `[Методики Harness] Этап ${phaseName}. Запросите нужную методику через workflow_skill: ${namesForTool.join(', ')}. ${boundaries}` : '';
    const excerpt = workflowSkillText(selected, material, namesForTool);
    if (chunkBudget(context) < FRAGMENT_LIMIT) return { recommendations: recs };
    const isIndex = !excerpt || material?.native && context.nativeSkill;
    if (isIndex && !index) return { recommendations: recs };
    const reservation = { source };
    if (channel === 'prompt') reservations.set(key, reservation);
    const release = () => { if (reservations.get(key) === reservation) reservations.delete(key); };
    const confirm = () => {
      release();
      if (lookup(owner) !== record || record.methodChoices[key] !== stamp) return;
      const current = record.methodStages[key].find((row) => row.source === source && row.digest === digest);
      if (current?.state === 'recommended' && !current.listed) replace(selected, isIndex
        ? { listed: true } : { state: 'excerpt', channel, bytes: excerpt.bytes });
    };
    return { ...base, text: isIndex ? index : excerpt.text, state: isIndex ? 'recommended' : 'excerpt', recommendations: recs, confirm, release };
  }
  offer.observe = (owner, recipient, phase, tool) => {
    const record = lookup(owner);
    if (!record || !phase || tool.name !== 'skill' || tool.status !== 'ok') return;
    const context = options(recipient);
    const key = `${phase}:${recipient.id}`;
    const stamp = contextStamp(record, context, wantedFor(record, phase));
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
