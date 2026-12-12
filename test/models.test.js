// Model catalogue that survives renames: tolerant id parser, discovery via the agent CLI ("/model <unknown-id>" on a CLI
// without /models), availability, grade fallback in run settings, pick-model cards, auto-refresh after a "not present" failure.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCatalogue, parseCurrentModel, parseModelIds, profileGrade, resolveSubagentModel } from '../server/models.js';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';

const root = tmpDir();
after(() => rmrf(root));
const IDS = ['Qwen-Demo-4', 'DeepSeek-V4.1-Flash-1017', 'GLM-5.3-Flash', 'Qwen3.8-Flash-Next', 'GigaChat-4-Demo', 'GigaChat-3-Demo'];
const discovery = { agents: { mock: { modelsDiscovery: { prompt: '/models', maxAgeHours: 24 } } } };
// the grades a sub-agent gets by its type; the ids are the ones the mock CLI lists (fixtures/mock.models.txt)
const GRADED = { default: 'DeepSeek-V4.1-Flash-1017', fast: 'Qwen-Demo-4', strong: 'DeepSeek-V4.1-Flash-1017', review: 'GLM-5.3-Flash', explore: 'Qwen-Demo-4' };

test('parser: markdown table, bullet list, plain lines, single table rows, custom pattern; no dates/codes/urls', () => {
  const original = parseModelIds(fs.readFileSync(new URL('./fixtures/gigacode.models.txt', import.meta.url), 'utf8'));
  assert.deepEqual(original.map((m) => m.id), ['Qwen3.8-Flash-Next-262k', 'DeepSeek-V4.1-Flash-1017-262k', 'GLM-5.3-Flash-262k', 'Qwen3.6-35B-262k', 'GigaChat-3.5-Ultra-Preview-128k']);
  const table = parseModelIds(fs.readFileSync(new URL('./fixtures/mock.models.txt', import.meta.url), 'utf8'));
  assert.deepEqual(table.map((m) => m.id), IDS);
  assert.deepEqual(table.at(-1), { id: 'GigaChat-3-Demo' }); // the «Available models:» line has no context; first sighting wins
  assert.deepEqual(parseModelIds('Models:\n- GLM-5.3-Flash-262k (262k)\n* Qwen3.6-35B-262k — default\n'), [{ id: 'GLM-5.3-Flash-262k', context: '262k' }, { id: 'Qwen3.6-35B-262k' }]);
  assert.deepEqual(parseModelIds('Qwen3.8-Flash-Next-262k\nGigaChat-3.5-Ultra-Preview-128k').map((m) => m.id), ['Qwen3.8-Flash-Next-262k', 'GigaChat-3.5-Ultra-Preview-128k']);
  assert.deepEqual(parseModelIds('| Qwen3.6-35B-262k | 262k |'), [{ id: 'Qwen3.6-35B-262k', context: '262k' }]);
  assert.deepEqual(parseModelIds('updated 2026-11-17, code ABCD-EFGH, see https://x.example/m-1-2'), []);
  assert.deepEqual(parseModelIds('model=alpha-one; model=beta-two', 'model=([a-z-]+)'), [{ id: 'alpha-one' }, { id: 'beta-two' }]);
});

test('catalogue from `/model <unknown-id>`: the CLI\'s own list, or null when the answer carries none', () => {
  assert.deepEqual(parseCatalogue('Model \'x\' is not available in the current backend catalogue.\nAvailable models: Qwen-Demo-4, DeepSeek-V4.1-Flash-1017, GigaChat-4-Demo.\nModels are supplied by the GigaCode backend.'), [{ id: 'Qwen-Demo-4' }, { id: 'DeepSeek-V4.1-Flash-1017' }, { id: 'GigaChat-4-Demo' }]);
  // a /models that reached the model as a prompt: prose, no list
  assert.equal(parseCatalogue("`/models` isn't a valid command — use `/model` to pick a model."), null);
  assert.equal(parseCatalogue('Model switched to GLM-5.3-Flash.'), null);
});


