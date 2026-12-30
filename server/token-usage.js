function localDay(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

const tokens = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
const hasCache = (input, read) => input > 0 && Number.isSafeInteger(read) && read >= 0 && read <= input;

const categories = ['text', 'agents', 'skills', 'mcp', 'files', 'tools', 'answers', 'instructions'];

function mergeActivity(previous, incoming) {
  const result = { ...previous };
  for (const key of categories) {
    const extra = incoming?.[key];
    if (!extra) continue;
    result[key] = { count: tokens(result[key]?.count) + tokens(extra.count), chars: tokens(result[key]?.chars) + tokens(extra.chars) };
  }
  return result;
}

// Count observable text once per recorded message. These are character counts,
// never a reconstruction of a provider's tokenizer, cache or hidden prompt.
export function turnActivity(messages, turn, promptChars = 0) {
  const counts = {};
  const size = value => typeof value === 'string' ? value.length : 0;
  const add = (key, chars) => {
    const row = counts[key] ??= { count: 0, chars: 0 };
    row.count++;
    row.chars += chars;
  };
  let input = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.turn < turn) break;
    if (msg.turn !== turn) continue;
    const tool = msg.tool;
    if (msg.kind === 'user') {
      input += size(msg.text);
      add(msg.agentMessage || msg.from && msg.from !== 'user' ? 'agents' : 'text', size(msg.text));
    } else if (msg.kind === 'assistant' && msg.text) add('answers', size(msg.text));
    else if (msg.kind === 'tool' && tool) {
      const name = tool.name ?? '';
      const file = tool.input?.file_path ?? tool.input?.absolute_path ?? tool.input?.path;
      const skill = /^(?:skill|activate_skill|use_skill|(?:mcp__harness__|harness\.)?workflow_skill)$/i.test(name) ||
        name === 'read_file' && typeof file === 'string' && /(?:^|[\\/])SKILL\.md$/i.test(file);
      const files = /^(?:read_file|read_many_files|write_file|edit|apply_patch|replace|glob|grep_search|list_directory)$/i.test(name);
      const category = skill ? 'skills' : tool.mcpCall || /^mcp__/.test(name) ? 'mcp' : files ? 'files' : 'tools';
      // Only sizes leave this function, never the arguments, paths or output.
      add(category, (tool.input == null ? 0 : size(JSON.stringify(tool.input))) + size(tool.output));
    }
  }
  if (promptChars > input) add('instructions', promptChars - input);
  return counts;
}

export function settleTokenUsage(db, session, event, activity, now = Date.now()) {
  addTokenUsage(session, event, now);
  const since = db.tokenResetHistory?.[0]?.at;
  let meter = session;
  if (since) {
    if (session.tokenMeter?.since !== since) session.tokenMeter = { since, tokensIn: 0, tokensOut: 0, tokenTrackingSince: since };
    meter = session.tokenMeter;
    addTokenUsage(meter, event, now);
  }
  if (activity && Object.keys(activity).length) {
    meter.tokenActivity = mergeActivity(meter.tokenActivity, activity);
    const [days, day] = dailyBucket(meter, now);
    const entry = days[day];
    days[day] = { ...entry, activity: mergeActivity(entry.activity, activity) };
  }
}

function legacyMonth(row, start, today) {
  if (!row || row.month) return row?.month;
  const known = [row.week, row.day].find(part => part?.start >= start && part.start <= today);
  return known ? { ...known, start, partial: true } : undefined;
}

// Keep only settled counters. Neither the chat nor its identity is needed after removal.
export function retainDeletedUsage(db, session, now = Date.now()) {
  if (session.kind !== 'chat' || session.virtual) return;
  const since = db.tokenResetHistory?.[0]?.at;
  if (since) {
    if (session.tokenMeter?.since !== since) return;
    session = { ...session.tokenMeter, workspaceId: session.workspaceId, lastActivityAt: session.lastActivityAt,
      createdAt: Math.max(since, session.createdAt || 0) };
  }
  if (!(tokens(session.tokensIn) || tokens(session.tokensOut) || session.tokenActivity || session.tokenUsagePartial)) return;
  const workspaceId = session.workspaceId || null;
  const rows = db.deletedTokenUsage ??= [];
  const index = rows.findIndex(row => row.workspaceId === workspaceId);
  const old = rows[index];
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const monday = new Date(today);
  monday.setDate(today.getDate() - (today.getDay() + 6) % 7);
  const month = new Date(today.getFullYear(), today.getMonth(), 1);
  function accumulate(previous, start) {
    const key = start && localDay(start);
    const result = previous && previous.start === key ? { ...previous }
      : { input: 0, output: 0, ...(key && { start: key }) };
    function add(input, output, covered, read, partial, activity) {
      result.input += tokens(input);
      result.output += tokens(output);
      if (tokens(covered) && covered <= input && hasCache(covered, read)) {
        Object.assign(result, cacheFields(result, covered, read));
      }
      if (partial || !tokens(input) || !tokens(output)) result.partial = true;
      if (activity) result.activity = mergeActivity(result.activity, activity);
    }
    // Same calendar boundaries and legacy fallback as tokenTotals in the client.
    if (!start || session.createdAt >= start.getTime() && session.createdAt <= now) {
      add(session.tokensIn, session.tokensOut, session.tokensCacheInput, session.tokensCacheRead, session.tokenUsagePartial, session.tokenActivity);
    } else {
      const tracked = session.tokenTrackingSince > 0 && session.tokenTrackingSince <= start.getTime();
      for (const [date, day] of Object.entries(session.tokenDays ?? {})) {
        if (date >= key && date <= localDay(today)) add(day.input, day.output, day.cacheInput, day.cacheRead, day.partial || !tracked, day.activity);
      }
      if (!tracked && session.lastActivityAt >= start.getTime() && session.lastActivityAt <= now) result.partial = true;
    }
    return result;
  }
  const row = { workspaceId, all: accumulate(old?.all), day: accumulate(old?.day, today), week: accumulate(old?.week, monday),
    month: accumulate(legacyMonth(old, localDay(month), localDay(today)), month) };
  if (index < 0) rows.push(row);
  else rows[index] = row;
  return row;
}

