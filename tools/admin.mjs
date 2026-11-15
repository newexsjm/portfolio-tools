#!/usr/bin/env node
/**
 * 포트폴리오 로컬 관리 서버
 *
 *   node tools/admin.mjs ./content
 *   → http://localhost:4321
 *
 * 내 컴퓨터에서만 돕니다. 로그인도 서버 비용도 없습니다.
 * 데이터 접근은 아래 store 객체에 모여 있고, 나중에 GitHub API 판으로
 * 갈아끼울 때 이 파일만 바꾸면 화면은 그대로 씁니다.
 */

import http from 'node:http'
import { readdir, readFile, writeFile, mkdir, rename, unlink, rmdir, rm, stat, mkdtemp } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  KEEP, publishMode, platformCredentials, publishPlatform, setProgress, getProgress, platformStatus, redeemCode,
} from './platform-publish.mjs'
import {
  VIDEO_IN, VIDEO_IN_MAX, VideoError, prepareVideo, stateText, ffmpegReady, ffmpegNotice, moveInto,
} from './video.mjs'
import {
  parseFrontmatterWithMaps, splitSections,
  parseFolderName, normalizeDate, slugify, nfc, findEntry, isHidden, IMAGE_EXT, VIDEO_EXT, PAGES_DIR,
  parseBlocks, serializeBlocks, MAX_PX, webFit, listTemplates, TEMPLATES_DIR, DEFAULT_TEMPLATE, kakaoChatUrl,
} from './scan.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(process.argv[2] ?? './content')
const WANT_PORT = Number(process.env.PORT ?? 4321)
let PORT = WANT_PORT   // 자리가 차 있으면 옆 번호로 옮깁니다
const UI = path.join(HERE, 'admin-ui.html')
const VERSION = '2.11.0'

/** 실행기(.command)가 종료코드 99를 보면 다시 띄운다 */
const RESTART_CODE = 99

/* 이 서버가 뜰 때의 도구 파일(tools/*.mjs) 수정 시각. 그 뒤에 바뀌었으면 화면이 「다시 시작」 띠를 띄웁니다.
 * 서버는 시작할 때 읽은 코드로 돌고 admin-ui.html 은 요청마다 디스크에서 읽으므로, 파일을 고친 뒤 다시 시작하지
 * 않으면 새 화면 + 옛 서버가 되고 기능이 말없이 빠집니다(2026-10-08 — 영상이 압축 안 되고 알림도 없이 저장됨) */
async function codeStamp() {
  const m = new Map()
  for (const n of await readdir(HERE).catch(() => [])) {
    if (n.endsWith('.mjs')) m.set(n, (await stat(path.join(HERE, n)).catch(() => null))?.mtimeMs ?? 0)
  }
  return m
}
const CODE_AT_START = await codeStamp()
/** 시작한 뒤 바뀌거나 생기거나 없어진 도구 파일 */
async function codeChanged() {
  const now = await codeStamp()
  return [...new Set([...CODE_AT_START.keys(), ...now.keys()])]
    .filter((n) => CODE_AT_START.get(n) !== now.get(n)).sort()
}

const MEDIA_EXT = new Set([...IMAGE_EXT, ...VIDEO_EXT])
const MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
}

/* ------------------------------------------------------------------ */
/* store — 데이터 접근은 전부 여기로                                    */
/* ------------------------------------------------------------------ */

const safe = (s) => nfc(String(s ?? '')).replace(/[/\\]/g, '').replace(/^\.+/, '').trim()

/** 파일명에서 기존 번호 접두사를 떼고 공백을 밑줄로 */
const cleanName = (n) =>
  nfc(n).replace(/^\d+[-_]/, '').replace(/\s+/g, '_')

const numbered = (i, name) => `${String(i + 1).padStart(2, '0')}_${name}`

async function listCategories() {
  const out = []
  for (const e of await readdir(ROOT, { withFileTypes: true })) {
    if (!e.isDirectory() || isHidden(e.name) || e.name === PAGES_DIR) continue
    out.push(nfc(e.name))
  }
  return out.sort((a, b) => a.localeCompare(b, 'ko'))
}

/**
 * 카테고리 안의 프로젝트. 숨긴 것(「사이트에 게시」를 끔 — 폴더 이름 앞의 _)은 { hidden: true } 일 때만 함께,
 * hidden 표시를 달아 돌려줍니다. 사이드바는 함께 받아 흐리게 「게시 안 함」으로 보이고(안 보이면 지운 것과 구별이 안 됨 —
 * 2026-10-23 진만 프로젝트 40 → 39), 블록의 그림 고르기처럼 사이트에 나갈 것만 다루는 곳은 빼고 받습니다.
 * 사이트 · scan 은 지금처럼 숨긴 것을 건너뜁니다(scan.mjs 의 isHidden). . 로 시작하는 것은 어디서도 안 봅니다
 */
async function listProjects(category, opts = {}) {
  const dir = path.join(ROOT, await findEntry(ROOT, category))
  const out = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    const hidden = isHidden(e.name)
    if (hidden && !opts.hidden) continue
    const parsed = parseFolderName(nfc(e.name).replace(/^_+/, ''))
    const media = await listMedia(category, nfc(e.name))
    out.push({
      dir: `${nfc(category)}/${nfc(e.name)}`,
      name: nfc(e.name),
      ...parsed,
      hidden,
      count: media.length,
      cover: media[0]?.file ?? null,
    })
  }
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date)))
}

/**
 * 폴더가 실제로 있는지 봅니다. 없으면 요청한 이름을 돌려줍니다 —
 * findEntry 가 그렇게 동작하기 때문입니다. 그대로 두면 없는 경로에
 * 파일을 쓰려다 ENOENT 로 터지고, 무엇을 못 찾았는지는 안 나옵니다.
 */
async function mustFind(dir, wanted, what) {
  const disk = await findEntry(dir, wanted)
  const full = path.join(dir, disk)
  const ok = await stat(full).then((s) => s.isDirectory()).catch(() => false)
  if (!ok) throw new Error(`${what} 폴더를 찾지 못했습니다: ${nfc(wanted)}`)
  return disk
}

async function projectPath(rel) {
  const [cat, proj] = nfc(rel).split('/')
  if (!cat || !proj) throw new Error(`프로젝트 경로가 올바르지 않습니다: ${nfc(rel)}`)
  const catDisk = await mustFind(ROOT, cat, '카테고리')
  const projDisk = await mustFind(path.join(ROOT, catDisk), proj, '프로젝트')
  return path.join(ROOT, catDisk, projDisk)
}

async function listMedia(category, project) {
  const dir = await projectPath(`${category}/${project}`)
  const files = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (!e.isFile() || e.name.startsWith('.')) continue
    if (!MEDIA_EXT.has(path.extname(e.name).toLowerCase())) continue
    const st = await stat(path.join(dir, e.name)).catch(() => null)
    files.push({ file: nfc(e.name), size: st?.size ?? 0 })
  }
  files.sort((a, b) => a.file.localeCompare(b.file, 'ko', { numeric: true }))
  return files
}

async function readNote(rel) {
  const dir = await projectPath(rel)
  let raw = ''
  for (const n of ['note.md', 'note.txt']) {
    try { raw = await readFile(path.join(dir, n), 'utf8'); break } catch { /* 없으면 다음 */ }
  }
  const { data, body } = raw ? parseFrontmatterWithMaps(raw) : { data: {}, body: '' }
  // 본문에서 쓰는 것은 요약(첫 제목 앞 덩어리)뿐입니다.
  // 옛 note.md 의 '## 문제' 같은 절은 여기서 그냥 버려집니다
  const { lead } = splitSections(body)
  return {
    summary: data.summary || lead || '',
    site: typeof data.site === 'string' ? data.site.trim() : '',
    // 가격 — 쓴 그대로(정리는 scan 의 normalizePrice). 여기와 buildNote 에 없으면 그림 숨기기 · 순서 바꾸기 한 번에 지워집니다
    price: data.price == null || typeof data.price === 'object' ? '' : String(data.price).trim(),
    tech: Array.isArray(data.tech) ? data.tech : (data.tech ? [data.tech] : []),
    tags: Array.isArray(data.tags) ? data.tags : (data.tags ? [data.tags] : []),
    captions: (data.captions && typeof data.captions === 'object' && !Array.isArray(data.captions)) ? data.captions : {},
    slug: data.slug || '',
    // 사이트에서 뺄 이미지 목록. 없으면 전부 노출이 기본입니다
    hidden: Array.isArray(data.hidden) ? data.hidden.map(String) : [],
    // 메인에 올릴 이미지 목록. hidden 과 반대로 「고른 것만」이라
    // 없으면 하나도 안 올라갑니다. 둘은 별개입니다
    mainShow: Array.isArray(data.mainShow) ? data.mainShow.map(String) : [],
  }
}

function buildNote(f) {
  const fm = []
  if (f.slug) fm.push(`slug: ${f.slug}`)
  if (f.site?.trim()) fm.push(`site: ${f.site.trim()}`)
  // 값이 있을 때만 — 가격 없이 저장한 note.md 는 이 줄이 생기기 전과 바이트까지 같습니다. 한 줄로(줄바꿈은 빈칸으로)
  const price = String(f.price ?? '').replace(/\s+/g, ' ').trim()
  if (price) fm.push(`price: ${price}`)
  if (f.tech?.length) fm.push(`tech: [${f.tech.join(', ')}]`)
  if (f.tags?.length) fm.push(`tags: [${f.tags.join(', ')}]`)
  const caps = Object.entries(f.captions ?? {}).filter(([, v]) => String(v).trim())
  if (caps.length) {
    fm.push('captions:')
    for (const [k, v] of caps) fm.push(`  ${k}: ${v}`)
  }
  if (f.hidden?.length) {
    fm.push('hidden:')
    for (const n of f.hidden) fm.push(`  - ${n}`)
  }
  if (f.mainShow?.length) {
    fm.push('mainShow:')
    for (const n of f.mainShow) fm.push(`  - ${n}`)
  }

  // 본문은 요약 하나뿐입니다. 옛 note.md 에 '## 문제' 같은 절이 있었더라도
  // 읽지 않으므로, 저장하면 그 절들은 파일에서 사라집니다
  const parts = []
  if (fm.length) parts.push(`---\n${fm.join('\n')}\n---\n`)
  if (f.summary?.trim()) parts.push(f.summary.trim() + '\n')
  return parts.join('\n')
}

const INBOX = '_inbox'
const SITEDIR = '_site'
const SITEFILE = 'site.json'

const SITE_DEFAULT = () => ({
  title: '', description: '', favicon: '', ogImage: '',
  // 로고는 둘입니다. logo 는 밝은 배경용(예전부터 있던 키라 그대로 둡니다),
  // logoDark 는 어두운 배경용. 어두운 쪽이 비면 밝은 쪽을 씁니다
  logo: '', logoDark: '',
  // 배포된 사이트 주소. 개발 서버가 없을 때 「사이트 보기」가 여기를 엽니다.
  // 설치본마다 다르므로 기본값은 비워 둡니다 — 처음 저장할 때 생깁니다
  deployUrl: '',
  // home 은 없앴습니다. 첫 화면은 기본 페이지 중 home 인 것이 맡고,
  // 그것마저 비어 있으면 사이트 이름·설명·소개 사진으로 프로필을 그립니다.
  // 옛 site.json 에 home 이 남아 있어도 읽지 않고, 저장하면 사라집니다
  about: { text: '', image: '' },
  // 상단 메뉴. 색을 비우면 템플릿 색을 그대로 씁니다 —
  // 빈 값이 「기본」이라 처음 설치본에서 아무것도 안 골라도 멀쩡합니다
  topbar: { bg: '', fg: '', sticky: false },
  contact: { email: '', phone: '', kakao: '' },
  // 카카오톡 채널 채팅 단추(모든 쪽 오른쪽 아래). 켜면 contact.kakao 로 가는 단추가 나갑니다 — 주소를 읽는 규칙은 scan.mjs 의 kakaoChatUrl
  kakaoChat: false,
  // 프로젝트 가격 보이기. 없으면 켬(source.js 의 priceLabel 이 false 일 때만 감춤) — 끄면 가격 칸 값은 남고 사이트에만 안 나감
  showPrice: true,
  address: { text: '', mapImage: '' },
  // 푸터. 글 열과 같은 본문 HTML 한 덩어리라 중첩 묶음이 아닙니다 —
  // readSite·writeSite 의 중첩 병합 목록에 넣지 않습니다.
  // 비어 있으면 사이트가 푸터 글을 아예 그리지 않습니다
  footer: '',
  // 템플릿 — src/templates/ 의 폴더 이름. 비면 기본(basic). 목록과 이름 확인은 scan.mjs(listTemplates · pickTemplate)가 주인입니다.
  // 바꿔도 사진 · 글은 그대로이고 사이트 모양만 바뀝니다
  template: '',
  // 분위기 — 그 템플릿의 색 · 여백 갈래(index.js 의 meta.looks). 비면 첫째. 고르는 판단은 scan.mjs 의 pickChoice
  look: '',
  // 글꼴 — 그 템플릿의 글꼴 갈래(index.js 의 meta.fonts). 비면 첫째. 고르는 판단은 scan.mjs 의 pickChoice
  font: '',
  categories: [],
})

async function readSite() {
  let data = {}
  try { data = JSON.parse(await readFile(path.join(ROOT, SITEFILE), 'utf8')) } catch {}
  const site = { ...SITE_DEFAULT(), ...data }
  for (const k of ['about', 'topbar', 'contact', 'address']) site[k] = { ...SITE_DEFAULT()[k], ...(data[k] ?? {}) }
  delete site.home   // 옛 파일에 남아 있어도 내보내지 않습니다

  // 폴더가 진실. site.json 은 순서와 표시 여부만 담당한다.
  // 이름은 category.md 의 name 이 주인이라 여기서 label 을 만들지 않습니다.
  // 옛 파일에 label 이 남아 있어도 읽지 않고, 저장하면 사라집니다
  const dirs = await listCategories()
  const known = new Map((site.categories ?? []).map((c) => [nfc(c.dir), c]))
  site.categories = [
    ...(site.categories ?? []).filter((c) => dirs.includes(nfc(c.dir)))
      .map((c) => ({ dir: nfc(c.dir), visible: c.visible !== false })),
    ...dirs.filter((d) => !known.has(d)).map((d) => ({ dir: d, visible: true })),
  ]
  return site
}

