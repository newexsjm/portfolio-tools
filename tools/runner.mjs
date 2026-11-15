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
 *   4. 사이트 미리보기(Astro 개발 서버)를 곁들여 띄우고 같이 내린다 — 관리 서버가 자리를 잡았다고
 *      알린 뒤에만(ipc 의 { listening }). 「이미 떠 있음」으로 물러난 실행은 미리보기를 안 건드리고 0
 *
 * 이 파일 자체는 거의 바뀌지 않도록 최소한만 담습니다.
 */

import { spawn } from 'node:child_process'
import { readdir, rm, cp, stat } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const CONTENT = process.argv[2] ?? path.join(ROOT, 'content')
const BACKUP = path.join(ROOT, '.tools-backup')

const RESTART = 99          // 다시 시작해 달라
const UPDATED = 98          // 갱신했으니 다시 시작해 달라 (실패하면 되돌림)

// 관리 서버가 4321 을 쓰므로 사이트는 그 옆자리입니다
const DEV_PORT = Number(process.env.PF_DEV_PORT ?? 4322)
// 사이트 기록은 관리 서버 기록과 섞지 않습니다. 한 창에 두 서버의 말이 섞이면
// 어느 쪽이 무슨 말을 하는지 못 가립니다. 저장소도 더럽히지 않게 임시 폴더에 둡니다
const DEV_LOG = path.join(os.tmpdir(), 'portfolio-dev.log')

const exists = (p) => stat(p).then(() => true).catch(() => false)

/**
 * astro 실행 파일의 자리.
 *
 * 경로를 적어 두지 않습니다. npm 이 어디에 풀어 놓았는지(호이스팅)는
 * 우리가 정하는 것이 아니라서, 적어 두면 언젠가 조용히 어긋납니다.
 * package.json 의 bin 을 읽어 그때그때 찾습니다.
 *
 * 못 찾으면 던집니다 — 부르는 쪽이 「띄우지 못했습니다」로 받습니다.
 */
const require = createRequire(import.meta.url)
function astroBin() {
  const pkgPath = require.resolve('astro/package.json')
  const bin = require(pkgPath).bin
  const rel = typeof bin === 'string' ? bin : bin?.astro
  if (!rel) throw new Error('astro 의 bin 을 찾지 못했습니다')
  return path.join(path.dirname(pkgPath), rel)
}

/* ── 사이트 미리보기 ─────────────────────────────────────────── */

/** 우리가 띄운 것만 담습니다. 남이 띄워둔 서버는 우리가 내릴 것이 아닙니다 */
let dev = null
/** 지금 돌고 있는 관리 서버. 실행기가 끝날 때 함께 내리려고 붙들어 둡니다 */
let admin = null
/** 미리보기 준비 단계(scan · ensure-images) 중 지금 도는 것. 끝날 때 함께 내립니다 —
 *  안 내리면 실행기가 「멈췄습니다」 뒤에도 그것을 기다리며 살아 있습니다(2026-10-14 빠르게 두 번 누르기) */
let step = null
let stoppingDev = false
// 자리 확인이 끝나기 전에 관리 서버가 먼저 죽는 경우가 있습니다.
// 이 표가 없으면 다 끝난 뒤에 사이트가 혼자 뜨고 남습니다
let devWanted = false

/**
 * 그 자리에 이미 사이트가 떠 있는가.
 *
 * admin.mjs 의 findRunningSite 와 같은 방식입니다 — Astro 개발 서버는
 * IPv6 루프백([::1])에만 묶이는 일이 있어 127.0.0.1 만 두드리면
 * 멀쩡히 떠 있는 것을 못 찾습니다. 첫 응답도 느려서 넉넉히 기다립니다.
 *
 * 4321 이 차 있으면 관리 서버가 4322 로 옮겨 옵니다. 그때 응답만 보고
 * 「사이트가 이미 있다」고 판단하면 사이트가 영영 안 뜹니다 —
 * 관리 화면인지 아닌지를 같은 표식으로 가려냅니다.
 */
async function devAlreadyUp() {
  for (const host of ['127.0.0.1', '[::1]']) {
    try {
      const r = await fetch(`http://${host}:${DEV_PORT}/`, { signal: AbortSignal.timeout(6000) })
      if (!r.ok) continue
      const text = await r.text()
      if (text.includes('id="pageNav"')) continue   // 관리 화면입니다
      if (!/<html|<!doctype/i.test(text)) continue
      return true
    } catch { /* 이 주소로는 안 닿음. 다음 주소를 봅니다 */ }
  }
  return false
}

/** 「띄우지 못했습니다」는 한 곳에서만 말합니다 */
function devFailed(why) {
  console.error(`\n사이트 미리보기를 띄우지 못했습니다: ${why}`)
  console.error('관리 서버는 그대로 돕니다. 사이트는 따로 npm run dev 로 띄우면 됩니다.\n')
}

