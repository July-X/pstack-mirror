#!/usr/bin/env node
/**
 * pstack-mirror sync.
 *
 * 按设计稿 §2.2 的五步跑：取源 → 裁剪与组装 → 生成清单（内容未变即空跑退出）
 * → 判据校验 → 整树替换。只用 Node.js built-in 模块，零外部 npm 依赖；
 * clone 时显式 `-c core.autocrlf=false`，保证 Windows 与 Linux 上的字节与
 * sha256 一致。
 *
 * 用法：
 *   node .github/scripts/sync.mjs
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  ADAPTER_NAME,
  EXCLUDED_PATHS,
  MANIFEST_FILE,
  VERSION_FILE,
  hashSkillDir,
  parseFrontmatter,
  validatePackage,
  walk,
} from './validate.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const STAGING = path.join(REPO_ROOT, '.staging')
const UPSTREAM_DIR = path.join(STAGING, 'upstream')
const UPSTREAM_PACKAGE = path.join(UPSTREAM_DIR, 'pstack')
const NEXT_DIR = path.join(STAGING, 'next')

const UPSTREAM_REPO = 'https://github.com/cursor/plugins'
const UPSTREAM_PATH = 'pstack'
const MIRROR_URL = 'https://github.com/July-X/pstack-mirror'
const COMMIT_RE = /^[0-9a-f]{40}$/
const VERSION_RE = /^\d+\.\d+\.\d+$/
const COMMIT_SOURCES = new Set(['pstack-path', 'head-fallback'])

/** 同步脚本保留的仓库自身文件（上游没有，整树替换时会被漏掉）。 */
const REPO_OWN_FILES = ['.gitignore']
const REPO_OWN_DIRS = ['.github']

/** 额外写入镜像仓根 .gitignore 的行；上游 pstack/.gitignore 原文在前。 */
const EXTRA_GITIGNORE = ['', '# pstack-mirror（镜像仓自身）', '.staging/', '*.tmp', '*.tmp-*', '.backup-*', '']

const log = (message) => console.log(message)