async function writeSite(patch) {
  const cur = await readSite()
  const next = { ...cur, ...patch }
  for (const k of ['about', 'topbar', 'contact', 'address']) next[k] = { ...cur[k], ...(patch[k] ?? {}) }
  delete next.home
  // 푸터 배경을 안 골랐으면 키를 남기지 않습니다. 빈 값이라도 적혀 있으면
  // 한 번도 안 건드린 설치본과 파일이 달라집니다
  if (!next.footerStage) delete next.footerStage
  await writeFile(path.join(ROOT, SITEFILE), JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}

/* ───────── 설명페이지 ───────── */

const pageFile = (slug) => path.join(ROOT, PAGES_DIR, `${slug}.md`)

/* ------------------------------------------------------------------ *
 * 기본 페이지 — 프로젝트에 딸리지 않고 내비게이션에 오르는 것들.
 * 같은 pages/ 폴더에 두되, project 대신 menu 와 slug 를 갖습니다.
 * ------------------------------------------------------------------ */

const PAGE_FILE = (slug) => path.join(ROOT, PAGES_DIR, `${safe(slug)}.md`)

/* 처음부터 목록에 보이는 세 페이지. 파일이 없어도 자리는 잡고 있다가,
 * 저장하는 순간 만들어집니다. 없는 파일을 미리 만들어두지는 않습니다. */
const DEFAULT_PAGES = [
  { slug: 'main', title: '메인', menu: '', order: 0, home: true, visible: true },
  { slug: 'about', title: '소개', menu: '소개', order: 1, home: false, visible: true },
  { slug: 'contact', title: '연락', menu: '연락', order: 2, home: false, visible: true },
]

/* ------------------------------------------------------------------ *
 * 자동 업데이트
 *
 * 도구는 공개 저장소에서, 콘텐츠는 손대지 않습니다.
 * 받은 뒤에 해시를 대조하고, 통과한 것만 한꺼번에 교체합니다.
 * 중간에 끊겨도 반쪽만 설치되는 일이 없습니다.
 * ------------------------------------------------------------------ */

const REPO = process.env.PF_TOOLS_REPO
  || 'https://raw.githubusercontent.com/newexsjm/portfolio-tools/main/'
const BACKUP = path.join(path.dirname(ROOT), '.tools-backup')
const PENDING = path.join(BACKUP, 'pending.json')

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/** tools/ 와 src/ 만 허용합니다. content 나 상위 폴더로 나가면 거부 */
function safeUpdatePath(rel) {
  const clean = nfc(String(rel ?? '')).replace(/\\/g, '/')
  if (!/^(tools|src)\//.test(clean)) return null
  if (clean.includes('..')) return null
  return clean
}

/**
 * 도구를 만드는 컴퓨터인가.
 *
 * 저장소 뿌리에 .git/ 이 있으면 그렇게 봅니다. 클라이언트 설치본은
 * 파일만 풀어 놓은 것이라 .git/ 이 없습니다.
 *
 * 여기서 업데이트를 설치하면 지금 고치고 있는 tools/·src/ 가 통째로
 * 덮입니다. 그래서 화면이 알림 자체를 그리지 않게 알려줍니다 —
 * /api/update 는 그대로 둡니다. 막는 것이 아니라 안 부르는 것입니다.
 */
async function isDevMachine() {
  try {
    const s = await stat(path.join(path.dirname(ROOT), '.git'))
    return s.isDirectory()
  } catch { return false }
}

async function fetchManifest() {
  const r = await fetch(new URL('manifest.json', REPO), { signal: AbortSignal.timeout(8000) })
  if (!r.ok) throw new Error(`목록을 받지 못했습니다 (${r.status})`)
  return r.json()
}

async function checkUpdate() {
  try {
    const m = await fetchManifest()
    const newer = String(m.version ?? '') !== VERSION && cmpVer(String(m.version ?? ''), VERSION) > 0
    // 실행기까지 바뀌는 갱신인가. 설치 전 문구가 달라집니다 —
    // 창을 닫고 다시 열어야 새 실행기가 뜨기 때문입니다
    const runner = m.allowRunner === true
      && (Array.isArray(m.files) ? m.files : []).some((f) => f.path === 'tools/runner.mjs')
    return { ok: true, current: VERSION, latest: m.version ?? '', notes: m.notes ?? '', newer, runner }
  } catch (e) {
    return { ok: false, current: VERSION, error: String(e.message ?? e) }
  }
}

function cmpVer(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d
  }
  return 0
}

async function applyUpdate() {
  const m = await fetchManifest()
  const files = Array.isArray(m.files) ? m.files : []
  if (!files.length) throw new Error('목록에 파일이 없습니다')

  // 1) 전부 받아서 검사한다. 하나라도 어긋나면 아무것도 안 바꾼다
  const staged = []
  for (const f of files) {
    const rel = safeUpdatePath(f.path)
    if (!rel) throw new Error(`허용되지 않는 경로: ${f.path}`)
    // 실행기가 망가지면 되돌려줄 것이 없어집니다. 목록에서 명시할 때만 바꿉니다
    if (rel === 'tools/runner.mjs' && m.allowRunner !== true) continue
    const r = await fetch(new URL(f.path, REPO), { signal: AbortSignal.timeout(20000) })
    if (!r.ok) throw new Error(`${f.path} — 받지 못했습니다 (${r.status})`)
    const buf = Buffer.from(await r.arrayBuffer())
    if (f.sha256 && sha256(buf) !== String(f.sha256).toLowerCase()) {
      throw new Error(`${f.path} — 파일이 손상됐습니다`)
    }
    staged.push({ rel, buf })
  }

  // 2) 지금 것을 백업한다.
  //    실행기가 .tools-backup/<저장소기준경로> 를 그대로 되돌리므로
  //    구조를 여기에 맞춰야 합니다. 어긋나면 되돌리기가 동작하지 않습니다
  const REPOROOT = path.dirname(ROOT)
  await rm(BACKUP, { recursive: true, force: true })
  const saved = []
  for (const s of staged) {
    try {
      const cur = await readFile(path.join(REPOROOT, s.rel))
      const to = path.join(BACKUP, s.rel)
      await mkdir(path.dirname(to), { recursive: true })
      await writeFile(to, cur)
      saved.push(s.rel)
    } catch { /* 없던 파일이면 백업할 것도 없음 */ }
  }

  // 3) 교체
  for (const s of staged) {
    const to = path.join(REPOROOT, s.rel)
    await mkdir(path.dirname(to), { recursive: true })
    await writeFile(to, s.buf)
  }

  // 실행기까지 갈아끼웠는가. 새 실행기는 지금 돌고 있는 것이 아니라
  // 창을 닫고 다시 열어야 뜹니다. 그 사실을 응답과 표시 파일에 함께 남깁니다
  const runner = staged.some((s) => s.rel === 'tools/runner.mjs')

  await mkdir(BACKUP, { recursive: true })
  await writeFile(PENDING, JSON.stringify({
    from: VERSION, to: m.version, files: saved, runner, at: Date.now(),
  }, null, 2), 'utf8')

  // 실행기를 바꿨을 때만. 백업 밖이라 15초 뒤에도, 몇 번을 다시 시작해도 남습니다
  if (runner) {
    const mark = RUNNER_MARK()
    await mkdir(path.dirname(mark), { recursive: true })
    await writeFile(mark, JSON.stringify({ from: VERSION, to: m.version, at: Date.now() }, null, 2), 'utf8')
  }

  return { ok: true, version: m.version, count: staged.length, runner }
}

/**
 * 실행기가 갈아끼워졌다는 표시.
 *
 * `pending.json` 에 기대면 안 됩니다 — 그것은 「검증 안 된 갱신」 표시라
 * 15초 뒤 confirmUpdate 가 백업째 지웁니다. 그 뒤에 「다시 시작」을 누르면
 * 안내가 사라지고 다시 볼 방법이 없습니다.
 *
 * 그래서 백업 밖에, 지워지지 않는 자리에 따로 씁니다. `data/` 는 생성물
 * 폴더라 gitignore 대상이고 백업·되돌리기 어느 경로도 건드리지 않습니다.
 * 지우는 것은 사용자가 「알겠습니다」를 눌렀을 때 한 번뿐입니다.
 */
const RUNNER_MARK = () => path.join(path.dirname(ROOT), 'data', 'runner-updated.json')

async function readRunnerNotice() {
  try {
    const info = JSON.parse(await readFile(RUNNER_MARK(), 'utf8'))
    return { from: info.from ?? '', to: info.to ?? '' }
  } catch { return null }   // 갱신 직후가 아니면 없습니다
}

/** 되돌리기. 실행기가 못 살릴 때를 위한 손잡이 */
async function rollbackUpdate() {
  let info
  try { info = JSON.parse(await readFile(PENDING, 'utf8')) } catch { throw new Error('되돌릴 것이 없습니다') }
  const REPOROOT = path.dirname(ROOT)
  for (const rel of info.files ?? []) {
    try { await writeFile(path.join(REPOROOT, rel), await readFile(path.join(BACKUP, rel))) }
    catch { /* 건너뜀 */ }
  }
  await rm(BACKUP, { recursive: true, force: true })
  return { ok: true, version: info.from }
}

/**
 * 잘 떴으면 백업을 지웁니다.
 * 백업이 남아 있다는 건 「검증 안 된 갱신」이라는 뜻이고, 실행기는 그걸 보고 되돌립니다.
 */
async function confirmUpdate() {
  let info
  try { info = JSON.parse(await readFile(PENDING, 'utf8')) } catch { return }
  await rm(BACKUP, { recursive: true, force: true })
  console.log(`업데이트 확인됨: ${info.from} → ${info.to}`)
}

/* ------------------------------------------------------------------ *
 * 올리기 — content/ 만 커밋하고 push 한다.
 *
 * 사용자는 터미널도 GitHub 도 보지 않습니다. 「올리기」 한 번으로
 * 반영·커밋·push 가 끝나야 합니다.
 *
 * 다만 조용히 성공한 척하지 않습니다. 못 올렸으면 왜 못 올렸는지
 * 사람이 읽을 말로 돌려줍니다 — 「올렸습니다」를 믿고 닫았는데 실제로는
 * 안 올라간 상태가 제일 나쁩니다.
 * ------------------------------------------------------------------ */

/** git 한 번. 자격 증명을 물으며 멈추지 않게 막고, 오래 걸리면 끊습니다 */
function git(args, cwd, ms = 90000) {
  return new Promise((resolve) => {
    const p = spawn('git', args, {
      cwd,
      env: {
        ...process.env,
        // 서버에는 사람이 칠 터미널이 없습니다. 물어보면 영영 멈춥니다
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
      },
    })
    let out = ''
    const timer = setTimeout(() => { p.kill('SIGTERM'); resolve({ code: 124, out: out + '\n시간이 너무 걸려 멈췄습니다.' }) }, ms)
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: 127, out: e.message }) })
    p.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out: out.trim() }) })
  })
}

/** push 실패를 사람 말로. 원문은 그대로 함께 돌려줍니다 */
function pushReason(out) {
  const t = String(out ?? '')
  if (/not granted|403|permission denied|denied to/i.test(t)) {
    return '이 컴퓨터에 저장된 GitHub 자격에 이 저장소의 쓰기 권한이 없습니다.'
  }
  if (/could not read Username|Authentication failed|terminal prompts disabled/i.test(t)) {
    return 'GitHub 로그인 정보가 없습니다.'
  }
  if (/Could not resolve host|unable to access|Connection refused|timed out|시간이 너무 걸려/i.test(t)) {
    return '인터넷에 연결되지 않았거나 GitHub 에 닿지 못했습니다.'
  }
  if (/rejected|non-fast-forward|fetch first/i.test(t)) {
    return '저장소가 다른 곳에서 먼저 바뀌었습니다. 받아온 뒤에 다시 올려야 합니다.'
  }
  if (/no upstream|has no upstream branch|No configured push destination/i.test(t)) {
    return '이 저장소가 GitHub 의 어디로 갈지 정해져 있지 않습니다.'
  }
  return 'GitHub 에 올리지 못했습니다.'
}

/**
 * 스캔 → 이미지. 「올리기」와 「미리보기 반영」이 같은 것을 씁니다 —
 * 두 벌이 되면 한쪽만 고쳐 미리보기와 사이트가 달라집니다.
 *
 * 앞 단계가 어긋나면 뒤로 가지 않습니다. 반쪽짜리 결과를 남기는 것보다
 * 아무것도 안 하는 편이 낫습니다.
 */
async function buildData(REPO) {
  const DATA = path.join(REPO, 'data', 'portfolio.json')

  const run = (script, args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(HERE, script), ...args], { cwd: REPO })
    let log = ''
    p.stdout.on('data', (d) => (log += d))
    p.stderr.on('data', (d) => (log += d))
    p.on('error', (e) => resolve({ code: 1, log: `${script} 실행 실패: ${e.message}` }))
    p.on('close', (code) => resolve({ code, log }))
  })

  const scanned = await run('scan.mjs', [ROOT, DATA])
  if (scanned.code !== 0) return { code: scanned.code, log: scanned.log }

  const built = await run('build-images.mjs', [ROOT, DATA, path.join(REPO, 'public')])
  return { code: built.code, log: scanned.log + '\n' + built.log }
}

async function publishContent(REPO) {
  const content = path.relative(REPO, ROOT) || 'content'
  const done = (state, message, log = '', detail = '') => ({ state, message, log, detail })

  const inside = await git(['rev-parse', '--is-inside-work-tree'], REPO)
  if (inside.code === 127) {
    return done('no-git', 'git 이 없어 커밋과 올리기를 건너뛰었습니다. 사이트 파일은 만들어 두었습니다.', 'git 을 찾지 못했습니다.')
  }
  if (inside.code !== 0 || !/true/.test(inside.out)) {
    return done('no-repo', '이 폴더는 GitHub 저장소가 아니라 커밋과 올리기를 건너뛰었습니다. 사이트 파일은 만들어 두었습니다.', inside.out)
  }

  // 이름·메일이 없으면 커밋이 실패합니다. 실패 메시지가 길고 어려워서 먼저 봅니다
  const who = await git(['config', 'user.email'], REPO)
  if (!who.out.trim()) {
    return done('no-identity', 'GitHub 계정 정보(이름·메일)가 설정돼 있지 않아 커밋하지 못했습니다.', who.out)
  }

  let log = ''
  const add = await git(['add', '-A', '--', content], REPO)
  log += `git add ${content}\n${add.out}\n`
  if (add.code !== 0) return done('fail', '바뀐 파일을 모으지 못했습니다.', log, add.out)

  const staged = await git(['diff', '--cached', '--name-only', '--', content], REPO)
  const files = staged.out.split('\n').map((s) => s.trim()).filter(Boolean)

  let committed = false
  if (files.length) {
    const when = new Date().toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' })
    const msg = `사이트 올리기 ${when} — 파일 ${files.length}개`
    const c = await git(['commit', '-m', msg, '--', content], REPO)
    log += `${c.out}\n`
    if (c.code !== 0) return done('fail', '커밋하지 못했습니다.', log, c.out)
    committed = true
  }

  // 새 글도 없고 쌓인 커밋도 없으면 GitHub 에 물을 것도 없습니다 — 인터넷이 끊겨도 「최신」입니다
  if (!committed) {
    const n = await git(['rev-list', '--count', '@{u}..HEAD'], REPO)
    if (n.code === 0 && Number(n.out.trim()) === 0) {
      return done('clean', '바뀐 것이 없어 올릴 것도 없습니다. 사이트는 이미 최신입니다.', log)
    }
  }

  // 앞서 올리지 못하고 쌓인 사이트 글 커밋은 함께 올립니다.
  // 사이트 글이 아닌 커밋(코드·문서)이 끼어 있으면 묻지 않고는 push 하지 않습니다
  setProgress(true, 'GitHub 와 맞춰 보는 중…')
  const a = await aheadOf(REPO, content, { fetch: true })
  log += a.log
  if (a.stop) return done(a.stop.state, a.stop.message + (committed ? SAVED : ''), log, a.stop.detail)
  if (!a.commits.length) {
    return done('clean', '바뀐 것이 없어 올릴 것도 없습니다. 사이트는 이미 최신입니다.', log)
  }
  if (a.held.length) return heldResult(a, log)
  return pushNow(REPO, log)
}

const SAVED = ' 고친 글은 이 컴퓨터에 저장해 두었습니다 — 다음 올리기 때 함께 나갑니다.'

/**
 * newex.co.kr 화면에 닿지 않는 경로 — Cloudflare 의 `npm run build`(package.json 의 build)가
 * 읽지 않는 것. 여기에 없는 경로는 전부 「화면이 바뀔 수 있음」으로 봅니다.
 * 새 폴더·새 도구가 생겼는데 여기를 안 고치면 조심하는 쪽으로 틀립니다
 */
const NO_SITE_EFFECT = [
  /^platform\//, /^vault\//, /^docs\//, /^\.claude\//, /^launcher-mac\//, /^icon\//,
  /^[^/]+\.(md|bat|command|txt)$/, /^\.gitignore$/,
  /^tools\/(admin\.mjs|admin-ui\.html|runner\.mjs|platform-publish\.mjs|ensure-images\.mjs|video\.mjs)$/,
]

/**
 * GitHub 보다 앞선 커밋과 그중 사이트 글이 아닌 것.
 *
 * **바뀐 경로로 가립니다. 제목으로 가리지 않습니다** — 「사이트 올리기」라는 제목은
 * 아무 커밋에나 붙을 수 있고, 경로는 속지 않습니다. 바뀐 파일이 전부 content/ 아래면
 * 사이트 글, 하나라도 밖이면 코드·문서. 병합 커밋은 바뀐 파일을 한 줄로 말할 수 없어
 * 코드로 봅니다.
 *
 * fetch 를 켜면 먼저 GitHub 에서 받아 옵니다. 못 받으면(인터넷 · 로그인) 멈춥니다 —
 * 낡은 정보로 세면 무엇이 나갈지 장담할 수 없고, 어차피 push 도 안 됩니다.
 * 올리기와 「함께 올리기」 · 사이드바 경고가 이것 하나를 같이 씁니다.
 */
async function aheadOf(REPO, content, { fetch: fetchFirst = false } = {}) {
  let log = ''
  const stop = (state, message, detail = '') => ({ stop: { state, message, detail }, log })

  const up = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], REPO)
  if (up.code !== 0) {
    return stop('no-upstream', '이 저장소가 GitHub 의 어디로 갈지 정해져 있지 않아 올리지 않았습니다.', up.out)
  }
  if (fetchFirst) {
    const f = await git(['fetch', '--quiet'], REPO, 20000)
    log += `git fetch\n${f.out}\n`
    if (f.code !== 0) return stop('fail', pushReason(f.out), f.out)
    // 받아 온 뒤 GitHub 쪽이 앞서 있으면 push 가 거절당합니다. 거절당하기 전에 멈춥니다
    const behind = await git(['rev-list', '--count', 'HEAD..@{u}'], REPO)
    if (behind.code === 0 && Number(behind.out.trim()) > 0) {
      return stop('fail', pushReason('rejected'), `GitHub 쪽이 ${behind.out.trim()}개 앞서 있습니다 (${up.out.trim()})`)
    }
  }

  const head = (await git(['rev-parse', 'HEAD'], REPO)).out.trim()
  const listed = await git(['log', '--reverse', '--format=%H%x1f%s%x1f%ct%x1f%P', '@{u}..HEAD'], REPO)
  if (listed.code !== 0) return stop('fail', 'GitHub 보다 앞선 변경을 세지 못해 올리지 않았습니다.', listed.out)

  const commits = []
  for (const line of listed.out.split('\n').filter(Boolean)) {
    const [sha, subject, ct, parents] = line.split('\x1f')
    const merge = parents.trim().split(/\s+/).length > 1
    // -z 라야 한글 경로가 \354… 로 감싸이지 않습니다
    const t = merge ? { out: '' } : await git(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', sha], REPO)
    const files = t.out.split('\0').filter(Boolean)
    const inContent = (f) => f === content || f.startsWith(`${content}/`)
    commits.push({
      sha, subject, when: Number(ct) * 1000,
      site: !merge && files.every(inContent),
      touchesContent: files.some(inContent),
      affects: merge || files.some((f) => !inContent(f) && !NO_SITE_EFFECT.some((re) => re.test(f))),
    })
  }
  return { head, commits, held: commits.filter((c) => !c.site), log }
}

