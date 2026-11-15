/**
 * 플랫폼 올리기 — 관리 서버(admin.mjs)가 가져다 쓴다.
 * 서버 없이 시험할 수 있게 관리 서버 밖에 둔다(_scratch 의 시험이 이 파일을 직접 가져다 쓴다).
 */
import { readdir, readFile, writeFile, stat, mkdir, chmod, rename } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { nfc } from './scan.mjs'

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/* ------------------------------------------------------------------ *
 * 플랫폼 올리기 — 설계는 PROJECT.md 「플랫폼 — 진만 호스팅」.
 *
 * 이 PC 에서 사이트를 끝까지 만들고(astro build) dist/ 만 보냅니다.
 * 받는 문 순서: plan(없는 해시만 받음) → put 하나씩 → publish(마지막에 한꺼번에 넘어감).
 * publish 전에 멈추면 사이트는 그대로입니다 — 실패 문구가 모두 그렇게 끝나는 까닭.
 *
 * 어느 방식으로 올릴지는 자격 파일 하나가 정합니다(publishMode).
 * 진만 저장소는 자격에 안 적혀 있으므로 지금처럼 git 으로 갑니다.
 * ------------------------------------------------------------------ */

const PLATFORM_API = 'https://api.nowfolio.kr'
const MAX_OBJECT = 95 * 1024 * 1024 // 받는 문의 한도와 같게. Workers 요청 본문 한도(100 MB) 안쪽
export const KEEP = ' 사이트는 그대로입니다.'

/** 저장소 밖의 내 자리. 맥 ~/Library/Application Support/Nowfolio, 윈도우 %APPDATA%\Nowfolio.
 *  자격 파일과 영상 도구(video.mjs 의 ffmpeg)가 함께 씁니다 */
export function appDataDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Nowfolio')
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Nowfolio')
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Nowfolio')
}

/** 자격 파일 — 저장소 밖 */
const credentialsFile = () => path.join(appDataDir(), 'credentials.json')

/** 설치본 뿌리 경로를 자격 파일의 키와 견줄 모양으로. 윈도우는 대소문자를 안 가림 */
const installKey = (dir) => {
  const k = nfc(path.resolve(dir))
  return process.platform === 'win32' ? k.toLowerCase() : k
}

/**
 * 이 설치본의 플랫폼 자격. 없으면 null.
 * { "installs": { "<설치본 뿌리 절대경로>": { "site": "test", "token": "…", "url"?: "https://…" } } }
 */
export async function platformCredentials(REPO) {
  let raw
  try { raw = JSON.parse(await readFile(credentialsFile(), 'utf8')) } catch { return null }
  const want = installKey(REPO)
  for (const [k, v] of Object.entries(raw?.installs ?? {})) {
    if (installKey(k) !== want || !v?.site || !v?.token) continue
    return { site: v.site, token: v.token, api: v.api || PLATFORM_API, url: v.url || `https://${v.site}.nowfolio.kr` }
  }
  return null
}

/** 올리기 방식 — 자격이 있으면 platform, 없고 .git 이 있으면 git, 둘 다 없으면 none. isDevMachine 과 섞지 않는다 */
export async function publishMode(REPO) {
  if (await platformCredentials(REPO)) return 'platform'
  try { if ((await stat(path.join(REPO, '.git'))).isDirectory()) return 'git' } catch {}
  return 'none'
}

/** 화면에 보일 것만 — 방식 · 사이트 · 주소 · 이 PC 이름(코드 넣는 창의 기본값). 토큰은 안 실음 */
export async function platformStatus(REPO) {
  const mode = await publishMode(REPO)
  const cred = mode === 'platform' ? await platformCredentials(REPO) : null
  const pc = String(os.hostname() || '').replace(/\.local$/i, '').slice(0, 60)
  return { mode, site: cred?.site ?? null, url: cred?.url ?? null, pc }
}

