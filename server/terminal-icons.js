import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { discoverShells } from './shell-profiles.js';

const exec = promisify(execFile);

// The script is constant. Paths are data from the local catalogue, never PowerShell source.
const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$result = @{}
foreach ($item in (ConvertFrom-Json -InputObject $env:HARNESS_TERMINAL_ICONS)) {
  $icon = $bitmap = $stream = $null
  try {
    if (![IO.File]::Exists($item.file)) { continue }
    $icon = [Drawing.Icon]::ExtractAssociatedIcon($item.file)
    $bitmap = $icon.ToBitmap()
    $stream = New-Object IO.MemoryStream
    $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
    $result[$item.id] = [Convert]::ToBase64String($stream.ToArray())
  } catch {
    continue
  } finally {
    if ($stream) { $stream.Dispose() }
    if ($bitmap) { $bitmap.Dispose() }
    if ($icon) { $icon.Dispose() }
  }
}
[Console]::Write((ConvertTo-Json -InputObject $result -Compress))
`;

// Reject UNC entries before discovery probes PATH. Icon lookup must stay local.
function localFile(file) {
  if (!/^[a-z]:[\\/]/i.test(file)) return false;
  try { return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; }
}

async function extract() {
  if (process.platform !== 'win32') return {};
  const items = discoverShells(process.platform, process.env, localFile).map(({ id, command }) => ({
    id, file: id === 'git-bash' ? path.resolve(path.dirname(command), '..', 'git-bash.exe') : command,
  }));
  if (!items.length) return {};
  const host = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await exec(host, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, shell: false, timeout: 10000, maxBuffer: 256 * 1024,
    env: { ...process.env, HARNESS_TERMINAL_ICONS: JSON.stringify(items) },
  });
  const result = JSON.parse(stdout);
  const icons = {};
  for (const { id } of items) {
    const png = result[id];
    if (typeof png === 'string' && /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(png)) icons[id] = 'data:image/png;base64,' + png;
  }
  return { icons, complete: items.every(({ id }) => icons[id]) };
}

// Share the first request across windows, including while the batch is still running.
let cached, expires = 0;
export function terminalIcons() {
  if (!cached || Date.now() >= expires) {
    expires = Infinity;
    cached = extract().catch(() => ({})).then(({ icons = {}, complete }) => {
      expires = Date.now() + (complete ? 300000 : 15000);
      return icons;
    });
  }
  return cached;
}
