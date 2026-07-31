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

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import sharp from 'sharp'

const [SRC = './content', DATA = './data/portfolio.json', OUT = './public'] = process.argv.slice(2)

// 원본보다 큰 크기는 만들지 않는다. 없는 파일이 srcset 에 들어가면
// 브라우저가 그걸 고를 수 있다.
const WIDTHS = [1200, 1800]

// 벡터·애니메이션은 건드리지 않는다. 래스터화되면 안 된다
const PASSTHROUGH = new Set(['.svg', '.gif'])

const QUALITY = 86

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
 */
function outName(buf, rel, ext) {
  const h = createHash('sha1').update(buf).digest('hex').slice(0, 10)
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

  const fromBlocks = (blocks) => {
    for (const b of blocks ?? []) {
      for (const im of b.images ?? []) {
        if (im.missing) continue // { alt, ref, missing:true } — file·width 없음
        addImg(im.ref)
      }
    }
  }

  for (const p of data.projects ?? []) {
    for (const m of p.media ?? []) {
      if (m.missing || m.hidden || m.type !== 'image') continue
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

  // site 안에도 이미지가 있다. _site/ 는 @ 가 없다
  const site = data.site ?? {}
  addRaw(site.favicon) // 포맷 유지
  addRaw(site.ogImage) // 크기 고정(1200×630)이라 건드리지 않는다
  addImg(site.home?.cover)
  fromBlocks(site.home?.blocks)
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
    const p = sharp(buf, { failOn: 'none' })
    return width ? p.resize({ width }) : p
  }
  const [lossy, lossless] = await Promise.all([
    base().webp({ quality: QUALITY, effort: 5 }).toBuffer(),
    base().webp({ lossless: true, effort: 5 }).toBuffer(),
  ])
  return lossy.length <= lossless.length ? lossy : lossless
}

let outBytes = 0
let srcBytes = 0

async function put(dest, buf) {
  await mkdir(path.dirname(dest), { recursive: true })
  await writeFile(dest, buf)
  outBytes += buf.length
}

/* ── 3. 내보내기 ────────────────────────────────────────────── */

async function emitVerbatim(rel, miss) {
  let buf
  try { buf = await readFile(path.join(SRC, rel)) } catch { miss.push(rel); return null }
  const out = outName(buf, rel, path.extname(rel).toLowerCase())
  await put(path.join(OUT, 'files', out), buf)
  return { kind: 'file', out }
}

async function emitImage(rel, miss) {
  const ext = path.extname(rel).toLowerCase()
  let buf
  try { buf = await readFile(path.join(SRC, rel)) } catch { miss.push(rel); return null }
  srcBytes += buf.length

  if (PASSTHROUGH.has(ext)) {
    const out = outName(buf, rel, ext)
    await put(path.join(OUT, 'img', 'full', out), buf)
    return { kind: 'img', out, w: null, h: null, sizes: [] }
  }

  let meta
  try { meta = await sharp(buf).metadata() } catch { miss.push(rel); return null }

  const out = outName(buf, rel, '.webp')

  // 이미 WebP 면 full 은 그대로. 재압축은 화질 이중 손실
  if (ext === '.webp') await put(path.join(OUT, 'img', 'full', out), buf)
  else await put(path.join(OUT, 'img', 'full', out), await encodeWebp(buf, null))

  const sizes = []
  for (const w of WIDTHS) {
    if (!meta.width || meta.width <= w) continue // 확대 금지
    await put(path.join(OUT, 'img', `w${w}`, out), await encodeWebp(buf, w))
    sizes.push(w)
  }

  return { kind: 'img', out, w: meta.width ?? null, h: meta.height ?? null, sizes }
}

/* ── 4. 실행 ────────────────────────────────────────────────── */

const data = JSON.parse(await readFile(DATA, 'utf8'))
const { images, verbatim } = collect(data)
const warn = []
const miss = []

// 지운 이미지가 남아 배포되는 것을 막는다. public/ 은 생성물이다
await rm(path.join(OUT, 'img'), { recursive: true, force: true })
await rm(path.join(OUT, 'files'), { recursive: true, force: true })

const manifest = {}

for (const rel of images) {
  const info = await emitImage(rel, miss)
  if (info) manifest[rel] = info
}
for (const rel of verbatim) {
  const info = await emitVerbatim(rel, miss)
  if (info) manifest[rel] = info
}

await writeFile(
  path.join(path.dirname(DATA), 'assets.json'),
  JSON.stringify(manifest, null, 2) + '\n',
  'utf8'
)

const made = Object.values(manifest).reduce((n, m) => n + 1 + (m.sizes?.length ?? 0), 0)
const mb = (n) => (n / 1024 / 1024).toFixed(1) + 'MB'
console.log(
  `이미지 ${images.size}개 → 파일 ${made}개 · 원본복사 ${verbatim.size}개\n` +
  `원본 ${mb(srcBytes)} → 배포 ${mb(outBytes)}`
)
for (const w of warn) console.log(`  ! ${w}`)

/**
 * 참조된 파일이 하나라도 없으면 여기서 멈춥니다.
 *
 * 리눅스 빌드에서 한글 파일명이 어긋나면 딱 이 모양으로 나타납니다.
 * 경고만 남기고 넘어가면 이미지가 빠진 사이트가 조용히 배포됩니다.
 */
if (miss.length) {
  console.error(`\n참조된 파일 ${miss.length}개를 찾을 수 없습니다.`)
  for (const m of miss) console.error(`  · ${m}`)
  console.error('\n파일명이 어긋났을 수 있습니다(맥 NFD ↔ 리눅스 NFC).')
  console.error('맞춤: git config core.precomposeunicode true\n')
  process.exit(1)
}
