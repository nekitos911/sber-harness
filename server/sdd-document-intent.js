const implementationOrLifecycle = /(?:^|[.!?;\n,]\s*|\s+(?:и|затем|потом|and|then)\s+)(?:реализуй|реализуйте|заимплементируй|внеси\s+изменения\s+в\s+код|примени|архивируй|заархивируй|синхронизируй|выполни\s+\/(?:opsx|openspec)[-:](?:apply|archive|bulk-archive|sync|onboard|ff)(?:-[a-z][a-z-]*)?|implement|apply|archive|sync|onboard|fast[- ]forward)(?=\s|[.!?;]|$)/iu;
const slashLifecycle = /(?:^|[.!?;\n,]\s*|\s+(?:и|затем|потом|and|then)\s+)(?:(?:run|запусти|выполни|вызови)\s+)?\/(?:opsx|openspec)[-:](?:apply|archive|bulk-archive|sync|onboard|ff)(?:-[a-z][a-z-]*)?(?=\s|[.!?;]|$)/iu;
const idFromPath = /\bopenspec[/\\]changes[/\\]([^/\\\s,;!?»"'‘’`)]*)/giu;
const idFromLabel = /(?:^|[^\w/-])change(?:[- ]?id)?(?:\s*[:=]\s*|\s+)(?:"([^"]+)"|'([^']+)'|«([^»]+)»|`([^`]+)`|([a-z0-9._/\\-][^\s,;!?»"'`)]*))/giu;
const notAnId = new Set(['from', 'for', 'in', 'with', 'and', 'or', 'proposal', 'artifact', 'openspec', 'sdd']);
const validId = /^[a-z0-9][a-z0-9_-]*$/iu;

function targetChange(text) {
  const paths = [...text.matchAll(idFromPath)].map((match) => match[1]);
  const labels = [...text.matchAll(idFromLabel)].map((match) => match.slice(1).find((id) => id !== undefined));
  const ids = [...new Set([...paths, ...labels].map((id) => id.replace(/[.:]$/u, '')))]
    .filter((id) => !notAnId.has(id.toLowerCase()));
  if (ids.length > 1 || ids.some((id) => !validId.test(id) || id.toLowerCase() === 'archive')) return false;
  return ids[0];
}

/** Select a documentation request. The caller resolves the change and decides which artifact is still due. */
export function selectSddDocumentIntent(text) {
  if (typeof text !== 'string') return null;
  const request = text.trim().replace(/^(?:пожалуйста|please)[,\s]+/iu, '');
  if (!request || request.startsWith('/') || /[?]\s*$/u.test(request) || implementationOrLifecycle.test(request) ||
    slashLifecycle.test(request)) return null;

  let stage;
  if (/^(?:(?:создай|подготовь|добавь|сгенерируй|сделай)\s+следующ(?:ий|его)\s+(?:sdd[- ]?)?артефакт(?=\s|[.!?,]|$)|(?:create|prepare|generate)\s+(?:the\s+)?next\s+(?:sdd\s+)?artifact\b|(?:продолжи|продолжай)\s+(?:подготовку|написание|составление|описание)\s+(?:sdd|openspec)\b|continue\s+(?:preparing|writing|drafting)\s+(?:sdd|openspec)\b)/iu.test(request)) {
    stage = 'continue';
  } else if (/^(?:(?:подготовь|создай|составь|сделай|напиши)\s+(?:нов(?:ый|ое)\s+)?(?:предложение\s+(?:openspec|sdd)\b|(?:openspec\s+)?proposal\b)|(?:подготовь|создай|сделай)\s+новый\s+(?:openspec[- ]?)?change\b|(?:draft|prepare|create)\s+(?:an?\s+)?(?:new\s+(?:openspec\s+)?change\b|(?:openspec\s+)?proposal\b))/iu.test(request)) {
    stage = 'propose';
  } else if (/^(?:(?:обнови|дополни|уточни)\s+(?:(?:существующ(?:ий|ее|ие)|текущ(?:ий|ее|ие))\s+)?(?:sdd|openspec\b|(?:описание|артефакты)\s+(?:change|sdd))|(?:update|revise)\s+(?:the\s+)?(?:existing\s+)?(?:sdd|openspec|change documentation)\b)/iu.test(request)) {
    stage = 'update';
  } else if (/^(?:(?:по\s+(?:существующему\s+)?коду[,\s]+)?(?:напиши|опиши|составь|подготовь|сгенерируй|сделай|исследуй|изучи)\s+(?:по\s+(?:существующему\s+)?коду\s+)?(?:только\s+)?(?:sdd|openspec)\b|(?:explore|draft)\s+(?:an?\s+)?sdd\b)/iu.test(request)) {
    stage = 'explore';
  } else return null;

  const changeId = targetChange(request);
  if (changeId === false || (stage === 'continue' && !changeId && !/\b(?:sdd|openspec|change)\b/iu.test(request))) return null;
  return { stage, ...(changeId ? { changeId } : {}) };
}
