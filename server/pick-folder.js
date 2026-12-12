// The system's own «choose a folder» window, opened by the harness on the person's machine (the browser never gives a
// folder's path). Windows: the Explorer dialog (IFileOpenDialog, FOS_PICKFOLDERS) via the shared shell helper; macOS:
// osascript; Linux: zenity. → the chosen path, null when cancelled; throws { status: 501 } when there is no such window.
import { windowsShellHelper } from './explorer-focus.js';
import { spawn } from 'node:child_process';

async function command(title, initial) {
  if (process.platform === 'win32') {
    const exe = await windowsShellHelper().catch(cause => {
      throw Object.assign(new Error('Системное окно недоступно.', { cause }), { status: 501 });
    });
    if (!exe) throw Object.assign(new Error('Системное окно недоступно. Выберите папку в приложении.'), { status: 501 });
    return [exe, ['pick']];
  }
  if (process.platform === 'darwin') {
    const at = initial ? ` default location (POSIX file ${JSON.stringify(initial)})` : '';
    return ['osascript', ['-e', `POSIX path of (choose folder with prompt ${JSON.stringify(title)}${at})`]];
  }
  return ['zenity', ['--file-selection', '--directory', `--title=${title}`, ...(initial ? [`--filename=${initial.replace(/\/?$/, '/')}`] : [])]];
}

let open = null; // one window at a time

export function pickFolder({ title = 'Выбор папки', initial = null } = {}) {
  if (open) return Promise.reject(Object.assign(new Error('окно выбора папки уже открыто'), { status: 409 }));
  open = command(title, initial).then(([exe, args]) => new Promise((resolve, reject) => {
    // shell: false; title and folder go through the environment, never into the script text
    const p = spawn(exe, args, { shell: false, windowsHide: true, env: { ...process.env, HARNESS_PICK_TITLE: title, HARNESS_PICK_INITIAL: initial || '' } });
    p.stdout.setEncoding('utf8');
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => reject(Object.assign(new Error(`на этом компьютере нет системного окна выбора папки (${e.code || e.message})`, { cause: e }), { status: 501 })));
    p.on('close', (code) => {
      if (process.platform === 'win32' && [5, 740, 1314].includes(code)) {
        return reject(Object.assign(new Error('Системное окно недоступно.'), { status: 501, win32Code: code }));
      }
      const t = out.trim();
      const path = t.length > 1 && t.endsWith('/') ? t.slice(0, -1) : t; // osascript ends a folder with «/»
      if (path) return resolve(path);
      // cancelled: osascript says so with code 1 («User canceled»), zenity with 1, Windows prints nothing
      if (code === 0 || (code === 1 && (process.platform === 'darwin' ? /cancel|\(-128\)/i.test(err) : process.platform !== 'win32' && !err.trim()))) return resolve(null);
      reject(Object.assign(new Error(`окно выбора папки не открылось: ${err.trim().split('\n').slice(-2).join(' ') || `код ${code}`}`), { status: 501 }));
    });
  })).finally(() => { open = null; });
  return open;
}