/**
 * 앞 단계 하나를 돌리고 종료코드를 돌려줍니다. 끝날 때까지 기다립니다.
 *
 * 로그 스트림은 뒤 단계도 써야 하므로 `end: false` 입니다 —
 * 기본값이면 첫 단계가 끝날 때 로그가 닫혀 그다음이 안 남습니다.
 */
function runStep(script, args, log) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(HERE, script), ...args], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    step = p
    p.on('error', (e) => { if (step === p) step = null; resolve({ code: 1, why: `${script} 를 실행하지 못했습니다: ${e.message}` }) })
    p.on('exit', (code) => (step === p ? (step = null) : null, resolve(
      code === 0 ? { code: 0 } : { code: code ?? 1, why: `${script} 이(가) 코드 ${code} 로 끝났습니다` },
    )))
    if (log) { p.stdout.pipe(log, { end: false }); p.stderr.pipe(log, { end: false }) }
  })
}

/**
 * 사이트를 곁들여 띄웁니다.
 *
 * 관리 서버를 기다리게 하지 않습니다 — 부르는 쪽에서 await 하지 않습니다.
 * 관리 서버가 「자리를 잡았다」고 알린 뒤에 불립니다(runOnce 의 onListening). 그 전에 시작하면
 * 「이미 떠 있음」으로 물러날 실행까지 scan · 그림 만들기를 시작해, 첫째와 같은 data/ · public/img 를 함께 씁니다.
 *
 * 전에는 `npm run dev` 한 줄에 맡겼습니다. 그런데 윈도우에서 npm 은
 * npm.cmd 라 이름만으로는 못 찾고, 무엇보다 그 길은 셸 → npm → node →
 * astro 로 사슬이 넷이 되어 **내릴 때 맨 위 하나만 죽습니다.**
 * 그래서 npm 이 대신 해주던 것을 여기서 직접 합니다.
 *
 *   1. scan          — data/portfolio.json 을 만든다
 *   2. ensure-images — 없으면 data/assets.json 과 public/img 를 만든다
 *   3. astro dev     — 이것만 계속 도는 자식으로 붙든다
 *
 * 앞 둘은 장식이 아닙니다. src/lib/source.js 가 그 두 파일을 정적 import
 * 하므로, 없으면 astro 는 느려지는 게 아니라 뜨기 전에 죽습니다.
 * 그래서 실패는 on('exit') 이 아니라 여기 await 에서 잡습니다 —
 * 첫 실행의 이미지 빌드가 엎어지면 astro 를 아예 안 띄웁니다.
 *
 * 자식이 astro 하나뿐이라 프로세스 무리(detached)가 필요 없습니다.
 * 재보니 astro dev 는 자식을 만들지 않고, SIGTERM 하나로 포트까지
 * 풀립니다. 무리를 쓰면 윈도우에서 음수 pid 가 안 통해 되레 못 내립니다.
 */
async function startDev() {
  if (dev) return
  devWanted = true
  if (await devAlreadyUp()) {
    console.log(`사이트가 이미 ${DEV_PORT} 에서 돌고 있습니다. 새로 띄우지 않습니다.`)
    return
  }
  if (!devWanted) return   // 기다리는 동안 관리 서버가 내려갔습니다

  let log
  try { log = createWriteStream(DEV_LOG, { flags: 'a' }) } catch { log = null }

  // 첫 실행이면 이미지 만드는 데 한참 걸립니다. 아무 말 없이 조용하면
  // 멈춘 것으로 보입니다
  console.log(`사이트 미리보기를 준비합니다…   (기록 ${DEV_LOG})`)

  const steps = [
    ['scan.mjs', [CONTENT, path.join(ROOT, 'data', 'portfolio.json')]],
    ['ensure-images.mjs', []],
  ]
  for (const [script, args] of steps) {
    const r = await runStep(script, args, log)
    // 한 단계가 오래 걸리는 사이에 관리 서버가 내려갈 수 있습니다.
    // await 마다 다시 봐야 다 끝난 뒤에 사이트가 혼자 뜨고 남지 않습니다
    if (!devWanted) return
    if (r.code !== 0) { devFailed(r.why); return }
  }

  let bin
  try { bin = astroBin() } catch (e) { devFailed(e.message); return }

  const child = spawn(process.execPath, [bin, 'dev', '--port', String(DEV_PORT)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.on('error', (e) => {
    if (dev === child) dev = null
    devFailed(e.message)
  })
  child.on('exit', (code, signal) => {
    if (dev === child) dev = null
    if (stoppingDev || signal) return
    console.error(`\n사이트 미리보기가 멈췄습니다 (코드 ${code}). 기록: ${DEV_LOG}`)
    console.error('관리 서버는 그대로 돕니다.\n')
  })
  if (log) { child.stdout.pipe(log); child.stderr.pipe(log) }
  dev = child
  console.log(`사이트 미리보기: http://localhost:${DEV_PORT}   (기록 ${DEV_LOG})`)
}

/** 그 프로세스 하나에만 보냅니다. 자식이 astro 하나뿐이라 이걸로 끝납니다 */
const killOne = (c) => { try { c.kill('SIGTERM') } catch { /* 이미 없음 */ } }

/** 다시 띄우기 전에 자리가 비어야 하므로 끝날 때까지 기다립니다. 도는 중인 준비 단계도 함께 내립니다 */
async function stopDev() {
  devWanted = false
  const s = step
  if (s) {
    step = null
    const gone = new Promise((r) => s.once('exit', r))
    killOne(s)
    await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))])
  }
  const child = dev
  if (!child) return
  dev = null
  stoppingDev = true
  const done = new Promise((r) => child.once('exit', r))
  killOne(child)
  await Promise.race([done, new Promise((r) => setTimeout(r, 3000))])
  stoppingDev = false
}

