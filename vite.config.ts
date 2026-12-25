import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { buildThirdPartyNotices } from './scripts/third-party-notices.ts'
import { ortRuntime, ortWebgpuEntry } from './scripts/vite-plugin-ort-runtime.ts'

const rootDir = fileURLToPath(new URL('.', import.meta.url))
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string
}

function git(args: string): string {
  try {
    return execSync(`git ${args}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch {
    return ''
  }
}

const commit = git('rev-parse HEAD')
const dirty = commit && git('status --porcelain') ? '-dirty' : ''

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
}

/** 在开发服务器和生产构建产物中提供 GPL-3.0 许可证全文与第三方依赖声明。 */
function legalFiles(): Plugin {
  const licenseText = readFileSync(new URL('./LICENSE', import.meta.url), 'utf8')
  let cachedNotices: string | null = null
  const getNotices = () => (cachedNotices ??= buildThirdPartyNotices(rootDir))
  return {
    name: 'anime2rel-legal-files',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0]
        if (path !== '/LICENSE.txt' && path !== '/THIRD_PARTY_NOTICES.txt') return next()
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end(path === '/LICENSE.txt' ? licenseText : getNotices())
      })
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'LICENSE.txt', source: licenseText })
      this.emitFile({ type: 'asset', fileName: 'THIRD_PARTY_NOTICES.txt', source: getNotices() })
    },
  }
}

const ort = ortRuntime()

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), legalFiles(), ort.main],
  resolve: {
    alias: [
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      { find: /^onnxruntime-web\/webgpu$/, replacement: ortWebgpuEntry },
    ],
  },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_COMMIT__: JSON.stringify(commit ? commit.slice(0, 7) + dirty : 'v2'),
    __SOURCE_URL__: JSON.stringify(process.env.A2R_SOURCE_URL || ''),
  },
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  worker: { format: 'es', plugins: () => [ort.worker] },
  build: {
    target: 'es2023',
    chunkSizeWarningLimit: 1500,
  },
})