test('current model: the row /models marks with *', () => {
  // a row like «| * Qwen3.6-35B-262k | 262k |» (or a markdown bold id) is what a chat on the default really runs
  assert.equal(parseCurrentModel('| ID | context |\n|---|---|\n| Qwen3.8-Flash-Next-262k | 262k |\n| * GLM-5.3-Flash-262k | 262k |\n'), 'GLM-5.3-Flash-262k');
  assert.equal(parseCurrentModel('| **DeepSeek-V4.1-Flash-1017-262k** | 262k |'), 'DeepSeek-V4.1-Flash-1017-262k');
  assert.equal(parseCurrentModel('Models:\n- GLM-5.3-Flash-262k (262k)\n* Qwen3.6-35B-262k — default'), 'Qwen3.6-35B-262k');
  assert.equal(parseCurrentModel('Current model: GLM-5.3-Flash-262k'), 'GLM-5.3-Flash-262k');
  assert.equal(parseCurrentModel('| Qwen3.8-Flash-Next-262k | 262k |'), null);
});

test('sub-agent model uses allowed grades and ordered configured fallbacks', () => {
  const agentCfg = { settings: { agents: { modelGrades: GRADED, allowedGrades: Object.keys(GRADED) } } };
  const known = new Set(IDS);
  const pick = (o) => resolveSubagentModel({ agentCfg, known, ...o });

  // an empty model: the profile's role grade; with no role — the caller's own model (the orchestrator's), not a grade
  assert.deepEqual(pick({ grade: 'review' }), { model: 'GLM-5.3-Flash', grade: 'review', note: null });
  assert.deepEqual(pick({ grade: 'explore' }), { model: 'Qwen-Demo-4', grade: 'explore', note: null });
  // a caller's model is matched against the catalogue like any other id: the suffix is not part of the model
  assert.deepEqual(pick({ fallback: 'DeepSeek-V4.1-Flash-1017-262k' }), { model: 'DeepSeek-V4.1-Flash-1017', grade: 'default', note: null });
  assert.deepEqual(pick({}), { model: 'DeepSeek-V4.1-Flash-1017', grade: 'default', note: null });
  const noDefault = { settings: { agents: { modelGrades: { review: 'GLM-5.3-Flash-262k' } } } };
  assert.deepEqual(resolveSubagentModel({ agentCfg: noDefault, known, fallback: 'Model-From-The-Caller-262k' }), { model: 'GLM-5.3-Flash', grade: 'review', note: null });
  assert.deepEqual(resolveSubagentModel({ agentCfg: noDefault, known }), { model: 'GLM-5.3-Flash', grade: 'review', note: null });

  // the config id without the context suffix takes the catalogue's own spelling
  assert.deepEqual(pick({ wanted: 'fast' }), { model: 'Qwen-Demo-4', grade: 'fast', note: null });
  // An ID requested by an agent still has to resolve to an allowed assignment.
  assert.equal(pick({ wanted: 'glm-5.3-flash' }).model, 'GLM-5.3-Flash');
  assert.throws(() => pick({ wanted: 'Some-New-Model-262k' }), { status: 409 });
  // «inherit» is not an id: the sub-agent keeps its own model, same as with nothing asked — the CLI dies on such an argv
  // («The selected model 'inherit' is not present in the current backend catalogue»)
  assert.deepEqual(pick({ wanted: 'inherit', grade: 'review' }), { model: 'GLM-5.3-Flash', grade: 'review', note: null });
  assert.deepEqual(pick({ wanted: 'Inherit', fallback: 'DeepSeek-V4.1-Flash-1017-262k' }), { model: 'DeepSeek-V4.1-Flash-1017', grade: 'default', note: null });

  assert.throws(() => pick({ wanted: 'strong', known: new Set(['GLM-5.3-Flash-262k']) }), { status: 409 });
  // the catalogue changed under us: a role grade gone from it still starts the sub-agent on a grade that is there
  assert.deepEqual(pick({ grade: 'review', known: new Set(['Qwen-Demo-4']) }), { model: 'Qwen-Demo-4', grade: 'fast', note: null });
  assert.throws(() => pick({ grade: 'review', fallback: 'Brand-New-Model-262k', known: new Set(['Brand-New-Model-262k']) }), { status: 409 });
  assert.throws(() => resolveSubagentModel({ agentCfg: { launcher: 'gigacode' }, known }), { status: 409 });
  const restricted = { launcher: 'gigacode', settings: { agents: { modelGrades: { ...GRADED, review: 'Missing-Model' },
    allowedGrades: ['review'], modelGradeFallbacks: { review: ['Absent-Reserve', 'Qwen-Demo-4', 'GLM-5.3-Flash'] } } } };
  assert.equal(resolveSubagentModel({ agentCfg: restricted, wanted: 'review', known }).model, 'Qwen-Demo-4');
  assert.equal(resolveSubagentModel({ agentCfg: restricted, wanted: 'review', known: new Set(['GLM-5.3-Flash']) }).model, 'GLM-5.3-Flash');
  assert.throws(() => resolveSubagentModel({ agentCfg: restricted, wanted: 'fast', known }), { status: 409 });
  assert.throws(() => resolveSubagentModel({ agentCfg: restricted, wanted: GRADED.default, known }), { status: 409 });
  const fallbackOnly = { launcher: 'gigacode', settings: { agents: { allowedGrades: ['middle'], modelGradeFallbacks: { middle: ['GLM-5.3-Flash'] } } } };
  assert.equal(resolveSubagentModel({ agentCfg: fallbackOnly, wanted: 'middle', known }).model, 'GLM-5.3-Flash');
  // no discovery at all: nothing is called missing, grades resolve by their config
  assert.deepEqual(pick({ wanted: 'review', known: new Set() }), { model: 'GLM-5.3-Flash', grade: 'review', note: null });

  // the agent file's own `model:`: used while the catalogue has it; renamed away — the role grade and a note, not a dead id
  assert.deepEqual(pick({ profileModel: 'glm-5.3-flash', grade: 'review' }), { model: 'GLM-5.3-Flash', grade: 'review', note: null });
  assert.deepEqual(pick({ profileModel: 'review' }), { model: 'GLM-5.3-Flash', grade: 'review', note: null });
  const renamed = pick({ profileModel: 'Old-Model-1', grade: 'review' });
  assert.equal(renamed.model, 'GLM-5.3-Flash');
  assert.equal(renamed.grade, 'review');
  assert.match(renamed.note, /Old-Model-1/);
  assert.equal(pick({ wanted: 'fast', profileModel: 'Old-Model-1' }).model, 'Qwen-Demo-4');
  assert.equal(pick({ profileModel: 'Old-Model-1', known: new Set() }).model, GRADED.default);

  // profiles by role: reviewers review, searchers fast, a read-only explorer explore, file workers fast, a plain one no role
  assert.equal(profileGrade({ name: 'java-reviewer' }), 'review');
  assert.equal(profileGrade({ name: 'helper', description: 'Independent review of the diff' }), 'review');
  assert.equal(profileGrade({ name: 'auditor', tools: ['Read', 'Grep', 'Glob'], approvalMode: 'plan' }), 'review');
  assert.equal(profileGrade({ name: 'explore', approvalMode: 'plan' }), 'explore');
  assert.equal(profileGrade({ name: 'repository-explorer', description: 'Finds the code', approvalMode: 'plan', tools: ['read_file', 'grep_search'] }), 'explore');
  assert.equal(profileGrade({ name: 'browser-explorer', description: 'Finds the code', approvalMode: 'auto', tools: ['read_file', 'run_shell_command'] }), 'fast');
  assert.equal(profileGrade({ name: 'browser-file-worker' }), 'fast');
  assert.equal(profileGrade({ name: 'general-purpose', description: 'General-purpose agent', approvalMode: 'auto', tools: ['read_file', 'run_shell_command'] }), null);
  assert.equal(profileGrade({ name: 'backend-engineer', tools: ['Read', 'Edit', 'Bash'] }), null);
});

