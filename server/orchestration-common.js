import { redactHistory } from './acp-recovery.js';

// Reports and sender-side notes also contain shell assignments such as SC_TOKEN=...
export function redactAgentText(text) {
  return redactHistory(text).replace(/\b(\w+_(?:token|secret|password|api_key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;}]+)/gi, '$1[скрыто]');
}

export const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

/** Longest prefix of `text` within `max` UTF-8 bytes, cut on a code point boundary (an ellipsis marks the cut). */
export function truncateBytes(text, max) {
  if (!max || Buffer.byteLength(text) <= max) return text;
  let out = '';
  let used = Buffer.byteLength('…');
  if (max < used) return '';
  for (const ch of text) {
    const n = Buffer.byteLength(ch);
    if (used + n > max) break;
    out += ch;
    used += n;
  }
  return `${out}…`;
}

/**
 * Single pass with a replacer function: values are inserted literally ($&, $' stay as typed) and never
 * expanded again; unknown {placeholders} are left as they are.
 */
export const render = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(vars, k) ? String(vars[k] ?? '') : m));

export const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
export const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
export const strArr = (description) => ({ type: 'array', items: { type: 'string' }, description });

export const treeOf = (s) => s.worktreePath || s.cwd;
