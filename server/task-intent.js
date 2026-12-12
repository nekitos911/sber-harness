const EXECUTE = ['сделай', 'реализуй', 'выполни'];
// Bind bulk execution to board identities before any worker slots are allocated.
export function batchTaskTargets(text, tasks, workspaceIds, template) {
  // Only a list explicitly addressed for execution. Never interpret incidental ticket
  // references (comparisons, examples, dependencies) as a batch of assignments.
  const list = /^(?:возьми(?: в работу)?|выполни|сделай|реализуй) (?:задачи|пачку задач):?\s+([\s\S]+)$/iu.exec(text.trim());
  if (list) {
    const ids = new Set();
    for (const line of list[1].split(/\r?\n/)) {
      if (!line.trim()) continue;
      for (const value of line.trim().replace(/^[-*]\s+/, '').split(/[,;\s]+/).filter(Boolean)) {
        const key = /^[A-Z][A-Z0-9_]*-\d+$/.test(value) ? value : configuredTaskKey(value, template);
        if (!key) return null;
        ids.add(key);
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

export function exactTaskIntent(text, template, knownKey = () => false, allowExplicit = false) {
  const clean = text.trimStart();
  // The plural is one edit away from «задачу», but must never launch only the first item.
  if (/^(?:возьми(?: в работу)?|выполни|сделай|реализуй)\s+(?:задачи|пачку задач)(?=[:\s])/iu.test(clean)) return null;
  const defect = /^(?:исправь|поправь|почини)\s+(?:баг|ошибку)\s+(?:по ссылке\s+)?/iu.exec(clean);
  const marker = /^([а-яё]+)\s+([а-яё]+)\s+(?:по\s+ссылке\s+)?/iu.exec(clean);
  const natural = marker && EXECUTE.some((word) => nearWord(marker[1].toLowerCase(), word)) && nearWord(marker[2].toLowerCase(), 'задачу');
  const take = /^возьми\s+в\s+работу\s+(?:задачу\s+)?/iu.exec(clean);
  const slash = allowExplicit && /^\/full-task(?:-harness)?\s+/.exec(clean);
  if (!defect && !natural && !take && !allowExplicit) return null;
  const rest = clean.slice(natural ? marker[0].length : defect?.[0].length || take?.[0].length || slash?.[0].length || 0);
  const target = /^(?:\[[^\]\r\n]+\]\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s<>]+)>|(https?:\/\/[^\s<>]+)|([A-Z][A-Z0-9_]*-\d+))(?=$|\s)/.exec(rest);
  if (!target) return null;
  const ref = target.slice(1).find(Boolean)?.replace(/[.,;]$/, '');
  if (!ref || (/^https?:/.test(ref) ? !trackedTaskUrl(ref, template) : !allowExplicit && !knownKey(ref))) return null;
  const otherLinks = [...rest.slice(target[0].length).matchAll(/https?:\/\/[^\s<>()]+/g)]
    .map(([url]) => url.replace(/[.,;]$/, '')).filter((url) => trackedTaskUrl(url, template));
  const canonical = (url) => url.replace(/[?#].*$/, '').replace(/\/$/, '');
  if (otherLinks.some((url) => canonical(url) !== canonical(ref))) {
    throw Object.assign(new Error('Укажите одну задачу: в поручении несколько разных ссылок'), { status: 409 });
  }
  const notes = rest.slice(target[0].length).trim();
  if (/^(?:[,.;—-]\s*)?не\s+(?:выполняй|реализуй|делай|запускай)(?=\s|$)/iu.test(notes)) return null;
  return { ref, notes };
}

export function configuredTaskKey(ref, template) {
  try {
    const url = new URL(ref);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    const configured = template?.includes('{key}') && template.split('{key}');
    if (configured?.length !== 2) return null;
    const comparable = configured[1] ? ref : ref.replace(/[?#].*$/, '');
    if (!comparable.startsWith(configured[0]) || !comparable.endsWith(configured[1])) return null;
    const key = comparable.slice(configured[0].length, comparable.length - configured[1].length);
    return /^[A-Z][A-Z0-9_]+-\d+$/.test(key) ? key : null;
  } catch { return null; }
}

function trackedTaskUrl(ref, template) {
  if (template?.includes('{key}')) return !!configuredTaskKey(ref, template);
  try {
    const url = new URL(ref);
    return !url.username && !url.password && /\/swtr\/units\/all\/unit\/[A-Z][A-Z0-9_]+-\d+\/?$/.test(url.pathname);
  } catch { return false; }
}

export function hasTaskLink(text, template) {
  return [...text.matchAll(/https?:\/\/[^\s<>]+/g)].some(([url]) => trackedTaskUrl(url, template));
}

export const nativeTemplate = (template) =>
  typeof template === 'string' ? template.replace(/^\s*\/full-task(?:-harness)?(?=\s|$)\s*/, '') : template;
