import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './store.js';
import { resolveInside } from './fs.js';
import { expandHome } from './config.js';
import { selectSddDocumentIntent } from './sdd-document-intent.js';
import { discoverSddWorkflows, readSddWorkflow } from './sdd-workflows.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

export const documentationOnly = (session) => session?.workflow?.intent === 'draft-sdd';

export function workflowContext(workflow) {
  if (!workflow || workflow.native) return '';
  const instructions = {
    'implement-sdd': 'Реализуй задачу по указанному существующему SDD. Прочитай этот документ и сохрани его ограничения. Если источник недоступен или неоднозначен, уточни его до правок. Не выбирай другую спецификацию и не запускай её подготовку.',
    'implement-description': 'Реализуй задачу непосредственно по описанию и ограничениям пользователя. SDD не требуется. Отсутствие SDD не является заданием на создание документа или причиной остановки.',
    'draft-sdd': 'По исходному коду подготовь SDD. Собери факты, отдельно укажи предположения и открытые вопросы. Результат — только документация. Сохраняй Markdown-файлы через write_sdd_document. Не реализуй изменения, не запускай apply, archive, sync, проверки реализации, коммиты, push или PR.',
  };
  const documentStage = {
    continue: 'Прочитай текущие артефакты и правила change. Создай только следующий недостающий артефакт. Если всё уже готово, сообщи об этом без записей.',
    propose: 'Подготовь комплект артефактов нового изменения. Существующие изменения сохрани.',
    update: 'Обнови выбранные артефакты существующего изменения по новой информации.',
  }[workflow.sddStage];
  return [`[harness] ${instructions[workflow.intent]}`, documentStage, workflow.reference && `Указанный пользователем SDD: ${workflow.reference}`, workflow.storage && `Настроенное хранилище SDD: ${workflow.storage}. Указывай абсолютный путь при записи туда.`].filter(Boolean).join('\n');
}

function textIntent(text) {
  const clean = text.trim().replace(/^пожалуйста[,\s]+/iu, '');
  if (!clean || clean.startsWith('/') || /\?$/.test(clean)) return null;
  const directive = clean.replace(/^по\s+(?:существующему\s+)?коду[,\s]+/iu, '');
  const docs = /^(?:напиши|опиши|составь|подготовь|сгенерируй|обнови|сделай)\s+(?:по\s+коду\s+)?(?:только\s+)?SDD\b/iu.test(directive)
    || /^опиши\s+[^.!?\n]+?\s+в\s+(?:формате\s+)?SDD\b/iu.test(directive);
  if (docs && !/(?:^|[.!?]\s+|\n\s*|\s+и\s+)реализуй(?=\s)/iu.test(clean)) return 'draft-sdd';
  const explicit = /^(?:исправь|почини|добавь|реализуй|сделай|переименуй)(?=\s)/iu.test(clean);
  const linkAsTarget = /^\S+\s+(?:задачу\s+)?(?:по\s+ссылке\s+)?(?:\[[^\]]+\]\()?<?https?:/iu.test(clean);
  if (explicit && !linkAsTarget && !/^(?:сделай|реализуй)\s+(?:анализ|ревью|обзор|SDD)(?=\s|$)/iu.test(clean)) return /(?:по|согласно)\s+(?:существующему\s+)?SDD\b/iu.test(clean) ? 'implement-sdd' : 'implement-description';
  return null;
}

export function prepareTextWorkflow({ config, opts, text, cwd, root, workspaces }) {
  const document = selectSddDocumentIntent(text);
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
  const change = targetsChange ? document?.changeId : undefined;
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
  if ((stage === 'continue' || targetsChange && change) && !address) fail(409, candidates.length > 1
    ? 'Укажите репозиторий и путь к нужному изменению OpenSpec.'
    : 'Укажите существующее изменение OpenSpec в проектах или хранилище SDD.');
  const { resources } = discoverSddWorkflows({ cwd: address ?? cwd, agentCfg: cfg, projectDirs: workspaces.filter((ws) => !ws.kind).map((ws) => ws.path) });
  const selected = readSddWorkflow(resources[stage], { documentationOnly: true });
  const reference = /(?:^|\s)[`"«]?((?:[\w.-]+\/)?docs\/[\w./-]+\.md)(?=[`"»\s.,;]|$)/i.exec(text)?.[1];
  return { agent, approvalMode, workflow: {
    intent, approvalMode, ...(root ? { projectsRoot: true } : {}), ...(reference ? { reference } : {}),
    ...(storage ? { storage } : {}), sddStage: stage,
    ...(selected ? { resource: { kind: selected.kind, name: selected.name, file: selected.file } } : { missingResource: stage }),
    ...(address ? { change, changeDirectory: address } : {}),
  } };
}

export function writeSddDocument(session, file, content, workspace, previous) {
  if (!documentationOnly(session)) fail(403, 'Запись SDD доступна только в режиме документации');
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
