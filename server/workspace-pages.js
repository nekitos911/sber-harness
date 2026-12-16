// workspace_ops offsets are UTF-16 indices, including for text inside ZIPs.
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
export const pageSize = 16000;

const insidePair = (text, offset) => text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff;

export function page(content, args) {
  // Explicit Base64 reads without a range return a complete decodable payload.
  if (args.offset == null && args.limit == null && (args.encoding === 'base64' || content.length <= pageSize)) return { content };
  return textPage(content, args);
}

export function textPage(content, args) {
  const from = args.offset ?? 0;
  if (from > content.length) fail(400, 'Смещение выходит за конец файла.');
  if (insidePair(content, from)) fail(400, 'Смещение внутри символа. Используйте nextOffset предыдущей страницы.');
  let end = Math.min(content.length, from + (args.limit ?? pageSize));
  if (end < content.length && insidePair(content, end)) {
    end += end === from + 1 ? 1 : -1;
  }
  return { content: content.slice(from, end), nextOffset: end < content.length ? end : null, length: content.length };
}

export function searchPage(content, { text, offset = 0, limit = 100 }) {
  if (typeof text !== 'string' || !text || text.length > 500) fail(400, 'Укажите текст поиска до 500 символов.');
  const matches = [];
  let size = 0;
  for (let start = 0, i = 0; start < content.length; i++) {
    const next = content.indexOf('\n', start);
    const line = content.slice(start, next === -1 ? content.length : next);
    start = next < 0 ? content.length : next + 1;
    if (i < offset) continue;
    const index = line.indexOf(text);
    if (index < 0) continue;
    // A long generated line may have its only match well beyond its prefix.
    let from = index + text.length <= 1000 ? 0 : Math.max(0, index - 200);
    if (insidePair(line, from)) from--;
    const end = from + 1000;
    const match = { line: i + 1, text: line.slice(from, insidePair(line, end) ? end - 1 : end) };
    size += JSON.stringify(match).length + 1;
    if (size > pageSize || matches.length >= Math.min(limit, 100)) return { matches, nextOffset: i };
    matches.push(match);
  }
  return { matches };
}
