#!/usr/bin/env node
/**
 * make-manifest.mjs — 배포용 목록을 만듭니다.
 *
 * 도구 저장소(portfolio-tools) 루트에서 실행하세요.
 * tools/ 와 src/ 안의 파일을 훑어 해시를 적습니다.
 *
 *   node make-manifest.mjs 2.7.0 "블록 편집기 개선"
 */
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'

const [version, notes = ''] = process.argv.slice(2)
if (!version) {
  console.error('사용법: node make-manifest.mjs <버전> ["설명"]')
  process.exit(1)
}

const SKIP = new Set(['.DS_Store'])

async function walk(dir) {
  const out = []
  let entries = []
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (SKIP.has(e.name) || e.name.startsWith('.')) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...await walk(p))
    else out.push(p)
  }
  return out
}

const files = []
for (const root of ['tools', 'src']) {
  for (const f of await walk(root)) {
    const buf = await readFile(f)
    files.push({
      path: f.split(path.sep).join('/'),
      sha256: createHash('sha256').update(buf).digest('hex'),
      size: buf.length,
    })
  }
}
files.sort((a, b) => a.path.localeCompare(b.path))

await writeFile('manifest.json',
  JSON.stringify({ version, notes, files }, null, 2) + '\n', 'utf8')
console.log(`manifest.json — v${version} · 파일 ${files.length}개`)
