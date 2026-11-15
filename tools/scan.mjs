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

import { readdir, readFile, writeFile, mkdir, access, stat } from 'node:fs/promises'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'
import path from 'node:path'

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif'])

/* 그림이지만 사이트가 못 읽는 형식. 프로젝트 폴더에 두면 그림 목록에 안 오르고 비공개 첨부로만
 * 남아, 화면에서는 「사진이 없다」로만 보입니다. 그래서 이름을 들어 알립니다(공개 첨부로 일부러 둔 것은 빼고) */
const UNREADABLE_IMAGE_EXT = new Set([
  '.tif', '.tiff', '.psd', '.psb', '.bmp', '.heic', '.heif',
  '.raw', '.dng', '.cr2', '.cr3', '.nef', '.arw', '.orf', '.rw2', '.raf', '.srw', '.pef',
])
const PSD_EXT = new Set(['.psd', '.psb'])

/* 웹용 그림의 폭 상한. 값의 주인은 여기 하나입니다 —
 * 관리 화면 업로드(admin.mjs 의 toWebSize — 긴 변)와 배포본 full(build-images.mjs — 폭)이 함께 씁니다.
 * build-images 는 admin.mjs 를 가져올 수 없어(가져오면 서버가 뜸) 둘 다 가져오는 이 파일에 둡니다 */
const MAX_PX = 2400

/* WebP 는 한 변이 16383px 을 넘으면 만들지 못합니다(sharp 「too large for the WebP format」) */
const WEBP_MAX = 16383

/**
 * 웹용 크기 규칙 — 배포본 full(build-images)과 관리 화면 업로드(admin.mjs)가 함께 씁니다.
 * 폭만 MAX_PX 로 묶고 높이는 폭을 따라 줄 뿐 따로 묶지 않습니다(긴 화면 캡처를 줄이면 글자가 안 읽힘).
 * 그 높이가 WEBP_MAX 를 넘으면 tall — WebP 대신 원래 형식으로 냅니다
 */
function webFit(w, h) {
  const width = Math.min(w, MAX_PX)
  const height = Math.round((h * width) / w)
  return { width, height, shrink: width < w, tall: height > WEBP_MAX }
}
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov'])
/* 배경 영상의 상한 — 주인은 여기. 관리 화면 업로드(admin.mjs)와 아래 폴더 직접 :video 경고가 같이 씁니다.
 * Cloudflare Pages 는 파일 하나가 25MiB 를 넘으면 배포를 통째로 실패시키고 화면에는 「올렸는데 안 바뀐다」로만 보입니다.
 * 10MB 를 넘으면 받되 알리기만 합니다(느린 회선) */
const VIDEO_MAX = 20 * 1024 * 1024
const VIDEO_WARN = 10 * 1024 * 1024
const PAGES_DIR = 'pages'

const SCORE_FIELDS = [
  ['client', '클라이언트'],
  ['summary', '요약'],
  ['tech', '사용 기술'],
]

// 옛 note.md 에 '## 문제' '## 역할' 같은 절이 남아 있어도 읽지 않습니다.
// 없어진 항목이라 오류도 아니고, 그냥 본문으로도 올리지 않습니다
const SECTION_ALIAS = {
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
// 여기서 못 읽으면 만든 직후에 제목이 통째로 폴더명이 되어 버립니다.
//
// 제목의 밑줄은 그대로 둡니다. 전에는 공백으로 바꿔 읽었는데, 쓸 때는
// 그 공백을 그대로 이어 붙이니 저장만 해도 폴더 이름이 달라졌습니다.
// 읽기와 쓰기가 대칭이어야 저장이 이름을 조용히 바꾸지 않습니다.
// (주소는 slugify 가 밑줄과 공백을 똑같이 '-' 로 바꾸므로 영향이 없습니다)
function parseFolderName(name) {
  let m = name.match(/^(\d{4}(?:-\d{2}(?:-\d{2})?)?)_([^_]*)_(.+)$/)
  if (m) return { date: m[1], client: m[2].trim(), title: m[3].trim() }
  m = name.match(/^(\d{4}(?:-\d{2}(?:-\d{2})?)?)_(.+)$/)
  if (m) return { date: m[1], client: '', title: m[2].trim() }
  return { date: '', client: '', title: name.trim() }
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

  // mainShow 는 hidden 과 반대로 「고른 것만」입니다. 목록이 없으면 하나도 안 나갑니다.
  // 둘은 별개라 프로젝트에서 뺀 그림도 메인에는 올릴 수 있습니다
  const mainSet = new Set((Array.isArray(data.mainShow) ? data.mainShow : []).map((x) => nfc(String(x))))
  for (const m of media) if (mainSet.has(nfc(m.file))) m.main = true

  const publicAttachments = new Set((Array.isArray(data.attachments) ? data.attachments : []).map(String))
  for (const a of attachments) if (publicAttachments.has(a.file)) a.public = true
  // PSD · PSB 는 작업 원본을 비공개 첨부로 같이 두는 일이 흔합니다(content/README 「pdf, ai, psd 는 기본 비공개」).
  // 그래서 그 프로젝트에 사이트용 그림이 하나도 없을 때만 알립니다 — TIFF · RAW · HEIC · BMP 는 늘
  const hasImage = media.some((m) => m.type === 'image')
  const unreadable = attachments.filter((a) => {
    const x = `.${a.ext.toLowerCase()}`
    return !a.public && UNREADABLE_IMAGE_EXT.has(x) && !(PSD_EXT.has(x) && hasImage)
  }).map((a) => a.file)

  const rec = {
    slug: data.slug || slugify(`${parsed.date}-${parsed.title}`),
    dir: relDir,
    category,
    date: data.date || parsed.date,
    client: isFilled(data.client) ? data.client : parsed.client,
    title: data.title || parsed.title,
    summary: data.summary || lead,
    site: isFilled(data.site) ? String(data.site).trim() : '',
    // 가격 — 있을 때만 싣습니다(normalizePrice). note.md 를 다시 쓰는 관리 서버(readNote · buildNote)와 세 곳이 짝
    ...(normalizePrice(data.price) ? { price: normalizePrice(data.price) } : {}),
    tech: pick('tech'),
    tags: Array.isArray(data.tags) ? data.tags : [],
    media,
    attachments,
    cover: media.find((m) => /^cover/i.test(m.file))?.file ?? media[0]?.file ?? null,
  }
  // 경고용으로만 실어 보냅니다. 부르는 쪽이 읽고 지웁니다 — portfolio.json 에는 안 남깁니다
  Object.defineProperty(rec, 'unreadable', { value: unreadable, enumerable: false })

  const missing = SCORE_FIELDS.filter(([k]) => !isFilled(rec[k])).map(([, l]) => l)
  rec.score = SCORE_FIELDS.length - missing.length
  rec.missing = missing
  // 케이스는 설명페이지가 있을 때입니다. 설명페이지를 다 읽은 뒤에야 알 수 있어
  // 여기서는 목록/아카이브만 정하고, hasPage 를 확정하는 곳에서 올립니다
  rec.level = (isFilled(rec.client) || isFilled(rec.summary)) ? 'listed' : 'archive'
  return rec
}

/* ------------------------------------------------------------------ */
/* 설명페이지                                                          */
/* ------------------------------------------------------------------ */

/**
 * 이미지 한 줄. 본문에서 이미지를 읽는 곳은 전부 이 하나를 씁니다.
 *
 * 참조는 **괄호 짝을 한 겹까지 허용**합니다. 파일 이름에 괄호가 들어가는 일이
 * 흔하기 때문입니다 — `Gemini_Generated_Image_…_(1)-6.webp` 가 `_(1` 에서 끊겨
 * 줄 전체가 매칭에 실패했고, 그러면 슬라이드 열이 0장이 되어
 * 행째로 조용히 사라졌습니다.
 *
 * 그렇다고 아무 글자나 욕심껏 먹게 두면(`.+`) 한 줄에 이미지가 둘일 때
 * `a.webp) ![](b.webp` 를 참조 하나로 읽습니다. 그래서 짝이 맞는 괄호만
 * 건너뛰게 하고, 짝이 없는 `)` 를 만나면 거기서 끝냅니다.
 * 뒤에 붙는 `{phone w80}` 은 그대로 분리됩니다.
 */
const IMG_LINE = /^!\[([^\]]*)\]\(([^)]*(?:\([^)]*\)[^)]*)*)\)\s*(?:\{([^}]*)\})?\s*$/

/**
 * 슬라이드쇼. 한 열에 이미지 여러 장이 겹쳐 들어갑니다.
 *
 *   ::slides {full mt24 h420 auto t3000 noloop noarrows nodots bg#ffffff}
 *   ![](@웹/…/01.webp)
 *   ![](@웹/…/02.webp)
 *
 * 켜진 것이 기본이라 꺼진 것만 적습니다(noloop·noarrows·nodots).
 * 자동 넘김만 반대로 꺼진 것이 기본이라 켤 때 auto 를 적습니다 —
 * 가만히 있는데 화면이 바뀌는 것은 시키지 않으면 안 하는 편이 맞습니다.
 *
 * 가로폭은 셋입니다.
 *   (없음)  본문 폭에 맞춤
 *   w800    고정 px
 *   full    화면 끝까지. 이때는 모서리를 둥글게 하지 않습니다 —
 *           화면 끝에 닿은 모서리는 잘려서 흠집처럼 보입니다
 *
 * mt 는 위쪽 여백(px). 없거나 0 이면 위 요소에 딱 붙습니다.
 * t 는 auto 일 때만 씁니다.
 */
