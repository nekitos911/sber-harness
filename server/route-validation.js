export const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// An open tab can outlive a Runtime upgrade. Do not silently downgrade a UI
// confirmation to the legacy script API. This is a compatibility check only.
export function requireWindowSnapshot(req, present) {
  if (!present && req?.headers?.['sec-fetch-site'] === 'same-origin') {
    fail(409, 'Данные старого окна нельзя сверить. Откройте обновлённое окно Harness и проверьте действие заново.');
  }
}

/**
 * Text whose letters were lost on the way: no letter at all, several «??» groups (Cyrillic sent by a non-UTF-8 client,
 * e.g. Windows PowerShell 5.1 Invoke-RestMethod). Refused so the caller fixes the encoding instead of making a «?????» chat.
 */
export const garbled = (t) => typeof t === 'string' && !/\p{L}/u.test(t) && /\?{2,}[\s\p{P}]+\?{2,}/u.test(t);
export function notGarbled(...texts) {
  if (texts.some(garbled)) fail(400, 'При передаче буквы заменились знаками «?». Отправьте тело запроса как байты UTF-8 с типом application/json; charset=utf-8.');
}

/** Validates `obj` against { field: 'string' | 'string?' | 'boolean?' | 'number?' | 'array?' }. */
export function check(obj, spec) {
  for (const [k, t] of Object.entries(spec)) {
    const optional = t.endsWith('?');
    const type = optional ? t.slice(0, -1) : t;
    const v = obj[k];
    if (v === undefined || v === null) {
      if (!optional) fail(400, `нужен параметр ${k}`);
      continue;
    }
    const ok = type === 'array' ? Array.isArray(v) && v.every((x) => typeof x === 'string') : typeof v === type;
    if (!ok) fail(400, `${k}: нужен ${type === 'array' ? 'массив строк' : `тип ${type}`}`);
  }
  return obj;
}

export const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => k in obj).map((k) => [k, obj[k]]));

export const cwdOf = (q) => check(q, { cwd: 'string' }).cwd;
