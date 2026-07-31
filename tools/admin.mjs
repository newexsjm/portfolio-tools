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
import { readdir, readFile, writeFile, mkdir, rename, unlink, rmdir, rm, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  parseFrontmatterWithMaps, splitSections, fieldFromSections,
  parseFolderName, normalizeDate, slugify, nfc, findEntry, isHidden, IMAGE_EXT, VIDEO_EXT, PAGES_DIR,
  parseBlocks, serializeBlocks,
} from './scan.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(process.argv[2] ?? './content')
const WANT_PORT = Number(process.env.PORT ?? 4321)
let PORT = WANT_PORT   // 자리가 차 있으면 옆 번호로 옮깁니다
const UI = path.join(HERE, 'admin-ui.html')
const VERSION = '2.8.0'

/** 실행기(.command)가 종료코드 99를 보면 다시 띄운다 */
const RESTART_CODE = 99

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

async function listProjects(category) {
  const dir = path.join(ROOT, await findEntry(ROOT, category))
  const out = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || isHidden(e.name)) continue
    const parsed = parseFolderName(nfc(e.name))
    const media = await listMedia(category, nfc(e.name))
    out.push({
      dir: `${nfc(category)}/${nfc(e.name)}`,
      name: nfc(e.name),
      ...parsed,
      count: media.length,
      cover: media[0]?.file ?? null,
    })
  }
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date)))
}

async function projectPath(rel) {
  const [cat, proj] = nfc(rel).split('/')
  const catDisk = await findEntry(ROOT, cat)
  const projDisk = await findEntry(path.join(ROOT, catDisk), proj)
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
  const { lead, sections } = splitSections(body)
  const pick = (k) => {
    const v = data[k]
    if (typeof v === 'string' && v.trim()) return v
    return fieldFromSections(sections, k)
  }
  return {
    summary: data.summary || lead || '',
    problem: pick('problem'), role: pick('role'),
    decisions: pick('decisions'), result: pick('result'),
    tech: Array.isArray(data.tech) ? data.tech : (data.tech ? [data.tech] : []),
    tags: Array.isArray(data.tags) ? data.tags : (data.tags ? [data.tags] : []),
    instagram: Array.isArray(data.instagram) ? data.instagram : [],
    captions: (data.captions && typeof data.captions === 'object' && !Array.isArray(data.captions)) ? data.captions : {},
    featured: data.featured === true,
    slug: data.slug || '',
    // 사이트에서 뺄 이미지 목록. 없으면 전부 노출이 기본입니다
    hidden: Array.isArray(data.hidden) ? data.hidden.map(String) : [],
  }
}

function buildNote(f) {
  const fm = []
  if (f.slug) fm.push(`slug: ${f.slug}`)
  if (f.featured) fm.push('featured: true')
  if (f.tech?.length) fm.push(`tech: [${f.tech.join(', ')}]`)
  if (f.tags?.length) fm.push(`tags: [${f.tags.join(', ')}]`)
  const caps = Object.entries(f.captions ?? {}).filter(([, v]) => String(v).trim())
  if (caps.length) {
    fm.push('captions:')
    for (const [k, v] of caps) fm.push(`  ${k}: ${v}`)
  }
  if (f.instagram?.length) {
    fm.push('instagram:')
    for (const u of f.instagram) fm.push(`  - ${u}`)
  }
  if (f.hidden?.length) {
    fm.push('hidden:')
    for (const n of f.hidden) fm.push(`  - ${n}`)
  }

  const parts = []
  if (fm.length) parts.push(`---\n${fm.join('\n')}\n---\n`)
  if (f.summary?.trim()) parts.push(f.summary.trim() + '\n')
  for (const [key, title] of [['problem', '문제'], ['role', '역할'], ['decisions', '결정과 이유'], ['result', '결과']]) {
    if (f[key]?.trim()) parts.push(`## ${title}\n\n${f[key].trim()}\n`)
  }
  return parts.join('\n')
}

const INBOX = '_inbox'
const SITEDIR = '_site'
const SITEFILE = 'site.json'

const SITE_DEFAULT = () => ({
  title: '', description: '', favicon: '', ogImage: '',
  // 배포된 사이트 주소. 개발 서버가 없을 때 「사이트 보기」가 여기를 엽니다.
  // 설치본마다 다르므로 기본값은 비워 둡니다 — 처음 저장할 때 생깁니다
  deployUrl: '',
  home: { cover: '', headline: '', intro: '' },
  about: { text: '', image: '' },
  contact: { email: '', phone: '', kakao: '' },
  address: { text: '', mapImage: '' },
  categories: [],
})

