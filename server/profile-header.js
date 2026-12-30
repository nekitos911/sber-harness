import { isAlias, isMap, isPair, isScalar, parseDocument, visit } from 'yaml';

// The catalogue reads only this prefix. Never use a partial header as a profile.
export const PROFILE_HEADER_BYTES = 64 * 1024;
const defaultModes = ['default', 'auto-edit', 'auto', 'auto-full'];

export class ProfileError extends Error {
  status = 409;
}

/** A plain role prompt or one YAML mapping followed by the prompt. */
export function parseProfile(text, { name, approvalModes } = {}) {
  const raw = String(text);
  const source = raw.trimStart();
  if (!source.startsWith('---')) return { meta: {}, body: source.trimEnd() };
  const invalid = reason => {
    throw new ProfileError((name ? 'Профиль «' + name + '»' : 'Профиль агента') + '. ' + reason);
  };
  const prefix = raw.slice(0, PROFILE_HEADER_BYTES + 1).trimStart();
  const marker = /^---(?:[ \t]+(?:#[^\r\n]*)?)?\r?$/gm;
  const opening = marker.exec(prefix);
  if (opening?.index !== 0) invalid('Начните заголовок YAML отдельной строкой ---.');
  const closing = marker.exec(prefix);
  const bodyStart = raw.length - source.length + marker.lastIndex;
  if (!closing || Buffer.byteLength(raw.slice(0, bodyStart)) > PROFILE_HEADER_BYTES) {
    invalid('Закройте заголовок YAML отдельной строкой --- в пределах 64 КиБ.');
  }
  const yaml = prefix.slice(opening[0].length, closing.index);
  // Keep IDs and flags as written. Do not copy parser diagnostics (which include input) into chat.
  const doc = parseDocument(yaml, { schema: 'failsafe', strict: true, uniqueKeys: true, prettyErrors: false });
  if (doc.errors.some(error => error.code === 'DUPLICATE_KEY')) invalid('Уберите повторяющиеся поля в заголовке YAML.');
  if (doc.errors.length || doc.warnings.length || doc.contents && !isMap(doc.contents)) {
    invalid('Исправьте заголовок YAML. Ожидается один набор полей профиля.');
  }
  visit(doc, (_, node, path) => {
    if (path.length > 64) invalid('Упростите вложенные поля в заголовке YAML.');
    if (isAlias(node) || node?.anchor || node?.tag || isPair(node) && (!isScalar(node.key) || node.key.value === '<<')) {
      invalid('Используйте простые ключи YAML без тегов, якорей и ссылок.');
    }
  });
  const meta = doc.toJS({ maxAliasCount: 0 }) ?? {};
  for (const key of Object.keys(meta)) {
    if (key !== 'approvalMode' && key.replace(/[\s_-]/g, '').toLowerCase() === 'approvalmode') {
      invalid('Используйте точное имя поля approvalMode.');
    }
  }
  const modes = approvalModes?.length ? approvalModes : defaultModes;
  if (Object.hasOwn(meta, 'approvalMode') && !['plan', 'inherit'].includes(meta.approvalMode) && !modes.includes(meta.approvalMode)) {
    invalid('Укажите поддерживаемый режим в поле approvalMode.');
  }
  for (const key of ['name', 'role', 'model', 'description']) {
    if (Object.hasOwn(meta, key) && typeof meta[key] !== 'string') invalid('Поле ' + key + ' должно быть строкой.');
  }
  // Older profiles use a bare "tools:" for an empty list.
  if (meta.tools === '' && doc.get('tools', true).type === 'PLAIN') meta.tools = [];
  if (Object.hasOwn(meta, 'tools') && (!Array.isArray(meta.tools) || meta.tools.some(tool => typeof tool !== 'string' || !tool.trim()))) {
    invalid('В поле tools укажите список непустых строк.');
  }
  return { meta, body: raw.slice(bodyStart).trim() };
}
