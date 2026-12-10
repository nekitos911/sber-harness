// Compare in the most restrictive filesystem namespace shared by supported hosts.
export function portableKey(file) {
  const segments = file.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\ufffd<>:"\\|?*]|[ .]$/.test(part)
    || /^\.(?:git)(?:~\d+)?$/i.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw Object.assign(new Error('Снимок содержит непереносимый путь'), { status: 409 });
  }
  return segments.map((part) => part.normalize('NFC').toLowerCase()).join('/');
}

export const overlaps = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
