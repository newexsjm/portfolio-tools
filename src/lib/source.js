/**
 * source.js — 데이터를 가져오는 유일한 창구.
 *
 * 컴포넌트는 "@카테고리/프로젝트/파일.webp" 를 해석하지 않습니다.
 * 여기서 완성된 주소를 받습니다. 나중에 CDN·API 로 바뀌어도
 * 이 파일만 고치면 화면은 그대로 삽니다.
 *
 * 반대로 이 파일은 레이아웃을 모릅니다. srcset 은 만들지만
 * sizes 는 만들지 않습니다 — 화면에서 몇 px 로 보이는지는
 * 템플릿과 배치가 정하는 것이라 컴포넌트의 몫입니다.
 */

import data from '../../data/portfolio.json'
import assets from '../../data/assets.json'

const BASE = '' // CDN 으로 옮기면 여기만 바꾼다

// 숨긴 카테고리의 프로젝트: 목록에서만 빼고 주소는 살린다.
// 이미 보낸 링크가 죽지 않는다는 원칙과 같은 취급.
// 완전히 없애려면 false 로.
const HIDDEN_CATEGORY_KEEPS_URL = true

const nfc = (s) => String(s ?? '').normalize('NFC')
const toRel = (v) => {
  const s = nfc(v).trim()
  if (!s) return null
  return s.startsWith('@') ? s.slice(1) : s
}

// 세그먼트별로 인코딩한다. 통째로 하면 '/' 까지 먹는다.
// 폴더명에 공백과 한글이 함께 들어간다: "2026-07_한빛전자_공기청정기 UI"
//
// encodeURIComponent 는 @ : $ & + , ; = 까지 바꿔버리는데, 이것들은
// 주소의 경로 부분에서 그냥 써도 되는 글자다. 그런데 정적 파일 서버가
// 주소를 decodeURI 로 풀면 %40 이 @ 로 안 돌아와서 파일을 못 찾는다.
// (Figma 가 내보내는 "01_Acquisition_@1x.webp" 가 여기 걸린다)
const PATH_OK = { '%24': '$', '%26': '&', '%2B': '+', '%2C': ',',
                  '%3A': ':', '%3B': ';', '%3D': '=', '%40': '@' }
const enc = (rel) =>
  rel.split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%(24|26|2B|2C|3A|3B|3D|40)/g, (m) => PATH_OK[m]))
    .join('/')

/* ── 이미지 ─────────────────────────────────────────────────── */

/**
 * image(refOrObject) → { src, srcset, width, height, alt, caption } | null
 * 깨진 참조와 내보내지지 않은 파일은 null 입니다. 컴포넌트에서 걸러집니다.
 */
export function image(input, extra = {}) {
  if (!input) return null
  const o = typeof input === 'string' ? { ref: input } : input
  if (o.missing) return null

  const rel = toRel(o.ref)
  if (!rel) return null

  const a = assets[rel]
  if (!a) return null // 빌드 때 안 나간 파일. 404 대신 조용히 제외

  // 배포본은 이름이 통째로 바뀐다(내용해시 + 알파벳). 한글·공백·@ 가
  // 주소에서 깨지는 경우를 아예 없애기 위한 것.
  // 대응 관계는 assets.json 의 out 이 유일한 근거다
  const out = a.out ?? rel
  const src = `${BASE}/img/full/${enc(out)}`
  const srcset = [
    ...a.sizes.map((w) => `${BASE}/img/w${w}/${enc(out)} ${w}w`),
    a.w ? `${src} ${a.w}w` : null,
  ]
    .filter(Boolean)
    .join(', ')

  return {
    src,
    srcset: a.sizes.length ? srcset : undefined,
    width: a.w,
    height: a.h,
    alt: nfc(o.alt || o.caption || extra.alt || ''),
    caption: o.caption ? nfc(o.caption) : undefined,
  }
}

/**
 * 이미지가 아닌 파일(공개 첨부·파비콘·OG)의 주소.
 * 이것도 매니페스트를 거칩니다. 안 나간 파일은 null 입니다
 */
export function assetUrl(sitePath) {
  const rel = toRel(sitePath)
  const a = rel && assets[rel]
  return a?.out ? `${BASE}/files/${enc(a.out)}` : null
}