function runGit(args, { cwd = REPO_ROOT, allowFailure = false } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: process.env })
  if (result.error) throw new Error(`git ${args.join(' ')} 执行失败: ${result.error.message}`)
  if (result.status !== 0) {
    if (allowFailure) return { ok: false, status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
    throw new Error(`git ${args.join(' ')} 退出码 ${result.status}\n${result.stderr}`)
  }
  return { ok: true, status: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function assertMatch(value, regex, label) {
  if (!regex.test(value)) throw new Error(`${label} 不合法: ${JSON.stringify(value)}`)
  return value
}

function assertCommitSource(value) {
  if (!COMMIT_SOURCES.has(value)) throw new Error(`upstreamCommitSource 只能是 pstack-path 或 head-fallback，实际是 ${JSON.stringify(value)}`)
  return value
}

/** 第 1 步 取源。 */
async function fetchUpstream() {
  await fsp.rm(STAGING, { recursive: true, force: true })
  await fsp.mkdir(STAGING, { recursive: true })

  log('取源：浅克隆 cursor/plugins 的 pstack/ 子树…')
  // 先用 --no-checkout 只取元数据，落地前把 EOL 策略固定成 LF：
  // 否则首次检出会用宿主机的 core.autocrlf / core.eol 改写行尾，之后
  // sparse-checkout 不再重写，整个镜像就会被 CRLF 污染（字节与 sha256
  // 跨平台不一致，Linux CI 每次都会当成内容变化）。
  runGit([
    '-c',
    'core.autocrlf=false',
    '-c',
    'core.eol=lf',
    'clone',
    '--depth',
    '1',
    '--filter=blob:none',
    '--sparse',
    '--no-checkout',
    `${UPSTREAM_REPO}.git`,
    '.staging/upstream',
  ])
  runGit(['-C', '.staging/upstream', 'config', 'core.autocrlf', 'false'])
  runGit(['-C', '.staging/upstream', 'config', 'core.eol', 'lf'])
  runGit(['-C', '.staging/upstream', 'sparse-checkout', 'set', UPSTREAM_PATH])
  runGit(['-C', '.staging/upstream', 'checkout', '-f'])

  // 护栏：工作区与索引不一致说明行尾或过滤器改写了字节，拒绝同步。
  const stagingDirty = runGit(['-C', '.staging/upstream', 'status', '--porcelain']).stdout.trim()
  if (stagingDirty) {
    throw new Error(`上游检出被行尾或过滤器改写，拒绝同步：\n${stagingDirty.split('\n').slice(0, 10).join('\n')}`)
  }

  if (!fs.existsSync(path.join(UPSTREAM_PACKAGE, 'plugin.json'))) {
    throw new Error(`上游 ${UPSTREAM_PATH}/plugin.json 不存在，取源失败`)
  }

  const upstreamHead = assertMatch(runGit(['-C', '.staging/upstream', 'rev-parse', 'HEAD']).stdout.trim(), COMMIT_RE, 'upstreamHead')

  const plugin = JSON.parse(await fsp.readFile(path.join(UPSTREAM_PACKAGE, 'plugin.json'), 'utf8'))
  const upstreamVersion = assertMatch(String(plugin.version ?? '').trim(), VERSION_RE, 'upstreamVersion')

  const api = await fetchPstackCommit()
  let upstreamCommit
  let upstreamCommitDate
  let upstreamCommitSource
  if (api) {
    upstreamCommit = assertMatch(api.sha, COMMIT_RE, 'upstreamCommit')
    upstreamCommitDate = api.date
    upstreamCommitSource = 'pstack-path'
    log(`上游 pstack/ 最近提交: ${upstreamCommit} (${upstreamCommitDate})`)
  } else {
    upstreamCommit = upstreamHead
    upstreamCommitDate = runGit(['-C', '.staging/upstream', 'show', '-s', '--format=%cI', 'HEAD']).stdout.trim()
    if (!upstreamCommitDate) upstreamCommitDate = new Date().toISOString()
    else upstreamCommitDate = new Date(upstreamCommitDate).toISOString()
    upstreamCommitSource = 'head-fallback'
    log('GitHub API 不可用，回退为 cursor/plugins HEAD（head-fallback）')
  }
  assertCommitSource(upstreamCommitSource)

  return { upstreamHead, upstreamVersion, upstreamCommit, upstreamCommitDate, upstreamCommitSource }
}

/** GitHub API：最近一次改动 pstack/ 的提交。失败时返回 null（回退 HEAD）。 */
async function fetchPstackCommit() {
  const url = `https://api.github.com/repos/cursor/plugins/commits?path=${encodeURIComponent(UPSTREAM_PATH)}&per_page=1`
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'pstack-mirror-sync',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) })
    if (!response.ok) {
      log(`GitHub API 返回 ${response.status}，改用 head-fallback`)
      return null
    }
    const payload = await response.json()
    if (!Array.isArray(payload) || payload.length === 0) {
      log('GitHub API 没有返回 pstack/ 的提交，改用 head-fallback')
      return null
    }
    const first = payload[0]
    const sha = String(first.sha ?? '')
    const date = String(first.commit?.committer?.date ?? first.commit?.author?.date ?? '')
    if (!COMMIT_RE.test(sha) || !date) {
      log('GitHub API 返回的提交不完整，改用 head-fallback')
      return null
    }
    return { sha, date }
  } catch (error) {
    log(`GitHub API 请求失败（${error.message}），改用 head-fallback`)
    return null
  }
}

function isExcluded(relPosix) {
  return EXCLUDED_PATHS.some((excluded) => relPosix === excluded.replace(/\/$/, '') || relPosix.startsWith(excluded))
}

