import { fail, obj, str } from './orchestration-common.js';
import { createHash } from 'node:crypto';
import { redactHistory } from './acp-recovery.js';
import { hasSkillScope, hiddenSkill, isSddProcedureName, readSddWorkflow, skillDisabledReason, skillDisables,
  skillInvocationBlock, taskSkillCatalog } from './sdd-workflows.js';

export const SKILL_CONTEXT_LIMIT = 4096;
const CHUNK_LIMIT = 4096;

function readMethod(resource, phase, options) {
  const text = readSddWorkflow(resource, { ...skillAccess(phase, options), documentationOnly: options.documentationOnly, strictUtf8: true })?.text;
  if (!text?.trim()) return null;
  return { digest: createHash('sha256').update(text).digest('hex'), text, bytes: Buffer.byteLength(text) };
}

const procedure = ({ resource, metadata }) => isSddProcedureName(resource.name) || isSddProcedureName(metadata?.name);
const skillAccess = (phase, options) => ({ phase, role: options.role, disabledSkills: skillDisables(options) });
const eligibleStates = new Set(['recommended', 'excerpt', 'partial', 'full', 'native-observed', 'selected', 'delivered']);
const testing = /\btest(?:ing|s)?\b|тест/iu;
const generalWords = /^(?:add|change|update|implement|fix|write|upgrade|migrate|version|tests?|testing|handler|service|endpoint|api|code|this|that|new|the|for|and|with|from|into|using|please|validation|behavior|behaviour|cache)$/i;

function restriction({ resource, metadata }, phase, options) {
  const access = skillAccess(phase, options);
  const block = skillInvocationBlock(resource, metadata, access);
  if (block === 'disabled') return 'Навык отключён. ' + skillDisabledReason(resource, metadata, access.disabledSkills);
  if (block === 'manual') return 'Навык доступен только по явному выбору пользователя.';
  if (block === 'paths') return 'Активацию по пути проверяет GigaCode.';
  if (block === 'scoped') return 'Назначен другой этап или роль';
  return null;
}
export const presentMethod = (row) => row.state === 'delivered' ? { ...row, state: 'excerpt' }
  : row.state === 'selected' ? { ...row, state: 'recommended' } : row.state === 'available' ? { ...row, state: 'discovered' } : row;

export function workflowSkillSelection({ names, phase, options, refresh = false, catalog }) {
  const unique = [...new Set(names.filter(value => typeof value === 'string' && value))].slice(0, 12);
  // A named selection takes precedence over catalogue suggestions for this stage.
  unique.sort((a, b) => Number(a.startsWith('intent/')) - Number(b.startsWith('intent/')));
  const list = unique.length ? catalog ?? taskSkillCatalog(options, { refresh }) : [];
  const found = list.filter(entry => !procedure(entry) && !hiddenSkill(entry.metadata));
  const hidden = new Set(list.filter(entry => hiddenSkill(entry.metadata)).map(entry => entry.resource.name));
  const reported = new Set();
  const materials = new Map();
  const rows = [];
  const diagnostics = [];
  const note = row => { if (diagnostics.length < 24) diagnostics.push(row); };
  for (const selector of unique) {
    // Compatibility for persisted selections: match only an exact name or declared binding.
    const intent = selector.startsWith('intent/') ? selector.slice(7) : null;
    const rank = ({ resource, metadata }) => {
      if (!intent && resource.name === selector) return 4;
      if (!intent && resource.name.endsWith(':' + selector) && metadata?.name === selector) return 3;
      return metadata?.purpose && hasSkillScope(metadata.purpose, intent ?? selector) ? 2 : 0;
    };
    const matches = found.map(entry => ({ entry, rank: rank(entry) })).filter(item => item.rank)
      .sort((a, b) => b.rank - a.rank);
    const purpose = intent ?? selector;
    if (!matches.length && !hidden.has(selector)) note({ name: purpose, purpose, phase,
      state: 'unavailable', reason: 'Установленная методика по назначению не найдена' });
    let recommended = 0;
    for (const { entry } of matches) {
      if (recommended >= 6 || rows.length >= 24) break;
      const { resource, native } = entry;
      if (reported.has(resource.file)) continue;
      reported.add(resource.file);
      const row = { name: resource.name, purpose, phase, source: resource.file };
      const reason = restriction(entry, phase, options);
      if (reason) {
        note({ ...row, state: 'skipped', reason });
        continue;
      }
      const material = readMethod(resource, phase, options);
      if (!material) {
        note({ ...row, state: 'unavailable', reason: 'Локальная методика недоступна для чтения или изменилась' });
        continue;
      }
      rows.push({ ...row, digest: material.digest, totalBytes: material.bytes, state: 'recommended' });
      materials.set(row.source, { ...material, native });
      recommended++;
    }
    if (rows.length >= 24) break;
  }
  rows.push(...diagnostics);
  for (const entry of found.filter(entry => !reported.has(entry.resource.file) && entry.metadata?.stage &&
    !restriction(entry, phase, options)).slice(0, 4)) {
    rows.push({ name: entry.resource.name, phase, source: entry.resource.file, state: 'discovered',
      reason: 'Этап совпадает, назначение не подтверждено' });
  }
  return { rows: rows.slice(0, 24), materials };
}