/* ── 블록 ───────────────────────────────────────────────────── */

/**
 * 블록은 「행」 하나입니다. 행은 1~3열이고 열마다 종류가 다릅니다.
 *
 * 깨진 참조와 내보내지 않은 이미지는 열째로 빠집니다. 남은 열이 없으면
 * 행도 없앱니다 — 빈 격자만 남는 걸 막기 위해서입니다.
 *
 * frame·span 은 값만 옮깁니다. 어떻게 그릴지는 컴포넌트가 정합니다.
 */
/** 슬라이드 장수 상한. scan.mjs 와 같은 값이어야 합니다 */
const SLIDE_MAX = 20

/** 자리 아홉. scan.mjs 의 SLIDE_AT 와 같은 값이어야 합니다 */
const SLIDE_AT = new Set([
  'top-left', 'top', 'top-right',
  'mid-left', 'mid', 'mid-right',
  'bottom-left', 'bottom', 'bottom-right',
])

/** 넣어둔 굵기는 400·700 둘뿐입니다. 그 밖의 값은 없는 것으로 봅니다 */
const slideWeight = (v) => (Number(v) === 400 || Number(v) === 700 ? Number(v) : 0)

/**
 * 장에 붙은 문구·버튼.
 *
 * 색과 크기는 정한 것만 넘깁니다 — 빈 값을 넘기면 화면이 그것을 그대로 걸어
 * site.css 의 기본값을 덮습니다.
 * 갈 곳 없는 버튼은 여기서 버립니다. 누를 데 없는 단추가 남으면
 * 누른 사람은 고장으로 읽습니다.
 */
/** 자리에서 그만큼 더 밀기. 요소마다 따로 갖습니다 */
const nudge = (o) => ({
  dx: Math.round(Number(o?.dx) || 0),
  dy: Math.round(Number(o?.dy) || 0),
})

function slideCopy(im) {
  const texts = (im.texts ?? [])
    .map((t) => ({
      text: String(t?.text ?? '').trim(),
      color: String(t?.color ?? '').trim(),
      size: Number(t?.size) > 0 ? Number(t.size) : 0,
      weight: slideWeight(t?.weight),
      ...nudge(t),
      // 줄마다 [400 폭, 700 폭, 글자 수](em) — scan.mjs 가 글꼴에서 잰 것. 그리는 쪽이 글자를 줄여 한 줄에 맞출 때 씀
      lines: Array.isArray(t?.lines) ? t.lines : null,
    }))
    .filter((t) => t.text)
    .slice(0, 2)

  const b = im.btn
  const btn = b && String(b.text ?? '').trim() && String(b.href ?? '').trim()
    ? {
      text: String(b.text).trim(),
      href: String(b.href).trim(),
      bg: String(b.bg ?? '').trim(),
      fg: String(b.fg ?? '').trim(),
      size: Number(b.size) > 0 ? Number(b.size) : 0,
      weight: slideWeight(b.weight),
      ...nudge(b),
    }
    : null

  // 밀기는 자리에서 그만큼 더 움직이는 값입니다. 문구 둘과 버튼이 각각
  // 갖고 있어 위 texts·btn 에 함께 담겨 갑니다 — 장이 빠질 때 함께 빠집니다
  return {
    // 배경 영상. 안 나간 파일이면 null 이라 표지 그림만 남습니다
    video: assetUrl(im.video),
    at: SLIDE_AT.has(im.at) ? im.at : 'mid',
    texts,
    btn,
    // 글자 뒤의 어두운 막. 켬 · 끔은 scan.mjs 가 풀어 둡니다(값이 없으면 문구가 있을 때 켬)
    shade: im.shade === true,
  }
}

