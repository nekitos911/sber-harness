import assert from 'node:assert/strict';
import test from 'node:test';
import { createTasks } from '../server/tasks.js';
import { createBus } from '../server/bus.js';
import { importTasks } from '../server/integrations/tasks.js';

test('assigned-to-me follows a complete tracker list and survives a failed refresh', async () => {
  const tasks = createTasks({ store: { db: { seq: { task: 0 }, tasks: [] }, save() {} }, bus: createBus() });
  const config = { integrations: { tasks: { enabled: true, server: 'tracker', format: 'onework-markdown', tools: { find: 'find' }, space: 'DEMO' } } };
  let page = 'Found 1 issue (has_next: False)\n1. **DEMO-1** — A [todo | low] @person';
  const mcp = { callTool: async (_server, _tool, args) => {
    assert.equal(args.assignee, 'me');
    return { content: [{ type: 'text', text: page }] };
  } };
  const run = () => importTasks({ config, mcp, tasks });
  const manual = tasks.create({ title: 'Manually imported', source: 'tracker', externalId: 'DEMO-2' });
  await run();
  const known = tasks.all().find((t) => t.externalId === 'DEMO-1');
  assert.equal(known.trackerMine, true);
  assert.equal(manual.trackerMine, undefined);
  page = 'Temporary upstream failure';
  await assert.rejects(run, { status: 502 });
  assert.equal(known.trackerMine, true);
  page = 'Found 0 issues (has_next: False)';
  await run();
  assert.equal(known.trackerMine, false);
  assert.equal(tasks.get(known.id).title, 'A');
});
