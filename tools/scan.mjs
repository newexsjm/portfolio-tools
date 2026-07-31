#!/usr/bin/env node
/**
 * 포트폴리오 스캐너 v2 — 카테고리 + 설명페이지
 *
 *   포트폴리오/
 *     의료기기/                     ← 카테고리
 *       category.md                 (선택) 표시 이름, 순서
 *       2024-03_삼성메디슨_초음파/   ← 프로젝트
 *         01.jpg  02.jpg  note.md
 *     pages/                        ← 설명페이지 (예약된 이름)
 *       초음파-개선.md
 *
 * 사용법:
 *   node scan2.mjs [소스폴더] [출력파일]
 *   node scan2.mjs --page "의료기기/2024-03_삼성메디슨_초음파" [소스폴더]
 */

import { readdir, readFile, writeFile, mkdir, access } from 'node:fs/promises'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif'])
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov'])
const PAGES_DIR = 'pages'

const SCORE_FIELDS = [
  ['client', '클라이언트'],
  ['problem', '문제'],
  ['role', '역할'],
  ['decisions', '결정과 이유'],
  ['result', '결과'],
  ['tech', '사용 기술'],
]

const SECTION_ALIAS = {
  problem: ['문제', '배경', '과제', 'problem'],
  role: ['역할', '한 일', '작업 범위', 'role'],
  decisions: ['결정', '결정과 이유', '이유', '접근', 'decisions'],
  result: ['결과', '성과', '반응', 'result'],
  tech: ['기술', '사용 기술', '툴', 'tech', 'stack'],
}

/* ------------------------------------------------------------------ */
/* 공통 파서                                                           */
/* ------------------------------------------------------------------ */

function coerce(raw) {
  let s = String(raw ?? '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1)
  }
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  return s
}

const isFilled = (v) => {
  if (Array.isArray(v)) return v.length > 0
  if (v && typeof v === 'object') return Object.keys(v).length > 0
  if (typeof v === 'string') return v.trim() !== ''
  if (typeof v === 'boolean') return v
  return v != null
}

/** 작은 YAML 프론트매터 파서 (key: value / 배열 / 중첩 한 단계) */
function parseFrontmatter(raw) {
  const text = String(raw).replace(/^\uFEFF/, '')
  if (!text.startsWith('---')) return { data: {}, body: text.trim() }

  const end = text.indexOf('\n---', 3)
  if (end === -1) return { data: {}, body: text.trim() }

  const head = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^[^\n]*\n?/, '').trim()

  const data = {}
  let currentKey = null

  for (const line of head.split('\n')) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue

    const indented = /^\s{2,}\S/.test(line)
    const kv = line.match(/^\s*([^\s:][^:]*?)\s*:\s*(.*)$/)
    const listItem = line.match(/^\s*-\s+(.*)$/)

    if (listItem && currentKey && Array.isArray(data[currentKey])) {
      data[currentKey].push(coerce(listItem[1]))
      continue
    }
    if (indented && kv && currentKey && data[currentKey] && typeof data[currentKey] === 'object' && !Array.isArray(data[currentKey])) {
      data[currentKey][kv[1].trim()] = coerce(kv[2])
      continue
    }
    if (!kv || indented) continue

    const key = kv[1].trim()
    const v = kv[2].trim()
    currentKey = key

    if (v === '') data[key] = []
    else if (v.startsWith('[') && v.endsWith(']')) {
      data[key] = v.slice(1, -1).split(',').map(coerce).filter((s) => s !== '')
    } else data[key] = coerce(v)
  }

  // 값 없이 선언된 뒤 들여쓴 key: value 가 이어지면 객체로 승격
  for (const [k, v] of Object.entries(data)) {
    if (Array.isArray(v) && v.length === 0) data[k] = []
  }

  return { data, body }
}

/** 값 없는 키 뒤에 들여쓴 매핑이 오는 경우를 위해 2패스로 다시 훑는다 */
function parseFrontmatterWithMaps(raw) {
  const { data, body } = parseFrontmatter(raw)
  const text = String(raw)
  if (!text.startsWith('---')) return { data, body }
  const end = text.indexOf('\n---', 3)
  const head = text.slice(3, end === -1 ? undefined : end)

  let currentKey = null
  for (const line of head.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const top = line.match(/^([^\s:][^:]*?)\s*:\s*(.*)$/)
    if (top) {
      currentKey = top[1].trim()
      if (top[2].trim() === '') data[currentKey] = data[currentKey] ?? {}
      continue
    }
    const nested = line.match(/^\s{2,}([^\s:][^:]*?)\s*:\s*(.+)$/)
    if (nested && currentKey) {
      if (Array.isArray(data[currentKey]) && data[currentKey].length === 0) data[currentKey] = {}
      if (data[currentKey] && typeof data[currentKey] === 'object' && !Array.isArray(data[currentKey])) {
        data[currentKey][nested[1].trim()] = coerce(nested[2])
      }
    }
  }
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) data[k] = []
  }
  return { data, body }
}

