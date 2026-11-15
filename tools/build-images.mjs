#!/usr/bin/env node
/**
 * build-images.mjs — 배포될 파일을 고른다.
 *
 * 허용 목록 방식입니다. portfolio.json 에 이름이 올라온 파일만 나갑니다.
 * "무엇을 빼야 하나"를 판단하지 않으므로 _inbox·비공개 프로젝트·
 * 비공개 첨부는 애초에 후보에 들어오지 않습니다.
 *
 *   node tools/build-images.mjs ./content ./data/portfolio.json ./public
 */

import { readFile, writeFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import sharp from 'sharp'
import { MAX_PX, webFit } from './scan.mjs'

const [SRC = './content', DATA = './data/portfolio.json', OUT = './public'] = process.argv.slice(2)

// 원본보다 큰 크기는 만들지 않는다. 없는 파일이 srcset 에 들어가면
// 브라우저가 그걸 고를 수 있다.
const WIDTHS = [1200, 1800]

// 벡터·애니메이션은 건드리지 않는다. 래스터화되면 안 된다
const PASSTHROUGH = new Set(['.svg', '.gif'])

const QUALITY = 86
const EFFORT = 5

/* 입력 화소 한도를 풉니다. sharp 기본값(약 2억 6천만 화소)에 걸리면 머리 읽기부터 실패해
 * 큰 사진 한 장이 빌드 전체를 멈춥니다. 큰 원본도 읽어서 줄입니다 */
const open = (buf) => sharp(buf, { failOn: 'none', limitInputPixels: false })

/* 회전 표시(EXIF)대로 세워서 엽니다. WebP · PNG 로 바꾸면 회전 표시가 떨어지므로, 세우지 않으면
 * 세로로 찍은 폰 사진이 사이트에 가로로 누워 나갑니다(2026-10-07 실측). 표시가 없으면 아무 일도 안 함 */
const upright = (buf) => open(buf).rotate()

/**
 * 압축 설정 표시.
 *
 * 이름에 함께 넣습니다. 설정을 바꾸면 같은 원본이라도 이름이 달라지므로
 * 「이미 있으니 건너뛴다」가 저절로 깨지고 다시 만들어집니다.
 * 브라우저 캐시도 같은 이유로 함께 무효화됩니다 — 내용이 달라졌는데
 * 이름이 그대로면 예전 그림이 계속 보입니다.
 */
// 끝의 r = 회전 표시대로 세움(2026-10-07). 붙이지 않으면 이미 만든 누운 사본이 「이름이 같으니 건너뜀」으로 남습니다
const SIG = `q${QUALITY}e${EFFORT}w${MAX_PX}r`

const nfc = (s) => String(s ?? '').normalize('NFC')

/** ref("@a/b/c.webp") 와 site 경로("_site/x.png") 를 모두 content 기준 상대경로로 */
const toRel = (v) => {
  const s = nfc(v).trim()
  if (!s) return null
  return s.startsWith('@') ? s.slice(1) : s
}

/**
 * 배포용 이름을 짓습니다.
 *
 * 한글·공백·@ 가 든 이름은 그대로 내보내면 반드시 어딘가에서 깨집니다.
 *  - macOS 는 한글을 자모 분리(NFD)로 저장하고 리눅스는 결합형(NFC)을 씁니다
 *  - 서버가 주소를 decodeURI 로 풀면 %40 이 @ 로 안 돌아옵니다
 *  - CDN·캐시·업로드 도구마다 유니코드 처리가 다릅니다
 *
 * 그래서 배포본 이름은 [내용해시]-[알파벳만] 으로 짓습니다.
 * content/ 의 원본 이름은 건드리지 않고, 대응 관계는 assets.json 이 갖습니다.
 * 내용 해시라서 같은 파일은 이름이 변하지 않고(캐시 유지),
 * 이미지를 갈아끼우면 이름이 바뀝니다(캐시 자동 무효화).
 *
 * 압축을 거치는 것은 설정 표시(sig)까지 넣고 해시를 냅니다. 복사만 하는 것
 * (SVG·GIF·첨부)은 설정과 무관하므로 내용만 봅니다.
 */
function outName(buf, rel, ext, sig = '') {
  const h = createHash('sha1').update(sig).update(buf).digest('hex').slice(0, 10)
  const base = path.basename(rel, path.extname(rel))
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40)
  return base ? `${h}-${base}${ext}` : `${h}${ext}`
}

/* ── 1. 수집 ────────────────────────────────────────────────── */