/** 第 2 步 裁剪与组装。 */
async function assembleNext({ upstreamVersion, upstreamCommit }) {
  await fsp.mkdir(NEXT_DIR, { recursive: true })

  const upstreamEntries = await walk(UPSTREAM_PACKAGE, { skipSkipped: false })
  let copied = 0
  for (const entry of upstreamEntries) {
    const rel = entry.rel
    if (isExcluded(rel)) continue
    if (rel === '.gitignore' || rel === 'README.md') continue // 由脚本重新生成
    if (rel === 'skills' || rel.startsWith('skills/')) {
      if (rel === `skills/${ADAPTER_NAME}` || rel.startsWith(`skills/${ADAPTER_NAME}/`)) continue
    }
    const target = path.join(NEXT_DIR, ...rel.split('/'))
    if (entry.kind === 'dir') {
      await fsp.mkdir(target, { recursive: true })
      continue
    }
    if (entry.kind !== 'file') throw new Error(`上游出现非普通文件，拒绝同步: ${rel}`)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.copyFile(entry.abs, target)
    copied += 1
  }
  log(`裁剪完成：从上游复制 ${copied} 个文件（已排除 ${EXCLUDED_PATHS.join('、')}）`)

  // 仓库自身文件：适配层、.github/、.gitignore
  const adapterSource = path.join(REPO_ROOT, 'skills', ADAPTER_NAME)
  if (!fs.existsSync(path.join(adapterSource, 'SKILL.md'))) {
    throw new Error(`适配层 ${adapterSource} 缺少 SKILL.md，拒绝同步`)
  }
  await copyTree(adapterSource, path.join(NEXT_DIR, 'skills', ADAPTER_NAME))
  for (const dir of REPO_OWN_DIRS) {
    const source = path.join(REPO_ROOT, dir)
    if (!fs.existsSync(source)) throw new Error(`仓库自身目录 ${dir} 不存在，拒绝同步`)
    await copyTree(source, path.join(NEXT_DIR, dir))
  }
  for (const file of REPO_OWN_FILES) {
    const source = path.join(REPO_ROOT, file)
    if (!fs.existsSync(source)) throw new Error(`仓库自身文件 ${file} 不存在，拒绝同步`)
    await fsp.copyFile(source, path.join(NEXT_DIR, file))
  }

  // README.md = 顶部镜像说明 + 上游正文
  const upstreamReadme = await fsp.readFile(path.join(UPSTREAM_PACKAGE, 'README.md'), 'utf8')
  await fsp.writeFile(path.join(NEXT_DIR, 'README.md'), buildReadme({ upstreamVersion, upstreamCommit, upstreamReadme }))

  // 镜像仓 .gitignore = 上游 pstack/.gitignore + 本仓需要的忽略项
  const upstreamGitignorePath = path.join(UPSTREAM_PACKAGE, '.gitignore')
  let upstreamGitignore = ''
  if (fs.existsSync(upstreamGitignorePath)) upstreamGitignore = await fsp.readFile(upstreamGitignorePath, 'utf8')
  if (upstreamGitignore && !upstreamGitignore.endsWith('\n')) upstreamGitignore += '\n'
  await fsp.writeFile(path.join(NEXT_DIR, '.gitignore'), upstreamGitignore + EXTRA_GITIGNORE.join('\n'))
}

function buildReadme({ upstreamVersion, upstreamCommit, upstreamReadme }) {
  return [
    '# pstack 镜像仓',
    '',
    '本仓库是 [poteto 的 pstack](https://github.com/cursor/plugins/tree/main/pstack) 的**只读镜像**，供 dsh-xlink 技能商店按完整 URL 安装与更新。内容由 `.github/scripts/sync.mjs` 每天从上游 `pstack/` 子树同步；上游内容层不要直接改，检测到上游变更时同步脚本会整树覆盖。适配层 `skills/pstack-dsh/` 由人工维护，同步脚本不会改动它。',
    '',
    `- 上游版本（\`plugin.json\` 的 version）：\`${upstreamVersion}\``,
    `- 上游提交（最近一次改动 \`pstack/\` 的提交）：\`${upstreamCommit}\``,
    `- 上游仓库：${UPSTREAM_REPO}（\`${UPSTREAM_PATH}/\`）`,
    `- 安装地址（dsh-xlink 技能商店，完整 URL）：${MIRROR_URL}`,
    '',
    '语义版本与逐文件 sha256 见 `pstack-version.json` 与 `pstack-manifest.json`。在 dsh-xlink 上运行任何 pstack 技能之前，先读 `skills/pstack-dsh/SKILL.md`。',
    '',
    '---',
    '',
    upstreamReadme.trimStart(),
  ].join('\n')
}

