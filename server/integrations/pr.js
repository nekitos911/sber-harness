/**
 * ============================================================================================
 *  INTEGRATION SEAM: branch -> pull request in the code host (sourcecontrol)
 * ============================================================================================
 *
 *  Contract:
 *    createPullRequest({ config, mcp, cwd, branch, base, title, body, repo, project, repository })
 *      -> Promise<{ url: string, existing: boolean }>
 *      branch   current branch of cwd (already pushed by the user via "Push"); base: target branch
 *      project, repository: last two path segments of `git remote get-url origin` (git.remoteInfo); repo = "project/repository"
 *    Throws status 501 when integrations.pr.enabled is not true, 400 when title/body exceed integrations.pr.limits.
 *    prStatus({ config, mcp, branch, base?, project, repository, repo }) -> { pr: { index, title, state, url, mergeable,
 *      reviewers: [{ status }], base, updatedAt } | null }   observe-only, via listTool: OPEN first, else the newest
 *      MERGED/DECLINED pull request whose head is `branch` (501 when disabled or no listTool).
 *    refreshTaskPr({ config, mcp, tasks, task, cwd }) -> boolean   keeps task.pr = { index, state, url, updatedAt } | null.
 *
 *  Default implementation is config-driven (harness.config.json, override in harness.config.local.json):
 *    "integrations": { "pr": {
 *      "enabled": true, "server": "sourcecontrol", "tool": "git_create_pull_request",
 *      "args": { "project": "{project}", "repository": "{repository}", "head": "{branch}", "base": "{base}", "title": "{title}", "body": "{body}" },
 *      "urlPath": "html_url",                    the human link (sourcecontrol's `url` is an internal API endpoint)
 *      "listTool": "git_list_pull_requests",     optional: an OPEN PR with the same head+base is returned instead of
 *      "listArgs": { ... }, "listItemsPath": "pulls",   creating a second one (sourcecontrol auto-closes the first)
 *      "limits": { "titleBytes": 100, "bodyBytes": 512 }   UTF-8 byte limits of the code host (never truncated here)
 *    } }
 *  enabled: true | false | "auto" (default): "auto" = on when a console MCP server named `server` exists (and, once
 *    its tools were listed, offers `tool`).
 *  repoPulls({ config, mcp, project, repository, author?, state? = 'open' }) -> raw pull requests (open|merged|declined) of one repository (author: the
 *    server's own filter, and the items' pr_creator/author checked here as well); prMe({ config, mcp }) -> my login
 *    from `meTool` (default git_get_user, called with { username: meArg ?? the OS account name }; login|username|name;
 *    cached 24 h).
 *  `args` is a template: a string that is exactly "{var}" is replaced by the value (type kept), other strings get
 *  "{var}" substituted; nested objects/arrays are processed recursively.
 *  Vars: repo project repository branch head base title body cwd.
 * ============================================================================================
 */
import os from 'node:os';
import { createHash } from 'node:crypto';
import { toolResultValue, serverDefs } from '../mcp-client.js';
import { git, remoteInfo } from '../git.js';
import { redactHistory } from '../acp-recovery.js';
import { getPath } from './tasks.js';
import { jobStep } from '../jobs.js';
import { mutationReceipt, pendingMutations, reconcileMutation, runMutation } from './mutations.js';

export function fillTemplate(tpl, vars) {
  if (typeof tpl === 'string') {
    const whole = tpl.match(/^\{(\w+)\}$/);
    if (whole && whole[1] in vars) return vars[whole[1]];
    return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k] ?? '') : m));
  }
  if (Array.isArray(tpl)) return tpl.map((v) => fillTemplate(v, vars));
  if (tpl && typeof tpl === 'object') return Object.fromEntries(Object.entries(tpl).map(([k, v]) => [k, fillTemplate(v, vars)]));
  return tpl;
}

const readTool = (mcp, ...args) => (mcp.callReadTool || mcp.callTool).call(mcp, ...args);

// These SourceControl reads share the same commit identity and validation rules.
const commitLookups = new Set(['git_get_commit', 'git_list_commit_statuses']);

// A provider-bound read, never a tool title or a name supplied by the model.
export function sourceReadKind(tool, cfg) {
  if (!tool?.mcpCall || tool.mcpIdentityConflict || tool.mcpArtifact) return null;
  const prefix = 'mcp__' + (cfg?.server ?? 'sourcecontrol') + '__';
  if (!tool.mcpCall.startsWith(prefix)) return null;
  const name = tool.mcpCall.slice(prefix.length);
  if (tool.name !== tool.mcpCall && tool.name !== name) return null;
  if (cfg?.server && cfg.enabled !== false && name !== cfg.tool && commitLookups.has(name)) return 'commit';
  return name === 'git_get_file_content' ? 'file' : name === 'git_get_pull_request' ? 'pull' : null;
}

// Only these provider-bound reads may be corrected. Names from display titles are insufficient.
export function pullReadField(tool, cfg, displayOnly = false) {
  const call = tool?.mcpCall ?? (displayOnly && tool?.name);
  if (!call || tool.mcpIdentityConflict || tool.mcpArtifact || cfg?.enabled === false) return;
  const prefix = 'mcp__' + (cfg?.server ?? 'sourcecontrol') + '__';
  const name = call.slice(prefix.length);
  if (!call.startsWith(prefix) || name === cfg?.tool || tool.name !== call && tool.name !== name) return;
  if (name === 'git_get_pull_request') return 'pullRequestIndex';
  if (name === 'git_list_pull_requests' && (!cfg?.listTool || cfg.listTool === name)) return 'repository';
}