export function tokenSnapshot(db, now = Date.now()) {
  const copy = { deletedTokenUsage: [...(db.deletedTokenUsage ?? [])], tokenResetHistory: db.tokenResetHistory };
  for (const s of db.sessions) retainDeletedUsage(copy, s, now);
  const result = { at: now };
  const date = new Date(now);
  const keys = { day: localDay(date), month: localDay(new Date(date.getFullYear(), date.getMonth(), 1)) };
  date.setDate(date.getDate() - (date.getDay() + 6) % 7);
  keys.week = localDay(date);
  for (const period of ['day', 'week', 'month', 'all']) {
    const total = result[period] = { input: 0, output: 0 };
    for (const row of copy.deletedTokenUsage) {
      const entry = period === 'month' ? legacyMonth(row, keys.month, keys.day) : row[period];
      if (!entry || entry.start !== keys[period]) continue;
      total.input += entry.input;
      total.output += entry.output;
      if (entry.partial) total.partial = true;
      if (entry.cacheInput) Object.assign(total, cacheFields(total, entry.cacheInput, entry.cacheRead));
      if (entry.activity) total.activity = mergeActivity(total.activity, entry.activity);
    }
  }
  return result;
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
    if (!steps.length || steps.reduce((sum, step) => sum + step.tokensIn, 0) !== confirmed.tokensIn ||
        steps.reduce((sum, step) => sum + step.tokensOut, 0) !== confirmed.tokensOut) return [confirmed];
    if (confirmed.cacheRead === undefined || steps.every(step => step.cacheRead !== undefined) &&
        steps.reduce((sum, step) => sum + step.cacheRead, 0) === confirmed.cacheRead) return steps;
    // The total confirms the input/output split. If the cache totals disagree,
    // keep the final cache once for the prompt, never guess its share per day.
    const day = localDay(new Date(confirmed.at));
    if (steps.every(step => localDay(new Date(step.at)) === day)) return [confirmed];
    return [{ ...confirmed, parts: steps.map(({ tokensIn, tokensOut, at }) => ({ tokensIn, tokensOut, at })) }];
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
      for (const step of previous) recordStep(completed, step);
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
    for (const step of event.tokenSteps) recordStep(session, step);
    if (event.partialUsage) record(session, 0, 0, now, true);
    return;
  }
  record(session, tokens(event.tokensIn), tokens(event.tokensOut), now, event.partialUsage, event.cacheRead);
}

function recordStep(session, step) {
  record(session, tokens(step.tokensIn), tokens(step.tokensOut), step.at, false, step.cacheRead, step.parts);
}

function record(session, input, output, now, partial, cacheRead, parts) {
  if (!input && !output && !partial) return;
  session.tokensIn += input;
  session.tokensOut += output;
  if (hasCache(input, cacheRead)) {
    session.tokensCacheInput = (session.tokensCacheInput ?? 0) + input;
    session.tokensCacheRead = (session.tokensCacheRead ?? 0) + cacheRead;
  }
  session.tokenTrackingSince ??= parts?.[0]?.at ?? now;
  if (partial) session.tokenUsagePartial = true;
  if (parts) {
    for (const part of parts) recordDay(session, part.tokensIn, part.tokensOut, part.at, false);
  } else recordDay(session, input, output, now, partial, cacheRead);
}

function dailyBucket(session, now) {
  const date = new Date(now);
  const day = localDay(date);
  const days = session.tokenDays ??= {};
  if (!days[day]) {
    date.setDate(date.getDate() - 30);
    const oldest = localDay(date);
    for (const key of Object.keys(days)) if (key < oldest) delete days[key];
    days[day] = { input: 0, output: 0 };
  }
  return [days, day];
}

function recordDay(session, input, output, now, partial, cacheRead) {
  const [days, day] = dailyBucket(session, now);
  const prev = days[day];
  days[day] = { ...prev, input: prev.input + input, output: prev.output + output,
    ...cacheFields(prev, input, cacheRead), ...(partial && { partial: true }) };
}