/**
 * 第 3 步 内容树哈希。
 * 只哈希上游内容层：skills/ 除 pstack-dsh 外、agents/、docs/、LICENSE、
 * README.md 上游正文、两份 plugin.json，以及上游 pstack/.gitignore 原文。
 * 根 .gitignore 只取上游原文，本仓追加的忽略项（EXTRA_GITIGNORE）不进哈希，
 * 免得改本仓忽略规则就改变 contentSha256 甚至撞上已有 tag。
 * 不含适配层、元数据与 .github/。
 */
async function computeContentLayer({ upstreamVersion, upstreamCommit, upstreamCommitSource, upstreamHead, upstreamCommitDate }) {
  const sources = []
  const nextEntries = await walk(NEXT_DIR)
  for (const entry of nextEntries) {
    if (entry.kind !== 'file') continue
    const rel = entry.rel
    if (rel === 'README.md') {
      sources.push({ rel, abs: path.join(UPSTREAM_PACKAGE, 'README.md') })
      continue
    }
    if (rel === '.gitignore') {
      const upstreamGitignore = path.join(UPSTREAM_PACKAGE, '.gitignore')
      if (fs.existsSync(upstreamGitignore)) sources.push({ rel, abs: upstreamGitignore })
      continue
    }
    if (rel.startsWith(`skills/${ADAPTER_NAME}/`) || rel === `skills/${ADAPTER_NAME}`) continue
    if (rel.startsWith('skills/') || rel.startsWith('agents/') || rel.startsWith('docs/')) {
      sources.push({ rel, abs: entry.abs })
      continue
    }
    if (rel === 'LICENSE' || rel === 'plugin.json' || rel === '.cursor-plugin/plugin.json') {
      sources.push({ rel, abs: entry.abs })
    }
  }
  sources.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))

  const hash = createHash('sha256')
  let bytes = 0
  for (const source of sources) {
    const buffer = await fsp.readFile(source.abs)
    hash.update(source.rel, 'utf8')
    hash.update('\0')
    hash.update(buffer)
    hash.update('\0')
    bytes += buffer.length
  }
  const contentSha256 = hash.digest('hex')
  const fileCount = sources.length

  const version = {
    upstreamRepo: UPSTREAM_REPO,
    upstreamPath: UPSTREAM_PATH,
    upstreamVersion,
    upstreamCommit,
    upstreamCommitSource,
    upstreamHead,
    upstreamCommitDate,
    syncedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    fileCount,
    bytes,
    contentSha256,
  }
  return { version, fileCount, bytes, contentSha256 }
}

