function localDay(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

const tokens = n => Number.isSafeInteger(n) && n > 0 ? n : 0;

// Usage on streaming chunks is a snapshot of one model step. A tool result
// separates two requests to the model. Parallel tools do not create extra
// requests, and a provider's final turn total takes priority over all steps.
export function turnTokenUsage() {
  const steps = [];
  let boundary = false;
  return {
    get reported() { return steps.length > 0; },
    observe(event, now = Date.now()) {
      if (event.type === 'tool_result') boundary = true;
      if (event.type !== 'usage') return;
      const input = tokens(event.input), output = tokens(event.output);
      if (!input && !output) return;
      const sample = { tokensIn: input, tokensOut: output, at: now };
      if (boundary || !steps.length) steps.push(sample);
      else steps[steps.length - 1] = sample;
      boundary = false;
    },
    total(final, partial = false) {
      const input = tokens(final?.inputTokens), output = tokens(final?.outputTokens);
      if (input || output) return { tokensIn: input, tokensOut: output };
      const sum = { tokensIn: 0, tokensOut: 0 };
      for (const step of steps) {
        sum.tokensIn += step.tokensIn;
        sum.tokensOut += step.tokensOut;
      }
      if (steps.length) sum.tokenSteps = steps;
      if (partial || !steps.length) sum.partialUsage = true;
      return sum;
    },
  };
}

// Charge a turn once. Keep the local day of each known step, including
// steps that finished before midnight in a still-running turn.
export function addTokenUsage(session, event, now = Date.now()) {
  if (event.tokenSteps?.length) {
    for (const step of event.tokenSteps) record(session, tokens(step.tokensIn), tokens(step.tokensOut), step.at);
    if (event.partialUsage) record(session, 0, 0, now, true);
    return;
  }
  record(session, tokens(event.tokensIn), tokens(event.tokensOut), now, event.partialUsage);
}

function record(session, input, output, now, partial) {
  if (!input && !output && !partial) return;
  session.tokensIn += input;
  session.tokensOut += output;
  session.tokenTrackingSince ??= now;
  const date = new Date(now);
  const day = localDay(date);
  const days = session.tokenDays ??= {};
  if (!days[day]) {
    date.setDate(date.getDate() - 6);
    const oldest = localDay(date);
    for (const key of Object.keys(days)) if (key < oldest) delete days[key];
    days[day] = { input: 0, output: 0 };
  }
  days[day].input += input;
  days[day].output += output;
  if (partial) {
    session.tokenUsagePartial = true;
    days[day].partial = true;
  }
}
