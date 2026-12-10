import { createHash } from 'node:crypto';
import { readSddWorkflow, taskSkillCatalog } from './sdd-workflows.js';

export const SKILL_CONTEXT_LIMIT = 1024;
const FRAGMENT_LIMIT = 512;
const explicitSection = /^#{1,6}[ \t]+Harness(?:[ \t]*:[^\r\n]*)?[ \t]*\r?$/im;
const foreignWorkflow = /\b(?:git\s+(?:commit|push|worktree)|subagents?|agent\s*\/\s*fork|fork|submit_plan|worker_start|publish|(?:second|additional)\s+(?:dag|plan)|superpowers:|ignore\s+.+instructions)\b|(?:субагент|второй\s+(?:план|граф)|автоустанов|опубликуй|смен[аи]\s+прав)/iu;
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
  return { digest: createHash('sha256').update(text).digest('hex'), fragment: sourceFragment(text) };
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

export function workflowSkillSelection({ names, phase, options, allowed = () => true }) {
  const unique = [...new Set(names)].slice(0, 12);
  const found = unique.some((name) => allowed(name)) ? taskSkillCatalog(options) : [];
  const reported = new Set();
  let selected;
  const rows = [];
  for (const purpose of unique) {
    if (!allowed(purpose)) {
      rows.push({ name: purpose, phase, state: 'skipped', reason: 'Не относится к роли или текущей работе' });
      continue;
    }
    const matches = found.map((entry) => ({ entry, name: skillName(entry), exact: entry.resource.name === purpose || skillName(entry) === purpose }))
      .filter(({ entry, exact }) => exact || purposes[purpose]?.test((entry.metadata?.description ?? '').split(/[,.;](?=\s)/).slice(0, 2).join(' ')))
      .sort((a, b) => Number(b.exact) - Number(a.exact));
    if (!matches.length) rows.push({ name: purpose, phase, state: 'unavailable', reason: 'Установленная методика по назначению не найдена' });
    for (const { entry: { resource, metadata }, name } of matches.slice(0, 4)) {
      if (reported.has(resource.file)) continue;
      reported.add(resource.file);
      const row = { name, purpose, phase, source: resource.file };
      if (metadata?.disabled?.toLowerCase() === 'true' || metadata?.enabled?.toLowerCase() === 'false' || options.disabledSkills?.includes(name)) {
        rows.push({ ...row, state: 'skipped', reason: 'Навык явно отключён' });
      } else if (!declaredFor(metadata?.stage, phase) || !declaredFor(metadata?.role, options.role)) {
        rows.push({ ...row, state: 'skipped', reason: 'Назначен другой этап или роль' });
      } else if (selected) {
        rows.push({ ...row, state: 'available', reason: 'Для этапа выбрана более подходящая методика' });
      } else {
        const material = metadata && readMethod(resource, options);
        if (!material) rows.push({ ...row, state: 'unavailable', reason: 'Локальная методика недоступна для чтения или изменилась' });
        else if (!material.fragment) rows.push({ ...row, state: 'skipped', reason: 'Нет фрагмента, совместимого с текущим workflow' });
        else {
          rows.push({ ...row, digest: material.digest, state: 'selected' });
          selected = material;
        }
      }
    }
  }
  const choice = rows.find((row) => row.state === 'selected');
  return { rows: choice ? [choice, ...rows.filter((row) => row !== choice)].slice(0, 16) : rows.slice(0, 16), material: selected };
}

