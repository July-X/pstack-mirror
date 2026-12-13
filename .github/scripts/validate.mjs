#!/usr/bin/env node
/**
 * pstack-mirror package invariants.
 *
 * 独立可执行的判据校验脚本，供 sync.mjs（同步第 4 步）、PR 检查与
 * workflow_dispatch 的 validate-only 入口共用。零外部 npm 依赖，只使用
 * Node.js built-in 模块，Windows 与 Linux 行为一致。
 *
 * 用法：
 *   node .github/scripts/validate.mjs --dir . [--upstream <pstack 路径>] [--prev-manifest <path>]
 *
 * 任一项不通过都会打印原因并以非零退出码结束。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** 同步脚本保证不会出现的裁剪路径（设计稿 §2.3 T1）。 */
export const EXCLUDED_PATHS = [
  'assets/',
  'docs/guide/images/',
  'automations/',
  'skills/statechart/scripts/lean/',
  'skills/statechart/scripts/test/corpus/',
]

export const VERSION_FILE = 'pstack-version.json'
export const MANIFEST_FILE = 'pstack-manifest.json'
export const ADAPTER_SKILL = 'skills/pstack-dsh'
export const ADAPTER_NAME = 'pstack-dsh'

/** 商店扫描深度上限（manage.rs 的 SCAN_MAX_DEPTH = 3）。 */
const SCAN_MAX_DEPTH = 3
const MAX_FILES = 400
const MAX_BYTES = 1_500_000
const SKIP_DIR_NAMES = new Set(['.git', '.staging', 'node_modules'])
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SHA_RE = /^[0-9a-f]{40}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const VERSION_RE = /^\d+\.\d+\.\d+$/
const COMMIT_SOURCES = new Set(['pstack-path', 'head-fallback'])

/** 设计稿 §5.2 点名的 Cursor 独有 token：出现在上游正文里就必须在 mapping.md 有条目。 */
export const CURSOR_ONLY_TOKENS = [
  'AskQuestion',
  'subagent_type',
  'run_in_background',
  'environment: "cloud"',
  '.cursor/',
  'agent-transcripts',
  'cursor-team-kit',
]

/** 相对引用检查覆盖的技能正文（设计稿 §5.2「相对引用」）。 */
const RELATIVE_REF_SKILLS = ['skills/poteto-help/SKILL.md', 'skills/poteto-mode/SKILL.md']

const isWindows = process.platform === 'win32'

/** POSIX 规范化相对路径；跨平台生成相同字符串，用于排序与哈希。 */
export function toPosix(rel) {
  return rel.split(path.sep).join('/')
}

/** 递归列出目录树；默认跳过 .git / .staging / node_modules。 */
export async function walk(root, { skipSkipped = true } = {}) {
  const out = []
  async function visit(absDir, relDir, depth) {
    const names = (await fsp.readdir(absDir)).sort()
    for (const name of names) {
      const abs = path.join(absDir, name)
      const rel = relDir ? `${relDir}/${name}` : name
      if (skipSkipped && depth === 0 && SKIP_DIR_NAMES.has(name)) continue
      let st
      try {
        st = await fsp.lstat(abs)
      } catch {
        continue
      }
      out.push({
        abs,
        rel,
        kind: st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other',
        stat: st,
      })
      if (st.isDirectory()) await visit(abs, rel, depth + 1)
    }
  }
  await visit(root, '', 0)
  return out
}

/**
 * 是否为符号链接 / 目录联接。
 * Node 在 Windows 上把 junction 也报告为 symbolic link；再加一条 realpath
 * 兜底，避免某些重解析点被漏检。基准用包根的 realpath：仓库所在祖先路径
 * 本身含 junction 或位于 subst 盘时，否则所有条目都会被误判成链接。
 */