function normalizeBlocks(blocks) {
  const out = []
  for (const b of blocks ?? []) {
    const cells = []
    for (const c of b.cells ?? []) {
      if (c.kind === 'text') {
        const html = String(c.html ?? c.md ?? '').trim()
        if (html) cells.push({ kind: 'text', html })
        continue
      }
      if (c.kind === 'map') {
        const addr = String(c.addr ?? '').trim()
        if (addr) cells.push({ kind: 'map', addr, zoom: c.zoom ?? 16 })
        continue
      }
      if (c.kind === 'portfolio') {
        // 낼 것이 하나도 없으면 열째로 없앱니다. 빈 격자만 남으면
        // 무엇이 있었어야 하는지 화면에서 알 수 없습니다
        const pf = portfolioCell(c)
        if (pf) cells.push(pf)
        continue
      }
      if (c.kind === 'slideshow') {
        // 깨진 장은 빼고 넣습니다. 한 장도 안 남으면 열째로 없앱니다 —
        // 빈 상자만 남으면 무엇이 있었는지 알 수 없습니다.
        //
        // 장에 붙은 문구·버튼은 그림과 **같은 자리에** 담아 함께 빠지게 합니다.
        // 따로 담으면 앞 장이 깨졌을 때 그 문구가 다음 그림 위에 얹힙니다
        const slides = (c.images ?? []).slice(0, SLIDE_MAX)
          .map((im) => {
            const img = image(im)
            return img && { ...img, ...slideCopy(im) }
          })
          .filter(Boolean)
        if (!slides.length) continue
        // 자동 넘김이 꺼져 있으면 간격은 쓰이지 않습니다. 값은 그대로 두고
        // 화면에서 auto 로만 판단합니다 — 껐다 켜도 넣어둔 숫자가 살아 있게
        const auto = c.auto === true
        const t = Number(c.interval ?? 3000)
        cells.push({
          kind: 'slideshow',
          slides,
          full: c.full === true,
          w: Number(c.w) > 0 ? Number(c.w) : 0,
          mt: Number(c.mt) > 0 ? Number(c.mt) : 0,
          h: Number(c.h) > 0 ? Number(c.h) : 420,
          auto,
          interval: auto ? Math.max(3000, t) : t,
          loop: c.loop !== false,
          arrows: c.arrows !== false,
          dots: c.dots !== false,
          bg: String(c.bg ?? '').trim(),
        })
        continue
      }
      const g = image(c)
      if (g) cells.push({ kind: 'image', ...g, frame: c.frame ?? null, pct: c.pct ?? 100 })
    }
    if (!cells.length) continue
    // 슬라이드쇼가 든 행은 1열입니다
    const solo = cells.find((c) => c.kind === 'slideshow')
    if (solo) { out.push({ cols: 1, stage: b.stage ?? null, cells: [solo] }); continue }
    out.push({ cols: Math.min(Math.max(b.cols ?? cells.length, 1), 3), stage: b.stage ?? null, cells })
  }
  return out
}

/* ── 본문 HTML ──────────────────────────────────────────────── */

/**
 * 밖으로 나가는 링크만 새 창으로.
 *
 * 저장된 글에는 target 이 없습니다 — 여기서 주소를 보고 정합니다.
 * 그래야 나중에 주소만 바뀌어도 새 창 여부가 따라옵니다.
 * rel 을 함께 다는 것은 새 창이 여는 쪽 창을 건드리지 못하게 하려는 것입니다.
 *
 * 글 열과 푸터가 같은 편집기로 만들어지므로 판단도 여기 하나입니다.
 */
export const withTargets = (html) => String(html ?? '')
  .replace(/<a\s+href="(https?:\/\/[^"]*)"/gi,
    '<a href="$1" target="_blank" rel="noopener noreferrer"')

/**
 * 글자가 한 자도 없으면 빈 것으로 봅니다.
 *
 * 편집기는 빈 상태를 `<p></p>` 로 들고 있어서 문자열 길이로는 못 가릅니다.
 * 빈 것을 빈 것으로 안 돌려주면 화면에 빈 상자가 남습니다.
 */
