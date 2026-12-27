function localDay(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

const tokens = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
const hasCache = (input, read) => input > 0 && Number.isSafeInteger(read) && read >= 0 && read <= input;

// Keep only settled counters. Neither the chat nor its identity is needed after removal.
export function retainDeletedUsage(db, session, now = Date.now()) {
  if (session.kind !== 'chat' || session.virtual || !(tokens(session.tokensIn) || tokens(session.tokensOut))) return;
  const workspaceId = session.workspaceId || null;
  const rows = db.deletedTokenUsage ??= [];
  const index = rows.findIndex(row => row.workspaceId === workspaceId);
  const old = rows[index];
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const monday = new Date(today);
  monday.setDate(today.getDate() - (today.getDay() + 6) % 7);
  function accumulate(previous, start) {
    const key = start && localDay(start);
    const result = previous && previous.start === key ? { ...previous }
      : { input: 0, output: 0, ...(key && { start: key }) };
    function add(input, output, covered, read, partial) {
      result.input += tokens(input);
      result.output += tokens(output);
      if (tokens(covered) && covered <= input && hasCache(covered, read)) {
        Object.assign(result, cacheFields(result, covered, read));
      }
      if (partial || !tokens(input) || !tokens(output)) result.partial = true;
    }
    // Same calendar boundaries and legacy fallback as tokenTotals in the client.
    if (!start || session.createdAt >= start.getTime() && session.createdAt <= now) {
      add(session.tokensIn, session.tokensOut, session.tokensCacheInput, session.tokensCacheRead, session.tokenUsagePartial);
    } else {
      const tracked = session.tokenTrackingSince > 0 && session.tokenTrackingSince <= start.getTime();
      for (const [date, day] of Object.entries(session.tokenDays ?? {})) {
        if (date >= key && date <= localDay(today)) add(day.input, day.output, day.cacheInput, day.cacheRead, day.partial || !tracked);
      }
      if (!tracked && session.lastActivityAt >= start.getTime() && session.lastActivityAt <= now) result.partial = true;
    }
    return result;
  }
  const row = { workspaceId, all: accumulate(old?.all), day: accumulate(old?.day, today), week: accumulate(old?.week, monday) };
  if (index < 0) rows.push(row);
  else rows[index] = row;
  return row;
}

function cacheFields(day, input, read) {
  return hasCache(input, read) ? {
    cacheInput: (day?.cacheInput ?? 0) + input,
    cacheRead: (day?.cacheRead ?? 0) + read,
  } : {};
}

// Usage on streaming chunks is a snapshot of one model step. A tool result
// separates two requests to the model. Parallel tools do not create extra
// requests, and a provider's final turn total takes priority over all steps.
export function turnTokenUsage() {
  const steps = [];
  const previous = [];
  let completed = { tokensIn: 0, tokensOut: 0 };
  let boundary = false;
  let fallback;
  const sample = (event, at) => {
    const tokensIn = tokens(event.input), tokensOut = tokens(event.output);
    return tokensIn || tokensOut ? { tokensIn, tokensOut, at,
      ...(hasCache(tokensIn, event.cacheRead) && { cacheRead: event.cacheRead }) } : null;
  };
  const finalSample = final => sample({ input: final?.inputTokens, output: final?.outputTokens, cacheRead: final?.cacheRead },
    steps.at(-1)?.at ?? fallback?.at ?? Date.now());
  const observed = () => steps.length || !fallback ? steps : [fallback];
  const receipts = confirmed => {
    if (!confirmed) return observed();
    // Both totals must match before step receipts can supply missing cache
    // coverage. Unscoped fallback telemetry cannot establish that coverage.
    if (confirmed.cacheRead === undefined && steps.length &&
        steps.reduce((sum, step) => sum + step.tokensIn, 0) === confirmed.tokensIn &&
        steps.reduce((sum, step) => sum + step.tokensOut, 0) === confirmed.tokensOut) return steps;
    return [confirmed];
  };
  return {
    // Compression and the continuation have separate session/prompt totals.
    // The final receipt of one cannot replace another prompt's measured work.
    nextPrompt(final) {
      for (const step of receipts(finalSample(final))) previous.push(step);
      steps.length = 0;
      fallback = undefined;
      boundary = false;
      completed = { tokensIn: 0, tokensOut: 0 };
      for (const step of previous) record(completed, step.tokensIn, step.tokensOut, step.at, false, step.cacheRead);
    },
    get reported() { return steps.length > 0; },
    // Non-message telemetry is only a fallback for providers without step receipts.
    observeFallback(event, now = Date.now()) {
      if (steps.length || !event) return false;
      const next = sample(event, now);
      if (!next) return false;
      fallback = next;
      return true;
    },
    // A view of this turn only. Never mutate a previous frame or book the
    // latest (replaceable) step into the session's persistent counters.
    get liveDays() {
      const step = steps.at(-1) ?? fallback;
      if (!step) return completed.tokenDays;
      const day = localDay(new Date(step.at));
      const prior = completed.tokenDays?.[day];
      return { ...completed.tokenDays, [day]: {
        ...prior, input: (prior?.input ?? 0) + step.tokensIn, output: (prior?.output ?? 0) + step.tokensOut,
        ...cacheFields(prior, step.tokensIn, step.cacheRead),
      } };
    },
    observe(event, now = Date.now()) {
      if (event.type === 'tool_result') boundary = true;
      if (event.type !== 'usage') return;
      const next = sample(event, now);
      if (!next) return;
      const last = steps.at(-1);
      if (boundary && last) record(completed, last.tokensIn, last.tokensOut, last.at, false, last.cacheRead);
      if (boundary || !last) steps.push(next);
      else steps[steps.length - 1] = next;
      boundary = false;
    },
    total(final, partial = false) {
      const sum = { tokensIn: 0, tokensOut: 0 };
      const confirmed = finalSample(final);
      const current = receipts(confirmed);
      if (confirmed && current[0] === confirmed && !previous.length) {
        const { at, ...usage } = confirmed;
        return { ...usage, ...(partial && { partialUsage: true }) };
      }
      const all = previous.length ? previous.concat(current) : current;
      for (const step of all) {
        sum.tokensIn += step.tokensIn;
        sum.tokensOut += step.tokensOut;
      }
      if (all.length) sum.tokenSteps = all.slice();
      if (partial || !current.length) sum.partialUsage = true;
      return sum;
    },
  };
}

// Charge a turn once. Keep the local day of each known step, including
// steps that finished before midnight in a still-running turn.
export function addTokenUsage(session, event, now = Date.now()) {
  if (event.tokenSteps?.length) {
    for (const step of event.tokenSteps) record(session, tokens(step.tokensIn), tokens(step.tokensOut), step.at, false, step.cacheRead);
    if (event.partialUsage) record(session, 0, 0, now, true);
    return;
  }
  record(session, tokens(event.tokensIn), tokens(event.tokensOut), now, event.partialUsage, event.cacheRead);
}

function record(session, input, output, now, partial, cacheRead) {
  if (!input && !output && !partial) return;
  session.tokensIn += input;
  session.tokensOut += output;
  if (hasCache(input, cacheRead)) {
    session.tokensCacheInput = (session.tokensCacheInput ?? 0) + input;
    session.tokensCacheRead = (session.tokensCacheRead ?? 0) + cacheRead;
  }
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
  const prev = days[day];
  days[day] = { ...prev, input: prev.input + input, output: prev.output + output,
    ...cacheFields(prev, input, cacheRead), ...(partial && { partial: true }) };
  if (partial) session.tokenUsagePartial = true;
}
