import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { candidateEvidence } from '../server/orchestration-evidence.js';
import { tmpDir, rmrf } from './helpers.js';

test('acceptedTrees bounds parallel scans, preserves plan order and rechecks every snapshot', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const projects = Array.from({ length: 8 }, (_, i) => {
    const cwd = path.join(dir, 'repo-' + i);
    fs.mkdirSync(cwd);
    return { id: String(i), path: cwd, isGit: true };
  });
  let active = 0, peak = 0, changed;
  const exec = t.mock.method(childProcess, 'execFile', (command, args, { cwd }, done) => {
    assert.equal(command, 'git');
    const snapshot = args.includes('--verify');
    if (snapshot) peak = Math.max(peak, ++active);
    const stdout = args.includes('--git-common-dir') ? cwd + '\n' + cwd :
      snapshot ? (cwd === changed ? 'b' : 'a').repeat(40) : args.includes('--show-toplevel') ? cwd : '';
    setImmediate(() => {
      if (snapshot) active--;
      done(null, stdout, '');
    });
  });
  syncBuiltinESMExports();
  t.after(() => { exec.mock.restore(); syncBuiltinESMExports(); });
  const proof = await candidateEvidence(projects[0].path);
  const nodes = projects.map(ws => ({ workspaceId: ws.id, access: 'write', state: 'accepted',
    evidence: { candidates: [{ cwd: ws.path, ...proof }] } }));
  const flow = createNativeWorkflow({ store: { db: {} }, config: {}, workspaces: () => projects,
    childrenFor: () => [], planFor: () => ({ nodes }) });
  const scan = () => flow.acceptedTrees({ id: 'lead' });
  assert.deepEqual((await scan()).map(t => t.workspaceId), projects.map(ws => ws.id));
  assert.equal(peak, 3);
  changed = projects[7].path;
  await assert.rejects(scan(), { status: 409 });
  assert.equal(active, 0);
});
