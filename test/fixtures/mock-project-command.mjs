// Called only by plan-unconfigured-check.test.js in a new temporary Git project.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { api } from '../../mcp/harness-mcp.js';

const prompt = process.argv[process.argv.indexOf('-p') + 1] ?? '';
const current = process.cwd();
const tree = process.env.MOCK_CHECK_WORKTREES;
const emit = message => console.log(JSON.stringify(message));
const reviewer = /reviewAttempt: "/.test(prompt);
const writer = !reviewer && prompt.includes('local check fixture');
if (tree && process.env.HARNESS_TEST_NO_REAL_CLI === '1' && process.env.MOCK_FINAL_EDIT === '1' &&
    path.dirname(tree) === path.dirname(current) && prompt.includes('План: принято 2 из 2') &&
    !fs.existsSync(path.join(tree, 'edited'))) {
  const [folder] = fs.readdirSync(tree);
  const file = path.join(tree, folder, 'ledger.cjs');
  emit({ type: 'init', session_id: randomUUID() });
  emit({ type: 'tool_use', tool_name: 'edit', tool_id: 'edit', parameters: { file_path: file } });
  fs.appendFileSync(file, '// last correction\n');
  fs.writeFileSync(path.join(tree, 'edited'), '1', { flag: 'wx' });
  emit({ type: 'tool_result', tool_id: 'edit', status: 'success', output: 'ok' });
  emit({ type: 'result', status: 'success', result: 'changed after approval' });
} else if (tree && process.env.HARNESS_TEST_NO_REAL_CLI === '1' && path.dirname(current) === tree && (writer || reviewer)) {
  emit({ type: 'init', session_id: randomUUID() });
  if (writer) {
    fs.writeFileSync('ledger.cjs', 'exports.net=rows=>rows.reduce((s,r)=>{if(!Number.isSafeInteger(r.cents))throw TypeError();return s+(r.state==="paid"?r.cents:0)},0)\n', { flag: 'wx' });
    fs.writeFileSync('ledger.test.cjs', [
      'const test=require("node:test"),assert=require("node:assert/strict"),{net}=require("./ledger.cjs")',
      'test("empty",()=>assert.equal(net([]),0))',
      'test("refund",()=>assert.equal(net([{state:"paid",cents:-3}]),-3))',
      'test("ignore pending",()=>assert.equal(net([{state:"pending",cents:5}]),0))',
      'test("validate all",()=>assert.throws(()=>net([{state:"pending",cents:0.5}]),TypeError))',
      'test("immutable",()=>assert.equal(net(Object.freeze([Object.freeze({state:"paid",cents:5})])),5))',
    ].join('\n'), { flag: 'wx' });
  }
  const command = 'node --test ledger.test.cjs';
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  emit({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'check', parameters: { command } });
  const result = execFileSync(process.execPath, ['--test', 'ledger.test.cjs'], { encoding: 'utf8', windowsHide: true, env });
  if (!/pass 5/.test(result)) throw new Error('test suite did not complete');
  emit({ type: 'tool_result', tool_id: 'check', status: 'success',
    output: 'Command: ' + command + '\nDirectory: ' + current + '\nOutput: ' + result + '\nError: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)' });
  const args = reviewer ? { status: 'done', reviewAttempt: prompt.match(/reviewAttempt: "([^"]+)"/)[1], verdict: 'APPROVED', findings: [],
    summary: 'ledger.cjs: все пять тестов ledger.test.cjs прошли. Проверены пустой список, возврат, пропуск неоплаченных записей, проверка суммы и неизменность входных данных.\nVERDICT: APPROVED' }
    : { status: 'done', attemptId: prompt.match(/attemptId: "([^"]+)"/)[1], criteria: ['payments', 'immutable'], summary: 'implementation ready' };
  if (writer && process.env.MOCK_RECOVER_CRITERIA === '1') {
    const refusal = await api('POST', '/api/agent/worker_done', { ...args, criteria: ['payments'] })
      .then(() => null, error => error);
    if (!refusal?.message.includes('plan_status')) throw new Error('Missing correction instructions');
    const { hasPlan, assignment } = await api('POST', '/api/agent/plan_status', {});
    if (!hasPlan || assignment.cwd !== current || assignment.attemptId !== args.attemptId ||
        JSON.stringify(assignment.criteria) !== JSON.stringify(args.criteria)) throw new Error('Wrong assignment');
    args.criteria = assignment.criteria;
  }
  const accepted = await api('POST', '/api/agent/worker_done', args);
  emit({ type: 'result', status: 'success', result: JSON.stringify(accepted) });
} else {
  await import('../../scripts/mock-agent.js');
}