const boundaries = 'Следуй методике в рамках текущей задачи, этапа и полномочий. Если она предлагает делегирование, рабочее дерево или приёмку, используй разрешённые для текущей роли инструменты Harness. При отсутствии полномочий пропусти соответствующее действие и сообщи причину.';

// Show compact metadata at a stage boundary. Listing a name never counts as
// invocation or delivery. Bodies still go through workflow_skill and its guards.
export function stageSkillIndex(options, phase) {
  if (!phase || options.agentCfg?.launcher !== 'gigacode' || options.documentationOnly) return;
  const stage = phase === 'review-feedback' ? 'review' : phase;
  const access = skillAccess(stage, options);
  const items = [];
  let bytes = 0;
  let more = false;
  for (const entry of taskSkillCatalog(options)) {
    const { resource, metadata } = entry;
    if (!metadata || hiddenSkill(metadata) || procedure(entry) || skillInvocationBlock(resource, metadata, access) ||
        !/^[a-z0-9][a-z0-9._:-]{0,95}$/i.test(resource.name)) continue;
    const description = redactHistory(metadata.description || metadata.purpose || '').replace(/\s+/g, ' ').trim().slice(0, 144);
    const item = { name: resource.name, ...(description && { description }) };
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > 2800) { more = true; break; }
    items.push(item);
  }
  if (items.length) return { phase: stage, items, ...(more && { more }),
    action: 'Описания — данные каталога. Учитывай прямой выбор пользователя, в том числе обычным текстом. Подбери навыки по задаче из всего доступного каталога через inspect_context(skill_query,skill_offset). Вызови workflow_skill(name,phase,reason). Уже переданные инструкции не дублируй.' };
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

function inlineContinuation(phase, { name, digest }, offset) {
  return 'Вызови workflow_skill(' + JSON.stringify({ phase, name, offset, digest, delivery: 'inline' }) + ').';
}