/** 멈춘 결과. 화면이 보여 준 목록 그대로를 「함께 올리기」가 다시 대조합니다 */
async function heldResult(a, log, message = '아직 사이트에 올리지 않았습니다.') {
  const site = await readSite().catch(() => ({}))
  let host = ''
  try { host = new URL(site.deployUrl).hostname.replace(/^www\./, '') } catch { /* 주소를 안 적었음 */ }
  return {
    state: 'held', message, log, detail: '',
    head: a.head,
    site: host,
    held: a.held.map(({ sha, subject, when, affects }) => ({ sha, subject, when, affects })),
  }
}

async function pushNow(REPO, log) {
  setProgress(true, 'GitHub 에 올리는 중…')
  const pushed = await git(['push'], REPO)
  log += `git push\n${pushed.out}\n`
  if (pushed.code !== 0) {
    return { state: 'fail', message: pushReason(pushed.out), log, detail: pushed.out }
  }
  return { state: 'ok', message: '사이트에 올렸습니다. 반영까지 2~3분 걸립니다.', log, detail: '' }
}

/**
 * 「확인했습니다 — 함께 올리기」.
 *
 * 다시 받아 다시 셉니다. 화면이 보여 준 것과 HEAD · 코드 커밋 목록이 하나라도 다르면
 * push 하지 않고 새 목록을 돌려줍니다 — 그 사이 Code 가 커밋을 더했으면 진만은
 * 그것을 본 적이 없습니다. 빌드는 다시 돌리지 않습니다(이미 끝났고 글 커밋도 있음).
 */
async function publishHeld(REPO, { head, shas } = {}) {
  if ((await publishMode(REPO)) !== 'git') {
    return { state: 'fail', message: '이 PC 는 GitHub 로 올리지 않습니다.', log: '', detail: '' }
  }
  const content = path.relative(REPO, ROOT) || 'content'
  setProgress(true, 'GitHub 와 맞춰 보는 중…')
  try {
    const a = await aheadOf(REPO, content, { fetch: true })
    if (a.stop) return { ...a.stop, log: a.log }
    if (!a.commits.length) {
      return { state: 'clean', message: '올릴 것이 없습니다. 사이트는 이미 최신입니다.', log: a.log, detail: '' }
    }
    const want = Array.isArray(shas) ? shas.join(',') : ''
    if (a.head !== head || a.held.map((c) => c.sha).join(',') !== want) {
      return heldResult(a, a.log, '그 사이 변경이 더 생겼습니다. 아래 목록을 다시 확인해 주세요.')
    }
    return await pushNow(REPO, a.log)
  } finally {
    setProgress(false)
  }
}

/** 사이드바 경고 — 사이트 글이 든 커밋 중 아직 GitHub 에 없는 것의 수. 받아 오지 않습니다(빠르게) */
async function heldContent(REPO) {
  if ((await publishMode(REPO)) !== 'git') return { count: 0 }
  const a = await aheadOf(REPO, path.relative(REPO, ROOT) || 'content')
  if (a.stop) return { count: 0 }
  return { count: a.commits.filter((c) => c.touchesContent).length }
}

/* ------------------------------------------------------------------ *
 * 업데이트 내보내기 — tools/·src/ 를 공개 저장소(portfolio-tools)로.
 *
 * 순서가 정해져 있습니다. 복사 → manifest → 대조 → 커밋.
 * manifest 를 먼저 만들면 옛 파일의 해시가 박히고, 받는 쪽은
 * 「파일이 손상됐습니다」로 통째로 실패합니다.
 *
 * 도구를 만드는 컴퓨터에서만 씁니다(isDevMachine). 사이트에 올리는 일과
 * 섞이면 안 되므로 화면에서도 「올리기」 근처에 두지 않습니다.
 * ------------------------------------------------------------------ */

/** 내보낼 곳은 저장소 뿌리의 .pf-dev 한 줄에 적습니다. 여기서 만들지 않습니다 */
const DEVFILE = () => path.join(path.dirname(ROOT), '.pf-dev')

/** 도구가 아닌 것. 복사 단계에서 빼서 manifest 가 보지 못하게 합니다 —
 *  tools/status-data.js 는 portfolio.json 전체(클라이언트명·연락처)가 든 생성물입니다 */
const EXPORT_SKIP = new Set(['tools/status-data.js'])
const EXPORT_DIRS = ['tools', 'src']

async function exportTarget() {
  const file = DEVFILE()
  let raw
  try { raw = await readFile(file, 'utf8') } catch {
    return { error: `내보낼 곳을 모릅니다.\n\n저장소 뿌리에 .pf-dev 파일을 만들고 `
      + `portfolio-tools 의 절대경로를 한 줄로 적어 주세요.\n\n만들 자리 — ${file}` }
  }
  const dir = raw.split('\n').map((s) => s.trim()).find(Boolean) ?? ''
  if (!dir) return { error: `.pf-dev 가 비어 있습니다. portfolio-tools 의 절대경로를 한 줄로 적어 주세요.\n\n파일 — ${file}` }
  try { await stat(path.join(dir, 'make-manifest.mjs')) } catch {
    return { error: `make-manifest.mjs 를 찾지 못했습니다.\n\n.pf-dev 가 가리키는 곳 — ${dir}\n`
      + 'portfolio-tools 저장소의 뿌리를 적어야 합니다.' }
  }
  return { dir }
}

/**
 * 내보낼 파일 목록.
 *
 * 대상 쪽을 훑을 때는 제외 목록을 쓰지 않습니다 — 예전에 새어 나간
 * status-data.js 가 남아 있다면 「지워질 파일」로 보여야 합니다.
 * 그대로 두면 make-manifest 가 그것까지 목록에 넣습니다.
 */
async function listExportFiles(base, useSkip) {
  const out = []
  const walk = async (rel) => {
    let entries = []
    try { entries = await readdir(path.join(base, rel), { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === '.DS_Store') continue
      const r = `${rel}/${e.name}`
      if (e.isDirectory()) { await walk(r); continue }
      if (!e.isFile()) continue
      if (useSkip && EXPORT_SKIP.has(r)) continue
      out.push(r)
    }
  }
  for (const d of EXPORT_DIRS) await walk(d)
  return out.sort()
}

/** 무엇이 바뀌는지 먼저 셉니다. 여기서는 아무것도 쓰지 않습니다 */
async function exportPlan() {
  const t = await exportTarget()
  if (t.error) return t
  const REPOROOT = path.dirname(ROOT)

  let targetVersion = ''
  try {
    targetVersion = String(JSON.parse(await readFile(path.join(t.dir, 'manifest.json'), 'utf8')).version ?? '')
  } catch { /* 처음 내보내는 저장소면 없을 수 있습니다 */ }

  if (targetVersion && cmpVer(VERSION, targetVersion) <= 0) {
    return { error: `admin.mjs 의 VERSION 을 먼저 올리세요.\n\n`
      + `지금 이 컴퓨터 v${VERSION} · 내보낸 것 v${targetVersion}` }
  }

  const mine = await listExportFiles(REPOROOT, true)
  const theirs = await listExportFiles(t.dir, false)
  const added = [], changed = []
  for (const rel of mine) {
    const a = await readFile(path.join(REPOROOT, rel))
    let b = null
    try { b = await readFile(path.join(t.dir, rel)) } catch { /* 없는 파일 */ }
    if (!b) added.push(rel)
    else if (!a.equals(b)) changed.push(rel)
  }
  const removed = theirs.filter((rel) => !mine.includes(rel))

  return { dir: t.dir, version: VERSION, targetVersion, total: mine.length, added, changed, removed }
}

/** 복사 → manifest → 대조 → 커밋 → push. 순서가 이 함수의 전부입니다 */
async function exportApply({ notes, allowRunner }) {
  const plan = await exportPlan()
  if (plan.error) return plan
  if (!plan.added.length && !plan.changed.length && !plan.removed.length) {
    return { error: '내용이 같습니다. 내보낼 것이 없습니다.' }
  }
  const REPOROOT = path.dirname(ROOT)
  const dir = plan.dir
  const line = String(notes ?? '').split('\n')[0].trim()
  let log = ''

  // 5) 복사와 정리
  for (const rel of [...plan.added, ...plan.changed]) {
    const to = path.join(dir, rel)
    await mkdir(path.dirname(to), { recursive: true })
    await writeFile(to, await readFile(path.join(REPOROOT, rel)))
  }
  for (const rel of plan.removed) await unlink(path.join(dir, rel)).catch(() => {})
  log += `복사 ${plan.added.length + plan.changed.length}개 · 정리 ${plan.removed.length}개\n`

  // 6) 대상 저장소 뿌리에서. walk('tools') 가 상대경로라 다른 데서 돌리면
  //    파일 0개짜리 manifest 가 조용히 만들어집니다
  const mk = await new Promise((resolve) => {
    const p = spawn(process.execPath, ['make-manifest.mjs', VERSION, line], { cwd: dir })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('error', (e) => resolve({ code: 1, out: e.message }))
    p.on('close', (code) => resolve({ code: code ?? 1, out }))
  })
  log += mk.out
  if (mk.code !== 0) return { error: 'manifest 를 만들지 못했습니다.', log }

  // 6-1) 실행기를 함께 보낼 때만 표를 답니다.
  //      받는 쪽(applyUpdate)은 allowRunner !== true 면 runner.mjs 를 건너뜁니다.
  //      켜지 않았으면 키를 아예 넣지 않습니다 — false 로 적어두면
  //      「끈 것」과 「생각 안 한 것」이 구별되지 않습니다
  let man
  try { man = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) } catch (e) {
    return { error: `manifest.json 을 읽지 못했습니다: ${e.message}`, log }
  }
  if (allowRunner === true) {
    const next = { version: man.version, notes: man.notes ?? '', allowRunner: true, files: man.files ?? [] }
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(next, null, 2) + '\n', 'utf8')
    man = next
    log += '실행기(runner.mjs)도 함께 보냅니다 — allowRunner: true\n'
  }

  // 7) 대조. 어긋나면 커밋하지 않습니다
  if (String(man.version) !== VERSION) {
    return { error: `manifest 의 버전이 다릅니다. manifest v${man.version} · admin.mjs v${VERSION}`, log }
  }
  const files = Array.isArray(man.files) ? man.files : []
  if (!files.length) return { error: 'manifest 에 파일이 하나도 없습니다. 만든 자리가 잘못됐습니다.', log }
  for (const f of files) {
    if (EXPORT_SKIP.has(f.path)) {
      return { error: `내보내면 안 되는 파일이 목록에 있습니다 — ${f.path}`, log }
    }
    let buf
    try { buf = await readFile(path.join(dir, f.path)) } catch {
      return { error: `목록에 있는 파일이 없습니다 — ${f.path}`, log }
    }
    if (sha256(buf) !== String(f.sha256).toLowerCase()) {
      return { error: `해시가 실제 파일과 다릅니다 — ${f.path}`, log }
    }
  }
  log += `대조 통과 · 파일 ${files.length}개\n`

  // 8) 커밋 → push. 「올리기」와 같은 방식입니다
  const who = await git(['config', 'user.email'], dir)
  if (!who.out.trim()) return { error: '내보낼 저장소에 GitHub 계정 정보(이름·메일)가 없습니다.', log }

  const add = await git(['add', '-A', '--', 'tools', 'src', 'manifest.json'], dir)
  log += add.out ? add.out + '\n' : ''
  if (add.code !== 0) return { error: '바뀐 파일을 모으지 못했습니다.', log }

  const commit = await git(['commit', '-m', `v${VERSION}`], dir)
  log += commit.out + '\n'
  if (commit.code !== 0) return { error: '커밋하지 못했습니다.', log }

  const pushed = await git(['push'], dir)
  log += pushed.out + '\n'
  if (pushed.code !== 0) return { error: pushReason(pushed.out), log, detail: pushed.out }

  return { ok: true, version: VERSION, count: files.length, log }
}

/**
 * Astro 개발 서버가 몇 번 포트에 떠 있는지 찾습니다.
 * 관리 서버와 번호가 겹치면 한쪽이 밀리므로 고정할 수가 없습니다.
 * 관리 화면 자신은 admin-ui.html 을 내주므로 표식으로 걸러냅니다.
 */
async function findRunningSite() {
  // Astro 개발 서버는 요청을 받은 뒤에 페이지를 컴파일해서 첫 응답이 느립니다.
  // 짧게 끊으면 멀쩡히 떠 있는데도 못 찾습니다.
  // Astro 개발 서버는 IPv6 루프백([::1])에만 묶이는 일이 있습니다.
  // 127.0.0.1 만 두드리면 멀쩡히 떠 있는 서버를 영영 못 찾습니다.
  // 브라우저는 localhost 를 알아서 풀어주므로 돌려주는 주소는 그대로 둡니다.
  const HOSTS = ['127.0.0.1', '[::1]']

  const probe = async (p) => {
    if (p === PORT) return null
    for (const host of HOSTS) {
      try {
        const r = await fetch(`http://${host}:${p}/`, { signal: AbortSignal.timeout(6000) })
        if (!r.ok) continue
        const text = await r.text()
        if (text.includes('id="pageNav"')) return null   // 관리 화면. 다른 주소로 또 볼 것 없음
        if (!/<html|<!doctype/i.test(text)) continue
        return `http://localhost:${p}`
      } catch { /* 이 주소로는 안 닿음. 다음 주소를 봅니다 */ }
    }
    return null
  }

  const ports = []
  for (let p = 4321; p <= 4332; p += 1) ports.push(p)
  const found = (await Promise.all(ports.map(probe))).filter(Boolean)
  // 번호가 작은 쪽이 대개 사이트입니다
  return found[0] ?? null
}

async function listSitePages() {
  const dir = path.join(ROOT, PAGES_DIR)
  let names = []
  try { names = (await readdir(dir)).filter((n) => /\.md$/i.test(n)) } catch { return [] }
  const out = []
  for (const n of names) {
    let raw
    try { raw = await readFile(path.join(dir, n), 'utf8') } catch { continue }
    const { data } = parseFrontmatterWithMaps(raw)
    if (!data.menu || data.project) continue
    out.push({
      slug: data.slug || nfc(n.replace(/\.md$/i, '')),
      title: data.title || '',
      menu: data.menu,
      order: Number(data.order ?? 0) || 0,
      home: data.home === true || data.home === 'true',
      visible: !(data.visible === false || data.visible === 'false'),
      exists: true,
      file: `${PAGES_DIR}/${nfc(n)}`,
    })
  }

  // 기본 세 페이지는 파일이 없어도 목록에 보입니다
  for (const d of DEFAULT_PAGES) {
    const hit = out.find((p) => p.slug === d.slug || (d.home && p.home))
    if (!hit) out.push({ ...d, exists: false, file: '' })
  }
  return out.sort((a, b) => (a.order - b.order) || String(a.title).localeCompare(String(b.title)))
}

async function readSitePage(slug) {
  const list = await listSitePages()
  const hit = list.find((p) => p.slug === nfc(slug))
  if (!hit) return { exists: false, slug: nfc(slug), blocks: [] }
  if (!hit.exists) return { ...hit, blocks: [] }
  const raw = await readFile(path.join(ROOT, hit.file), 'utf8')
  const { data, body } = parseFrontmatterWithMaps(raw)
  return { exists: true, ...hit, order: Number(data.order ?? 0) || 0, blocks: parseBlocks(body, blockWarn(hit.file)) }
}

async function saveSitePage({ slug, title, menu, order, blocks, was, home, visible }) {
  const s = safe(slug) || 'page'
  const fm = [
    `title: ${title || menu || s}`,
    `slug: ${s}`,
    // 첫 화면은 내비게이션에 안 오르므로 menu 가 비어도 됩니다.
    // 다만 scan 은 menu 로 기본 페이지를 가려내므로 값을 하나 넣어둡니다
    `menu: ${menu || title || s}`,
    `order: ${Number(order) || 0}`,
  ]
  if (home) fm.push('home: true')
  if (visible === false) fm.push('visible: false')
  await mkdir(path.join(ROOT, PAGES_DIR), { recursive: true })
  await writeFile(PAGE_FILE(s), `---\n${fm.join('\n')}\n---\n\n${serializeBlocks(blocks)}`, 'utf8')
  // 주소를 바꾸면 옛 파일은 지웁니다
  if (was && safe(was) !== s) { try { await unlink(PAGE_FILE(was)) } catch {} }
  return { ok: true, slug: s }
}

/**
 * 순서만 다시 씁니다. 본문은 건드리지 않습니다 —
 * 순서를 바꿀 때마다 페이지를 통째로 읽고 다시 쓰면 블록이 오갈 이유가 없고,
 * 중간에 실패하면 본문까지 잃습니다.
 *
 * 파일이 없는 기본 페이지(아직 안 만든 것)는 건너뜁니다.
 */