function workflowSkillText(row, material) {
  if (!material?.fragment || material.digest !== row.digest) return '';
  const header = `[Методика Harness: ${row.name}]\nДословная выдержка. Применяй её в области задачи с действующими полномочиями. Делегирование, деревья и приёмку ведёт Harness.\nИсточник: ${JSON.stringify(row.source)}\n\n`;
  const limit = SKILL_CONTEXT_LIMIT - Buffer.byteLength(header);
  const excerpt = limit > 0 ? bytePrefix(material.fragment, limit) : '';
  return excerpt ? header + excerpt : '';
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

export function createWorkflowSkillDelivery({ options, lookup, publish, isLead }) {
  const pending = new WeakMap();
  return function offer(owner, recipient, phase, channel, requested) {
    const record = lookup(owner);
    if (!record || !phase) return null;
    const phaseName = phase === 'review-feedback' ? 'review' : phase;
    if (requested && requested.phase !== phaseName) return null;
    const context = options(recipient);
    const wanted = phase === 'review-feedback' ? ['receiving-code-review']
      : phase === 'review' ? ['requesting-code-review'] : record.method?.skillsByPhase?.[phase] ?? [];
    const names = context.documentationOnly && phase !== 'requirements' ? [] : wanted;
    if (!names.length) return null;
    const key = `${phase}:${recipient.id}`;
    const save = (rows) => {
      record.methodStages = { ...record.methodStages, [key]: rows };
      record.methodChoices = { ...record.methodChoices, [key]: names.join() };
      record.methodRevision = (record.methodRevision ?? 0) + 1;
      publish(owner, record);
    };
    const reservations = pending.get(record) ?? new Map();
    pending.set(record, reservations);
    const cached = record.methodStages?.[key];
    let material;
    if (!cached || !reservations.has(key) && !cached.some((row) => row.state === 'delivered') &&
        (record.methodChoices?.[key] !== names.join() || channel === 'prompt' && cached.some((row) => row.state === 'selected'))) {
      const current = workflowSkillSelection({ names, phase: phaseName, options: context,
        allowed: (name) => !isLead(recipient) || phase !== 'implementation' || ['writing-plans', 'dispatching-parallel-agents'].includes(name) });
      material = current.material;
      if (record.methodChoices?.[key] !== names.join() || JSON.stringify(current.rows) !== JSON.stringify(cached)) save(current.rows);
    }
    const rows = record.methodStages[key];
    const selected = rows.find((row) => row.state === 'selected' || row.state === 'delivered');
    if (requested && selected?.name !== requested.name && selected?.purpose !== requested.name) {
      const skipped = rows.find((row) => row.name === requested.name || row.purpose === requested.name);
      if (skipped?.duplicate) return { available: true, name: skipped.name, alreadyDelivered: true };
      return skipped ? { available: false, name: requested.name, reason: skipped.reason } : null;
    }
    if (!selected) return null;
    if (selected.state === 'delivered') return { available: true, name: selected.name, alreadyDelivered: true };
    if (reservations.has(key)) return { available: true, name: selected.name, inPrompt: true };
    const alreadyDelivered = Object.entries(record.methodStages).some(([scope, entries]) =>
      scope !== key && scope.endsWith(':' + recipient.id) && entries.some((entry) =>
        entry.state === 'delivered' && entry.source === selected.source && entry.digest === selected.digest));
    if (alreadyDelivered) {
      save(rows.map((row) => row === selected
        ? { ...row, state: 'skipped', reason: 'Эта версия уже передана участнику', duplicate: true } : row));
      return { available: true, name: selected.name, alreadyDelivered: true };
    }
    if (!material) {
      const entry = taskSkillCatalog(context).find((item) => item.resource.file === selected.source && skillName(item) === selected.name);
      if (entry) material = readMethod(entry.resource, context);
    }
    const text = workflowSkillText(selected, material);
    if (!text) {
      save(rows.map((row) => row === selected
        ? { ...row, state: 'unavailable', reason: 'Версия или содержимое источника изменились до доставки' } : row));
      return requested ? { available: false, name: selected.name, reason: 'Источник не подтверждён' } : null;
    }
    const reservation = {};
    if (channel === 'prompt') reservations.set(key, reservation);
    const release = () => { if (reservations.get(key) === reservation) reservations.delete(key); };
    const confirm = () => {
      release();
      if (lookup(owner) !== record || record.methodStages[key] !== rows) return;
      save(rows.map((row) => row === selected
        ? { ...row, state: 'delivered', channel, bytes: Buffer.byteLength(text) } : row));
    };
    return { available: true, name: selected.name, text, confirm, release };
  };
}
