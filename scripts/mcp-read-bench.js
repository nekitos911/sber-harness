import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMcpManager } from '../server/mcp-client.js';

delete process.env.CONSOLE_MCP_SETTINGS;
delete process.env.CONSOLE_MCP_SECRETS;
delete process.env.HARNESS_MCP_SECRETS;

const count = 100;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-mcp-bench-'));
let initializes = 0;
const server = http.createServer(async (req, res) => {
  if (req.method === 'DELETE') return res.writeHead(204).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (msg.id == null) return res.writeHead(202).end();
  const init = msg.method === 'initialize';
  if (init) initializes++;
  await delay(init ? 5 : 1);
  res.writeHead(200, {
    'content-type': 'application/json',
    ...(init ? { 'mcp-session-id': 'local-bench-' + initializes } : {}),
  }).end(JSON.stringify({
    jsonrpc: '2.0', id: msg.id,
    result: init ? { protocolVersion: '2025-06-18', capabilities: {} } : { structuredContent: { value: 42 } },
  }));
});

async function run(manager, method) {
  initializes = 0;
  const samples = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    const result = await manager[method]('bench', 'read_only');
    if (result.structuredContent?.value !== 42) throw new Error('Unexpected mock result');
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const percentile = (p) => Math.round(samples[Math.ceil(count * p) - 1] * 100) / 100;
  return { calls: count, initialize: initializes, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

let manager;
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  manager = createMcpManager({ root, dataDir: root, mcpServers: {
    bench: { url: 'http://127.0.0.1:' + server.address().port + '/mcp' },
  } });
  // Warm the runtime and HTTP stack once outside the measured runs.
  await manager.callTool('bench', 'read_only');
  const perCall = await run(manager, 'callTool');
  const pooled = await run(manager, 'callReadTool');
  if (perCall.initialize !== count || pooled.initialize !== 1) throw new Error('Unexpected initialize count');
  console.log(JSON.stringify({ perCall, pooled }, null, 2));
} finally {
  manager?.close();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}