async function reorderSitePages({ slugs }) {
  const list = Array.isArray(slugs) ? slugs : []
  let n = 0
  for (let i = 0; i < list.length; i += 1) {
    const file = PAGE_FILE(safe(list[i]))
    let raw
    try { raw = await readFile(file, 'utf8') } catch { continue }
    const m = raw.match(/^---\n([\s\S]*?)\n---\n?/)
    if (!m) continue
    const lines = m[1].split('\n').filter((l) => !/^order:/.test(l.trim()))
    lines.push(`order: ${i}`)
    const next = `---\n${lines.join('\n')}\n---\n` + raw.slice(m[0].length)
    if (next !== raw) { await writeFile(file, next, 'utf8'); n += 1 }
  }
  return { ok: true, changed: n }
}

async function deleteSitePage(slug) {
  try { await unlink(PAGE_FILE(slug)) } catch {}
  return { ok: true }
}

async function readPage(projectRel) {
  const dir = path.join(ROOT, PAGES_DIR)
  await mkdir(dir, { recursive: true })
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (!e.isFile() || !/\.md$/i.test(e.name)) continue
    const raw = await readFile(path.join(dir, e.name), 'utf8')
    const { data, body } = parseFrontmatterWithMaps(raw)
    if (nfc(data.project ?? '') === nfc(projectRel)) {
      return { exists: true, file: e.name, meta: data, blocks: bodyToBlocks(body, blockWarn(`${PAGES_DIR}/${e.name}`)) }
    }
  }
  return { exists: false, file: '', meta: {}, blocks: [] }
}

/* 본문 ↔ 블록 변환은 scan.mjs 하나만 갖습니다.
 * 두 벌을 두면 형식이 바뀔 때마다 어긋나고, 저장했다 읽을 때 깨집니다. */
const bodyToBlocks = parseBlocks
const blocksToBody = serializeBlocks

/* 편집하려고 읽을 때 난 말은 서버 기록으로 남깁니다. 버리면 「결과 0개」 같은 것이
 * 아무 흔적 없이 사라집니다. 사람에게 보이는 것은 관리 화면의 회색 칸입니다 */
const blockWarn = (file) => (msg) => console.warn(`[블록] ${nfc(file)} — ${msg}`)

/** 블록에 낼 것이 하나라도 있는가 — 글 칸은 태그를 걷고도 글자가 남을 때, 그림 칸은 그림이 있을 때, 슬라이드는 장이 있을 때,
 *  지도는 주소가 있을 때, 포트폴리오 · 모르는 칸은 늘 있음(설정한 것 · 원본을 지키려고 담아 둔 것). 옛 꼴({ type, html })도 봄.
 *  scan.mjs 의 detailHasContent(「케이스」)와 같은 판단 — 두 벌(admin 은 scan 을 가져다 쓰지만 이 판단은 화면 꼴의 블록을 봄) */
