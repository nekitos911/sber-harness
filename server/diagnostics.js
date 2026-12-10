import fs from 'node:fs';
import { connectionView } from './agent-connection.js';
import { appVersion } from './config.js';
import { mcpIntegrationRoles, secretsSource, serverDefs } from './mcp-client.js';
import { pendingMutations } from './integrations/mutations.js';

const version = (value) => typeof value === 'string' && /^v?\d{1,4}(?:\.\d{1,6}){1,3}$/.test(value) ? value : null;
const counts = (values, keys) => Object.fromEntries(keys.map((key) => [key, values.filter((value) => value === key).length]));

export function diagnostics({ config, db, mcp, demo, connectionKeyFor }) {
  const gigacode = Object.entries(config.agents).filter(([, profile]) => profile.launcher === 'gigacode');
  const probes = [];
  const evidence = gigacode.flatMap(([id, profile]) => {
    const meta = db.agentMeta?.[id];
    if (!meta?.connection) return [];
    const current = connectionView(meta, connectionKeyFor(profile));
    const cliVersion = version(current.probe?.version);
    if (cliVersion) probes.push({ version: cliVersion, at: current.probe.at });
    return Object.entries(current.transports).flatMap(([transport, result]) =>
      ['acp', 'headless'].includes(transport) && ['observed', 'working', 'error'].includes(result.state)
        ? [{ ...result, transport, version: version(result.version) ?? version(current.probe?.version), meta }] : []);
  }).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const recent = evidence[0];
  const cliVersion = recent?.version ?? probes.sort((a, b) => b.at - a.at)[0]?.version ?? null;
  const auth = ['ok', 'required'].includes(recent?.auth) ? recent.auth : 'unknown';
  const defs = serverDefs(config);
  const agentHealth = (Array.isArray(recent?.meta?.mcpServers) ? recent.meta.mcpServers : []).map(({ status }) =>
    /^connected$/i.test(status) ? 'ready' : /^(failed|disconnected|error)$/i.test(status) ? 'unavailable' : 'unknown');
  const integrationHealth = Object.entries(defs).filter(([name]) => mcpIntegrationRoles(config, name).length)
    .map(([name, def]) => def.enabled ? mcp.health(name).state : 'disabled');
  const sessions = db.sessions.filter((s) => !s.virtual);
  const credentials = secretsSource(config);
  let unknownExternalResults = null;
  try { unknownExternalResults = pendingMutations(config).filter((record) => !record.active).length; } catch { /* report unavailable */ }
  return {
    version: version(appVersion(config.root).version),
    gigacode: { version: cliVersion, auth, transport: recent?.transport ?? 'unknown', profiles: gigacode.length },
    mcp: {
      integrations: counts(integrationHealth, ['ready', 'unavailable', 'unknown', 'disabled']),
      agentOnly: Object.keys(defs).length - integrationHealth.length,
      agentObserved: counts(agentHealth, ['ready', 'unavailable', 'unknown']),
    },
    extensions: {
      observedProfiles: Array.isArray(recent?.meta?.agents) ? recent.meta.agents.length : 0,
      observedCommands: Array.isArray(recent?.meta?.slashCommands) ? recent.meta.slashCommands.length : 0,
      mockProfiles: Object.values(config.agents).filter((profile) => profile.launcher === 'mock').length,
      demo: !!demo,
    },
    processes: new Set(sessions.map((s) => s.pid).filter((pid) => Number.isInteger(pid) && pid > 0)).size +
      sessions.filter((s) => s.warm && !s.pid).length,
    queue: {
      messages: sessions.reduce((n, s) => n + (s.queue?.length ?? 0), 0),
      waitingForSlot: sessions.filter((s) => s.startWait > 0).length,
      waitingForAnswer: sessions.filter((s) => s.waitingFor === 'answer' || s.pendingQuestion || s.openQuestionCount > 0).length,
    },
    errors: {
      startup: counts(sessions.map((s) => s.lastStartFailure), ['timeout', 'authorization', 'process']),
      interrupted: sessions.filter((s) => s.interrupted).length,
      recoveryRequired: sessions.filter((s) => ['required', 'exhausted'].includes(s.acpRecovery?.state) && !s.acpRecovery.cancelled).length,
      interruptedChecks: db.tasks.filter((task) => task.checks?.state === 'interrupted').length,
      unknownExternalResults,
    },
    sources: {
      configuration: config.configSource,
      localOverrides: fs.existsSync(config.localConfigFile),
      agentSettings: Object.values(defs).some((def) => def.origin === 'user'),
      credentials: credentials.startsWith('env:') ? 'environment' : credentials.startsWith('config:') ? 'configured-file' : 'default-file',
      projectPreferences: !!db.prefs && Object.keys(db.prefs).length > 0,
    },
  };
}
