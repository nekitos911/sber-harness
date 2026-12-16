import { createHash } from 'node:crypto';
import { backgroundLaunch } from './background-agents.js';
import { delegatedSessionId, delegationSource } from './delegation.js';

// These are views of a recording. They never own a CLI, watch output_file,
// run tools or create a live attempt. In particular a launch is not a result.
export function recordedAgent(tool) {
  if (!tool || typeof tool.name !== 'string' || !tool.id || tool.provenance === 'mcp') return false;
  const source = delegationSource(tool.name, tool.provenance);
  return source === 'native' || source === 'ambiguous' && !delegatedSessionId(tool.output);
}

export function projectCliHistory(lead, rows, titleFor) {
  const calls = new Map(), children = [], main = [];
  for (const row of rows) {
    const parent = calls.get(row.parentToolId);
    const target = parent?.rows ?? main;
    if (!recordedAgent(row.tool)) {
      target.push(row);
      continue;
    }
    const { tool } = row, parentId = parent?.id ?? lead.id;
    const suffix = createHash('sha256').update(JSON.stringify([parentId, row.id, tool.id])).digest('hex').slice(0, 20);
    const id = lead.id + '~cli-' + suffix;
    const input = tool.input ?? {};
    const at = row.at ?? lead.lastActivityAt ?? lead.createdAt;
    const prompt = typeof input.prompt === 'string' ? input.prompt : JSON.stringify(input);
    const description = typeof input.description === 'string' ? input.description : prompt;
    const profile = typeof input.subagent_type === 'string' ? input.subagent_type : tool.name;
    const pending = tool.status === 'running' || tool.status === 'ok' && !!backgroundLaunch(tool.output);
    const status = pending ? 'idle' : tool.status === 'ok' ? 'done' : 'failed';
    const child = { id, parentId, at, status, title: titleFor(profile, description),
      model: typeof input.model === 'string' ? input.model : null, cliPending: pending,
      rows: [{ id: row.id + '_task', kind: 'user', text: prompt, from: parentId, at }],
      result: !pending && tool.output ? { id: row.id + '_result', kind: status === 'done' ? 'assistant' : 'error', text: tool.output, at } : null };
    children.push(child);
    calls.set(tool.id, child);
    target.push({ ...row, tool: { ...tool, subSessionId: id } });
  }
  return { main, children };
}