const textOf = (html) => String(html ?? '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim()
function blocksHaveContent(blocks) {
  return (Array.isArray(blocks) ? blocks : []).some((b) => {
    const cells = b?.cells ?? (b?.type === 'gallery' ? (b.images ?? []).map((x) => ({ kind: 'image', ref: x?.ref ?? x })) : [{ kind: 'text', html: b?.html ?? b?.md }])
    return cells.some((c) => c.kind === 'text' ? textOf(c.html) !== ''
      : c.kind === 'image' ? Boolean(c.ref)
        : c.kind === 'slideshow' ? (c.images ?? []).length > 0
          : c.kind === 'map' ? String(c.addr ?? '').trim() !== ''
            : true)
  })
}

/** 프로젝트에 딸린 설명페이지(= 상세 설명) 저장. 블록에 낼 것이 없고 「목록에 감추기」도 꺼져 있으면 파일을 안 만들고, 있던 파일은 지움 —
 *  빈 파일이 남으면 「케이스」로 오르거나 주인 없는 설명페이지처럼 남음. 돌려주는 것: { file } 또는 { deleted: true } */
async function savePage({ project, title, cover, unlisted, blocks }) {
  if (!blocksHaveContent(blocks) && unlisted !== true) {
    const had = (await readPage(nfc(project))).exists
    await deletePage(nfc(project))
    return { deleted: true, existed: had }
  }
  const rel = nfc(project)
  const [cat, proj] = rel.split('/')
  const parsed = parseFolderName(proj)
  const note = await readNote(rel)
  const slug = note.slug || slugify(`${parsed.date}-${parsed.title}`)
  const prev = await readPage(rel)

  const fm = [
    `title: ${title || parsed.title}`,
    `slug: ${slug}`,
    `project: ${rel}`,
    `client: ${parsed.client || ''}`,
    `category: ${cat}`,
    `date: ${parsed.date || ''}`,
    `unlisted: ${unlisted === true}`,
  ]
  if (cover) fm.push(`cover: "${cover}"`)

  const text = `---\n${fm.join('\n')}\n---\n\n${blocksToBody(blocks)}`
  await mkdir(path.join(ROOT, PAGES_DIR), { recursive: true })
  const name = prev.exists ? prev.file : `${slugify(parsed.title) || slug}.md`
  await writeFile(path.join(ROOT, PAGES_DIR, name), text, 'utf8')
  return { file: `${PAGES_DIR}/${name}` }
}

async function deletePage(project) {
  const prev = await readPage(project)
  if (prev.exists) await unlink(path.join(ROOT, PAGES_DIR, prev.file)).catch(() => {})
  return { ok: true }
}

let sharp = null
try { sharp = (await import('sharp')).default } catch { /* 없으면 원본 그대로 저장 */ }

/** 웹용 기준 — 이 안에 들어오면 손대지 않는다.
 *  크기 규칙(폭 MAX_PX · 긴 그림)의 주인은 scan.mjs 의 webFit — 배포본 full(build-images)과 같은 규칙.
 *  MAX_BYTES 는 「다시 압축해 볼」 문턱일 뿐 상한이 아닙니다. 긴 그림(WebP 에 안 들어감)에는 안 씁니다 —
 *  거기서 용량을 맞추려면 JPEG 로 뭉개야 하는데, 1080×30000 캡처를 JPEG q70 으로 해도 3.6MB → 1.8MB 이고
 *  글자 둘레가 번집니다(2026-10-07 실측) */
const MAX_BYTES = 900 * 1024

/* 배경 영상은 받는 대로 웹용 H.264 로 바꿉니다 — 받기 · 바꾸기 · 문구는 video.mjs, 20MB · 10MB 선은 scan.mjs 가 주인.
 * 여기는 받은 본문을 임시 파일로 받고, 결과를 _site/ 에 이름 겹치지 않게 옮기기만 합니다.
 * 한 번에 하나 — 화면은 그동안 #veil 로 덮이고 이 상태를 읽어 진행을 씁니다 */
const videoJob = { busy: false, text: '' }

/**
 * 원본을 그대로 저장하면 저장소가 무거워지고 모바일에서 느려진다.
 * 큰 이미지만 웹용으로 줄인다. 원본은 사용자 컴퓨터에 그대로 남아 있다.
 */
/**
 * 아이폰 기본 포맷이 HEIC 라서 그냥 두면 계속 들어옵니다.
 * sharp 배포판은 라이선스 때문에 대개 HEIF 를 못 읽으므로,
 * macOS 에 기본으로 있는 sips 로 물러섭니다. 이 도구는 맥에서만 돕니다.
 */
async function heicToJpeg(buffer) {
  if (sharp) {
    try { return await sharp(buffer, { failOn: 'none' }).rotate().jpeg({ quality: 90 }).toBuffer() }
    catch { /* libheif 없이 빌드된 sharp — 아래로 */ }
  }
  if (process.platform !== 'darwin') return null

  const base = path.join(os.tmpdir(), `pf-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const src = `${base}.heic`, out = `${base}.jpg`
  try {
    await writeFile(src, buffer)
    await new Promise((resolve, reject) => {
      const p = spawn('sips', ['-s', 'format', 'jpeg', src, '--out', out])
      p.on('error', reject)
      p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`sips ${c}`))))
    })
    return await readFile(out)
  } catch {
    return null
  } finally {
    unlink(src).catch(() => {})
    unlink(out).catch(() => {})
  }
}

/**
 * 프로젝트 안의 파일 이름이 바뀌거나 지워지면, 그 파일을 참조하던
 * 설명페이지와 홈 블록도 같이 고쳐야 합니다.
 *
 * 지우면 뒤 번호가 앞으로 당겨지므로 지운 것만이 아니라
 * 그 뒤 이미지들의 참조까지 전부 어긋납니다.
 *
 * map: Map<옛이름, 새이름 | null>   null 이면 삭제
 */
async function retargetRefs(rel, map) {
  const base = '@' + nfc(rel) + '/'
  const DEL = '\u0000del'

  // pages/*.md — 마크다운이라 줄 단위로 처리합니다.
  //
  // 표식을 거쳐 두 번에 나눠 바꿉니다. 한 번에 이어서 바꾸면 순서 바꾸기가
  // 만드는 맞바꿈 맵(01→02, 02→01)에서 앞 치환의 결과를 뒤 치환이 다시 건드려
  // 참조가 한쪽으로 몰립니다. 표식은 파일에 나올 수 없는 글자라 겹치지 않습니다.
  const pdir = path.join(ROOT, PAGES_DIR)
  let names = []
  try { names = (await readdir(pdir)).filter((n) => /\.(md|txt)$/i.test(n)) } catch { /* 없으면 넘어감 */ }
  for (const n of names) {
    const file = path.join(pdir, n)
    let text
    try { text = await readFile(file, 'utf8') } catch { continue }

    // 1단계 — 옛 이름을 저마다 다른 표식으로
    let out = text
    const marks = new Map()
    let k = 0
    for (const [from, to] of map) {
      const ref = base + from
      if (!out.includes(ref)) continue
      const mark = `\u0000ref${k++}\u0000`
      marks.set(mark, to)
      out = out.split(ref).join(mark)
    }

    // 2단계 — 표식을 새 이름으로. 지울 것은 줄째로 뺍니다
    for (const [mark, to] of marks) {
      out = to
        ? out.split(mark).join(base + to)
        : out.split('\n').filter((l) => !l.includes(mark)).join('\n')
    }

    if (out !== text) await writeFile(file, out, 'utf8')
  }

  // site.json — JSON 이라 줄을 지우면 깨집니다. 값 단위로 처리합니다
  const sfile = path.join(ROOT, 'site.json')
  let raw
  try { raw = await readFile(sfile, 'utf8') } catch { return }
  let data
  try { data = JSON.parse(raw) } catch { return }

  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk).filter((x) => x !== DEL)
    if (v && typeof v === 'object') {
      const o = {}
      for (const [k, val] of Object.entries(v)) { const w = walk(val); o[k] = w === DEL ? '' : w }
      return o
    }
    if (typeof v === 'string') {
      for (const [from, to] of map) if (v === base + from) return to ? base + to : DEL
    }
    return v
  }
  const next = walk(data)
  const text = JSON.stringify(next, null, 2) + '\n'
  if (text !== raw) await writeFile(sfile, text, 'utf8')
}

/* ------------------------------------------------------------------ *
 * 프로젝트 폴더 경로가 바뀔 때(이름 · 연월 · 클라이언트 · 카테고리 옮기기 — renameProject) 그 폴더를 가리키던 것도 함께.
 * 고칠 것: pages/*.md 의 `project:` 줄 · 블록 안 `@카테고리/폴더/…` 참조(cover · 그림 줄 · 슬라이드 · 영상) · site.json 안의 `@카테고리/폴더/…` 값.
 * 안 고치면 설명페이지가 주인을 잃어 사이트에서 사라지고 블록 그림은 「없는 이미지」로 빠짐 — 화면에는 「없다」로만 보였음.
 *
 * 글자 그대로 바꿉니다(`"@옛/` · `@옛/` 를 새 경로로) — 그 밖의 바이트는 손대지 않습니다. site.json 도 다시 직렬화하지 않고 글자로.
 * 숨긴 프로젝트(폴더 앞 _)라도 참조는 숨기기 전 꼴로 남아 있으므로(숨기기는 참조를 안 고침) 두 꼴을 다 봅니다.
 * 맥에서 손으로 쓴 파일은 NFD 일 수 있어 그 꼴도 찾습니다(새 경로는 NFC 로 씀)
 * ------------------------------------------------------------------ */

/** 한 프로젝트 폴더를 가리킬 수 있는 꼴들 — [지금 경로, 숨김 _ 를 뗀 경로] (겹치면 하나) */
const folderForms = (rel) => {
  const [cat, proj] = nfc(rel).split('/')
  return [...new Set([`${cat}/${proj}`, `${cat}/${proj.replace(/^_+/, '')}`])]
}

/** 페이지 · site.json 의 글에서 `@경로/` 를 찾는 꼴 — NFC 와 NFD 둘 */
const refNeedles = (rel) => [...new Set([`@${nfc(rel)}/`, `@${nfc(rel).normalize('NFD')}/`])]

/** 고칠 내용을 미리 만듭니다 — 아무것도 쓰지 않음. 돌려주는 것: [{ file, before, after }] */
async function planFolderRetarget(oldRel, newRel) {
  const olds = folderForms(oldRel), news = folderForms(newRel)
  const pairs = olds.map((o, i) => [o, news[i] ?? news[0]]).filter(([o, n]) => o !== n)
  if (!pairs.length) return []
  const files = []
  const pdir = path.join(ROOT, PAGES_DIR)
  try { for (const n of await readdir(pdir)) if (/\.(md|txt)$/i.test(n) && !n.startsWith('.')) files.push(path.join(pdir, n)) } catch { /* 없으면 넘어감 */ }
  files.push(path.join(ROOT, 'site.json'))
  const plan = []
  for (const file of files) {
    let before
    try { before = await readFile(file, 'utf8') } catch { continue }
    let after = before
    for (const [o, n] of pairs) {
      for (const needle of refNeedles(o)) after = after.split(needle).join(`@${nfc(n)}/`)
      // 설명페이지의 주인 줄. 따옴표가 있으면 그대로 둡니다
      after = after.replace(/^(project:[ \t]*)(["']?)([^\r\n]*?)\2([ \t]*)$/gm, (all, k, q, v, tail) => (nfc(v.trim()) === nfc(o) ? `${k}${q}${nfc(n)}${q}${tail}` : all))
    }
    if (after !== before) plan.push({ file, before, after })
  }
  return plan
}

/** 반쯤 쓴 파일이 남지 않게 — 옆에 숨긴 임시 이름으로 다 쓴 뒤 이름 바꾸기. 숨긴 이름이라 scan · 페이지 목록이 안 봄 */
async function writeWhole(file, text) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`)
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, file)
}

/** 폴더를 옮기고 계획대로 고칩니다. 폴더를 먼저 — 실패하면 아무것도 안 바뀜.
 *  파일을 고치다 실패하면 이미 고친 파일을 옛 내용으로 되돌리고 폴더도 제자리로 옮긴 뒤 오류를 냄 */
async function moveFolderWithRefs(from, to, plan) {
  await rename(from, to)
  const done = []
  try {
    for (const p of plan) { await writeWhole(p.file, p.after); done.push(p) }
  } catch (e) {
    const left = []
    for (const p of done.reverse()) await writeWhole(p.file, p.before).catch(() => left.push(path.basename(p.file)))
    const back = await rename(to, from).then(() => true).catch(() => false)
    throw new Error(`참조를 고치다 멈춰 이름 바꾸기를 되돌렸습니다 — ${e.message}`
      + (back ? '' : `\n\n폴더를 제자리로 못 옮겼습니다: ${path.basename(to)}`)
      + (left.length ? `\n\n옛 내용으로 못 되돌린 파일: ${left.join(', ')}` : ''))
  }
}

/** 이 프로젝트의 그림을 가리키는 곳 — { 파일이름: [{ label, count }] }. 사진 지우기 확인창이 「n곳에서도 빠집니다」에 씀.
 *  label: 이 프로젝트의 설명페이지 → 「상세 설명」, 첫 화면 → 「메인」, 그 밖 기본 페이지 → 메뉴 이름(없으면 제목), site.json → 「사이트 설정」 */
async function refsInto(rel) {
  const forms = folderForms(rel)
  const out = {}
  const add = (file, label, n) => { if (!n) return; const a = (out[file] ??= []); const hit = a.find((x) => x.label === label); if (hit) hit.count += n; else a.push({ label, count: n }) }
  const count = (text) => {
    const m = new Map()
    for (const f of forms) {
      for (const needle of refNeedles(f)) {
        let i = text.indexOf(needle)
        while (i !== -1) {
          const rest = text.slice(i + needle.length)
          const name = nfc(rest.match(/^[^)\s"'{}]+/)?.[0] ?? '')
          if (name) m.set(name, (m.get(name) ?? 0) + 1)
          i = text.indexOf(needle, i + needle.length)
        }
      }
    }
    return m
  }
  const pdir = path.join(ROOT, PAGES_DIR)
  let names = []
  try { names = (await readdir(pdir)).filter((n) => /\.(md|txt)$/i.test(n) && !n.startsWith('.')) } catch { /* 없으면 */ }
  for (const n of names) {
    let raw
    try { raw = await readFile(path.join(pdir, n), 'utf8') } catch { continue }
    const { data } = parseFrontmatterWithMaps(raw)
    const label = data.project ? (forms.includes(nfc(String(data.project))) ? '상세 설명' : `「${data.title || n.replace(/\.(md|txt)$/i, '')}」 설명페이지`)
      : (data.home === true || data.home === 'true') ? '메인' : String(data.menu || data.title || n.replace(/\.(md|txt)$/i, ''))
    for (const [file, c] of count(raw)) add(file, label, c)
  }
  try { for (const [file, c] of count(await readFile(path.join(ROOT, 'site.json'), 'utf8'))) add(file, '사이트 설정', c) } catch { /* 없으면 */ }
  return out
}

/** 이 프로젝트에 딸린 설명페이지 파일들(project: 가 지금 경로나 숨기기 전 경로) */
async function pagesOf(rel) {
  const forms = folderForms(rel)
  const pdir = path.join(ROOT, PAGES_DIR)
  const hits = []
  let names = []
  try { names = (await readdir(pdir)).filter((n) => /\.(md|txt)$/i.test(n) && !n.startsWith('.')) } catch { return hits }
  for (const n of names) {
    try {
      const { data } = parseFrontmatterWithMaps(await readFile(path.join(pdir, n), 'utf8'))
      if (data.project && forms.includes(nfc(String(data.project)))) hits.push(n)
    } catch { /* 못 읽으면 건너뜀 */ }
  }
  return hits
}

async function toWebSize(filename, buffer) {
  if (/\.hei[cf]$/i.test(filename)) {
    const jpg = await heicToJpeg(buffer)
    if (!jpg) {
      // 윈도우는 HEIC 를 바꿀 도구가 없습니다(sharp 는 HEVC 를 못 풀고, sips 는 맥에만). 아이폰이 JPEG 로 보내게 하는 길을 알립니다
      throw new Error(process.platform === 'darwin'
        ? 'HEIC 를 변환하지 못했습니다. 아이폰 설정 → 카메라 → 포맷 을 「높은 호환성」으로 바꾸거나, 미리보기 앱에서 JPEG 로 내보내 주세요.'
        : 'HEIC 는 이 컴퓨터에서 바꿀 수 없습니다. 아이폰 설정 → 사진 → 「Mac 또는 PC 로 전송」을 「자동」으로 두고 옮기면 JPEG 로 옵니다.')
    }
    buffer = jpg
    filename = filename.replace(/\.hei[cf]$/i, '.jpg')
  }
  const ext = path.extname(filename).toLowerCase()
  const asIs = { file: cleanName(filename), buffer, shrunk: false }

  // TIFF 는 사이트가 못 읽습니다(scan 의 형식표에 없음). 그대로 두면 「올렸는데 아무것도 안 생김」에
  // 수백 MB 가 폴더에 남습니다. 그래서 크기 · 용량과 상관없이 늘 웹용으로 바꾸고, 못 바꾸면 받지 않습니다
  const tiff = ext === '.tif' || ext === '.tiff'
  const TIFF_TIP = 'TIFF 를 읽지 못해 받지 않았습니다. 미리보기 앱에서 JPEG 나 PNG 로 내보낸 뒤 올려 주세요.'
  if (!sharp) { if (tiff) throw new Error(TIFF_TIP); return asIs }
  if (!tiff && (!IMAGE_EXT.has(ext) || ext === '.gif')) return asIs

  try {
    // 화소 한도를 풉니다 — 2억 6천만 화소가 넘는 사진도 읽어서 줄입니다
    const L = { failOn: 'none', limitInputPixels: false }
    const meta = await sharp(buffer, L).metadata()
    // 회전(EXIF) 뒤의 크기로 잽니다 — 세로로 찍은 사진은 저장된 가로세로가 뒤바뀌어 있습니다
    const w = meta.autoOrient?.width ?? meta.width ?? 0, h = meta.autoOrient?.height ?? meta.height ?? 0
    const fit = webFit(w, h)
    const tooHeavy = buffer.length > MAX_BYTES
    // 긴 그림은 용량 목표를 안 씁니다(위 MAX_BYTES 주석). 폭이 넘칠 때만 줄입니다
    // 회전 표시가 있으면 작고 가벼워도 세워서 저장합니다 — 저장된 파일이 어느 프로그램에서나 바로 서 있게.
    // 아이폰 HEIC 를 맥 sips 로 바꾼 JPEG 도 회전 표시를 그대로 달고 옵니다
    const turned = (meta.orientation ?? 1) !== 1
    if (!tiff && !turned && !fit.shrink && (fit.tall || !tooHeavy)) return asIs

    let pipe = sharp(buffer, L).rotate()
    if (fit.shrink) pipe = pipe.resize({ width: fit.width })
    // 화면 캡처(PNG · TIFF)인지 — 무손실이 글자를 지키고 대개 더 작습니다
    const flat = ext === '.png' || tiff
    let out, outExt
    if (fit.tall) {
      // WebP 가 못 담음 — 원래 형식으로. 캡처는 PNG(무손실), 그 밖은 JPEG
      out = flat ? await pipe.png({ compressionLevel: 9 }).toBuffer() : await pipe.jpeg({ quality: 90, mozjpeg: true }).toBuffer()
      outExt = flat ? '.png' : '.jpg'
    } else {
      out = await pipe.clone().webp({ quality: 85 }).toBuffer()
      // 캡처는 무손실도 만들어 작은 쪽. 1080×12000 캡처: 손실 678KB · 무손실 114KB(2026-10-07 실측).
      // 사진(JPEG)은 무손실이 늘 지므로 시간만 들어 안 만듭니다 — 사진은 전과 같은 바이트가 나옵니다
      if (flat) {
        const ll = await pipe.clone().webp({ lossless: true }).toBuffer()
        if (ll.length < out.length) out = ll
      }
      outExt = '.webp'
    }
    // 세운 것은 조금 커져도 씁니다 — 원본을 그대로 두면 다시 누운 채가 됩니다
    if (!tiff && !turned && out.length >= buffer.length) return asIs

    const base = cleanName(filename).replace(/\.[^.]+$/, '')
    return { file: `${base}${outExt}`, buffer: out, shrunk: true, before: buffer.length, after: out.length }
  } catch {
    if (tiff) throw new Error(TIFF_TIP)
    return asIs
  }
}

/** 인박스: 어디서 들어왔든 여기 모이고, 분류는 화면에서 한다.
 *  `_` 로 시작해 스캐너가 무시하므로 사이트에는 안 올라간다.
 *  파일 옆에 `<이름>.json` 이 있으면 캡션·링크로 읽는다. (나중에 인스타 가져오기가 여기에 넣는다) */
async function listInbox() {
  const dir = path.join(ROOT, INBOX)
  await mkdir(dir, { recursive: true })
  const entries = await readdir(dir, { withFileTypes: true })
  const metas = new Map()
  for (const e of entries) {
    if (e.isFile() && e.name.endsWith('.json')) {
      try { metas.set(nfc(e.name.slice(0, -5)), JSON.parse(await readFile(path.join(dir, e.name), 'utf8'))) } catch {}
    }
  }
  const out = []
  for (const e of entries) {
    if (!e.isFile() || e.name.startsWith('.')) continue
    if (!MEDIA_EXT.has(path.extname(e.name).toLowerCase())) continue
    const name = nfc(e.name)
    const meta = metas.get(name) ?? {}
    const st = await stat(path.join(dir, e.name))
    out.push({
      file: name,
      size: st.size,
      caption: meta.caption ?? '',
      permalink: meta.permalink ?? '',
      date: meta.timestamp ?? st.mtime.toISOString().slice(0, 10),
      source: meta.source ?? '수동',
    })
  }
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date)) || a.file.localeCompare(b.file, 'ko', { numeric: true }))
}

const store = {
  listCategories, listProjects, listMedia, readNote, projectPath, listInbox,
  readSite, writeSite, readPage, savePage, deletePage,
  listSitePages, readSitePage, saveSitePage, deleteSitePage, reorderSitePages,

  /** 사이트용 이미지(파비콘·OG·지도 등)는 _site 폴더에 둔다 */
  async addSiteImage(field, filename, buffer) {
    const dir = path.join(ROOT, SITEDIR)
    await mkdir(dir, { recursive: true })
    // 파비콘은 작아야 하므로 그대로 두고, 나머지는 웹용으로 줄인다
    const web = safe(field) === 'favicon' ? { file: cleanName(filename), buffer } : await toWebSize(filename, buffer)
    const ext = path.extname(web.file) || '.png'
    const name = `${safe(field) || 'image'}${ext}`
    for (const old of await readdir(dir).catch(() => [])) {
      if (old.startsWith(`${safe(field)}.`) && old !== name) await unlink(path.join(dir, old)).catch(() => {})
    }
    await writeFile(path.join(dir, name), web.buffer)
    return { path: `${SITEDIR}/${name}`, shrunk: web.shrunk, before: web.before, after: web.after }
  },

  /**
   * 기본 페이지 블록에 넣을 이미지. 어느 프로젝트에도 속하지 않으므로
   * 파비콘·소개 사진과 같은 _site/ 에 둡니다.
   *
   * addSiteImage 와 달리 이름을 고정하지 않고 겹치면 번호를 붙입니다 —
   * 저기는 자리마다 한 장(favicon.png 하나)이지만 여기는 여러 장이 쌓이고,
   * 덮어쓰면 다른 페이지가 쓰던 그림이 말없이 바뀝니다.
   */
  async addSiteMedia(filename, buffer) {
    const dir = path.join(ROOT, SITEDIR)
    await mkdir(dir, { recursive: true })

    // 영상은 addSiteVideo 로 갑니다(본문을 메모리에 다 안 올리려고 경로에서 미리 가릅니다)
    if (VIDEO_EXT.has(path.extname(String(filename ?? '')).toLowerCase())) throw new Error('영상은 이 길로 받지 않습니다')

    const web = await toWebSize(filename, buffer)

    let name = cleanName(web.file), n = 1
    const taken = new Set((await readdir(dir).catch(() => [])).map((x) => nfc(x)))
    const ext = path.extname(name), base = name.slice(0, -ext.length || undefined)
    while (taken.has(nfc(name))) name = `${base}-${n++}${ext}`

    await writeFile(path.join(dir, name), web.buffer)
    // 참조는 프로젝트 이미지와 같은 규칙입니다: @<폴더>/<파일>
    return { file: name, ref: `@${SITEDIR}/${name}`, size: web.buffer.length, shrunk: web.shrunk }
  },

  /**
   * 배경 영상 하나 — 본문(req)을 임시 폴더에 받아 웹용으로 바꾸고, 다 됐을 때만 _site/ 로 옮깁니다.
   * 받지 않을 때는 { error } — 문구는 video.mjs 가 만듭니다
   */
  async addSiteVideo(filename, req) {
    // 안 읽은 본문은 흘려보냅니다 — 그래야 브라우저가 다 보낸 뒤 이 답을 읽습니다
    const refuse = (error) => { req.resume(); return { error } }
    const kind = path.extname(String(filename ?? '')).toLowerCase()
    if (!VIDEO_IN.has(kind)) return refuse(`${kind || '이 파일'} 는 받지 않습니다. mp4 · mov · webm 으로 올려 주세요.`)
    if (videoJob.busy) return refuse('다른 영상을 바꾸는 중입니다. 끝난 뒤 다시 올려 주세요.')
    const declared = Number(req.headers['content-length'] || 0)
    if (declared > VIDEO_IN_MAX) {
      return refuse(`영상이 ${(declared / 1048576).toFixed(1)}MB 입니다. ${VIDEO_IN_MAX / 1048576}MB 를 넘으면 받지 않습니다(자르지 않습니다).`)
    }

    videoJob.busy = true
    const say = (st) => { videoJob.text = stateText(st) }
    say({ stage: 'receive' })
    const work = await mkdtemp(path.join(os.tmpdir(), 'pf-video-'))
    try {
      const src = path.join(work, `in${kind}`)
      let size = 0
      await pipeline(req, new Transform({
        transform(chunk, _e, cb) { size += chunk.length; cb(size > VIDEO_IN_MAX ? new VideoError('too-big', '500MB 를 넘었습니다') : null, chunk) },
      }), createWriteStream(src))

      const r = await prepareVideo({ filename, src, size, workDir: work, onState: say })
      const dir = path.join(ROOT, SITEDIR)
      await mkdir(dir, { recursive: true })
      let name = cleanName(r.name), n = 1
      const taken = new Set((await readdir(dir).catch(() => [])).map((x) => nfc(x)))
      const ext = path.extname(name), stem = name.slice(0, -ext.length || undefined)
      while (taken.has(nfc(name))) name = `${stem}-${n++}${ext}`
      await moveInto(r.out, path.join(dir, name))
      return {
        file: name, ref: `@${SITEDIR}/${name}`, size: r.size, before: r.before,
        converted: r.converted, tonemapped: r.tonemapped, notices: r.notices,
      }
    } catch (e) {
      if (e instanceof VideoError) return { error: e.message }
      throw e
    } finally {
      videoJob.busy = false
      videoJob.text = ''
      await rm(work, { recursive: true, force: true })
    }
  },

  async addToInbox(filename, buffer, meta) {
    const dir = path.join(ROOT, INBOX)
    await mkdir(dir, { recursive: true })
    const web = await toWebSize(filename, buffer)

    let name = web.file, n = 1
    const taken = new Set((await listInbox()).map((x) => x.file))
    const ext = path.extname(name), base = name.slice(0, -ext.length || undefined)
    while (taken.has(name)) name = `${base}-${n++}${ext}`

    await writeFile(path.join(dir, name), web.buffer)
    if (meta && (meta.caption || meta.permalink || meta.source)) {
      await writeFile(path.join(dir, name + '.json'), JSON.stringify(meta, null, 2), 'utf8')
    }
    return { file: name, size: web.buffer.length, shrunk: web.shrunk, before: web.before, after: web.after }
  },

  /** 브라우저에서 이미지를 끌어오면 파일이 아니라 주소만 온다.
   *  서버가 대신 내려받는다 — 로컬이라 CORS 제약이 없다. */
  async fetchToInbox({ url, permalink, caption, source, timestamp }) {
    if (!/^https?:\/\//i.test(url ?? '')) {
      throw new Error('내려받을 수 있는 주소가 아닙니다. 파일을 직접 끌어다 놓아 주세요.')
    }
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'image/*,video/*,*/*' } })
    if (!res.ok) throw new Error(`받지 못했습니다 (${res.status}). 주소가 만료됐을 수 있습니다.`)

    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim()
    const extFromType = Object.entries(MIME).find(([, v]) => v === type)?.[0]
    let name = decodeURIComponent(path.basename(new URL(url).pathname)) || 'image'
    if (!MEDIA_EXT.has(path.extname(name).toLowerCase())) name += extFromType ?? '.jpg'
    if (!MEDIA_EXT.has(path.extname(name).toLowerCase())) throw new Error(`이미지가 아닙니다 (${type || '형식 불명'})`)

    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length) throw new Error('빈 파일입니다')
    return store.addToInbox(name, buf, {
      caption: caption ?? '',
      permalink: permalink ?? '',
      source: source ?? '주소',
      timestamp: /^\d{4}-\d{2}-\d{2}$/.test(timestamp ?? '') ? timestamp : new Date().toISOString().slice(0, 10),
    })
  },

  async setInboxMeta({ file, caption, permalink }) {
    const dir = path.join(ROOT, INBOX)
    const disk = await findEntry(dir, safe(file))
    const side = path.join(dir, disk + '.json')
    let meta = {}
    try { meta = JSON.parse(await readFile(side, 'utf8')) } catch {}
    meta.caption = caption ?? ''
    meta.permalink = permalink ?? ''
    if (!meta.caption && !meta.permalink) { await unlink(side).catch(() => {}) ; return { ok: true } }
    await writeFile(side, JSON.stringify(meta, null, 2), 'utf8')
    return { ok: true }
  },

  async removeFromInbox({ files }) {
    const dir = path.join(ROOT, INBOX)
    for (const f of files ?? []) {
      const disk = await findEntry(dir, safe(f))
      await unlink(path.join(dir, disk)).catch(() => {})
      await unlink(path.join(dir, disk + '.json')).catch(() => {})
    }
    return { ok: true }
  },

  /** 인박스 항목을 프로젝트로 옮기고 캡션을 note.md 에 합친다.
   *  permalink 는 인박스 안에서만 씁니다 — 옮길 때 함께 버려집니다 */
  async moveFromInbox({ files, dir: rel }) {
    const inDir = path.join(ROOT, INBOX)
    const items = await listInbox()
    const note = await readNote(rel)
    const moved = []

    for (const f of files ?? []) {
      const item = items.find((x) => x.file === nfc(f))
      if (!item) continue
      const disk = await findEntry(inDir, item.file)
      const buf = await readFile(path.join(inDir, disk))
      const { file: newName } = await store.addMedia(rel, item.file, buf, true)
      if (item.caption) note.captions[newName] = item.caption
      await unlink(path.join(inDir, disk)).catch(() => {})
      await unlink(path.join(inDir, disk + '.json')).catch(() => {})
      moved.push(newName)
    }
    if (moved.length) await store.saveNote(rel, note)
    return { moved }
  },

  async createCategory({ name }) {
    const n = safe(name)
    if (!n) throw new Error('카테고리 이름이 필요합니다')
    if (n === PAGES_DIR) throw new Error(`'${PAGES_DIR}' 는 예약된 이름입니다`)
    const exists = (await listCategories()).some((c) => c === nfc(n))
    if (exists) throw new Error('이미 있는 카테고리입니다')
    await mkdir(path.join(ROOT, n), { recursive: true })
    return { name: nfc(n) }
  },

  /** 프로젝트가 하나도 없을 때만 지운다 */
  async removeCategory({ name }) {
    const disk = await findEntry(ROOT, safe(name))
    const dir = path.join(ROOT, disk)
    const entries = await readdir(dir, { withFileTypes: true })
    if (entries.some((e) => e.isDirectory())) throw new Error('프로젝트가 남아 있어 지울 수 없습니다')
    for (const e of entries) {
      if (!e.isFile()) continue
      if (e.name.startsWith('.') || /^category\.(md|txt)$/i.test(e.name)) {
        await unlink(path.join(dir, e.name))
      } else throw new Error(`정리되지 않은 파일이 있습니다: ${e.name}`)
    }
    await rmdir(dir)
    return { ok: true }
  },

  async createProject({ category, date, client, title }) {
    const cat = safe(category), t = safe(title)
    if (!cat || !t) throw new Error('카테고리와 제목이 필요합니다')
    const d = normalizeDate(date)
    if (!d) throw new Error('연·월을 읽을 수 없습니다. 2024-02, 2024.2, 2024 처럼 넣어주세요')
    const name = `${d}_${safe(client)}_${t.replace(/\s+/g, ' ')}`
    // 없는 카테고리면 mkdir 이 조용히 만들어 버립니다. 오타로 카테고리가 늘어납니다
    const catDisk = await mustFind(ROOT, cat, '카테고리')
    const dir = path.join(ROOT, catDisk, name)
    await mkdir(dir, { recursive: true })
    return { dir: `${nfc(cat)}/${nfc(name)}` }
  },

  /**
   * 폴더 이름을 다시 짓습니다.
   *
   * 폴더명이 바뀌면 slug 가 따라 바뀌어 이미 보낸 링크가 죽습니다.
   * 그래서 이름을 바꾸기 직전에 지금 주소를 note.md 에 박아둡니다.
   * 주소를 직접 지정해 둔 경우에는 건드리지 않습니다.
   *
   * 다만 날짜를 정정하는 중이라면 잘못된 주소가 굳어버립니다. 그래서
   * 화면이 slug 를 함께 보내면 그쪽을 따릅니다.
   *   값이 있으면   → 그대로 씁니다
   *   빈 문자열이면 → 지웁니다. 자동 고정도 하지 않습니다 (폴더명에서 다시 만들어짐)
   *   키가 없으면   → 예전대로 옛 주소를 박아둡니다
   *
   * `check: true` 면 아무것도 쓰지 않고 「무엇이 될 것인가」만 돌려줍니다.
   * 화면이 주소가 바뀌는 것을 미리 묻기 위한 것입니다 — 연·월을 다듬는 것은
   * 여기(normalizeDate)가 유일한 주인이라, 바뀔 주소를 화면이 혼자 못 셉니다.
   * 검사 순서가 진짜 실행과 같아야 하므로 오류도 같은 자리에서 같이 납니다.
   */
  async renameProject(body) {
    const { dir: rel, category, date, client, title, slug, check } = body ?? {}
    const [oldCat, oldProj] = nfc(rel).split('/')
    const from = await projectPath(rel)
    const hidden = isHidden(oldProj)
    const bare = nfc(oldProj).replace(/^_+/, '')
    const was = parseFolderName(bare)

    const t = safe(title)
    if (!t) throw new Error('제목이 필요합니다')
    const d = normalizeDate(date)
    if (!d) throw new Error('연·월을 읽을 수 없습니다. 2024-02, 2024.2, 2024 처럼 넣어주세요')
    const cat = safe(category) || oldCat

    const note = await readNote(rel)

    const tt = t.replace(/\s+/g, ' ')
    const named = `${d}_${safe(client)}_${tt}`
    const name = (hidden ? '_' : '') + named
    const catDisk = await mustFind(ROOT, cat, '옮겨갈 카테고리')
    const to = path.join(ROOT, catDisk, name)

    // 여기까지가 「쓰기 전」입니다. 검사만 하러 왔으면 여기서 끝냅니다.
    // 주소가 고정돼 있으면 이름을 바꿔도 주소는 안 움직이므로 둘이 같게 나갑니다
    if (check) {
      const pinned = String(note.slug ?? '').trim()
      return {
        check: true,
        oldSlug: pinned || slugify(`${was.date}-${was.title}`),
        newSlug: pinned || slugify(`${d}-${tt}`),
      }
    }

    if (body && 'slug' in body) {
      const want = safe(slug)
      const next = { ...note }
      if (want) next.slug = want; else delete next.slug
      await store.saveNote(rel, next)
    } else if (!note.slug) {
      await store.saveNote(rel, { ...note, slug: slugify(`${was.date}-${was.title}`) })
    }

    if (path.resolve(to) !== path.resolve(from)) {
      const clash = await stat(to).then(() => true).catch(() => false)
      if (clash) throw new Error('같은 이름의 프로젝트가 이미 있습니다')
      // 설명페이지 · 메인 · about 블록 · site.json 이 이 폴더를 가리키던 것도 함께(위 「프로젝트 폴더 경로가 바뀔 때」)
      const newRel = `${nfc(cat)}/${nfc(name)}`
      await moveFolderWithRefs(from, to, await planFolderRetarget(nfc(rel), newRel))
    }
    return { dir: `${nfc(cat)}/${nfc(name)}` }
  },

  /** 게시 / 비게시. 폴더명 앞의 _ 하나로 갈립니다 */
  async setProjectHidden({ dir: rel, hidden }) {
    const [cat, proj] = nfc(rel).split('/')
    const from = await projectPath(rel)
    const bare = nfc(proj).replace(/^_+/, '')
    const name = hidden ? '_' + bare : bare
    if (nfc(proj) === name) return { dir: `${cat}/${name}` }
    const to = path.join(path.dirname(from), name)
    if (!hidden) {
      // 다시 게시 — 겹치면 켜지 않습니다. 같은 이름 폴더 위로 옮기면 그림 든 폴더는 날것의 오류, 빈 폴더는 소리 없이
      // 그 자리를 차지합니다. 게시된 프로젝트와 주소가 같으면 빌드는 성공하고 한쪽 쪽이 안 만들어져 「없다」로만 보였습니다(2026-10-23 실측)
      if (await stat(to).then(() => true).catch(() => false)) {
        throw new Error(`같은 이름의 프로젝트가 이미 있습니다 — ${cat}/${name}\n\n위의 제목 · 연월 · 클라이언트를 바꿔 「저장」한 뒤 다시 게시하세요.`)
      }
      // 주소는 scan 과 같은 규칙(note 의 slug, 없으면 연월-제목) — 그림이 없는 프로젝트는 사이트에 안 나가므로 셈에서 뺌
      const slugOf = async (dir, parsed) => String((await readNote(dir)).slug ?? '').trim() || slugify(`${parsed.date}-${parsed.title}`)
      const mine = await slugOf(rel, parseFolderName(bare))
      for (const c of await listCategories()) {
        for (const pr of await listProjects(c)) {
          if (!pr.count || (await slugOf(pr.dir, pr)) !== mine) continue
          throw new Error(`주소 ${mine} 을(를) 이미 「${pr.title}」(${pr.dir})이 씁니다 — 둘 다 게시하면 한쪽만 사이트에 나갑니다.\n\n`
            + '아래 「사이트 내 주소」 칸을 다른 값으로 바꿔 「저장」한 뒤 다시 게시하세요.')
        }
      }
    }
    await rename(from, to)
    return { dir: `${cat}/${name}` }
  },

  /** 되돌릴 수 없습니다. 화면에서 한 번 확인받고 부릅니다.
   *  딸린 설명페이지도 함께 지웁니다 — 남으면 주인 없는 파일이 매 scan 마다 「project 경로를 못 찾음」 경고를 냄.
   *  폴더를 먼저 지우고(실패하면 아무것도 안 지움) 그다음 설명페이지. 설명페이지를 못 지우면 그 이름을 돌려줌(화면이 알림) */
  async removeProject({ dir: rel }) {
    const dir = await projectPath(rel)
    if (path.resolve(dir) === path.resolve(ROOT)) throw new Error('잘못된 경로입니다')
    const pages = await pagesOf(rel)
    const files = (await listMedia(...nfc(rel).split('/'))).map((m) => m.file)
    await rm(dir, { recursive: true, force: true })
    const left = []
    for (const n of pages) await rm(path.join(ROOT, PAGES_DIR, n), { force: true }).catch(() => left.push(n))
    // 메인 · about 블록 · site.json 이 이 프로젝트 그림을 가리키던 줄도 — 그림 하나 지우기(removeMedia)와 같은 길. 숨기기 전 꼴의 참조도
    for (const form of folderForms(rel)) await retargetRefs(form, new Map(files.map((f) => [f, null]))).catch(() => {})
    return { ok: true, pages: pages.filter((n) => !left.includes(n)), pagesLeft: left }
  },

  async readCategory(rel) {
    const disk = await findEntry(ROOT, safe(rel))
    let raw = ''
    for (const n of ['category.md', 'category.txt']) {
      try { raw = await readFile(path.join(ROOT, disk, n), 'utf8'); break } catch { /* 없으면 다음 */ }
    }
    const { data } = raw ? parseFrontmatterWithMaps(raw) : { data: {} }
    return {
      dir: nfc(rel),
      name: data.name || '',
      description: data.description || '',
    }
  },

  /** category.md 는 이름과 설명만 담습니다. 순서는 site.json 이 정합니다 —
   *  옛 파일에 order 가 남아 있어도 읽지 않고, 저장하면 사라집니다 */
  async saveCategory({ dir: rel, name, description }) {
    const disk = await findEntry(ROOT, safe(rel))
    const file = path.join(ROOT, disk, 'category.md')
    const fm = []
    if (String(name ?? '').trim()) fm.push(`name: ${String(name).trim()}`)
    if (String(description ?? '').trim()) fm.push(`description: ${String(description).trim()}`)
    if (!fm.length) { try { await unlink(file) } catch {} ; return { ok: true } }
    await writeFile(file, `---\n${fm.join('\n')}\n---\n`, 'utf8')
    return { ok: true }
  },

  async addMedia(rel, filename, buffer, alreadyWeb) {
    const dir = await projectPath(rel)
    const existing = await listMedia(...nfc(rel).split('/'))
    const web = alreadyWeb ? { file: cleanName(filename), buffer, shrunk: false } : await toWebSize(filename, buffer)

    let target = numbered(existing.length, web.file)
    let n = 1
    while (existing.some((m) => m.file === target)) target = numbered(existing.length + n++, web.file)
    await writeFile(path.join(dir, target), web.buffer)
    return { file: target, size: web.buffer.length, shrunk: web.shrunk, before: web.before, after: web.after }
  },

  /** 순서대로 다시 번호를 매긴다. 충돌을 피해 임시 이름을 거친다 */
  async reorder(rel, ordered) {
    const dir = await projectPath(rel)
    const tmp = ordered.map((f, i) => ({ from: f, mid: `__tmp${i}__${cleanName(f)}`, to: numbered(i, cleanName(f)) }))
    for (const t of tmp) await rename(path.join(dir, t.from), path.join(dir, t.mid))
    for (const t of tmp) await rename(path.join(dir, t.mid), path.join(dir, t.to))

    const moved = new Map(tmp.filter((t) => t.from !== t.to).map((t) => [t.from, t.to]))
    if (moved.size) await retargetRefs(rel, moved)
    return tmp.map((t) => t.to)
  },

  /** 사이트 노출에서 뺍니다. 설명페이지용으로 올린 이미지의 기본값 */
  async hideMedia(rel, file) {
    const note = await readNote(rel)
    const off = new Set(note.hidden ?? [])
    off.add(nfc(file))
    return store.saveNote(rel, { ...note, hidden: [...off] })
  },

  async removeMedia(rel, file) {
    const dir = await projectPath(rel)
    const gone = safe(file)
    await unlink(path.join(dir, gone))
    // 지운 파일을 참조하던 설명페이지·홈 블록에서도 뺍니다.
    // 이어지는 reorder 가 남은 파일의 번호를 당기므로 그쪽도 따라 고쳐집니다
    await retargetRefs(rel, new Map([[gone, null]]))
    const rest = await listMedia(...nfc(rel).split('/'))
    return store.reorder(rel, rest.map((m) => m.file))
  },

  async saveNote(rel, fields) {
    const dir = await projectPath(rel)
    const text = buildNote({
      ...fields,
      captions: fields.captions ?? {},
      hidden: fields.hidden ?? [],
      mainShow: fields.mainShow ?? [],
    })
    if (!text.trim()) { try { await unlink(path.join(dir, 'note.md')) } catch {} ; return { ok: true } }
    await writeFile(path.join(dir, 'note.md'), text, 'utf8')
    return { ok: true }
  },

  /**
   * 사이트에 올리기 = 스캔 + 이미지 내보내기 + 커밋 + push.
   *
   * 스캔 결과는 data/ 에 둔다. public/ 은 그대로 배포되므로
   * 비공개 프로젝트와 unlisted 페이지가 들어간 통짜 JSON 을 놓으면 안 된다.
   *
   * 앞 두 단계가 어긋나면 커밋까지 가지 않습니다 — 반쪽짜리 사이트를
   * 올리는 것보다 안 올리는 편이 낫습니다.
   */
  /** opts.allowShrink — 「올리기를 멈췄습니다」(프로젝트가 0 이거나 크게 줆) 창에서 「일부러 줄였습니다」를 고른 다시 올리기. 플랫폼 방식만 봅니다 */
  async scan(opts = {}) {
    const REPO = path.dirname(ROOT)
    setProgress(true, '사이트 데이터를 만드는 중…')
    try {
      const r = await buildData(REPO)
      if (r.code !== 0) return r

      // 어느 방식으로 올릴지 — 자격이 있으면 플랫폼, 없고 .git 이 있으면 git(진만 사이트)
      const mode = await publishMode(REPO)
      let publish
      if (mode === 'platform') publish = await publishPlatform(REPO, await platformCredentials(REPO), { allowShrink: opts.allowShrink === true })
      else if (mode === 'git') publish = await publishContent(REPO)
      else publish = { state: 'no-target', message: '이 PC 는 아직 올리기 설정이 안 됐습니다.' + KEEP, log: '', detail: '' }
      return { code: 0, log: r.log + '\n' + publish.log, publish }
    } finally {
      setProgress(false)
    }
  },

  /** 올리는 중의 진행 문구 */
  publishProgress() {
    return getProgress()
  },

  /**
   * 미리보기용 반영 — 스캔과 이미지까지만 하고 멈춥니다.
   *
   * 커밋과 push 를 안 부르는 것은 미리보기가 보는 것이 개발 서버이기
   * 때문입니다. 개발 서버는 data/ 와 public/ 만 읽습니다 — 저장소에 올리는
   * 것과 상관이 없습니다. 보려고 누른 단추가 사이트를 바꾸면 되돌릴 방법이
   * 화면에 없습니다.
   *
   * build-images 는 뺄 수 없습니다. 개발 서버가 그림을 public/img 에서
   * 읽고 그 대응표(assets.json)를 만드는 것이 이 단계라, 새로 넣은 그림은
   * 여기까지 와야 화면에 나옵니다.
   */
  async previewBuild() {
    return buildData(path.dirname(ROOT))
  },

  /**
   * 반영이 필요한가 — content/ 에서 가장 최근에 손댄 시각이
   * data/portfolio.json 보다 나중이면 필요합니다.
   *
   * portfolio.json 이 아예 없으면 필요한 것으로 봅니다. 처음 받은 저장소가
   * 그 상태이고, 그때 반영을 안 하면 빈 사이트가 뜹니다.
   */
  async scanNeeded() {
    const DATA = path.join(path.dirname(ROOT), 'data', 'portfolio.json')
    let out = 0
    try { out = (await stat(DATA)).mtimeMs } catch { return { needed: true } }

    // 인박스는 사이트에 안 올라가므로 세지 않습니다 — 여기 파일을 넣었다고
    // 「반영하세요」가 켜지면 무슨 뜻인지 알 수 없습니다
    let newest = 0
    const walk = async (dir) => {
      let entries = []
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (e.name === '.DS_Store' || e.name === INBOX) continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) { await walk(full); continue }
        try { newest = Math.max(newest, (await stat(full)).mtimeMs) } catch { /* 사라졌으면 넘어감 */ }
      }
    }
    await walk(ROOT)
    return { needed: newest > out }
  },
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

const json = (res, body, code = 200) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => resolve(Buffer.concat(chunks)))
  req.on('error', reject)
})

/* 이 관리 화면 밖에서 온 요청을 거릅니다.
 *
 * 관리 서버에는 인증이 없습니다. 127.0.0.1 로만 열어도 이 PC 의 브라우저에서 연 다른
 * 웹페이지는 닿습니다 — text/plain 은 사전 확인 없이 가고, 아래 POST 는 본문 형식을
 * 안 따지고 JSON 으로 읽으므로 쓰기·지우기·올리기·종료가 그대로 실행됩니다.
 *
 * ① Host — 모든 요청. 이름이 이 PC 의 루프백이 아니면 DNS 리바인딩입니다(남의 도메인을
 *    127.0.0.1 로 돌려 같은 출처가 되는 수법). 읽기도 막아야 하므로 GET 도 봅니다.
 * ② Origin — GET·HEAD 가 아닌 요청. 브라우저는 다른 출처 POST 에 Origin 을 반드시
 *    붙이고 페이지가 이것을 못 뺍니다. 있으면 이 서버의 출처와 같아야 하고, 번호까지
 *    봅니다 — 번호만 다른 localhost 를 브라우저는 same-site 로 보므로 안 보면 이 PC 의
 *    다른 개발 서버 페이지가 부를 수 있습니다. 없으면 통과합니다 — Origin 없이 오는 것은
 *    브라우저가 아닌 이 PC 의 프로그램(실행기 쪽 Node fetch)뿐입니다 */
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
const hostName = (h) => {
  const s = String(h ?? '').trim().toLowerCase()
  return s.startsWith('[') ? s.slice(0, s.indexOf(']') + 1) : s.split(':')[0]
}
function foreign(req) {
  if (!LOOPBACK.includes(hostName(req.headers.host))) return true
  if (req.method === 'GET' || req.method === 'HEAD') return false
  const origin = req.headers.origin
  if (origin === undefined) return false
  // PORT 는 비켜 가기로 바뀌므로 요청 때마다 지금 값과 맞춥니다. 'null' 은 여기서 걸립니다
  return !LOOPBACK.some((h) => origin === `http://${h}:${PORT}`)
}

/* 탭 주인 — 관리 화면이 여러 탭(다른 브라우저 포함)에 떠도 쓰는 것은 마지막에 등록한 탭 하나.
 * 같은 브라우저의 탭끼리는 화면이 BroadcastChannel 로 먼저 정하고(admin-ui.html 「탭 주인」), 서버는 마지막 등록 하나만 기억합니다.
 * 쓰기(POST)의 x-admin-tab 이 주인이 아니면 409 — 다른 브라우저에 남은 옛 탭이 새 탭의 글을 덮어쓰지 않게.
 * 머리가 없는 요청(실행기의 Node fetch · 갱신 전 화면)은 통과. 메모리에만 두므로 다시 시작하면 잊고, 다시 읽힌 탭이 새로 등록합니다 */
let adminOwner = null
// 실행기와의 통로(ipc)가 이 프로세스를 붙잡지 않게 — 끝날 길은 언제나 process.exit 이지만, 통로 때문에 안 끝나는 일이 없도록
process.channel?.unref?.()
const TAB_ID = /^[a-z0-9]{6,32}$/

const server = http.createServer(async (req, res) => {
  if (foreign(req)) return json(res, { error: '이 관리 화면 밖에서 온 요청이라 거절했습니다' }, 403)
  const url = new URL(req.url, `http://localhost:${PORT}`)
  const p = url.pathname
  const q = (k) => url.searchParams.get(k) ?? ''

  if (req.method === 'POST' && p === '/api/claim') {
    const tab = String(JSON.parse((await readBody(req)).toString('utf8') || '{}').tab ?? '')
    if (!TAB_ID.test(tab)) return json(res, { error: '탭 이름이 잘못됐습니다' }, 400)
    adminOwner = tab
    return json(res, { ok: true, owner: adminOwner })
  }
  if (req.method === 'POST' && adminOwner) {
    const tab = req.headers['x-admin-tab']
    if (tab && tab !== adminOwner) {
      req.resume()   // 안 읽은 본문(올리는 파일)은 흘려보냅니다 — 그래야 브라우저가 이 답을 읽습니다
      res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'x-admin-not-owner': '1' })
      return res.end(JSON.stringify({ error: '다른 탭에서 관리 화면을 쓰고 있습니다', notOwner: true }))
    }
  }

  try {
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return createReadStream(UI).pipe(res)
    }

    if (p.startsWith('/site-media/')) {
      const file = nfc(decodeURIComponent(p.slice('/site-media/'.length)))
      const dir = path.join(ROOT, SITEDIR)
      const full = path.join(dir, await findEntry(dir, file))
      await stat(full)
      res.writeHead(200, { 'content-type': MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      return createReadStream(full).pipe(res)
    }

    // 템플릿의 작은 그림. 이름은 목록(listTemplates)에 있는 것만, 파일은 그 템플릿 index.js 의 meta.thumb 하나만
    if (p.startsWith('/template-thumb/')) {
      const name = decodeURIComponent(p.slice('/template-thumb/'.length))
      const t = (await listTemplates()).find((x) => x.name === name && x.thumb)
      if (!t) return json(res, { error: '그림이 없습니다' }, 404)
      const full = path.join(TEMPLATES_DIR, t.name, t.thumb)
      await stat(full)
      const ext = path.extname(full).toLowerCase()
      res.writeHead(200, { 'content-type': ext === '.svg' ? 'image/svg+xml' : (MIME[ext] ?? 'application/octet-stream'), 'cache-control': 'no-store' })
      return createReadStream(full).pipe(res)
    }

    if (p.startsWith('/inbox-media/')) {
      const file = nfc(decodeURIComponent(p.slice('/inbox-media/'.length)))
      const dir = path.join(ROOT, INBOX)
      const full = path.join(dir, await findEntry(dir, file))
      await stat(full)
      res.writeHead(200, { 'content-type': MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      return createReadStream(full).pipe(res)
    }

    if (p.startsWith('/media/')) {
      const rel = nfc(decodeURIComponent(p.slice('/media/'.length)))
      const [cat, proj, file] = rel.split('/')
      const dir = await projectPath(`${cat}/${proj}`)
      const full = path.join(dir, await findEntry(dir, file))
      await stat(full)
      res.writeHead(200, { 'content-type': MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      return createReadStream(full).pipe(res)
    }

    if (req.method === 'GET' && p === '/api/publish-progress') return json(res, store.publishProgress())
    // 올리기 방식 · 사이트 · 주소 · 이 PC 이름. 열쇠는 안 실음
    if (req.method === 'GET' && p === '/api/publish-mode') return json(res, await platformStatus(path.dirname(ROOT)))
    // 사이드바 경고 — 사이트 글이 든 커밋 중 아직 GitHub 에 안 나간 것(git 방식만)
    if (req.method === 'GET' && p === '/api/publish-held') return json(res, await heldContent(path.dirname(ROOT)))

    if (req.method === 'GET' && p === '/api/scan-needed') {
      return json(res, await store.scanNeeded().catch(() => ({ needed: false })))
    }

    if (req.method === 'GET' && p === '/api/tree') {
      // 순서와 노출의 주인은 site.json 입니다. 사이드바가 그 순서대로 보여야
      // 끌어서 바꾼 것이 어디에 저장됐는지 눈으로 확인됩니다
      const site = await readSite()
      const rank = new Map(site.categories.map((c, i) => [nfc(c.dir), i]))
      const shown = new Map(site.categories.map((c) => [nfc(c.dir), c.visible !== false]))

      const cats = await listCategories()
      const tree = []
      for (const c of cats) {
        // name 은 폴더명입니다 — 카테고리를 가리키는 열쇠라 바꾸면 안 됩니다.
        // 화면에 쓸 이름은 category.md 의 name 이고, 없으면 폴더명입니다
        const meta = await store.readCategory(c).catch(() => ({}))
        tree.push({
          name: c,
          display: meta.name || c,
          visible: shown.get(c) !== false,
          projects: await listProjects(c, { hidden: true }),
        })
      }
      tree.sort((a, b) => (rank.get(a.name) ?? Infinity) - (rank.get(b.name) ?? Infinity))
      return json(res, { root: ROOT, tree })
    }

    if (req.method === 'GET' && p === '/api/project') {
      const rel = q('dir')
      const [cat, proj] = nfc(rel).split('/')
      return json(res, {
        dir: rel,
        ...parseFolderName(proj),
        media: await listMedia(cat, proj),
        // 이 프로젝트 그림을 가리키는 곳(설명페이지 · 메인 · about · site.json) — 사진 지우기 확인창의 「n곳에서도 빠집니다」.
        // 이 키가 없으면 옛 관리 서버(「다시 시작」 전)라 화면이 그 줄을 안 적음
        refs: await refsInto(rel),
        // 상세 설명(이 프로젝트에 딸린 설명페이지) — 프로젝트 편집기가 함께 그림. 이 키가 없으면 옛 서버라 화면이 그 자리를 잠금
        page: await readPage(rel),
        note: await readNote(rel),
      })
    }

    if (req.method === 'GET' && p === '/api/status') {
      return json(res, {
        version: VERSION, root: ROOT, node: process.version,
        supervised: process.env.PF_SUPERVISED === '1',
        dev: await isDevMachine(),
        runnerNotice: await readRunnerNotice(),
        resize: Boolean(sharp), maxPx: MAX_PX, maxKB: Math.round(MAX_BYTES / 1024),
        // 영상 — 화면이 큰 파일을 보내기 전에 막는 데 씁니다. 도구를 받았으면 「영상 도구」 안내를 보입니다
        videoInMb: VIDEO_IN_MAX / 1048576, videoTool: Boolean(await ffmpegReady()),
        // 늘 배열 — 화면은 이 칸이 아예 없으면 이것보다 옛 서버로 봅니다
        codeChanged: await codeChanged(),
        // 지금 주인인 탭(없으면 null — 다시 시작 직후). 화면이 창으로 돌아올 때 견줍니다
        owner: adminOwner,
      })
    }
    if (req.method === 'GET' && p === '/api/video-progress') return json(res, videoJob)
    // 받아 둔 ffmpeg 의 출처 · 라이선스(GPL-3.0). 받은 폴더의 파일을 그대로 보입니다
    if (req.method === 'GET' && p === '/api/video-tool-notice') {
      const text = await ffmpegNotice()
      res.writeHead(text ? 200 : 404, { 'content-type': 'text/plain; charset=utf-8' })
      return res.end(text ?? '영상 도구를 아직 받지 않았습니다.')
    }

    if (req.method === 'POST' && p === '/api/restart') {
      if (process.env.PF_SUPERVISED !== '1') {
        return json(res, { error: '「포트폴리오 관리」로 시작해야 다시 시작할 수 있습니다.' }, 400)
      }
      json(res, { ok: true })
      // 응답이 브라우저에 닿을 시간을 준 뒤 정리
      setTimeout(() => shutdown(RESTART_CODE, '다시 시작합니다…'), 300)
      return
    }

    if (req.method === 'POST' && p === '/api/stop') {
      json(res, { ok: true })
      setTimeout(() => shutdown(0, '브라우저에서 종료를 요청했습니다.'), 300)
      return
    }

    if (req.method === 'GET' && p === '/api/all-media') {
      const groups = []
      for (const c of await listCategories()) {
        for (const pr of await listProjects(c)) {
          const ms = await listMedia(...pr.dir.split('/'))
          if (ms.length) groups.push({ project: pr.dir, title: pr.title, category: c, images: ms.map((m) => `@${pr.dir}/${m.file}`) })
        }
      }
      return json(res, { groups })
    }

    if (req.method === 'GET' && p === '/api/category') return json(res, await store.readCategory(q('dir')))
    if (req.method === 'GET' && p === '/api/site') return json(res, await store.readSite())
    if (req.method === 'GET' && p === '/api/update') return json(res, await checkUpdate())

    // 도구를 만드는 컴퓨터에서만. 화면이 버튼을 숨기는 것과 별개로 여기서도 막습니다
    if (req.method === 'GET' && p === '/api/export-plan') {
      if (!(await isDevMachine())) return json(res, { error: '개발 컴퓨터에서만 씁니다.' })
      return json(res, await exportPlan())
    }
    // 개발 서버와 배포 주소를 함께 내줍니다. 관리 화면이 어느 화면에 있든
    // 한 번의 호출로 「사이트 보기」를 결정할 수 있게 하기 위한 것입니다
    if (req.method === 'GET' && p === '/api/site-url') {
      const site = await store.readSite().catch(() => ({}))
      return json(res, { url: await findRunningSite(), deployUrl: site.deployUrl ?? '' })
    }
    if (req.method === 'GET' && p === '/api/site-pages') return json(res, { pages: await store.listSitePages() })
    // 고를 수 있는 템플릿 — src/templates/ 의 폴더가 주인이라 화면은 여기서 받아 그리기만 합니다
    // 카카오톡 채널 주소 칸 아래의 한 줄 — 단추가 어디로 가는지(못 읽으면 빈 값). 판단은 scan 의 것을 그대로
    if (req.method === 'GET' && p === '/api/kakao-chat') return json(res, { url: kakaoChatUrl(q('v') ?? '') })
    if (req.method === 'GET' && p === '/api/templates') return json(res, { templates: await listTemplates(), fallback: DEFAULT_TEMPLATE })
    if (req.method === 'GET' && p === '/api/site-page') return json(res, await store.readSitePage(q('slug')))
    if (req.method === 'GET' && p === '/api/page') return json(res, await store.readPage(q('project')))

    if (req.method === 'POST' && p === '/api/site-upload') {
      const buf = await readBody(req)
      return json(res, await store.addSiteImage(q('field'), q('name'), buf))
    }

    if (req.method === 'GET' && p === '/api/inbox') return json(res, { items: await store.listInbox() })

    if (req.method === 'POST' && p === '/api/inbox-upload') {
      const buf = await readBody(req)
      return json(res, await store.addToInbox(q('name'), buf))
    }

    if (req.method === 'POST' && p === '/api/site-media-upload') {
      if (VIDEO_EXT.has(path.extname(q('name') ?? '').toLowerCase())) return json(res, await store.addSiteVideo(q('name'), req))
      const buf = await readBody(req)
      return json(res, await store.addSiteMedia(q('name'), buf))
    }

    if (req.method === 'POST' && p === '/api/upload') {
      const buf = await readBody(req)
      const r = await store.addMedia(q('dir'), q('name'), buf)
      // 설명페이지에서 올린 이미지는 하단 목록에 안 나오게 노출을 꺼둡니다
      if (q('hide') === '1' && r.file) await store.hideMedia(q('dir'), r.file)
      return json(res, { ...r, hidden: q('hide') === '1' })
    }

    if (req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      if (p === '/api/project') return json(res, await store.createProject(body))
      if (p === '/api/category') return json(res, await store.createCategory(body))
      if (p === '/api/category-remove') return json(res, await store.removeCategory(body))
      if (p === '/api/inbox-move') return json(res, await store.moveFromInbox(body))
      if (p === '/api/inbox-remove') return json(res, await store.removeFromInbox(body))
      if (p === '/api/inbox-fetch') return json(res, await store.fetchToInbox(body))
      if (p === '/api/inbox-meta') return json(res, await store.setInboxMeta(body))
      if (p === '/api/site') return json(res, await store.writeSite(body))
      if (p === '/api/update-apply') {
        try {
          const r = await applyUpdate()
          setTimeout(() => process.exit(98), 300)   // 실행기가 다시 띄웁니다
          return json(res, r)
        } catch (e) { return json(res, { error: String(e.message ?? e) }) }
      }
      if (p === '/api/update-rollback') {
        try {
          const r = await rollbackUpdate()
          setTimeout(() => process.exit(98), 300)
          return json(res, r)
        } catch (e) { return json(res, { error: String(e.message ?? e) }) }
      }
      // 사용자가 안내를 닫았습니다. 표시를 지우는 곳은 여기 하나뿐입니다
      if (p === '/api/runner-notice-seen') {
        await unlink(RUNNER_MARK()).catch(() => {})
        return json(res, { ok: true })
      }
      if (p === '/api/export-apply') {
        if (!(await isDevMachine())) return json(res, { error: '개발 컴퓨터에서만 씁니다.' })
        return json(res, await exportApply(body ?? {}))
      }
      if (p === '/api/site-page') return json(res, await store.saveSitePage(body))
      if (p === '/api/site-page-remove') return json(res, await store.deleteSitePage(body.slug))
      if (p === '/api/site-page-order') return json(res, await store.reorderSitePages(body))
      if (p === '/api/page') return json(res, await store.savePage(body))
      if (p === '/api/page-remove') return json(res, await store.deletePage(body.project))
      if (p === '/api/reorder') return json(res, { files: await store.reorder(body.dir, body.files) })
      if (p === '/api/remove') return json(res, { files: await store.removeMedia(body.dir, body.file) })
      if (p === '/api/note') return json(res, await store.saveNote(body.dir, body.fields))
      if (p === '/api/project-rename') return json(res, await store.renameProject(body))
      if (p === '/api/project-hidden') return json(res, await store.setProjectHidden(body))
      if (p === '/api/project-remove') return json(res, await store.removeProject(body))
      if (p === '/api/category-save') return json(res, await store.saveCategory(body))
      if (p === '/api/scan') return json(res, await store.scan({ allowShrink: body.allowShrink === true }))
      // 「확인했습니다 — 함께 올리기」. 화면이 보여 준 HEAD · 코드 커밋 목록이 지금과 같을 때만 push
      if (p === '/api/publish-push') return json(res, { publish: await publishHeld(path.dirname(ROOT), body) })
      // 설치 코드 → 열쇠 → 자격 파일. 화면에는 사이트와 주소만 돌아간다
      if (p === '/api/redeem') {
        // 연결 뒤 「지금 올리기」를 보일지 — 이 PC 에 올릴 프로젝트가 있을 때만(빈 새 설치에서 누르기 쉬운 자리였음). 수는 마지막 scan 의 것
        const r = await redeemCode(path.dirname(ROOT), body.code, body.label)
        if (r.ok) {
          let projects = 0
          try { projects = (JSON.parse(await readFile(path.join(path.dirname(ROOT), 'data', 'portfolio.json'), 'utf8')).projects ?? []).length } catch { /* 없으면 0 */ }
          r.projects = projects
        }
        return json(res, r)
      }
      // 미리보기용 — 스캔·이미지까지만. 커밋·push 는 안 합니다
      if (p === '/api/preview-build') return json(res, await store.previewBuild())
    }

    json(res, { error: 'not found' }, 404)
  } catch (e) {
    console.error(`[오류] ${req.method} ${p} —`, e?.message ?? e)
    json(res, { error: String(e.message ?? e) }, 500)
  }
})

/* ------------------------------------------------------------------ */
/* 기동·종료                                                           */
/* ------------------------------------------------------------------ */

/** 브라우저가 붙잡고 있는 연결까지 끊어야 포트가 바로 풀린다 */
const sockets = new Set()
server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })

function shutdown(code, message) {
  console.log(`\n${message}`)
  server.close(() => process.exit(code))
  for (const s of sockets) s.destroy()
  setTimeout(() => process.exit(code), 2000).unref()   // 그래도 안 닫히면 강제
}

let tries = 0
let moved = 0
/* 이 PC 안에서만 받습니다. 주소를 안 적으면 모든 네트워크에 열려, 같은 와이파이의
 * 다른 기기가 인증 없는 관리 서버(쓰기·올리기·종료)를 부를 수 있고 윈도우는 방화벽
 * 창을 띄웁니다. astro.config.mjs 의 server.host 와 같은 주소여야 합니다 — 주소
 * 체계가 다르면(127.0.0.1 ↔ ::1) 같은 번호를 서로 못 봐서 아래 비켜 가기가 안 듣습니다.
 * 비켜 가기도 이 start() 를 다시 부르므로 여기 한 곳이면 됩니다 */
const HOST = '127.0.0.1'
function start() {
  server.listen(PORT, HOST)
}

/** 브라우저로 엽니다. 못 열면 기록에 한 줄 — 창이 없는 윈도우에서는 아무도 못 봅니다 */
function openBrowser(url) {
  if (process.env.NO_OPEN) return
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open'
  try {
    const child = spawn(cmd, [url], { stdio: 'ignore', shell: process.platform === 'win32' })
    child.on('error', () => console.log('브라우저를 직접 열어주세요.'))
    child.unref()
  } catch {
    console.log('브라우저를 직접 열어주세요.')
  }
}

/* ── 맥 — 이미 열린 관리 화면 탭을 앞으로 ─────────────────────────────
 * 아이콘을 다시 누르면 새 탭을 열지 않고, 떠 있는 브라우저에서 이 포트의 관리 화면 탭을 찾아
 * 그 탭을 고르고 창을 앞으로 냅니다. 못 하면(허락 거절 · 시간 초과 · 못 찾음 · 탭을 못 보는 브라우저)
 * 지금처럼 새 탭. 윈도우에는 브라우저 바깥에서 탭을 고르는 길이 없어 늘 새 탭입니다.
 *
 * - 브라우저를 다루는 첫 요청에 macOS 가 「자동화」 허락을 브라우저마다 한 번 묻습니다. 묻는 것은
 *   「포트폴리오 관리」 앱입니다 — 앱이 띄운 node 가 부르는 osascript 라도 앱의 허락으로 셉니다(2026-10-07 실측)
 * - **안 떠 있는 브라우저는 건드리지 않습니다** — 무엇이 떠 있는지는 Apple Event 가 아닌 NSWorkspace 로 봄
 *   (허락을 안 묻고 브라우저를 띄우지도 않음)
 * - 어느 탭인지는 여기(JS)서 고릅니다 — 브라우저에게는 「탭 주소를 달라」 · 「이 탭을 골라라」 둘만 시킴
 * - osascript · open 은 이름으로 부릅니다(경로를 박지 않음) — 시험이 PATH 로 가짜를 끼워 브라우저 없이 잽니다
 */
const CHROMIUM_IDS = ['com.google.chrome', 'com.microsoft.edgemac', 'com.naver.whale', 'com.brave.browser', 'org.chromium.chromium', 'com.vivaldi.vivaldi']
const SAFARI_ID = 'com.apple.safari'
const FOCUS_TIMEOUT = 5   // 초 — 요청마다. 허락 물음에 답이 없으면 기다리다 새 탭으로

function osa(args, ms) {
  return new Promise((resolve) => {
    let out = '', err = ''
    const p = spawn('osascript', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => { p.kill('SIGKILL'); resolve({ code: 124, out, err: err + ' (시간 초과)' }) }, ms)
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d))
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: 127, out, err: e.message }) })
    p.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out: out.trim(), err: err.trim() }) })
  })
}

