import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './store.js';
import { resolveInside } from './fs.js';
import { expandHome } from './config.js';
import { analystRequest } from './sdd-document-intent.js';
import { discoverSddWorkflows, readSddWorkflow } from './sdd-workflows.js';
import { continuationTail, negatedRequest, remainingWorkRequest } from './work-resume.js';
import { attachmentBlock, outsideClipboard } from './clipboard-attachments.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

export const documentationOnly = (session) => session?.workflow?.intent === 'draft-sdd';

export function workflowContext(workflow) {
  if (!workflow || workflow.native) return '';
  const instructions = {
    'implement-sdd': 'Реализуй задачу по указанному существующему SDD. Прочитай этот документ и сохрани его ограничения. Если источник недоступен или неоднозначен, уточни его до правок. Не выбирай другую спецификацию и не запускай её подготовку.',
    'implement-description': 'Реализуй задачу непосредственно по описанию и ограничениям пользователя. SDD не требуется. Отсутствие SDD не является заданием на создание документа или причиной остановки.',
    'draft-sdd': 'На этом этапе результат — только документация. Прочитай исходную задачу и относящиеся к ней СА и документы. Проверь требования по текущему коду: архитектура, API, модели данных и интеграции. Сверь проектные правила, шаблоны и существующий change. Отделяй подтверждённое от предположений. При существенном противоречии задай адресный вопрос с вариантами и основанием рекомендации. Береги пользовательские изменения.',
  };
  const action = workflow.documentAction ?? ({ explore: 'create', propose: 'create', update: 'update', continue: 'continue' })[workflow.sddStage];
  const stage = {
    analyse: 'Исследуй задачу на чтение. Верни выводы со ссылками на источники, обнаруженные расхождения и вопросы.',
    review: 'Проведи ревью всего существующего комплекта. Проверь полноту, связи требований с решениями и задачами и соответствие фактическому коду. Верни адресные замечания и основания. Файлы доступны только на чтение.',
    create: workflow.documentFormat === 'markdown'
      ? 'Подготовь запрошенный Markdown-документ по правилам проекта и сохрани его через write_sdd_document.'
      : 'Подготовь полный комплект по выбранной процедуре OpenSpec. Сопоставь существующий change с исходной задачей. Состав и порядок артефактов получи у установленной методологии. Если нужная возможность недоступна, укажи её и доступную альтернативу.',
    continue: 'Найди текущее изменение и готовые артефакты. Подготовь недостающие документы в порядке зависимостей. Сохрани уже принятые документы.',
    update: 'Сопоставь уточнение с существующим комплектом. Проследи затронутые требования от specs до design и tasks. Обнови связанные документы через write_sdd_document.',
  }[action];
  const handoff = workflow.thenImplement && 'Перед переходом к коду заверши проверку комплекта и обязательные согласования. Реализацией управляет следующий этап Harness.';
  return [`[harness] ${instructions[workflow.intent]}`, stage, handoff, workflow.reference && `Указанный пользователем SDD: ${workflow.reference}`, workflow.storage && `Настроенное хранилище SDD: ${workflow.storage}. Указывай абсолютный путь при записи туда.`].filter(Boolean).join('\n');
}

function textIntent(text) {
  const clean = text.trim().replace(/^пожалуйста[,\s]+/iu, '');
  if (!clean || clean.startsWith('/') || /\?$/.test(clean)) return null;
  const explicit = /^(?:fix|implement|add|rename|исправь|почини|добавь|реализуй|сделай|переименуй)(?=\s)/iu.test(clean);
  const linkAsTarget = /^\S+\s+(?:задачу\s+)?(?:по\s+ссылке\s+)?(?:\[[^\]]+\]\()?<?https?:/iu.test(clean);
  if (explicit && !linkAsTarget && !/^(?:сделай|реализуй)\s+(?:анализ|ревью|обзор|SDD)(?=\s|$)/iu.test(clean)) return /(?:according to|from|по|согласно)\s+(?:существующему\s+)?SDD\b/iu.test(clean) ? 'implement-sdd' : 'implement-description';
  return null;
}

