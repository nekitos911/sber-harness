export function delegationSource(name, provenance) {
  if (/^(?:mcp__harness__|harness[.__]+)agent$/i.test(name || '')) return 'harness';
  if (/^fork$/i.test(name || '') || (/^agent$/i.test(name || '') && provenance === 'builtin')) return 'native';
  if (/^agent$/i.test(name || '')) return 'ambiguous';
  return null;
}

function resultObject(output) {
  if (typeof output === 'string') {
    try { return JSON.parse(output); } catch { return null; }
  }
  return output && typeof output === 'object' && !Array.isArray(output) ? output : null;
}

export function delegatedSessionId(output) {
  const value = resultObject(output);
  if (!value) return null;
  const block = !value.sessionId && Array.isArray(value.content) && value.content.length === 1 ? value.content[0] : null;
  const result = block?.type === 'text' ? resultObject(block.text) : value;
  return typeof result?.sessionId === 'string' ? result.sessionId : null;
}
