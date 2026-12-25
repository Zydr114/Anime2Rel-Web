/**
 * 收集并生成 Anime2Rel 的第三方依赖与模型权重许可声明（THIRD_PARTY_NOTICES.txt）。
 * - 递归遍历 package.json 的所有运行时依赖（兼容 pnpm 符号链接布局），读取各自包内 LICENSE 文本；
 * - 补充非主包打包的运行时组件（ONNX Runtime Web 完整第三方声明、Instrument Serif OFL-1.1 字体、depth/models.json 预训练模型权重）。
 */
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

interface PackageJson {
  name?: string
  version?: string
  license?: string | { type?: string }
  repository?: string | { url?: string }
  homepage?: string
  dependencies?: Record<string, string>
}

interface ModelEntry {
  name: string
  repo: string
  upstreamUrl: string
  revision: string
  license: string
}

interface NoticeEntry {
  key: string
  name: string
  version?: string
  license: string
  url: string
  text: string
}

function readText(path: string): string {
  return readFileSync(path, 'utf8').trim()
}

function formatLicense(lic: PackageJson['license']): string {
  if (!lic) return 'UNKNOWN'
  if (typeof lic === 'string') return lic
  return lic.type ?? 'UNKNOWN'
}

function formatRepo(pkg: PackageJson): string {
  if (typeof pkg.repository === 'string') return pkg.repository
  if (pkg.repository?.url) return pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '')
  return pkg.homepage ?? ''
}

function readPackageLicenseText(pkgDir: string): string {
  const files = readdirSync(pkgDir)
  const candidates = files
    .filter((f) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(f))
    .sort((a, b) => a.length - b.length)
  const chunks: string[] = []
  for (const file of candidates) {
    try {
      const content = readFileSync(join(pkgDir, file), 'utf8').trim()
      if (content) chunks.push(content)
    } catch {
      // ignore non-regular files / directories
    }
  }
  return chunks.join('\n\n')
}

function collectRuntimeNpmPackages(rootDir: string): NoticeEntry[] {
  const rootPkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as PackageJson
  const visited = new Map<string, NoticeEntry>()
  const queue: { fromFile: string; depName: string }[] = []

  const rootPkgPath = join(rootDir, 'package.json')
  for (const depName of Object.keys(rootPkg.dependencies ?? {})) {
    queue.push({ fromFile: rootPkgPath, depName })
  }

  while (queue.length > 0) {
    const item = queue.shift()!
    let pkgJsonPath: string | null = null
    try {
      const req = createRequire(item.fromFile)
      pkgJsonPath = req.resolve(`${item.depName}/package.json`)
    } catch {
      // 某些包的 exports 不暴露 package.json，尝试直接定位目录
      let cur = dirname(item.fromFile)
      for (let i = 0; i < 6; i++) {
        const candidate = join(cur, 'node_modules', item.depName, 'package.json')
        if (existsSync(candidate)) {
          pkgJsonPath = candidate
          break
        }
        const parent = dirname(cur)
        if (parent === cur) break
        cur = parent
      }
    }
    if (!pkgJsonPath) continue

    const realPkgPath = realpathSync(pkgJsonPath)
    const pkgDir = dirname(realPkgPath)
    const pkg = JSON.parse(readFileSync(realPkgPath, 'utf8')) as PackageJson
    const name = pkg.name ?? item.depName
    const version = pkg.version ?? '0.0.0'
    const key = `${name}@${version}`
    if (visited.has(key)) continue

    // onnxruntime-web 与 @fontsource/instrument-serif 由下方专用条目补充完整声明
    if (name !== 'onnxruntime-web') {
      const license = formatLicense(pkg.license)
      const text = readPackageLicenseText(pkgDir) || `Distributed under the ${license} license.`
      visited.set(key, {
        key,
        name,
        version,
        license,
        url: formatRepo(pkg),
        text,
      })
    }

    for (const subDep of Object.keys(pkg.dependencies ?? {})) {
      queue.push({ fromFile: realPkgPath, depName: subDep })
    }
  }

  return Array.from(visited.values()).sort((a, b) => a.key.localeCompare(b.key))
}

export function buildThirdPartyNotices(rootDir: string): string {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as PackageJson
  const modelsManifest = JSON.parse(readFileSync(join(rootDir, 'src/depth/models.json'), 'utf8')) as {
    models: Record<string, ModelEntry>
  }
  const apacheText = readText(join(rootDir, 'licenses/Apache-2.0.txt'))
  const ortLicense = readText(join(rootDir, 'licenses/onnxruntime-LICENSE'))
  const ortThirdParty = readText(join(rootDir, 'licenses/onnxruntime-ThirdPartyNotices.txt'))

  const npmEntries = collectRuntimeNpmPackages(rootDir)

  const specialEntries: NoticeEntry[] = [
    {
      key: 'onnxruntime-web',
      name: `ONNX Runtime Web (onnxruntime-web@${pkg.dependencies?.['onnxruntime-web'] ?? 'unknown'}, WebAssembly & WebGPU runtime)`,
      license: 'MIT',
      url: 'https://github.com/microsoft/onnxruntime',
      text: `${ortLicense}\n\n${ortThirdParty}`,
    },
    ...Object.values(modelsManifest.models).map((m) => ({
      key: `model:${m.name}`,
      name: `${m.name} 预训练深度模型权重 (ONNX ${m.repo}@${m.revision.slice(0, 8)})`,
      license: m.license,
      url: m.upstreamUrl,
      text:
        m.license === 'Apache-2.0'
          ? apacheText
          : `License: ${m.license}\nUpstream: ${m.upstreamUrl}\nPretrained weights are subject to ${m.license} (see upstream repository for full terms).`,
    })),
  ]

  const header = [
    'Anime2Rel 第三方组件与模型权重许可声明',
    'Anime2Rel Third-Party Software & Model Notices',
    '====================================================================',
    '',
    'Anime2Rel 本身以 GNU General Public License v3.0 (GPL-3.0-or-later) 开源发布。',
    '以下列出了本软件包含、链接或使用的第三方开源组件、字体与预训练模型权重，',
    '每一项均按其各自的许可证条款分发。',
    '',
    '目录 / Summary:',
    ...npmEntries.map((e) => `- ${e.name}@${e.version} (${e.license})${e.url ? ` — ${e.url}` : ''}`),
    ...specialEntries.map((e) => `- ${e.name} (${e.license})${e.url ? ` — ${e.url}` : ''}`),
  ].join('\n')

  const formatSection = (e: NoticeEntry) =>
    [
      '--------------------------------------------------------------------',
      `== ${e.version ? `${e.name}@${e.version}` : e.name}`,
      `License: ${e.license}`,
      e.url ? `Repository / Upstream: ${e.url}` : '',
      '',
      e.text.trim(),
    ]
      .filter((line, idx) => line !== '' || idx === 4)
      .join('\n')

  return [header, ...npmEntries.map(formatSection), ...specialEntries.map(formatSection)].join('\n\n') + '\n'
}

// 直接通过 CLI 执行时，将结果写入仓库根目录 THIRD_PARTY_NOTICES.txt
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const out = buildThirdPartyNotices(rootDir)
  writeFileSync(join(rootDir, 'THIRD_PARTY_NOTICES.txt'), out, 'utf8')
  console.log(`Generated THIRD_PARTY_NOTICES.txt (${(Buffer.byteLength(out, 'utf8') / 1024).toFixed(1)} KB)`)
}