async function readSite() {
  let data = {}
  try { data = JSON.parse(await readFile(path.join(ROOT, SITEFILE), 'utf8')) } catch {}
  const site = { ...SITE_DEFAULT(), ...data }
  for (const k of ['home', 'about', 'contact', 'address']) site[k] = { ...SITE_DEFAULT()[k], ...(data[k] ?? {}) }

  // 폴더가 진실. site.json 은 순서와 표시 여부만 담당한다
  const dirs = await listCategories()
  const known = new Map((site.categories ?? []).map((c) => [nfc(c.dir), c]))
  site.categories = [
    ...(site.categories ?? []).filter((c) => dirs.includes(nfc(c.dir)))
      .map((c) => ({ dir: nfc(c.dir), label: c.label ?? nfc(c.dir), visible: c.visible !== false })),
    ...dirs.filter((d) => !known.has(d)).map((d) => ({ dir: d, label: d, visible: true })),
  ]
  return site
}

async function writeSite(patch) {
  const cur = await readSite()
  const next = { ...cur, ...patch }
  for (const k of ['home', 'about', 'contact', 'address']) next[k] = { ...cur[k], ...(patch[k] ?? {}) }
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

async function fetchManifest() {
  const r = await fetch(new URL('manifest.json', REPO), { signal: AbortSignal.timeout(8000) })
  if (!r.ok) throw new Error(`목록을 받지 못했습니다 (${r.status})`)
  return r.json()
}

async function checkUpdate() {
  try {
    const m = await fetchManifest()
    const newer = String(m.version ?? '') !== VERSION && cmpVer(String(m.version ?? ''), VERSION) > 0
    return { ok: true, current: VERSION, latest: m.version ?? '', notes: m.notes ?? '', newer }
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

  await mkdir(BACKUP, { recursive: true })
  await writeFile(PENDING, JSON.stringify({
    from: VERSION, to: m.version, files: saved, at: Date.now(),
  }, null, 2), 'utf8')

  return { ok: true, version: m.version, count: staged.length }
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
  return { exists: true, ...hit, order: Number(data.order ?? 0) || 0, blocks: parseBlocks(body) }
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
      return { exists: true, file: e.name, meta: data, blocks: bodyToBlocks(body) }
    }
  }
  return { exists: false, file: '', meta: {}, blocks: [] }
}

/* 본문 ↔ 블록 변환은 scan.mjs 하나만 갖습니다.
 * 두 벌을 두면 형식이 바뀔 때마다 어긋나고, 저장했다 읽을 때 깨집니다. */
const bodyToBlocks = parseBlocks
const blocksToBody = serializeBlocks