export function isLinkLike(entry, realRoot) {
  if (entry.stat.isSymbolicLink()) return true
  if (!isWindows) return false
  try {
    const real = path.resolve(fs.realpathSync.native(entry.abs)).toLowerCase()
    const base = realRoot
      ? path.resolve(realRoot, ...entry.rel.split('/')).toLowerCase()
      : path.resolve(entry.abs).toLowerCase()
    return real !== base
  } catch {
    return false
  }
}

/** 简单 YAML frontmatter 解析：支持引号、多行折叠（>）与字面（|）块。 */
export function parseFrontmatter(text) {
  const normalized = text.replace(/^\uFEFF/, '')
  const lines = normalized.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return { has: false, data: {} }
  let end = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i
      break
    }
  }
  if (end === -1) return { has: false, data: {} }
  const data = {}
  let key = null
  let mode = null
  let buffer = []
  const flush = () => {
    if (key === null) return
    if (mode === 'folded') data[key] = buffer.join(' ').replace(/\s+/g, ' ').trim()
    else if (mode === 'literal') data[key] = buffer.join('\n').trim()
    else data[key] = buffer.join(' ').trim()
    key = null
    mode = null
    buffer = []
  }
  for (let i = 1; i < end; i += 1) {
    const raw = lines[i]
    if (/^\s*$/.test(raw)) {
      if (mode) buffer.push('')
      continue
    }
    if (/^\s+\S/.test(raw) && key !== null) {
      buffer.push(raw.trim())
      continue
    }
    flush()
    const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(raw.trim())
    if (!m) continue
    key = m[1]
    const value = m[2]
    if (value === '>' || value === '>-') mode = 'folded'
    else if (value === '|' || value === '|-') mode = 'literal'
    else if (value !== '') {
      buffer = [stripQuotes(value)]
      mode = null
    } else {
      buffer = []
      mode = null
    }
  }
  flush()
  return { has: true, data }
}

function stripQuotes(value) {
  const v = value.trim()
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    const inner = v.slice(1, -1)
    return v.startsWith('"') ? inner.replace(/\\"/g, '"') : inner.replace(/''/g, "'")
  }
  return v
}

