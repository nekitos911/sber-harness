import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './store.js';
import { resolveInside } from './fs.js';
import { expandHome } from './config.js';
import { analystRequest } from './sdd-document-intent.js';
import { leadingTaskLink } from './task-intent.js';
import { parseSpecPrUrl } from './integrations/pr.js';
import { discoverSddWorkflows, readSddWorkflow } from './sdd-workflows.js';
import { continuationTail, remainingWorkRequest } from './work-resume.js';
import { batchAssignment, readOnlyInstruction } from './project-batch.js';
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
    update: 'Сверь существующую документацию с кодом. Проследи затронутые требования от specs до design и tasks. Сохрани остальные требования и подробности. В write_sdd_document передай полный новый текст в content и исходный текст в previous.',
  }[action];
  const handoff = workflow.thenImplement && 'Перед переходом к коду заверши проверку комплекта и обязательные согласования. Реализацией управляет следующий этап Harness.';
  return [`[harness] ${instructions[workflow.intent]}`, stage, handoff, workflow.reference && `Указанный пользователем SDD: ${workflow.reference}`,
    workflow.changeDirectory && `Проект документации: ${workflow.changeDirectory}`,
    workflow.storage && (!workflow.changeDirectory || workflow.changeDirectory === workflow.storage) && `Настроенное хранилище SDD: ${workflow.storage}. Указывай абсолютный путь при записи туда.`].filter(Boolean).join('\n');
}

function sddProse(text) {
  // Keep inline code and quoted paths. Only a matching fence can end a block.
  let fence;
  return outsideClipboard(text ?? '').split(/\r?\n/).filter(line => {
    const marker = /^[ \t]*(\x60{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !line.slice(marker[0].length).trim()) fence = null;
      return false;
    }
    if (marker) fence = marker[1];
    return !marker && !/^[ \t]*>/.test(line);
  }).join('\n');
}

// Only an explicit implementation request can turn a link into a pinned source.
// Quoted examples, attachments and tool output do not confer this authority.
export function specPrRequest(text) {
  if (typeof text !== 'string' || !/https?:\/\//i.test(text)) return null;
  const prose = sddProse(text).replace(attachmentBlock, '').replace(/«[^»]*»|“[^”]*”|"[^"]*"|\x60[^\x60\n]+\x60/gu, ' ').trim();
  const addresses = new Set();
  const request = prose.replace(/https?:\/\/[^\s<>()"\x60\]]+/giu, link => {
    const url = link.replace(/[.,;:!]+$/, '');
    if (parseSpecPrUrl(url)) addresses.add(url);
    return ' ';
  });
  if (!addresses.size) return null;
  if (request.includes('?') || readOnlyInstruction(request) ||
      /(?:^|\s)(?:не\s+(?:меняй|исправляй|поправляй|реализуй|вноси)|без\s+изменений|do not|don't)(?=\s|$)/iu.test(request) ||
      !/(?:^|[^\p{L}\d_])(?:SDD|OpenSpec|spec(?:ification)?s?|спек(?:а|и|у|е|ой)|спецификаци[яиюей])(?=$|[^\p{L}\d_])/iu.test(request) ||
      !/(?:^|[\s,;:])(?:реализуй|поправь|исправь|доработай|приведи\s+в\s+соответствие|внеси\s+(?:правки|изменения)|адаптируй|обнови\s+код|(?:надо|нужно|требуется)\s+(?:по\s+ней\s+)?(?:поправить|исправить|доработать|реализовать)|implement|fix|adapt|update\s+(?:the\s+)?code)(?=$|[\s,;.!:])/iu.test(request)) return null;
  if (addresses.size !== 1) fail(409, 'Укажите один PR с изменённой спецификацией.');
  return [...addresses][0];
}

export function sddAddresses(text) {
  const clean = sddProse(text);
  const token = /(?<=^|[\s([{])(?:\[[^\]\r\n]+\]\((?:<([^>\r\n]+)>|([^\s<>)]+))\)|\x60([^\x60\r\n]+)\x60|"([^"\r\n]+)"|\u00ab([^\u00bb\r\n]+)\u00bb|<([^>\r\n]+)>|([^\s)\]>"\x60\u00ab\u00bb]+))/gm;
  const files = new Set();
  const directories = new Set();
  // Anchor at the candidate instead of rescanning every earlier word in the request.
  const label = /(?<=(?:^|[^\p{L}\p{N}_])SDD(?:[ \t]*:[ \t]*|[ \t]+))/iuy;
  const change = /(?:^|\/)openspec\/changes\/(?!archive(?:\/|$))[a-z0-9][a-z0-9_-]*(?=\/|$)/i;
  let listedEnd = -1;
  for (const match of clean.matchAll(token)) {
    const raw = match.slice(1, -1).find(Boolean) ?? match.at(-1)?.replace(/[.,;:!?]+$/, '') ?? '';
    const inline = /^SDD:(?=\S)/i.test(raw);
    const value = inline ? raw.slice(4) : raw;
    const url = /^https?:\/\//i.test(value);
    const address = url ? value : value.replaceAll('\\', '/');
    const pathname = url ? URL.parse(address)?.pathname ?? '' : address;
    label.lastIndex = match.index;
    const labeled = inline || label.test(clean) ||
      listedEnd >= 0 && /^[ \t]*,[ \t]*$/u.test(clean.slice(listedEnd, match.index));
    if (labeled && (url || /\.(?:md|txt)$/i.test(pathname))) {
      files.add(address);
      listedEnd = match.index + match[0].replace(/,$/, '').length;
    } else if (change.test(pathname) && /\.md$/i.test(pathname)) {
      files.add(address);
    }
    if (!url && change.test(pathname.replace(/\/$/, '')) &&
      /(?:^|\/)openspec\/changes\/[a-z0-9][a-z0-9_-]*\/?$/i.test(pathname)) directories.add(address.replace(/\/$/, ''));
  }
  return { files: [...files], directories: [...directories] };
}