const SLIDE_MAX = 20
const SLIDE_DEFAULT = () => ({
  w: 0, full: false, mt: 0, h: 420, auto: false, interval: 3000,
  loop: true, arrows: true, dots: true, bg: '',
})

/* ── 장에 붙는 것 ────────────────────────────────────────────────
 *
 *   ![](@_site/hero-1.webp)
 *   :video @_site/hero.mp4
 *   :at bottom-left {x-20 y12}
 *   :text 병원이 쓰는 화면을 만듭니다 {s42 w700 #ffffff}
 *   :text 의료기기 UI 20년 {s18 #e6e6e6}
 *   :btn 작업 보기 {/portfolio bg#ffffff fg#111318 s16}
 *   :shade off
 *
 * `:shade` 는 글자 뒤의 어두운 막 — `:shade` 켬 · `:shade off` 끔. **없으면 옛 규칙(문구가 있으면 켬)** 이라
 * 옛 글은 한 글자도 안 바뀌고 사이트 모습도 그대로입니다. 읽을 때 켬 · 끔으로 풀어 두고(resolveShade),
 * 쓸 때는 옛 규칙과 다를 때만 적습니다(writeSlide). 관리 화면에서 새로 만든 장은 값이 없어 끔입니다.
 *
 * 깊이는 콜론 수로 나눕니다 — ::: 행, :: 열, : 장.
 * 장은 `![](…)` 줄이 열고, 다음 `![]` 를 만나면 다음 장으로 넘어갑니다.
 * 그래서 어느 장의 것인지가 줄 차례만으로 정해집니다.
 *
 * 자유 글은 앞에, 옵션은 끝 중괄호에 둡니다(::map 의 `주소 {z16}` 과 같은 모양).
 * 문구와 경로에는 공백·슬래시·한글이 들어오므로 옵션 자리에 못 넣습니다.
 * 다만 경로만은 공백이 없어(slugify 가 '-' 로 바꿉니다) 옵션에 둡니다.
 *
 * 값이 하나도 없는 장은 `:` 줄을 한 줄도 쓰지 않습니다 — 옛 글이
 * 한 글자도 달라지지 않아야 합니다.
 *
 * 문구 안의 줄바꿈은 한 줄 안에 `\n` 으로 적습니다(글자 그대로의 역슬래시는 `\\`).
 * `:text 첫 줄\n둘째 줄 {s42}` — 장의 줄 구조(`:` 줄 하나 = 요소 하나)를 그대로 두려는 것입니다.
 * 버튼은 한 줄이라 풀지 않습니다.
 * ---------------------------------------------------------------- */

const SLIDE_AT = new Set([
  'top-left', 'top', 'top-right',
  'mid-left', 'mid', 'mid-right',
  'bottom-left', 'bottom', 'bottom-right',
])
const SLIDE_AT_DEFAULT = 'mid'

/** 끝의 중괄호만 옵션으로 뗍니다. 문구 가운데의 중괄호는 글자 그대로 남습니다 */
const splitOpts = (s) => {
  const m = s.match(/^(.*?)\s*\{([^}]*)\}\s*$/)
  return m ? { text: m[1].trim(), opts: m[2] } : { text: s.trim(), opts: '' }
}

/**
 * 옵션 토큰. 색·크기·굵기·바탕색·버튼 글자색·경로. 규칙은 slideOpts 와 같은 결입니다.
 *
 * w400·w700 은 굵기입니다. `::slides` 줄의 w800(가로폭)과 글자는 같지만
 * 그 줄과 이 줄은 서로 안 섞입니다 — 여기는 `:text`·`:btn` 전용입니다.
 * 넣어둔 글꼴이 400·700 둘뿐이라 그 밖의 값은 받지 않습니다.
 * 브라우저가 임의로 메우면 화면마다 굵기가 달라집니다.
 */