test('discovery through the agent CLI, availability against config entries, grades and pick-model cards', async () => {
  const h = await startTestServer(discovery);
  try {
    const refreshed = (await h.api('POST', '/api/agents/mock/models/refresh')).body;
    assert.ok(refreshed.at > 0 && !refreshed.error, JSON.stringify(refreshed));
    assert.deepEqual(refreshed.models.filter((m) => IDS.includes(m.id)).map((m) => [m.id, m.available]), IDS.map((id) => [id, true]));
    assert.equal(refreshed.models.find((m) => m.id === 'GLM-5.3-Flash').context, undefined, 'the CLI catalogue carries no context suffix');

    // a renamed model stays in the config catalogue: shown greyed, never dropped; its label is kept
    await h.api('PUT', '/api/settings', { agents: { mock: { models: [{ id: 'Old-Model-1-128k', label: 'Старая' }], modelGrades: { review: 'Old-Model-1-128k' } } } });
    const merged = (await h.api('GET', '/api/state')).body.agents.find((a) => a.id === 'mock').models;
    const unknownLoad = { level: 'unknown', source: null, at: null, expiresAt: null };
    assert.deepEqual(merged[0], { id: 'Old-Model-1-128k', label: 'Старая', available: false, load: unknownLoad });

    // the catalogue names DeepSeek-V4.1-Flash-1017, the config the same id: one entry, no context invented
    await h.api('PUT', '/api/settings', { agents: { mock: { models: [{ id: 'DeepSeek-V4.1-Flash-1017', label: 'DeepSeek' }] } } });
    const deduped = (await h.api('GET', '/api/state')).body.agents.find((a) => a.id === 'mock').models.filter((m) => /^deepseek/i.test(m.id));
    assert.deepEqual(deduped, [{ id: 'DeepSeek-V4.1-Flash-1017', label: 'DeepSeek', available: true, load: unknownLoad }]);
    await h.api('PUT', '/api/settings', { agents: { mock: { models: [{ id: 'Old-Model-1-128k', label: 'Старая' }] } } });
    const info = (await h.api('GET', '/api/agents/mock/info')).body;
    assert.ok(info.catalog.at > 0 && info.catalog.error === null);
    assert.equal(info.models.length, merged.length);

    // the grades are the harness's own table (the CLI would validate ids it does not know): not in its settings file
    const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: 'hi' })).body;
    const settings = JSON.parse(fs.readFileSync(s.settingsPath, 'utf8'));
    assert.equal(settings.agents, undefined);
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((x) => x.id === s.id).status === 'idle');

    // a session pinned to a model the fresh catalogue does not list: a pick-model card instead of a doomed spawn
    await h.api('PATCH', `/api/sessions/${s.id}`, { model: 'Old-Model-1-128k' });
    await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'third' });
    const card = await waitFor(async () => (await h.api('GET', `/api/sessions/${s.id}/messages`)).body.find((m) => m.kind === 'error'));
    assert.equal(card.action, 'pick-model');
    assert.match(card.text, /Old-Model-1-128k/);
  } finally {
    await h.close();
  }
});

