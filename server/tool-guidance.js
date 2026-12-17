import { createHash } from 'node:crypto';

// Learn from the shape of completed calls. Never persist arguments, output,
// unknown field names, user text, model output or session identifiers.
export function createToolGuidance(db) {
  const pending = new WeakMap();
  const revision = tool => createHash('sha256').update(JSON.stringify(tool.inputSchema)).digest('hex').slice(0, 20);
  function forTool(tool) {
    const record = db.toolGuidance?.[tool.name];
    if (!record || record.streak >= 3 || record.schema !== revision(tool)) return '';
    const { properties = {}, required = [] } = tool.inputSchema;
    const names = Object.keys(properties);
    const fields = required.map(name => {
      const choices = properties[name]?.enum;
      return choices?.length ? name + ' (' + choices.join('|') + ')' : name;
    });
    const extra = names.filter(k => !required.includes(k));
    return [fields.length && 'Обязательно передай ' + fields.join(', ') + '.',
      record.extra && !extra.length && 'Не добавляй других полей.',
      record.extra && extra.length > 0 && 'Дополнительно допустимы только ' + extra.join(', ') + '.']
      .filter(Boolean).join(' ').slice(0, 360);
  }
  return {
    forTool,
    current(session, tools, allowed = () => true) {
      const name = pending.get(session);
      const tool = name && allowed(name) && tools.find(t => t.name === name);
      const hint = tool && forTool(tool);
      return hint ? tool.name + ' — ' + hint : '';
    },
    observe(session, tool, call) {
      if (!tool || !['mcp__harness__' + tool.name, 'harness.' + tool.name].includes(call?.name)) return;
      const prior = db.toolGuidance?.[tool.name];
      if (call.status === 'ok') {
        if (pending.get(session) === tool.name) pending.delete(session);
        if (prior && prior.streak < 3 && prior.schema === revision(tool)) prior.streak++;
        return;
      }
      if (call.status !== 'error' || call.unconfirmed || call.mcpIdentityConflict || !call.input ||
          typeof call.input !== 'object' || Array.isArray(call.input)) return;
      const { required = [], additionalProperties, properties = {} } = tool.inputSchema;
      const extra = additionalProperties === false && Object.keys(call.input).some(key => !Object.hasOwn(properties, key));
      const missing = required.some(key => !Object.hasOwn(call.input, key));
      const invalid = required.some(key => properties[key]?.enum && !properties[key].enum.includes(call.input[key]));
      if (!(missing || invalid || extra)) return;
      const schema = revision(tool);
      const previous = prior?.schema === schema ? prior : null;
      (db.toolGuidance ??= {})[tool.name] = { schema, errors: (previous?.errors ?? 0) + 1,
        extra: extra || !!previous?.extra, streak: 0 };
      pending.set(session, tool.name);
    },
  };
}