export function workControlIntent(text) {
  const clean = text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!?…]+$/, '');
  if (/^(?:статус|как статус|какой (?:сейчас )?статус|как дела|как продвигается работа|покажи (?:текущий )?статус|что уже сделано|что осталось|что ещ[её] не готово|status(?: update)?|any updates?|how(?:'s| is) it going|what(?:'s| is) (?:the )?(?:current )?status|show (?:the )?status)$/.test(clean)) return 'status';
  if (/^(?:продолжай|продолжи|продолжить|продолжай работу|продолжи работу|continue|keep going)$/.test(clean)) return 'continue';
  return null;
}

export function simpleWorkQuestion(text) {
  const clean = outsideClipboard(text).trim().replace(/^(?:пожалуйста|please)[,\s]+/iu, '');
  if (!clean || /[\r\n]/.test(clean)) return false;
  // An action after a question still needs ordinary work admission.
  if (/[?!;]\s*\S|\.\s+\S/u.test(clean) || /(?:,\s*|\s+(?:и|and|then)\s+)(?:исправь|добавь|реализуй|обнови|fix|add|implement|update)(?=\s)/iu.test(clean)) return false;
  return /^(?:что|где|почему|зачем|кто|когда|сколько|како[йея]|как|what|where|why|who|when|which|how)(?=\s|['’]s\s)/iu.test(clean)
    || /^(?:объясни|расскажи|explain|can you explain|could you explain)(?=\s)/iu.test(clean);
}

export const independentWork = text => /(?:^|[^\p{L}])(?:независим[а-яё]*|independent|in parallel|параллельно)(?=$|[^\p{L}])/iu.test(text);

function requestProse(text) {
  return outsideClipboard(text.replace(/\r\n/g, '\n').replace(attachmentBlock, ''))
    .replace(/^[ \t]*>[^\n]*|\x60{3}[\s\S]*?(?:\x60{3}|$)|~{3}[\s\S]*?(?:~{3}|$)|\x60[^\x60\n]*\x60|«[^»]*»|“[^”]*”|"[^"\n]*"|(?<!\p{L})'[^'\n]*'/gmu, ' ');
}

export function requestsDelegation(text) {
  const request = requestProse(text);
  return delegationRequest(request) ?? (batchRequest(request) || multiPartRequest(request));
}

// A request for agents is a scheduling preference, independent of whether
// the assignment also authorizes code changes. Ignore quoted instructions.
const proseWords = new Intl.Segmenter('ru', { granularity: 'word' });
const teamNouns = new Set(['агенты', 'агентов', 'агентам', 'агентами', 'агентах',
  'исполнители', 'исполнителей', 'исполнителям', 'исполнителями', 'исполнителях', 'agents', 'workers', 'subagents']);
const delegateVerbs = new Set(['распредели', 'распределить', 'раскидай', 'раскидать', 'раздели', 'разделить',
  'раздай', 'поручи', 'поручить', 'делегируй', 'запусти', 'запустить', 'подключи', 'подключить',
  'привлеки', 'используй', 'задействуй', 'заведи', 'создай', 'подними', 'разнеси', 'распараллель',
  'split', 'distribute', 'delegate', 'assign', 'use', 'spawn', 'launch', 'start']);
const declineVerbs = new Set(['распределяй', 'раскидывай', 'разделяй', 'раздавай', 'поручай',
  'запускай', 'подключай', 'привлекай', 'используй', 'зови', 'заводи', 'создавай', 'поднимай', 'разноси', 'задействуй']);
const modifiers = new Set(['лучше', 'можно', 'нужно', 'давай', 'надо', 'пусть']);
const excludeTeam = new Set(['без', 'никаких', 'no', 'without']);
const negateAction = new Set(['не', 'never', "don't", 'not']);

// An explicit per-target deliverable can be split even when the registered
// workspace list hasn't been inspected yet. A quantity alone is not a request.
const batchUnit = /^(?:проекта?[хм]?|проектов|проекты|проекту|проекте|репозитори[яйию]|репозитори(?:ев|ях|ям)|сервис(?:а|ов|ы|у|е|ах|ам)?|модул(?:ь|я|и|ю|ей|ях|ям)|контракт(?:а|ов|ы|у|е|ах|ам)?|задач[аиу]?|файл(?:а|ов|ы|у|е|ах|ам)?|projects?|repos?|repositor(?:y|ies)|services?|modules?|contracts?|tasks?|files?)$/u;
const batchVerb = /^(?:проверь|провалидируй|обработай|сверь|исследуй|проанализируй|протестируй|подготовь|собери|выполни|доделай|заверши|исправь|проведи|сделай|audit|check|validate|inspect|verify|test|review|analyse|analyze|prepare|process|finish)$/u;
const wordsOfRequest = text => Array.from(proseWords.segment(text.toLowerCase().replace(/sub-agents?/gu, 'subagents')))
  .filter(w => w.isWordLike).map(({ segment }) => segment.replace(/^с[ау]б(?=агент)/u, ''));

function batchRequest(prose) {
  return prose.split(/[.!;\n]/u).some(sentence => {
    const line = sentence.trim().replace(/^(?:[-*]\s+|пожалуйста[,\s]+|please[,\s]+)/iu, '');
    if (!line || line.includes('?') || line.startsWith('/')) return false;
    const words = wordsOfRequest(line);
    if (!words.some(w => batchUnit.test(w))) return false;
    const action = words.findIndex(w => batchVerb.test(w));
    if (action < 0 || action > 0 && !/^(?:для|по|в|во|for|in)$/u.test(words[0])) return false;
    if (words.some((w, i) => negateAction.has(w) && (batchVerb.test(words[i + 1]) || words[i + 1] === 'параллельно'))) return false;
    const each = words.findIndex(w => /^(?:кажд(?:ого|ому|ом|ую|ый|ой)|each|every)$/u.test(w));
    return each >= 0 && (batchUnit.test(words[each + 1]) || /^(?:по|для|for)$/u.test(words[each - 1])) ||
      words.some(w => batchUnit.test(w) && /(?:ы|ов|ах|ей|ия|ях|и|s)$/u.test(w)) &&
        /(?:по отдельности|параллельно|независимо|отдельн(?:ые|ый) отч[её]т|separately|in parallel|independently)/iu.test(line);
  });
}

// An adaptive choice concerns scheduling only. Never infer project IDs,
// write paths or external permissions from the component names in prose.
function multiPartRequest(request) {
  if (/(?:^|[\s.!;,])(?:в одном чате|без команды|в одиночку|одним агентом|без делегирования|не дели задачу|работай один|do it yourself|work alone|do not delegate)(?=$|[\s,.!;])/iu.test(request)) return false;
  const layers = new Set();
  for (const sentence of request.split(/[.!;\n]/u)) {
    const line = sentence.trim().replace(/^(?:[-*]\s+|\d+\)\s*|пожалуйста[,\s]+|please[,\s]+)/iu, '');
    if (!line || line.includes('?') || line.startsWith('/')) continue;
    const words = wordsOfRequest(line);
    const action = words.findIndex(w => batchVerb.test(w) || /^(?:обнови|добавь|реализуй|создай|мигрируй|переведи|внедри|разработай|update|implement|migrate|add|build)$/u.test(w));
    if (action < 0 || action && !/^(?:для|по|в|во|for|in|across)$/u.test(words[0])) continue;
    if (words.some((w, i) => negateAction.has(w) && i <= action)) continue;
    const project = /^(?:проект(?:ы|ах|ам|ов)|сервис(?:ы|ах|ам|ов)|репозитори(?:и|ях|ям|ев)|модул(?:и|ях|ям|ей)|services|projects|repositories|repos|modules)$/u;
    if (words.some((word, i) => project.test(word) && /^(?:все|всех|всем|all)$/u.test(words[i - 1]))) return true;
    if (words.some(w => project.test(w)) &&
        /(?:^|\s)(?:пачк[ауи]\s+(?:(?:одинаковы|однотипны)х\s+)?задач|(?:одинаковы|однотипны)[ех]\s+(?:задач[иу]?|изменени[яй]|правк[иу])|batch\s+of\s+tasks)(?=$|[\s,.:])/iu.test(line)) return true;
    if (!/^(?:добавь|реализуй|создай|разработай|внедри|сделай|implement|add|build)$/u.test(words[action])) continue;
    // "Экран ошибок API" describes one screen. Count two parts only
    // when listed separately or requested in separate action sentences.
    for (const part of line.split(/[,;]|\s+(?:и|а также|and|plus)\s+/iu)) {
      const match = /(?:^|[^\p{L}])(?:(серверную|бэкенд|бекенд|backend|api|апи)|(экран|форму|интерфейс|фронтенд|frontend|ui|screen)|(миграцию|миграции|migration|migrations))(?=$|[^\p{L}])/iu.exec(part);
      if (match) layers.add(match[1] ? 'server' : match[2] ? 'ui' : 'data');
    }
    if (layers.size >= 2 && !negatedRequest(request)) return true;
  }
  return false;
}

function delegationRequest(prose) {
  let choice;
  for (const sentence of prose.split(/[.!;\n]/u)) {
    const line = sentence.trim().replace(/^(?:[-*]\s+|пожалуйста[,\s]+|please[,\s]+)/iu, '');
    if (!line || line.includes('?') || /^(?:как|почему|объясни|пример|цитата|если|if|how|explain|example)(?=[:\s])/iu.test(line)) continue;
    const words = wordsOfRequest(line);
    if (!words.some((word, i) => teamNouns.has(word) ||
        ['агента', 'агенту', 'исполнителя', 'исполнителю', 'agent', 'worker'].includes(word) &&
        (['по', 'два', 'двух', 'три', 'четыре'].includes(words[i - 1]) || /^[2-9]\d*$/.test(words[i - 1]) ||
          words.some(w => w.startsWith('кажд') || w === 'each')))) continue;
    // Scope a refusal to delegation itself. A separate constraint on editing,
    // testing or doing the workers' job cannot override an earlier selection.
    const declined = words.some((word, i) => teamNouns.has(word) && excludeTeam.has(words[i - 1]) ||
      (delegateVerbs.has(word) || declineVerbs.has(word)) && negateAction.has(words[i - 1]));
    if (declined) { choice = false; continue; }
    const action = words[modifiers.has(words[0]) ? 1 : 0];
    if (delegateVerbs.has(action) || action === 'агенты' && words.includes('параллельно')) choice = true;
  }
  return choice;
}

export function executionChoice(text, { preference = 'adaptive', approvalMode, simple, investigating, workspaceCount = 0, targetCount = 0, mayAssess = true }) {
  const result = (executionMode, reason, assessmentPending = false) => ({ executionMode, reason, preference, assessmentPending });
  if (preference === 'plan' || approvalMode === 'plan') return result('plan', 'Планирование на чтение. Запись требует перехода к исполнению');
  if (simple) return result('solo', 'Для ответа достаточно текущего чата');
  if (investigating) return result('solo', 'Исследование выполняется на чтение');
  if (preference === 'solo') return result('solo', 'Выбран один исполнитель. Узлы выполняются последовательно');
  if (workspaceCount > 1) return result('team', 'Задание охватывает несколько зарегистрированных репозиториев');
  if (preference === 'team' || targetCount > 1) {
    return result('team', 'Координатор распределяет независимые направления по узлам');
  }
  const request = requestProse(text);
  const delegation = delegationRequest(request);
  if (delegation) return result('team', 'Пользователь поручил распределить работу между исполнителями');
  if (delegation !== false && batchRequest(request)) return result('team', 'Нужны отдельные результаты по нескольким объектам');
  if (delegation !== false && multiPartRequest(request)) return result('team', 'В задаче несколько проектов или самостоятельных частей');
  if (delegation !== false && independentWork(request) && textIntent(request) && !negatedRequest(request)) {
    return result('team', 'Пользователь явно запросил независимые изменения');
  }
  return !mayAssess ? result('solo', 'Для локального изменения достаточно одного исполнителя')
    : result('solo', 'Координатор уточняет объём в этом чате', true);
}

export function turnBriefIntent(text, { crossRepo } = {}) {
  const clean = outsideClipboard(text).replace(/(?:^|\r?\n\r?\n)Вложения:\r?\n[\s\S]*$/u, '').trim();
  if (!clean || /^(?:[\/!`$]|#[\p{L}\p{N}_])/u.test(clean) || workControlIntent(clean) || investigationRequest(clean)) return null;
  if (remainingWorkRequest(clean)) return 'remaining';
  const request = clean.replace(/^(?:пожалуйста|please)[\s,]+/iu, '').replace(/^(?:#{1,6}\s+[^\n]+\n\s*)+/u, '');
  if (continuationTail(request) !== null && !/^доработа/u.test(request)) return 'remaining';
  const action = /^(?:исправь|почини|добавь|реализуй|сделай|обнови|доработай|выполни|посмотри|разберись|нужно|требуется|implement|fix|add|update)(?=$|[\s,.:!])/iu;
  if (!action.test(request) || /\?$/u.test(request)) return null;
  const dependencies = /(?:^|[^\p{L}])(?:dependencies|compatibility|contracts?|multiple (?:repositories|services)|зависимост[ьи]|совместимост[ьи]|смежн\p{L}*|контракт\p{L}*|нескольк\p{L}*\s+(?:репозитор\p{L}*|сервис\p{L}*))(?=$|[^\p{L}])/iu;
  const constraints = /(?:^|[^\p{L}])(?:сохрани|не\s+меняй|учти|preserve)(?=$|[^\p{L}])/iu;
  const validation = /(?:^|[^\p{L}])(?:проверь|протестируй|verify)(?=$|[^\p{L}])/iu;
  if (crossRepo || dependencies.test(request) || constraints.test(request) && validation.test(request)) return 'complex';
  return null;
}

export function investigationRequest(text) {
  const lead = outsideClipboard(text).trim().split(/\r?\n/u, 1)[0].replace(/^пожалуйста[,\s]+/iu, '');
  return /^(?:investigate why|check whether|research why|compare|find where|найди[,\s]+где|проверь[,\s]+какие|сравни|разберись[,\s]+почему|проверь[,\s]+соответствует\s+ли)(?=\s)/iu.test(lead)
    && !/(?:[,;.!]\s*|\s+(?:и|затем|потом|and|then)\s+)(?:исправь|почини|поправь|внеси|реализуй|fix|implement|change)(?=\s|$)/iu.test(lead);
}

export function investigationTaskContext(task) {
  if (!task) return '';
  const sources = (task.documentSources ?? []).slice(0, 12).map(({ kind, path, status }) =>
    `${kind}: ${path} (${status ?? 'статус неизвестен'})`);
  return ['Сохранённая задача для проверки:', task.title, task.description, task.externalUrl, ...sources]
    .filter(Boolean).join('\n');
}

export function authorizesInvestigationEdit(text) {
  const lead = outsideClipboard(text).trim().split(/\r?\n/u, 1)[0]
    .replace(/^пожалуйста[,\s]+/iu, '').replace(/^(?:теперь|да)[,\s]+/iu, '');
  if (lead.endsWith('?')) return false;
  return !!textIntent(lead) || remainingWorkRequest(lead) ||
    /^(?:внеси\s+(?:правки|исправления|изменения)\s+в\s+код|поправь\s+код)(?=$|[\s.!])/iu.test(lead);
}

export function prepareTextWorkflow({ config, opts, text, cwd, root, workspaces }) {
  if (remainingWorkRequest(text) || investigationRequest(text)) return null;
  const document = analystRequest(text);
  const intent = document ? 'draft-sdd' : textIntent(text);
  const agent = opts.agent ?? config.defaultAgent;
  const cfg = config.agents[agent];
  if (!intent || !cwd || !cfg || cfg.enabled === false || !['gigacode', 'mock'].includes(cfg.launcher)) return null;
  if (intent !== 'draft-sdd') {
    if (cfg.launcher !== 'gigacode') return null;
    const requiredSource = /openspec[/\\]changes[/\\][a-z0-9_-]+[/\\][a-z0-9_./\\-]+?\.md(?=$|[\s`"».,;])/i.exec(text)?.[0]?.replaceAll('\\', '/');
    return { workflow: { intent, harness: true, ...(requiredSource ? { requiredSource } : {}) }, agent, approvalMode: opts.approvalMode };
  }

  const approvalMode = opts.approvalMode === 'plan' || (!opts.approvalMode && cfg.approvalMode === 'plan') ? 'plan' : 'default';
  if (cfg.approvalModes?.length && !cfg.approvalModes.includes(approvalMode)) fail(409, 'У агента нет ограниченного режима подтверждения');
  const storage = cfg.sddStorage && path.resolve(cwd, expandHome(cfg.sddStorage));
  if (storage && !fs.statSync(storage, { throwIfNoEntry: false })?.isDirectory()) fail(409, 'Настроенная папка SDD недоступна');
  const stage = document?.stage ?? 'explore';
  const targetsChange = stage === 'update' || stage === 'continue';
  const change = document?.changeId;
  const matches = change && change.toLowerCase() !== 'archive'
    ? [storage, ...(root ? workspaces.filter((ws) => !ws.kind).map((ws) => ws.path) : [cwd])].filter(Boolean)
      .filter((dir, index, list) => list.indexOf(dir) === index)
      .filter((dir) => fs.statSync(path.join(dir, 'openspec', 'changes', change), { throwIfNoEntry: false })?.isDirectory())
    : [];
  const normalized = text.replaceAll('\\', '/');
  const pointed = matches.filter((dir) => normalized.includes(dir.replaceAll('\\', '/') + '/openspec/changes/' + change) ||
    normalized.includes(path.basename(dir) + '/openspec/changes/' + change));
  const candidates = pointed.length ? pointed : matches;
  const address = candidates.length === 1 ? candidates[0] : null;
  if (change && targetsChange && !address) fail(409, candidates.length > 1
    ? 'Укажите репозиторий и путь к нужному изменению OpenSpec.'
    : 'Укажите существующее изменение OpenSpec в проектах или хранилище SDD.');
  const action = document.action;
  const paths = normalized.matchAll(/(?:^|\s)(?:[\x60"«]((?:[\p{L}\p{N}_.-]+\/)?docs\/[\p{L}\p{N}_./ -]+\.md)[\x60"»]|((?:[\p{L}\p{N}_.-]+\/)?docs\/[\p{L}\p{N}_./-]+\.md))(?=[\s.,;]|$)/giu);
  const plainRequest = /(?:обычн[а-яё]*\s+markdown|в\s+формате\s+markdown|standard markdown|plain markdown|^\s*(?:создай|напиши|подготовь|обнови|проверь|create|draft|update|review)\s+markdown\b)/iu.test(text);
  const targets = [];
  for (const match of paths) {
    const prefix = normalized.slice(0, match.index);
    if (/(?:^|\s)(?:в|сохрани\s+как|into|to|as)$/iu.test(prefix) ||
        (action !== 'create' && !/(?:^|\s)(?:по|из|согласно|from|using)$/iu.test(prefix))) targets.push(match[1] ?? match[2]);
  }
  if (new Set(targets).size > 1 && !change) fail(409, 'Укажите один целевой документ или существующее изменение OpenSpec.');
  const reference = targets[0];
  const documentFormat = action === 'analyse' ? 'research' : !change && (plainRequest || reference) ? 'markdown' : 'openspec';
  const validationRequested = text.split(/[\n.!?;]/u).some(sentence =>
    !/(?:не\s+(?:запускай|выполняй|проверяй)|без\s+валидации|do\s+not\s+run|skip\s+validation)/iu.test(sentence) &&
    /(?:\b(?:run|require)\s+|(?:запусти|выполни|требуется|обязательно)\s+)[\x60"«]?openspec\s+validate\b|(?:с\s+обязательной\s+валидацией|обязательн[а-яё]*\s+валидаци[а-яё]*)\s+openspec\b/iu.test(sentence));
  const { resources } = documentFormat === 'markdown' ? { resources: {} } :
    discoverSddWorkflows({ cwd: address ?? cwd, agentCfg: cfg, projectDirs: workspaces.filter((ws) => !ws.kind).map((ws) => ws.path) });
  const selected = readSddWorkflow(resources[stage], { documentationOnly: true });
  return { agent, approvalMode, workflow: {
    intent, approvalMode, ...(root ? { projectsRoot: true } : {}), ...(reference ? { reference } : {}),
    ...(storage ? { storage } : {}), sddStage: stage, documentAction: action, documentFormat,
    ...(validationRequested ? { openSpecValidationRequired: true } : {}),
    ...(document?.thenImplement ? { thenImplement: true, implementationApprovalMode: opts.approvalMode || cfg.approvalMode || 'default',
      ...(document.implementationApprovalRequired ? { implementationApprovalRequired: true } : {}) } : {}),
    ...(selected ? { resource: { kind: selected.kind, name: selected.name, file: selected.file } } : {}),
    ...(change ? { change } : {}), ...(address ? { changeDirectory: address } : {}),
  } };
}

export function writeSddDocument(session, file, content, workspace, previous) {
  if (!documentationOnly(session)) fail(403, 'Запись SDD доступна только в режиме документации');
  if (['analyse', 'review'].includes(session.workflow.documentAction)) fail(403, 'Для анализа и ревью документы доступны только на чтение');
  const configured = session.workflow.storage;
  const localFile = typeof file === 'string' && path.isAbsolute(file);
  if (localFile && !configured) fail(400, 'Абсолютный путь разрешён только в настроенном хранилище SDD');
  if (!localFile && session.workflow.projectsRoot && (!workspace || workspace.kind)) fail(400, 'Для записи укажите точный workspace из списка проектов');
  const cwd = localFile ? configured : session.workflow.projectsRoot ? workspace.path : session.cwd;
  if (localFile) {
    const rel = path.relative(cwd, file);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) fail(403, 'Файл вне хранилища SDD');
    file = rel.split(path.sep).join('/');
  }
  if (!localFile && session.workflow.projectsRoot) {
    const rel = path.relative(fs.realpathSync(session.cwd), fs.realpathSync(cwd));
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) fail(403, 'Проект вне исходной папки проектов');
  }
  const allowed = /^(?:docs\/|openspec\/changes\/[a-zA-Z0-9][a-zA-Z0-9_-]*\/)[\p{L}\p{M}\p{N} ._/-]+\.md$/iu;
  if (typeof file !== 'string' || !(localFile ? /^[\p{L}\p{M}\p{N} ._/-]+\.md$/iu.test(file) : allowed.test(file)) || file.split('/').some((part) => !part || part.startsWith('.') || /[ .]$/.test(part) || part.toLowerCase() === 'archive' || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    fail(400, 'Разрешены новые Markdown-файлы в docs/ или openspec/changes/<ID>/');
  }
  if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 262144) fail(400, 'Нужен непустой Markdown до 256 КиБ');
  if (session.workflow.changeDirectory && (path.resolve(cwd) !== path.resolve(session.workflow.changeDirectory) ||
      !file.startsWith('openspec/changes/' + session.workflow.change + '/'))) fail(403, 'Файл вне выбранного изменения OpenSpec');
  const parts = file.split('/');
  for (let i = 1; i < parts.length; i++) {
    const { abs } = resolveInside(cwd, parts.slice(0, i).join('/'));
    try { fs.mkdirSync(abs); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const stat = fs.lstatSync(abs);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail(409, 'Каталог документа должен быть обычной папкой');
    }
  }
  const { abs } = resolveInside(cwd, file);
  try {
    fs.writeFileSync(abs, content, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (fs.lstatSync(abs).isFile() && fs.readFileSync(abs, 'utf8') === content) return { path: file, duplicate: true };
    if (['continue', 'propose'].includes(session.workflow.sddStage)) fail(409, 'Артефакт уже существует. Подготовка нового артефакта сохраняет его содержимое.');
    const chosen = session.workflow.reference;
    const inChange = session.workflow.change && session.workflow.changeDirectory &&
      cwd === session.workflow.changeDirectory && file.startsWith(`openspec/changes/${session.workflow.change}/`);
    const explicitlySelected = inChange || chosen && (session.workflow.projectsRoot && !localFile
      ? chosen === `${workspace.name}/${file}` || (path.isAbsolute(chosen) && path.resolve(chosen) === abs)
      : chosen === file || (path.isAbsolute(chosen) && path.resolve(chosen) === abs));
    if (explicitlySelected && fs.lstatSync(abs).isFile()) {
      if (typeof previous !== 'string' || fs.readFileSync(abs, 'utf8') !== previous) fail(409, 'Существующий SDD изменился. Передайте его текущий текст в previous');
      writeAtomic(abs, content, false, true);
      return { path: file, updated: true };
    }
    fail(409, 'Для изменения существующего SDD явно укажите его путь при запуске');
  }
  return { path: file };
}
