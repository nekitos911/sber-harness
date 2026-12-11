import { resolveMcpAccess } from './launchers.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// Only this session's own removable exclusions may be lifted. Every other policy layer still applies.
export function nextMcpAssignment(config, worker, { action = 'enable', servers, server }) {
  const wanted = servers ?? [server];
  const previous = new Set(worker.mcpAssignmentDisabled ?? []);
  const fixed = (worker.mcpDisabled ?? []).filter(name => !previous.has(name));
  const access = resolveMcpAccess(config, { session: { ...worker, mcpDisabled: fixed }, cwd: worker.cwd, agentCfg: config.agents[worker.agent] });
  const allowed = name => access.permission(name, { request: true }).available;
  for (const name of wanted) if (!allowed(name)) fail(403, 'MCP connection is disabled by policy');
  const required = [...(worker.requiredMcp ?? []), ...(worker.plan?.requiredMcp ?? [])];
  if (required.some(({ server }) => action === 'disable' ? wanted.includes(server) : action === 'replace' && !wanted.includes(server))) {
    fail(409, 'Обязательный MCP сохраняется до пересмотра требований назначения');
  }
  const included = new Set(action === 'replace' ? [] : worker.mcpInclude ?? []);
  const names = action === 'replace' ? access.declaredNames.filter(allowed) : wanted;
  for (const name of names) {
    if (action !== 'disable' && wanted.includes(name)) {
      previous.delete(name);
      included.add(name);
    } else {
      included.delete(name);
      previous.add(name);
    }
  }
  return { mcpInclude: [...included].sort(), mcpDisabled: [...new Set([...fixed, ...previous])].sort(), mcpAssignmentDisabled: [...previous].sort() };
}
