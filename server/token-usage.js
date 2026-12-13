function localDay(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

// Only result events contribute to the lifetime counters. Context snapshots can include the same input again.
export function addTokenUsage(session, event, now = Date.now()) {
  const input = Number.isSafeInteger(event.tokensIn) && event.tokensIn > 0 ? event.tokensIn : 0;
  const output = Number.isSafeInteger(event.tokensOut) && event.tokensOut > 0 ? event.tokensOut : 0;
  if (!input && !output) return;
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
}
