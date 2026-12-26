import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { bump } from './scripts/version.js'

const webRoot = fileURLToPath(new URL('./web', import.meta.url))

/** `npm run build` names the build: the version moves on and web/dist/build.json carries what it is (dist is not committed). */
const versionStamp = (mode) => {
  const file = new URL('./package.json', import.meta.url)
  let version
  const readPackage = () => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
  const buildVersion = () => {
    if (version === undefined) {
      const current = readPackage().version
      version = mode === 'production' ? bump(current) : current
    }
    return version
  }
  return {
    name: 'harness-version',
    apply: 'build',
    transformIndexHtml() {
      if (mode === 'development') return
      return [{ tag: 'meta', attrs: { name: 'harness-ui-version', content: buildVersion() }, injectTo: 'head' }]
    },
    closeBundle() {
      if (mode !== 'production' && mode !== 'desktop') return
      const version = buildVersion()
      if (mode === 'production') {
        const lockFile = new URL('./package-lock.json', import.meta.url)
        if (fs.existsSync(lockFile)) {
          const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
          lock.version = lock.packages[''].version = version
          fs.writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`)
        }
        fs.writeFileSync(file, `${JSON.stringify({ ...readPackage(), version }, null, 2)}\n`)
      }
      fs.writeFileSync(path.join(webRoot, 'dist', 'build.json'), JSON.stringify({ version, builtAt: new Date().toISOString() }, null, 2))
      console.log(`версия ${version}`)
    },
  }
}

export default defineConfig(({ mode }) => ({
  root: webRoot,
  plugins: [react(), versionStamp(mode)],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1024, // local app; CodeMirror and xterm are already split into lazy chunks
  },
}))