// 창을 닫거나 Ctrl-C 로 끝낼 때. 신호가 안 닿는 경로가 있어 손수 내립니다
const killDevNow = () => {
  const c = dev, s = step
  dev = null; step = null; devWanted = false
  if (c) killOne(c)
  if (s) killOne(s)
}

/**
 * 관리 서버도 함께 내립니다.
 *
 * 터미널이 Ctrl-C 를 무리째 보내면 저절로 죽습니다. 그런데 실행기만
 * pid 로 때려 내리는 경로에서는 신호가 안 닿아 4321 을 쥔 채 남습니다 —
 * 그러면 다음에 띄울 때 자리가 밀립니다.
 */
const killAdminNow = () => {
  const c = admin
  admin = null
  if (c) killOne(c)
}

process.on('exit', () => { killDevNow(); killAdminNow() })

// 윈도우에서는 SIGHUP 을 걸지 않습니다.
// (Node 는 윈도우에서도 콘솔 창이 닫힐 때 SIGHUP 을 냅니다. 다만 그때는
//  콘솔에 붙은 프로세스가 함께 정리되므로 우리가 손댈 것이 없습니다.)
const SIGNALS = process.platform === 'win32'
  ? ['SIGINT', 'SIGTERM']
  : ['SIGINT', 'SIGTERM', 'SIGHUP']
for (const sig of SIGNALS) {
  process.on(sig, () => { killDevNow(); killAdminNow(); process.exit(0) })
}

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

/**
 * 관리 서버 한 번. 끝나면 { code, listened } — listened 는 관리 서버가 자리를 잡았다고 알렸는가.
 *
 * ipc 통로를 하나 붙입니다(stdio 넷째). 관리 서버는 듣기 시작하면 { listening } 을 한 번 보내고,
 * 그때 onListening 이 불립니다. 출력은 지금처럼 그대로 물려줍니다(inherit) — 윈도우의 숨은 콘솔 하나를
 * 그대로 씁니다. ipc 는 이름 붙은 파이프라 창을 만들지 않고, detached 를 안 쓰므로 새 콘솔도 안 생깁니다
 */
function runOnce(reopen, onListening) {
  return new Promise((resolve) => {
    let listened = false
    const child = spawn(process.execPath, [path.join(HERE, 'admin.mjs'), CONTENT], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, PF_SUPERVISED: '1', PF_REOPEN: reopen ? '1' : '0' },
    })
    child.on('message', (m) => {
      if (listened || !m || !m.listening) return
      listened = true
      onListening()
    })
    // 실행기가 끝날 때 함께 내리려면 붙들고 있어야 합니다.
    // 스스로 끝나면 놓습니다 — 없는 pid 에 신호를 보내지 않게
    admin = child
    child.on('error', (e) => {
      if (admin === child) admin = null
      console.error('서버를 실행하지 못했습니다:', e.message)
      resolve({ code: 1, listened })
    })
    child.on('exit', (code, signal) => {
      if (admin === child) admin = null
      resolve({ code: signal ? 0 : (code ?? 0), listened })
    })
  })
}

async function main() {
  let first = true

  for (;;) {
    const started = Date.now()
    // 관리 서버를 먼저 띄우고, 자리를 잡았다는 알림이 오면 사이트를 붙입니다.
    // 그 startDev 는 await 하지 않으므로 사이트 자리 확인(최대 6초)이 관리 서버를 붙잡지 않습니다
    const { code, listened } = await runOnce(first, () => {
      startDev().catch((e) => console.error(`사이트 미리보기 준비 중 오류: ${e.message}`))
    })
    // 관리 서버가 내려가면 사이트도 함께 내립니다. 다시 시작하는 경우에는
    // 자리가 빈 뒤에 새로 띄워야 하므로 끝나는 것을 기다립니다
    await stopDev()
    const ranFor = Date.now() - started
    first = false

    // 자리를 못 잡고 0 — 같은 폴더의 관리 화면이 이미 떠 있어 그 화면을 열고 물러났습니다(관리 서버가 이미 말함).
    // 미리보기도 백업도 건드리지 않습니다 — 백업은 떠 있는 쪽의 갱신 확인용이라, 여기서 지우면 그쪽의 되돌리기가 사라집니다
    if (code === 0 && !listened) return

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