function textIntent(text) {
  const clean = text.trim().replace(/^пожалуйста[,\s]+/iu, '');
  if (!clean || clean.startsWith('/') || /\?$/.test(clean)) return null;
  const explicit = /^(?:fix|implement|add|rename|исправь|почини|добавь|реализуй|сделай|переименуй)(?=\s)/iu.test(clean);
  const linkAsTarget = /^\S+\s+(?:задачу\s+)?(?:по\s+ссылке\s+)?(?:\[[^\]]+\]\()?<?https?:/iu.test(clean);
  if (explicit && !linkAsTarget && !/^(?:сделай|реализуй)\s+(?:анализ|ревью|обзор|SDD)(?=\s|$)/iu.test(clean)) return /(?:according to|from|по|согласно)\s+(?:существующему\s+)?SDD\b/iu.test(clean) ? 'implement-sdd' : 'implement-description';
  return null;
}

function conditionalSddImplementation(text) {
  const clean = outsideClipboard(text).replace(/\r\n/g, '\n').replace(attachmentBlock, '').trim()
    .replace(/^(?:пожалуйста|please)[,\s]+/iu, '');
  if (!/^\p{L}/u.test(clean)) return null;
  const prose = clean.replace(/(^|\n)[ \t]*(?:\x60{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:\x60{3,}|~{3,})[^\n]*(?=\n|$)|$)/gu, '$1')
    .replace(/^[ \t]*>.*$/gmu, '')
    .replace(/«[^»]*»|“[^”]*”|"[^"]*"|\x60[^\x60\n]+\x60/gu, ' ');
  const clauseBoundary = /(?:[.!?;](?=\s|$)|\n|(?:,\s*|\s+)(?:и|затем|потом|and|then)\s+(?=(?:доработай|исправь|поправь|внеси|fix|implement)(?=$|\s)))/iu;
  const clauses = prose.split(clauseBoundary);
  const lead = clauses.shift().trim();
  if (!/^(?:по\s+[\p{L}\p{N}_-]+[, ]+)?(?:проверь|сверь|review|check)(?=\s)/iu.test(lead)) return null;
  if (!/(?:\baccording to|(?:^|\s)(?:по|согласно))(?:\s+[^;!?]*?\s+(?:и|and))?\s+SDD(?=$|[\s:])/iu.test(lead)) return null;
  if (/(?:^|\s)(?:только\s+чтение|без\s+правок|не\s+(?:меняй|исправляй|дорабатывай|вноси)|read[- ]only|do not (?:edit|fix|change))(?=$|[\s,.!?])/iu.test(prose)) return null;
  if (/^(?:по\s+[\p{L}\p{N}_-]+[, ]+)?(?:проверь|сверь|review|check)\s+(?:sdd|markdown|документ\p{L}*|отч[её]т\p{L}*|спецификаци\p{L}*)(?=$|\s)/iu.test(lead)) return null;
  if (!clauses.some(clause => {
    const edit = clause.trim();
    return /^(?:доработай|исправь|поправь|внеси\s+(?:правки|исправления)|fix|implement)(?=$|\s)/iu.test(edit) &&
      !/\?/.test(edit) &&
      !/\s(?:отч[её]т\p{L}*|документ\p{L}*|SDD|Markdown|спецификаци\p{L}*|analysis|report|documentation)(?=$|\s)/iu.test(edit);
  }) || /\?(?=\s|$)/u.test(prose)) return null;
  const name = /(?:^|\s)SDD\s+((?!(?:from|at|archive)(?=$|\s))[a-z0-9][a-z0-9_-]*)(?=$|\s)/iu.exec(lead);
  const qualifier = /(?:^|\s)SDD\s+(?:[a-z0-9][a-z0-9_-]*[\s,]+)?(?:из|from|на|at|в|in)(?=$|[\s:])/iu;
  const literalLead = clean.split(clauseBoundary, 1)[0].trim();
  const qualified = qualifier.test(lead) || qualifier.test(literalLead);
  // The intent recognizer strips quoted prose. Authorizing an object requires an intact literal reference.
  const external = qualified && literalLead === lead && externalSddReference(prose, lead);
  return { ...(name ? { change: name[1] } : {}), ...(qualified ? { external: true } : {}),
    ...(external ? { repository: external.repository, commitPrefix: external.commitPrefix } : {}) };
}

