import test from 'node:test';
import assert from 'node:assert/strict';
import { findOpenPr } from '../server/integrations/pr.js';

test('a failed list cannot confirm an open PR, even with a matching row or an earlier page', async () => {
  const branch = 'topic', base = 'main';
  const config = { integrations: { pr: { enabled: true, server: 'local', listTool: 'list' } } };
  const entry = { head: { name: branch }, base: { name: base }, url: 'https://example.invalid/a/b/pulls/3' };
  const good = { pulls: [entry] };
  const check = reply => findOpenPr({ config, mcp: { callReadTool: async () => reply }, branch, base });
  assert.equal(await check({ structuredContent: good }), entry.url);
  for (const bad of [{ isError: true }, { error: 'failure' }]) {
    for (const response of [{ ...bad, structuredContent: good }, { structuredContent: { ...good, ...bad } },
       { content: [{ type: 'text', text: JSON.stringify({ ...good, ...bad }) }] }]) {
      await assert.rejects(check(response), { status: 502 });
    }
  }
  const mcp = { callReadTool: async (_server, _name, args) => args.page === 1
    ? { ...good, pagination: { current_page: 1, total_pages: 2 } } : { isError: true, pulls: [] } };
  await assert.rejects(findOpenPr({ config, mcp, branch, base }), { status: 502 });
});
