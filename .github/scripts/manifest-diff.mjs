#!/usr/bin/env node
/**
 * 技能集合差异：给同步提交的中文 commit message 用。
 *
 * 用法：node .github/scripts/manifest-diff.mjs <上一版 manifest> <当前 manifest>
 *
 * 输出逐条新增（+）、删除（-）与改名（~，靠 sha256 相同判定）。
 */
import fs from 'node:fs'

function readSkills(file) {
  if (!fs.existsSync(file)) return []
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  return Array.isArray(data.skills) ? data.skills : []
}

const [prevFile, nextFile] = process.argv.slice(2)
if (!prevFile || !nextFile) {
  console.error('用法: node .github/scripts/manifest-diff.mjs <上一版 manifest> <当前 manifest>')
  process.exit(2)
}

const prev = readSkills(prevFile)
const next = readSkills(nextFile)
const prevNames = new Set(prev.map((s) => s.name))
const nextNames = new Set(next.map((s) => s.name))

const added = [...nextNames].filter((name) => !prevNames.has(name)).sort()
const removed = [...prevNames].filter((name) => !nextNames.has(name)).sort()
const bySha = new Map(prev.map((s) => [s.sha256, s.name]))
const renamed = []
for (const name of added) {
  const current = next.find((s) => s.name === name)
  if (!current || !current.sha256 || !bySha.has(current.sha256)) continue
  renamed.push(`${bySha.get(current.sha256)} -> ${name}`)
  bySha.delete(current.sha256)
}
const trulyAdded = added.filter((name) => !renamed.some((pair) => pair.endsWith(` -> ${name}`)))

const lines = []
if (trulyAdded.length === 0 && removed.length === 0 && renamed.length === 0) {
  lines.push('无技能增删改')
} else {
  lines.push(`新增 ${trulyAdded.length} / 删除 ${removed.length} / 改名 ${renamed.length}`)
  for (const name of trulyAdded) lines.push(`  + ${name}`)
  for (const name of removed) lines.push(`  - ${name}`)
  for (const pair of renamed) lines.push(`  ~ ${pair}`)
}
console.log(lines.join('\n'))
