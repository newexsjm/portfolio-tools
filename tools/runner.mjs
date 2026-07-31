#!/usr/bin/env node
/**
 * 실행기 본체
 *
 * `포트폴리오 관리.command` 는 이 파일만 부릅니다.
 * 그래서 .command 는 앞으로 바뀌지 않고, 갱신은 전부 tools/ 안에서 일어납니다.
 *
 * 하는 일
 *   1. admin.mjs 를 띄우고 지켜본다
 *   2. 종료코드 99 면 다시 띄운다 (브라우저의 「다시 시작」)
 *   3. 갱신 직후 서버가 못 뜨면 백업으로 되돌리고 다시 띄운다
 *
 * 이 파일 자체는 거의 바뀌지 않도록 최소한만 담습니다.
 */

import { spawn } from 'node:child_process'
import { readdir, rm, cp, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const CONTENT = process.argv[2] ?? path.join(ROOT, 'content')
const BACKUP = path.join(ROOT, '.tools-backup')

const RESTART = 99          // 다시 시작해 달라
const UPDATED = 98          // 갱신했으니 다시 시작해 달라 (실패하면 되돌림)

const exists = (p) => stat(p).then(() => true).catch(() => false)

/**
 * 백업으로 되돌린다.
 *
 * 백업은 저장소 뿌리 기준으로 경로를 그대로 담고 있습니다.
 *   .tools-backup/tools/admin.mjs   → tools/admin.mjs
 *   .tools-backup/src/lib/source.js → src/lib/source.js
 *
 * 덮어쓰기만 하고 지우지 않습니다. tools/ 를 통째로 지우면
 * 백업에 없던 파일(지금 돌고 있는 이 파일 포함)까지 사라집니다.
 */
async function rollback() {
  if (!(await exists(BACKUP))) return false
  console.log('\n이전 버전으로 되돌립니다…')

  let restored = 0
  for (const top of await readdir(BACKUP)) {
    if (top === 'pending.json') continue        // 표시용 파일
    if (top !== 'tools' && top !== 'src') continue  // content/ 는 절대 건드리지 않는다
    await cp(path.join(BACKUP, top), path.join(ROOT, top), { recursive: true, force: true })
    restored += 1
  }

  await rm(BACKUP, { force: true, recursive: true }).catch(() => {})
  if (!restored) {
    console.log('되돌릴 파일이 없었습니다.')
    return false
  }
  console.log('되돌렸습니다.')
  return true
}

function runOnce(reopen) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'admin.mjs'), CONTENT], {
      stdio: 'inherit',
      env: { ...process.env, PF_SUPERVISED: '1', PF_REOPEN: reopen ? '1' : '0' },
    })
    child.on('error', (e) => { console.error('서버를 실행하지 못했습니다:', e.message); resolve(1) })
    child.on('exit', (code, signal) => resolve(signal ? 0 : (code ?? 0)))
  })
}

async function main() {
  let first = true

  for (;;) {
    const started = Date.now()
    const code = await runOnce(first)
    const ranFor = Date.now() - started
    first = false

    // 한동안 잘 돌았으면 갱신이 성공한 것으로 보고 백업을 치운다
    if (ranFor > 20000) await rm(BACKUP, { force: true, recursive: true }).catch(() => {})

    if (code === RESTART || code === UPDATED) {
      console.log(code === UPDATED ? '\n──────── 갱신 후 다시 시작 ────────' : '\n──────── 다시 시작 ────────')
      await new Promise((r) => setTimeout(r, 300))
      continue
    }

    if (code === 0) {
      await rm(BACKUP, { force: true, recursive: true }).catch(() => {})
      console.log('\n서버를 멈췄습니다. 이 창은 닫으셔도 됩니다.')
      return
    }

    // 오류로 끝났는데 백업이 남아 있다 = 검증되지 않은 갱신이 있었다
    if (await rollback()) {
      console.log('──────── 이전 버전으로 다시 시작 ────────')
      await new Promise((r) => setTimeout(r, 300))
      continue
    }

    console.error(`\n서버가 오류로 종료됐습니다 (코드 ${code}).`)
    console.error('위에 나온 메시지를 확인해 주세요.')
    process.exitCode = code
    return
  }
}

await main()
