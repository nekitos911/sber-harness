import { createHash, randomUUID } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const transient = /timed?\s*out|timeout|retry.after|temporar|rate.limit|\b429\b|ECONN|unknown.delivery|unknown.result|ожида|таймаут/i;
const permanent = /invalid (?:argument|param|input)|validation error|required (?:field|argument)|missing required|permission denied|access denied|forbidden|лишнее поле|нет прав|доступ запрещён/i;

// One short suggestion per live turn. Any other completed operation breaks the sequence.
export function observeBehavior(state, tool, revision) {
  if (state.revision !== revision) { state.steps = []; state.pending = null; state.revision = revision; }
  const output = tool.output;
  const failed = Number.isInteger(tool.exitCode) && tool.exitCode !== 0 || tool.status === 'error';
  if (!failed || typeof output !== 'string' || !output || output.length > 8192 || transient.test(output) ||
      (!tool.exitCode && !permanent.test(output))) {
    state.steps = [];
    state.pending = null;
    return;
  }
  if (state.issued && !state.pending) return;
  const args = JSON.stringify(tool.input ?? {});
  if (args.length > 8192) { state.steps = []; state.pending = null; return; }
  const op = digest(JSON.stringify([tool.name, args]));
  const key = digest(JSON.stringify([op, tool.exitCode, output]));
  const steps = state.steps ??= [];
  if (steps.some(step => step.id === tool.id)) return;
  if (state.issued) {
    if (!steps.some(step => step.key === key)) state.pending = null;
    return;
  }
  steps.push({ id: tool.id, op, key });
  if (steps.length > 4) steps.shift();
  const [a, b, c, d] = steps;
  const repeat = steps.length >= 3 && steps.slice(-3).every(step => step.key === key);
  const cycle = d && a.op !== b.op && a.key === c.key && b.key === d.key;
  if (!repeat && !cycle) return;
  state.issued = true;
  const text = repeat ? 'Три одинаковых вызова вернули одну ошибку.' : 'Два неудачных вызова повторились в порядке A/B/A/B с прежними результатами.';
  return state.pending = { text: text + ' Проверь причину перед повтором.', expires: Date.now() + 60000 };
}

export function reserveAdvice(state, binding, revision) {
  if (!state?.pending || state.revision !== revision || Date.now() >= state.pending.expires) return null;
  const text = '\n\n[harness] ' + state.pending.text + '\n' + JSON.stringify({ adviceReceipt: randomUUID() });
  state.flight = { ...binding, text, note: state.pending.note };
  state.pending = null;
  return { text };
}

export function confirmAdvice(state, binding, output) {
  const flight = state?.flight;
  if (!flight || binding.id !== flight.id || binding.name !== flight.name || binding.lease !== flight.lease) return;
  state.flight = null;
  if (typeof output === 'string' && output.endsWith(flight.text)) return flight;
}