test('settings show fallback-only worker grades and preserve an explicit empty allowlist', async () => {
  const h = await startTestServer({ agents: { reserve: { launcher: 'mock', enabled: false,
    settings: { agents: { modelGradeFallbacks: { fast: ['Qwen-Demo-4'] } } } } } });
  try {
    const settings = async () => (await h.api('GET', '/api/settings')).body.agents.reserve;
    assert.deepEqual((await settings()).allowedGrades, ['fast']);
    assert.equal((await h.api('PUT', '/api/settings', { agents: { reserve: { allowedGrades: [] } } })).status, 200);
    assert.deepEqual((await settings()).allowedGrades, []);
  } finally { await h.close(); }
});

test('sub-agents by API: role grades, missing models, configured fallback and persisted strong grade', async () => {
  const agentsDir = path.join(root, 'агенты');
  fs.mkdirSync(agentsDir, { recursive: true });
  const profile = (name, extra) => fs.writeFileSync(path.join(agentsDir, `${name}.md`), `---\nname: ${name}\n${extra}---\nТело профиля.\n`);
  profile('code-reviewer-qwen', 'description: Reviews a diff and reports findings\napprovalMode: plan\ntools:\n  - read_file\n  - grep_search\n');
  profile('browser-explorer', 'description: Finds the code and the files behind a feature\napprovalMode: auto\ntools:\n  - read_file\n  - run_shell_command\n');
  profile('implementer', 'description: Implements one step of a task and runs its tests\napprovalMode: auto\ntools:\n  - read_file\n  - run_shell_command\n');
  const h = await startTestServer({ agents: { mock: { modelsDiscovery: discovery.agents.mock.modelsDiscovery, agentsDir } } });
  try {
    assert.equal((await h.api('PUT', '/api/settings', { agents: { mock: { modelGrades: GRADED } } })).status, 200);
    // a grade saved from the settings screen is accepted, including the new one
    const strong = (await h.api('GET', '/api/settings')).body.agents.mock.modelGrades.strong;
    assert.equal(strong, 'DeepSeek-V4.1-Flash-1017', 'the new grade is saved like any other');
    assert.equal((await h.api('PUT', '/api/settings', { agents: { mock: { modelGrades: { turbo: 'x' } } } })).status, 400, 'an unknown grade is still a typo');
    await h.api('POST', '/api/agents/mock/models/refresh');

    const caller = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root })).body;
    const hdr = { 'x-harness-session': caller.id };
    const child = async (body) => {
      const r = await h.api('POST', '/api/agent/worker_run', body, hdr);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.sessionId;
    };
    const modelOf = async (sid) => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === sid).model;
    // the profile names the role and the grade it works on; a caller's model as the fallback needs its own profile
    assert.equal(await modelOf(await child({ profile: 'code-reviewer-qwen', spec: '#done ок' })), 'GLM-5.3-Flash', 'a reviewer runs on the review grade');
    const author = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, model: GRADED.review })).body;
    const other = await h.api('POST', '/api/agent/worker_run',
      { profile: 'code-reviewer-qwen', spec: '#done Независимое ревью' }, { 'x-harness-session': author.id });
    assert.equal(other.status, 200);
    const reviewer = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === other.body.sessionId);
    assert.equal(reviewer.readOnly, true);
    assert.notEqual(reviewer.model, author.model);
    assert.ok([GRADED.default, GRADED.fast].includes(reviewer.model));
    assert.equal(await modelOf(await child({ profile: 'browser-explorer', spec: '#done нашёл' })), 'Qwen-Demo-4', 'search runs on fast');
    assert.equal(await modelOf(await child({ profile: 'implementer', spec: '#done сделал' })), 'DeepSeek-V4.1-Flash-1017', 'no role: the default grade');
    // an explicit id keeps the catalogue spelling; a context suffix is the same model
    assert.equal(await modelOf(await child({ profile: 'implementer', model: 'deepseek-v4.1-flash-1017', spec: '#done ок' })), 'DeepSeek-V4.1-Flash-1017');

    // Missing grade blocks before any new worker exists.
    assert.equal((await h.api('PUT', '/api/settings', { agents: { mock: { modelGrades: { ...GRADED, review: 'Gone-Model-9-128k' } } } })).status, 200);
    await h.api('POST', '/api/agents/mock/models/refresh');
    const count = (await h.api('GET', '/api/state')).body.sessions.length;
    const refused = await h.api('POST', '/api/agent/worker_run', { model: 'review', spec: '#done ок' }, hdr);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal((await h.api('GET', '/api/state')).body.sessions.length, count);
    assert.equal((await h.api('PUT', '/api/settings', { agents: { mock: {
      allowedGrades: ['review'], modelGradeFallbacks: { review: ['Qwen-Demo-4', 'GLM-5.3-Flash'] },
    } } })).status, 200);
    assert.equal(await modelOf(await child({ model: 'review', spec: '#done ок' })), 'Qwen-Demo-4');
  } finally {
    await h.close();
  }
});