/**
 * 설치 코드 → 열쇠. 받는 문 /v1/redeem 을 부르고, 받은 열쇠를 자격 파일의 이 설치본 자리에 쓴다(있으면 덮어씀).
 * 열쇠는 이 함수 밖으로 안 나간다 — 돌려주는 것은 사이트와 주소뿐. 다른 설치본의 줄은 그대로 둔다.
 * 틀리면 받는 문의 문장을 그대로 돌려준다(「코드가 맞지 않거나 시간이 지났습니다」).
 */
export async function redeemCode(REPO, code, label, api = PLATFORM_API) {
  let r
  try {
    r = await fetch(new URL('/v1/redeem', api), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: String(code ?? ''), label: String(label ?? '').trim().slice(0, 60) }),
      signal: AbortSignal.timeout(30000),
    })
  } catch (e) {
    return { ok: false, error: '인터넷에 연결되지 않았습니다. 연결한 뒤 다시 넣어 주십시오.', detail: String(e.cause?.code ?? e.message) }
  }
  let j = {}
  try { j = await r.json() } catch {}
  if (!r.ok || !j.token || !j.site) return { ok: false, error: j.error ?? `열쇠를 받지 못했습니다(${r.status}).` }

  const file = credentialsFile()
  let raw = {}
  try { raw = JSON.parse(await readFile(file, 'utf8')) } catch {}
  const installs = { ...(raw?.installs ?? {}) }
  // 같은 설치본을 가리키는 옛 줄(윈도우의 대소문자 차이 등)을 지우고 새로 한 줄
  const want = installKey(REPO)
  for (const k of Object.keys(installs)) if (installKey(k) === want) delete installs[k]
  installs[nfc(path.resolve(REPO))] = { site: j.site, token: j.token }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ ...raw, installs }, null, 2) + '\n', { mode: 0o600 })
  await chmod(tmp, 0o600)
  await rename(tmp, file) // 반쯤 쓴 자격 파일이 남지 않게
  return { ok: true, site: j.site, url: j.url ?? `https://${j.site}.nowfolio.kr` }
}

/**
 * astro 실행 파일의 자리 — runner.mjs 의 astroBin 과 같은 방법(두 벌).
 * 실행기는 스크립트라 가져다 쓸 수 없고, 실행기를 고치는 것은 따로 묻는 일이라 여기 한 벌 더 둡니다.
 * 한쪽을 고치면 다른 쪽도 고쳐야 합니다.
 */
const requireHere = createRequire(import.meta.url)
function astroBin() {
  const pkgPath = requireHere.resolve('astro/package.json')
  const bin = requireHere(pkgPath).bin
  const rel = typeof bin === 'string' ? bin : bin?.astro
  if (!rel) throw new Error('astro 의 bin 을 찾지 못했습니다')
  return path.join(path.dirname(pkgPath), rel)
}