function splitSections(body) {
  const sections = {}
  let lead = ''
  const re = /^#{1,6}[ \t]+(.+)$/gm
  let match, lastIdx = 0, lastTitle = null
  while ((match = re.exec(body))) {
    const chunk = body.slice(lastIdx, match.index).trim()
    if (lastTitle === null) lead = chunk
    else sections[lastTitle] = chunk
    lastTitle = match[1].trim()
    lastIdx = re.lastIndex
  }
  const tail = body.slice(lastIdx).trim()
  if (lastTitle === null) lead = tail
  else sections[lastTitle] = tail
  return { lead, sections }
}

function fieldFromSections(sections, field) {
  const aliases = SECTION_ALIAS[field] ?? []
  const norm = (s) => s.toLowerCase().replace(/\s+/g, '')
  for (const [title, content] of Object.entries(sections)) {
    if (aliases.some((a) => norm(title) === norm(a))) return content
  }
  return ''
}

/**
 * 사람이 친 연·월을 폴더명에 쓸 형태로 다듬습니다.
 *
 * 읽을 수 없으면 null 을 돌려줍니다. 오늘 날짜로 조용히 바꿔치우지 않습니다 —
 * 그러면 사용자가 넣은 값이 경고 없이 사라지고, 화면에서는
 * 「고쳤는데 안 바뀐」 것으로 보입니다.
 *
 * 일자는 버리지 않습니다. 읽기는 되는데 쓰기에서 사라지면
 * 없애려던 조용한 대체가 그대로 남는 셈이 됩니다.
 *
 *   ''                              → 오늘 연월
 *   2024                            → 2024
 *   2024-2 · 2024.2 · 2024/02 · 2024 2 · 202402  → 2024-02
 *   2024-02-15 · 20240215           → 2024-02-15
 *   진행중 · 24-02 · 2024-13        → null
 */