test('"model not present" failure: pick-model action and an automatic re-discovery', async () => {
  const h = await startTestServer(discovery);
  try {
    // The first real use discovers the catalogue, then holds an explicit unavailable selection.
    const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, model: 'Gone-Model-9-128k', prompt: 'hi' })).body;
    const err = await waitFor(async () => (await h.api('GET', `/api/sessions/${s.id}/messages`)).body.find((m) => m.kind === 'error'), { what: 'failure' });
    assert.equal(err.action, 'pick-model');
    assert.match(err.text, /Gone-Model-9-128k.+Доступные модели/);
    await waitFor(() => fs.existsSync(path.join(h.dataDir, 'chats', 'helper', 'discovery', 'mock', 'discovery.log')), { what: 'automatic discovery' });
    const info = await waitFor(async () => {
      const i = (await h.api('GET', '/api/agents/mock/info')).body;
      return i.catalog.at ? i : null;
    }, { what: 'catalogue' });
    assert.deepEqual(info.models.filter((m) => m.available).map((m) => m.id).sort(), [...IDS].sort());
    assert.equal(info.models.find((m) => m.id === 'Gone-Model-9-128k'), undefined, 'a rejected model was never seen at init');
  } finally {
    await h.close();
  }
});

test('discovery tries the light run (quickArgs) first, the full one only if it found nothing; stderr warnings are not the error', async () => {
  const argvFile = path.join(root, 'discovery-argv.ndjson');
  const empty = path.join(root, 'no-models.txt');
  fs.writeFileSync(empty, 'нет моделей\n');
  Object.assign(process.env, { MOCK_AGENT_ARGV_FILE: argvFile, MOCK_AGENT_SAFE_NO_SLASH: '1', MOCK_AGENT_MCP_WARNING: '1' });
  const h = await startTestServer({ agents: { mock: { modelsDiscovery: { prompt: '/models', maxAgeHours: 24 }, quickArgs: ['--safe-mode'] } } });
  try {
    const found = (await h.api('POST', '/api/agents/mock/models/refresh')).body;
    assert.ok(!found.error && found.models.some((m) => m.id === IDS[0]), JSON.stringify(found));
    const runs = fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv);
    assert.deepEqual(runs.map((a) => a.includes('--safe-mode')), [true, false], 'light run first, then the full one');

    process.env.MOCK_AGENT_MODELS_FILE = empty; // the CLI answers, but with no model ids
    const failed = (await h.api('POST', '/api/agents/mock/models/refresh')).body;
    assert.equal(failed.error, 'в ответе нет id моделей', 'the java-lsp warning is not shown as the reason');
  } finally {
    for (const k of ['MOCK_AGENT_ARGV_FILE', 'MOCK_AGENT_SAFE_NO_SLASH', 'MOCK_AGENT_MCP_WARNING', 'MOCK_AGENT_MODELS_FILE']) delete process.env[k];
    await h.close();
  }
});

