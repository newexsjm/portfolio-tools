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

/**
 * 생성물은 도구가 아닙니다. 딸려 나가면 되돌릴 수 없습니다 —
 * 이 저장소는 공개이고, 한 번 push 하면 이력에 남습니다.
 *
 * tools/status-data.js 는 scan.mjs 가 스캔할 때마다 만드는 파일로
 * portfolio.json 전체가 들어 있습니다. 클라이언트명·프로젝트 제목·캡션,
 * 그리고 site.json 의 연락처(전화·이메일·주소)까지.
 *
 * 확장자가 .js 라 종류로는 걸러지지 않습니다. 경로로 박아 둡니다.
 */
const SKIP_PATHS = new Set([
  'tools/status-data.js',
])

/** 혹시 tools/ 나 src/ 안에 생겨도 도구가 아닌 것들 */
const SKIP_DIRS = new Set(['node_modules', 'data', 'public', 'dist'])

const rel = (p) => p.split(path.sep).join('/')

async function walk(dir) {
  const out = []
  let entries = []
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (SKIP.has(e.name) || e.name.startsWith('.')) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) { skipped.push(rel(p) + '/'); continue }
      out.push(...await walk(p))
    } else if (SKIP_PATHS.has(rel(p))) {
      skipped.push(rel(p))
    } else {
      out.push(p)
    }
  }
  return out
}

const skipped = []
const files = []
for (const root of ['tools', 'src']) {
  for (const f of await walk(root)) {
    const buf = await readFile(f)
    files.push({
      path: rel(f),
      sha256: createHash('sha256').update(buf).digest('hex'),
      size: buf.length,
    })
  }
}
files.sort((a, b) => a.path.localeCompare(b.path))

await writeFile('manifest.json',
  JSON.stringify({ version, notes, files }, null, 2) + '\n', 'utf8')
console.log(`manifest.json — v${version} · 파일 ${files.length}개`)
// 조용히 빠지면 「왜 안 나갔지」를 못 찾습니다. 뺀 것은 반드시 보여줍니다
for (const s of skipped) console.log(`  제외 · ${s}  (생성물)`)
