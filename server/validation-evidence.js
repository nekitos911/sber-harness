import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { credentialScope, loadSecrets, sameMcpConnection, serverDefs } from './mcp-client.js';
import { evidenceDigest, requiredMcpFacts, validationArtifact } from './required-mcp.js';
import { mcpSessionRole, resolveMcpAccess } from './launchers.js';
import { artifactValidationOperation, validationArguments, validationOperation } from './integrations/bound-source.js';

export const mcpRequirementsOf = actor => actor.plan?.requiredMcp ?? actor.requiredMcp ?? [];
export const mcpAttemptOf = actor => actor.plan?.attemptId ?? actor.mcpAttemptId;

export function createValidationEvidence({ config, mcp, sessions, store, gatewayActorActive }) {
  function validationContext(actor, req, source, { launchedAccess, routeOnly = false, standaloneOperation } = {}) {
    const attempt = mcpAttemptOf(actor);
    if (actor.stopping || actor.status === 'stopped' ||
        !standaloneOperation && (!attempt || !mcpRequirementsOf(actor).some(row => isDeepStrictEqual(row, req)))) return null;
    const secrets = loadSecrets(config);
    const definitions = serverDefs(config, undefined, secrets);
    const op = standaloneOperation ? artifactValidationOperation(config, mcp, actor, standaloneOperation, req.artifactPath, definitions) :
      validationOperation(config, mcp, actor, req, definitions);
    if (!op) return null;
    const def = definitions[op.server];
    const scope = credentialScope(def);
    const fields = config.mcpCredentialFields?.[scope];
    const scopedSecrets = [...secrets.values()].filter(({ name }) => name.toLowerCase().startsWith(scope.toLowerCase() + '/') ||
      name.toLowerCase().startsWith(scope.toLowerCase() + '_'));
    const envFields = [...JSON.stringify([fields, def.headers, def.env]).matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)]
      .map(([, name]) => process.env[name]);
    let nativeDef;
    if (source === 'native') {
      const access = launchedAccess ?? resolveMcpAccess(config, { session: actor, agentCfg: config.agents[actor.agent], cwd: actor.cwd, definitions });
      nativeDef = access.definitionOf(req.server);
      const sameConnection = def.transport === 'http' && nativeDef
        ? sameMcpConnection({ ...nativeDef, headers: {} }, { ...def, headers: {} }) : sameMcpConnection(nativeDef, def);
      if (!access.permission(req.server).available || !sameConnection ||
          /\$\{(?:env|secret):|\$secret:/.test(JSON.stringify(nativeDef))) return null;
      const pin = op.connection;
      const credentialOverride = !!fields || !!scopedSecrets.length;
      if (def.transport === 'http') {
        const headers = Object.entries(nativeDef.headers ?? {});
        if (pin.authorizationSha256) {
          if (headers.length !== 1 || headers[0][0].toLowerCase() !== 'authorization' || typeof headers[0][1] !== 'string' ||
              createHash('sha256').update(headers[0][1]).digest('hex') !== pin.authorizationSha256) return null;
        } else if (headers.length || credentialOverride) return null;
        if ((nativeDef.rejectUnauthorized ?? true) !== (def.rejectUnauthorized ?? true)) return null;
      } else if (!path.isAbsolute(def.command) || (nativeDef.cwd ?? null) !== (pin.cwd ?? null) ||
        Object.keys(nativeDef.env ?? {}).length || credentialOverride) return null;
    }
    const route = createHmac('sha256', store.token).update(JSON.stringify([actor.id, attempt, actor.plan?.planId, actor.plan?.nodeId, actor.plan?.revision ?? 1,
      actor.workspaceId, actor.agent, actor.profile, mcpSessionRole(actor), actor.readOnly, actor.approvalMode,
      req, op, def, nativeDef, source, fields, scopedSecrets, envFields])).digest('hex');
    if (routeOnly) return route;
    const artifact = validationArtifact(actor.cwd, req.artifactPath);
    const knownSecrets = [...secrets.values()].map(({ value }) => value).concat(envFields);
    if (!artifact || knownSecrets.some(value => typeof value === 'string' && value.length && artifact.content.includes(value))) return null;
    return { op, artifact, route, proof: evidenceDigest([route, artifact.stamp]) };
  }

  sessions.hooks.nativeMcpRoutes = (actor, launchedAccess) => {
    const routes = new Map();
    for (const req of mcpRequirementsOf(actor)) {
      if (!req.artifactPath) continue;
      const route = validationContext(actor, req, 'native', { launchedAccess, routeOnly: true });
      if (route) routes.set(evidenceDigest(req), route);
    }
    return routes;
  };

  sessions.hooks.nativeMcpBindings = (actor, call, input, routes) => {
    if (!routes?.size) return [];
    if (!gatewayActorActive(actor)) return [];
    return mcpRequirementsOf(actor).filter(req => req.artifactPath && call === `mcp__${req.server}__${req.tool}`).flatMap(req => {
      const key = evidenceDigest(req);
      const ctx = validationContext(actor, req, 'native');
      if (!ctx || routes.get(key) !== ctx.route || !isDeepStrictEqual(validationArguments(ctx.op, req, ctx.artifact), input)) return [];
      return [{ key, proof: ctx.proof, resultPath: ctx.op.resultPath.split('.') }];
    });
  };

  function readMcpFacts(node, actor, observed) {
    const { permission } = resolveMcpAccess(config, { session: actor, agentCfg: config.agents[actor.agent], cwd: actor.cwd });
    return requiredMcpFacts(node.requiredMcp, permission, actor, observed ? sessions.messages(actor.id) : [],
      (req, source) => validationContext(actor, req, source)?.proof,
      (req) => !!validationOperation(config, mcp, actor, req));
  }

  return { validationContext, readMcpFacts };
}