function normalizeDate(input) {
  const s = String(input ?? '').trim()
  if (!s) return new Date().toISOString().slice(0, 7)

  // 구분자를 '-' 하나로 통일합니다. '2024. 2.' 처럼 끝에 붙은 것도 털어냅니다
  const t = s.replace(/[.\/\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')

  const build = (y, mo, d) => {
    const Y = Number(y)
    if (!(Y >= 1900 && Y <= 2999)) return null
    if (mo == null) return String(Y)
    const M = Number(mo)
    if (!(M >= 1 && M <= 12)) return null
    const ym = `${Y}-${String(M).padStart(2, '0')}`
    if (d == null) return ym
    const D = Number(d)
    if (!(D >= 1 && D <= 31)) return null          // 달마다 며칠인지까지는 보지 않습니다
    return `${ym}-${String(D).padStart(2, '0')}`
  }

  let m
  if ((m = t.match(/^(\d{4})$/)))                     return build(m[1], null, null)
  if ((m = t.match(/^(\d{4})-(\d{1,2})$/)))           return build(m[1], m[2], null)
  if ((m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) return build(m[1], m[2], m[3])
  if ((m = t.match(/^(\d{4})(\d{2})$/)))              return build(m[1], m[2], null)
  if ((m = t.match(/^(\d{4})(\d{2})(\d{2})$/)))       return build(m[1], m[2], m[3])
  return null
}

// 연도만 쓴 폴더도 읽습니다. normalizeDate 가 '2024' 를 그대로 돌려주므로
// 여기서 못 읽으면 만든 직후에 제목이 통째로 폴더명이 되어 버립니다
function parseFolderName(name) {
  let m = name.match(/^(\d{4}(?:-\d{2}(?:-\d{2})?)?)_([^_]*)_(.+)$/)
  if (m) return { date: m[1], client: m[2].trim(), title: m[3].replace(/_/g, ' ').trim() }
  m = name.match(/^(\d{4}(?:-\d{2}(?:-\d{2})?)?)_(.+)$/)
  if (m) return { date: m[1], client: '', title: m[2].replace(/_/g, ' ').trim() }
  return { date: '', client: '', title: name.replace(/_/g, ' ').trim() }
}

function slugify(s) {
  return String(s).toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{N}-]/gu, '')
    .replace(/-+/g, '-').replace(/^-|-$/g, '')
}

const isHidden = (n) => n.startsWith('_') || n.startsWith('.')

/**
 * macOS 는 한글 파일명을 자모 분리(NFD)로 저장하고, 리눅스·윈도우는 결합형(NFC)을 씁니다.
 * 그대로 두면 맥에서 만든 폴더를 GitHub Actions(리눅스)가 빌드할 때
 * 설명페이지의 `@의료기기/...` 참조가 조용히 안 맞습니다.
 * 디스크 접근은 원래 이름으로, 저장·비교는 NFC 로 통일합니다.
 */
const nfc = (s) => String(s ?? '').normalize('NFC')

/** 정규화 형태가 달라도 실제 디렉터리를 찾아준다 */
async function findEntry(dir, wanted) {
  const target = nfc(wanted)
  const entries = await readdir(dir, { withFileTypes: true })
  return entries.find((e) => nfc(e.name) === target)?.name ?? wanted
}

/* ------------------------------------------------------------------ */

let sharp = null
try { sharp = (await import('sharp')).default } catch { /* 선택 의존성 */ }

async function readMedia(dir, relDir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const media = [], attachments = []
  let noteRaw = null

  for (const e of entries) {
    if (!e.isFile() || e.name.startsWith('.')) continue
    const ext = path.extname(e.name).toLowerCase()
    const name = nfc(e.name)

    if (IMAGE_EXT.has(ext)) media.push({ file: name, disk: e.name, type: 'image', ref: `@${relDir}/${name}` })
    else if (VIDEO_EXT.has(ext)) media.push({ file: name, disk: e.name, type: 'video', ref: `@${relDir}/${name}` })
    else if (/^note\.(md|txt)$/i.test(e.name)) noteRaw = await readFile(path.join(dir, e.name), 'utf8')
    else attachments.push({ file: name, ext: ext.slice(1), public: false })
  }

  media.sort((a, b) => a.file.localeCompare(b.file, 'ko', { numeric: true }))

  if (sharp) {
    for (const m of media) {
      if (m.type !== 'image') continue
      try {
        const meta = await sharp(path.join(dir, m.disk)).metadata()
        m.width = meta.width; m.height = meta.height
      } catch { /* 손상 파일 무시 */ }
    }
  }
  for (const m of media) delete m.disk
  return { media, attachments, noteRaw }
}

async function scanProject(SRC, categoryDisk, dirNameDisk) {
  const relDisk = path.join(categoryDisk, dirNameDisk)
  const category = nfc(categoryDisk)
  const dirName = nfc(dirNameDisk)
  const relDir = `${category}/${dirName}`
  const { media, attachments, noteRaw } = await readMedia(path.join(SRC, relDisk), relDir)

  const parsed = parseFolderName(dirName)
  const { data, body } = noteRaw ? parseFrontmatterWithMaps(noteRaw) : { data: {}, body: '' }
  const { lead, sections } = splitSections(body)

  const pick = (key) => {
    if (isFilled(data[key])) return data[key]
    const s = fieldFromSections(sections, key)
    return isFilled(s) ? s : ''
  }

  const captions = (data.captions && typeof data.captions === 'object' && !Array.isArray(data.captions)) ? data.captions : {}
  for (const m of media) if (captions[m.file]) m.caption = String(captions[m.file])

  // note.md 의 hidden 목록에 든 파일은 사이트에서 뺍니다.
  // 목록이 없으면 전부 노출이 기본입니다
  const hiddenSet = new Set((Array.isArray(data.hidden) ? data.hidden : []).map((x) => nfc(String(x))))
  for (const m of media) if (hiddenSet.has(nfc(m.file))) m.hidden = true

  const publicAttachments = new Set((Array.isArray(data.attachments) ? data.attachments : []).map(String))
  for (const a of attachments) if (publicAttachments.has(a.file)) a.public = true

  const rec = {
    slug: data.slug || slugify(`${parsed.date}-${parsed.title}`),
    dir: relDir,
    category,
    date: data.date || parsed.date,
    client: isFilled(data.client) ? data.client : parsed.client,
    title: data.title || parsed.title,
    summary: data.summary || lead,
    problem: pick('problem'),
    role: pick('role'),
    decisions: pick('decisions'),
    result: pick('result'),
    tech: pick('tech'),
    tags: Array.isArray(data.tags) ? data.tags : [],
    instagram: Array.isArray(data.instagram) ? data.instagram : [],
    featured: data.featured === true,
    media,
    attachments,
    cover: media.find((m) => /^cover/i.test(m.file))?.file ?? media[0]?.file ?? null,
  }

  const missing = SCORE_FIELDS.filter(([k]) => !isFilled(rec[k])).map(([, l]) => l)
  rec.score = SCORE_FIELDS.length - missing.length
  rec.missing = missing
  rec.level = (isFilled(rec.problem) && isFilled(rec.role) && isFilled(rec.result))
    ? 'case'
    : (isFilled(rec.client) || isFilled(rec.summary)) ? 'listed' : 'archive'
  return rec
}

/* ------------------------------------------------------------------ */
/* 설명페이지                                                          */
/* ------------------------------------------------------------------ */

const IMG_LINE = /^!\[([^\]]*)\]\(([^)]+)\)\s*(?:\{([^}]*)\})?\s*$/

