#!/usr/bin/env node
// Fake GigaCode-like CLI for tests and demos. Emits Gemini-style stream-json on stdout.
//   mock-agent.js [--resume <id>] -p <prompt> --approval-mode <m> --output-format stream-json [--model <id>]  (GigaCode argv)
// Prompt directives (ignored in messages delivered from other sessions, i.e. prompts starting "[harness] Message from"):
//   #spawn <spec>   worker_start({ spec, task: true })          #done <summary>  worker_done(done)   #fail  worker_done(failed)
//   #ask <q> | <option> | ...   ask({ question, options })   #crash  exit 1 with stderr   #silent [ms]  sleep, no output
//   #slow           stream slowly for ~5 s          #raw   print two non-JSON lines
//   #nooutput       stderr only, exit 0 (silent failure)   #warn  stderr warning on a normal run
//   #auth [ms]      login link on stderr, a wait (default 2000 ms), then a normal run
//   #run <profile> <spec>   worker_run (a sub-agent in its own chat); waits, then says "worker_run result: <summary>"
//   #runwt <profile> <spec> the same in a new worktree (a persistent child)
//   #cutagent <type> <prompt>  agent(), then gives up on the call; #waitagent  agent() and long-polls it like the bridge
//   #hang <ms>      the step works on its own (no output) for that long — a command of its own
//   #usage          an assistant step with usage   #deny <tool>    a tool call the CLI denies in headless mode   #question <q> | <option> | ...   its own question tool
// "/model <unknown-id>" answers with the catalogue of test/fixtures/mock.models.txt (GigaCode 26.11 has no /models,
// whose text reaches the model as a prompt); --model outside that list fails like GigaCode (stderr, exit 1).
// MOCK_AGENT_ARGV_FILE: appends { argv (incl. node flags), env (GIGACODE_*, settings path, MCP_SECRET_*) } per run.
// Harness API through mcp/harness-mcp.js (env HARNESS_*; retries while the harness restarts). Turn counts per session id live in
// MOCK_AGENT_STATE_DIR (default <tmp>/harness-mock-agent), so --resume answers "resumed <id>, turn N".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { api, askAndWait, runAndWait } from '../mcp/harness-mcp.js';

const argv = process.argv.slice(2);
const opt = (...names) => {
  for (const n of names) {
    const i = argv.indexOf(n);
    if (i >= 0) return argv[i + 1];
  }
  return undefined;
};
let prompt = (opt('-p', '--prompt') ?? '').trim();
const fileRef = prompt.match(/^Полный текст сообщения: (.+)$/m);
if (fileRef) {
  // a long message comes as a file; like GigaCode's read_file, only the workspace dirs (cwd + --include-directories) are readable
  const dirs = [process.cwd(), ...argv.flatMap((a, i) => (a === '--include-directories' ? [argv[i + 1]] : []))];
  const rel = (d) => path.relative(path.resolve(d), path.resolve(fileRef[1].trim()));
  if (!dirs.some((d) => !rel(d).startsWith('..') && !path.isAbsolute(rel(d)))) {
    process.stderr.write(`Error: File path must be within one of the workspace directories: ${fileRef[1]}\n`);
    process.exit(1);
  }
  prompt = fs.readFileSync(fileRef[1].trim(), 'utf8').trim();
}
const resume = opt('--resume');
// the backend catalogue, as GigaCode's /models prints it (shared with the parser test)
const MODELS_FILE = process.env.MOCK_AGENT_MODELS_FILE || new URL('../test/fixtures/mock.models.txt', import.meta.url);
let modelsText = '| ID | context |\n|----|---------|\n| Mock-Model-1-128k | 128k |\n';
try { modelsText = fs.readFileSync(MODELS_FILE, 'utf8'); } catch {}
const catalogue = [...modelsText.matchAll(/^\|\s*([A-Za-z0-9][\w.-]*-[\w.-]*)\s*\|/gm)].map((m) => m[1]);
const model = opt('--model') || catalogue[0] || 'mock-model';
const baseModel = (id) => id.replace(/-\d+[km]$/i, '');
const knownModel = (id) => catalogue.some((candidate) => baseModel(candidate) === baseModel(id));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (o) => process.stdout.write(`${JSON.stringify({ ...o, timestamp: new Date().toISOString() })}\n`);
let actionSandbox = null;
try { actionSandbox = JSON.parse(fs.readFileSync(process.env.MOCK_AGENT_SETTINGS_PATH || '', 'utf8')).tools?.sandbox ?? null; } catch {}

// tests: record exactly what the harness passed (argv, settings/identity env), like a real GigaCode run would see it
if (process.env.MOCK_AGENT_ARGV_FILE) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(GIGACODE_|MOCK_AGENT_SETTINGS|MCP_SECRET_|HARNESS_SESSION_ID|HARNESS_AGENT_TYPE|HARNESS_PARENT_)/.test(k)));
  fs.appendFileSync(process.env.MOCK_AGENT_ARGV_FILE, `${JSON.stringify({ argv: [...process.execArgv, ...process.argv.slice(1)], env, actionSandbox })}\n`);
}
// MOCK_AGENT_MODELS_SILENT: a cold start that says nothing for a long time (a loaded machine, many MCP servers)
if (prompt === '/models' && process.env.MOCK_AGENT_MODELS_SILENT) await sleep(120000);

const delivered = prompt.startsWith('[harness] Message from');
// harness preamble lines (they may quote chat titles, i.e. other prompts) are not directives
const lines = delivered ? [] : prompt.split(/\r?\n/).flatMap((line, index, input) => {
  if (line.startsWith('[harness]')) return [];
  if (input[index - 1] !== '[harness] Сообщение агента:') return [line];
  try {
    const mail = JSON.parse(line);
    if (mail?.role === 'agent' && typeof mail.text === 'string') return mail.kind === 'message' ? mail.text.split(/\r?\n/) : [];
  } catch { /* a literal header is not a Harness envelope */ }
  return [line];
});
const has = (re) => lines.some((l) => re.test(l));

