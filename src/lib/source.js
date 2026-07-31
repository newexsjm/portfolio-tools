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
      const g = image(c)
      if (g) cells.push({ kind: 'image', ...g, frame: c.frame ?? null, pct: c.pct ?? 100 })
    }
    if (!cells.length) continue
    out.push({ cols: Math.min(Math.max(b.cols ?? cells.length, 1), 3), stage: b.stage ?? null, cells })
  }
  return out
}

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

const isListed = (p) =>
  !hiddenDirs.has(nfc(p.category)) && pageBySlug.get(p.slug)?.unlisted !== true

export function getSite() {
  return {
    ...site,
    favicon: assetUrl(site.favicon),
    ogImage: assetUrl(site.ogImage),
    home: {
      ...site.home,
      cover: image(site.home?.cover),
      blocks: normalizeBlocks(site.home?.blocks),
    },
    about: { ...site.about, image: image(site.about?.image) },
    address: { ...site.address, mapImage: image(site.address?.mapImage) },
  }
}

/**
 * 내비게이션에 오르는 기본 페이지. 소개·연락처럼 프로젝트에 딸리지 않은 것들.
 * 카테고리와 같은 주소 공간을 쓰므로 라우트도 한 곳에서 만듭니다.
 */
export const PORTFOLIO = { slug: 'portfolio', label: 'Portfolio', href: '/portfolio' }

/** 첫 화면. 없으면 null 이고, 그때는 포트폴리오 목록이 첫 화면이 됩니다 */
export function getMainPage() {
  const p = allSitePages.find((x) => x.home)
  return p ? { title: p.title, blocks: normalizeBlocks(p.blocks) } : null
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

export function getFeatured() {
  return allProjects.filter((p) => p.featured && isListed(p)).map(toCard)
}

function toCard(p) {
  return {
    slug: p.slug,
    title: p.title,
    client: p.client,
    date: p.date,
    tags: p.tags ?? [],
    level: p.level,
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
 * 설명페이지가 있으면 그것, 없으면 기본 상세.
 * 주소는 프로젝트에 속하므로 둘 다 같은 slug 를 씁니다.
 */
export function getWork(slug) {
  const p = allProjects.find((x) => x.slug === slug)
  if (!p) return null
  const page = pageBySlug.get(slug)

  const base = {
    slug,
    title: page?.title || p.title,
    client: page?.client || p.client,
    date: page?.date || p.date,
    category: p.category,
    tech: p.tech ?? [],
    tags: p.tags ?? [],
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

  if (page && p.hasPage) {
    return {
      ...base,
      kind: 'page',
      cover: image(page.cover),
      blocks: normalizeBlocks(page.blocks),
      // 설명페이지는 골라 배치한 문서, 이건 이 작업에서 나온 것들.
      // 성격이 달라서 하나가 다른 하나를 지우지 않게 아래에 함께 둡니다
      media: shown,
    }
  }

  return {
    ...base,
    kind: 'detail',
    cover: image('@' + p.dir + '/' + p.cover),
    summary: p.summary,
    sections: [
      ['문제', p.problem],
      ['역할', p.role],
      ['결정과 이유', p.decisions],
      ['결과', p.result],
    ].filter(([, v]) => v?.trim()),
    media: shown,
  }
}