/** 기본 브라우저와 떠 있는 브라우저(번들 ID, 소문자). NSWorkspace 로 봄 — Apple Event 가 아님 */
async function browsersNow() {
  const r = await osa(['-l', 'JavaScript', '-e', `ObjC.import('AppKit')
const ws = $.NSWorkspace.sharedWorkspace
const app = ws.URLForApplicationToOpenURL($.NSURL.URLWithString('https://example.com'))
const def = app && !app.isNil() ? ObjC.unwrap($.NSBundle.bundleWithURL(app).bundleIdentifier) : ''
const running = []
const list = ws.runningApplications
for (let i = 0; i < list.count; i++) { const id = ObjC.unwrap(list.objectAtIndex(i).bundleIdentifier); if (id) running.push(id) }
JSON.stringify({ def, running })`], 5000)
  try {
    const j = JSON.parse(r.out)
    return { def: String(j.def || '').toLowerCase(), running: (j.running || []).map((x) => String(x).toLowerCase()) }
  } catch { return null }
}

/**
 * 브라우저의 창 · 탭 주소. 「W<탭 문자>지금 탭 번호」 다음 줄부터 「T<탭 문자>주소」. 창은 앞에서부터.
 *
 * 탭을 하나씩 번호로 읽습니다. `repeat with u in (URL of tabs …)` 는 주소 글자가 아니라 「item 1 of URL of
 * every tab …」 같은 참조를 돌려줘 `as text` 에서 실패합니다(-1700, 2026-10-07 진만 크롬 실측). 주소가 없는
 * 탭(missing value)도 있어 try 로 감싸고, 못 읽은 탭은 빈 줄로 남겨 탭 번호가 어긋나지 않게 합니다.
 * 구분 글자는 `character id 9` — 브라우저 안에서 `tab` 은 그 브라우저의 「탭」 객체라 탭 문자가 아닙니다.
 * 가짜 osascript 시험은 이것을 못 잡습니다(CLAUDE.md 「함정」)
 */
