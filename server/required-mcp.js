const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const expectSchema = { type: 'object', additionalProperties: false, required: ['path', 'op', 'value'], properties: {
  path: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' } },
  op: { type: 'string', enum: ['equals'] }, value: { type: ['boolean', 'string', 'number', 'null'] },
} };

function validExpectation(test) {
  return test && test.op === 'equals' && Object.keys(test).every((key) => ['path', 'op', 'value'].includes(key)) &&
    Array.isArray(test.path) && test.path.length >= 1 && test.path.length <= 8 &&
    test.path.every((key) => typeof key === 'string' && /^[\w-]{1,80}$/.test(key) &&
      !/^(?:constructor|prototype|__proto__)$|password|credential|secret|authorization|token|api[_-]?key|cookies?/i.test(key)) &&
    (test.value === null || typeof test.value === 'boolean' || Number.isFinite(test.value) || typeof test.value === 'string' && test.value.length <= 300);
}

export const requiredMcpSchema = { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: false,
  properties: { server: { type: 'string', pattern: '^[a-zA-Z0-9_.-]{1,96}$' }, tool: { type: 'string', pattern: '^[a-zA-Z0-9_.-]{1,128}$' }, expect: expectSchema }, required: ['server'] } };

export function planMcp(value, field = 'requiredMcp') {
  if (value === undefined) return [];
  const valid = (name, max) => typeof name === 'string' && name.length <= max && /^[\w.-]+$/.test(name) && !name.includes('__');
  if (!Array.isArray(value) || value.length > 16 || value.some((row) => !row || !valid(row.server, 96) ||
    row.server === 'harness' || Object.keys(row).some((key) => !['server', 'tool', 'expect'].includes(key)) ||
    Object.hasOwn(row, 'expect') && !validExpectation(row.expect) ||
    Object.hasOwn(row, 'tool') && !valid(row.tool, 128))) fail(400, 'Неверный ' + field);
  const requirements = value.map(({ server, tool, expect }) => ({ server, ...(tool && { tool }),
    ...(expect && { expect: { path: expect.path, op: 'equals', value: expect.value } }) }));
  return [...new Map(requirements.map((r) => [JSON.stringify(r), r])).values()].sort((a, b) =>
    a.server.localeCompare(b.server) || (a.tool ?? '').localeCompare(b.tool ?? ''));
}

function parseJson(value) {
  if (typeof value !== 'string') return value;
  if (value.length > 32768) return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

const negative = (body) => body?.isError === true || !!body?.error || body?.ok === false || body?.valid === false ||
  body?.passed === false || body?.verdict === false || typeof body?.verdict === 'string' &&
    /^(?:fail(?:ed|ure)?|invalid|reject(?:ed)?|denied|changes_requested|not_passed|negative|false)$/i.test(body.verdict.trim());

// Store only assertion outcomes, never the payload of an authenticated external tool.
export function mcpResultReceipt(requirements, call, event, transportState) {
  const relevant = requirements.filter((row) => row.tool ? call === 'mcp__' + row.server + '__' + row.tool : call.startsWith('mcp__' + row.server + '__'));
  if (!relevant.length) return null;
  const bodies = [];
  let incomplete = false;
  function collect(raw, depth = 0) {
    if (depth > 4 || bodies.length >= 32) { incomplete = true; return; }
    const body = parseJson(raw);
    if (!body || typeof body !== 'object') { if (typeof raw === 'string' && raw.length > 32768) incomplete = true; return; }
    bodies.push(body);
    if (body.structuredContent !== undefined) collect(body.structuredContent, depth + 1);
    const blocks = Array.isArray(body) ? body : body.content;
    if (Array.isArray(blocks)) {
      if (blocks.length > 32) incomplete = true;
      for (const block of blocks.slice(0, 32)) {
        if (block?.type === 'text') collect(block.text, depth + 1);
        else if (block?.type === 'content' && block.content?.type === 'text') collect(block.content.text, depth + 1);
      }
    }
  }
  collect(event.observation);
  collect(event.resultBlocks ?? event.output);
  const indeterminate = incomplete || bodies.some((body) => typeof body.verdict === 'string' &&
    /^(?:unknown|inconclusive|pending|not_checked|unavailable)$/i.test(body.verdict.trim()));
  const state = bodies.some(negative) ? 'failed' : indeterminate && transportState === 'passed' ? 'unknown' : transportState;
  const assertions = {};
  for (const { expect } of relevant) {
    if (!expect) continue;
    const values = bodies.map((body) => expect.path.reduce((obj, key) =>
      obj != null && typeof obj === 'object' && Object.hasOwn(obj, key) ? obj[key] : undefined, body)).filter((value) => value !== undefined);
    assertions[JSON.stringify(expect)] = !values.length ? 'unknown' : values.every((value) => value === expect.value) ? 'passed' : 'failed';
  }
  return { call, state, ...(Object.keys(assertions).length && { assertions }) };
}

export function requiredMcpFacts(requirements, permission, worker, messages = []) {
  const calls = new Map();
  for (const msg of messages) {
    const receipt = msg.tool?.mcpReceipt;
    if (!receipt || !worker || msg.kind !== 'tool' || !msg.id || !msg.turn || !msg.tool.evidenceLease ||
      msg.sessionId !== worker.id || receipt.attemptId !== (worker.plan?.attemptId ?? worker.mcpAttemptId) || receipt.revision !== (worker.plan?.revision ?? 1)) continue;
    calls.set(receipt.call, { state: receipt.state, assertions: receipt.assertions, observation: msg.id, turn: msg.turn, attemptId: receipt.attemptId });
  }
  return requirements.map((req) => {
    const { available, permissionReason } = permission(req.server);
    const denied = !available && !['not_agent_connection', 'observed_only', 'overridden'].includes(permissionReason);
    const prefix = 'mcp__' + req.server + '__';
    const observations = [...calls].filter(([name]) => req.tool ? name === prefix + req.tool : name.startsWith(prefix))
      .map(([name, { assertions, ...row }]) => [name, { ...row, state: row.state === 'passed' && req.expect
        ? assertions?.[JSON.stringify(req.expect)] ?? 'unknown' : row.state }]);
    const result = observations.findLast(([, row]) => row.state === 'passed') ?? observations.at(-1);
    if (denied) return { ...req, state: 'denied', permissionReason };
    return result ? { ...req, ...result[1], calledTool: result[0].slice(prefix.length) } : { ...req, state: 'unknown' };
  });
}