/** 이미지 뒤 중괄호 표기. 예: ![](@웹/…/01.webp){phone span2} */
const FRAMES = new Set(['phone', 'console', 'browser'])
function imgOpts(raw) {
  const o = {}
  for (const t of String(raw ?? '').trim().split(/\s+/)) {
    if (!t) continue
    if (FRAMES.has(t)) o.frame = t
    // 열 안에서 차지할 가로 비율(%). 없으면 100
    else if (/^w(\d{1,3})$/.test(t)) o.pct = Math.min(Math.max(Number(t.slice(1)), 10), 100)
    // spanN 은 옛 표기라 읽기만 하고 버립니다
  }
  return o
}

/** 본문을 텍스트 / 갤러리 / 비교 블록으로 나눈다 */
/**
 * 본문 ↔ 블록.
 *
 * 블록은 「행」 하나입니다. 행은 1~3열로 나뉘고, 열마다 종류가 다릅니다.
 *
 *   :::row-2 dark
 *   ::text
 *   <h2>제목</h2>
 *   ::image
 *   ![](@커피/…/01.webp) {phone span2}
 *   :::
 *
 * 옛 형식(글 문단 · 이어붙은 이미지 · :::stage-x · :::compare)도 그대로 읽어서
 * 1열 또는 n열 행으로 올려줍니다. 기존 설명페이지는 손댈 필요가 없습니다.
 */
export function parseBlocks(body) {
  const out = []
  const lines = String(body).split('\n')
  let text = [], run = [], fence = null, buf = []

  const cellsFromImages = (imgs) => imgs.map((i) => ({ kind: 'image', ...i }))
  const row = (cols, cells, stage) => {
    if (!cells.length) return
    out.push({ type: 'row', cols: Math.min(Math.max(cols, 1), 3), cells, ...(stage ? { stage } : {}) })
  }

  const flushText = () => {
    const t = text.join('\n').trim()
    text = []
    if (t) row(1, [{ kind: 'text', html: t }])
  }
  const flushRun = () => {
    const r = run; run = []
    if (r.length) row(Math.min(r.length, 3), cellsFromImages(r))
  }

  /** 펜스 안을 열 단위로 가릅니다 */
  const closeFence = () => {
    const [head, stage] = fence.split(/\s+/)
    const m = head.match(/^row-([123])$/)
    const cells = []

    if (m || buf.some((l) => /^::(text|image|map)\b/.test(l.trim()))) {
      let kind = null, body = []
      const push = () => {
        if (!kind) return
        if (kind === 'text') {
          const t = body.join('\n').trim()
          if (t) cells.push({ kind: 'text', html: t })
        } else if (kind === 'map') {
          // 첫 줄이 주소, 끝의 {z16} 이 배율
          const line = body.map((l) => l.trim()).find(Boolean) ?? ''
          const m = line.match(/^(.*?)\s*(?:\{([^}]*)\})?$/)
          const addr = (m?.[1] ?? '').trim()
          const z = String(m?.[2] ?? '').match(/z(\d{1,2})/)
          if (addr) cells.push({ kind: 'map', addr, zoom: z ? Number(z[1]) : 16 })
        } else {
          for (const l of body) {
            const im = l.match(IMG_LINE)
            if (im) cells.push({ kind: 'image', alt: im[1], ref: im[2].trim(), ...imgOpts(im[3]) })
          }
        }
        body = []
      }
      for (const l of buf) {
        const k = l.trim().match(/^::(text|image|map)\b/)
        if (k) { push(); kind = k[1]; continue }
        body.push(l)
      }
      push()
      row(m ? Number(m[1]) : Math.min(cells.length, 3), cells, stage)
    } else {
      // 옛 형식: :::stage-dark / :::compare
      const imgs = buf.map((l) => l.match(IMG_LINE)).filter(Boolean)
        .map((im) => ({ alt: im[1], ref: im[2].trim(), ...imgOpts(im[3]) }))
      const [kind, old] = head.split('-')
      row(kind === 'compare' ? 2 : Math.min(imgs.length, 3), cellsFromImages(imgs), old ?? stage)
    }
    fence = null; buf = []
  }

  for (const line of lines) {
    if (fence !== null) {
      if (line.trim() === ':::') closeFence()
      else buf.push(line)
      continue
    }
    const open = line.match(/^:::\s*([\w-]+(?:\s+\w+)?)\s*$/)
    if (open) { flushRun(); flushText(); fence = open[1]; buf = []; continue }

    const img = line.match(IMG_LINE)
    if (img) { flushText(); run.push({ alt: img[1], ref: img[2].trim(), ...imgOpts(img[3]) }); continue }

    if (line.trim() === '' && run.length) { text.push(line); continue }
    if (line.trim() !== '') flushRun()
    text.push(line)
  }
  if (fence !== null) closeFence()
  flushRun(); flushText()
  return out
}

