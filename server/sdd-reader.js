// Keep small bundles compatible with previous clients. Larger ones retain the
// complete manifest and use the same immutable source for every subsequent read.
const inlineBytes = 32 * 1024;
const pageChars = 12000;

export function externalDelivery(read) {
  if (!read) return {};
  const { artifacts, references = [] } = read.externalSdd;
  const bytes = [...artifacts, ...references].reduce((sum, item) => sum + item.size, 0);
  if (bytes <= inlineBytes) return { externalSddArtifacts: read.artifacts,
    ...(references.length && { externalSddReferences: read.references }) };
  return { artifactRead: { kind: 'artifact', sourceDigest: read.externalSdd.digest,
    hint: 'Вызови workflow_read_source с kind="artifact", sourceDigest и address из externalSdd.artifacts. Пока есть nextOffset, передавай его как offset. Материалы references только для справки.' } };
}

export function documentPage(text, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length ||
      offset > 0 && /[\uDC00-\uDFFF]/u.test(text[offset])) {
    throw Object.assign(new Error('Используйте nextOffset предыдущей части этого документа.'), { status: 400 });
  }
  let end = Math.min(offset + pageChars, text.length);
  if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end])) end--;
  return { content: text.slice(offset, end), ...(offset && { offset }), ...(end < text.length && { nextOffset: end }) };
}