export function contradictsReadRefusal(result) {
  // ACP may put a structured outcome in a text block instead of rawOutput.
  if (typeof result === 'string') {
    result = result.trim();
    if (result.startsWith('{') || result.startsWith('"')) {
      try { result = JSON.parse(result); } catch { return false; }
    }
    if (result === 'timeout') return true;
  }
  return !!(result?.timeout || result?.timedOut || result?.code === 'UNKNOWN_OUTCOME' || result?.ok === true ||
    result?.success === true || result?.isError === false || result?.execution && result.execution !== 'not_executed');
}

/** A provider-bound commit lookup cannot write. An ambiguous call never has this exemption. */
export function confirmedCommitLookup(tool, cfg, observation = tool.observation) {
  if (!tool.id || tool.status !== 'error' || tool.unconfirmed || tool.execution || tool.timedOut ||
      tool.bgShell || tool.stillRunning || tool.outputTruncated || sourceReadKind(tool, cfg) !== 'commit') return false;
  const input = tool.input;
  const fields = ['project', 'repository', 'commitSha'];
  // ACP can announce the provider and call ID without exposing any arguments.
  // Only an explicit schema rejection can settle such a call, never a preview.
  const hidden = input === null && tool.displayInput == null;
  if (!hidden && (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length ||
      !Object.keys(input).every(key => fields.includes(key) && typeof input[key] === 'string'))) return false;
  // Only definite refusals count. ACP can carry a different human-readable message alongside the raw result.
  function refused(result) {
    if (contradictsReadRefusal(result)) return false;
    if (result?.execution === 'not_executed' || result?.code === -32602) return true;
    const reason = typeof result === 'string' ? result : result?.error;
    if (hidden) return reason === "params must have required property 'commitSha'";
    return fields.some(field => !Object.hasOwn(input, field) &&
      (reason === 'missing ' + field || reason === "params must have required property '" + field + "'"));
  }
  if (typeof tool.output !== 'string' || !tool.output.trim()) return false;
  let output = tool.output.trim();
  if (output.startsWith('{') || output.startsWith('"')) {
    try { output = JSON.parse(output); } catch { return false; }
  }
  return refused(output) && (observation == null || refused(observation));
}

async function listPulls(cfg, mcp, args) {
  const pulls = [];
  let page = Number(args.page) || 1;
  for (let count = 0; count < 20; count++, page++) {
    const raw = await readTool(mcp, cfg.server, cfg.listTool, { ...args, page });
    const value = toolResultValue(raw);
    // Error envelopes can still carry cached or partial rows, including a matching branch.
    if (raw?.isError || raw?.error || value?.isError || value?.error) {
      throw Object.assign(new Error(cfg.listTool + ': failed to confirm pull request list'), { status: 502 });
    }
    const rows = getPath(value, cfg.listItemsPath ?? 'pulls');
    if (!Array.isArray(rows)) throw Object.assign(new Error(cfg.listTool + ': invalid pull request list'), { status: 502 });
    pulls.push(...rows);
    const total = value?.pagination?.total_pages;
    if (total == null || (Number.isInteger(total) && total <= page)) return pulls;
    if (!Number.isInteger(total) || (value.pagination.current_page != null && value.pagination.current_page !== page)) break;
  }
  throw Object.assign(new Error(cfg.listTool + ': incomplete pull request pagination'), { status: 502 });
}

const LIST_ARGS = { project: '{project}', repository: '{repository}', state: 'open', page: 1, limit: 100 };

/** Is the PR integration on? true/false force it; "auto" (the default) follows the console MCP servers. */
export function prEnabled(config, mcp = null) {
  const cfg = config.integrations?.pr;
  if (!cfg || cfg.enabled === false) return false;
  if (cfg.enabled === true) return true;
  if (!serverDefs(config)[cfg.server]?.enabled) return false;
  const tools = mcp?.toolsSeen?.(cfg.server);
  return !tools || tools.includes(cfg.tool);
}

let meCache = null; // { server, at, who }
/**
 * My login on the code host → { login, source: 'config' | 'tool' | 'os', warning? }: integrations.pr.me wins; else the
 * meTool (git_get_user) is asked about the login the harness runs under (integrations.pr.meArg, default the OS account
 * name — a corporate login equals it), and its answer is the code host's own id; if that fails, the OS name itself
 * with a warning.
 */
