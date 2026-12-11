const technical = /^(?:(?:session|chat|conversation)[-_ .]*)?(?:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|[\da-f]{24,})(?:\.(?:jsonl?|ndjson))?$/i

export function historyTitle(title: string, id: string, file?: string) {
  const clean = title.trim()
  const filename = file?.split(/[\\/]/).pop()
  return !clean || clean === id || clean === filename || technical.test(clean) || /^(?:session|chat)-[^ ]+\.(?:jsonl?|ndjson)$/i.test(clean)
    ? 'Разговор с агентом' : clean
}