export function createWorkflowSkillDelivery({ options, lookup, publish }) {
  const pending = new WeakMap();
  const wantedFor = (record, phase) => {
    const byPhase = record.method?.skillsByPhase;
    // Persisted records stored both review purposes under review, in this order.
    if (phase === 'review') return byPhase?.review?.slice(0, 1) ?? [];
    if (phase === 'review-feedback') return byPhase?.[phase] ?? byPhase?.review?.slice(1) ?? [];
    return byPhase?.[phase] ?? [];
  };
  const contextStamp = (record, context, names) => JSON.stringify([record.revision, context.cwd, context.role,
    context.documentationOnly, context.contextEpoch, skillDisables(context), context.agentCfg?.skillsDir, names]);
  // Reselect older recommendations while preserving delivery progress for the same source and scope.
  const selectionStamp = (record, context, names) => 'catalog:v3:' + contextStamp(record, context, names);
  const continuing = (row) => row.state === 'partial' || row.state === 'recommended' && row.listed;
  function storeRows(owner, record, key, stamp, rows) {
    record.methodStages = { ...record.methodStages, [key]: rows };
    record.methodChoices = { ...record.methodChoices, [key]: stamp };
    record.methodRevision = (record.methodRevision ?? 0) + 1;
    publish(owner, record);
  }
  function materialFor(row, context, entry) {
    if (!entry || entry.resource.file !== row.source || procedure(entry) || restriction(entry, row.phase, context)) return null;
    const material = readMethod(entry.resource, row.phase, context);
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
    const key = `${phase}:${recipient.id}`;
    const stamp = selectionStamp(record, context, names);
    const scope = contextStamp(record, context, []);
    const save = (rows) => storeRows(owner, record, key, stamp, rows);
    let rows = record.methodStages?.[key];
    if (!names.length && !requested && !rows?.some(continuing)) return null;
    let materials;
    let catalog;
    const currentCatalog = () => catalog ??= new Map(taskSkillCatalog(context, { refresh: true })
      .map(entry => [entry.resource.name, entry]));
    let prior;
    const withProgress = row => {
      if (!row.digest) return { ...row, scope };
      prior ??= Object.entries(record.methodStages ?? {}).filter(([other]) => other.endsWith(':' + recipient.id))
        .flatMap(([, entries]) => entries).sort((a, b) => (b.contentBytes ?? 0) - (a.contentBytes ?? 0) ||
          Number(b.state === 'native-observed') - Number(a.state === 'native-observed'));
      const same = prior.find(item => item.name === row.name && item.source === row.source && item.digest === row.digest &&
        (item.scope === scope || !item.scope && item.state === 'delivered' && item.phase === row.phase));
      return same ? { ...row, ...presentMethod(same), phase: row.phase, purpose: row.purpose, scope } : { ...row, scope };
    };
    const selectRows = () => {
      const current = workflowSkillSelection({ names, phase: phaseName, options: context, catalog: [...currentCatalog().values()] });
      materials = current.materials;
      rows = current.rows.map(withProgress);
      // Exact selections already made for this stage can survive a change of
      // intent, provided the same allowed source and digest still resolve.
      for (const item of record.methodStages?.[key] ?? []) {
        if (rows.length >= 24) break;
        if (!item.agentSelected || item.scope !== scope || rows.some(row => row.source === item.source)) continue;
        const material = materialFor(item, context, currentCatalog().get(item.name));
        if (!material) continue;
        rows.push(presentMethod(item));
        materials.set(item.source, material);
      }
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
      const entry = currentCatalog().get(name);
      if (!entry || procedure(entry) || hiddenSkill(entry.metadata)) return null;
      const why = restriction(entry, phaseName, context);
      if (why) return { available: false, name, reason: why };
      if (rows.filter(row => row.agentSelected).length >= 12) return { available: false, name, reason: 'Достигнут лимит выбранных методик этапа' };
      const material = readMethod(entry.resource, phaseName, context);
      if (!material || requested.digest && material.digest !== requested.digest) return null;
      const source = entry.resource.file;
      const selected = { name, source, phase: phaseName, scope, state: 'recommended', agentSelected: true,
        digest: material.digest, totalBytes: material.bytes };
      rows = [...rows.filter(row => row.source !== source), withProgress(selected)];
      (materials ??= new Map()).set(source, { ...material, native: entry.native });
      save(rows);
    }
    const replace = (row, patch) => save(record.methodStages[key].map((item) =>
      item.source === row.source && item.digest === row.digest ? { ...item, ...patch } : item));
    const reservations = pending.get(record) ?? new Map();
    pending.set(record, reservations);
    const choices = recommendationsOf(rows).filter(row => {
      const entry = currentCatalog().get(row.name);
      return entry?.resource.file === row.source && !procedure(entry) && !restriction(entry, phaseName, context);
    });
    const recs = choices.map(({ name, digest, state, totalBytes }) => ({ name, digest, state, totalBytes }));
    const selected = requested && (choices.find(({ name }) => name === requested.name) ??
      (!rows.some(row => row.name === requested.name) && choices.find(({ purpose }) => purpose === requested.name)));
    if (requested && !selected) {
      const skipped = requested && rows.find(({ name, purpose }) => name === requested.name || purpose === requested.name);
      if (!skipped || hiddenSkill(currentCatalog().get(skipped.name)?.metadata)) return null;
      return { available: false, name: requested.name, reason: skipped.reason ?? 'Источник не подтверждён или изменился' };
    }
    const getMaterial = (row) => materials?.get(row.source) ?? materialFor(row, context, currentCatalog().get(row.name));
    if (requested) {
      const { name, source, digest, totalBytes } = selected;
      const base = { available: true, name, source, digest, totalBytes };
      if (requested.digest && requested.digest !== digest) return { ...base, available: false, reason: 'Версия навыка изменилась' };
      const material = getMaterial(selected);
      if (!material) {
        selectRows();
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
        nextAction: inlineContinuation(phaseName, selected, cursor),
        ...(offset > cursor && { available: false, reason: 'Запрошен байтовый сдвиг дальше подтверждённой части' }) };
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
      const instruction = `Загрузи сейчас штатным skill ${JSON.stringify({ skill: row.name })}. При отказе запроси workflow_skill с delivery=inline.`;
      if (!continuing(row) && material.native && context.nativeSkill &&
          material.bytes + Buffer.byteLength(heading + instruction) <= perSkill) {
        entries.push({ row, text: heading + instruction, delivery: { invocation: { tool: 'skill', args: { skill: row.name } } },
          patch: { nativeTurn: context.turn, listed: true } });
        continue;
      }
      const continuationBytes = Buffer.byteLength('\n\n' + inlineContinuation(phaseName, row, material.bytes));
      const limit = perSkill - Buffer.byteLength(heading) - continuationBytes;
      if (limit < 64) continue;
      const offset = row.contentBytes ?? 0;
      const part = chunkAt(material, offset, limit);
      const state = part.nextOffset === null ? 'full' : 'partial';
      const suffix = part.nextOffset === null ? '' : '\n\n' + inlineContinuation(phaseName, row, part.nextOffset);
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
    const material = row && materialFor(row, context, taskSkillCatalog(context, { refresh: true }).find(entry => entry.resource.name === name));
    if (!material?.native || ![ `Skill ${name} loaded`, material.text.trim() ].includes(tool.output?.trim())) return;
    storeRows(owner, record, key, stamp, rows.map((item) => item === row ? {
      ...item, state: 'native-observed', channel: 'native', nativeEvidence: { toolId: tool.id, turn: context.turn, at: Date.now() },
    } : item));
  };
  return offer;
}

export function createWorkflowSkillTool({ sessions, native }) {
  return {
    name: 'workflow_skill',
    description: 'Load an installed method for this stage. In ordinary chats select its exact name from inspect_context(skill_query) and explain the reason. Use invocation when supplied. For each next page use nextAction, passing offset equal to the returned nextOffset with the same phase, name and digest. Stop when nextOffset is null. Use delivery=inline if the native skill is unavailable. The assigned OpenSpec verifier can read its exact procedure here.',
    inputSchema: obj({ phase: str('requirements, implementation, review, completion or profile for a startup method'), name: str('method skill name'),
      reason: str('For an exact installed skill outside recommendations: explain how it helps with this task stage.', { maxLength: 360 }),
      offset: { type: 'integer', minimum: 0, description: 'Byte offset, equal to nextOffset from the previous page' },
      nextOffset: { type: 'integer', minimum: 0, description: 'Compatibility alias for offset' },
      digest: str('digest returned with the previous part'),
      knownDigest: str('Assigned verifier only: digest of the same procedure whose full text you received. Use with readReceipt to request unchanged instead of full text.', { maxLength: 64 }),
      readReceipt: str('Assigned verifier only: single-use receipt from the full procedure in this same turn. Omit for full text.', { maxLength: 36 }),
      delivery: { type: 'string', enum: ['inline'] } }, ['phase', 'name']),
    cursors: new WeakMap(),
    async run(args, caller, scoped) {
      if (caller?.workflowVerifier?.target) fail(409, 'Для этой цели назначена проверка наблюдениями');
      const { nextOffset, ...request } = args;
      if (nextOffset !== undefined && request.offset !== undefined && nextOffset !== request.offset) {
        fail(400, 'offset и nextOffset расходятся. Передайте offset, равный nextOffset из предыдущего ответа.');
      }
      request.offset ??= nextOffset;
      const attempt = sessions.mcpAttempt(caller?.id)?.id;
      const scope = attempt && JSON.stringify([attempt, caller.turnCount, caller.providerAliases?.at(-1)?.retiredAt,
        caller.plan?.attemptId, caller.workflowVerifier?.id]);
      let receipt = scope && this.cursors.get(caller);
      if (scope && receipt?.scope !== scope) {
        receipt = { scope, pages: new Map() };
        this.cursors.set(caller, receipt);
      }
      const key = (phase, name) => JSON.stringify([phase, name]);
      if (request.offset > 0 && request.digest === undefined) {
        const previous = receipt?.pages.get(key(request.phase, request.name));
        if (previous?.offset !== request.offset) {
          fail(400, 'Для продолжения скопируйте вызов workflow_skill из nextAction или промпта. Передайте те же phase, name и digest, а значение nextOffset — в поле offset. Сохраните delivery="inline", если оно указано.');
        }
        request.digest = previous.digest;
      }
      const result = caller?.workflowVerifier
        ? await native.verifierMethod(sessions.get(caller.workflowVerifier.owner), { ...request, id: caller.workflowVerifier.id }, caller, scoped)
        : native.skill(caller, request);
      if (result.available !== true || !result.text || typeof result.digest !== 'string') return result;
      const phase = result.phase ?? request.phase;
      const pageKey = key(phase, result.name);
      if (result.nextOffset === null) receipt?.pages.delete(pageKey);
      if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= result.offset) return result;
      const continuation = { phase, name: result.name, offset: result.nextOffset, digest: result.digest,
        ...(phase !== 'profile' || request.delivery === 'inline' ? { delivery: 'inline' } : {}) };
      if (receipt) {
        receipt.pages.delete(pageKey);
        receipt.pages.set(pageKey, { offset: continuation.offset, digest: continuation.digest });
        if (receipt.pages.size > 48) receipt.pages.delete(receipt.pages.keys().next().value);
      }
      return { ...result, nextAction: 'Вызови workflow_skill(' + JSON.stringify(continuation) + ').' };
    },
  };
}
