// Only schema-defined names and limits may appear in errors sent back to an agent.
export function checkArgs(tool, schema, args) {
  const missing = [], invalid = [];
  function visit(rule, value, field) {
    if (missing.length + invalid.length >= 8) return;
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
      if (rule.maxLength != null && [...value].length > rule.maxLength) invalid.push({ field, maxLength: rule.maxLength });
      else if (rule.pattern && !new RegExp(rule.pattern, 'u').test(value)) invalid.push({ field, pattern: rule.pattern });
    } else if (type === 'array') {
      if (value.length < (rule.minItems ?? 0) || value.length > (rule.maxItems ?? Infinity)) {
        invalid.push({ field, minItems: rule.minItems, maxItems: rule.maxItems });
      } else if (rule.items) {
        for (let i = 0; i < value.length && missing.length + invalid.length < 8; i++) visit(rule.items, value[i], field + '[' + i + ']');
      }
    } else if (type === 'object') {
      const child = key => field === '$' ? key : field + '.' + key;
      if (rule.anyOf && !rule.anyOf.some(option => option.required.every(key => Object.hasOwn(value, key)))) {
        invalid.push({ field, requiredAlternatives: rule.anyOf.map(option => option.required) });
      }
      for (const key of rule.required ?? []) {
        if (!Object.hasOwn(value, key) || typeof value[key] === 'string' && !value[key].trim() && rule.properties?.[key]?.type === 'string') missing.push(child(key));
      }
      if (rule.additionalProperties === false && Object.keys(value).some(key => !Object.hasOwn(rule.properties ?? {}, key))) {
        const obsolete = tool === 'send_message' && field === '$' && Object.hasOwn(value, 'recipient');
        invalid.push({ field: obsolete ? 'recipient' : field, expected: 'additionalProperties:false' });
      }
      for (const [key, property] of Object.entries(rule.properties ?? {})) {
        if (Object.hasOwn(value, key)) visit(property, value[key], child(key));
      }
    }
  }
  visit(schema, args, '$');
  if ((tool === 'worker_run' || tool === 'agent') && typeof args?.background === 'boolean' &&
      typeof args.run_in_background === 'boolean' && args.background !== args.run_in_background) {
    invalid.push({ field: 'background', expected: 'same value as run_in_background' });
  }
  if (!missing.length && !invalid.length) return;
  const hint = tool === 'send_message' && (missing.includes('to') || invalid.some(i => i.field === 'recipient'))
    ? 'Укажите подтверждённого адресата в to или адрес parent для сообщения координатору. Поле «recipient» не поддерживается. Текст передайте в body.'
    : 'Исправьте указанные поля по схеме и отправьте исправленный вызов.';
  const details = { code: 'INVALID_ARGUMENTS', tool, execution: 'not_executed', missing, invalid, retry: 'after_correction', hint };
  throw Object.assign(new Error('Неверные аргументы ' + tool + ': ' + [...missing, ...invalid.map(i => i.field)].join(', ')), { status: 400, details });
}
