import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAgentInstructions, nativeStageInstructions } from '../server/agent-instructions.js';

test('a direct question gets read-only instructions without scheduling a plan', () => {
  const prompt = buildAgentInstructions({ routingId: 'r', role: 'coordinator', readOnly: true },
    { hints: 'docs/format.md', route: { id: 'r', strategy: 'direct' } });
  assert.match(prompt, /чтение/);
  assert.match(prompt, /docs\/format\.md/);
  assert.doesNotMatch(prompt, /submit_plan|worker_start|workflow_prepare/);
});

test('a verifier receives the evidence protocol and a researcher gets no write instructions', () => {
  const verifier = buildAgentInstructions({ workflowVerifier: true }, { role: 'worker_done', managed: true });
  assert.match(verifier, /workflow_expect/);
  assert.match(verifier, /workflow_verify_report/);
  assert.doesNotMatch(verifier, /worker_done|worktree_claim|submit_plan/);
  const read = buildAgentInstructions({ parentId: 'owner', readOnly: true }, { managed: true });
  assert.match(read, /только на чтение/);
  assert.doesNotMatch(read, /worktree_claim|submit_plan/);
});

test('native execution includes the built-in method with custom skills absent', () => {
  const instructions = buildAgentInstructions({ parentId: 'owner' }, { native: true, managed: false });
  assert.match(instructions, /минимальное достаточное изменение/);
  assert.match(instructions, /workflow_prepare/);
  assert.doesNotMatch(instructions, /\/full-task/);
  assert.match(nativeStageInstructions('verifying'), /workflow_expect/);
  assert.doesNotMatch(nativeStageInstructions('verifying', { verifierSessionId: 'v' }), /workflow_verify_report|worker_done/);
});
