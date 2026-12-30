// Only the workflow may supply the literal PR address from the user's request.
// Neither an agent argument nor a title/description is a revision or a grant.
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { redactHistory } from '../acp-recovery.js';
import { externalGit, localGit } from '../external-sdd.js';
import { hostedRemote } from '../git.js';
import { canReadThroughMcp } from '../launchers.js';
import { serverDefs } from '../mcp-client.js';
import { canCallTool } from '../orchestration-policy.js';
import { samePath } from '../workspace-paths.js';
import { parseSpecPrUrl, readPullRequest, turnPullOrigin } from './pr.js';

export { parseSpecPrUrl };

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

async function matchesOrigin(git, url, target) {
  const remote = (await git('remote', 'get-url', '--all', 'origin')).toString().trim();
  if (/[\s\\?#%]/.test(remote)) return false;
  const origin = turnPullOrigin(remote);
  const repo = hostedRemote(remote);
  return same(origin?.hostname, url.hostname) && same(repo?.project, target.project) && same(repo?.repository, target.repository) &&
    (origin.origin ? origin.origin === url.origin : url.protocol === 'https:' && !url.port);
}

async function sourceProject(projects, url, target) {
  const candidates = projects.filter(ws => !ws.kind && ws.isGit && ws.id && ws.name && typeof ws.path === 'string');
  const matches = [];
  for (const ws of candidates) {
    if (!path.isAbsolute(ws.path) || /^[\\/]{2}/.test(ws.path)) continue;
    try {
      if (samePath(await realpath(ws.path), ws.path) && await matchesOrigin(localGit(ws.path), url, target)) matches.push(ws);
    } catch { /* Missing checkout or no hosted origin. */ }
  }
  if (matches.length !== 1 || candidates.filter(ws => same(ws.name, matches[0].name)).length !== 1) {
    fail(409, 'Нужен один зарегистрированный Git-проект с точным origin из ссылки PR и уникальным именем');
  }
  return matches[0];
}

function headCommit(head, target) {
  const repos = [head?.repository, head?.repo].filter(repo => repo != null);
  const projects = [head?.project, ...repos.map(repo => repo.project)].filter(project => project != null);
  if (projects.some(project => !same(project.key ?? project, target.project)) ||
      repos.some(repo => !same(repo.slug ?? repo.name ?? repo, target.repository) ||
        repo.full_name && !same(repo.full_name, target.project + '/' + target.repository))) {
    fail(409, 'Репозиторий исходной ветки PR отличается от проекта по ссылке');
  }
  const ids = [head?.sha, head?.commit?.sha, head?.commit?.id, head?.commit?.hash, head?.commit_id]
    .filter(id => id != null).map(id => typeof id === 'string' ? id.toLowerCase() : '');
  const commit = ids.find(id => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id));
  if (!commit || /^0+$/.test(commit) || ids.some(id => id !== commit && !(id.length >= 7 && id.length < 40 && commit.startsWith(id)))) {
    fail(409, 'Сервис не подтвердил точный полный SHA исходного коммита PR');
  }
  return commit;
}

// A PR may change one of many packages in a specifications repository.
// Compare the two observed commits without checking out or fetching a branch.
async function changedPackages(git, pull, commit, target) {
  const baseCommit = headCommit(pull.base, target);
  const ancestor = (await git('merge-base', '--all', baseCommit, commit)).toString().trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ancestor)) fail(409, 'Не удалось однозначно определить общую базу PR.');
  const listing = await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z',
    '--diff-filter=AMT', ancestor, commit, '--', ':(icase,glob)**/*.md', ':(icase,glob)**/*.txt');
  const changes = new Set();
  const documents = [];
  for (const file of listing.toString().split('\0')) {
    const name = /^openspec\/changes\/([a-z0-9][a-z0-9_-]{0,79})\/.+\.md$/iu.exec(file)?.[1];
    if (name && name.toLowerCase() !== 'archive') changes.add(name);
    else if (file && !/^openspec\/changes\//i.test(file)) documents.push(file);
  }
  if (!changes.size && !documents.length) fail(409, 'В PR не найдены изменения документов. Сверьте путь и ревизию.');
  if (changes.size > 48) fail(409, 'В PR много изменений OpenSpec. Уточните источник для этой задачи.');
  return { baseCommit, changes: [...changes], ...(!changes.size && { documents }) };
}

export async function resolveSpecPr({ config, mcp, actor, projects, address, expected, authorize, inventory = false }) {
  const cfg = config.integrations?.pr;
  const target = parseSpecPrUrl(address, cfg);
  if (!target || !cfg?.server || typeof mcp?.callReadTool !== 'function') fail(403, 'Нет разрешённого чтения по этой ссылке PR');
  const server = cfg.server;
  const stamp = JSON.stringify([cfg, serverDefs(config)[server]]);
  let workspace;
  const check = () => {
    authorize?.();
    const definitions = serverDefs(config);
    if (!canCallTool('workflow_read_source', actor) || cfg.scopedRead !== true || cfg.tool === 'git_get_pull_request' ||
        (cfg.getTool && cfg.getTool !== 'git_get_pull_request') ||
        stamp !== JSON.stringify([config.integrations?.pr, definitions[server]]) ||
        !canReadThroughMcp(config, actor, server, { definitions }) ||
        (workspace && !canReadThroughMcp(config, { ...actor, cwd: workspace.path }, server, { definitions }))) {
      fail(403, 'Чтение PR не разрешено для этой сессии');
    }
  };
  check();
  const url = new URL(address);
  workspace = await sourceProject(projects, url, target);
  const binding = { address, ...target, workspaceId: workspace.id, repositoryName: workspace.name };
  if (expected && Object.keys(binding).some(key => binding[key] !== expected[key])) fail(409, 'Привязка PR изменилась');
  const { git } = await externalGit(workspace);
  check();
  const pull = await readPullRequest({ config, mcp, ...target, address, exactOnly: true, includeHead: true, authorize: check })
    .catch(() => { check(); fail(409, 'Сервис не подтвердил точный PR по ссылке'); });
  check();
  const commit = headCommit(pull.head, target);
  if (expected && expected.commit !== commit) fail(409, 'SHA исходного коммита PR изменился. Повторите подготовку SDD.');
  if (!await matchesOrigin(git, url, target)) fail(409, 'Изменился origin проекта PR');
  const candidates = await git('rev-parse', '--disambiguate=' + commit);
  if (candidates.toString().trim() !== commit || (await git('cat-file', '-t', commit)).toString().trim() !== 'commit') {
    fail(409, 'В зарегистрированном проекте нет точного локального коммита PR ' + commit);
  }
  const files = inventory || expected?.baseCommit ? await changedPackages(git, pull, commit, target) : {};
  if (expected?.baseCommit && expected.baseCommit !== files.baseCommit) fail(409, 'Целевая ревизия PR изменилась. Сверьте комплект заново.');
  check();
  return { ...binding, commit, ...files, title: typeof pull.title === 'string' ? redactHistory(pull.title).slice(0, 1000) : null, state: pull.state };
}