/** 规范化 description：去引号、折叠多行、压缩空白。 */
function normalizeDescription(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

/** 目录内容哈希：按 POSIX 相对路径排序，逐文件纳入路径与原始字节。 */
export async function hashTree(root) {
  const entries = (await walk(root)).filter((e) => e.kind === 'file')
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const hash = createHash('sha256')
  let bytes = 0
  for (const entry of entries) {
    const buf = await fsp.readFile(entry.abs)
    hash.update(toPosix(entry.rel), 'utf8')
    hash.update('\0')
    hash.update(buf)
    hash.update('\0')
    bytes += buf.length
  }
  return { sha256: hash.digest('hex'), fileCount: entries.length, bytes }
}

/** 技能目录哈希（manifest 的 sha256/bytes）。 */
export async function hashSkillDir(absDir) {
  return hashTree(absDir)
}

/** 找到包内所有技能文件，遵循商店 SCAN_MAX_DEPTH = 3。 */
export async function findSkillFiles(root) {
  const found = []
  async function visit(absDir, depth) {
    if (depth > SCAN_MAX_DEPTH) return
    const entries = await fsp.readdir(absDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (SKIP_DIR_NAMES.has(entry.name)) continue
      const childAbs = path.join(absDir, entry.name)
      const childRel = toPosix(path.relative(root, childAbs))
      if (depth + 1 <= SCAN_MAX_DEPTH) {
        const skillFile = path.join(childAbs, 'SKILL.md')
        if (fs.existsSync(skillFile)) found.push({ rel: childRel, dir: childAbs, file: skillFile })
        else await visit(childAbs, depth + 1)
      }
    }
  }
  await visit(root, 0)
  return found
}

async function readJson(file) {
  const text = await fsp.readFile(file, 'utf8')
  return JSON.parse(text)
}

function fail(errors, message) {
  errors.push(message)
}

/** 校验主入口；返回结构化结果而不直接退出，方便 sync.mjs 复用。 */
export async function validatePackage({ dir, upstream, prevManifest } = {}) {
  const root = path.resolve(dir ?? '.')
  const errors = []
  const warnings = []
  const info = {}

  if (!fs.existsSync(root)) {
    return { ok: false, errors: [`目标目录不存在: ${root}`], warnings, info }
  }

  const entries = await walk(root)
  let realRoot
  try {
    realRoot = fs.realpathSync.native(root)
  } catch {
    realRoot = root
  }
  const linkEntries = entries.filter((e) => e.kind === 'link' || (e.kind !== 'other' && isLinkLike(e, realRoot)))
  const otherEntries = entries.filter((e) => e.kind === 'other')
  const files = entries.filter((e) => e.kind === 'file')

  // ---- 8. 无符号链接 / 目录联接 ----
  if (linkEntries.length) {
    for (const entry of linkEntries) fail(errors, `存在符号链接或目录联接: ${entry.rel}`)
  }
  for (const entry of otherEntries) fail(errors, `存在非普通文件/目录的特殊文件: ${entry.rel}`)

  // ---- 9. 体积与文件数上限 ----
  let totalBytes = 0
  for (const entry of files) totalBytes += entry.stat.size
  info.fileCount = files.length
  info.bytes = totalBytes
  if (files.length > MAX_FILES) fail(errors, `总文件数 ${files.length} 超过上限 ${MAX_FILES}`)
  if (totalBytes > MAX_BYTES) fail(errors, `总字节数 ${totalBytes} 超过上限 ${MAX_BYTES}`)

  // ---- 1. frontmatter 规范 + 2. 名称唯一 ----
  const skillFiles = await findSkillFiles(root)
  const skills = []
  const seen = new Map()
  for (const skill of skillFiles) {
    const dirName = path.basename(skill.dir)
    const text = await fsp.readFile(skill.file, 'utf8')
    const { has, data } = parseFrontmatter(text)
    if (!has) {
      fail(errors, `${skill.rel}/SKILL.md 缺少 YAML frontmatter`)
      continue
    }
    const name = typeof data.name === 'string' ? data.name.trim() : ''
    const description = normalizeDescription(data.description)
    if (!name) fail(errors, `${skill.rel}/SKILL.md frontmatter 缺少 name`)
    else if (!NAME_RE.test(name)) fail(errors, `${skill.rel}/SKILL.md 的 name "${name}" 不是 kebab-case`)
    else if (name !== dirName) fail(errors, `${skill.rel}/SKILL.md 的 name "${name}" 与目录名 "${dirName}" 不一致`)
    if (!description) fail(errors, `${skill.rel}/SKILL.md 的 description 缺失或为空`)
    if (name) {
      if (seen.has(name)) fail(errors, `技能 name 重复: "${name}"（${seen.get(name)} 与 ${skill.rel}）`)
      else seen.set(name, skill.rel)
    }
    skills.push({ name, path: skill.rel, description })
  }
  info.skills = skills
  if (skills.length === 0) fail(errors, 'skills/ 下没有找到任何技能（缺少 SKILL.md）')

  // ---- 3. 数量与清单一致 ----
  const manifestPath = path.join(root, MANIFEST_FILE)
  let manifest = null
  if (!fs.existsSync(manifestPath)) {
    fail(errors, `缺少 ${MANIFEST_FILE}`)
  } else {
    try {
      manifest = await readJson(manifestPath)
    } catch (error) {
      fail(errors, `${MANIFEST_FILE} 不是合法 JSON: ${error.message}`)
    }
  }
  if (manifest) {
    if (!Array.isArray(manifest.skills)) fail(errors, `${MANIFEST_FILE} 缺少 skills 数组`)
    else {
      const manifestNames = new Set()
      for (const item of manifest.skills) {
        if (!item || typeof item.name !== 'string') {
          fail(errors, `${MANIFEST_FILE} 存在缺少 name 的条目`)
          continue
        }
        if (manifestNames.has(item.name)) fail(errors, `${MANIFEST_FILE} 内技能名重复: ${item.name}`)
        manifestNames.add(item.name)
      }
      const skillNames = new Set(skills.map((s) => s.name))
      if (manifest.skills.length !== skills.length) {
        fail(errors, `${MANIFEST_FILE} 技能数 ${manifest.skills.length} 与 skills/ 下技能数 ${skills.length} 不一致`)
      }
      for (const name of manifestNames) if (!skillNames.has(name)) fail(errors, `清单里的技能 "${name}" 在 skills/ 下不存在`)
      for (const name of skillNames) if (!manifestNames.has(name)) fail(errors, `skills/ 下的技能 "${name}" 未出现在清单中`)
      info.manifestSkillCount = manifest.skills.length
    }
    if (Array.isArray(manifest.excluded)) {
      for (const excluded of EXCLUDED_PATHS) {
        if (!manifest.excluded.includes(excluded)) warnings.push(`${MANIFEST_FILE} 的 excluded 未列出 ${excluded}`)
      }
    }
  }

  // ---- 4. 根目录约束 ----
  const rootMarkdown = (await fsp.readdir(root, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
    .map((e) => e.name)
  for (const name of rootMarkdown) {
    if (name !== 'README.md') fail(errors, `根目录下只允许 README.md，发现 ${name}`)
  }
  if (!rootMarkdown.includes('README.md')) fail(errors, '根目录缺少 README.md')
  else {
    const readme = await fsp.readFile(path.join(root, 'README.md'), 'utf8')
    if (parseFrontmatter(readme).has) fail(errors, 'README.md 开头带有技能 YAML frontmatter')
  }

  // ---- 5. 适配层存在 ----
  const adapterSkill = path.join(root, ADAPTER_SKILL, 'SKILL.md')
  if (!fs.existsSync(adapterSkill)) {
    fail(errors, `缺少适配层 ${ADAPTER_SKILL}/SKILL.md`)
  } else {
    const { has, data } = parseFrontmatter(await fsp.readFile(adapterSkill, 'utf8'))
    if (!has) fail(errors, `${ADAPTER_SKILL}/SKILL.md 缺少 YAML frontmatter`)
    else if ((data.name ?? '').trim() !== ADAPTER_NAME) {
      fail(errors, `${ADAPTER_SKILL}/SKILL.md 的 name 必须是 "${ADAPTER_NAME}"，实际是 "${data.name ?? ''}"`)
    }
    const mapping = path.join(root, ADAPTER_SKILL, 'references', 'mapping.md')
    if (!fs.existsSync(mapping)) warnings.push(`缺少 ${ADAPTER_SKILL}/references/mapping.md`)
  }

  // ---- 6. 许可证完整 ----
  const licensePath = path.join(root, 'LICENSE')
  if (!fs.existsSync(licensePath)) fail(errors, '根目录缺少 LICENSE')
  else {
    const license = await fsp.readFile(licensePath)
    if (license.length === 0) fail(errors, 'LICENSE 为空文件')
    if (upstream) {
      const upstreamLicense = path.join(path.resolve(upstream), 'LICENSE')
      if (!fs.existsSync(upstreamLicense)) fail(errors, `上游 LICENSE 不存在: ${upstreamLicense}`)
      else if (!license.equals(await fsp.readFile(upstreamLicense))) {
        fail(errors, `LICENSE 与上游 ${upstreamLicense} 不是逐字节相同`)
      }
    }
  }

  // ---- 7. 禁用裁剪路径 ----
  for (const excluded of EXCLUDED_PATHS) {
    const abs = path.join(root, ...excluded.replace(/\/$/, '').split('/'))
    if (fs.existsSync(abs)) fail(errors, `包含被裁剪的路径: ${excluded}`)
  }

  // ---- 10.a pstack-version.json 格式 ----
  const versionPath = path.join(root, VERSION_FILE)
  if (!fs.existsSync(versionPath)) {
    fail(errors, `缺少 ${VERSION_FILE}`)
  } else {
    try {
      const version = await readJson(versionPath)
      const required = [
        'upstreamRepo',
        'upstreamPath',
        'upstreamVersion',
        'upstreamCommit',
        'upstreamCommitSource',
        'upstreamHead',
        'upstreamCommitDate',
        'syncedAt',
        'fileCount',
        'bytes',
        'contentSha256',
      ]
      for (const key of required) if (!(key in version)) fail(errors, `${VERSION_FILE} 缺少字段 ${key}`)
      if (!SHA_RE.test(String(version.upstreamCommit ?? ''))) {
        fail(errors, `${VERSION_FILE} 的 upstreamCommit 不是 40 位小写 hex`)
      }
      if (!SHA_RE.test(String(version.upstreamHead ?? ''))) {
        fail(errors, `${VERSION_FILE} 的 upstreamHead 不是 40 位小写 hex`)
      }
      if (!VERSION_RE.test(String(version.upstreamVersion ?? ''))) {
        fail(errors, `${VERSION_FILE} 的 upstreamVersion 不匹配 ^\\d+\\.\\d+\\.\\d+$`)
      }
      if (!COMMIT_SOURCES.has(String(version.upstreamCommitSource ?? ''))) {
        fail(errors, `${VERSION_FILE} 的 upstreamCommitSource 只能是 pstack-path 或 head-fallback`)
      }
      if (!SHA256_RE.test(String(version.contentSha256 ?? ''))) {
        fail(errors, `${VERSION_FILE} 的 contentSha256 不是 64 位 hex`)
      }
      if (typeof version.fileCount !== 'number' || version.fileCount <= 0) {
        fail(errors, `${VERSION_FILE} 的 fileCount 非法`)
      }
      if (typeof version.bytes !== 'number' || version.bytes <= 0) {
        fail(errors, `${VERSION_FILE} 的 bytes 非法`)
      }
    } catch (error) {
      fail(errors, `${VERSION_FILE} 不是合法 JSON: ${error.message}`)
    }
  }

  // ---- 10.b 相对引用存在性 ----
  for (const rel of RELATIVE_REF_SKILLS) {
    const abs = path.join(root, ...rel.split('/'))
    if (!fs.existsSync(abs)) {
      warnings.push(`相对引用检查跳过：缺少 ${rel}`)
      continue
    }
    const text = await fsp.readFile(abs, 'utf8')
    const refs = extractRelativeRefs(text)
    for (const ref of refs) {
      const target = path.resolve(path.dirname(abs), ref)
      if (!fs.existsSync(target)) fail(errors, `${rel} 的相对引用落空: ${ref}`)
    }
    info[`relativeRefs:${rel}`] = refs.length
  }

  // ---- 10.c 映射表覆盖率 ----
  const mappingPath = path.join(root, ADAPTER_SKILL, 'references', 'mapping.md')
  if (fs.existsSync(mappingPath)) {
    const mapping = await fsp.readFile(mappingPath, 'utf8')
    const corpus = await collectSkillCorpus(root)
    for (const token of CURSOR_ONLY_TOKENS) {
      if (!hasToken(corpus, token)) continue
      if (!mapping.includes(token)) {
        fail(errors, `上游正文出现 Cursor 独有 token "${token}"，但 ${ADAPTER_SKILL}/references/mapping.md 没有对应条目`)
      }
    }
  }

  // ---- 上一版 manifest 差异 ----
  if (prevManifest) {
    const prevPath = path.resolve(prevManifest)
    if (!fs.existsSync(prevPath)) {
      warnings.push(`上一版 manifest 不存在，跳过差异输出: ${prevPath}`)
    } else {
      try {
        const prev = await readJson(prevPath)
        const prevList = Array.isArray(prev.skills) ? prev.skills : []
        const prevNames = new Set(prevList.map((s) => s.name))
        const nextNames = new Set(skills.map((s) => s.name))
        const added = [...nextNames].filter((n) => !prevNames.has(n)).sort()
        const removed = [...prevNames].filter((n) => !nextNames.has(n)).sort()
        const prevBySha = new Map(prevList.map((s) => [s.sha256, s.name]))
        const renamed = []
        for (const name of added) {
          const common = manifest?.skills?.find((s) => s.name === name)
          const key = common?.sha256
          if (key && prevBySha.has(key)) {
            renamed.push(`${prevBySha.get(key)} -> ${name}`)
            prevBySha.delete(key)
          }
        }
        info.diff = { added, removed, renamed }
        const remainingAdded = added.filter((n) => !renamed.some((r) => r.endsWith(` -> ${n}`)))
        console.log(`技能集合差异：新增 ${remainingAdded.length}，删除 ${removed.length}，改名 ${renamed.length}`)
        for (const name of remainingAdded) console.log(`  + ${name}`)
        for (const name of removed) console.log(`  - ${name}`)
        for (const pair of renamed) console.log(`  ~ ${pair}`)
      } catch (error) {
        warnings.push(`上一版 manifest 无法解析，跳过差异输出: ${error.message}`)
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, info }
}

/** 从技能正文里抽取真实存在的相对引用（跳过 `<name>` 一类占位符）。 */
export function extractRelativeRefs(text) {
  const refs = new Set()
  const re = /(?:\.\.\/)+(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+/g
  let match
  while ((match = re.exec(text)) !== null) {
    let ref = match[0]
    ref = ref.replace(/[.,;:]+$/, '')
    if (ref.includes('<') || ref.includes('>') || ref.includes('*')) continue
    if (ref.split('/').some((part) => part === '' || part.startsWith('$'))) continue
    refs.add(ref)
  }
  return [...refs]
}

async function collectSkillCorpus(root) {
  const skillsRoot = path.join(root, 'skills')
  if (!fs.existsSync(skillsRoot)) return ''
  const entries = (await walk(skillsRoot)).filter((e) => e.kind === 'file' && /\.(md|mdc|json|ya?ml)$/i.test(e.rel))
  const parts = []
  for (const entry of entries) {
    if (entry.rel.split('/')[0] === ADAPTER_NAME) continue
    parts.push(await fsp.readFile(entry.abs, 'utf8'))
  }
  return parts.join('\n')
}

function hasToken(corpus, token) {
  if (token === '.cursor/') return corpus.includes('.cursor/')
  if (token.startsWith('environment:')) return corpus.includes(token)
  // 词边界匹配，避免把 `Task`、`environment:` 这类通用词算进来
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(corpus)
}

function parseArgs(argv) {
  const args = { dir: '.', upstream: undefined, prevManifest: undefined }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--dir') args.dir = argv[++i]
    else if (token === '--upstream') args.upstream = argv[++i]
    else if (token === '--prev-manifest') args.prevManifest = argv[++i]
    else if (token === '--help' || token === '-h') args.help = true
    else throw new Error(`未知参数: ${token}`)
  }
  return args
}

export async function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    console.error(error.message)
    return 2
  }
  if (args.help) {
    console.log('用法: node .github/scripts/validate.mjs --dir . [--upstream <pstack 路径>] [--prev-manifest <path>]')
    return 0
  }
  const result = await validatePackage(args)
  for (const warning of result.warnings) console.warn(`warn: ${warning}`)
  if (!result.ok) {
    console.error(`校验失败（${result.errors.length} 项）：`)
    for (const error of result.errors) console.error(`  - ${error}`)
    return 1
  }
  const { fileCount, bytes, skills } = result.info
  console.log(`校验通过：${skills.length} 个技能，${fileCount} 个文件，${bytes} 字节`)
  return 0
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`校验脚本异常: ${error.stack ?? error.message}`)
      process.exitCode = 1
    })
}