const writeOpts = (c) => {
  const w = Number(c.pct)
  const t = [c.frame, w && w < 100 ? `w${Math.round(w)}` : null].filter(Boolean)
  return t.length ? ` {${t.join(' ')}}` : ''
}

/** 블록 → 본문. parseBlocks 와 짝입니다 */
export function serializeBlocks(blocks) {
  const out = []
  for (const b of blocks ?? []) {
    const cells = b.cells ?? []
    if (!cells.length) continue
    const body = cells.map((c) => {
      if (c.kind === 'text') return `::text\n${String(c.html ?? '').trim()}`
      if (c.kind === 'map') return `::map\n${String(c.addr ?? '').trim()} {z${c.zoom ?? 16}}`
      return `::image\n![](${c.ref})${writeOpts(c)}`
    }).join('\n')
    out.push(`:::row-${b.cols ?? 1}${b.stage ? ' ' + b.stage : ''}\n${body}\n:::`)
  }
  return out.join('\n\n') + '\n'
}

function resolveRef(ref, mediaIndex) {
  const clean = nfc(ref).replace(/^@/, '').replace(/^\.\//, '')
  const hit = mediaIndex.get(clean)
  return hit ? { ...hit, ref: `@${clean}` } : { ref: `@${clean}`, missing: true }
}

async function scanPages(SRC, mediaIndex) {
  const dir = path.join(SRC, PAGES_DIR)
  try { await access(dir) } catch { return [] }

  const entries = await readdir(dir, { withFileTypes: true })
  const pages = []

  for (const e of entries) {
    if (!e.isFile() || isHidden(e.name) || !/\.md$/i.test(e.name)) continue
    const raw = await readFile(path.join(dir, e.name), 'utf8')
    const { data, body } = parseFrontmatterWithMaps(raw)
    const blocks = parseBlocks(body)

    for (const b of blocks) {
      b.cells = (b.cells ?? []).map((c) =>
        c.kind === 'image' ? { ...c, ...resolveRef(c.ref, mediaIndex) } : c)
    }

    const missing = blocks.flatMap((b) => (b.cells ?? []).filter((c) => c.missing).map((c) => c.ref))
    pages.push({
      slug: data.slug || slugify(e.name.replace(/\.md$/i, '')),
      file: `${PAGES_DIR}/${e.name}`,
      // menu 가 있고 project 가 없으면 프로젝트에 딸리지 않은 「기본 페이지」입니다
      menu: data.menu ?? '',
      order: Number(data.order ?? 0) || 0,
      home: data.home === true || data.home === 'true',
      visible: !(data.visible === false || data.visible === 'false'),
      project: data.project ?? '',
      title: data.title || e.name.replace(/\.md$/i, ''),
      client: data.client ?? '',
      category: data.category ?? '',
      date: data.date ?? '',
      featured: data.featured === true,
      unlisted: data.unlisted === true,
      cover: data.cover ? resolveRef(String(data.cover), mediaIndex) : null,
      blocks,
      brokenRefs: missing,
    })
  }
  pages.sort((a, b) => String(b.date).localeCompare(String(a.date)))
  return pages
}

/* ------------------------------------------------------------------ */
/* 설명페이지 골격 생성                                                */
/* ------------------------------------------------------------------ */

async function makePageSkeleton(SRC, projectRel) {
  const parts = nfc(projectRel).replace(/\/+$/, '').split('/')
  if (parts.length !== 2) {
    console.error('카테고리/프로젝트 형태로 지정하세요. 예: 의료기기/2024-03_삼성메디슨_초음파')
    process.exit(1)
  }
  const categoryDisk = await findEntry(SRC, parts[0])
  const dirDisk = await findEntry(path.join(SRC, categoryDisk), parts[1])
  const category = nfc(categoryDisk)
  const p = await scanProject(SRC, categoryDisk, dirDisk)

  const lines = [
    '---',
    `title: ${p.title}`,
    `slug: ${p.slug}`,
    `project: ${p.dir}`,
    `client: ${p.client || ''}`,
    `category: ${category}`,
    `date: ${p.date || ''}`,
    'featured: false',
    'unlisted: false',
    p.cover ? `cover: "@${p.dir}/${p.cover}"` : '',
    '---',
    '',
    p.summary || '한 줄 요약을 여기에 씁니다.',
    '',
    '## 문제',
    p.problem || '',
    '',
    '## 역할',
    p.role || '',
    '',
  ].filter((l) => l !== undefined)

  lines.push('## 과정', '')
  for (const m of p.media) lines.push(`![${m.caption ?? ''}](@${p.dir}/${m.file})`)
  lines.push('', '## 결과', p.result || '', '')

  const outDir = path.join(SRC, PAGES_DIR)
  await mkdir(outDir, { recursive: true })
  const outFile = path.join(outDir, `${slugify(p.title) || 'page'}.md`)
  await writeFile(outFile, lines.join('\n'), 'utf8')

  console.log(`\n생성: ${outFile}`)
  console.log(`이미지 ${p.media.length}개를 넣어뒀습니다. 필요 없는 줄을 지우고 설명을 채우세요.\n`)
}

/* ------------------------------------------------------------------ */
/* 실행                                                                */
/* ------------------------------------------------------------------ */

const LEVEL_LABEL = { case: '상세', listed: '목록', archive: '아카이브' }

async function main() {
  const args = process.argv.slice(2)
  const pageIdx = args.indexOf('--page')
  if (pageIdx !== -1) {
    const target = args[pageIdx + 1]
    const src = path.resolve(args[pageIdx + 2] ?? './portfolio')
    return makePageSkeleton(src, target)
  }

  const SRC = path.resolve(args[0] ?? './portfolio')
  const OUT = path.resolve(args[1] ?? './src/data/portfolio.json')

  let rootEntries
  try { rootEntries = await readdir(SRC, { withFileTypes: true }) }
  catch { console.error(`소스 폴더를 찾을 수 없습니다: ${SRC}`); process.exit(1) }

  const categories = [], projects = [], warnings = []

  for (const c of rootEntries) {
    if (!c.isDirectory() || isHidden(c.name) || c.name === PAGES_DIR) continue

    const catDir = path.join(SRC, c.name)
    const inner = await readdir(catDir, { withFileTypes: true })

    let catMeta = {}
    const metaFile = inner.find((f) => f.isFile() && /^category\.(md|txt)$/i.test(f.name))
    if (metaFile) catMeta = parseFrontmatterWithMaps(await readFile(path.join(catDir, metaFile.name), 'utf8')).data

    const loose = inner.filter((f) => f.isFile() && IMAGE_EXT.has(path.extname(f.name).toLowerCase()))
    if (loose.length) warnings.push(`${c.name}/ — 카테고리 바로 밑에 이미지 ${loose.length}개. 하위 폴더로 옮기세요`)

    const catProjects = []
    for (const d of inner) {
      if (!d.isDirectory() || isHidden(d.name)) continue
      const p = await scanProject(SRC, c.name, d.name)
      if (p.media.length === 0) { warnings.push(`${c.name}/${d.name} — 이미지 없음, 제외`); continue }
      if (!p.date) warnings.push(`${c.name}/${d.name} — 폴더명에 날짜 없음`)
      projects.push(p); catProjects.push(p.slug)
    }

    categories.push({
      slug: slugify(catMeta.slug || nfc(c.name)),
      dir: nfc(c.name),
      name: nfc(catMeta.name || c.name),
      description: catMeta.description || '',
      order: typeof catMeta.order === 'number' ? catMeta.order : 999,
      projects: catProjects,
    })
  }

  categories.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ko'))
  projects.sort((a, b) => String(b.date).localeCompare(String(a.date)))

  // site.json 이 있으면 카테고리 순서·표시 이름·노출 여부를 덮어쓴다
  let site = null
  try { site = JSON.parse(await readFile(path.join(SRC, 'site.json'), 'utf8')) } catch {}
  if (site && Array.isArray(site.categories)) {
    const rank = new Map(site.categories.map((c, i) => [nfc(c.dir), { i, label: c.label, visible: c.visible !== false }]))
    for (const c of categories) {
      const r = rank.get(c.dir)
      if (!r) continue
      c.order = r.i
      if (r.label) c.name = nfc(r.label)
      c.visible = r.visible
    }
    for (const c of categories) if (c.visible === undefined) c.visible = true
    categories.sort((a, b) => a.order - b.order)
    const hidden = new Set(categories.filter((c) => !c.visible).map((c) => c.dir))
    if (hidden.size) warnings.push(`사이트에서 숨긴 카테고리: ${[...hidden].join(', ')}`)
  } else {
    for (const c of categories) c.visible = true
  }

  const mediaIndex = new Map()
  for (const p of projects) {
    for (const m of p.media) mediaIndex.set(`${p.dir}/${m.file}`, { ...m, project: p.slug, category: p.category })
  }

  // _site/ 의 이미지도 페이지에서 참조할 수 있게 색인에 넣는다.
  // 소개 사진처럼 어느 프로젝트에도 속하지 않는 것들이 여기 들어간다
  try {
    const siteDir = path.join(SRC, '_site')
    for (const e of await readdir(siteDir, { withFileTypes: true })) {
      if (!e.isFile() || isHidden(e.name)) continue
      const name = nfc(e.name)
      if (!IMAGE_EXT.has(path.extname(name).toLowerCase())) continue
      mediaIndex.set(`_site/${name}`, { file: name, disk: e.name, type: 'image', ref: `@_site/${name}` })
    }
  } catch { /* _site 가 없으면 넘어감 */ }

  const pages = await scanPages(SRC, mediaIndex)

  // 홈 블록도 설명페이지와 같은 행/열 모양으로 맞춰서 내보낸다.
  // site.json 자체는 관리 화면이 쓰는 모양 그대로 둔다
  if (Array.isArray(site?.home?.blocks)) {
    site.home.blocks = site.home.blocks.map((b) => {
      if (b.cells) {
        return { type: 'row', cols: Math.min(Math.max(b.cols ?? b.cells.length, 1), 3),
          cells: b.cells.map((c) => (c.kind === 'image'
            ? { ...c, ...resolveRef(String(c.ref), mediaIndex) } : c)),
          ...(b.stage ? { stage: b.stage } : {}) }
      }
      if (Array.isArray(b.images)) {
        const cells = b.images.map((ref) => ({ kind: 'image', ...resolveRef(String(ref), mediaIndex) }))
        const miss = cells.filter((c) => c.missing)
        if (miss.length) warnings.push(`홈 — 없는 이미지 ${miss.length}개: ${miss[0].ref}`)
        return { type: 'row', cols: Math.min(cells.length, 3) || 1, cells, ...(b.stage ? { stage: b.stage } : {}) }
      }
      const html = String(b.html ?? b.md ?? '').trim()
      return { type: 'row', cols: 1, cells: html ? [{ kind: 'text', html }] : [] }
    }).filter((b) => b.cells.length)
  }
  if (site?.home?.cover) {
    const c = resolveRef(String(site.home.cover), mediaIndex)
    if (c.missing && String(site.home.cover).startsWith('@')) warnings.push(`홈 대표 이미지를 찾을 수 없습니다: ${site.home.cover}`)
  }
  const byDir = new Map(projects.map((p) => [p.dir, p]))
  const byPageSlug = new Map()

  for (const pg of pages) {
    if (pg.brokenRefs.length) warnings.push(`${pg.file} — 없는 이미지 ${pg.brokenRefs.length}개: ${pg.brokenRefs[0]}`)

    // 설명페이지가 프로젝트를 대체한다: 같은 주소를 물려받고 상세는 숨긴다
    const owner = pg.project ? byDir.get(pg.project) : null
    if (pg.project && !owner) warnings.push(`${pg.file} — project 경로를 못 찾음: ${pg.project}`)
    if (owner) {
      pg.slug = owner.slug
      owner.hasPage = true
      owner.detailHidden = true
      if (!pg.category) pg.category = owner.category
      if (!pg.client) pg.client = owner.client
      if (!pg.date) pg.date = owner.date
    }

    const prev = byPageSlug.get(pg.slug)
    if (prev) warnings.push(`주소 충돌: ${prev} 와 ${pg.file} 이 같은 slug '${pg.slug}' 를 씁니다`)
    byPageSlug.set(pg.slug, pg.file)
  }

  // 페이지가 없는 프로젝트끼리도 주소가 겹치면 안 된다
  for (const p of projects) {
    p.hasPage = p.hasPage === true
    p.detailHidden = p.detailHidden === true
    if (!p.hasPage && byPageSlug.has(p.slug)) {
      warnings.push(`주소 충돌: 프로젝트 '${p.dir}' 가 설명페이지와 같은 slug '${p.slug}' 를 씁니다`)
    }
  }

  // 프로젝트에 딸리지 않은 「기본 페이지」를 따로 뺀다. 내비게이션에 오르는 것들
  const sitePages = pages
    .filter((p) => p.menu && !p.project)
    .sort((a, b) => (a.order - b.order) || String(a.title).localeCompare(String(b.title)))
  const workPages = pages.filter((p) => !(p.menu && !p.project))

  const taken = new Map(categories.map((c) => [c.slug, '카테고리']))
  taken.set('portfolio', '포트폴리오 목록')
  taken.set('work', '작업 주소')
  for (const p of sitePages) {
    if (p.home) continue                       // 첫 화면이라 주소를 차지하지 않습니다
    if (taken.has(p.slug)) warnings.push(`주소 충돌: '${p.slug}' 를 ${taken.get(p.slug)} 와 페이지가 함께 씁니다`)
    taken.set(p.slug, '페이지')
  }

  const payload = { site: site ?? {}, categories, projects, pages: workPages, sitePages }
  await mkdir(path.dirname(OUT), { recursive: true })
  await writeFile(OUT, JSON.stringify(payload, null, 2) + '\n', 'utf8')

  // 완성도 화면(status.html)용 한 벌 더.
  // fetch 는 file:// 에서 막히지만 <script src> 는 열립니다
  await writeFile(
    path.join(HERE, 'status-data.js'),
    'window.__PORTFOLIO__ = ' + JSON.stringify(payload) + '\n', 'utf8',
  )

  /* 리포트 */
  const bar = (n) => '■'.repeat(n) + '□'.repeat(SCORE_FIELDS.length - n)
  console.log(`\n카테고리 ${categories.length} · 프로젝트 ${projects.length} · 설명페이지 ${workPages.length} · 페이지 ${sitePages.length}`)
  console.log(`${OUT}\n`)

  for (const c of categories) {
    console.log(`[${c.name}]`)
    const list = projects.filter((p) => p.category === c.dir)
      .sort((a, b) => b.score - a.score || String(b.date).localeCompare(String(a.date)))
    for (const p of list) {
      const label = (p.hasPage ? '케이스' : LEVEL_LABEL[p.level] ?? p.level).padEnd(6, ' ')
      console.log(`  ${bar(p.score)} ${p.featured ? '★' : ' '} ${label} ${p.title}  /${p.slug}`)
      if (!p.hasPage && p.missing.length) console.log(`  ${' '.repeat(9)}└ 없음: ${p.missing.join(', ')}`)
    }
    if (!list.length) console.log('  (비어 있음)')
    console.log()
  }

  if (pages.length) {
    console.log('[설명페이지]')
    for (const pg of pages) {
      const imgs = pg.blocks.reduce((n, b) => n + (b.cells ?? []).filter((c) => c.kind === 'image').length, 0)
      console.log(`  ${pg.featured ? '★' : ' '} ${pg.title} — 블록 ${pg.blocks.length}, 이미지 ${imgs}`)
    }
    console.log()
  }

  if (warnings.length) {
    console.log('확인 필요:')
    for (const w of warnings) console.log(`  · ${w}`)
    console.log()
  }
}

/** 직접 실행할 때만 스캔한다. admin.mjs 등에서 import 하면 파서만 쓴다 */
const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isEntry) await main()

export {
  parseFrontmatterWithMaps, splitSections, fieldFromSections,
  parseFolderName, normalizeDate, slugify, nfc, findEntry, isHidden,
  IMAGE_EXT, VIDEO_EXT, SCORE_FIELDS, SECTION_ALIAS, PAGES_DIR,
}