/** manifest：61 条技能（含适配层），按 name 排序。 */
async function buildManifest() {
  const skillsRoot = path.join(NEXT_DIR, 'skills')
  const dirs = (await fsp.readdir(skillsRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
  const skills = []
  for (const dirName of dirs) {
    const abs = path.join(skillsRoot, dirName)
    const skillFile = path.join(abs, 'SKILL.md')
    if (!fs.existsSync(skillFile)) continue
    const { data } = parseFrontmatter(await fsp.readFile(skillFile, 'utf8'))
    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : dirName
    const { sha256, bytes } = await hashSkillDir(abs)
    skills.push({ name, path: `skills/${dirName}`, sha256, bytes })
  }
  skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { skills, excluded: [...EXCLUDED_PATHS] }
}

/** 第 5 步 整树替换：删除工作区里不在 next 的文件，再复制 next 的内容。 */
async function replaceTree() {
  const nextFiles = new Set((await walk(NEXT_DIR)).filter((e) => e.kind === 'file').map((e) => e.rel))
  const currentEntries = await walk(REPO_ROOT)

  for (const entry of currentEntries) {
    if (entry.kind === 'dir') continue
    if (nextFiles.has(entry.rel)) continue
    await fsp.rm(entry.abs, { force: true })
  }

  // 清理空目录（不含根、.git、.staging）
  const currentDirs = currentEntries.filter((e) => e.kind === 'dir' && !e.rel.startsWith('.git') && !e.rel.startsWith('.staging'))
  currentDirs.sort((a, b) => b.rel.length - a.rel.length)
  for (const dir of currentDirs) {
    try {
      const remaining = await fsp.readdir(dir.abs)
      if (remaining.length === 0) await fsp.rmdir(dir.abs)
    } catch {
      // 目录已被上层清理，忽略
    }
  }

  await copyTree(NEXT_DIR, REPO_ROOT, { skipRootNames: new Set(['.git', '.staging']) })
}

async function copyTree(sourceDir, targetDir, { skipRootNames } = {}) {
  const entries = await walk(sourceDir, { skipSkipped: false })
  for (const entry of entries) {
    if (skipRootNames && entry.rel.split('/').length === 1 && skipRootNames.has(entry.rel)) continue
    const target = path.join(targetDir, ...entry.rel.split('/'))
    if (entry.kind === 'dir') {
      await fsp.mkdir(target, { recursive: true })
      continue
    }
    if (entry.kind !== 'file') throw new Error(`遇到非普通文件，拒绝复制: ${entry.rel}`)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    const existed = fs.existsSync(target)
    if (!existed) await fsp.copyFile(entry.abs, target)
    else {
      // 保留原有字节（避免整树替换时改动未变化文件的时间戳无意义地抖动）
      const [a, b] = await Promise.all([fsp.readFile(entry.abs), fsp.readFile(target)])
      if (!a.equals(b)) await fsp.copyFile(entry.abs, target)
    }
  }
}

async function readJsonIfExists(file) {
  if (!fs.existsSync(file)) return null
  return JSON.parse(await fsp.readFile(file, 'utf8'))
}

async function main() {
  const previousVersion = await readJsonIfExists(path.join(REPO_ROOT, VERSION_FILE))

  const upstream = await fetchUpstream()
  await assembleNext(upstream)

  const content = await computeContentLayer(upstream)
  const { version, fileCount, bytes, contentSha256 } = content
  log(`上游内容层：${fileCount} 个文件，${bytes} 字节，contentSha256=${contentSha256}`)

  if (previousVersion && previousVersion.contentSha256 === contentSha256) {
    await fsp.rm(STAGING, { recursive: true, force: true })
    log('上游内容未变化：不改 syncedAt、不写任何文件、不提交。')
    return 0
  }

  const manifest = await buildManifest()
  await fsp.writeFile(path.join(NEXT_DIR, VERSION_FILE), `${JSON.stringify(version, null, 2)}\n`)
  await fsp.writeFile(path.join(NEXT_DIR, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)

  log('判据校验…')
  const previousManifestPath = path.join(REPO_ROOT, MANIFEST_FILE)
  const result = await validatePackage({
    dir: NEXT_DIR,
    upstream: UPSTREAM_PACKAGE,
    prevManifest: fs.existsSync(previousManifestPath) ? previousManifestPath : undefined,
  })
  for (const warning of result.warnings) console.warn(`warn: ${warning}`)
  if (!result.ok) {
    console.error(`判据校验失败（${result.errors.length} 项），工作区保持上一版不变：`)
    for (const error of result.errors) console.error(`  - ${error}`)
    await fsp.rm(STAGING, { recursive: true, force: true })
    return 1
  }
  log(`判据校验通过：${result.info.skills.length} 个技能，${result.info.fileCount} 个文件，${result.info.bytes} 字节`)

  log('整树替换…')
  await replaceTree()
  await fsp.rm(STAGING, { recursive: true, force: true })

  log('同步完成：')
  log(`  upstreamVersion=${version.upstreamVersion} upstreamCommit=${version.upstreamCommit} (${version.upstreamCommitSource})`)
  log(`  fileCount=${fileCount} bytes=${bytes}`)
  log(`  skills=${manifest.skills.length}`)
  log('下一步：git add -A && git commit，并按 tag 规则打 mirror/v<version>-<sha7>。')
  return 0
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch(async (error) => {
    console.error(`同步失败: ${error.stack ?? error.message}`)
    try {
      await fsp.rm(STAGING, { recursive: true, force: true })
    } catch {
      // 清理失败不覆盖原始错误
    }
    process.exitCode = 1
  })