const hasText = (html) =>
  String(html ?? '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim().length > 0

/* ── 조회 ───────────────────────────────────────────────────── */

const site = data.site ?? {}
const allCategories = data.categories ?? []
const allProjects = data.projects ?? []
const allPages = data.pages ?? []
const allSitePages = data.sitePages ?? []

const hiddenDirs = new Set(
  allCategories.filter((c) => c.visible === false).map((c) => nfc(c.dir))
)
const pageBySlug = new Map(allPages.map((p) => [p.slug, p]))

// 프로젝트가 들고 있는 category 는 폴더명입니다. 화면에 쓸 이름은
// category.md 의 name 이라 여기서 한 번 이어줍니다
const catByDir = new Map(allCategories.map((c) => [nfc(c.dir), c]))

const isListed = (p) =>
  !hiddenDirs.has(nfc(p.category)) && pageBySlug.get(p.slug)?.unlisted !== true

/**
 * 가격을 그리는 꼴 — 주인은 여기 하나. scan 이 note.md 의 price 를 { amount } · { text } 로 갈라 둔 것(normalizePrice)을
 * 「120,000원」 또는 쓴 글 그대로. 사이트 설정 「가격 보이기」(showPrice)가 false 면 '' — 없으면 켬.
 * 쉼표는 손으로 찍습니다 — toLocaleString 은 실행 환경의 지역 설정을 따라 빌드마다 달라질 수 있습니다
 */
export function priceLabel(price) {
  if (site.showPrice === false || !price) return ''
  if (Number.isSafeInteger(price.amount) && price.amount >= 0) return `${String(price.amount).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}원`
  return typeof price.text === 'string' ? price.text : ''
}

export function getSite() {
  return {
    ...site,
    // 로고는 머리에 작게 나오고 원본 그대로여야 합니다 —
    // 파비콘·OG 처럼 파생본을 만들지 않고 파일을 그대로 씁니다
    logo: assetUrl(site.logo),
    logoDark: assetUrl(site.logoDark),
    favicon: assetUrl(site.favicon),
    ogImage: assetUrl(site.ogImage),
    about: { ...site.about, image: image(site.about?.image) },
    address: { ...site.address, mapImage: image(site.address?.mapImage) },
    // 푸터는 글 열과 같은 본문 HTML 입니다. 빈 것은 여기서 '' 로 눌러
    // 화면이 「있다/없다」만 보고 그리게 합니다.
    // 배경 단계도 글이 없으면 함께 없앱니다 — 글 없이 색만 깔린 띠가 남으면
    // 화면에서는 그것이 무엇인지 알 수 없습니다
    footer: hasText(site.footer) ? withTargets(site.footer) : '',
    footerStage: hasText(site.footer) ? String(site.footerStage ?? '') : '',
    // 카카오톡 채널 채팅 단추가 갈 곳. scan 이 단추를 켰고 주소를 읽었을 때만 만듭니다(kakaoChatUrl) — 비면 단추 없음
    chatUrl: String(site.kakaoChatUrl ?? ''),
    // 상품 소개형 문의 상자의 카카오톡 채널 주소. scan 이 그 템플릿일 때만 만듭니다(채팅 단추를 꺼 두어도) — 비면 그 줄 없음
    contactKakaoUrl: String(site.contactKakaoUrl ?? ''),
  }
}

/**
 * 내비게이션에 오르는 기본 페이지. 소개·연락처럼 프로젝트에 딸리지 않은 것들.
 * 카테고리와 같은 주소 공간을 쓰므로 라우트도 한 곳에서 만듭니다.
 */
export const PORTFOLIO = { slug: 'portfolio', label: 'Portfolio', href: '/portfolio' }

/**
 * 첫 화면. 블록이 하나도 없으면 null 입니다 —
 * 그때는 index 가 프로필 한 덩어리를 대신 그립니다.
 * 페이지는 만들었는데 안이 비어 있는 경우도 같이 걸러집니다.
 */
export function getMainPage() {
  const p = allSitePages.find((x) => x.home)
  if (!p) return null
  const blocks = normalizeBlocks(p.blocks)
  return blocks.length ? { title: p.title, blocks } : null
}

/** 위 내비게이션에 오르는 것들. 첫 화면과 숨긴 페이지는 빠집니다 */
export function getSitePages() {
  return allSitePages
    .filter((p) => !p.home && p.visible !== false)
    .map((p) => ({
      slug: p.slug,
      title: p.title,
      menu: p.menu || p.title,
      href: `/${encodeURIComponent(p.slug)}`,
    }))
}

export function getSitePage(slug) {
  const p = allSitePages.find((x) => x.slug === slug && !x.home)
  return p ? { slug, title: p.title, blocks: normalizeBlocks(p.blocks) } : null
}

/** 카테고리와 기본 페이지가 같은 주소 공간을 씁니다 */
export function getTopRoutes() {
  return [
    ...getCategories().map((c) => ({ params: { slug: c.slug }, props: { kind: 'category' } })),
    // 숨긴 페이지도 주소는 살립니다. 보낸 링크가 죽지 않게
    ...allSitePages.filter((p) => !p.home).map((p) => ({ params: { slug: p.slug }, props: { kind: 'page' } })),
  ]
}

export function getCategories() {
  return allCategories
    .filter((c) => c.visible !== false)
    .map((c) => ({ ...c, projects: getProjectsIn(c.slug) }))
    .filter((c) => c.projects.length > 0) // 빈 카테고리는 내비게이션에서 뺀다
}

export function getProjectsIn(categorySlug) {
  return allProjects
    .filter((p) => nfc(p.category) === nfc(categorySlug) && isListed(p))
    .map(toCard)
}

/**
 * 메인에 올릴 이미지. note.md 의 mainShow 가 정합니다.
 *
 * 프로젝트 노출(hidden)과는 별개입니다 — 프로젝트 화면에서 뺀 그림도
 * 메인에는 올릴 수 있습니다. 다만 목록에서 빠진 프로젝트(숨긴 카테고리·
 * unlisted)는 여기서도 빠집니다. 메인도 목록이기 때문입니다
 */
export function getMainImages(order = 'new') {
  return allProjects
    .filter(isListed)
    .flatMap((p) => (p.media ?? [])
      .filter((m) => m.main && m.type === 'image')
      .map((m) => ({ p, img: image(m) })))
    .filter((x) => x.img)
    .sort((a, b) => byDate(a.p, b.p, order))
    .map(({ p, img }) => ({ ...img, title: p.title, price: priceLabel(p.price), href: `/work/${encodeURIComponent(p.slug)}` }))
}

/** 연·월 정렬. 값은 2024 · 2024-02 · 2024-02-15 셋 다 나오는데
 *  자리수가 늘어나는 모양이라 글자 그대로 비교해도 순서가 맞습니다 */
const byDate = (a, b, order) =>
  (order === 'old' ? 1 : -1) * String(a.date ?? '').localeCompare(String(b.date ?? ''))

/**
 * 포트폴리오 열. 카드나 그림을 골라 격자로 냅니다.
 *
 * 무엇을 낼지는 둘입니다 — 고른 카테고리 · 메인 노출.
 * 카테고리를 둘 이상 골랐을 때만 격자 위에 내비게이션이 붙습니다.
 * 거르기는 그 페이지 안에서 끝납니다 — 주소가 바뀌지 않습니다.
 *
 * 개수는 정렬한 뒤에 자릅니다. 거르기보다 먼저라, 카테고리를 눌렀을 때
 * 잘려 나간 것이 되살아나지는 않습니다 — 화면에 있는 것만 걸러집니다.
 *
 * 제목(heading)은 격자 위에 한 줄, 이름(showName)은 칸마다 붙습니다.
 * 둘은 별개라 제목만 두고 이름을 끄거나 그 반대도 됩니다.
 */
function portfolioCell(c) {
  const source = c.source === 'main' ? 'main' : 'category'
  const order = c.order === 'old' ? 'old' : 'new'
  const cats = (c.cats ?? []).map(nfc).filter(Boolean)
  // 0 이나 빈 값이면 전부입니다
  const n = Math.round(Number(c.limit) || 0)
  const cut = (list) => (n > 0 ? list.slice(0, n) : list)
  // 껐으면 글은 남아 있어도 내보내지 않습니다
  const heading = c.showHeading === false ? '' : String(c.heading ?? '').trim()
  const showName = c.showName !== false

  if (source === 'main') {
    // 카드와 같이 그 프로젝트로 갑니다. 그림만 다르고 가는 곳은 같습니다
    const items = cut(getMainImages(order))
    return items.length
      ? { kind: 'portfolio', view: 'images', items, nav: [], heading, showName }
      : null
  }

  const picked = allProjects.filter((p) => isListed(p) && cats.includes(nfc(p.category)))
  if (!picked.length) return null

  const items = cut(picked.slice().sort((a, b) => byDate(a, b, order)))
    .map((p) => ({ ...toCard(p), cat: nfc(p.category) }))

  // 고르기만 하고 그 카테고리에 낼 것이 없으면 단추도 내지 않습니다.
  // 눌렀는데 아무것도 안 나오는 단추가 남습니다
  const nav = cats.length > 1
    ? cats
      .filter((d) => items.some((it) => it.cat === d))
      .map((d) => ({ dir: d, name: catByDir.get(d)?.name || d }))
    : []

  return { kind: 'portfolio', view: 'cards', items, nav: nav.length > 1 ? nav : [], heading, showName }
}

function toCard(p) {
  return {
    slug: p.slug,
    title: p.title,
    client: p.client,
    date: p.date,
    tags: p.tags ?? [],
    level: p.level,
    price: priceLabel(p.price),
    href: `/work/${encodeURIComponent(p.slug)}`,
    cover: image('@' + p.dir + '/' + p.cover),
  }
}

/** getStaticPaths 용. 숨긴 카테고리·unlisted 도 주소는 유지됩니다 */
export function getWorkRoutes() {
  return allProjects
    .filter((p) => HIDDEN_CATEGORY_KEEPS_URL || !hiddenDirs.has(nfc(p.category)))
    .map((p) => ({ params: { slug: p.slug } }))
}

/**
 * 프로젝트 상세 — 머리 · 사진 영역은 늘 프로젝트 것, 그 아래에 설명페이지의 블록(「상세 설명」)이 있을 때만 붙습니다.
 * 설명페이지에서 가져오는 것은 블록과 「목록에 감추기」(unlisted)뿐 — 제목 · 클라이언트 · 연월 · 대표 그림의 주인은 프로젝트 하나
 * (2026-11-11 진만 결정. 전에는 설명페이지가 상세를 통째로 대신해 그 제목 · cover 가 이겼음).
 * 관리 화면의 설명페이지 저장(savePage)은 제목 등을 계속 베껴 씀 — 옛 도구로 되돌아가도 같은 제목으로 보이게.
 * 주소는 프로젝트에 속하므로 늘 같은 slug 입니다.
 */
export function getWork(slug) {
  const p = allProjects.find((x) => x.slug === slug)
  if (!p) return null
  // 「목록에 감추기」는 전처럼 같은 주소의 설명페이지에서(isListed 와 같은 판단). 블록은 그 프로젝트에 딸린 것(hasPage)일 때만
  const page = pageBySlug.get(slug)
  const blocks = page && p.hasPage ? normalizeBlocks(page.blocks) : []

  const base = {
    slug,
    title: p.title,
    client: p.client,
    date: p.date,
    // 표시 이름이 없으면 폴더명을 그대로 씁니다. 주소는 언제나 slug 입니다 —
    // 이름이 바뀌어도 이미 보낸 링크가 죽지 않아야 합니다
    category: catByDir.get(nfc(p.category))?.name || p.category,
    categoryHref: `/${encodeURIComponent(catByDir.get(nfc(p.category))?.slug ?? p.category)}`,
    // 머리 상자는 설명페이지와 기본 상세가 똑같이 씁니다. 그래서 여기 둡니다
    summary: p.summary ?? '',
    tech: p.tech ?? [],
    tags: p.tags ?? [],
    // 그 작업이 실제로 돌아가는 곳. 비어 있으면 화면에서 줄 자체가 없습니다
    site: p.site ?? '',
    // 가격 — 그리는 꼴까지 끝낸 글(priceLabel). 비면 화면에서 줄 자체가 없습니다
    price: priceLabel(p.price),
    unlisted: page?.unlisted === true || hiddenDirs.has(nfc(p.category)),
    // href 는 해시 이름이라 download 로 원래 이름을 되살립니다
    attachments: (p.attachments ?? [])
      .filter((a) => a.public === true)
      .map((a) => ({ name: a.file, ext: a.ext, href: assetUrl('@' + p.dir + '/' + a.file) }))
      .filter((a) => a.href),
  }

  // 노출로 둔 이미지. note.md 에 hidden 목록이 없으면 전부입니다
  const shown = (p.media ?? [])
    .filter((m) => !m.hidden && m.type === 'image')
    .map((m) => image(m))
    .filter(Boolean)

  return {
    ...base,
    kind: blocks.length ? 'page' : 'detail',
    cover: image('@' + p.dir + '/' + p.cover),
    media: shown,
    // 상세 설명 — 사진 영역 아래 블록. 없으면 빈 배열(템플릿은 길이만 봄)
    blocks,
  }
}