async function savePage({ project, title, cover, featured, unlisted, blocks }) {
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
    `featured: ${featured === true}`,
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

/** 웹용 기준 — 이 안에 들어오면 손대지 않는다 */
const MAX_PX = 2400
const MAX_BYTES = 900 * 1024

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

  // pages/*.md — 마크다운이라 줄 단위로 처리합니다
  const pdir = path.join(ROOT, PAGES_DIR)
  let names = []
  try { names = (await readdir(pdir)).filter((n) => /\.(md|txt)$/i.test(n)) } catch { /* 없으면 넘어감 */ }
  for (const n of names) {
    const file = path.join(pdir, n)
    let text
    try { text = await readFile(file, 'utf8') } catch { continue }
    let out = text
    for (const [from, to] of map) {
      const ref = base + from
      if (!out.includes(ref)) continue
      out = to
        ? out.split(ref).join(base + to)
        : out.split('\n').filter((l) => !l.includes(ref)).join('\n')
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

async function toWebSize(filename, buffer) {
  if (/\.hei[cf]$/i.test(filename)) {
    const jpg = await heicToJpeg(buffer)
    if (!jpg) {
      throw new Error(
        'HEIC 를 변환하지 못했습니다. 아이폰 설정 → 카메라 → 포맷 을 ' +
        '「높은 호환성」으로 바꾸거나, 미리보기 앱에서 JPEG 로 내보내 주세요.',
      )
    }
    buffer = jpg
    filename = filename.replace(/\.hei[cf]$/i, '.jpg')
  }
  const ext = path.extname(filename).toLowerCase()
  const asIs = { file: cleanName(filename), buffer, shrunk: false }
  if (!sharp || !IMAGE_EXT.has(ext) || ext === '.gif') return asIs

  try {
    const meta = await sharp(buffer, { failOn: 'none' }).metadata()
    const w = meta.width ?? 0, h = meta.height ?? 0
    const tooBig = Math.max(w, h) > MAX_PX
    const tooHeavy = buffer.length > MAX_BYTES
    if (!tooBig && !tooHeavy) return asIs

    let pipe = sharp(buffer, { failOn: 'none' }).rotate()
    if (tooBig) {
      pipe = pipe.resize(
        w >= h ? MAX_PX : null,
        h > w ? MAX_PX : null,
        { withoutEnlargement: true },
      )
    }
    const out = await pipe.webp({ quality: 85 }).toBuffer()
    if (out.length >= buffer.length) return asIs

    const base = cleanName(filename).replace(/\.[^.]+$/, '')
    return { file: `${base}.webp`, buffer: out, shrunk: true, before: buffer.length, after: out.length }
  } catch {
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
  listSitePages, readSitePage, saveSitePage, deleteSitePage,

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

  /** 인박스 항목을 프로젝트로 옮기고, 캡션·인스타 링크를 note.md 에 합친다 */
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
      if (item.permalink && !note.instagram.includes(item.permalink)) note.instagram.push(item.permalink)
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
    const catDisk = await findEntry(ROOT, cat)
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
   */
  async renameProject(body) {
    const { dir: rel, category, date, client, title, slug } = body ?? {}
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
    if (body && 'slug' in body) {
      const want = safe(slug)
      const next = { ...note }
      if (want) next.slug = want; else delete next.slug
      await store.saveNote(rel, next)
    } else if (!note.slug) {
      await store.saveNote(rel, { ...note, slug: slugify(`${was.date}-${was.title}`) })
    }

    const named = `${d}_${safe(client)}_${t.replace(/\s+/g, ' ')}`
    const name = (hidden ? '_' : '') + named
    const catDisk = await findEntry(ROOT, cat)
    const to = path.join(ROOT, catDisk, name)

    if (path.resolve(to) !== path.resolve(from)) {
      const clash = await stat(to).then(() => true).catch(() => false)
      if (clash) throw new Error('같은 이름의 프로젝트가 이미 있습니다')
      await rename(from, to)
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
    await rename(from, path.join(path.dirname(from), name))
    return { dir: `${cat}/${name}` }
  },

  /** 되돌릴 수 없습니다. 화면에서 한 번 확인받고 부릅니다 */
  async removeProject({ dir: rel }) {
    const dir = await projectPath(rel)
    if (path.resolve(dir) === path.resolve(ROOT)) throw new Error('잘못된 경로입니다')
    await rm(dir, { recursive: true, force: true })
    return { ok: true }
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
      order: data.order ?? '',
      description: data.description || '',
    }
  },

  async saveCategory({ dir: rel, name, order, description }) {
    const disk = await findEntry(ROOT, safe(rel))
    const file = path.join(ROOT, disk, 'category.md')
    const fm = []
    if (String(name ?? '').trim()) fm.push(`name: ${String(name).trim()}`)
    if (String(order ?? '').trim() !== '') fm.push(`order: ${Number(order) || 0}`)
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
    const text = buildNote({ ...fields, captions: fields.captions ?? {}, instagram: fields.instagram ?? [], hidden: fields.hidden ?? [] })
    if (!text.trim()) { try { await unlink(path.join(dir, 'note.md')) } catch {} ; return { ok: true } }
    await writeFile(path.join(dir, 'note.md'), text, 'utf8')
    return { ok: true }
  },

  /**
   * 사이트 반영 = 스캔 + 이미지 내보내기.
   * 스캔 결과는 data/ 에 둔다. public/ 은 그대로 배포되므로
   * 비공개 프로젝트와 unlisted 페이지가 들어간 통짜 JSON 을 놓으면 안 된다.
   */
  async scan() {
    const REPO = path.dirname(ROOT)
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
    if (scanned.code !== 0) return scanned

    const built = await run('build-images.mjs', [ROOT, DATA, path.join(REPO, 'public')])
    return { code: built.code, log: scanned.log + '\n' + built.log }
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)
  const p = url.pathname
  const q = (k) => url.searchParams.get(k) ?? ''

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

    if (req.method === 'GET' && p === '/api/tree') {
      const cats = await listCategories()
      const tree = []
      for (const c of cats) tree.push({ name: c, projects: await listProjects(c) })
      return json(res, { root: ROOT, tree })
    }

    if (req.method === 'GET' && p === '/api/project') {
      const rel = q('dir')
      const [cat, proj] = nfc(rel).split('/')
      return json(res, {
        dir: rel,
        ...parseFolderName(proj),
        media: await listMedia(cat, proj),
        note: await readNote(rel),
      })
    }

    if (req.method === 'GET' && p === '/api/status') {
      return json(res, {
        version: VERSION, root: ROOT, node: process.version,
        supervised: process.env.PF_SUPERVISED === '1',
        resize: Boolean(sharp), maxPx: MAX_PX, maxKB: Math.round(MAX_BYTES / 1024),
      })
    }

    if (req.method === 'POST' && p === '/api/restart') {
      if (process.env.PF_SUPERVISED !== '1') {
        return json(res, { error: '실행기(포트폴리오 관리.command)로 시작해야 다시 시작할 수 있습니다.' }, 400)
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
    // 개발 서버와 배포 주소를 함께 내줍니다. 관리 화면이 어느 화면에 있든
    // 한 번의 호출로 「사이트 보기」를 결정할 수 있게 하기 위한 것입니다
    if (req.method === 'GET' && p === '/api/site-url') {
      const site = await store.readSite().catch(() => ({}))
      return json(res, { url: await findRunningSite(), deployUrl: site.deployUrl ?? '' })
    }
    if (req.method === 'GET' && p === '/api/site-pages') return json(res, { pages: await store.listSitePages() })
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
      if (p === '/api/site-page') return json(res, await store.saveSitePage(body))
      if (p === '/api/site-page-remove') return json(res, await store.deleteSitePage(body.slug))
      if (p === '/api/page') return json(res, await store.savePage(body))
      if (p === '/api/page-remove') return json(res, await store.deletePage(body.project))
      if (p === '/api/reorder') return json(res, { files: await store.reorder(body.dir, body.files) })
      if (p === '/api/remove') return json(res, { files: await store.removeMedia(body.dir, body.file) })
      if (p === '/api/note') return json(res, await store.saveNote(body.dir, body.fields))
      if (p === '/api/project-rename') return json(res, await store.renameProject(body))
      if (p === '/api/project-hidden') return json(res, await store.setProjectHidden(body))
      if (p === '/api/project-remove') return json(res, await store.removeProject(body))
      if (p === '/api/category-save') return json(res, await store.saveCategory(body))
      if (p === '/api/scan') return json(res, await store.scan())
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
function start() {
  server.listen(PORT)
}

/**
 * 자리가 차 있을 때.
 *
 * 처음 몇 번은 기다립니다 — 방금 껐다 켠 것이면 곧 정리되고,
 * 그때 번호가 바뀌면 브라우저 북마크가 매번 어긋납니다.
 * 그래도 안 비면 다른 번호로 옮깁니다. Astro 개발 서버가 4321 을
 * 쓰고 있어도 관리 화면이 뜨게 하기 위한 것입니다.
 */
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    tries += 1
    if (tries === 1) console.log(`포트 ${PORT} 이 차 있습니다. 잠깐 기다립니다…`)
    if (tries <= 8) return setTimeout(start, 300)

    if (moved < 12) {
      moved += 1
      PORT = WANT_PORT + moved
      tries = 0
      console.log(`포트 ${PORT} 로 옮깁니다.`)
      return setTimeout(start, 60)
    }

    console.error(`\n${WANT_PORT}~${PORT} 을 모두 쓸 수 없습니다.`)
    console.error('다른 터미널 창에서 서버가 돌고 있는지 확인해 주세요.')
    console.error(`강제로 정리하려면:  lsof -ti:${WANT_PORT} | xargs kill\n`)
    return process.exit(1)
  }
  console.error(e)
  process.exit(1)
})

server.on('listening', () => {
  const url = `http://localhost:${PORT}`
  if (tries) console.log('포트가 정리됐습니다.')
  console.log(`\n포트폴리오 관리  ${url}   v${VERSION}`)
  // 여기까지 왔으면 잘 뜬 것. 검증 안 된 갱신 표시를 지웁니다
  setTimeout(() => { confirmUpdate().catch(() => {}) }, 15000)
  console.log(`콘텐츠 폴더      ${ROOT}`)
  console.log(`멈추려면 Ctrl+C\n`)
  tries = 0

  if (process.env.NO_OPEN || process.env.PF_REOPEN === '0') return
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open'
  try {
    const child = spawn(cmd, [url], { stdio: 'ignore', shell: process.platform === 'win32' })
    child.on('error', () => console.log('브라우저를 직접 열어주세요.'))
    child.unref()
  } catch {
    console.log('브라우저를 직접 열어주세요.')
  }
})

process.on('SIGINT', () => shutdown(0, '서버를 멈춥니다…'))
process.on('SIGTERM', () => shutdown(0, '서버를 멈춥니다…'))

start()