function collect(data) {
  const images = new Set() // 리사이즈 대상
  const verbatim = new Set() // 원본 그대로 (파비콘·OG·첨부)

  const addImg = (v) => { const r = toRel(v); if (r) images.add(r) }
  const addRaw = (v) => { const r = toRel(v); if (r) verbatim.add(r) }

  // 블록은 「행」이고 이미지는 열(cells) 안에 있습니다.
  // images 는 옛 형식이라 아직 읽습니다
  const fromBlocks = (blocks) => {
    for (const b of blocks ?? []) {
      for (const c of b.cells ?? []) {
        // 슬라이드쇼는 한 열에 여러 장이 들어 있습니다
        if (c.kind === 'slideshow') {
          for (const im of c.images ?? []) {
            if (!im.missing) addImg(im.ref)
            // 배경 영상은 손대지 않고 그대로 복사합니다(첨부와 같은 길).
            // 여기를 빠뜨리면 파일이 배포에 안 나가고 화면에서는
            // 영상이 없는 것으로만 보입니다 — 같은 자리에서 네 번 겪었습니다
            if (im.video) addRaw(im.video)
          }
          continue
        }
        if (c.kind !== 'image' || c.missing) continue
        addImg(c.ref)
      }
      for (const im of b.images ?? []) {
        if (im.missing) continue // { alt, ref, missing:true } — file·width 없음
        addImg(im.ref)
      }
    }
  }

  for (const p of data.projects ?? []) {
    for (const m of p.media ?? []) {
      // 메인 노출은 프로젝트 노출과 별개입니다. hidden 만 보면
      // 메인에만 올린 그림이 배포에서 조용히 빠집니다
      if (m.missing || (m.hidden && !m.main) || m.type !== 'image') continue
      addImg(m.ref)
    }
    // cover 만 파일명 문자열이라 dir 과 조립해야 한다
    if (p.cover) addImg('@' + p.dir + '/' + p.cover)

    for (const a of p.attachments ?? []) {
      if (a.public !== true) continue // 명시적 true 일 때만. falsy 판정 아님
      addRaw('@' + p.dir + '/' + a.file)
    }
  }

  for (const pg of data.pages ?? []) {
    if (pg.cover?.ref && !pg.cover.missing) addImg(pg.cover.ref)
    fromBlocks(pg.blocks)
  }

  // 기본 페이지(소개·연락 등)의 블록도 같은 규칙입니다.
  // 여기를 빼면 그 페이지에 넣은 그림만 배포에서 조용히 빠집니다
  for (const pg of data.sitePages ?? []) {
    if (pg.cover?.ref && !pg.cover.missing) addImg(pg.cover.ref)
    fromBlocks(pg.blocks)
  }

  // site 안에도 이미지가 있다. _site/ 는 @ 가 없다
  const site = data.site ?? {}
  // 로고는 둘 다 걷습니다. 하나만 걷으면 배경색을 바꾼 순간
  // 그 로고가 배포에 없어서 화면에서는 「로고가 사라진」 것으로만 보입니다
  addRaw(site.logo)      // 머리에 작게 나온다. 파생본이 필요 없고 SVG 도 그대로 나가야 한다
  addRaw(site.logoDark)  // 어두운 배경용. 같은 이유로 원본 그대로
  addRaw(site.favicon) // 포맷 유지
  addRaw(site.ogImage) // 크기 고정(1200×630)이라 건드리지 않는다
  addImg(site.about?.image)
  addImg(site.address?.mapImage)

  return { images, verbatim }
}

/* ── 2. 인코딩 ──────────────────────────────────────────────── */

/**
 * 손실·무손실을 둘 다 만들어 작은 쪽을 쓴다.
 * 평면 UI 화면은 무손실이 압도적으로 작고 텍스트도 안 뭉개진다.
 * 사진은 반대다. 품질 숫자를 추측하지 않기 위한 장치.
 */
async function encodeWebp(buf, width) {
  const base = () => {
    const p = upright(buf)
    return width ? p.resize({ width }) : p
  }
  const [lossy, lossless] = await Promise.all([
    base().webp({ quality: QUALITY, effort: EFFORT }).toBuffer(),
    base().webp({ lossless: true, effort: EFFORT }).toBuffer(),
  ])
  return lossy.length <= lossless.length ? lossy : lossless
}

/** WebP 에 안 들어가는 긴 그림 — 원래 형식으로. PNG 는 PNG(화면 캡처라 무손실), 그 밖은 JPEG */
async function encodeTall(buf, width, ext) {
  const p = width ? upright(buf).resize({ width }) : upright(buf)
  return ext === '.png'
    ? p.png({ compressionLevel: 9 }).toBuffer()
    : p.jpeg({ quality: QUALITY, mozjpeg: true }).toBuffer()
}

