// Only schema-defined names and limits may appear in errors sent back to an agent.
function correction(tool, missing, invalid) {
  if (tool === 'workspace_ops' && missing.includes('source_node')) {
    return 'Укажите source_node принятого шага. Для копии внутри папки результатов используйте action="copy", zone="output", path и destination.';
  }
  if (tool === 'send_message' && invalid.some(i => i.field === 'recipient')) {
    return 'Уберите «recipient». Адресат — to, текст — body.';
  }
  if (tool === 'send_message' && missing.length) return 'Укажите адресата в to (parent для координатора) и текст в body. Для ответа на вопрос скопируйте reply из него, сохраните reply_to и заполните body.';
  if (missing.length) return 'Заполните ' + missing.join(', ') + ' в arguments.';
  const issue = invalid[0];
  if (issue.requiredAlternatives) return 'Укажите ' + issue.requiredAlternatives.map(keys => keys.join(' + ')).join(' или ') + '.';
  if (issue.expected === 'additionalProperties:false') return 'Уберите лишние поля из ' + (issue.field === '$' ? 'arguments' : issue.field) + '.';
  if (issue.expected) return (issue.field === '$' ? 'arguments' : issue.field) + ' — ' + issue.expected + '.';
  if (issue.pattern === '\\S') return 'Заполните ' + issue.field + ' непустой строкой.';
  return 'Исправьте ' + issue.field + ' по ограничению в invalid.';
}

export function checkArgs(tool, schema, args) {
  const missing = [], invalid = [];
  const full = () => missing.length + invalid.length >= 8;
  function visit(rule, value, field) {
    if (full()) return;
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const types = Array.isArray(rule.type) ? rule.type : [rule.type];
    if (!types.some(t => t === type || t === 'integer' && Number.isSafeInteger(value)) ||
        type === 'number' && !Number.isFinite(value)) {
      invalid.push({ field, expected: types.join('|') });
    } else if (rule.enum && !rule.enum.includes(value)) {
      invalid.push({ field, allowed: rule.enum });
    } else if (rule.minimum != null && value < rule.minimum || rule.maximum != null && value > rule.maximum) {
      invalid.push({ field, minimum: rule.minimum, maximum: rule.maximum });
    } else if (type === 'string') {
      if (rule.minLength != null && [...value].length < rule.minLength) invalid.push({ field, minLength: rule.minLength });
      else if (rule.maxLength != null && [...value].length > rule.maxLength) invalid.push({ field, maxLength: rule.maxLength });
      else if (rule.pattern && !new RegExp(rule.pattern, 'u').test(value)) invalid.push({ field, pattern: rule.pattern });
    } else if (type === 'array') {
      if (value.length < (rule.minItems ?? 0) || value.length > (rule.maxItems ?? Infinity)) {
        invalid.push({ field, minItems: rule.minItems, maxItems: rule.maxItems });
      } else if (rule.items) {
        for (let i = 0; i < value.length && !full(); i++) visit(rule.items, value[i], field + '[' + i + ']');
      }
    } else if (type === 'object') {
      const child = key => field === '$' ? key : field + '.' + key;
      const empty = key => typeof value[key] === 'string' && !value[key].trim() && rule.properties?.[key]?.type === 'string';
      if (rule.anyOf && !rule.anyOf.some(option => option.required.every(key => Object.hasOwn(value, key) && !empty(key)))) {
        invalid.push({ field, requiredAlternatives: rule.anyOf.map(option => option.required) });
      }
      for (const key of rule.required ?? []) {
        if (full()) return;
        if (!Object.hasOwn(value, key) || empty(key)) missing.push(child(key));
      }
      if (full()) return;
      if (rule.additionalProperties === false && Object.keys(value).some(key => !Object.hasOwn(rule.properties ?? {}, key))) {
        const obsolete = tool === 'send_message' && field === '$' && Object.hasOwn(value, 'recipient');
        invalid.push({ field: obsolete ? 'recipient' : field, expected: 'additionalProperties:false' });
      }
      for (const [key, property] of Object.entries(rule.properties ?? {})) {
        if (Object.hasOwn(value, key) && !missing.includes(child(key))) visit(property, value[key], child(key));
      }
    }
  }
  visit(schema, args, '$');
  if (tool === 'workspace_ops' && !missing.length && !invalid.length) {
    const { action, zone, source_node } = args;
    const requireField = key => { if (!args[key]?.trim()) missing.push(key); };
    if (['copy', 'artifact_copy', 'export', 'artifact_read'].includes(action)) requireField('path');
    if (action === 'copy' || action === 'artifact_copy') requireField('destination');
    if (action === 'artifact_list' || action === 'artifact_read' ||
        action === 'artifact_copy' && (zone !== 'output' || source_node !== undefined)) requireField('source_node');
    if (action === 'copy' && zone !== 'output') invalid.push({ field: 'zone', expected: 'output' });
    if (['list_results', 'save_result', 'export'].includes(action) &&
        (source_node !== undefined || args.source_attempt !== undefined)) {
      requireField('source_node');
      requireField('source_attempt');
    } else if (action === 'copy' && source_node !== undefined) {
      invalid.push({ field: 'source_node', expected: 'для копии из шага используйте artifact_copy или export с source_attempt' });
    }
  }
  if (!full() && (tool === 'worker_run' || tool === 'agent') && typeof args?.background === 'boolean' &&
      typeof args.run_in_background === 'boolean' && args.background !== args.run_in_background) {
    invalid.push({ field: 'background', expected: 'same value as run_in_background' });
  }
  if (!missing.length && !invalid.length) return;
  const hint = correction(tool, missing, invalid);
  const details = { code: 'INVALID_ARGUMENTS', tool, execution: 'not_executed', missing, invalid, retry: 'after_correction', hint };
  throw Object.assign(new Error('Неверные аргументы'), { status: 400, details });
}
