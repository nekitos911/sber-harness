/** Free-form CLI output is evidence only when it explicitly reports an outcome. */
export function commandOutcome(result: string): 'passed' | 'failed' | null {
  if (/\b(?:not (?:passed|successful|ok)|unsuccessful)\b/i.test(result)) return 'failed'
  const clean = result.replace(/\b0\s+(?:fail(?:ed|ures?)?|errors?)\b/gi, '').trim()
  if (/\b(?:fail(?:ed|ures?)?|errors?)\b|✗|\bexit(?: code)?\s+[1-9]\d*/i.test(clean)) return 'failed'
  if (/\b(?:pass(?:ed)?|ok|success(?:ful)?|exit(?: code)?\s+0)\b|✓/i.test(clean) || (!clean && !!result.trim())) return 'passed'
  return null
}