function slideBits(raw) {
  const o = { unknown: [] }
  for (const t of String(raw ?? '').trim().split(/\s+/)) {
    if (!t) continue
    let m
    if ((m = t.match(/^w(\d{3})$/))) {
      if (m[1] === '400' || m[1] === '700') o.weight = Number(m[1])
      else o.unknown.push(t)
    }
    else if ((m = t.match(/^s(\d{1,3})$/))) o.size = Number(m[1])
    else if ((m = t.match(/^bg(#[0-9a-fA-F]{3,8})$/))) o.bg = m[1]
    else if ((m = t.match(/^fg(#[0-9a-fA-F]{3,8})$/))) o.fg = m[1]
    else if ((m = t.match(/^(#[0-9a-fA-F]{3,8})$/))) o.color = m[1]
    // 자리에서 그만큼 더 밀기. 요소마다 따로 갖습니다.
    // 음수를 받는 유일한 토큰이라 자릿수 규칙이 위와 다릅니다
    else if ((m = t.match(/^x(-?\d{1,4})$/))) { if (Number(m[1])) o.dx = Number(m[1]) }
    else if ((m = t.match(/^y(-?\d{1,4})$/))) { if (Number(m[1])) o.dy = Number(m[1]) }
    else if (t.startsWith('/')) o.href = t
    else o.unknown.push(t)
  }
  return o
}

/**
 * `:` 줄 하나를 장에 붙입니다.
 *
 * 넘치거나 모르는 값은 조용히 버리지 않고 알립니다 — 화면에서는
 * 「적었는데 안 나온다」로만 보여서 어디가 잘못됐는지 알 길이 없습니다.
 */
function slideLine(slide, line, nth, warn) {
  const m = line.match(/^:(at|text|btn|video|shade)\b\s*(.*)$/)
  if (!m) { warn(`슬라이드 ${nth}번째 장 — 모르는 표기라 버립니다: ${line}`); return }
  const rest = m[2].trim()

  if (m[1] === 'shade') {
    if ('shade' in slide) { warn(`슬라이드 ${nth}번째 장 — :shade 는 하나뿐입니다. 뒤엣것은 버립니다: ${line}`); return }
    if (rest === '' || rest === 'on') slide.shade = true
    else if (rest === 'off') slide.shade = false
    else warn(`슬라이드 ${nth}번째 장 — :shade 뒤에는 off 만 씁니다. 버립니다: ${line}`)
    return
  }

  /* 배경 영상. 소리 없이 도는 배경이라 표지 그림 위에 덮입니다 —
   * 장을 여는 것은 여전히 `![](…)` 줄이고 그 그림이 표지입니다.
   * 브라우저가 다 같이 트는 것은 mp4·webm 둘뿐이라 나머지는 받지 않습니다 */
  if (m[1] === 'video') {
    if (slide.video) { warn(`슬라이드 ${nth}번째 장 — :video 는 하나뿐입니다. 뒤엣것은 버립니다: ${rest}`); return }
    if (!rest) { warn(`슬라이드 ${nth}번째 장 — :video 에 파일이 없어 버립니다`); return }
    if (!/\.(mp4|webm)$/i.test(rest)) {
      warn(`슬라이드 ${nth}번째 장 — 배경 영상은 mp4·webm 만 됩니다. 버립니다: ${rest}`)
      return
    }
    slide.video = rest
    return
  }

  if (m[1] === 'at') {
    if (slide.at) { warn(`슬라이드 ${nth}번째 장 — :at 은 하나뿐입니다. 뒤엣것은 버립니다: ${rest}`); return }
    const { text: where, opts } = splitOpts(rest)
    if (SLIDE_AT.has(where)) slide.at = where
    else {
      warn(`슬라이드 ${nth}번째 장 — 모르는 자리라 가운데로 둡니다: ${where || '(빈 값)'}`)
      slide.at = SLIDE_AT_DEFAULT
    }
    /* 옛 표기의 밀기. 예전에는 이 한 값이 문구 둘과 버튼을 한 덩어리로
     * 밀었습니다. 지금은 요소마다 갖지만, 옛 글을 그대로 읽어야 하므로
     * 여기 담아 두었다가 장을 다 읽은 뒤 세 요소로 흩습니다(spreadSlideNudge).
     * 다시 쓸 때는 새 자리(:text·:btn 의 x·y)로 나갑니다 */
    const bad = []
    for (const t of String(opts ?? '').trim().split(/\s+/)) {
      if (!t) continue
      let g
      if ((g = t.match(/^x(-?\d{1,4})$/))) { if (Number(g[1])) slide.atDx = Number(g[1]) }
      else if ((g = t.match(/^y(-?\d{1,4})$/))) { if (Number(g[1])) slide.atDy = Number(g[1]) }
      else bad.push(t)
    }
    if (bad.length) warn(`슬라이드 ${nth}번째 장 — 모르는 표기라 버립니다: {${bad.join(' ')}}`)
    return
  }

  let { text, opts } = splitOpts(rest)
  if (!text) { warn(`슬라이드 ${nth}번째 장 — 글이 없어 버립니다: ${line}`); return }
  const bits = slideBits(opts)
  // 끝의 중괄호는 옵션 자리입니다. 글의 일부였다면 여기서 사라지므로 알립니다
  if (bits.unknown.length) {
    warn(`슬라이드 ${nth}번째 장 — 모르는 표기라 버립니다: {${bits.unknown.join(' ')}}`)
  }

  if (m[1] === 'text') {
    slide.texts ??= []
    text = unescapeText(text)
    if (slide.texts.length >= 2) {
      warn(`슬라이드 ${nth}번째 장 — :text 는 두 개까지입니다. 셋째부터 버립니다: ${text}`)
      return
    }
    slide.texts.push({
      text,
      ...(bits.color ? { color: bits.color } : {}),
      ...(bits.size ? { size: bits.size } : {}),
      ...(bits.weight ? { weight: bits.weight } : {}),
      ...(bits.dx ? { dx: bits.dx } : {}),
      ...(bits.dy ? { dy: bits.dy } : {}),
    })
    return
  }

  if (slide.btn) { warn(`슬라이드 ${nth}번째 장 — :btn 은 하나뿐입니다. 뒤엣것은 버립니다: ${text}`); return }
  slide.btn = {
    text,
    ...(bits.href ? { href: bits.href } : {}),
    ...(bits.bg ? { bg: bits.bg } : {}),
    ...(bits.fg ? { fg: bits.fg } : {}),
    ...(bits.size ? { size: bits.size } : {}),
    ...(bits.weight ? { weight: bits.weight } : {}),
    ...(bits.dx ? { dx: bits.dx } : {}),
    ...(bits.dy ? { dy: bits.dy } : {}),
  }
}

/**
 * 옛 표기 흡수 — `:at {x y}` 하나를 문구 둘과 버튼에 같은 값으로 흩습니다.
 *
 * 장을 다 읽은 뒤에 부릅니다. `:at` 줄이 `:text` 보다 뒤에 올 수도 있어
 * 읽는 도중에는 나눠 줄 대상이 다 모이지 않습니다.
 *
 * 제 값이 있는 요소는 건드리지 않습니다 — 새 표기가 옛 표기에 덮이면
 * 고쳐 놓은 자리가 조용히 되돌아갑니다.
 */
function spreadSlideNudge(slide) {
  const dx = Number(slide.atDx) || 0
  const dy = Number(slide.atDy) || 0
  delete slide.atDx
  delete slide.atDy
  if (!dx && !dy) return
  for (const el of [...(slide.texts ?? []), slide.btn]) {
    if (!el) continue
    if (dx && !el.dx) el.dx = dx
    if (dy && !el.dy) el.dy = dy
  }
}

/** 어두운 막의 옛 규칙 — 문구가 있으면 켬. 값이 없는 장을 읽을 때와, 쓸 때 적을지 가를 때 씁니다 */
const shadeByDefault = (im) => (im.texts ?? []).some((t) => String(t?.text ?? '').trim())

/** 값이 없는 장의 막을 옛 규칙으로 풀어 둡니다. 화면 · 사이트는 이 값만 봅니다.
 *  글자가 하나도 없는 장의 `:shade` 는 깔 상자가 없고 다시 쓸 때 빠지므로 알립니다 */
function resolveShade(im, nth, warn) {
  if (!('shade' in im)) { im.shade = shadeByDefault(im); return }
  if (im.shade && !shadeByDefault(im) && !String(im.btn?.text ?? '').trim()) {
    warn(`슬라이드 ${nth}번째 장 — 문구도 버튼도 없어 :shade(어두운 막)가 쓰이지 않습니다`)
  }
}

/** 문구의 줄바꿈 ↔ `\n`. 역슬래시를 먼저 겹쳐야 「글자 \ + n」과 줄바꿈이 섞이지 않습니다 */
const escapeText = (s) => s.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n')
const unescapeText = (s) => s.replace(/\\(\\|n)/g, (_, c) => (c === 'n' ? '\n' : '\\'))

/** 장 하나를 줄들로. 붙은 것이 없으면 `![](…)` 한 줄뿐입니다 */
function writeSlide(im) {
  // 문구가 중괄호로 끝나면 다시 읽을 때 옵션으로 잘립니다. 빈 중괄호를 달아
  // 「여기까지가 글」이라고 못을 박습니다 — 왕복이 어긋나는 것보다 낫습니다
  const line = (mark, text, tokens) => {
    const t = tokens.filter(Boolean)
    if (!t.length && /\}$/.test(text)) return `${mark} ${text} {}`
    return t.length ? `${mark} ${text} {${t.join(' ')}}` : `${mark} ${text}`
  }

  // 밀기는 요소마다 붙습니다. 0 이면 적지 않습니다 —
  // 안 민 것과 0 만큼 민 것은 같은 상태입니다
  const nudge = (o) => [
    Number(o?.dx) ? `x${Math.round(Number(o.dx))}` : null,
    Number(o?.dy) ? `y${Math.round(Number(o.dy))}` : null,
  ]

  const out = [`![](${im.ref})`]
  if (im.video) out.push(`:video ${im.video}`)
  // :at 은 아홉 자리만 갖습니다
  if (im.at) out.push(`:at ${im.at}`)
  for (const t of (im.texts ?? []).slice(0, 2)) {
    const text = String(t?.text ?? '').trim()
    if (!text) continue
    out.push(line(':text', escapeText(text), [
      t.size ? `s${Math.round(t.size)}` : null,
      t.weight ? `w${Math.round(t.weight)}` : null,
      t.color || null,
      ...nudge(t),
    ]))
  }
  const b = im.btn
  if (b && String(b.text ?? '').trim()) {
    out.push(line(':btn', String(b.text).trim(), [
      b.href || null,
      b.bg ? `bg${b.bg}` : null,
      b.fg ? `fg${b.fg}` : null,
      b.size ? `s${Math.round(b.size)}` : null,
      b.weight ? `w${Math.round(b.weight)}` : null,
      ...nudge(b),
    ]))
  }
  // 막은 글자가 있을 때만 뜻이 있고, 옛 규칙과 다를 때만 적습니다. 값이 없으면(화면이 새로 만든 장) 끔
  const hasCopy = shadeByDefault(im) || Boolean(String(im.btn?.text ?? '').trim())
  const on = im.shade === true
  if (hasCopy && on !== shadeByDefault(im)) out.push(on ? ':shade' : ':shade off')
  return out.join('\n')
}

function slideOpts(raw) {
  const o = SLIDE_DEFAULT()
  for (const t of String(raw ?? '').trim().split(/\s+/)) {
    if (!t) continue
    let m
    if ((m = t.match(/^w(\d{2,5})$/))) o.w = Number(m[1])
    else if (t === 'full') o.full = true
    else if ((m = t.match(/^mt(\d{1,4})$/))) o.mt = Number(m[1])
    else if ((m = t.match(/^h(\d{2,5})$/))) o.h = Number(m[1])
    else if ((m = t.match(/^t(\d{1,7})$/))) o.interval = Number(m[1])
    else if (t === 'auto') o.auto = true
    else if (t === 'noloop') o.loop = false
    else if (t === 'noarrows') o.arrows = false
    else if (t === 'nodots') o.dots = false
    else if ((m = t.match(/^bg(#[0-9a-fA-F]{3,8})$/))) o.bg = m[1]
  }
  // 화면 전체면 고정 폭은 쓰이지 않습니다. 여기서 지워 두면
  // 읽은 모양과 쓰는 모양이 같아집니다
  if (o.full) o.w = 0
  // 자동으로 넘길 때만 간격이 뜻을 갖습니다. 너무 짧으면 읽을 틈이 없어 올립니다
  if (o.auto && o.interval < 3000) o.interval = 3000
  return o
}

const writeSlideOpts = (c) => {
  const d = SLIDE_DEFAULT()
  const t = []
  // 화면 전체면 고정 폭은 뜻이 없으므로 적지 않습니다
  if (c.full === true) t.push('full')
  else if (Number(c.w) > 0) t.push(`w${Math.round(Number(c.w))}`)
  if (Number(c.mt) > 0) t.push(`mt${Math.round(Number(c.mt))}`)
  t.push(`h${Math.round(Number(c.h) || d.h)}`)
  if (c.auto === true) t.push('auto')
  t.push(`t${Math.max(0, Math.round(Number(c.interval ?? d.interval)))}`)
  if (c.loop === false) t.push('noloop')
  if (c.arrows === false) t.push('noarrows')
  if (c.dots === false) t.push('nodots')
  if (c.bg) t.push(`bg${c.bg}`)
  return ` {${t.join(' ')}}`
}

/**
 * 포트폴리오 열. 프로젝트 카드나 그림을 골라 내는 자리입니다.
 *
 *   ::portfolio {category n6}
 *   # 최근 작업
 *   의료기기, 커피
 *
 * 무엇을 낼지는 둘 중 하나입니다 — category(고른 카테고리) ·
 * main(이미지에 메인 노출로 체크한 것).
 *
 * 대표작(featured)은 없앴습니다. 카테고리를 고르고 제목을 「대표작」으로 주면
 * 같은 결과가 나오는데, 축이 둘이면 어느 쪽으로 골랐는지 화면만 보고 알 수 없습니다.
 * 옛 글의 {featured} 는 category 로 떨어지고, 고른 카테고리가 없으므로
 * 아래 검사가 경고로 잡습니다.
 *
 * 본문 줄은 둘입니다. # 로 시작하는 줄이 격자 위에 낼 제목이고,
 * 나머지 한 줄이 카테고리 목록입니다(category 일 때만).
 * 둘 다 공백이 들어가는 글이라 옵션 자리에 못 넣습니다 —
 * 옵션은 공백으로 갈려서 「의료 기기」 가 두 개로 쪼개집니다.
 *
 * n6 은 앞에서부터 6개까지만 냅니다. 없으면 전부입니다 —
 * 0 을 「전부」로 쓰면 「하나도 안 냄」과 구별되지 않으므로 아예 안 적습니다.
 * 정렬은 연·월 내림차순이 기본이고, 오래된 순일 때만 old 를 적습니다.
 *
 * 이름(카드의 제목 줄, 그림 아래 이름)은 켜진 것이 기본이라 끌 때만 noname 을 적습니다.
 * nohead 는 제목 글은 남겨두고 내보내지만 않을 때입니다 —
 * 껐다고 쳐 둔 글을 지워버리면 다시 켤 때 다시 쳐야 합니다.
 */
const PF_SOURCES = new Set(['category', 'main'])

function pfOpts(raw, body) {
  const t = String(raw ?? '').trim().split(/\s+/).filter(Boolean)
  const source = t.find((x) => PF_SOURCES.has(x)) ?? 'category'
  const lines = (body ?? []).map((l) => l.trim()).filter(Boolean)
  const head = lines.find((l) => l.startsWith('#')) ?? ''
  const line = lines.find((l) => !l.startsWith('#')) ?? ''
  const n = t.map((x) => x.match(/^n(\d{1,3})$/)).find(Boolean)
  const heading = head.replace(/^#+\s*/, '').trim()
  return {
    source,
    cats: source === 'category' ? line.split(',').map((s) => nfc(s.trim())).filter(Boolean) : [],
    limit: n ? Number(n[1]) : 0,
    heading,
    showHeading: Boolean(heading) && !t.includes('nohead'),
    showName: !t.includes('noname'),
    order: t.includes('old') ? 'old' : 'new',
  }
}

const writePf = (c) => {
  const source = PF_SOURCES.has(c.source) ? c.source : 'category'
  const t = [source]
  const n = Math.round(Number(c.limit) || 0)
  if (n > 0) t.push(`n${Math.min(n, 999)}`)
  const heading = String(c.heading ?? '').replace(/^#+\s*/, '').trim()
  if (heading && c.showHeading === false) t.push('nohead')
  if (c.showName === false) t.push('noname')
  if (c.order === 'old') t.push('old')

  const lines = []
  if (heading) lines.push(`# ${heading}`)
  if (source === 'category') {
    const cats = (c.cats ?? []).map((s) => String(s).trim()).filter(Boolean).join(', ')
    if (cats) lines.push(cats)
  }
  return [`::portfolio {${t.join(' ')}}`, ...lines].join('\n')
}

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
/** 가격 — 프로젝트 note.md 의 price 한 줄. 정리 규칙의 주인은 여기 하나(그리는 꼴 「120,000원」은 source.js 의 priceLabel).
 *  숫자만이면(쉼표 · 빈칸 · 앞의 ₩ · 뒤의 원은 걸러서 봄) { amount }, 아니면 쓴 글 그대로 { text }, 비었으면 null.
 *  연 · 월처럼 조용히 바꾸지 않습니다 — 「12만 원~」 · 「가격 문의」 · 「품절」은 손대지 않고 그대로. 「0」은 0원 */
function normalizePrice(v) {
  if (v == null || typeof v === 'object' || typeof v === 'boolean') return null
  const s = String(v).trim()
  if (!s) return null
  const m = s.replace(/\s+/g, '').match(/^₩?([\d,]+)원?$/)
  const digits = m ? m[1].replace(/,/g, '') : ''
  return /^\d+$/.test(digits) ? { amount: Number(digits) } : { text: s }
}

/** 상세 설명 블록에 낼 것이 하나라도 있는가(「케이스」) — 관리 서버 savePage 의 blocksHaveContent 와 같은 판단(그쪽은 화면 꼴의 블록을 봄) */
function detailHasContent(blocks) {
  const text = (h) => String(h ?? '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim()
  return (blocks ?? []).some((b) => (b.cells ?? []).some((c) => c.kind === 'text' ? text(c.html) !== ''
    : c.kind === 'image' ? Boolean(c.ref)
      : c.kind === 'slideshow' ? (c.images ?? []).length > 0
        : c.kind === 'map' ? String(c.addr ?? '').trim() !== ''
          : true))
}

/* 배경 단계로 고를 수 있는 값. 이름은 site.css 의 .stage-* 와 짝입니다 */
const FOOTER_STAGES = new Set(['dark', 'ink', 'paper'])

/** 카카오톡 채널 1:1 채팅 주소 — 연락처의 「카카오톡 채널 주소」 칸에서 만듭니다. 이 규칙의 주인은 여기 하나
 *  (관리 화면이 칸 아래에 「어디로 가는지」를 보일 때도 관리 서버가 이것을 부릅니다).
 *  받는 꼴: `pf.kakao.com/_아이디` · 앞에 http(s):// · 끝에 /chat · 끝 / · `_아이디` 만 — 모두 https://pf.kakao.com/_아이디/chat.
 *  카카오 SDK 가 채팅 연결에 쓰는 주소가 이 꼴입니다(채널 공개 ID 는 채널 홈 주소의 pf.kakao.com/ 뒤). 그 밖(? 붙은 것 · 다른 주소)은 '' */
function kakaoChatUrl(v) {
  const m = String(v ?? '').trim().match(/^(?:(?:https?:\/\/)?pf\.kakao\.com\/)?(_[A-Za-z0-9]+)(?:\/chat)?\/?$/i)
  return m ? `https://pf.kakao.com/${m[1]}/chat` : ''
}

/* 칸 머리. 아는 다섯만이 아니라 `::낱말` 전부에서 끊습니다.
 * 모르는 머리를 머리로 안 보면 앞 칸의 본문이 되어, 그림이 엉뚱한 이미지 칸에
 * 딸려 가거나 날 글자가 글 칸째 사이트에 나갑니다. 대소문자는 가립니다 —
 * `::Image` 는 모르는 종류입니다 */
const CELL_HEAD = /^::([A-Za-z]\w*)\b\s*(?:\{([^}]*)\})?/
const KNOWN_CELLS = new Set(['text', 'image', 'map', 'slides', 'portfolio'])

/**
 * 모르는 종류의 칸은 버리지 않고 `{ kind: 'unknown', name, raw }` 로 돌려줍니다.
 * raw 는 머리 줄과 본문 원문 그대로이고 serializeBlocks 가 그대로 되씁니다.
 * 관리 화면에서 열고 저장해도 원본이 남게 하려는 것입니다 — 버리면 저장할 때
 * 파일에서 지워집니다. 사이트로는 안 나갑니다(scanPages 가 빼면서 경고합니다).
 */
export function parseBlocks(body, warn = () => {}) {
  const out = []
  const lines = String(body).split('\n')
  let text = [], run = [], fence = null, buf = [], fenceNo = 0

  const cellsFromImages = (imgs) => imgs.map((i) => ({ kind: 'image', ...i }))
  const row = (cols, cells, stage) => {
    if (!cells.length) return
    // 슬라이드쇼가 든 행은 1열입니다. 옆에 다른 열이 있으면 슬라이드가
    // 열 폭에 눌려 무엇을 보여주려는 것인지 알 수 없습니다
    const slide = cells.find((c) => c.kind === 'slideshow')
    if (slide) { out.push({ type: 'row', cols: 1, cells: [slide], ...(stage ? { stage } : {}) }); return }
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
    // 머리와 빈 줄 말고 실제 내용이 있었는가 — 아래 「결과 0개」 경고에 씁니다
    const hadContent = buf.some((l) => l.trim() && !CELL_HEAD.test(l.trim()))
    const nothingOut = () => {
      if (hadContent && !cells.length) {
        warn(`${fenceNo}번째 블록(:::${fence})에 내용이 있었는데 나갈 칸이 하나도 안 나왔습니다. 이 블록은 빠집니다`)
      }
    }

    if (m || buf.some((l) => CELL_HEAD.test(l.trim()))) {
      let kind = null, body = [], opts = '', headLine = ''
      const push = () => {
        if (!kind) return
        if (!KNOWN_CELLS.has(kind)) {
          cells.push({ kind: 'unknown', name: kind, raw: [headLine, ...body].join('\n') })
        } else if (kind === 'slides') {
          const imgs = []
          for (const l of body) {
            const im = l.match(IMG_LINE)
            if (im) { imgs.push({ ref: im[2].trim(), alt: im[1] }); continue }
            const t = l.trim()
            if (!t.startsWith(':')) continue          // 예나 지금이나 그냥 지나갑니다
            if (!imgs.length) { warn(`슬라이드 — 첫 장보다 앞에 와서 붙을 장이 없습니다. 버립니다: ${t}`); continue }
            slideLine(imgs[imgs.length - 1], t, imgs.length, warn)
          }
          // 옛 표기의 덩어리 밀기를 요소마다로 흩습니다. 장을 다 읽은 뒤라야
          // :at 이 :text 보다 뒤에 온 글도 같은 결과가 됩니다
          imgs.forEach((im, i) => { spreadSlideNudge(im); resolveShade(im, i + 1, warn) })
          if (imgs.length) cells.push({ kind: 'slideshow', images: imgs.slice(0, SLIDE_MAX), ...slideOpts(opts) })
        } else if (kind === 'portfolio') {
          cells.push({ kind: 'portfolio', ...pfOpts(opts, body) })
        } else if (kind === 'text') {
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
        const k = l.trim().match(CELL_HEAD)
        if (k) { push(); kind = k[1]; opts = k[2] ?? ''; headLine = l; continue }
        body.push(l)
      }
      push()
      nothingOut()
      row(m ? Number(m[1]) : Math.min(cells.length, 3), cells, stage)
    } else {
      // 옛 형식: :::stage-dark / :::compare
      const imgs = buf.map((l) => l.match(IMG_LINE)).filter(Boolean)
        .map((im) => ({ alt: im[1], ref: im[2].trim(), ...imgOpts(im[3]) }))
      const [kind, old] = head.split('-')
      cells.push(...cellsFromImages(imgs))
      nothingOut()
      row(kind === 'compare' ? 2 : Math.min(imgs.length, 3), cells, old ?? stage)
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
    if (open) { flushRun(); flushText(); fence = open[1]; buf = []; fenceNo += 1; continue }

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
    // 슬라이드쇼가 있으면 그 열 하나만, 1열로 씁니다 (parseBlocks 와 같은 규칙)
    const slide = cells.find((c) => c.kind === 'slideshow')
    const use = slide ? [slide] : cells
    const cols = slide ? 1 : (b.cols ?? 1)

    const body = use.map((c) => {
      if (c.kind === 'slideshow') {
        const imgs = (c.images ?? []).slice(0, SLIDE_MAX)
          .filter((im) => String(im?.ref ?? '').trim())
          .map(writeSlide).join('\n')
        return `::slides${writeSlideOpts(c)}\n${imgs}`
      }
      // 모르는 종류는 읽은 원문 그대로. 한 글자도 다듬지 않아야 왕복이 깨지지 않습니다
      if (c.kind === 'unknown') return String(c.raw ?? '')
      if (c.kind === 'portfolio') return writePf(c)
      if (c.kind === 'text') return `::text\n${String(c.html ?? '').trim()}`
      if (c.kind === 'map') return `::map\n${String(c.addr ?? '').trim()} {z${c.zoom ?? 16}}`
      return `::image\n![](${c.ref})${writeOpts(c)}`
    }).join('\n')
    out.push(`:::row-${cols}${b.stage ? ' ' + b.stage : ''}\n${body}\n:::`)
  }
  return out.join('\n\n') + '\n'
}

/* ── 슬라이드 문구의 줄 폭 ─────────────────────────────────────────
 *
 * 사이트는 문구를 자동으로 줄바꿈하지 않습니다. 넣은 줄바꿈만 줄을 바꾸고, 한 줄이 글 상자보다 길면
 * 그 장의 글자를 줄여 맞춥니다(Slideshow.astro). 그 계산에 쓰는 줄 폭(em)을 여기서 잽니다 —
 * 저장소가 들고 다니는 Pretendard(public/fonts, 400 · 700)의 글자 폭 표를 직접 읽습니다.
 * 글꼴에 없는 글자(이모지 등)는 다른 글꼴로 그려지므로 넉넉히 MISSING_EM 으로 셉니다.
 * 글꼴을 못 읽으면 어림값(한글 0.95 · 그 밖 0.62)으로 재고 한 번 알립니다 — 글자가 조금 더 작거나 커질 뿐 깨지지 않습니다
 * ------------------------------------------------------------------ */
const FONT_DIR = fileURLToPath(new URL('../public/fonts/', import.meta.url))
const FONT_FILES = { 400: 'Pretendard-Regular.subset.woff2', 700: 'Pretendard-Bold.subset.woff2' }
const MISSING_EM = 1.25
const WOFF2_TAGS = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ',
  'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC',
  'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat',
  'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill']

/** WOFF2 글꼴에서 글자 → 폭(em) 함수를 만듭니다. 글꼴에 없는 글자는 null */
function woff2Advance(buf) {
  if (buf.toString('latin1', 0, 4) !== 'wOF2') throw new Error('WOFF2 가 아닙니다')
  const numTables = buf.readUInt16BE(12)
  const compressed = buf.readUInt32BE(20)
  let p = 48
  const base128 = () => {
    let v = 0
    for (let i = 0; i < 5; i++) { const b = buf[p++]; v = v * 128 + (b & 0x7f); if (!(b & 0x80)) return v }
    throw new Error('표 목록을 못 읽었습니다')
  }
  const dir = []
  for (let i = 0; i < numTables; i++) {
    const flags = buf[p++]
    const tag = (flags & 0x3f) === 63 ? buf.toString('latin1', p, (p += 4)) : WOFF2_TAGS[flags & 0x3f]
    const ver = flags >> 6
    const orig = base128()
    // glyf · loca 는 변환 0 이 「바꿈」, 나머지는 0 이 「안 바꿈」
    const transformed = tag === 'glyf' || tag === 'loca' ? ver === 0 : ver !== 0
    dir.push({ tag, len: transformed ? base128() : orig, transformed })
  }
  const data = brotliDecompressSync(buf.subarray(p, p + compressed))
  const t = {}
  let off = 0
  for (const d of dir) { t[d.tag] = { off, transformed: d.transformed }; off += d.len }

  const upem = data.readUInt16BE(t.head.off + 18)
  const nh = data.readUInt16BE(t.hhea.off + 34)
  // 변환된 hmtx 는 깃발 한 바이트 뒤에 폭만 이어지고, 그대로면 (폭, 왼쪽 여백) 4 바이트씩
  const adv = (gid) => {
    const g = Math.min(gid, nh - 1)
    return t.hmtx.transformed ? data.readUInt16BE(t.hmtx.off + 1 + g * 2) : data.readUInt16BE(t.hmtx.off + g * 4)
  }
  // 문자표 — 형식 12(전 범위)가 있으면 그것, 없으면 4(BMP)
  const c = t.cmap.off
  let f4 = null, f12 = null
  for (let i = 0, n = data.readUInt16BE(c + 2); i < n; i++) {
    const r = c + 4 + i * 8
    const sub = c + data.readUInt32BE(r + 4)
    const fmt = data.readUInt16BE(sub)
    if (fmt === 12) f12 ??= sub
    if (fmt === 4) f4 ??= sub
  }
  const glyph = (cp) => {
    if (f12 !== null) {
      for (let i = 0, n = data.readUInt32BE(f12 + 12); i < n; i++) {
        const g = f12 + 16 + i * 12
        const a = data.readUInt32BE(g), b = data.readUInt32BE(g + 4)
        if (cp >= a && cp <= b) return data.readUInt32BE(g + 8) + (cp - a)
      }
      return 0
    }
    if (f4 === null || cp > 0xffff) return 0
    const seg = data.readUInt16BE(f4 + 6) / 2
    const ends = f4 + 14, starts = ends + seg * 2 + 2, deltas = starts + seg * 2, ranges = deltas + seg * 2
    for (let i = 0; i < seg; i++) {
      if (cp > data.readUInt16BE(ends + i * 2)) continue
      const start = data.readUInt16BE(starts + i * 2)
      if (cp < start) return 0
      const delta = data.readInt16BE(deltas + i * 2), ro = data.readUInt16BE(ranges + i * 2)
      if (!ro) return (cp + delta) & 0xffff
      const gi = data.readUInt16BE(ranges + i * 2 + ro + (cp - start) * 2)
      return gi ? (gi + delta) & 0xffff : 0
    }
    return 0
  }
  const memo = new Map()
  return (cp) => {
    if (!memo.has(cp)) { const g = glyph(cp); memo.set(cp, g ? adv(g) / upem : null) }
    return memo.get(cp)
  }
}

let fontWidths = null
/** 두 굵기의 폭 함수. 한 번만 읽습니다 */
async function loadFontWidths(warn) {
  if (fontWidths) return fontWidths
  try {
    fontWidths = {}
    for (const [w, f] of Object.entries(FONT_FILES)) fontWidths[w] = woff2Advance(await readFile(path.join(FONT_DIR, f)))
  } catch (e) {
    warn(`슬라이드 문구의 폭을 잴 글꼴을 못 읽어 어림값으로 맞춥니다(${e.message})`)
    const guess = (cp) => (cp >= 0xac00 && cp <= 0xd7a3 ? 0.95 : 0.62)
    fontWidths = { 400: guess, 700: guess }
  }
  return fontWidths
}

/**
 * 문구 한 개의 줄마다 [400 폭, 700 폭, 글자 수] — 폭은 em, 글자 사이 간격(letter-spacing)은 빼고.
 * 굵기 · 간격 · 크기는 그리는 쪽(Slideshow.astro)이 정하므로 둘 다 재서 넘깁니다
 */
function textLines(text, fw) {
  return String(text ?? '').split('\n').map((line) => {
    const cps = [...line].map((ch) => ch.codePointAt(0))
    const em = (w) => cps.reduce((sum, cp) => sum + (fw[w](cp) ?? MISSING_EM), 0)
    return [Number(em(400).toFixed(4)), Number(em(700).toFixed(4)), cps.length]
  })
}

function resolveRef(ref, mediaIndex) {
  const clean = nfc(ref).replace(/^@/, '').replace(/^\.\//, '')
  const hit = mediaIndex.get(clean)
  return hit ? { ...hit, ref: `@${clean}` } : { ref: `@${clean}`, missing: true }
}

async function scanPages(SRC, mediaIndex) {
  const fw = await loadFontWidths((m) => console.warn(m))
  const dir = path.join(SRC, PAGES_DIR)
  try { await access(dir) } catch { return [] }

  const entries = await readdir(dir, { withFileTypes: true })
  const pages = []

  for (const e of entries) {
    if (!e.isFile() || isHidden(e.name) || !/\.md$/i.test(e.name)) continue
    const raw = await readFile(path.join(dir, e.name), 'utf8')
    const { data, body } = parseFrontmatterWithMaps(raw)
    // 블록을 읽다 생긴 말은 여기서 모아 두고, 파일 이름은 main 이 붙입니다
    const notes = []
    const blocks = parseBlocks(body, (msg) => notes.push(msg))

    // 모르는 종류의 칸은 원본을 지키려고 담아 둔 것이라 사이트로는 안 보냅니다.
    // 빼는 자리에서 알립니다 — 말없이 빼면 「있었는데 없다」가 원인 없이 남습니다.
    // 칸이 다 빠진 행은 source.js 가 버립니다
    blocks.forEach((b, i) => {
      for (const c of b.cells ?? []) {
        if (c.kind === 'unknown') notes.push(`${i + 1}번째 행의 ::${c.name} 칸은 사이트에 나가지 않습니다`)
      }
      b.cells = (b.cells ?? []).filter((c) => c.kind !== 'unknown')
    })

    for (const b of blocks) {
      b.cells = (b.cells ?? []).map((c) => {
        if (c.kind === 'image') return { ...c, ...resolveRef(c.ref, mediaIndex) }
        // 슬라이드 한 장 한 장도 같은 규칙으로 풉니다. 안 풀면 없는 파일이
        // 그대로 배포 목록에 올라 빌드가 통째로 실패합니다
        if (c.kind === 'slideshow') {
          // 문구마다 줄 폭을 달아 둡니다 — 사이트가 글자를 줄여 한 줄에 맞출 때 씁니다
          return {
            ...c,
            images: (c.images ?? []).map((im) => ({
              ...im, ...resolveRef(im.ref, mediaIndex),
              ...(im.texts ? { texts: im.texts.map((t) => ({ ...t, lines: textLines(t.text, fw) })) } : {}),
            })),
          }
        }
        return c
      })
    }

    // 배경 영상은 원본 그대로 나갑니다. 폴더에 직접 넣은 큰 영상은 관리 화면의 20MB 검사를 안 거치므로
    // 여기서 알립니다 — 안 알리면 진만 사이트 배포가 통째로 실패하고 원인이 안 보입니다
    for (const [i, b] of blocks.entries()) {
      for (const c of b.cells ?? []) {
        if (c.kind !== 'slideshow') continue
        for (const [k, im] of (c.images ?? []).entries()) {
          if (!im.video) continue
          const rel = nfc(String(im.video)).replace(/^@/, '')
          const s = await stat(path.join(SRC, rel)).catch(() => null)
          if (s && s.size > VIDEO_MAX) {
            notes.push(`${i + 1}번째 행 슬라이드 ${k + 1}번째 장 — 배경 영상이 ${(s.size / 1048576).toFixed(1)}MB 입니다. `
              + `${VIDEO_MAX / 1048576}MB 를 넘으면 사이트 배포가 실패할 수 있습니다. 관리 화면으로 다시 올리면 웹용으로 줄어듭니다: ${rel}`)
          }
        }
      }
    }

    const missing = blocks.flatMap((b) => (b.cells ?? []).flatMap((c) =>
      c.kind === 'slideshow'
        ? (c.images ?? []).filter((im) => im.missing).map((im) => im.ref)
        : (c.missing ? [c.ref] : [])))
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
      unlisted: data.unlisted === true,
      cover: data.cover ? resolveRef(String(data.cover), mediaIndex) : null,
      blocks,
      blockNotes: notes,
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
    'unlisted: false',
    p.cover ? `cover: "@${p.dir}/${p.cover}"` : '',
    '---',
    '',
    p.summary || '한 줄 요약을 여기에 씁니다.',
    '',
  ].filter((l) => l !== undefined)

  for (const m of p.media) lines.push(`![${m.caption ?? ''}](@${p.dir}/${m.file})`)
  lines.push('')

  const outDir = path.join(SRC, PAGES_DIR)
  await mkdir(outDir, { recursive: true })
  const outFile = path.join(outDir, `${slugify(p.title) || 'page'}.md`)
  await writeFile(outFile, lines.join('\n'), 'utf8')

  console.log(`\n생성: ${outFile}`)
  console.log(`이미지 ${p.media.length}개를 넣어뒀습니다. 필요 없는 줄을 지우고 설명을 채우세요.\n`)
}

/* ------------------------------------------------------------------ */
/* 템플릿 다리                                                          */
/* ------------------------------------------------------------------ */

/* 쪽 파일(src/pages/)은 템플릿을 직접 부르지 않고 data/template.js 한 파일만 부릅니다.
 * 여기서 그 파일이 고른 템플릿 하나를 가리키게 하므로 빌드에는 그 템플릿만 들어갑니다 —
 * 모든 템플릿을 부르면 Astro 가 모든 템플릿의 CSS 를 모든 쪽에 싣고 서로 덮습니다.
 * 고르는 값은 site.json 의 template(없음 · "" = basic). astro.config.mjs 를 안 건드리는 길입니다(설치본에서 업데이트로 안 바뀌는 파일).
 *
 * 내용 폴더를 읽기 전에 씁니다 — content 가 없거나 비어서 scan 이 멈춰도 다리는 남아,
 * 그다음 단계가 「다리가 없다」가 아니라 진짜 이유로 멈춥니다.
 * 같으면 다시 쓰지 않습니다. 저장할 때마다 scan 이 도는데, 다시 쓰면 미리보기가 쪽 전체를 다시 읽습니다 */
const TEMPLATES_DIR = fileURLToPath(new URL('../src/templates/', import.meta.url))
export const DEFAULT_TEMPLATE = 'basic'

/** 템플릿 목록. 주인은 src/templates/ 의 폴더 하나 — index.js 가 든 폴더가 곧 템플릿이고, 관리 화면은 따로 목록을 들지 않습니다.
 *  이름 · 설명 · 작은 그림은 그 index.js 의 `export const meta = { … }`(JSON 꼴 — 따옴표 · 끝 쉼표 없음).
 *  index.js 는 .astro 를 내보내 node 가 import 할 수 없어서 글자로 읽습니다. meta 를 못 읽으면 폴더 이름으로 보입니다.
 *  기본이 늘 맨 앞 */
export async function listTemplates() {
  let dirs = []
  try { dirs = await readdir(TEMPLATES_DIR, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const d of dirs) {
    if (!d.isDirectory() || !/^[a-z0-9-]+$/.test(d.name)) continue
    let text
    try { text = await readFile(path.join(TEMPLATES_DIR, d.name, 'index.js'), 'utf8') } catch { continue }
    let meta = {}
    const m = text.match(/^export const meta = (\{[\s\S]*?\n\})/m)
    try { if (m) meta = JSON.parse(m[1]) } catch { /* 폴더 이름으로 */ }
    out.push({
      name: d.name,
      label: String(meta.label || d.name),
      description: String(meta.description || ''),
      // 작은 그림 — 그 템플릿 폴더 안의 파일 이름. 비면 관리 화면이 이름만 그립니다
      thumb: /^[\w.-]+\.(svg|png|webp|jpe?g)$/i.test(String(meta.thumb || '')) ? String(meta.thumb) : '',
      // 분위기 — 같은 템플릿의 색 · 여백 갈래(site.json 의 look). 첫째가 기본이라 그것은 빈 값으로 적습니다. 이름은 영문 소문자 · 숫자 · - 만
      looks: (Array.isArray(meta.looks) ? meta.looks : [])
        .filter((l) => l && /^[a-z0-9-]+$/.test(String(l.name || '')))
        .map((l) => ({
          name: String(l.name),
          label: String(l.label || l.name),
          description: String(l.description || ''),
          swatch: (Array.isArray(l.swatch) ? l.swatch : []).filter((c) => /^#[0-9a-f]{6}$/i.test(String(c))).slice(0, 3),
        })),
      // 글꼴 — 같은 템플릿의 글꼴 갈래(site.json 의 font). 분위기와 같은 규칙(첫째가 기본 · 빈 값으로 적음)
      fonts: (Array.isArray(meta.fonts) ? meta.fonts : [])
        .filter((f) => f && /^[a-z0-9-]+$/.test(String(f.name || '')))
        .map((f) => ({ name: String(f.name), label: String(f.label || f.name), description: String(f.description || '') })),
    })
  }
  return out.sort((a, b) => (b.name === DEFAULT_TEMPLATE) - (a.name === DEFAULT_TEMPLATE) || a.name.localeCompare(b.name))
}

/** site.json 의 template 을 읽어 쓸 템플릿을 정합니다. 모르는 이름은 조용히 바꾸지 않고 경고와 함께 기본으로(원칙 5) */
async function pickTemplate(srcDir) {
  let want = '', look = '', font = ''
  try {
    const j = JSON.parse(await readFile(path.join(srcDir, 'site.json'), 'utf8'))
    want = String(j.template ?? '').trim()
    look = typeof j.look === 'string' ? j.look.trim() : ''
    font = typeof j.font === 'string' ? j.font.trim() : ''
  } catch { /* 없으면 기본 */ }
  const list = await listTemplates()
  let name = DEFAULT_TEMPLATE, warning = ''
  if (want && want !== DEFAULT_TEMPLATE) {
    if (list.some((t) => t.name === want)) name = want
    else warning = `site.json 의 template 을 모릅니다: ${want} — 「기본」 템플릿으로 나갑니다`
  }
  const tpl = list.find((t) => t.name === name)
  const lk = pickChoice(tpl, 'looks', 'look', look), ft = pickChoice(tpl, 'fonts', 'font', font)
  return { name, warning, look: lk.value, lookWarning: lk.warning, font: ft.value, fontWarning: ft.warning }
}

/** 분위기(looks · site.json 의 look) · 글꼴(fonts · font) — 고른 템플릿의 목록에서. 첫째(기본)와 빈 값은 ''(사이트에 표시를 안 붙임 — 갈래가 생기기 전과 같은 쪽).
 *  갈래가 없는 템플릿이면 값은 조용히 안 씀(템플릿을 바꿔도 적힌 값은 남아 되돌아오면 이어짐). 있는데 모르는 이름이면 경고와 함께 기본 */
function pickChoice(tpl, listKey, key, want) {
  const list = tpl?.[listKey] ?? []
  if (!want || !list.length || want === list[0].name) return { value: '', warning: '' }
  if (list.some((l) => l.name === want)) return { value: want, warning: '' }
  return { value: '', warning: `site.json 의 ${key} 을 모릅니다: ${want} — 「${tpl.label}」의 「${list[0].label}」로 나갑니다` }
}

async function writeTemplateBridge(outFile, name = DEFAULT_TEMPLATE) {
  const file = path.join(path.dirname(outFile), 'template.js')
  // 윈도우에서도 import 경로는 / 로 — 역슬래시는 문자열 안에서 이스케이프로 읽힙니다
  let rel = path.relative(path.dirname(file), path.join(TEMPLATES_DIR, name, 'index.js')).split(path.sep).join('/')
  if (!rel.startsWith('.')) rel = './' + rel
  const text = `// scan.mjs 가 만듭니다 — 고쳐도 다음 scan 에 덮입니다. 고른 템플릿: ${name}\nexport * from '${rel}'\n`
  let cur = null
  try { cur = await readFile(file, 'utf8') } catch { /* 첫 실행 */ }
  if (cur === text) return
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, text, 'utf8')
}

/* ------------------------------------------------------------------ */
/* 실행                                                                */
/* ------------------------------------------------------------------ */

const LEVEL_LABEL = { case: '케이스', listed: '목록', archive: '아카이브' }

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
  const tpl = await pickTemplate(SRC)
  await writeTemplateBridge(OUT, tpl.name)

  let rootEntries
  try { rootEntries = await readdir(SRC, { withFileTypes: true }) }
  catch { console.error(`소스 폴더를 찾을 수 없습니다: ${SRC}`); process.exit(1) }

  const categories = [], projects = [], warnings = []
  if (tpl.warning) warnings.push(tpl.warning)
  if (tpl.lookWarning) warnings.push(tpl.lookWarning)
  if (tpl.fontWarning) warnings.push(tpl.fontWarning)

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
      for (const f of p.unreadable) {
        // HEIC 는 맥에서 관리 화면으로 넣으면 바꿔 줍니다(admin.mjs 의 heicToJpeg — 맥 sips). 그 길을 알려 줍니다
        const tip = /\.hei[cf]$/i.test(f) ? ' (HEIC 는 관리 화면으로 넣으면 자동으로 바뀝니다 — 맥)' : ''
        warnings.push(`사이트가 못 읽는 형식 — JPEG 나 PNG 로 저장해 주세요: ${c.name}/${d.name}/${f}${tip}`)
      }
      if (p.media.length === 0) { warnings.push(`${c.name}/${d.name} — 이미지 없음, 제외`); continue }
      if (!p.date) warnings.push(`${c.name}/${d.name} — 폴더명에 날짜 없음`)
      projects.push(p); catProjects.push(p.slug)
    }

    categories.push({
      slug: slugify(catMeta.slug || nfc(c.name)),
      dir: nfc(c.name),
      name: nfc(catMeta.name || c.name),
      description: catMeta.description || '',
      // 순서는 site.json 이 정합니다. category.md 에 옛 order 가 남아 있어도
      // 읽지 않습니다 — 두 곳에서 정하면 관리 화면에서 끌어 옮긴 순서가 되돌아갑니다
      order: 999,
      projects: catProjects,
    })
  }

  // site.json 에 없는 카테고리는 이름순으로 뒤에 붙습니다
  categories.sort((a, b) => a.name.localeCompare(b.name, 'ko'))
  projects.sort((a, b) => String(b.date).localeCompare(String(a.date)))

  // site.json 은 카테고리의 순서와 노출만 정합니다.
  // 이름의 주인은 category.md 의 name 하나입니다 — 두 곳에서 정하면
  // 대화상자에서 고친 이름이 site.json 의 옛 label 에 덮여 되돌아갑니다.
  // 옛 site.json 에 label 이 남아 있어도 읽지 않습니다
  let site = null
  try { site = JSON.parse(await readFile(path.join(SRC, 'site.json'), 'utf8')) } catch {}
  if (site && Array.isArray(site.categories)) {
    const rank = new Map(site.categories.map((c, i) => [nfc(c.dir), { i, visible: c.visible !== false }]))
    for (const c of categories) {
      const r = rank.get(c.dir)
      if (!r) continue
      c.order = r.i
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

  // site.json 의 home 은 없앴습니다. 첫 화면은 기본 페이지 중 home 인 것이 맡습니다.
  // 옛 파일에 남아 있어도 읽지 않고 내보내지도 않습니다
  if (site && 'home' in site) delete site.home

  // 분위기 — 읽은 값(pickTemplate)으로 바꿔 둡니다. 기본 · 분위기가 없는 템플릿이면 아예 빼서 쪽에 표시가 안 붙습니다(source.js → Base 의 data-look)
  if (site) {
    if (tpl.look) site.look = tpl.look
    else delete site.look
    if (tpl.font) site.font = tpl.font      // 글꼴도 같은 규칙(Base 의 data-font)
    else delete site.font
  }

  // 푸터의 배경 단계. 관리 화면이 고르는 값이라 손으로 고치지 않는 한 어긋나지
  // 않지만, 모르는 값을 그대로 내보내면 사이트에는 없는 클래스가 붙어
  // 「배경이 안 깔린다」로만 보입니다. 여기서 떨구고 이유를 남깁니다
  if (site?.footerStage && !FOOTER_STAGES.has(site.footerStage)) {
    warnings.push(`site.json 의 footerStage 를 모릅니다: ${site.footerStage} — 배경 없이 나갑니다`)
    delete site.footerStage
  }

  // 카카오톡 채팅 단추. 켰을 때만 주소를 만들어 실어 보냅니다(kakaoChatUrl) — 꺼 두면 아무것도 안 더해 사이트가 그대로입니다.
  // 켰는데 주소가 없거나 못 읽으면 단추는 안 나가고, 화면에서는 「단추가 없다」로만 보이므로 여기서 까닭을 남깁니다
  if (site?.kakaoChat === true) {
    const raw = String(site.contact?.kakao ?? '').trim()
    const url = kakaoChatUrl(raw)
    if (url) site.kakaoChatUrl = url
    else if (!raw) warnings.push('카카오톡 채팅 단추를 켰는데 연락처의 「카카오톡 채널 주소」가 비어 있습니다 — 단추가 안 나갑니다')
    else warnings.push(`카카오톡 채널 주소를 읽지 못했습니다: ${raw} — pf.kakao.com/_ 로 시작하는 채널 주소를 넣어 주세요. 단추가 안 나갑니다`)
  }

  // 상품 소개형 — 상세의 「문의하기」가 갈 곳은 연락처(전화 · 카카오톡 채널 · 메일) 중 채운 것. 카카오톡은 떠 있는 단추를 꺼 두어도 씁니다(contactKakaoUrl).
  // 다른 템플릿은 이 값을 안 그려 싣지 않습니다. 셋 다 비면 「문의하기」가 없는 상품 쪽이 되는데 화면에서는 「없다」로만 보이므로 여기서 까닭을 남깁니다
  if (tpl.name === 'product' && site) {
    const c = site.contact ?? {}
    const kraw = String(c.kakao ?? '').trim()
    const kurl = kakaoChatUrl(kraw)
    if (kurl) site.contactKakaoUrl = kurl
    else if (kraw && site.kakaoChat !== true) warnings.push(`카카오톡 채널 주소를 읽지 못했습니다: ${kraw} — pf.kakao.com/_ 로 시작하는 채널 주소를 넣어 주세요. 상품 쪽 문의 상자에 카카오톡이 안 나옵니다`)
    if (!kurl && !String(c.phone ?? '').trim() && !String(c.email ?? '').trim()) {
      warnings.push('상품 소개형인데 사이트 설정의 연락처(전화 · 카카오톡 채널 · 메일)가 모두 비어 있습니다 — 상품 쪽에 「문의하기」가 안 나옵니다')
    }
  }

  const byDir = new Map(projects.map((p) => [p.dir, p]))
  const byPageSlug = new Map()

  for (const pg of pages) {
    if (pg.brokenRefs.length) warnings.push(`${pg.file} — 없는 이미지 ${pg.brokenRefs.length}개: ${pg.brokenRefs[0]}`)
    for (const n of pg.blockNotes ?? []) warnings.push(`${pg.file} — ${n}`)

    // 프로젝트에 딸린 설명페이지 = 그 상세 맨 아래의 「상세 설명」 블록. 같은 주소를 물려받음(전에는 상세를 통째로 대신했음 — detailHidden 은 그 옛 표시)
    const owner = pg.project ? byDir.get(pg.project) : null
    if (pg.project && !owner) warnings.push(`${pg.file} — project 경로를 못 찾음: ${pg.project}`)
    if (owner) {
      pg.slug = owner.slug
      // 대표 그림은 프로젝트 것 하나 — 설명페이지의 cover 는 이제 아무 데도 안 그리므로 싣지 않음.
      // 실으면 build-images 가 배포 목록에 올려, 숨긴 사진이 cover 였을 때 안 쓰이는 파일이 사이트로 나감
      pg.cover = null
      owner.hasPage = true
      owner.detailHidden = true
      // 「케이스」는 상세 설명 블록에 낼 것이 하나라도 있을 때만 — 「목록에 감추기」만 켠 빈 파일은 아님
      owner.hasDetail = detailHasContent(pg.blocks)
      if (!pg.category) pg.category = owner.category
      if (!pg.client) pg.client = owner.client
      if (!pg.date) pg.date = owner.date
    }

    const prev = byPageSlug.get(pg.slug)
    // 사람이 지은 이름 뒤에는 조사를 붙이지 않습니다. 받침이 매번 달라
    // 「'와인' 는」 처럼 어긋납니다. 이름은 문장 끝에 모아 둡니다
    if (prev) warnings.push(`주소 충돌 — 같은 주소를 두 곳이 씁니다. slug '${pg.slug}' · 파일 ${prev}, ${pg.file}`)
    byPageSlug.set(pg.slug, pg.file)
  }

  // 프로젝트끼리 — 둘 다 게시돼 주소가 같으면 빌드는 성공하고 한쪽 쪽만 만들어진다. Astro 는 경고 한 줄,
  // 목록에는 같은 쪽으로 가는 카드가 둘(2026-10-23 실측 — 숨긴 프로젝트를 다시 게시할 때 note 에 고정된 slug 가 겹침)
  const byProjectSlug = new Map()
  for (const p of projects) {
    const prev = byProjectSlug.get(p.slug)
    if (prev) warnings.push(`주소 충돌 — 프로젝트끼리 같은 주소를 씁니다. slug '${p.slug}' · ${prev}, ${p.dir} — 한쪽만 사이트에 나갑니다`)
    else byProjectSlug.set(p.slug, p.dir)
  }

  // 페이지가 없는 프로젝트끼리도 주소가 겹치면 안 된다
  for (const p of projects) {
    p.hasPage = p.hasPage === true
    p.detailHidden = p.detailHidden === true
    p.hasDetail = p.hasDetail === true
    if (p.hasDetail) p.level = 'case'    // 상세 설명(설명페이지 블록)에 낼 것이 있으면 케이스
    if (!p.hasPage && byPageSlug.has(p.slug)) {
      warnings.push(`주소 충돌 — 프로젝트와 설명페이지가 같은 주소를 씁니다. slug '${p.slug}' · 프로젝트 ${p.dir}`)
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
    if (taken.has(p.slug)) warnings.push(`주소 충돌 — 페이지 주소가 이미 쓰이고 있습니다. slug '${p.slug}' · 쓰는 곳 ${taken.get(p.slug)}`)
    taken.set(p.slug, '페이지')
  }

  // 설명페이지와 기본 페이지를 함께 봅니다. 첫 화면은 기본 페이지(sitePages) 쪽에
  // 있어서, 설명페이지만 훑으면 정작 메인의 빈 격자를 못 잡습니다
  checkPortfolioCells([...workPages, ...sitePages], categories, projects, warnings)

  const payload = { site: site ?? {}, categories, projects, pages: workPages, sitePages }
  await mkdir(path.dirname(OUT), { recursive: true })
  await writeFile(OUT, JSON.stringify(payload, null, 2) + '\n', 'utf8')

  // 예전에는 완성도 화면(status.html)용으로 tools/status-data.js 를 한 벌 더 만들었습니다.
  // 그 화면이 없어졌는데 파일은 계속 만들어졌고, 안에는 portfolio.json 전체가
  // — 클라이언트명·연락처까지 — 들어 있었습니다. tools/ 는 공개 저장소로 나가는
  // 폴더라 위험만 남아서 걷어냈습니다. 완성도는 아래 리포트로 봅니다.

  /* 리포트 */
  const bar = (n) => '■'.repeat(n) + '□'.repeat(SCORE_FIELDS.length - n)
  console.log(`\n카테고리 ${categories.length} · 프로젝트 ${projects.length} · 설명페이지 ${workPages.length} · 페이지 ${sitePages.length}`)
  console.log(`${OUT}\n`)

  for (const c of categories) {
    console.log(`[${c.name}]`)
    const list = projects.filter((p) => p.category === c.dir)
      .sort((a, b) => b.score - a.score || String(b.date).localeCompare(String(a.date)))
    for (const p of list) {
      const label = (LEVEL_LABEL[p.level] ?? p.level).padEnd(6, ' ')
      console.log(`  ${bar(p.score)} ${label} ${p.title}  /${p.slug}`)
      if (!p.hasPage && p.missing.length) console.log(`  ${' '.repeat(9)}└ 없음: ${p.missing.join(', ')}`)
    }
    if (!list.length) console.log('  (비어 있음)')
    console.log()
  }

  if (pages.length) {
    console.log('[설명페이지]')
    for (const pg of pages) {
      // 슬라이드쇼는 한 열에 여러 장이라 열 수가 아니라 장 수로 셉니다
      const imgs = pg.blocks.reduce((n, b) => n + (b.cells ?? []).reduce((m, c) =>
        m + (c.kind === 'slideshow' ? (c.images ?? []).length : (c.kind === 'image' ? 1 : 0)), 0), 0)
      console.log(`  ${pg.title} — 블록 ${pg.blocks.length}, 이미지 ${imgs}`)
    }
    console.log()
  }

  if (warnings.length) {
    console.log('확인 필요:')
    for (const w of warnings) console.log(`  · ${w}`)
    console.log()
  }
}

/**
 * 낼 것이 하나도 없는 포트폴리오 열을 찾는다.
 *
 * source.js 는 이런 열을 조용히 빼고, 남은 열이 없으면 행까지 없앱니다.
 * 화면에서는 「고쳤는데 안 바뀐」 것으로만 보여서 어디가 잘못됐는지 알 길이 없습니다.
 *
 * 경고일 뿐이라 종료코드는 건드리지 않습니다 — 나머지 페이지는 멀쩡하고,
 * 빈 격자 하나 때문에 사이트 전체를 못 내보내게 할 일은 아닙니다.
 */
function checkPortfolioCells(pageList, categories, projects, warnings) {
  const dirs = new Set(categories.map((c) => nfc(c.dir)))
  const hiddenCats = new Set(categories.filter((c) => c.visible === false).map((c) => nfc(c.dir)))
  const unlisted = new Set(pageList.filter((p) => p.unlisted === true).map((p) => p.slug))

  // source.js 의 isListed 와 같은 판단입니다. 여기서 세는 수가 화면에 나올 수입니다
  const listed = projects.filter((p) => !hiddenCats.has(nfc(p.category)) && !unlisted.has(p.slug))
  const mainShots = listed.reduce(
    (n, p) => n + (p.media ?? []).filter((m) => m.main && m.type === 'image').length, 0)

  for (const pg of pageList) {
    for (const b of pg.blocks ?? []) {
      for (const c of b.cells ?? []) {
        if (c.kind !== 'portfolio') continue
        const say = (msg) => warnings.push(`${pg.file} — 포트폴리오 열: ${msg}. 사이트에서 빠집니다`)

        if (c.source === 'main') {
          if (!mainShots) say('메인 노출로 체크한 이미지가 없습니다')
          continue
        }
        if (c.source !== 'category') continue

        const cats = (c.cats ?? []).map(nfc)
        if (!cats.length) { say('카테고리를 하나도 고르지 않았습니다'); continue }

        // 이름은 폴더명으로 적습니다. 표시 이름(category.md 의 name)을 적으면 못 찾습니다.
        // 사람이 지은 이름 뒤에는 조사를 붙이지 않습니다 — 받침이 매번 다릅니다
        const unknown = cats.filter((x) => !dirs.has(x))
        if (unknown.length) {
          say(`'${unknown.join("', '")}' — 카테고리 폴더명이 아닙니다 (있는 것: ${[...dirs].join(', ')})`)
        }
        const known = cats.filter((x) => dirs.has(x))
        if (known.length && !listed.some((p) => known.includes(nfc(p.category)))) {
          say(`'${known.join("', '")}' — 목록에 오르는 프로젝트가 없습니다`)
        }
      }
    }
  }
}

/** 직접 실행할 때만 스캔한다. admin.mjs 등에서 import 하면 파서만 쓴다 */
const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isEntry) await main()

export {
  parseFrontmatterWithMaps, splitSections, fieldFromSections,
  parseFolderName, normalizeDate, slugify, nfc, findEntry, isHidden,
  textLines, loadFontWidths,
  IMAGE_EXT, VIDEO_EXT, VIDEO_MAX, VIDEO_WARN, SCORE_FIELDS, SECTION_ALIAS, PAGES_DIR, MAX_PX, WEBP_MAX, webFit,
  TEMPLATES_DIR, kakaoChatUrl, normalizePrice,
}