const LIST_SCRIPT = (id) => {
  const safari = id === SAFARI_ID
  return `with timeout of ${FOCUS_TIMEOUT} seconds
set TB to character id 9
set LF to character id 10
tell application id "${id}"
set out to ""
repeat with w from 1 to count of windows
set act to 0
try
set act to (${safari ? 'index of current tab of window w' : 'active tab index of window w'})
end try
set out to out & "W" & TB & act & LF
repeat with i from 1 to count of tabs of window w
set u to ""
try
set v to URL of tab i of window w
if v is not missing value then set u to v as text
end try
set out to out & "T" & TB & u & LF
end repeat
end repeat
return out
end tell
end timeout`
}
const SELECT_SCRIPT = (id, w, i) => `with timeout of ${FOCUS_TIMEOUT} seconds
tell application id "${id}"
${id === SAFARI_ID ? `set current tab of window ${w} to tab ${i} of window ${w}` : `set active tab index of window ${w} to ${i}`}
set index of window ${w} to 1
activate
end tell
end timeout`

/** 창 · 탭 목록에서 이 포트의 살아 있는 관리 화면 탭. 앞 창부터 — 그 창의 지금 탭이면 그것, 아니면 그 창의 마지막 것 */
function pickAdminTab(text, port) {
  const windows = []
  for (const line of String(text).split(/\r?\n/)) {
    const [k, v] = [line.slice(0, 1), line.slice(2)]
    if (k === 'W') windows.push({ active: Number(v), tabs: [] })
    else if (k === 'T' && windows.length) windows.at(-1).tabs.push(v)
  }
  const mine = (u) => {
    try {
      const x = new URL(u)
      // 「종료했습니다」 화면(?stopped)과 다른 탭에 자리를 넘긴 화면(?moved)은 죽은 탭 — 고르지 않음
      return x.protocol === 'http:' && LOOPBACK.includes(x.hostname === '::1' ? '[::1]' : x.hostname)
        && x.port === String(port) && !x.searchParams.has('stopped') && !x.searchParams.has('moved')
    } catch { return false }
  }
  for (let w = 0; w < windows.length; w++) {
    const hits = windows[w].tabs.map((u, i) => (mine(u) ? i + 1 : 0)).filter(Boolean)
    if (!hits.length) continue
    return { w: w + 1, i: hits.includes(windows[w].active) ? windows[w].active : hits.at(-1) }
  }
  return null
}

