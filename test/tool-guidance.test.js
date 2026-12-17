import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolGuidance } from '../server/tool-guidance.js';

test('local hints only retain schema mistakes and redact all actual keys and values', () => {
  const db = {};
  const s = { id: 'temporary', agent: 'private-provider' };
  const schema = { properties: { finding: { enum: ['answer', 'local_edit'] }, source_message_id: {} },
    required: ['finding'], additionalProperties: false };
  const tool = { name: 'assess_work', inputSchema: schema };
  const bad = { name: 'mcp__harness__assess_work', input: { unsafeField: 'private-content' }, status: 'error' };
  const hints = createToolGuidance(db);
  hints.observe(s, tool, { ...bad, name: 'mcp__other__assess_work' });
  hints.observe(s, tool, { ...bad, input: { finding: 'answer' } });
  assert.equal(hints.forTool(tool), '');
  hints.observe(s, tool, bad);
  const prompt = hints.forTool(tool);
  assert.match(prompt, /finding/);
  assert.match(prompt, /answer/);
  assert.match(hints.current(s, [tool]), /assess_work/);
  assert.equal(hints.current(s, []), '');
  assert.equal(hints.forTool({ ...tool, inputSchema: { ...schema, required: [] } }), '');
  assert.doesNotMatch(JSON.stringify(db) + prompt, /unsafeField|private-content|private-provider|temporary/);
  const second = createToolGuidance(JSON.parse(JSON.stringify(db)));
  assert.equal(second.forTool(tool), prompt);
  hints.observe(s, tool, { ...bad, input: { finding: 'answer' }, status: 'ok' });
  assert.equal(hints.current(s, [tool]), '');
  for (let i = 0; i < 5; i++) hints.observe(s, tool, { ...bad, status: 'ok', input: { finding: 'answer' } });
  assert.equal(hints.forTool(tool), '');
});
