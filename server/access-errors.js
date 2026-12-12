// libuv maps several different Win32 failures to EACCES. Only ERROR_ELEVATION_REQUIRED
// or its HRESULT establishes that the OS specifically required elevation.
const denied = new Set(['EACCES', 'EPERM', 'ERR_ACCESS_DENIED', 'ERROR_ACCESS_DENIED',
  'ERROR_PRIVILEGE_NOT_HELD', 'E_ACCESSDENIED', 'WBEM_E_ACCESS_DENIED', 'ACCESS_DENIED']);
const busy = new Set(['EBUSY', 'ERROR_SHARING_VIOLATION', 'ERROR_LOCK_VIOLATION']);
const number = value => typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
// A child exit code is not GetLastError(), even when it happens to be 740.
const nativeCode = e => e.win32Code ?? e.win32ErrorCode ?? e.nativeErrorCode ?? e.winerror ?? e.win32Error ??
  (e.cmd == null && !e.rpcFailure && e.syscall && number(e.errno) > 0 ? e.errno : undefined);
const hresult = e => e.hresult ?? e.hResult ?? e.HResult;

function systemFailure(error) {
  const seen = new Set();
  let restricted = false;
  for (let e = error; e && typeof e === 'object' && !seen.has(e); e = e.cause) {
    seen.add(e);
    const native = nativeCode(e);
    const win = number(native);
    const hr = number(hresult(e) ?? native);
    const unsigned = hr < 0 ? hr + 0x100000000 : hr;
    if (busy.has(e.code) || busy.has(native) || win === 32 || win === 33 ||
        unsigned === 0x80070020 || unsigned === 0x80070021) return 'BUSY';
    if (e.code === 'ERROR_ELEVATION_REQUIRED' || e.code === 'ELEVATION_REQUIRED' ||
        native === 'ERROR_ELEVATION_REQUIRED' || win === 740 || unsigned === 0x800702e4) {
      return 'ELEVATION_REQUIRED';
    }
    if (denied.has(e.code) || denied.has(native) || win === 5 || win === 1314 ||
        unsigned === 0x80070005 || unsigned === 0x80041003) restricted = true;
  }
  return restricted ? 'ACCESS_DENIED' : null;
}

export const isSharingViolation = error => systemFailure(error) === 'BUSY';

// Windows can report a transient settings rename collision as EPERM without a native code.
export const settingsWriteBusy = e => isSharingViolation(e) || e.syscall === 'rename' &&
  (e.code === 'EAGAIN' || e.code === 'EPERM' && nativeCode(e) == null && hresult(e) == null && !e.cause);

export function accessError(error) {
  const code = systemFailure(error);
  if (code === 'ELEVATION_REQUIRED') return { code, message: 'Нужны права администратора.' };
  return code === 'ACCESS_DENIED' ? { code, message: 'Нет доступа к запрошенному ресурсу.' } : null;
}

export function launchAccessError(error, subject = 'агента') {
  const reason = accessError(error);
  if (!reason) return null;
  const message = reason.code === 'ELEVATION_REQUIRED' ? reason.message : 'Нет доступа к программе или рабочей папке.';
  return Object.assign(new Error(`Не удалось запустить ${subject}. ${message}`, { cause: error }), {
    status: 403, errorCode: reason.code, details: { code: reason.code, errorCode: reason.code },
  });
}