/** sharp 의 영어 오류를 사람 말로. 모르는 것은 원문 첫 줄을 붙입니다 */
function reason(e) {
  const m = String(e?.message ?? e).split('\n')[0]
  if (/unsupported image format|bad seek|not a known file format/i.test(m)) return '그림 파일로 읽을 수 없습니다(지원하지 않는 형식이거나 손상됨)'
  if (/premature end|truncated|corrupt|invalid/i.test(m)) return '파일이 손상됐거나 끝까지 저장되지 않았습니다'
  if (/too large/i.test(m)) return '그림이 너무 큽니다'
  if (/memory|alloc/i.test(m)) return '메모리가 모자랍니다 — 그림을 줄여서 다시 넣어 주세요'
  return `만들지 못했습니다(${m})`
}

let outBytes = 0
let srcBytes = 0
let madeCount = 0
let keptCount = 0

/** 이번에 있어야 할 파일들(OUT 기준 상대경로). 여기 없는 것만 나중에 치웁니다 */
const want = new Set()

/**
 * 있으면 두고, 없으면 만든다.
 *
 * 이름이 이미 [원본 내용 + 압축 설정] 의 해시라서, 같은 이름의 파일이
 * 그 자리에 있다면 내용도 같습니다. 그래서 있는지만 보면 됩니다 —
 * 수정 시각이나 크기를 견줄 일이 없습니다.
 *
 * make 는 함수로 받습니다. 건너뛸 때는 부르지 않아야 인코딩을 아낍니다.
 */
async function keepOrMake(relOut, make) {
  want.add(relOut)
  const dest = path.join(OUT, relOut)
  const found = await stat(dest).catch(() => null)
  if (found?.isFile()) { keptCount += 1; outBytes += found.size; return }

  const buf = await make()
  await mkdir(path.dirname(dest), { recursive: true })
  await writeFile(dest, buf)
  madeCount += 1
  outBytes += buf.length
}

/* ── 3. 내보내기 ────────────────────────────────────────────── */

async function emitVerbatim(rel, miss) {
  let buf
  try { buf = await readFile(path.join(SRC, rel)) } catch { miss.push(rel); return null }
  const out = outName(buf, rel, path.extname(rel).toLowerCase())
  await keepOrMake(`files/${out}`, () => buf)
  return { kind: 'file', out }
}

/**
 * 못 찾은 것(miss)과 못 만든 것(fail)을 가릅니다. 못 찾은 것만 파일 이름 어긋남(NFD/NFC)일 수 있고,
 * 읽었는데 못 만든 것은 그림 자체의 문제입니다 — 안내가 달라야 고객이 할 일을 압니다
 */
async function emitImage(rel, miss, fail) {
  const ext = path.extname(rel).toLowerCase()
  let buf
  try { buf = await readFile(path.join(SRC, rel)) } catch (e) {
    if (e?.code === 'ENOENT') miss.push(rel)
    else fail.push({ rel, why: `파일을 읽지 못했습니다(${e?.code ?? e?.message})` })
    return null
  }
  srcBytes += buf.length

  if (PASSTHROUGH.has(ext)) {
    const out = outName(buf, rel, ext)
    await keepOrMake(`img/full/${out}`, () => buf)
    return { kind: 'img', out, w: null, h: null, sizes: [] }
  }

  try {
    const meta = await open(buf).metadata()
    if (!meta.width || !meta.height) throw new Error('크기를 읽지 못함')
    // 세운 뒤의 크기로 잽니다 — 세로로 찍은 폰 사진은 저장된 가로세로가 뒤바뀌어 있습니다(업로드와 같은 방식)
    const W = meta.autoOrient?.width ?? meta.width, H = meta.autoOrient?.height ?? meta.height
    const turned = (meta.orientation ?? 1) !== 1

    // full 은 폭 MAX_PX 이하 · 높이가 WebP 한계를 넘으면 원래 형식 — 규칙의 주인은 scan.mjs 의 webFit
    // (관리 화면 업로드와 같은 규칙). 원본이 수천 px 이어도 화면에는 1800 이 넘게 쓰일 일이 드물고,
    // 원본 크기 그대로면 그림 한 장이 수십 MB 가 됩니다
    const { width: fullW, height: fullH, tall } = webFit(W, H)
    // 한 그림의 모든 크기는 같은 이름 · 같은 형식이어야 합니다(source.js 가 out 하나로 srcset 을 만듦)
    const outExt = tall ? (ext === '.png' ? '.png' : '.jpg') : '.webp'
    const out = outName(buf, rel, outExt, SIG)
    const enc = (w) => (tall ? encodeTall(buf, w, ext) : encodeWebp(buf, w))
    const shrink = fullW < W ? fullW : null

    // 이미 WebP 이고 줄일 것도 세울 것도 없으면 full 은 그대로. 재압축은 화질 이중 손실
    await keepOrMake(`img/full/${out}`, () => (ext === '.webp' && !shrink && !turned ? buf : enc(shrink)))

    // 파생본은 저마다 따로 봅니다. 하나가 빠져 있어도 그것만 다시 만듭니다
    const sizes = []
    for (const w of WIDTHS) {
      if (fullW <= w) continue // 확대 금지
      await keepOrMake(`img/w${w}/${out}`, () => enc(w))
      sizes.push(w)
    }

    // w · h 는 full 의 실제 크기 — srcset 의 「…w」와 화면 비율이 이것을 씁니다
    return { kind: 'img', out, w: fullW, h: fullH, sizes }
  } catch (e) {
    fail.push({ rel, why: reason(e) })
    return null
  }
}