// like GigaCode: /models lists «X-262k», the CLI takes «X» (the listed id itself is accepted too, for older tests)
if (opt('--model') && catalogue.length && !knownModel(model)) {
  // GigaCode's fatal error for a renamed/removed model: nothing on stdout, exit 1
  process.stderr.write(`An unexpected critical error occurred:\nError: The selected model '${model}' is not present in the current backend catalogue\n`);
  process.exit(1);
}
if (has(/#toolerror\b/)) {
  // an MCP tool error that quotes its arguments — words like «permission», «запрещён» inside are not a CLI denial
  emit({ type: 'tool_use', tool_name: 'mcp__harness__agent', tool_id: 'err_1', parameters: { prompt: 'Права MCP: есть ли разрешения; если доступ запрещён — отметь' } });
  emit({ type: 'tool_result', tool_id: 'err_1', status: 'error', output: 'MCP tool \'agent\' reported tool error: {"prompt":"Права MCP: есть ли разрешения (permission); если доступ запрещён — отметь"} with response: {"error":"boom"}' });
}
if (has(/#notoolresult\b/)) {
  // a built-in sub-agent call whose result never comes before the turn ends (seen on the target: cards spinning forever)
  emit({ type: 'tool_use', tool_name: 'agent', tool_id: 'lost_1', parameters: { subagent_type: 'general-purpose', prompt: 'проверка' } });
}
if (has(/#sandboxtool\b/)) {
  // the run starts, but a command inside the sandbox fails (seen on the target: Windows, hardlink ACLs unsupported)
  emit({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'sbt_1', parameters: { command: 'git status' } });
  emit({ type: 'tool_result', tool_id: 'sbt_1', status: 'error', output: 'GigaCode sandbox: acl-object-hardlink (Win32 50)' });
  if (has(/#sandboxexit\b/)) {
    // The operation has been called and the tool result is on the wire, but there is no turn result.
    await new Promise(resolve => process.stdout.write('', resolve));
    process.exit(0);
  }
}
if (has(/#sandboxfail\b/)) {
  if (actionSandbox) {
    process.stderr.write(`Error: Failed to start the action sandbox '${actionSandbox}': sandbox runtime is not available on this machine\n`);
    process.exit(1);
  }
}
if (has(/#(?:sandboxinfra|sandboxquote|ordinary125)\b/)) {
  const problem = 'GigaCode sandbox: acl-object-hardlink (Win32 50)';
  const command = has(/#sandboxquote\b/) ? `echo "${problem}"` : 'git status';
  emit({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'sandbox125', parameters: { command } });
  emit({ type: 'tool_result', tool_id: 'sandbox125', status: 'error',
    output: `${has(/#ordinary125\b/) ? 'Ordinary command failure' : problem}\nExit Code: 125` });
  if (has(/#sandboxinfra\b/) && actionSandbox) await sleep(1800);
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'continued after shell result' }] } });
}
// commit/PR message requests (first line HARNESS_GENERATE_MESSAGE): #genfail in the changes = the CLI rejects
// --safe-mode before any output (the harness retries without it); #gengarbage = an answer that is not JSON
const generate = prompt.split(/\r?\n/)[0].trim() === 'HARNESS_GENERATE_MESSAGE';
if (generate && prompt.includes('#genfail') && argv.includes('--safe-mode')) {
  process.stderr.write('Error: unknown option --safe-mode\n');
  process.exit(1);
}
if (has(/#nopartial\b/) && argv.includes('--include-partial-messages')) {
  // an older CLI: yargs strict mode rejects the flag before any output
  process.stderr.write('Unknown argument: include-partial-messages\n');
  process.exit(1);
}
// #crashalways: this and every later turn of the session crash (the harness's automatic continuation gives up)
const stickyDir = process.env.MOCK_AGENT_STATE_DIR || path.join(os.tmpdir(), 'harness-mock-agent');
const sticky = resume && path.join(stickyDir, `${resume.replace(/[^\w-]/g, '_')}.crash`);
if (sticky && has(/#crashalways\b/)) { fs.mkdirSync(stickyDir, { recursive: true }); fs.writeFileSync(sticky, '1'); }
// #busy <name> <n>: the first n starts collide (ExtensionStoreBusyError); #busylock: GigaCode's stale-lock error instead;
// #busysecret: its protected storage (secrets) is unavailable — the same race, another message
const busy = lines.map((l) => l.match(/^\s*#busy(lock|secret)?\s+(\S+)\s+(\d+)/)).find(Boolean);
if (busy) {
  const counter = path.join(stickyDir, `busy-${busy[2]}`);
  fs.mkdirSync(stickyDir, { recursive: true });
  const n = Number(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8') : 0);
  if (n < Number(busy[3])) {
    fs.writeFileSync(counter, String(n + 1));
    if (busy[1] === 'secret') process.stderr.write('An unexpected critical error occurred:\nSecretPersistenceError: GigaCode protected storage is unavailable.\n    at EncryptedFilePayloadStore.replace (file:///C:/Program%20Files/.gigacode/lib/chunks/c-MLJJDN3T.js:8:3304)\n');
    else if (busy[1]) process.stderr.write('Error: Unable to update lock within the stale threshold\n    at file:///C:/Program%20Files/.gigacode/lib/chunks/c-TD633MIT.js:4:12738\n    at FSReqCallback.oncomplete (node:fs:196:5)\n');
    else process.stderr.write('An unexpected critical error occurred:\nExtensionStoreBusyError: Extension store is busy at C:\\Users\\u\\.gigacode\\extension-store.\n');
    process.exit(1);
  }
}
// #overflow: the backend refuses a prompt longer than the model's window (a retry sends the same too-long prompt again)
const overflowSticky = resume && path.join(stickyDir, `${resume.replace(/[^\w-]/g, '_')}.overflow`);
if (overflowSticky && has(/#overflowalways\b/)) { fs.mkdirSync(stickyDir, { recursive: true }); fs.writeFileSync(overflowSticky, '1'); }
if (has(/#overflow\b/) || (overflowSticky && fs.existsSync(overflowSticky))) {
  process.stderr.write('Internal error: 400 Prefill server error (400 Bad Request): {"object":"error","message":"The input (308641 tokens) is longer than the model\'s context length (262144 tokens)."}\n');
  process.exit(1);
}
if (has(/#crash\b/) || (sticky && fs.existsSync(sticky))) {
  process.stderr.write('mock-agent: simulated crash (#crash)\n');
  process.exit(1);
}
if (has(/#nooutput\b/)) {
  // what GigaCode does when the package identity env is missing: stderr only, exit 0, no stdout
  process.stderr.write('GigaCode launcher error: the public launcher and standalone payload identities do not match\n');
  process.exit(0);
}
if (has(/#warn\b/)) process.stderr.write('Warning: MCP server(s) failed to start: java-lsp. Continuing with built-in tools\n');
if (has(/#auth\b/)) {
  // first run on a machine: the CLI asks for a browser login, waits, then starts normally
  process.stderr.write('Please open https://auth.example/device?code=ABCD-EFGH to sign in\n');
  const ms = lines.map((l) => l.match(/#auth\s+(\d+)/)).find(Boolean)?.[1];
  await sleep(Number(ms ?? 2000)); // `#auth <ms>`: how long the login takes
}
if (has(/#silent\b/)) {
  // a call that waits for a sub-agent (#waitagent) keeps the turn going on its own, sleeping after it
  const silentMs = Number(lines.map((l) => l.match(/#silent\s+(\d+)/)).find(Boolean)?.[1] ?? 120000);
  if (!has(/#waitagent\b/)) {
    await sleep(silentMs);
    process.exit(0);
  }
}

const stateDir = process.env.MOCK_AGENT_STATE_DIR || path.join(os.tmpdir(), 'harness-mock-agent');
fs.mkdirSync(stateDir, { recursive: true });
const sessionId = resume || randomUUID();
const stateFile = path.join(stateDir, `${sessionId.replace(/[^\w-]/g, '_')}.json`);
let turn = 1;
try { turn = JSON.parse(fs.readFileSync(stateFile, 'utf8')).turns + 1; } catch {}
fs.writeFileSync(stateFile, JSON.stringify({ turns: turn }));

let mcpServers = [];
const settingsFile = process.env.MOCK_AGENT_SETTINGS_PATH || process.env.GIGACODE_SYSTEM_SETTINGS_PATH;
try { mcpServers = Object.keys(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).mcpServers || {}); } catch {}

emit({ type: 'init', session_id: sessionId, model });
// GigaCode's real init (Qwen-Code style): what the harness records as the agent's "seen" info
emit({
  type: 'system', subtype: 'init', session_id: sessionId, model,
  // #noharness: the harness server failed to start in the CLI (no harness tools for the agent)
  mcp_servers: mcpServers.map((name) => ({ name, status: name === 'harness' && has(/#noharness\b/) ? 'failed' : 'connected' })),
  slash_commands: ['clear', 'full-task'], agents: ['general-purpose'], qwen_code_version: 'mock-1.0',
});
emit({ type: 'message', role: 'user', content: prompt });
if (generate) {
  const long = prompt.includes('#genlong') && JSON.stringify({ title: `PROJ-1 ${'Очень длинный заголовок '.repeat(10)}`, body: 'Длинное описание. '.repeat(100) });
  const answer = prompt.includes('#gengarbage') ? 'Не могу написать сообщение.' : long || 'Готово: {"title":"PROJ-1 Тестовое сообщение","body":"Что и зачем."}';
  emit({ type: 'message', role: 'assistant', content: answer, delta: true });
  emit({ type: 'result', status: 'success', result: answer, stats: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
}
// Git effects are fixture-only. A prompt cannot opt into the fixture.
const gitFixture = process.env.HARNESS_TEST_NO_REAL_CLI === '1' && process.env.MOCK_GIT_TEST_ROOT;
const gitCwd = gitFixture ? fs.realpathSync(process.cwd()) : null;
const fixturePath = gitFixture && gitCwd ? path.relative(gitFixture, gitCwd) : '';
const insideFixture = !!fixturePath && !fixturePath.startsWith('..') && !path.isAbsolute(fixturePath);
const candidateCommit = insideFixture && path.basename(gitCwd) === 'checkout' &&
  path.basename(path.dirname(gitCwd)).startsWith('harness-commit-') &&
  process.env.GIT_WORK_TREE === gitCwd && process.env.GIT_DIR === path.join(gitCwd, '.git') &&
  process.env.GIT_INDEX_FILE === path.join(gitCwd, '.git', 'index') && process.env.GIT_ALLOW_PROTOCOL === '';
const pushPermit = gitFixture && path.join(gitFixture, 'allow-mock-push');
const fixturePush = insideFixture && gitCwd === path.join(gitFixture, 'work') && fs.existsSync(pushPermit);
if (candidateCommit || fixturePush) {
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: candidateCommit ? '' : 'file' };
  const gitArgs = ['-c', 'core.hooksPath=' + path.join(gitFixture, 'no-hooks')];
  const run = (...args) => execFileSync('git', [...gitArgs, ...args], { encoding: 'utf8', windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'], env }).trim();
  let line;
  try {
    if (prompt.includes('#gitfail')) throw new Error('mock: отказано (#gitfail)');
    if (candidateCommit) {
      const message = prompt.match(/не меняй\):\n([\s\S]*?)\nВыполни:/)[1].trim();
      execFileSync('git', [...gitArgs, 'commit', '-q', '-F', '-'], { input: message, env, windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'] });
      const hash = run('rev-parse', 'HEAD');
      line = `RESULT: ${hash}`;
    } else {
      fs.unlinkSync(pushPermit);
      const urls = run('remote', 'get-url', '--push', '--all', 'origin').split(/\r?\n/);
      const origin = path.join(gitFixture, 'origin.git');
      if (urls.length !== 1 || !path.isAbsolute(urls[0]) || fs.realpathSync(urls[0]) !== origin ||
          run('--git-dir=' + origin, 'rev-parse', '--is-bare-repository') !== 'true') {
        throw new Error('mock: fixture origin is not the local bare repository');
      }
      run('push', '-q', '-u', 'origin', 'HEAD');
      line = `RESULT: OK ${run('rev-parse', '--abbrev-ref', 'HEAD')}`;
    }
  } catch (e) {
    line = `RESULT: ERROR ${String(e.message).split('\n')[0]}`;
  }
  emit({ type: 'message', role: 'assistant', content: `Сделано.\n${line}`, delta: true });
  emit({ type: 'result', status: 'success', result: `Сделано.\n${line}`, stats: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
}
// MOCK_AGENT_MCP_WARNING: GigaCode's stderr warning when one of its MCP servers did not start (exit 0, not an error)
if (process.env.MOCK_AGENT_MCP_WARNING) process.stderr.write('Warning: MCP server(s) failed to start: java-lsp. Continuing with built-in tools and any servers that did connect.\n');
// MOCK_AGENT_SAFE_NO_SLASH: a CLI whose --safe-mode has no slash commands (answers nothing useful)
if (prompt === '/models' && process.env.MOCK_AGENT_SAFE_NO_SLASH && argv.includes('--safe-mode')) {
  emit({ type: 'result', status: 'success', result: 'Unknown command', stats: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
}
if (prompt === '/models' && !process.env.MOCK_AGENT_MODELS_SILENT) {
  // since GigaCode 26.11 /models is not a command: the text reaches the model as a prompt and it answers prose
  const prose = `\`/models\` isn't a valid command — use \`/model\` to pick a model. The ones I can see (${model}, ${catalogue.filter((c) => c !== model).join(', ')}) come from the backend catalogue.`;
  emit({ type: 'message', role: 'assistant', content: prose, delta: true });
  emit({ type: 'result', status: 'success', result: prose, stats: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
}
{
  // GigaCode 26.11: `/model` prints the current model, and an unknown id makes it print the whole catalogue
  const want = prompt.match(/^\/model\s+(\S+)$/)?.[1];
  if (want) {
    const known = knownModel(want);
    const text = known
      ? `Model switched to ${want}.`
      : `Model '${want}' is not available in the current backend catalogue.\nAvailable models: ${catalogue.join(', ')}.\nModels are supplied by the GigaCode backend. Run /model without arguments to choose from the available models.`;
    emit({ type: 'message', role: 'assistant', content: text, delta: true });
    emit({ type: 'result', status: 'success', result: text, stats: { input_tokens: 1, output_tokens: 1 } });
    process.exit(0);
  }
  if (prompt === '/model') {
    const text = `Current model: ${model}\nUse "/model <model-id>" to switch models.`;
    emit({ type: 'message', role: 'assistant', content: text, delta: true });
    emit({ type: 'result', status: 'success', result: text, stats: { input_tokens: 1, output_tokens: 1 } });
    process.exit(0);
  }
}
if (prompt === '/context' || prompt === '/context detail') {
  if (process.env.MOCK_AGENT_CONTEXT_DELAY_MS) await sleep(Number(process.env.MOCK_AGENT_CONTEXT_DELAY_MS));
  if (prompt === '/context detail' && process.env.MOCK_AGENT_CONTEXT_ACK_ONLY) {
    const text = 'Command executed successfully.';
    emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    emit({ type: 'result', subtype: 'success', is_error: false, duration_api_ms: 0, num_turns: 0, result: text,
      usage: { input_tokens: 0, output_tokens: 0 }, stats: { tools: { totalCalls: 0 } } });
    process.exit(0);
  }
  // the shape of GigaCode's own answer (docs/GIGACODE-FACTS.md): a window line and indented categories
  const contextText = [
    '## Context Usage  ',
    '',
    '*No API response yet. Send a message to see actual usage.*',
    '',
    '**Estimated pre-conversation overhead**  ',
    `Model: ${model}  Context window: ${process.env.MOCK_AGENT_CONTEXT_WINDOW || '262.1k'} tokens  `,
    '',
    '  System prompt                       5.2k tokens (2.0%)  ',
    '  Built-in tools                     14.2k tokens (5.4%)  ',
    '  Memory files                       17.6k tokens (6.7%)  ',
    '  Skills                             13.6k tokens (5.2%)  ',
    '  Startup context                     1.2k tokens (0.4%)  ',
    '',
    ...(prompt === '/context detail' ? ['', 'Built-in tools', '  └ read_file      250 tokens', '',
      'Compaction thresholds', '  Effective window   242.1k tokens', '  Warn threshold   163.5k tokens',
      '  Auto threshold   183.5k tokens', '  Hard threshold   239.1k tokens', '  Current tier   safe',
      ...(process.env.MOCK_AGENT_CONTEXT_AUTO_OFF ? ['  Auto-compaction: off'] : [])]
      : ['*Run /context detail for per-item breakdown.*']),
  ].join('\n');
  emit({ type: 'message', role: 'assistant', content: contextText, delta: true });
  emit({ type: 'result', status: 'success', result: contextText, stats: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
}

async function say(text, delayMs = 0) {
  for (const chunk of text.match(/\S+\s*/g) || [text]) {
    emit({ type: 'message', role: 'assistant', content: chunk, delta: true });
    if (delayMs) await sleep(delayMs);
  }
}

let toolSeq = 0;
async function harness(tool, args, returnData = false) {
  const id = `call_${++toolSeq}`;
  emit({ type: 'tool_use', tool_name: `harness.${tool}`, tool_id: id, parameters: args });
  try {
    const data = tool === 'ask' ? await askAndWait(args) : await api('POST', `/api/agent/${tool}`, args); // ask waits for the answer, as through MCP
    emit({ type: 'tool_result', tool_id: id, status: 'success', output: JSON.stringify(data) });
    return returnData ? data : true;
  } catch (e) {
    emit({ type: 'tool_result', tool_id: id, status: 'error', output: e.message });
    return false;
  }
}

if (/^#harness-offline$/m.test(prompt)) {
  emit({ type: 'tool_use', tool_name: 'mcp__harness__agent', tool_id: 'mock_outage', parameters: {} });
  emit({ type: 'tool_result', tool_id: 'mock_outage', status: 'error', output: 'harness is not running (restarting?)' });
}
if (/^#native-fork$/m.test(prompt)) {
  emit({ type: 'tool_use', tool_name: 'fork', tool_id: 'mock_native_fork', parameters: { prompt: 'native fallback' } });
  await sleep(500);
}
const demoUi = process.env.HARNESS_DEMO_UI === '1';
const timedDemo = lines.map(line => /^#(longcmd|bgcmd)(?:\s+(\d{1,3}))?$/i.exec(line.trim())).find(Boolean)
  || (demoUi && lines.some(line => line.trim() === '#bgshell') ? [null, 'bgcmd', '45'] : null);
if (!demoUi) await say(resume ? `resumed ${sessionId}, turn ${turn}. ` : `Hello from mock agent, turn ${turn}. `);
if (!demoUi || (!timedDemo && !prompt.includes('[harness] Фоновая команда'))) {
emit({ type: 'tool_use', tool_name: 'read_file', tool_id: 'fake_1', parameters: { path: 'README.md' } });
emit({ type: 'tool_result', tool_id: 'fake_1', status: 'success', output: '# fake file content' });
}
if (has(/#mcp-proof\b/)) {
  emit({ type: 'tool_use', tool_name: 'mcp__fixture__validate', tool_id: 'validation_1', parameters: {} });
  emit({ type: 'tool_result', tool_id: 'validation_1', status: 'success', output: '{"valid":true}' });
}
if (lines.includes('#effecttool')) {
  const file = 'effect-tool.log';
  emit({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'effect_1', parameters: { command: 'append effect-tool.log' } });
  await new Promise(resolve => setTimeout(resolve, 2200));
  fs.appendFileSync(file, 'once\n');
  emit({ type: 'tool_result', tool_id: 'effect_1', status: 'success', output: 'Appended effect-tool.log' });
  await new Promise(resolve => setTimeout(resolve, 2500));
}
if (has(/#subagent\b/)) {
  // a built-in sub-agent (GigaCode `agent` tool): replay the reconstructed capture (its own session id and result dropped)
  const capture = new URL('../test/fixtures/gigacode.subagent.ndjson', import.meta.url);
  for (const line of fs.readFileSync(capture, 'utf8').split('\n').filter(Boolean)) {
    const { session_id, uuid, ...ev } = JSON.parse(line);
    if (ev.type !== 'result') emit(ev);
  }
}
if (has(/#subagentbg(steps)?\b/)) {
  // a built-in sub-agent started with run_in_background: the call answers at once, its result lands in its own file
  const capture = new URL('../test/fixtures/gigacode.subagent-background.ndjson', import.meta.url);
  const file = path.join(process.cwd(), 'subagent-bg.jsonl');
  const [call, result] = fs.readFileSync(capture, 'utf8').split('\n').filter((l) => l.trim() && !l.trim().startsWith('//')).map((l) => JSON.parse(l));
  const line = { ...result, message: { ...result.message, content: [{ ...result.message.content[0], content: result.message.content[0].content.replace(/output_file: .*/, `output_file: ${file}`) }] } };
  for (const { session_id, uuid, ...ev } of [call, line]) emit(ev);
  // #subagentbgsteps: it writes a step but never its result (its process went away with the parent's)
  const step = { type: 'assistant', message: { content: [{ type: 'text', text: 'Читаю маршруты miszh' }, { type: 'tool_use', id: 'bg_t1', name: 'read_file', input: { path: 'routes.ts' } }] } };
  const final = { type: 'result', subtype: 'success', is_error: false, result: 'Контракт miszh сверён: 2 маршрута, 3 схемы.' };
  fs.writeFileSync(file, has(/#subagentbgsteps\b/) ? `${JSON.stringify(step)}\n` : `${JSON.stringify(final)}\n`);
}

if (delivered) {
  // a message from another session is not «the current turn is over»: its directives run like any others
  await say(`Received: ${prompt.split('\n')[1]?.slice(0, 120) || ''}`);
  await directives((prompt.match(/^\s*#(?:waitagent|cutagent|agentmcp|spawn|runwt|run)\s+\S+\s+.+$/gm) || []).map((l) => l.trim()));
}
{
  // Timed demo commands never run the text supplied by the user. Each background
  // job owns a status file so two concurrent chats cannot settle one another.
  const demo = timedDemo;
  if (demo) {
    const background = demo[1].toLowerCase() === 'bgcmd';
    const seconds = Math.max(1, Math.min(120, Number(demo[2] ?? 30)));
    const id = 'mock_' + randomUUID().replaceAll('-', '');
    const command = 'demo-test --seconds ' + seconds;
    emit({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: id, parameters: { command, run_in_background: background } });
    if (background) {
      const out = path.join(stateDir, id + '.output');
      const status = path.join(stateDir, id + '.status');
      fs.writeFileSync(out, 'Старт демо-проверки\n');
      fs.writeFileSync(status, 'status: running\n');
      const { fileURLToPath } = await import('node:url');
      const child = spawn(process.execPath, [fileURLToPath(new URL('./mock-background.js', import.meta.url)), id, String(seconds)],
        { stdio: 'ignore', detached: true, windowsHide: true, shell: false });
      child.unref();
      const output = fs.readFileSync(new URL('../test/fixtures/gigacode.background-shell.txt', import.meta.url), 'utf8')
        .replace(/^id: .*/m, () => 'id: ' + id).replace(/^pid: .*/m, () => 'pid: ' + child.pid)
        .replace(/^output file: .*/m, () => 'output file: ' + out).replace(/^status file: .*/m, () => 'status file: ' + status);
      emit({ type: 'tool_result', tool_id: id, status: 'success', output });
      // Allow the runtime to observe the live parent/child relationship before the CLI exits.
      await sleep(process.platform === 'win32' ? 3500 : 800);
    } else {
      await sleep(seconds * 1000);
      emit({ type: 'tool_result', tool_id: id, status: 'success', output: Array.from({ length: seconds }, (_, i) =>
        'Проверка ' + (i + 1) + ' / ' + seconds).join('\n') + '\nГотово.' });
    }
  }
  // #bgshell [dead]: a shell command started in the background (the launch answer as GigaCode words it); its status
  // file says «running» and the test settles it. Its pid is the harness's (alive) — or one that is gone («dead»)
  const m = prompt.match(/#bgshell(?: (dead))?/);
  if (m && !timedDemo) {
    const out = path.join(process.cwd(), 'shell-mock.output');
    const status = path.join(process.cwd(), 'shell-mock.status');
    fs.writeFileSync(out, '[INFO] Scanning for projects...\n[INFO] Tests run: 42, Failures: 0\n');
    fs.writeFileSync(status, 'status: running\n');
    const launch = fs.readFileSync(new URL('../test/fixtures/gigacode.background-shell.txt', import.meta.url), 'utf8')
      .replace(/^pid: .*/m, `pid: ${m[1] ? 999999 : process.ppid}`).replace(/^output file: .*/m, `output file: ${out}`).replace(/^status file: .*/m, `status file: ${status}`);
    emit({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'bgsh_1', parameters: { command: 'mvn test', run_in_background: true } });
    emit({ type: 'tool_result', tool_id: 'bgsh_1', status: 'success', output: launch });
  }
}
// the harness told it the person cut its previous turn: it says so (the test sees the notice reached the agent)
if (prompt.includes('Твой предыдущий ход прерван')) await say(' (знаю, что был прерван)');
if (has(/#bigoutput\b/)) {
  emit({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'big_1', parameters: { command: 'cat big.log' } });
  emit({ type: 'tool_result', tool_id: 'big_1', status: 'success', output: `${'строка лога\n'.repeat(10000)}КОНЕЦ` });
}
const denialText = (tool) => `GigaCode requires permission to use "${tool}", but that permission was declined (non-interactive mode cannot prompt for confirmation).`;
const allowed = argv.flatMap((a, i) => (a === '--allowed-tools' ? [argv[i + 1]] : []));
const deny = lines.map((l) => l.match(/#deny\s+(\S+)(?:\s+(.+))?/)).filter(Boolean).pop();
if (deny) {
  // headless -p cannot ask for a confirmation: the CLI denies the call unless it is on --allowed-tools
  const command = deny[2]?.trim() || 'rm -rf build';
  const word = command.split('&&').map((x) => x.trim()).find((x) => !/^cd\s/i.test(x))?.split(/\s+/)[0];
  emit({ type: 'tool_use', tool_name: deny[1], tool_id: 'deny_1', parameters: { command } });
  if (allowed.includes(deny[1]) || allowed.includes(`${deny[1]}(${word})`)) emit({ type: 'tool_result', tool_id: 'deny_1', status: 'success', output: 'ok' });
  else emit({ type: 'tool_result', tool_id: 'deny_1', status: 'error', output: denialText(deny[1]) });
}
if (has(/#subdeny\b/)) {
  // a built-in sub-agent whose shell call is denied (its events carry parent_tool_use_id)
  emit({ type: 'tool_use', tool_name: 'agent', tool_id: 'sa_1', parameters: { subagent_type: 'java-reviewer', prompt: 'проверь' } });
  emit({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'sa_c1', parameters: { command: 'mvn -q test' }, parent_tool_use_id: 'sa_1' });
  emit({ type: 'tool_result', tool_id: 'sa_c1', status: 'error', output: denialText('run_shell_command'), parent_tool_use_id: 'sa_1' });
  emit({ type: 'tool_result', tool_id: 'sa_1', status: 'success', output: 'sub-agent done' });
}
const question = lines.map((l) => l.match(/#question\s+(.+)/)).filter(Boolean).pop();
if (question) {
  const [q, ...options] = question[1].split('|').map((x) => x.trim());
  emit({ type: 'tool_use', tool_name: 'ask_user_question', tool_id: 'q_1', parameters: { questions: [{ question: q, options: options.map((label) => ({ label })), multiSelect: false }] } });
  emit({ type: 'tool_result', tool_id: 'q_1', status: 'error', output: 'question tool is not available in non-interactive mode' });
}
// the turn's own work runs first (#hang), then the call waits: it must not be swallowed by the busy case below
const ownWork = lines.map((l) => l.match(/^#hang\s+(\d+)/)).filter(Boolean).pop();
if (ownWork) await sleep(Number(ownWork[1]));
// Let the test acknowledge the background result before the newer answer ends.
if (lines.includes('#wait-shell-receipt')) {
  const deadline = Date.now() + 15000;
  while (!fs.existsSync('shell-mock.received')) {
    if (Date.now() > deadline) throw new Error('Missing fixture acknowledgement');
    await sleep(30);
  }
}
// GigaCode reports usage per model step on its assistant events (input includes the cached part)
if (has(/#usagehigh\b/)) emit({ type: 'assistant', message: { role: 'assistant', content: [], usage: { input_tokens: 230000, total_tokens: 230000 } } });
if (has(/#usage\b/)) emit({ type: 'assistant', message: { role: 'assistant', content: [], usage: { input_tokens: 120000, output_tokens: 500, cache_read_input_tokens: 100000, total_tokens: 120500 } } });
if (has(/#raw\b/)) process.stdout.write('plain line 1\nplain line 2\n');
// #say <text>: that text as the answer (e.g. «тесты идут в фоне, жду результат»)
{ const m = prompt.match(/#say (.+)$/m); if (m) await say(` ${m[1].trim()}`); }
if (has(/#slow\b/)) await say('slow '.repeat(20), 250);

async function runSubagent(profile, spec, extra = {}) {
  // exactly what the harness MCP bridge does for worker_run: start, then long-poll (across harness restarts)
  const id = `run_${++toolSeq}`;
  emit({ type: 'tool_use', tool_name: 'harness.worker_run', tool_id: id, parameters: { profile, spec, ...extra } });
  try {
    const r = await runAndWait('worker_run', { profile, spec, ...extra });
    emit({ type: 'tool_result', tool_id: id, status: 'success', output: JSON.stringify(r) });
    return say(` worker_run result: ${r.summary}`);
  } catch (e) {
    emit({ type: 'tool_result', tool_id: id, status: 'error', output: e.message });
    return say(` worker_run failed: ${e.message}`);
  }
}

/** #cutagent <type> <prompt>: the same call, cut by the CLI before the sub-agent ends («Request timed out», as seen live). */
async function cutAgentTool(type, prompt) {
  const id = `agent_${++toolSeq}`;
  const args = { subagent_type: type, description: 'probe', prompt, approvalMode: 'plan' };
  emit({ type: 'tool_use', tool_name: 'mcp__harness__agent', tool_id: id, parameters: args });
  // started and waited for (awaitedBy) — then the CLI gives up on the call; a message to this caller ends that wait
  // first (the bridge returns at once), and a call already over is not cut once more
  const r = await api('POST', '/api/agent/agent', args);
  const s = await api('POST', '/api/agent/worker_inspect', { session_id: r.sessionId });
  if (s && !s.awaitedBy) {
    emit({ type: 'tool_result', tool_id: id, status: 'success', output: JSON.stringify({ status: 'background', sessionId: r.sessionId }) });
    return say(' agent call ended by a message to this chat');
  }
  emit({ type: 'tool_result', tool_id: id, status: 'error', output: 'Request timed out' });
  return say(' agent call timed out');
}

/** #waitagent <type> <prompt>: the call starts and long-polls like the bridge's own worker_run, so a reply to the caller
 *  ends this call at once instead of being queued behind it. A `#hang` after it comes first: the call then waits while
 *  THIS step is busy with its own work, and only chat.steerAfterMs can end that wait. */
async function waitAgentTool(type, prompt) {
  const id = `agent_${++toolSeq}`;
  const args = { subagent_type: type, description: 'probe', prompt };
  emit({ type: 'tool_use', tool_name: 'agent', tool_id: id, parameters: args });
  const busy = [...prompt.matchAll(/#hang\s+(\d+)/g)].pop();
  if (busy) await sleep(Number(busy[1]));
  try {
    const r = await runAndWait('agent', args);
    emit({ type: 'tool_result', tool_id: id, status: 'success', output: JSON.stringify(r) });
    return say(` agent result: ${r.summary}`);
  } catch (e) {
    emit({ type: 'tool_result', tool_id: id, status: 'error', output: e.message });
    return say(` agent failed: ${e.message}`);
  }
}

/** #agentlate <type> <prompt>: the same tool, ACP-style — the harness gets the call first, the stream line comes later and without arguments. */
async function lateAgentTool(type, prompt) {
  const id = `agent_${++toolSeq}`;
  const r = await api('POST', '/api/agent/agent', { subagent_type: type, description: 'probe', prompt, run_in_background: true });
  emit({ type: 'tool_use', tool_name: 'agent', tool_id: id, parameters: {} });
  emit({ type: 'tool_result', tool_id: id, status: 'success', output: JSON.stringify(r) });
  return say(' agent started late');
}

/** #agentmcp <type> <prompt>: the harness's `agent` MCP tool, its call reaching the stream under the bare name «agent». */
async function runAgentTool(type, prompt) {
  const id = `agent_${++toolSeq}`;
  const args = { subagent_type: type, description: 'probe', prompt };
  emit({ type: 'tool_use', tool_name: 'agent', tool_id: id, parameters: args });
  try {
    const r = await runAndWait('agent', args);
    emit({ type: 'tool_result', tool_id: id, status: 'success', output: JSON.stringify(r) });
    return say(` agent result: ${r.summary}`);
  } catch (e) {
    emit({ type: 'tool_result', tool_id: id, status: 'error', output: e.message });
    return say(` agent failed: ${e.message}`);
  }
}

const REST = [];
async function directives(list) {
  for (const l of list) {
    const am = l.match(/#agentmcp\s+(\S+)\s+(.+)/);
    if (am) { await runAgentTool(am[1], am[2].trim()); continue; }
    const late = l.match(/#agentlate\s+(\S+)\s+(.+)/);
    if (late) { await lateAgentTool(late[1], late[2].trim()); continue; }
    const cut = l.match(/#cutagent\s+(\S+)\s+(.+)/);
    if (cut) { await cutAgentTool(cut[1], cut[2].trim()); continue; }
    const wait = l.match(/#waitagent\s+(\S+)\s+(.+)/);
    if (wait) { await waitAgentTool(wait[1], wait[2].trim()); continue; }
    const m = l.match(/#spawn\s+(.+)/);
    const run = l.match(/#run\s+(\S+)\s+(.+)/);
    const runwt = l.match(/#runwt\s+(\S+)\s+(.+)/); // a sub-agent in a new worktree (persistent)
    if (m) await harness('worker_start', { spec: m[1].trim(), task: true });
    else if (runwt) await runSubagent(runwt[1], runwt[2].trim(), { worktree: 'new' });
    else if (run) await runSubagent(run[1], run[2].trim());
    else REST.push(l);
  }
}
await directives(lines);
const rest = REST;
const restText = rest.join('\n');
// the last occurrence wins: a worker preamble echoes the task title before the prompt itself
const last = (re) => [...restText.matchAll(re)].pop();
const promptTail = restText.split(/\r?\n\s*\r?\n/).at(-1) || '';
for (const [, question] of promptTail.matchAll(/#ask-optional\s+([^\n]+)/g)) {
  await harness('ask', { question: question.trim(), blocking: false });
}
if (/#after-optional\b/.test(promptTail)) await say('continued independent work');
const ask = last(/#ask\s+([^\n]+)/g);
const technical = last(/#ask-technical ([\w.-]+) ([\w.,-]+) ([^\n]+)/g);
const done = last(/#done\b([^\n]*)/g);
// harness review loop: a reviewer answers by round (approve from round M on); a worker "fixes" findings and reports again
const review = last(/#reviewer round=(\d+) approve-at=(\d+)/g);
if (review) {
  const approved = Number(review[1]) >= Number(review[2]);
  await harness('worker_done', {
    status: 'done',
    reviewAttempt: [...prompt.matchAll(/reviewAttempt: "([^"]+)"/g)].pop()?.[1],
    summary: approved ? 'Замечаний нет.\nVERDICT: APPROVED' : `HIGH: нет проверки на null (раунд ${review[1]}).\nVERDICT: CHANGES_REQUESTED`,
  });
} else if (/снова вызови worker_done/.test(restText)) {
  await harness('worker_done', { summary: 'исправлено по замечаниям ревью', status: 'done' });
} else if (technical) {
  const [, fact_key, sources, question] = technical;
  const result = await harness('ask', { question, answer_authority: 'technical', fact_key, source_nodes: sources.split(',') }, true);
  if (result?.answer) {
    const attemptId = [...prompt.matchAll(/attemptId: "([^"]+)"/g)].pop()?.[1];
    await harness('worker_done', { status: 'done', summary: result.answer, attemptId, criteria: ['confirmed fact'] });
  }
} else if (ask) {
  const [question, ...options] = ask[1].split('|').map((x) => x.trim());
  await harness('ask', { question, ...(options.length ? { options } : {}) });
}
else if (/#fail\b/.test(restText)) {
  const attemptId = [...prompt.matchAll(/attemptId: "([^"]+)"/g)].pop()?.[1];
  await harness('worker_done', { summary: 'mock failure', status: 'failed', attemptId });
}
else if (done) {
  const attemptId = [...prompt.matchAll(/attemptId: "([^"]+)"/g)].pop()?.[1];
  const criteriaBlock = prompt.match(/Критерии приёмки:\r?\n([\s\S]*?)(?:\r?\n\r?\n|$)/)?.[1];
  const criteria = criteriaBlock?.split(/\r?\n/).map((line) => line.replace(/^- /, ''));
  await harness('worker_done', { summary: done[1].trim() || 'completed', status: 'done', attemptId, criteria });
}

// #hang <ms>: the step works on its own (no call, no output) and ends when it ends — a command of its own, say
const hang = last(/(?<!\\n)#hang\s+(\d+)/g); // the caller's own work (a #hang inside a sub-agent's spec is the sub-agent's)
if (hang && !ownWork) await sleep(Number(hang[1]));

if (!demoUi) await say(' Done.');
else if (timedDemo) await say(timedDemo[1].toLowerCase() === 'bgcmd' ? 'Проверка идёт в фоне. Можно продолжать чат.' : 'Проверка завершена.');
else if (!prompt.includes('[harness] Фоновая команда') && !has(/#(?:slow|subagent|bigoutput|ask)\b/)) await say('Демоответ. Для работы с кодом выберите настроенного агента.');
emit({ type: 'result', status: 'success', stats: { input_tokens: 10, output_tokens: 5, tool_calls: toolSeq + 1 } });
// GigaCode lingers after result (MCP servers shutting down, chat recording, telemetry)
if (has(/#linger\b/)) await sleep(20000);
