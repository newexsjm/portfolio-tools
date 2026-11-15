/**
 * 「기본」 템플릿 — 쪽 파일(src/pages/)과 공용 부품이 부르는 것은 이 목록뿐입니다.
 * 다른 템플릿도 같은 이름을 내보내야 합니다. 쪽 파일은 이 파일이 아니라
 * scan 이 만드는 data/template.js 를 부르므로 고른 템플릿 하나만 빌드에 들어갑니다.
 *
 *   Base          머리 · 메뉴 · 푸터를 두른 틀(title · description · ogImage · noindex)
 *   Home          첫 화면 /
 *   PortfolioList 카테고리별 목록 /portfolio
 *   TopPage       /{카테고리} · /{페이지} — props { slug, kind: 'category' | 'page' }
 *   Work          /work/{slug} — props { slug }
 *   NotFound      404
 *   PortfolioCell 블록의 포트폴리오 열 — props { cell }(source.js 가 정리한 것)
 *
 * 「메이슨리」(../masonry/) · 「작가형」(../artist/) · 「상품 소개형」(../product/)이 이 폴더의 Base.astro(그 안의 site.css) · CatNav.astro 를 빌려 씁니다 — 여기를 고치면 셋도 바뀝니다.
 */

/* 관리 화면 「사이트 설정 › 템플릿」에 보이는 것. tools/scan.mjs 의 listTemplates 가 이 줄부터 `}` 까지를 글자로 읽어
 * JSON 으로 풉니다 — 키 · 글은 큰따옴표, 끝 쉼표 없음, 닫는 } 는 줄 맨 앞. thumb 은 이 폴더 안의 그림 파일 이름(비면 이름만 보임) */
export const meta = {
  "label": "기본",
  "description": "카드 격자 — 대표 그림 · 제목 · 클라이언트 · 태그를 칸마다 보여 줍니다",
  "thumb": ""
}

export { default as Base } from './Base.astro'
export { default as Home } from './Home.astro'
export { default as PortfolioList } from './PortfolioList.astro'
export { default as TopPage } from './TopPage.astro'
export { default as Work } from './Work.astro'
export { default as NotFound } from './NotFound.astro'
export { default as PortfolioCell } from './PortfolioCell.astro'