/** 맥: 이미 열린 관리 화면 탭을 앞으로. 됐으면 true. 무엇을 했는지 기록에 한 줄 */
async function focusAdminTab(port) {
  if (process.platform !== 'darwin') return false
  const b = await browsersNow()
  if (!b) { console.log('브라우저 목록을 못 읽어 새 탭으로 엽니다.'); return false }
  const known = [SAFARI_ID, ...CHROMIUM_IDS]
  const order = [...new Set([b.def, ...known])].filter((id) => known.includes(id) && b.running.includes(id))
  if (!order.length) { console.log(`탭을 볼 수 있는 브라우저가 안 떠 있어 새 탭으로 엽니다(기본 브라우저 ${b.def || '모름'}).`); return false }
  for (const id of order) {
    const list = await osa(['-e', LIST_SCRIPT(id)], (FOCUS_TIMEOUT + 2) * 1000)
    if (list.code !== 0) {
      const why = /-1743/.test(list.err) ? '자동화 허락이 없음' : /-1712|시간 초과/.test(list.err) ? '답이 없음(시간 초과)' : list.err.split('\n')[0]
      console.log(`${id} — 탭을 못 봄: ${why}`)
      continue
    }
    const hit = pickAdminTab(list.out, port)
    if (!hit) continue
    const sel = await osa(['-e', SELECT_SCRIPT(id, hit.w, hit.i)], (FOCUS_TIMEOUT + 2) * 1000)
    if (sel.code === 0) { console.log(`${id} 의 창 ${hit.w} · 탭 ${hit.i} 을 앞으로 꺼냈습니다.`); return true }
    console.log(`${id} — 탭을 고르지 못함: ${sel.err.split('\n')[0]}`)
  }
  console.log('열린 관리 화면 탭을 못 찾아 새 탭으로 엽니다.')
  return false
}

/* 같은 폴더인가. 윈도우는 대소문자를 안 가리고, 맥의 파일 이름은 NFD 로 올 수 있습니다
 * (platform-publish.mjs 의 installKey 와 같은 규칙) */
const rootKey = (p) => {
  const k = path.resolve(String(p)).normalize('NFC')
  return process.platform === 'win32' ? k.toLowerCase() : k
}

/**
 * 그 번호에 이미 같은 콘텐츠 폴더의 관리 화면이 떠 있는가.
 *
 * 윈도우 실행기는 창이 없어서, 떠 있는 줄 모르고 또 누르는 일이 흔합니다.
 * 그때 옆 번호로 두 벌째를 띄우면 같은 content/ 를 두 서버가 함께 씁니다.
 * /api/status 가 root 를 돌려주므로 그것으로 가립니다. 차 있다는 것은 이미 듣고
 * 있다는 뜻이라 살아 있으면 답합니다 — 방금 꺼져 자리만 남은 것은 답하지 않습니다.
 */
async function sameAdminAt(port) {
  try {
    const r = await fetch(`http://${HOST}:${port}/api/status`, { signal: AbortSignal.timeout(1500) })
    const j = await r.json()
    return typeof j?.root === 'string' && rootKey(j.root) === rootKey(ROOT)
  } catch { return false }
}

/**
 * 자리가 차 있을 때.
 *
 * 같은 폴더의 관리 화면이면 새로 띄우지 않고 그 화면을 열고 코드 0 으로 끝납니다.
 * 실행기는 0 을 「깨끗이 멈춤」으로 읽고 미리보기 준비도 거둡니다.
 *
 * 아니면 처음 몇 번은 기다립니다 — 방금 껐다 켠 것이면 곧 정리되고,
 * 그때 번호가 바뀌면 브라우저 북마크가 매번 어긋납니다.
 * 그래도 안 비면 다른 번호로 옮깁니다. Astro 개발 서버가 4321 을
 * 쓰고 있어도 관리 화면이 뜨게 하기 위한 것입니다.
 */
server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE') {
    tries += 1
    if (tries === 1) {
      if (await sameAdminAt(PORT)) {
        const url = `http://localhost:${PORT}`
        console.log(`이미 ${url} 에서 같은 폴더의 관리 화면이 돌고 있습니다. 그 화면을 엽니다.`)
        // 맥은 열린 탭을 먼저 찾아 앞으로. 못 하면(그리고 윈도우는) 새 탭
        if (process.env.NO_OPEN || !(await focusAdminTab(PORT))) openBrowser(url)
        // 브라우저를 여는 자식이 떨어져 나갈 틈을 줍니다
        return setTimeout(() => process.exit(0), 300)
      }
      console.log(`포트 ${PORT} 이 차 있습니다. 잠깐 기다립니다…`)
    }
    if (tries <= 8) return setTimeout(start, 300)

    if (moved < 12) {
      moved += 1
      PORT = WANT_PORT + moved
      tries = 0
      console.log(`포트 ${PORT} 로 옮깁니다.`)
      return setTimeout(start, 60)
    }

    console.error(`\n${WANT_PORT}~${PORT} 을 모두 쓸 수 없습니다.`)
    if (process.platform === 'win32') {
      // 윈도우 실행기는 창이 없습니다. 이 기록을 보는 사람은 터미널을 안 씁니다
      console.error('다른 프로그램이 이 번호들을 쓰고 있습니다. 컴퓨터를 다시 시작한 뒤 다시 실행해 주세요.')
      console.error(`어느 프로그램인지 보려면 PowerShell 에서:  Get-NetTCPConnection -LocalPort ${WANT_PORT} | Select-Object OwningProcess\n`)
    } else {
      console.error('다른 터미널 창에서 서버가 돌고 있는지 확인해 주세요.')
      console.error(`강제로 정리하려면:  lsof -ti:${WANT_PORT} | xargs kill\n`)
    }
    return process.exit(1)
  }
  console.error(e)
  process.exit(1)
})

server.on('listening', () => {
  const url = `http://localhost:${PORT}`
  /* 실행기에게 「자리를 잡았다」고 한 번 알립니다 — 실행기는 이것을 받은 뒤에야 미리보기를 준비합니다.
   * 「이미 떠 있음」으로 물러나는 실행(빠르게 두 번 누름)은 여기까지 안 오므로 미리보기를 안 건드리고 0 으로 끝납니다.
   * 실행기 없이 띄웠으면 통로가 없어 아무것도 안 함 */
  try { process.send?.({ listening: PORT }) } catch { /* 실행기가 먼저 끝남 */ }
  if (tries) console.log('포트가 정리됐습니다.')
  console.log(`\n포트폴리오 관리  ${url}   v${VERSION}`)
  // 여기까지 왔으면 잘 뜬 것. 검증 안 된 갱신 표시를 지웁니다
  // (실행기 안내는 서버가 열리기 전에 이미 읽어 두었습니다)
  setTimeout(() => { confirmUpdate().catch(() => {}) }, 15000)
  console.log(`콘텐츠 폴더      ${ROOT}`)
  console.log(`멈추려면 Ctrl+C\n`)
  tries = 0

  // 다시 시작(98·99)이면 화면이 스스로 다시 붙으므로 새 탭을 열지 않습니다
  if (process.env.PF_REOPEN === '0') return
  openBrowser(url)
})

process.on('SIGINT', () => shutdown(0, '서버를 멈춥니다…'))
process.on('SIGTERM', () => shutdown(0, '서버를 멈춥니다…'))

start()
