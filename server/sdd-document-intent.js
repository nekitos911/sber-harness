import { nearWord } from './task-intent.js';

const implementationOrLifecycle = /(?:^|[.!?;\n,]\s*|\s+(?:и|затем|потом|and|then)\s+)(?:реализуй|реализуйте|заимплементируй|внеси\s+изменения\s+в\s+код|примени|архивируй|заархивируй|синхронизируй|выполни\s+\/(?:opsx|openspec)[-:](?:apply|archive|bulk-archive|sync|onboard|ff)(?:-[a-z][a-z-]*)?|implement|apply|archive|sync|onboard|fast[- ]forward)(?=\s|[.!?;]|$)/iu;
const slashLifecycle = /(?:^|[.!?;\n,]\s*|\s+(?:и|затем|потом|and|then)\s+)(?:(?:run|запусти|выполни|вызови)\s+)?\/(?:opsx|openspec)[-:](?:apply|archive|bulk-archive|sync|onboard|ff)(?:-[a-z][a-z-]*)?(?=\s|[.!?;]|$)/iu;
const idFromPath = /\bopenspec[/\\]changes[/\\]([^/\\\s,;!?»"'‘’`)]*)/giu;
const idFromLabel = /(?:^|[^\w/-])change(?:[- ]?id)?(?:\s*[:=]\s*|\s+)(?:"([^"]+)"|'([^']+)'|«([^»]+)»|`([^`]+)`|([a-z0-9._/\\-][^\s,;!?»"'`)]*))/giu;
const notAnId = new Set(['from', 'for', 'in', 'with', 'and', 'or', 'proposal', 'artifact', 'openspec', 'sdd']);
const validId = /^[a-z0-9][a-z0-9_-]*$/iu;

function targetChange(text, action) {
  const paths = [...text.matchAll(idFromPath)].map((match) => match[1]);
  const labels = [...text.matchAll(idFromLabel)].map((match) => match.slice(1).find((id) => id !== undefined));
  if (action === 'update' && !paths.length && !labels.length) {
    const name = /\bSDD[ \t]+(?:«([^»]+)»|"([^"]+)"|\x60([^\x60]+)\x60|([a-z0-9][a-z0-9_-]*))(?=$|[\s,;!?]|[.:](?:\s|$))/iu
      .exec(text)?.slice(1).find(Boolean);
    if (validId.test(name ?? '') && !/^(?:change|based|on|to|at|using|documentation)$/iu.test(name)) labels.push(name);
  }
  const ids = [...new Set([...paths, ...labels].map((id) => id.replace(/[.:]$/u, '')))]
    .filter((id) => !notAnId.has(id.toLowerCase()));
  if (ids.length > 1 || ids.some((id) => !validId.test(id) || id.toLowerCase() === 'archive')) return false;
  return ids[0];
}

function artifactStage(request) {
  let stage;
  if (/^(?:(?:создай|подготовь|добавь|сгенерируй|сделай)\s+следующ(?:ий|его)\s+(?:sdd[- ]?)?артефакт(?=\s|[.!?,]|$)|(?:create|prepare|generate)\s+(?:the\s+)?next\s+(?:sdd\s+)?artifact\b|(?:продолжи|продолжай)\s+(?:подготовку|написание|составление|описание)\s+(?:sdd|openspec)\b|continue\s+(?:preparing|writing|drafting)\s+(?:sdd|openspec)\b)/iu.test(request)) {
    stage = 'continue';
  } else if (/^(?:(?:подготовь|создай|составь|сделай|напиши)\s+(?:нов(?:ый|ое)\s+)?(?:предложение\s+(?:openspec|sdd)\b|(?:openspec\s+)?proposal\b)|(?:подготовь|создай|сделай)\s+новый\s+(?:openspec[- ]?)?change\b|(?:draft|prepare|create)\s+(?:an?\s+)?(?:new\s+(?:openspec\s+)?change\b|(?:openspec\s+)?proposal\b))/iu.test(request)) {
    stage = 'propose';
  } else if (/^(?:(?:обнови|дополни|уточни)\s+(?:(?:существующ(?:ий|ее|ие)|текущ(?:ий|ее|ие))\s+)?(?:sdd|openspec\b|(?:описание|артефакты)\s+(?:change|sdd))|(?:update|revise)\s+(?:the\s+)?(?:existing\s+)?(?:sdd|openspec|change documentation)\b)/iu.test(request)) {
    stage = 'update';
  } else return null;
  return stage;
}

const analystVerbs = {
  сгенерируй: 'сгенерировать', подготовь: 'подготовить', напиши: 'написать', создай: 'создать',
  составь: 'составить', обнови: 'обновить', дополни: 'дополнить', продолжи: 'продолжить',
  исследуй: 'исследовать', проанализируй: 'проанализировать', изучи: 'изучить', проверь: 'проверить',
};
const codeAfterDocument = /(?:[,;.!]\s*|\s+(?:и|а|and)\s+|\n\s*)(?:(?:затем|потом|после\s+этого|then|после\s+(?:моего\s+)?(?:согласования|подтверждения|одобрения|разрешения|согласия))[\s,]+)*(?:реализуй(?:те)?|реализовать|приступи\s+к\s+реализации|переходи\s+к\s+реализации|implement)(?=$|[\s.!;,])/iu;