test('discovery that times out: its own timeout, no second full run after it, a calm `timedOut` status with the config list kept', async () => {
  const argvFile = path.join(root, 'discovery-slow-argv.ndjson');
  Object.assign(process.env, { MOCK_AGENT_ARGV_FILE: argvFile, MOCK_AGENT_MODELS_SILENT: '1' });
  // firstEventTimeoutMs of a chat stays long: discovery waits by modelsDiscovery.timeoutMs
  const h = await startTestServer({ agents: { mock: { modelsDiscovery: { prompt: '/models', maxAgeHours: 24, timeoutMs: 2000 }, quickArgs: ['--safe-mode'], firstEventTimeoutMs: 600000, models: [{ id: 'Config-Model-1-128k' }] } } });
  try {
    const started = Date.now();
    const r = (await h.api('POST', '/api/agents/mock/models/refresh')).body;
    assert.ok(Date.now() - started < 20000, 'the discovery timeout, not the chat one');
    assert.deepEqual([r.error, r.timedOut], ['CLI не ответил за 2 с', true]);
    assert.ok(r.models.some((m) => m.id === 'Config-Model-1-128k'), 'the config list is still offered');
    const runs = fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv);
    assert.deepEqual(runs.map((a) => a.includes('--safe-mode')), [true], 'the full run with every MCP server is not tried after a timeout');
    const info = (await h.api('GET', '/api/agents/mock/info')).body.catalog;
    assert.deepEqual([info.error, info.timedOut], ['CLI не ответил за 2 с', true]);
  } finally {
    for (const k of ['MOCK_AGENT_ARGV_FILE', 'MOCK_AGENT_MODELS_SILENT']) delete process.env[k];
    await h.close();
  }
});

test('tests never start a real CLI in the background: model discovery of a non-mock agent waits for an explicit refresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'real-cli-'));
  const marker = path.join(dir, 'started');
  const script = path.join(dir, 'fake-cli.js');
  fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, '1');\n`);
  const h = await startTestServer({ agents: { real: { launcher: 'qwen', label: 'Real CLI', command: [process.execPath, script], approvalMode: 'acceptEdits', approvalModes: ['acceptEdits'], modelsDiscovery: { prompt: '/models', maxAgeHours: 24 } } } });
  try {
    assert.equal(process.env.HARNESS_TEST_NO_REAL_CLI, '1');
    await h.api('GET', '/api/state');
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(!fs.existsSync(marker), 'no background run of the real CLI');
  } finally {
    await h.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