export async function prMe({ config, mcp }) {
  const cfg = config.integrations.pr;
  if (cfg.me) return { login: String(cfg.me), source: 'config' };
  if (meCache?.server === cfg.server && Date.now() - meCache.at < 86400000) return meCache.who;
  const tool = cfg.meTool || 'git_get_user';
  const osLogin = os.userInfo().username;
  const probe = cfg.meArg ? String(cfg.meArg) : osLogin;
  let who;
  try {
    const v = toolResultValue(await readTool(mcp, cfg.server, tool, { username: probe }));
    const o = v?.user && typeof v.user === 'object' ? v.user : v;
    // VERIFY the real shape of git_get_user; a text answer is searched for "login: <x>"
    const me = (typeof o === 'object' && (o?.login || o?.username || o?.name)) || (typeof v === 'string' && v.match(/(?:login|username)["'\s:=]+([\w.@-]+)/i)?.[1]) || null;
    if (!me) throw new Error(`${tool}: в ответе нет login/username/name`);
    who = { login: String(me), source: 'tool' };
  } catch (e) {
    who = { login: osLogin, source: 'os', warning: `${e.message} — использую имя пользователя ОС «${osLogin}»; если PR не видны, укажите integrations.pr.me` };
  }
  meCache = { server: cfg.server, at: Date.now(), who };
  return who;
}

/** The author of a sourcecontrol pull request (pr_creator / author, a string or { login|username|name }). */
export const prAuthor = (p) => {
  const a = p?.pr_creator ?? p?.author ?? p?.user ?? null;
  return typeof a === 'string' ? a : a?.login ?? a?.username ?? a?.name ?? null;
};

/** Open pull requests of one repository; with `author` only that author's (a server that rejects the arg: filtered here). */
export async function repoPulls({ config, mcp, project, repository, author = null, state = 'open' }) {
  const cfg = config.integrations.pr;
  const call = (args) => listPulls(cfg, mcp, args);
  const hostState = state === 'merged' || state === 'declined' ? 'closed' : state;
  const args = { project, repository, state: hostState, page: 1, limit: 100 };
  let pulls = null;
  if (author) pulls = await call({ ...args, author }).catch(() => null);
  if (!Array.isArray(pulls)) pulls = await call(args);
  return listedPulls(config, { project, repository }, pulls).filter((p) => {
    const current = pullState(p);
    const a = prAuthor(p);
    return !!current && (state === 'all' || current === state) && (!author || a == null || a.toLowerCase() === author.toLowerCase());
  });
}

/**
 * The url of an OPEN pull request head `branch` → `base` (null: none, or no listTool). One check for every way a PR is
 * made — directly and through the agent (its own MCP call would open a second one next to it).
 */
export async function findOpenPr({ config, mcp, branch, base, ...vars }) {
  const cfg = config.integrations?.pr;
  if (!cfg?.listTool) return null;
  jobStep('Поиск существующего PR');
  const pulls = await listPulls(cfg, mcp, fillTemplate({ ...LIST_ARGS, ...cfg.listArgs }, { ...vars, branch, head: branch, base }));
  const same = pulls.find((p) => p?.head?.name === branch && p?.base?.name === base);
  return (same && getPath(same, cfg.urlPath ?? 'url')) || null;
}

// The creation contract specifies a single repository for both refs. Do not apply to reviews of forks.
export function assertPrBranches(branch, base) {
  if (branch && branch === base?.trim().replace(/^refs\/heads\//, '')) {
    throw Object.assign(new Error('Выберите другую целевую ветку. Исходная и целевая ветки совпадают.'), { status: 400 });
  }
}

const creating = new Map(); // repo|branch|base -> the call in flight: a second click before the first PR exists gets that one
export function createPullRequest(o) {
  const key = [o.config.dataDir, String(o.repo ?? '').toLowerCase(), o.branch, o.base || o.config.git?.defaultBase || 'main'].join('|');
  if (!creating.has(key)) creating.set(key, createPr(o).finally(() => creating.delete(key)));
  return creating.get(key);
}

async function createPr({ config, mcp, cwd, branch, base, title, body = '', repo, project = null, repository = null }) {
  const cfg = config.integrations?.pr;
  if (!prEnabled(config, mcp)) throw Object.assign(new Error('создание PR выключено (integrations.pr.enabled)'), { status: 501 });
  const { titleBytes, bodyBytes } = cfg.limits || {};
  const tb = Buffer.byteLength(title || '');
  const bb = Buffer.byteLength(body || '');
  if ((titleBytes && tb > titleBytes) || (bodyBytes && bb > bodyBytes)) {
    throw Object.assign(new Error(
      `Слишком длинный текст для сервиса PR: заголовок ${tb}/${titleBytes ?? '∞'} байт, описание ${bb}/${bodyBytes ?? '∞'} байт `
      + '(считаются байты UTF-8, кириллица занимает 2 байта на символ). Сократите текст и повторите.',
    ), { status: 400 });
  }
  const vars = { repo, project, repository, branch, head: branch, base: base || config.git?.defaultBase || 'main', title, body, cwd };
  assertPrBranches(branch, vars.base);

  const open = await findOpenPr({ config, mcp, ...vars });
  const receipt = ['create-pr', cfg.server, String(repo || [project, repository].join('/')).toLowerCase(), vars.head, vars.base];
  if (open) {
    reconcileMutation(config, receipt);
    return { url: open, existing: true };
  }

  jobStep('Создание PR');
  return runMutation(config, receipt, async () => {
    const value = toolResultValue(await mcp.callTool(cfg.server, cfg.tool, fillTemplate(cfg.args || {}, vars)));
    const url = getPath(value, cfg.urlPath ?? 'url');
    if (typeof url !== 'string' || !url) {
      throw Object.assign(new Error(`integrations.pr.urlPath «${cfg.urlPath}» не найден в ответе инструмента: ${JSON.stringify(value).slice(0, 300)}`), { status: 502 });
    }
    return { url, existing: false };
  });
}

const disabled = (what) => Object.assign(new Error(what), { status: 501 });

/** sourcecontrol pull request -> the harness shape (state lower-case, html_url as url, base name, epoch ms). */
function mapPull(p, cfg) {
  return {
    index: Number(p.index),
    title: p.title ?? '',
    state: pullState(p),
    url: getPath(p, cfg.urlPath ?? 'html_url') ?? null,
    mergeable: typeof p.mergeable === 'boolean' ? p.mergeable : null,
    reviewers: Array.isArray(p.reviewers) ? p.reviewers.map((r) => ({ status: r?.status ?? null })) : [],
    base: p.base?.name ?? null,
    updatedAt: Date.parse(p.updated_at) || null,
  };
}

export async function prStatus({ config, mcp, branch, base, project = null, repository = null, repo = null }) {
  const cfg = config.integrations?.pr;
  if (!prEnabled(config, mcp)) throw disabled('интеграция PR выключена (integrations.pr.enabled)');
  if (!cfg.listTool) throw disabled('не настроен integrations.pr.listTool');
  const args = fillTemplate({ ...LIST_ARGS, ...cfg.listArgs }, { repo, project, repository, branch, head: branch, base });
  const list = async (state) => {
    const pulls = await listPulls(cfg, mcp, { ...args, state });
    return listedPulls(config, { project, repository }, pulls).filter((p) => p.head?.name === branch &&
      (!base || p.base?.name === base) &&
      (state === 'open' ? pullState(p) === 'open' : ['merged', 'declined'].includes(pullState(p))));
  };
  const open = await list('open');
  if (open.length) return { pr: mapPull(open[0], cfg) };
  const closed = (await list('closed'))
    .sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0));
  return { pr: closed.length ? mapPull(closed[0], cfg) : null };
}

/** Refreshes task.pr from the code host; true when it changed (only then the task is saved and broadcast). */
export async function refreshTaskPr({ config, mcp, tasks, task, cwd }) {
  const { branch, workspaceId } = task;
  const base = task.targets?.[0];
  const { pr } = await prStatus({ config, mcp, branch, base, ...(await remoteInfo(cwd)) });
  if (task.branch !== branch || task.workspaceId !== workspaceId || task.targets?.[0] !== base) return false;
  const next = pr && { index: pr.index, state: pr.state, url: pr.url, updatedAt: pr.updatedAt };
  if (JSON.stringify(next ?? null) === JSON.stringify(task.pr ?? null)) return false;
  tasks.update(task.id, { pr: next ?? null }, 'harness');
  return true;
}

const reference = { project: '{project}', repository: '{repository}', pullRequestIndex: '{index}' };
const DECLINE_ARGS = reference;
const repoKey = ({ project, repository }) => `${project}/${repository}`.toLowerCase();
const pullKey = (target) => `${repoKey(target)}#${target.index}`;
const mutationKey = (config, { project, repository, index }) => ['update-pr', config.integrations.pr.server, project.toLowerCase(), repository.toLowerCase(), index];
const oldMutationKey = (config, { project, repository, index }) => ['update-pr', config.integrations.pr.server, project, repository, index];

function prReceiptKeys(config, target) {
  const keys = [mutationKey(config, target), oldMutationKey(config, target)];
  // Receipts written before normalization may have used a different clone's origin casing.
  for (const receipt of pendingMutations(config)) {
    if (!Array.isArray(receipt.target) || receipt.target.length !== 3) continue;
    const [project, repository, index] = receipt.target;
    if (typeof project !== 'string' || typeof repository !== 'string' || pullKey({ project, repository, index }) !== pullKey(target)) continue;
    const key = oldMutationKey(config, { project, repository, index });
    if (mutationReceipt(config, key)?.id === receipt.id) keys.push(key);
  }
  return keys;
}

export function prMutationInfo(config, target) {
  const keys = [mutationKey(config, target), oldMutationKey(config, target)];
  const current = keys.map((key) => mutationReceipt(config, key)).filter(Boolean);
  if (!current.length) current.push(...prReceiptKeys(config, target).map((key) => mutationReceipt(config, key)).filter(Boolean));
  if (!current.length) return { mutation: null };
  if (current.some(r => r.active)) return { mutation: 'pending' };
  const { id, revision, operation } = current[0];
  return { mutation: 'unknown', receipt: { id, revision, operation } };
}

export const prMutationState = (config, target) => prMutationInfo(config, target).mutation;

export function pullState(p) {
  const state = String(p?.state ?? '').toLowerCase();
  if (state === 'open' || state === 'merged' || state === 'declined') return state;
  if (state === 'closed' && p.merged === true) return 'merged';
  return null;
}

// The web and overview links may differ from html_url. Preserve the host and
// installation path, even when the provider uses a different PR route.
function pullLocation(address) {
  if (typeof address !== 'string' || address.length > 2000) return null;
  const raw = /^https?:\/\/[\w.:\[\]-]+(\/[\w./-]+)$/i.exec(address);
  if (!raw || raw[1].includes('//')) return null;
  const url = URL.parse(address);
  if (!url || url.pathname !== raw[1]) return null;
  const path = url.pathname.match(/^(.*?)\/(?:projects\/([\w.-]+)\/repos\/([\w.-]+)|([\w.-]+)\/([\w.-]+))\/(?:pulls|pull-requests)\/([1-9]\d*)(?:\/overview)?\/?$/i);
  if (!path || !Number.isSafeInteger(Number(path[6]))) return null;
  const project = path[2] ?? path[4], repository = path[3] ?? path[5];
  if (![project, repository].every(part => /^[\w-][\w.-]{0,127}$/.test(part) && !part.includes('..'))) return null;
  return { scope: url.origin + path[1], project, repository, index: Number(path[6]) };
}

export function parseSpecPrUrl(address, cfg) {
  const location = pullLocation(address);
  if (!location) return null;
  const { project, repository, index } = location;
  if (cfg) {
    const tpl = cfg.webUrlTemplate;
    if (typeof tpl !== 'string' || !/^https?:\/\/[\w.:\[\]-]+\//i.test(tpl)) return null;
    const base = fillTemplate(tpl, { project, repository }).replace(/\/$/, '');
    const configured = pullLocation(base + '/pulls/' + index);
    if (configured?.scope !== location.scope || repoKey(configured) !== repoKey(location)) return null;
  }
  return { project, repository, index };
}

function identifies(p, target, exactConfig) {
  if (!Number.isSafeInteger(target.index) || target.index <= 0 || Number(p?.index) !== target.index) return false;
  const project = typeof p.project === 'string' ? p.project : p.project?.key;
  const repo = typeof p.repository === 'string' ? p.repository : p.repository?.slug;
  if (project && project.toLowerCase() !== target.project.toLowerCase()) return false;
  if (repo && repo.toLowerCase() !== target.repository.toLowerCase()) return false;
  if (exactConfig) {
    if (p.index !== target.index && p.index !== String(target.index)) return false;
    if (p.html_url !== target.address && !parseSpecPrUrl(target.address, exactConfig)) return false;
    const requested = pullLocation(target.address);
    if (requested) {
      const actual = pullLocation(p.html_url);
      return actual?.scope === requested.scope && [actual, requested].every(link =>
        repoKey(link) === repoKey(target) && link.index === target.index);
    }
  }
  const link = String(p.html_url ?? '').match(/\/([^/]+)\/([^/]+)\/(?:pulls|pull-requests)\/(\d+)(?:[/?#]|$)/i);
  return !link || (`${link[1]}/${link[2]}`.toLowerCase() === repoKey(target) && Number(link[3]) === target.index);
}

const validRef = v => typeof v === 'string' && v.length > 0 && v === v.trim();
const requestKey = (cfg, project, repository, head, base) =>
  JSON.stringify([cfg?.server ?? 'sourcecontrol', repoKey({ project, repository }), head, base]);

// A server name can be reassigned to another host between Runtime launches.
export function pullReviewScope(config) {
  const cfg = config.integrations?.pr;
  const server = cfg?.server && serverDefs(config)[cfg.server];
  if (!server?.enabled || !cfg.listTool) return null;
  return createHash('sha256').update(JSON.stringify([cfg, server])).digest('hex');
}

export function turnPullOrigin(remote) {
  try {
    const url = new URL(remote.replace(/^[^@/\\]+@([^:/]+):(?=[^/])/, 'ssh://$1/'));
    if (url.protocol === 'ssh:') return { hostname: url.hostname };
    if (['http:', 'https:'].includes(url.protocol)) return { hostname: url.hostname, origin: url.origin };
  } catch { /* Local origins do not authorize a web link. */ }
  return null;
}

function turnPullResult(tool, input, origin, cfg) {
  if (tool.status !== 'ok' || tool.mcpIdentityConflict || tool.stillRunning || tool.bgShell ||
      tool.mcpCall && tool.mcpCall !== tool.name || tool.exitCode != null && tool.exitCode !== 0 ||
      !input.project || !input.repository || !input.head || !input.base || input.head === input.base) return null;
  try {
    const raw = typeof tool.output === 'string' ? JSON.parse(tool.output) : tool.output;
    if (!raw || raw.isError || raw.error) return null;
    const pr = toolResultValue(raw);
    if (!pr || pr.isError || pr.error || pr.head?.name !== input.head || pr.base?.name !== input.base ||
        !identifies(pr, { ...input, index: pr.index })) return null;
    const state = pullState(pr);
    const url = new URL(getPath(pr, cfg.urlPath ?? 'html_url'));
    const path = /\/([^/]+)\/([^/]+)\/(?:pulls|pull-requests)\/(\d+)\/?$/i.exec(url.pathname);
    if (!state || !path || Number(path[3]) !== pr.index || !['https:', 'http:'].includes(url.protocol) ||
        url.username || url.password || url.search || url.hash ||
        repoKey({ project: path[1], repository: path[2] }) !== repoKey(input)) return null;
    if (origin && (origin.hostname !== url.hostname ||
        (origin.origin ? origin.origin !== url.origin : url.protocol !== 'https:' || !!url.port))) return null;
    return {
      state, index: pr.index,
      title: typeof pr.title === 'string' ? redactHistory(pr.title).slice(0, 1000) : null,
      url: origin ? url.href : null,
    };
  } catch { return null; }
}

/** Project saved create receipts for one session and turn. No MCP calls or recovery transitions. */
export async function turnPulls({ config, session, messages }) {
  const cfg = config.integrations?.pr;
  if (!cfg?.server || !Number.isSafeInteger(session.turnCount) || session.turnCount < 1) return [];
  const name = cfg.tool || 'git_create_pull_request';
  const registered = `mcp__${cfg.server}__${name}`;
  const attempts = messages.filter(message => message.sessionId === session.id && message.turn === session.turnCount &&
    message.kind === 'tool' && [registered, name].includes(message.tool?.name) && message.tool.status !== 'skipped');
  if (!attempts.length) return [];
  const origin = attempts.some(({ tool }) => tool.name === registered && tool.status === 'ok') && session.cwd
    ? await git(session.cwd, ['remote', 'get-url', 'origin'], { timeoutSec: 2 })
      .then(result => turnPullOrigin(result.stdout.trim()), () => null)
    : null;
  const exactRef = value => validRef(value) && value.length <= 1024 &&
    !/[\s\p{Cc}\p{Cf}:\\~^?*\[]/u.test(value) && redactHistory(value) === value ? value : null;
  const repoPart = value => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value) && !/^\.{1,2}$/.test(value) ? value : null;
  const seen = new Set();
  return attempts.flatMap(({ tool }, index) => {
    const input = {
      project: repoPart(tool.input?.project), repository: repoPart(tool.input?.repository),
      head: exactRef(tool.input?.head), base: exactRef(tool.input?.base),
    };
    const fact = tool.name === registered ? turnPullResult(tool, input, origin, cfg) : null;
    if (fact) {
      const key = JSON.stringify([requestKey(cfg, input.project, input.repository, input.head, input.base), fact.index]);
      if (seen.has(key)) return [];
      seen.add(key);
    }
    return [{ attempt: index + 1, ...input, ...(fact ?? { state: 'unknown', index: null, title: null, url: null }) }];
  });
}

// Suggestions for a plan, never authority to check out a branch. Git verifies both refs separately.
export function listedPlanPulls(messages, cfg, pages = new Map()) {
  const toolName = 'mcp__' + (cfg?.server ?? 'sourcecontrol') + '__' + (cfg?.listTool || 'git_list_pull_requests');
  const byRepo = new Map();
  for (const { tool } of messages) {
    if (tool?.name !== toolName || tool.mcpIdentityConflict || tool.mcpArtifact ||
        tool.mcpCall && tool.mcpCall !== toolName) continue;
    const { project, repository } = tool.input ?? {};
    if (!validRef(project) || !validRef(repository) || /[:\\/]/.test(project + repository)) continue;
    const key = repoKey({ project, repository });
    const seen = pages.get(key) ?? { total: 1, found: new Set() };
    pages.set(key, seen);
    if (tool.status !== 'ok' || tool.unconfirmed || tool.exitCode != null && tool.exitCode !== 0) continue;
    try {
      const raw = typeof tool.output === 'string' ? JSON.parse(tool.output) : tool.output;
      if (!raw || raw.isError || raw.error) continue;
      const result = toolResultValue(raw);
      if (!result || result.isError || result.error) continue;
      const pulls = getPath(result, cfg?.listItemsPath ?? 'pulls');
      if (!Array.isArray(pulls)) continue;
      // An empty page is evidence too. Missing pages must not count as a complete search.
      const { current_page: page = tool.input.page ?? 1, total_pages: total = 1 } = result.pagination ?? {};
      if (Number.isSafeInteger(page) && page >= 1 && Number.isSafeInteger(total) && total >= 0 &&
          page <= Math.max(1, total) && (tool.input.page == null || page === tool.input.page)) {
        seen.total = Math.max(seen.total, total);
        seen.found.add(page);
      }
      for (const pr of pulls) {
        const index = pr?.index, branch = pr?.head?.name;
        if (pullState(pr) !== 'open' || !identifies(pr, { project, repository, index }) ||
            !validRef(branch) || branch.length > 1024 || /[\s\p{Cc}]/u.test(branch)) continue;
        if (!byRepo.has(key)) byRepo.set(key, new Map());
        byRepo.get(key).set(index, { index, branch });
      }
    } catch { /* a partial tool result cannot identify a PR */ }
  }
  return byRepo;
}

// Match only observed results. A model's summary or a successful push cannot
// establish that the PR exists. This check never sends a request.
export function pullRequestKeys(tool, cfg) {
  const prefix = `mcp__${cfg?.server ?? 'sourcecontrol'}__`;
  const create = tool.name === prefix + 'git_create_pull_request';
  if ((!create && tool.name !== prefix + 'git_list_pull_requests') ||
      tool.mcpIdentityConflict || tool.mcpCall && tool.mcpCall !== tool.name) return [];
  const { project, repository, head, base } = tool.input ?? {};
  if (!validRef(project) || !validRef(repository) || /[:\\/]/.test(project + repository)) return [];
  if (create && (!validRef(head) || !validRef(base) || head === base || /:/.test(head + base))) return [];
  if (tool.status === 'error') return create ? [requestKey(cfg, project, repository, head, base)] : [];
  if (tool.status !== 'ok' || (tool.exitCode != null && tool.exitCode !== 0)) return [];
  try {
    const raw = typeof tool.output === 'string' ? JSON.parse(tool.output) : tool.output;
    if (!raw || raw.isError || raw.error) return [];
    const result = toolResultValue(raw);
    if (result?.isError || result?.error) return [];
    if (create && (result?.head?.name !== head || result?.base?.name !== base)) return [];
    return openPullKeys(cfg, project, repository, create ? [result] : result?.pulls);
  } catch { return []; }
}

export function openPullKeys(cfg, project, repository, pulls) {
  if (!Array.isArray(pulls)) return [];
  try {
    const counts = new Map();
    for (const pr of pulls) {
      if (pullState(pr) !== 'open' || !identifies(pr, { project, repository, index: pr.index })) continue;
      const source = pr.head?.name, target = pr.base?.name;
      if (!validRef(source) || !validRef(target)) continue;
      const url = new URL(pr.html_url);
      const link = /\/([^/]+)\/([^/]+)\/(?:pulls|pull-requests)\/(\d+)\/?$/i.exec(url.pathname);
      if (!['http:', 'https:'].includes(url.protocol) || !link || Number(link[3]) !== pr.index ||
          (link[1] + '/' + link[2]).toLowerCase() !== repoKey({ project, repository })) continue;
      const id = requestKey(cfg, project, repository, source, target);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return [...counts.keys()].filter(id => counts.get(id) === 1);
  } catch { return []; }
}

// Keep positively observed terminal states through a stale list or an in-flight branch refresh.
const confirmed = new WeakMap();
const changedAt = (p) => Date.parse(p?.updated_at) || 0;
function knownPulls(config) {
  if (!confirmed.has(config)) confirmed.set(config, new Map());
  return confirmed.get(config);
}

// A reopened PR must be strictly newer. A list never resolves a write receipt.
function listedPulls(config, repo, pulls) {
  const known = knownPulls(config);
  const items = new Map();
  for (const p of pulls) {
    const target = { ...repo, index: Number(p?.index) };
    if (!identifies(p, target)) continue;
    const key = pullKey(target);
    const old = known.get(key);
    if (old && pullState(p) && (changedAt(p) > changedAt(old) ||
        (changedAt(p) === changedAt(old) && pullState(old) === 'open' && pullState(p) !== 'open'))) {
      known.set(key, p);
    }
    items.set(key, old ? { ...p, ...known.get(key) } : p);
  }
  for (const [key, p] of known) {
    if (key.startsWith(repoKey(repo) + '#') && !items.has(key) && pullState(p) !== 'open') items.set(key, p);
  }
  return [...items.values()];
}

function observeExact(config, target, pull) {
  const known = knownPulls(config);
  const key = pullKey(target);
  const old = known.get(key);
  const state = pullState(pull);
  const stale = old && (changedAt(pull) < changedAt(old) || state === 'open' && changedAt(pull) === changedAt(old));
  const current = stale ? { ...pull, ...old } : { ...pull, state };
  if (stale && pullState(old) !== state) {
    throw Object.assign(new Error('Сервис вернул устаревшее состояние PR.'), { status: 502 });
  }
  if (old || current.state !== 'open') known.set(key, current);
  if (current.state !== 'open' && config.dataDir) {
    for (const key of prReceiptKeys(config, target)) reconcileMutation(config, key);
  }
  return current;
}

/** Exact target only. The repository's complete all-list is a positive-match fallback, never an absence check. */
export async function readPullRequest({ config, mcp, exactOnly = false, includeHead = false, authorize, ...target }) {
  const cfg = config.integrations?.pr;
  if (exactOnly ? cfg?.scopedRead !== true : !prEnabled(config, mcp)) {
    throw disabled(exactOnly ? 'Чтение связанного PR не одобрено' : 'интеграция PR выключена (integrations.pr.enabled)');
  }
  if (!Number.isInteger(target.index) || target.index <= 0 || !target.project || !target.repository) {
    throw Object.assign(new Error('Нужны репозиторий и положительный номер PR.'), { status: 400 });
  }
  const match = (p) => identifies(p, target, exactOnly && cfg) && pullState(p);
  let detailError;
  try {
    if (exactOnly && (cfg.getTool && cfg.getTool !== 'git_get_pull_request' || cfg.tool === 'git_get_pull_request')) {
      throw new Error('Для PR не настроена точная операция чтения');
    }
    const raw = await readTool(mcp, cfg.server, cfg.getTool || 'git_get_pull_request',
      fillTemplate(exactOnly ? reference : cfg.getArgs || reference, target), { authorize });
    const value = toolResultValue(raw);
    const p = value?.pull ?? value?.pull_request ?? value;
    if (exactOnly && [raw, value, p].some(v => v?.error || v?.isError || v?.success === false || v?.ok === false ||
        [v?.statusCode, v?.httpStatus].some(code => code != null && (!Number.isInteger(code) || code < 200 || code >= 300)))) {
      throw new Error('Сервис отклонил чтение PR');
    }
    if (match(p)) {
      return exactOnly ? { index: p.index, title: p.title, description: p.description ?? p.body, state: pullState(p),
        ...(includeHead ? { head: p.head, base: p.base } : {}) } : observeExact(config, target, p);
    }
    detailError = 'ответ не содержит подтверждённое состояние нужного PR';
  } catch (e) { detailError = e.message; }
  let listError;
  if (!exactOnly && cfg.listTool) {
    try {
      const pulls = await listPulls(cfg, mcp, { project: target.project, repository: target.repository, state: 'all', page: 1, limit: 100 });
      const hit = pulls.filter(match).sort((a, b) => changedAt(b) - changedAt(a));
      if (hit.length && !hit.some((p) => pullState(p) !== pullState(hit[0]) && changedAt(p) === changedAt(hit[0]))) {
        return observeExact(config, target, hit[0]);
      }
    } catch (e) { listError = e.message; }
  }
  throw Object.assign(new Error(`Статус PR #${target.index} не подтверждён: ${listError || detailError}`), { status: 502 });
}

export const declinePullRequest = (o) => updatePullRequest(o, 'decline');
export const mergePullRequest = (o) => updatePullRequest(o, 'merge');

async function updatePullRequest({ config, mcp, cwd, index, repo, head, base }, action) {
  const cfg = config.integrations?.pr;
  if (!prEnabled(config, mcp)) throw disabled('интеграция PR выключена (integrations.pr.enabled)');
  if (!Number.isInteger(index) || index <= 0) throw Object.assign(new Error('index: нужно целое положительное число'), { status: 400 });
  const remote = await remoteInfo(cwd);
  if (!remote.project || !remote.repository || (repo && repo.toLowerCase() !== remote.repo.toLowerCase())) {
    throw Object.assign(new Error('Репозиторий PR не совпадает с origin рабочей папки.'), { status: 400 });
  }
  const target = { ...remote, index };
  const expected = action === 'merge' ? 'merged' : 'declined';
  if (prMutationState(config, target)) throw Object.assign(new Error('Результат предыдущей операции неизвестен. Сначала обновите статус PR.'), { status: 409 });
  jobStep(action === 'merge' ? 'Вливание PR' : 'Отклонение PR');
  return runMutation(config, mutationKey(config, target), async () => {
    let before;
    try { before = await readPullRequest({ config, mcp, ...target }); }
    catch (e) { e.mutationOutcome = 'rejected'; throw e; }
    if (before.state !== 'open') throw Object.assign(new Error('PR уже завершён.'), { status: 409, mutationOutcome: 'rejected' });
    if ((head !== undefined && before.head?.name !== head) || (base !== undefined && before.base?.name !== base)) {
      throw Object.assign(new Error('Ветки PR изменились. Обновите PR и проверьте цель.'), { status: 409, mutationOutcome: 'rejected' });
    }
    const stillLegacy = mutationReceipt(config, oldMutationKey(config, target));
    if (stillLegacy && !stillLegacy.active) throw Object.assign(new Error('Результат предыдущей операции неизвестен.'), { status: 409, mutationOutcome: 'rejected' });
    const tool = action === 'merge' ? cfg.mergeTool || 'git_merge_pull_request' : cfg.declineTool || 'git_decline_pull_request';
    const args = action === 'merge' ? cfg.mergeArgs || cfg.declineArgs : cfg.declineArgs;
    const value = toolResultValue(await mcp.callTool(cfg.server, tool, fillTemplate(args || reference, target)));
    const pr = await readPullRequest({ config, mcp, ...target });
    if (pr.state === 'open') throw Object.assign(new Error(`Сервис принял запрос, итог PR #${index} пока не подтверждён.`), { status: 502 });
    return { ok: pr.state === expected, index, state: pr.state, updatedAt: changedAt(pr) || null, result: typeof value === 'string' ? value : JSON.stringify(value) };
  }, { operation: `${action}-pr` });
}

/** Comments in whatever shape the host gives them: [{ author, text, at, path, line }] (a list, or { comments | items | values }). */
export function prComments(value) {
  const list = Array.isArray(value) ? value : value?.comments ?? value?.items ?? value?.values ?? value?.data ?? [];
  return (Array.isArray(list) ? list : []).map((c) => ({
    author: c?.author?.display_name ?? c?.author?.name ?? c?.author?.username ?? c?.user?.username ?? c?.user?.name ?? (typeof c?.author === 'string' ? c.author : null) ?? c?.username ?? null,
    text: String(c?.text ?? c?.body ?? c?.comment ?? c?.content ?? ''),
    at: Date.parse(c?.created_at ?? c?.createdAt ?? c?.created ?? c?.date ?? '') || null,
    path: c?.path ?? c?.file?.path ?? c?.anchor?.path ?? null,
    line: c?.line ?? c?.anchor?.line ?? null,
  })).filter((c) => c.text.trim());
}

/**
 * A pull request in detail: its diff and its comments from the host — integrations.pr.diffTool
 * (git_get_pull_request_diff) and commentsTool (git_list_pull_request_comments), args detailArgs, by default those of
 * decline (VERIFY: the tools' own schemas). Each part says its own error; the caller may diff locally instead.
 */
export async function pullRequestDetail({ config, mcp, cwd, index }) {
  const cfg = config.integrations?.pr;
  if (!prEnabled(config, mcp)) throw Object.assign(new Error('интеграция PR выключена (integrations.pr.enabled)'), { status: 501 });
  if (!Number.isInteger(index) || index <= 0) throw Object.assign(new Error('index: нужно целое положительное число'), { status: 400 });
  const { project, repository } = await remoteInfo(cwd);
  if (!project || !repository) throw Object.assign(new Error(`не удалось определить проект/репозиторий по origin в ${cwd}`), { status: 400 });
  const args = fillTemplate(cfg.detailArgs || cfg.declineArgs || DECLINE_ARGS, { project, repository, index });
  const call = (tool) => readTool(mcp, cfg.server, tool, args).then(toolResultValue);
  const [diff, comments] = await Promise.all([
    call(cfg.diffTool || 'git_get_pull_request_diff').then((v) => ({ text: typeof v === 'string' ? v : String(v?.diff ?? v?.content ?? '') }), (e) => ({ error: e.message })),
    call(cfg.commentsTool || 'git_list_pull_request_comments').then((v) => ({ items: prComments(v) }), (e) => ({ error: e.message })),
  ]);
  return { diff, comments };
}
