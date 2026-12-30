const TASK_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const TASK_REF = /^(?:\[[^\]\r\n]+\]\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s<>]+)>|(https?:\/\/[^\s<>()"«»]+)|([A-Z][A-Z0-9_]*-\d+))(?=$|\s|[.!…,;:?](?=$|\s))/u;

function taskReference(text, template) {
  const match = TASK_REF.exec(text);
  if (!match) return null;
  const raw = match.slice(1).find(Boolean);
  const ref = match[3] ? raw.replace(/[.!…,;:]+$/u, '') : raw;
  const key = TASK_KEY.test(ref) ? ref : trackerTaskKey(ref, template);
  return { ref, key, tail: text.slice(ref.length === raw.length ? match[0].length : ref.length) };
}
// Bind bulk execution to board identities before any worker slots are allocated.
export function batchTaskTargets(text, tasks, workspaceIds, template) {
  // Only a list explicitly addressed for execution. Never interpret incidental ticket
  // references (comparisons, examples, dependencies) as a batch of assignments.
  const list = /^(?:возьми(?: в работу)?|выполни|сделай|реализуй) (?:задачи|пачку задач):?\s+([\s\S]+)$/iu.exec(text.trim());
  if (list) {
    const ids = new Set();
    for (const line of list[1].split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rest = line.trim().replace(/^[-*]\s+/, '');
      while (rest) {
        const target = taskReference(rest, template);
        if (!target?.key) return null;
        ids.add(target.key);
        if (/^[.!…]?$/u.test(target.tail.trim())) break;
        if (!/^[,;\s]/u.test(target.tail)) return null;
        rest = target.tail.replace(/^[,;\s]+/u, '');
        if (!rest) return null;
      }
    }
    if (ids.size < 2) return null;
    const matches = new Map();
    for (const task of tasks) {
      if (task.hidden || task.status === 'done' || !task.workspaceId ||
          workspaceIds.length && !workspaceIds.includes(task.workspaceId)) continue;
      for (const key of new Set([task.id, task.externalId])) {
        if (!ids.has(key)) continue;
        if (matches.has(key)) return null;
        matches.set(key, task);
      }
    }
    if (ids.size !== matches.size || new Set(matches.values()).size !== ids.size) return null;
    return [...ids].map(key => {
      const { id: taskId, externalId, workspaceId } = matches.get(key);
      return { taskId, externalId: externalId ?? null, workspaceId };
    });
  }
  const match = /^(?:(?:выполни|сделай|реализуй|возьми(?: в работу)?) все задачи (?:с (названием|меткой|припиской|признаком)|под названием)|(run|implement|complete) all tasks (named|titled|tagged|labelled|labeled))\s+[«"“]?([^«»"“”\r\n]+?)[»"”]?[.!]?$/iu.exec(text.trim());
  if (!match) return null;
  const field = (match[1] ?? match[3] ?? '').toLowerCase();
  const label = ['меткой', 'tagged', 'labeled', 'labelled'].includes(field);
  const marker = ['припиской', 'признаком'].includes(field);
  const query = match[4].trim().toLowerCase();
  return tasks.filter(task => !task.hidden && task.status !== 'done' &&
    (!workspaceIds.length || workspaceIds.includes(task.workspaceId)) &&
    ((label || marker) && task.labels?.some(value => value.toLowerCase() === query) ||
      (marker ? task.title.toLowerCase().includes(query) : !label && task.title.toLowerCase() === query)))
    .map(({ id: taskId, externalId, workspaceId }) => ({ taskId, externalId: externalId ?? null, workspaceId }));
}

export function nearWord(word, expected) {
  if (word === expected) return true;
  if (Math.abs(word.length - expected.length) > 1) return false;
  const i = [...word].findIndex((ch, index) => ch !== expected[index]);
  if (i < 0) return true;
  return word.slice(i + 1) === expected.slice(i + 1)
    || word.slice(i + 1) === expected.slice(i)
    || word.slice(i) === expected.slice(i + 1)
    || (word[i] === expected[i + 1] && word[i + 1] === expected[i] && word.slice(i + 2) === expected.slice(i + 2));
}

export function leadingTaskLink(text, template) {
  const target = taskReference(text.trim().replace(/^пожалуйста[, \t]+/iu, ''), template);
  return target?.key && /^https?:\/\//u.test(target.ref) ? target : null;
}

function questionOrReadOnly(text) {
  const lead = text.trim().replace(/^пожалуйста[, \t]+/iu, '');
  return /^(?:только\s+)?(?:что|где|когда|зачем|почему|как(?!\s+(?:в|у|описано|указано)\s)|какой|какая|какое|какие|сколько|объясни|расскажи|поясни|покажи|вопрос|what|why|how|explain)(?![\p{L}])/iu.test(lead)
    || /(?:^|[\s,;])(?:без\s+(?:правок|изменений)|не\s+(?:меняй|трогай)\s+(?:код|файлы)|ничего\s+не\s+(?:меняй|делай)|только\s+чтение)(?=$|[.,!;:\r\n])/iu.test(lead)
    || /(?:^|[\s,;.!—])не[ \t]+(?:выполняй|выполнить|реализуй|делай|запускай|бери)(?![\p{L}])/iu.test(lead)
    || /\?(?=\s|$)/u.test(lead);
}

// Match the entire short request. An extra instruction (fixes, test code, a file
// destination, etc.) must keep the normal work route even when it starts with "check".
function checkTaskLink(request, link, template) {
  const clean = request.trim().replace(/^(?:пожалуйста|please)[,\s]+/iu, '');
  const check = /^(?:проверь(?:те)?|протестируй(?:те)?|check|verify|test|review)(?:\s+(?:the\s+)?(?:функционал(?:ьность)?|реализацию|работу|functionality|implementation|feature))?(?=$|[\s:,.!])/iu;
  const checklist = /^(?:составь|подготовь|сделай|напиши|создай|create|make|prepare|write|draft)\s+(?:a\s+)?(?:чек[- ]?лист|тест[- ]кейсы|тест[- ]план|checklist|test cases|test plan)(?=$|[\s:,.!])/iu;
  const action = check.exec(clean) ?? checklist.exec(clean);
  if (!action) return null;
  const rest = clean.slice(action[0].length).trimStart().replace(/^(?:в чате|in (?:the )?chat)\s+/iu, '');
  const subject = /^(?:по\s+задаче|для\s+задачи|задач[уи]|(?:(?:the|this)\s+)?(?:task|issue|ticket))(?=[:\s])/iu;
  const address = rest.replace(/^(?:for|of|on)\s+/iu, '').replace(subject, '').replace(/^\s*:/u, '');
  const target = link ?? leadingTaskLink(address, template);
  if (!target || target.ref.endsWith('?')) return null;
  const tail = (link ? rest : target.tail).replace(/^[\s,.!—-]+/u, '');
  const inChat = /^(?:(?:(?:результат|ответ) )?в чате|in (?:the )?chat|без (?:правок|изменений)|не меняй (?:код|файлы)|read[- ]only)[\s.!]*$/iu;
  return !tail || inChat.test(tail) ? target : null;
}

function taskLinkRequest(text, template, enabled) {
  const link = leadingTaskLink(text, template);
  const request = link ? link.tail.replace(/^[\s.!…,;:—-]+/u, '') : text;
  const check = checkTaskLink(request, link, template);
  return { check, readOnly: !!check || !!link?.ref.endsWith('?') || (!enabled && !request) || questionOrReadOnly(request) };
}

export function taskLinkReadOnly(text, template, enabled) {
  return hasTaskLink(text, template) && taskLinkRequest(text, template, enabled).readOnly;
}

export function exactTaskIntent(text, template, knownKey = () => false, allowExplicit = false, trackerEnabled = false) {
  const clean = text.trim().replace(/^пожалуйста[, \t]+/iu, '');
  const command = /^(?:(?:сд(?:ел|ле)ай|реализуй|выполни|прошу[ \t]+(?:реализовать|выполнить|сделать))\s+задачу|(?:исправь|поправь|почини)\s+(?:баг|ошибку)|возьми\s+в\s+работу(?:\s+задачу)?|(?<postposed>возьми\s+задачу))(?::[ \t]*|[ \t]+)(?:по[ \t]+ссылке[ \t]+)?/iu.exec(clean);
  const slash = allowExplicit && /^\/full-task(?:-harness)?[ \t]+/u.exec(clean);
  const implementation = !command && trackerEnabled && /^(?:реализуй|сделай|выполни|implement)\s+(?:(?:код\s+для\s+задачи|по\s+(?:задаче|ссылке))\s+)?/iu.exec(clean);
  if (!command && !implementation && !allowExplicit) return null;
  const target = implementation ? leadingTaskLink(clean.slice(implementation[0].length), template)
    : taskReference(clean.slice(command?.[0].length ?? slash?.[0].length ?? 0), template);
  if (!target) return null;
  if (!command && !implementation && !slash && taskLinkRequest(clean, template, trackerEnabled).check) return null;
  const { ref, key } = target;
  const explicitTrackerKey = allowExplicit && !command && !/^T-\d+$/u.test(ref);
  if (!knownKey(ref) && !(key && (knownKey(key) || /^https?:\/\//u.test(ref) || explicitTrackerKey))) return null;

  let tail = target.tail;
  if (command?.groups.postposed) {
    const suffix = /^[ \t]+в[ \t]+работу(?=$|[\s.!…,;:?])/iu.exec(tail);
    if (!suffix) return null;
    tail = tail.slice(suffix[0].length);
  }
  const notes = tail.replace(/^[ \t]*[.!…,;:—-]*[ \t]*/u, '').trim();
  // Only another operand is a conflicting address. Later references can describe dependencies.
  const second = taskReference(notes.replace(/^(?:и|или|либо)[ \t]+/iu, ''), template);
  if (second && (second.key || knownKey(second.ref))) {
    throw Object.assign(new Error('Укажите одну задачу: в поручении несколько адресатов'), { status: 409 });
  }
  if (questionOrReadOnly(notes.replace(/^[—-]\s+/u, '')) || ref.endsWith('?') ||
      /^(?:или|либо|если|например)(?![\p{L}])/iu.test(notes) ||
      /(?:^|[\r\n.!;]\s*)это[ \t]+(?:пример|цитата)(?![\p{L}])/iu.test(notes)) return null;
  return { ref, key, notes };
}

// Unlike an assignment, a reference after "по задаче" can supply context for any requested result.
export function taskContextKey(text, template) {
  if (!template || text.match(/https?:\/\//gi)?.length !== 1) return null;
  const { check, readOnly } = taskLinkRequest(text, template, true);
  if (check) return configuredTaskKey(check.ref, template);
  if (readOnly) return null;
  const mention = /^[^\r\n\x60«">:]{1,240}?\s+(?:по\s+задаче|для\s+задачи)\s+(.+)/iu.exec(text);
  const target = leadingTaskLink(mention?.[1] ?? text, template) ?? exactTaskIntent(text, template, undefined, false, true);
  return target ? configuredTaskKey(target.ref, template) : null;
}

export function configuredTaskKey(ref, template) {
  try {
    const url = new URL(ref);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    const configured = template?.includes('{key}') && template.split('{key}');
    if (configured?.length !== 2) return null;
    const comparable = configured[1] || /[?#]/.test(configured[0]) ? ref : ref.replace(/[?#].*$/, '');
    if (!comparable.startsWith(configured[0]) || !comparable.endsWith(configured[1])) return null;
    const key = comparable.slice(configured[0].length, comparable.length - configured[1].length);
    return TASK_KEY.test(key) ? key : null;
  } catch { return null; }
}

export function bindingTaskKey(ref, template) {
  const externalKey = /^[A-Z][A-Z0-9_]+-\d+$/u;
  if (externalKey.test(ref)) return ref;
  if (!/^https?:\/\/[^\s<>()"`«»]+$/iu.test(ref)) return null;
  if (template) {
    const key = configuredTaskKey(ref, template);
    return externalKey.test(key) ? key : null;
  }
  // Manual binding without a template also accepts a single key at the end of the URL path.
  const url = URL.parse(ref);
  if (!url || url.username || url.password || ref.match(/[A-Z][A-Z0-9_]+-\d+/g)?.length !== 1) return null;
  const key = url.pathname.replace(/\/$/, '').split('/').pop();
  return externalKey.test(key) ? key : null;
}

function trackerTaskKey(ref, template) {
  if (template?.includes('{key}')) return configuredTaskKey(ref, template);
  try {
    const url = new URL(ref);
    if (!/^https?:$/u.test(url.protocol) || url.username || url.password) return null;
    return /\/swtr\/units\/all\/unit\/([A-Z][A-Z0-9_]*-\d+)\/?$/u.exec(url.pathname)?.[1] ?? null;
  } catch { return null; }
}

export function hasTaskLink(text, template) {
  return [...text.matchAll(/https?:\/\/[^\s<>()]+/g)].some(([url]) => trackerTaskKey(url.replace(/[.!…,;:?]+$/u, ''), template));
}

export const nativeTemplate = (template) =>
  typeof template === 'string' ? template.replace(/^\s*\/full-task(?:-harness)?(?=\s|$)\s*/, '') : template;