function externalSddReference(prose, lead) {
  // A repository or change named "project-sdd" is part of the address.
  if ([...prose.matchAll(/(?<![\w.-])SDD(?![\w-])/giu)].length !== 1) return null;
  const match = /(?:^|\s)SDD\s+([a-z0-9][a-z0-9_-]{0,79})\s+(?:из|from)\s+([a-z0-9][a-z0-9._-]{0,99})\s+(?:на|at)\s+([0-9a-f]{7,64})$/iu.exec(lead);
  if (!match || match[1].toLowerCase() === 'archive' || match[2].includes('..') || match[2].endsWith('.')) return null;
  return { repository: match[2], commitPrefix: match[3].toLowerCase() };
}

export function originalExternalSdd(text) {
  return typeof text === 'string' ? conditionalSddImplementation(text) : null;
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
  return /^(?:подскажи(?:те)?[,\s]+)?(?:что|где|почему|зачем|кто|когда|сколько|како[йея]|как|what|where|why|who|when|which|how)(?=\s|['’]s\s)/iu.test(clean)
    || /^(?:объясни|расскажи|explain|can you explain|could you explain)(?=\s)/iu.test(clean);
}

export function executionChoice(_text, { preference = 'adaptive', approvalMode, simple, investigating, batch, workspaceCount = 0, targetCount = 0, mayAssess = true }) {
  const result = (executionMode, reason, assessmentPending = false) => ({ executionMode, reason, preference, assessmentPending });
  if (preference === 'plan' || approvalMode === 'plan') return result('plan', 'Планирование на чтение. Запись требует перехода к исполнению');
  if (simple && preference === 'adaptive' && !investigating) {
    return result('solo', 'Начинаем с ответа в текущем чате', mayAssess);
  }
  if (investigating) return result('solo', 'Исследование выполняется на чтение');
  if (preference === 'solo') return result('solo', 'Выбран один исполнитель. Узлы выполняются последовательно');
  if (batch && preference === 'adaptive') return { ...result('team', 'В общем запросе несколько работ. Проекты и зависимости войдут в единый план.'), batch };
  if (workspaceCount > 1) return result('team', 'Для работы явно выбраны несколько проектов');
  if (preference === 'team' || targetCount > 1) {
    return result('team', 'Координатор распределяет независимые направления по узлам');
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
  if (batchAssignment(clean, [])) return 'complex';
  const action = /^(?:исправь|почини|добавь|реализуй|сделай|обнови|доработай|выполни|посмотри|разберись|нужно|требуется|implement|fix|add|update)(?=$|[\s,.:!])/iu;
  if (!action.test(request) || /\?$/u.test(request)) return null;
  const dependencies = /(?:^|[^\p{L}])(?:dependencies|compatibility|contracts?|multiple (?:repositories|services)|зависимост[ьи]|совместимост[ьи]|смежн\p{L}*|контракт\p{L}*|нескольк\p{L}*\s+(?:репозитор\p{L}*|сервис\p{L}*))(?=$|[^\p{L}])/iu;
  const constraints = /(?:^|[^\p{L}])(?:сохрани|не\s+меняй|учти|preserve)(?=$|[^\p{L}])/iu;
  const validation = /(?:^|[^\p{L}])(?:проверь|протестируй|verify)(?=$|[^\p{L}])/iu;
  if (crossRepo || dependencies.test(request) || constraints.test(request) && validation.test(request)) return 'complex';
  return null;
}

export function investigationRequest(text) {
  const lead = outsideClipboard(text).replace(/\r\n/g, '\n').replace(attachmentBlock, '').trim().replace(/^пожалуйста[,\s]+/iu, '');
  if (/^(?:составь|подготовь|напиши)\s+(?:тест[- ]кейсы|чек[- ]лист|тест[- ]план)(?=\s)/iu.test(lead) &&
      readOnlyInstruction(lead.split(/[.!?;\n]/u, 1)[0])) return true;
  if (/[\r\n]/u.test(lead)) return false;
  if (!/^(?:investigate why|check whether|research why|compare|find where|найди[,\s]+где|проверь[,\s]+какие|сравни|разберись[,\s]+почему|проверь[,\s]+соответствует\s+ли)(?=\s)/iu.test(lead)) return false;
  // A pair of operation names in the object of "compare" is not a second instruction.
  const instructions = lead.replace(/^compare\s+(?:add|update|delete|create|read)\s+and\s+(?:add|update)\b/iu, '');
  return !/(?:[,;.!]\s*|\s+(?:и|затем|потом|and|then)\s+)(?:исправь|почини|поправь|внеси|реализуй|обнови|добавь|fix|implement|change|update|add)(?=\s|$)/iu.test(instructions);
}

export function investigationTaskContext(task) {
  if (!task) return '';
  const sources = (task.documentSources ?? []).slice(0, 12).map(({ kind, path, status }) =>
    `${kind}: ${path} (${status ?? 'статус неизвестен'})`);
  return ['Сохранённая задача для проверки:', task.title, task.description, task.externalUrl, ...sources]
    .filter(Boolean).join('\n');
}

// Only a standalone user request in an existing investigation. Quoted material
// cannot supply an instruction, and a later clause can veto an apparent edit.
export function investigationFollowup(text) {
  if (typeof text !== 'string') return null;
  // Preserve word boundaries when removing a clipboard reference.
  const prose = sddProse(text.replaceAll('[[', ' [[')).replace(attachmentBlock, '')
    .replace(/«[^«»]*»|“[^“”]*”|„[^„“]*“|"[^"]*"|\x60[^\x60\n]+\x60/gu, '…')
    .replace(/[ \t]+/g, ' ').trim().toLowerCase().replaceAll('ё', 'е');
  if (!prose || /^(?:[\/!$#>]|(?:пример|цитата|example|quote)(?=[:\s]))/u.test(prose) ||
      /(?:^|[\s,;])(?:это (?:\p{L}+ ){0,2}(?:пример|цитата)|this is (?:a quote|an example))(?=$|[\s.!,:])/u.test(prose)) return null;

  const clauses = prose.split(/[,;\n]|[.!](?=\s|$)| (?:и|а|но|затем|and|but|then) /u)
    .map(part => part.trim().replace(/^(?:(?:пожалуйста|да|ок(?:ей)?|теперь|please|yes|ok(?:ay)?|now)(?: |$))+/u, ''))
    .filter(Boolean);
  if (!clauses.length) return null;

  // A chat result is work too, but does not request file access.
  function action(part) {
    if (/^(?:(?:только|only) )?(?:объясни|поясни|расскажи|explain)(?= |$)/u.test(part) ||
        /^(?:только|сделай|подготовь|дай|напиши) (?:\p{L}+ ){0,2}(?:выводы|отчет|список|анализ|ревью|обзор|план|объяснение|пример|резюме)(?= |$)/u.test(part) ||
        /(?:^| )(?:в (?:чате|ответе)|in (?:the )?chat)(?= |$)/u.test(part)) return 'read';
    if (/^(?:сделай|примени|выполни|реализуй|обнови|измени|доработай|внеси)(?: (?:это|так|все|правки|исправления|изменения))?$/u.test(part)) return 'ask';
    if (/^(?:исправь|поправь|почини|fix)$/u.test(part)) return 'edit';
    if (/^(?:сделай|реализуй|implement) …$/u.test(part)) return null;
    const request = part.replace(/^(?:поправь|обнови|измени|поменяй|доработай|внеси (?:правки|исправления|изменения) в) /u, 'исправь ');
    if (!textIntent(request)) return null;
    // "Сделай" alone identifies work, not the object to change.
    if (part.startsWith('сделай ') && !/ (?:код[еа]?|файлы?|задачу|тесты?|\S+\.\w+)(?= |$)| (?:правки|изменения|исправления) в /u.test(part)) return 'ask';
    return 'edit';
  }

  const first = action(clauses[0]);
  if (/\?(?=\s|$)/u.test(prose)) return first === 'read' ? 'read' : null;
  // An unrelated constraint such as "не меняй API" is not a blanket veto.
  const restricted = clauses.some(part => {
    if (readOnlyInstruction(part) ||
        /(?:^| )(?:без (?:правок|изменений)|только (?:объясни|объяснение|поясни|в чате)|не вноси (?:правок|изменений)|(?:do not|don't) (?:edit|modify|change))(?=$| )/u.test(part)) return true;
    const ban = /(?:^| )не (?:(?:из)?меняй|исправляй|поправляй|правь|трогай)(?: (.+))?$/u.exec(part);
    return ban && (!ban[1] || /(?:^| )(?:код|файлы|ничего|…)(?: |$)/u.test(part) || clauses[0].includes(ban[1]));
  });
  if (restricted) return clauses.some(part => action(part) === 'edit') ? 'ask' : 'read';
  return first;
}

export function authorizesInvestigationEdit(text) {
  return investigationFollowup(text) === 'edit';
}

export function documentHandoffRequirements(text, document) {
  const validationRequested = text.split(/[\n.!?;]/u).some(sentence =>
    !/(?:не\s+(?:запускай|выполняй|проверяй)|без\s+валидации|do\s+not\s+run|skip\s+validation)/iu.test(sentence) &&
    /(?:\b(?:run|require)\s+|(?:запусти|выполни|требуется|обязательно)\s+)[\x60"«]?openspec\s+validate\b|(?:с\s+обязательной\s+валидацией|обязательн[а-яё]*\s+валидаци[а-яё]*)\s+openspec\b/iu.test(sentence));
  return {
    ...(document?.thenImplement ? { thenImplement: true } : {}),
    ...(document?.implementationApprovalRequired ? { implementationApprovalRequired: true } : {}),
    ...(validationRequested ? { openSpecValidationRequired: true } : {}),
  };
}

// A qualified path must match even when a namesake already exists elsewhere.
export function changeProjectFilter(text, change, cwd) {
  if (!change) return null;
  const { files, directories } = sddAddresses(text);
  const prefixes = [...files, ...directories].filter(file => !/^https?:/i.test(file))
    .map(file => /^(.+)\/openspec\/changes\/([^/]+)(?:\/|$)/iu.exec(file))
    .filter(match => match?.[2] === change && match[1] !== '.').map(match => match[1]);
  return prefixes.length ? dir => prefixes.every(prefix =>
    !path.relative(dir, path.resolve(cwd, prefix)) || prefix === path.basename(dir)) : null;
}

export function prepareTextWorkflow({ config, opts, text, cwd, root, workspaces }) {
  if (remainingWorkRequest(text) || investigationRequest(text)) return null;
  const link = leadingTaskLink(text, config.integrations?.tasks?.urlTemplate);
  const directive = link ? [link.tail, opts.notes].filter(Boolean).join('\n\n').replace(/^[\s.!…,;:—-]+/u, '') : text;
  const document = analystRequest(directive);
  const specPr = !document && specPrRequest(text);
  const automaticSdd = document ? null : specPr ? { specPr } : conditionalSddImplementation(text);
  const intent = document ? 'draft-sdd' : automaticSdd ? 'implement-sdd' : textIntent(text);
  const agent = opts.agent ?? config.defaultAgent;
  const cfg = config.agents[agent];
  if (!intent || !cwd || !cfg || cfg.enabled === false || !['gigacode', 'mock'].includes(cfg.launcher)) return null;
  if (intent !== 'draft-sdd') {
    if (cfg.launcher !== 'gigacode') return null;
    const { files: sources, directories } = sddAddresses(text);
    const files = sources.filter(file => file !== specPr);
    return { workflow: { intent: files.length && intent === 'implement-description' ? 'implement-sdd' : intent, harness: true,
      ...(automaticSdd ? { automaticSdd } : {}),
      ...(files.length ? { requiredSources: files } : {}), ...(files.length === 1 && { requiredSource: files[0] }),
      ...(directories.length ? { requiredChangePaths: directories } : {}) },
    agent, approvalMode: opts.approvalMode };
  }

  const approvalMode = opts.approvalMode === 'plan' || (!opts.approvalMode && cfg.approvalMode === 'plan') ? 'plan' : 'default';
  if (cfg.approvalModes?.length && !cfg.approvalModes.includes(approvalMode)) fail(409, 'У агента нет ограниченного режима подтверждения');
  const storage = cfg.sddStorage && path.resolve(cwd, expandHome(cfg.sddStorage));
  if (storage && !fs.statSync(storage, { throwIfNoEntry: false })?.isDirectory()) fail(409, 'Настроенная папка SDD недоступна');
  const stage = document?.stage ?? 'explore';
  const targetsChange = stage === 'update' || stage === 'continue';
  const change = document?.changeId;
  const dirs = [...new Set([storage, ...(root ? workspaces.filter(ws => !ws.kind).map(ws => ws.path) : [cwd])].filter(Boolean))];
  const pointed = changeProjectFilter(directive, change, cwd);
  const candidates = change ? dirs.filter(dir => (!pointed || pointed(dir)) && (pointed && stage === 'propose' ||
    fs.statSync(path.join(dir, 'openspec', 'changes', change), { throwIfNoEntry: false })?.isDirectory())) : [];
  const normalized = directive.replaceAll('\\', '/');
  const address = candidates.length === 1 ? candidates[0] : null;
  if (change && (targetsChange || pointed && stage === 'propose') && !address) fail(409, candidates.length > 1 || pointed
    ? 'Укажите репозиторий и путь к нужному изменению OpenSpec.'
    : 'Укажите существующее изменение OpenSpec в проектах или хранилище SDD.');
  const action = document.action;
  const paths = normalized.matchAll(/(?:^|\s)(?:[\x60"«]((?:[\p{L}\p{N}_.-]+\/)?docs\/[\p{L}\p{N}_./ -]+\.md)[\x60"»]|((?:[\p{L}\p{N}_.-]+\/)?docs\/[\p{L}\p{N}_./-]+\.md))(?=[\s.,;]|$)/giu);
  const plainRequest = /(?:обычн[а-яё]*\s+markdown|в\s+формате\s+markdown|standard markdown|plain markdown|^\s*(?:создай|напиши|подготовь|обнови|проверь|create|draft|update|review)\s+markdown\b)/iu.test(directive);
  const targets = [];
  for (const match of paths) {
    const prefix = normalized.slice(0, match.index);
    if (/(?:^|\s)(?:в|сохрани\s+как|into|to|as)$/iu.test(prefix) ||
        (action !== 'create' && !/(?:^|\s)(?:по|из|согласно|from|using)$/iu.test(prefix))) targets.push(match[1] ?? match[2]);
  }
  if (new Set(targets).size > 1 && !change) fail(409, 'Укажите один целевой документ или существующее изменение OpenSpec.');
  const reference = targets[0];
  const documentFormat = action === 'analyse' ? 'research' : !change && (plainRequest || reference) ? 'markdown' : 'openspec';
  const project = documentFormat === 'markdown' && /^([^/]+)\/docs\//u.exec(reference)?.[1];
  if (!root && project && project !== '.' && project !== path.basename(cwd)) fail(409, 'Укажите документ текущего проекта.');
  const { resources } = documentFormat === 'markdown' ? { resources: {} } :
    discoverSddWorkflows({ cwd: address ?? cwd, agentCfg: cfg, projectDirs: workspaces.filter((ws) => !ws.kind).map((ws) => ws.path) });
  const selected = readSddWorkflow(resources[stage], { documentationOnly: true });
  return { agent, approvalMode, workflow: {
    intent, approvalMode, ...(root ? { projectsRoot: true } : {}), ...(reference ? { reference } : {}),
    ...(storage ? { storage } : {}), sddStage: stage, documentAction: action, documentFormat,
    ...documentHandoffRequirements(directive, document),
    ...(document?.thenImplement ? { implementationApprovalMode: opts.approvalMode || cfg.approvalMode || 'default' } : {}),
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