/** Match an instruction to the analyst. Keep the original text for the agent, receipts and evidence. */
export function analystRequest(text) {
  if (typeof text !== 'string') return null;
  const clean = text.trim().replace(/^(?:пожалуйста|please)[,\s]+/iu, '');
  if (!clean || clean.startsWith('/') || clean.endsWith('?')) return null;
  const lead = clean.replace(/^(?:нужно|требуется|надо|хочу)\s+/iu, '').replace(/^(?:сначала|сперва)[,\s]+/iu, '').replace(/^по (?:существующему )?коду[,\s]+/iu, '');
  const normalized = lead.replace(/^[а-яё]+/iu, word => {
    const matches = Object.entries(analystVerbs).filter(([verb, infinitive]) =>
      nearWord(word.toLowerCase(), verb) || nearWord(word.toLowerCase(), infinitive));
    return matches.length === 1 ? matches[0][0] : word;
  });
  // Only an instruction in the user's opening line can authorize a second stage.
  const firstLine = normalized.split(/[\r\n]/u, 1)[0].split(/[\x60«"“„‘]|(?<!\p{L})'|\s(?:описание|пример|цитата|description|example|quote)\s*:/iu, 1)[0];
  const sequence = codeAfterDocument.exec(firstLine);
  const directive = sequence ? firstLine.slice(0, sequence.index).trim() : firstLine;
  if (implementationOrLifecycle.test(directive) || slashLifecycle.test(directive)) return null;
  const stageHint = artifactStage(directive);
  const subject = directive.split(/[!?\n;]/u, 1)[0].slice(0, 320);
  const spec = String.raw`(?:sdd|спецификац[а-яё]+|openspec|markdown)(?=$|[\\/\s.,;:!?])`;
  const startsWith = pattern => new RegExp('^(?:' + pattern + ')\\s+(?:(?:полный|комплект|обычный|новую|техническую|новый|существующ(?:ий|ую)|текущ(?:ий|ую)|только|the|an?|по (?:существующему )?коду)\\s+)*' + spec, 'iu').test(subject);
  let action;
  if (startsWith('(?:(?:проведи|сделай|выполни)\\s+)?(?:ревью|review)|проверь|оцени|отревьюй|провалидируй')) action = 'review';
  else if (startsWith('исследуй|изучи|посмотри|проанализируй|разбери|explore|analy[sz]e|(?:проведи|сделай)\\s+анализ') ||
      /^(?:исследуй|изучи|проанализируй)\s+задачу(?=\s|$)/iu.test(subject)) action = 'analyse';
  else if (stageHint === 'continue' || startsWith('продолжи(?:ть)?(?:\\s+подготовку)?')) action = 'continue';
  else if (stageHint === 'update' || startsWith('обнови|дополни|уточни|update|revise')) action = 'update';
  else if (stageHint === 'propose' || /^опиши\s+[^.!?\n]+?\s+в\s+(?:формате\s+)?SDD\b/iu.test(subject) ||
      startsWith('напиши|опиши|подготовь|создай|составь|сгенерируй|сделай|generate|create|write|draft')) action = 'create';
  else return null;
  const changeId = targetChange(normalized, action);
  if (changeId === false || (action === 'continue' && !changeId && !/\b(?:sdd|openspec|change)\b/iu.test(normalized))) return null;
  const stage = { analyse: 'explore', review: 'explore', create: 'propose', update: 'update', continue: 'continue' }[action];
  const thenImplement = !!sequence && ['create', 'continue', 'update'].includes(action) &&
    !/(?:не\s+(?:реализуй|переходи|трогай\s+код|меняй\s+код)|без\s+реализации|только\s+документаци[яю]|do not implement|documentation only)/iu.test(normalized);
  const approval = /(?<!\p{L})(?:после|до|без|с|дождись|моего)\s+(?:(?:явного|ручного)\s+)?(?:подтверждения|согласования|одобрения|согласия|разрешения)/iu.test(normalized) ||
    /(?<!\p{L})(?:я\s+(?:подтвержу|согласую|одобрю|разрешу|дам\s+(?:согласие|разрешение|добро))|по\s+моему\s+(?:разрешению|подтверждению|согласованию))/iu.test(normalized) ||
    /\b(?:after|with|without|until|await|wait for|my)\s+(?:explicit\s+)?(?:approval|permission|confirmation|consent|go-ahead)\b/iu.test(normalized) ||
    /\b(?:I\s+(?:approve|confirm|give\s+(?:you\s+)?permission)|(?:if|once)\s+approved)\b/iu.test(normalized);
  return { action, stage, ...(changeId ? { changeId } : {}),
    ...(thenImplement ? { thenImplement: true, ...(approval ? { implementationApprovalRequired: true } : {}) } : {}) };
}

/** Callers requesting one documentation stage must not consume a combined authoring and implementation request. */
export function selectSddDocumentIntent(text) {
  const request = analystRequest(text);
  if (!request || request.thenImplement) return null;
  return { stage: request.stage, ...(request.changeId ? { changeId: request.changeId } : {}) };
}