/**
 * 목록에 없는 것만 치웁니다.
 *
 * 통째로 지우고 다시 만들면 안 바뀐 그림까지 매번 다시 압축합니다(127장에 93초).
 * 그래서 지우는 것은 「이번 목록에 안 오른 파일」로 좁힙니다 —
 * 지운 이미지가 배포에 남지 않는다는 성질은 그대로입니다.
 */
async function sweep(dir) {
  let entries
  try { entries = await readdir(path.join(OUT, dir), { withFileTypes: true }) } catch { return 0 }
  let gone = 0
  for (const e of entries) {
    const rel = `${dir}/${e.name}`
    if (e.isDirectory()) { gone += await sweep(rel); continue }
    if (want.has(rel)) continue
    await unlink(path.join(OUT, rel)).catch(() => {})
    gone += 1
  }
  return gone
}

/* ── 4. 실행 ────────────────────────────────────────────────── */

const data = JSON.parse(await readFile(DATA, 'utf8'))
const { images, verbatim } = collect(data)
const warn = []
const miss = []
const fail = []

const manifest = {}

for (const rel of images) {
  const info = await emitImage(rel, miss, fail)
  if (info) manifest[rel] = info
}
for (const rel of verbatim) {
  const info = await emitVerbatim(rel, miss)
  if (info) manifest[rel] = info
}

// 목록을 다 만든 뒤에 치웁니다. 먼저 지우면 안 바뀐 것까지 다시 만들게 됩니다
const swept = (await sweep('img')) + (await sweep('files'))

await writeFile(
  path.join(path.dirname(DATA), 'assets.json'),
  JSON.stringify(manifest, null, 2) + '\n',
  'utf8'
)

const made = Object.values(manifest).reduce((n, m) => n + 1 + (m.sizes?.length ?? 0), 0)
const mb = (n) => (n / 1024 / 1024).toFixed(1) + 'MB'
console.log(
  `이미지 ${images.size}개 → 파일 ${made}개 · 원본복사 ${verbatim.size}개\n` +
  `새로 만든 것 ${madeCount}개 · 그대로 둔 것 ${keptCount}개 · 치운 것 ${swept}개\n` +
  `원본 ${mb(srcBytes)} → 배포 ${mb(outBytes)}`
)
for (const w of warn) console.log(`  ! ${w}`)

/**
 * 참조된 파일이 하나라도 없으면 여기서 멈춥니다.
 *
 * 리눅스 빌드에서 한글 파일명이 어긋나면 딱 이 모양으로 나타납니다.
 * 경고만 남기고 넘어가면 이미지가 빠진 사이트가 조용히 배포됩니다.
 */
if (fail.length) {
  console.error(`\n그림 ${fail.length}개를 사이트용으로 만들지 못했습니다.`)
  for (const f of fail) console.error(`  · 이 그림을 사이트용으로 만들지 못했습니다: ${f.rel} — ${f.why}`)
  console.error('\n그 그림을 JPEG 나 PNG 로 다시 저장해 넣거나 빼 주세요. 그림이 빠진 사이트가 나가지 않게 여기서 멈춥니다.\n')
}
if (miss.length) {
  console.error(`\n참조된 파일 ${miss.length}개를 찾을 수 없습니다.`)
  for (const m of miss) console.error(`  · ${m}`)
  console.error('\n파일명이 어긋났을 수 있습니다(맥 NFD ↔ 리눅스 NFC).')
  console.error('맞춤: git config core.precomposeunicode true\n')
}
if (fail.length || miss.length) process.exit(1)