function astroBuild(REPO) {
  return new Promise((resolve) => {
    let bin
    try { bin = astroBin() } catch (e) { resolve({ code: 1, log: e.message }); return }
    const p = spawn(process.execPath, [bin, 'build'], { cwd: REPO, env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' } })
    let log = ''
    p.stdout.on('data', (d) => (log += d))
    p.stderr.on('data', (d) => (log += d))
    p.on('error', (e) => resolve({ code: 1, log: `astro build 실행 실패: ${e.message}` }))
    p.on('close', (code) => resolve({ code: code ?? 1, log }))
  })
}

/**
 * dist/ 검사 — 허용 목록 밖의 파일이 있으면 올리지 않는다.
 *
 * Astro 는 public/ 을 통째로 dist/ 에 복사하므로, public/ 에 사람이 두었거나 남은 파일은
 * 허용 목록(build-images)을 거치지 않고 나갑니다(2026-09-29 의 portfolio.json). 그래서 여기서 막습니다.
 *
 *   .html            Astro 가 src/ 로 만든 것 — 단 public/ 에 같은 이름이 있으면 사람이 둔 것
 *   _astro/**        Astro 가 만든 것
 *   img/** · files/** data/assets.json 의 out 에 있는 이름만
 *   fonts/**         public/fonts/ 에 있는 것만
 *   점 파일           조용히 뺀다(.DS_Store)
 */
export async function checkDist(REPO) {
  const DIST = path.join(REPO, 'dist')
  const allowed = new Set()
  const assets = JSON.parse(await readFile(path.join(REPO, 'data', 'assets.json'), 'utf8'))
  for (const a of Object.values(assets)) {
    if (a?.kind === 'img') {
      allowed.add(`img/full/${a.out}`)
      for (const w of a.sizes ?? []) allowed.add(`img/w${w}/${a.out}`)
    } else if (a?.kind === 'file') allowed.add(`files/${a.out}`)
  }

  const walk = async (base, rel = '') => {
    const out = []
    let entries = []
    try { entries = await readdir(path.join(base, rel), { withFileTypes: true }) } catch { return out }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const r = nfc(rel ? `${rel}/${e.name}` : e.name)
      if (e.isDirectory()) out.push(...await walk(base, r))
      else if (e.isFile()) out.push(r)
    }
    return out
  }
  const fonts = new Set((await walk(path.join(REPO, 'public', 'fonts'))).map((f) => `fonts/${f}`))
  const handPlaced = new Set((await walk(path.join(REPO, 'public'))).filter((f) => !/^(img|files|fonts)\//.test(f)))

  const files = {}
  const where = new Map() // 해시 → 파일 자리
  const strange = []
  const tooBig = []
  for (const rel of await walk(DIST)) {
    const ok = !handPlaced.has(rel) && (rel.endsWith('.html') || rel.startsWith('_astro/') || allowed.has(rel) || fonts.has(rel))
    if (!ok) { strange.push(rel); continue }
    const abs = path.join(DIST, rel)
    const size = (await stat(abs)).size
    if (size > MAX_OBJECT) { tooBig.push({ rel, size }); continue }
    const h = sha256(await readFile(abs))
    files[`/${rel}`] = { h, s: size }
    where.set(h, abs)
  }
  return { files, where, strange, tooBig }
}

/** 지난번에 올린 것 — 바뀐 것이 없을 때 「올릴 것이 없습니다」로 끝내려고 둡니다. 생성물 자리(data/) */
const PUBLISHED = (REPO) => path.join(REPO, 'data', 'published.json')
const listHash = (files) => sha256(JSON.stringify(Object.keys(files).sort().map((k) => [k, files[k].h])))

/** 진행 문구 — 화면이 /api/publish-progress 로 읽어 갑니다 */
let publishProgress = { busy: false, text: '' }
const progress = (text) => { publishProgress = { busy: true, text } }
export const setProgress = (busy, text = '') => { publishProgress = { busy, text } }
export const getProgress = () => publishProgress

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 받는 문 한 번. 429·5xx·연결 실패는 기다렸다 다시(retry-after, 없으면 1→2→4→8초) */
async function platformCall(cred, method, p, body) {
  const headers = { authorization: `Bearer ${cred.token}` }
  let payload = body
  if (body && !Buffer.isBuffer(body)) { payload = JSON.stringify(body); headers['content-type'] = 'application/json' }
  if (Buffer.isBuffer(body)) headers['content-type'] = 'application/octet-stream'
  for (let attempt = 0; ; attempt += 1) {
    let r
    try {
      r = await fetch(new URL(p, cred.api), { method, headers, body: payload, signal: AbortSignal.timeout(120000) })
    } catch (e) {
      if (attempt < 4) { await sleep(2 ** attempt * 1000); continue }
      return { ok: false, offline: true, status: 0, j: { error: String(e.cause?.code ?? e.message) } }
    }
    if ((r.status === 429 || r.status >= 500) && attempt < 4) {
      await sleep((Number(r.headers.get('retry-after')) || 2 ** attempt) * 1000)
      continue
    }
    let j = {}
    try { j = await r.json() } catch {}
    return { ok: r.ok, status: r.status, j }
  }
}

/**
 * 빈 사이트 덮어쓰기 막기 — 올릴 판의 프로젝트가 0 이거나 지금 사이트의 절반 아래면 보내기 전에 멈추고 묻습니다.
 * 사진 0장인 새 설치에서 설치 코드 연결 뒤 「올리기」 한 번에 사이트가 0 으로 덮였음(2026-10-24 test3).
 * 지금 사이트의 수는 받는 문이 plan 에 실어 줍니다(current). 받는 문도 0 하나는 따로 막습니다(platform/src/worker.js).
 * 프로젝트 수 = /work/{주소}/index.html 의 수 — 받는 문의 countProjects 와 두 벌, 같은 규칙이어야 합니다
 */
const PROJECT_PAGE = /^\/work\/[^/]+\/index\.html$/
export const countProjects = (files) => Object.keys(files ?? {}).filter((p) => PROJECT_PAGE.test(p)).length
/** 멈출 만큼 줄었는가. 지금 사이트를 모르면(옛 받는 문) 0 일 때만 멈춤 */
export const shrinks = (mine, cur) => (cur == null ? mine === 0 : cur > 0 && (mine === 0 || mine * 2 < cur))

/** opts.allowShrink — 화면에서 「일부러 줄였습니다 — 그대로 올리기」를 고른 다시 올리기. 검사를 건너뛰고 받는 문에도 그 표시를 보냅니다 */
export async function publishPlatform(REPO, cred, opts = {}) {
  const done = (state, message, log = '', detail = '', extra = {}) => ({ state, message, log, detail, ...extra })
  const stopShrink = (mine, current) => done('shrink',
    current
      ? `올리기를 멈췄습니다 — 이 PC 에서 올릴 프로젝트가 ${mine}개라, 그대로 올리면 지금 사이트(프로젝트 ${current.projects}개)가 ${mine === 0 ? '비게' : '크게 줄게'} 됩니다.` + KEEP
      : '올리기를 멈췄습니다 — 이 PC 에서 올릴 프로젝트가 하나도 없습니다. 그대로 올리면 지금 사이트가 비게 될 수 있습니다.' + KEEP,
    log, '', { mine, current: current ?? null })
  const failed = (r, what) => {
    if (r.offline) return done('offline', '인터넷에 연결되지 않았습니다.' + KEEP, log, r.j.error)
    // 받는 문이 막은 빈 판(사이에 다른 곳이 올렸거나 이 PC 의 검사를 지나친 경우) — 같은 멈춤 창으로
    if (r.status === 422 && r.j.code === 'empty') return stopShrink(0, r.j.current ?? null)
    if (r.status === 401) return done('auth', '이 PC 의 올리기 열쇠가 끊겼습니다. 새 설치 코드를 받아 주세요.' + KEEP, log)
    if (r.status === 409) return done('conflict', '다른 곳에서 먼저 올렸습니다. 다시 눌러 주세요.' + KEEP, log)
    return done('fail', `${what} 못 했습니다(${r.status} ${r.j.error ?? ''}).` + KEEP, log, JSON.stringify(r.j))
  }
  let log = ''

  progress('사이트 파일 만드는 중…')
  const b = await astroBuild(REPO)
  log += b.log
  if (b.code !== 0) return done('fail', '사이트 파일을 만들지 못했습니다.' + KEEP, log)

  progress('올릴 파일을 살피는 중…')
  let d
  try { d = await checkDist(REPO) } catch (e) { return done('fail', `올릴 파일을 살피지 못했습니다 — ${e.message}.` + KEEP, log) }
  if (d.strange.length) {
    return done('strange', `사이트에 안 나가야 할 수도 있는 파일이 있어 멈췄습니다 — ${d.strange.slice(0, 5).join(', ')}`
      + `${d.strange.length > 5 ? ` 외 ${d.strange.length - 5}개` : ''}.` + KEEP, log, d.strange.join('\n'))
  }
  if (d.tooBig.length) {
    const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`
    return done('too-big', `너무 큰 파일이 있어 멈췄습니다(파일 하나에 95 MB 까지) — ${d.tooBig.map((f) => `${f.rel} ${mb(f.size)}`).join(', ')}.` + KEEP, log)
  }
  const count = Object.keys(d.files).length
  const mine = countProjects(d.files)
  log += `\n올릴 목록 — 파일 ${count}개 · 프로젝트 ${mine}개\n`

  let saved = null
  try { saved = JSON.parse(await readFile(PUBLISHED(REPO), 'utf8')) } catch {}
  const myList = listHash(d.files)

  for (let round = 0; round < 2; round += 1) {
    progress('바뀐 파일을 찾는 중…')
    const plan = await platformCall(cred, 'POST', '/v1/plan', { files: d.files })
    if (!plan.ok) return failed(plan, '바뀐 파일을 찾지')
    const missing = plan.j.missing ?? []
    if (!missing.length && saved?.site === cred.site && saved?.base === plan.j.base && saved?.list === myList) {
      return done('clean', '바뀐 것이 없어 올릴 것도 없습니다. 사이트는 이미 최신입니다.', log)
    }
    const current = plan.j.current ?? null
    log += `보낼 것 ${missing.length}개 · 지금 판 ${plan.j.base ?? '(없음)'}${current ? ` · 프로젝트 ${current.projects}개` : ''}\n`
    // 지금 판이 없으면(첫 게시) 덮을 것이 없습니다. 있는데 받는 문이 요약을 안 주면(옛 받는 문) 0 일 때만 멈춤
    if (plan.j.base && !opts.allowShrink && shrinks(mine, 'current' in plan.j ? (current?.projects ?? 0) : null)) {
      log += `멈춤 — 이 PC 의 프로젝트 ${mine}개${current ? ` · 지금 사이트 ${current.projects}개` : ''}\n`
      return stopShrink(mine, current)
    }
    if (opts.allowShrink) log += '일부러 줄인 올리기 — 프로젝트 수 검사를 건너뜀\n'

    for (let i = 0; i < missing.length; i += 1) {
      progress(`바뀐 파일 ${missing.length}개 보내는 중 (${i + 1}/${missing.length})`)
      const abs = d.where.get(missing[i])
      const buf = abs ? await readFile(abs) : null
      // 검사한 뒤 파일이 바뀌었으면 보내지 않는다 — 서버가 어차피 거절하지만 이유를 알 수 있게
      if (!buf || sha256(buf) !== missing[i]) return done('fail', '올리는 도중에 사이트 파일이 바뀌었습니다. 다시 눌러 주세요.' + KEEP, log)
      const put = await platformCall(cred, 'PUT', `/v1/o/${missing[i]}`, buf)
      if (!put.ok) return failed(put, `${path.relative(path.join(REPO, 'dist'), abs)} 을(를) 보내지`)
    }

    progress('새 판으로 바꾸는 중…')
    const pub = await platformCall(cred, 'POST', '/v1/publish', { base: plan.j.base, files: d.files, ...(opts.allowShrink ? { allowShrink: true } : {}) })
    if (pub.status === 409 && round === 0) { log += '다른 곳에서 먼저 올려 계획부터 다시 합니다\n'; continue }
    if (!pub.ok) return failed(pub, '새 판으로 바꾸지')
    await writeFile(PUBLISHED(REPO), JSON.stringify({ site: cred.site, base: pub.j.version, list: myList, at: new Date().toISOString() }, null, 2) + '\n', 'utf8')
    log += `새 판 ${pub.j.version} · 파일 ${pub.j.files}개\n`
    return done('ok', `올렸습니다. 1분 안에 반영됩니다 — ${cred.url}`, log)
  }
  return done('conflict', '다른 곳에서 먼저 올렸습니다. 다시 눌러 주세요.' + KEEP, log)
}
