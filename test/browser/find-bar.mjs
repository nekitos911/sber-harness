// node test/browser/find-bar.mjs — exercise actual Text/Range offsets, CSS visibility and inline boundaries.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

function check() {
  const root = document.querySelector('main')
  function expect(query, ...expected) {
    const actual = findRanges(root, query).map(range => range.toString())
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw Error(JSON.stringify({ query, actual, expected }))
    }
  }

  root.innerHTML = '<p>Полужирный <strong>полу</strong>жи<em>рный</em><code>текст</code></p>'
  expect('ПОЛУЖИРНЫЙ', 'Полужирный', 'полужирный')
  expect('уЖирныйт', 'ужирныйт')
  expect('жи', 'жи', 'жи')
  expect('')
  root.innerHTML = '<p>İx [<b>a</b>].* (a)+? 🧑🏽<span>\u200d💻</span>!</p>'
  expect('x', 'x')
  expect('[a].*', '[a].*')
  expect('(a)+?', '(a)+?')
  expect('🧑🏽‍💻!', '🧑🏽‍💻!')
  expect('!', '!')
  root.innerHTML = '<p><b>пот</b>ок<strong>по</strong>т</p>'
  expect('поток', 'поток')
  root.querySelector('p').lastChild.appendData('ок')
  expect('поток', 'поток', 'поток')

  root.innerHTML = '<p>лев</p><p>ый</p><table><tr><td>лев</td><td>ый</td></tr></table>' +
    '<span data-mid="1">лев</span><span data-mid="2">ый</span>' +
    '<button>лев</button><button>ый</button>лев<input>ый лев<br>ый лев<span role="button">ый</span>' +
    '<details><summary>шапка</summary>тайна</details>'
  expect('левый')
  expect('шапка', 'шапка')
  expect('тайна')
  root.querySelector('details').open = true
  expect('тайна', 'тайна')
  for (const attr of ['inert', 'hidden', 'aria-hidden="true"', 'class="chat-find"', 'style="display:none"', 'style="visibility:hidden"']) {
    root.innerHTML = 'лев<span ' + attr + '>тайна</span>ый'
    expect('левый')
    expect('тайна')
  }
}

const temp = await mkdtemp(join(tmpdir(), 'find-bar-'))
try {
  const source = await readFile(new URL('../../web/src/components/chat/findRanges.ts', import.meta.url), 'utf8')
  const file = join(temp, 'test.html')
  await writeFile(file, `<!doctype html><meta charset="utf-8"><main></main><script type="module">
    ${stripTypeScriptTypes(source)}
    try { (${check})(); document.body.textContent = 'PASS' }
    catch (error) { document.body.textContent = error.stack }
  </script>`)
  const { stdout } = await promisify(execFile)(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless', '--disable-background-networking', '--disable-sync', '--disable-component-update', '--no-first-run',
    '--user-data-dir=' + join(temp, 'profile'), '--dump-dom', pathToFileURL(file).href,
  ], { windowsHide: true, timeout: 30000 })
  assert.match(stdout, /<body>PASS<\/body>/)
  console.log('Find ranges passed')
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 10 })
}
