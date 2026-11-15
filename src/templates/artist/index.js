/**
 * 「작가형」 템플릿 — 그림을 한 점씩 세로로 크게, 아래에 한 줄. 내보내는 이름은 「기본」(../basic/index.js)과 같습니다.
 * 머리 · 메뉴 · 푸터와 기본 CSS 는 「기본」 것을 빌려 쓰고(Base.astro), 한 점씩 놓는 규칙만 artist.css 에 더합니다 —
 * 같은 모양을 두 벌로 들고 있지 않으려고. 그래서 「기본」의 site.css · Base.astro · CatNav.astro 를 고치면 이 템플릿도 바뀝니다.
 */

/* tools/scan.mjs 의 listTemplates 가 글자로 읽어 JSON 으로 풉니다 — 키 · 글은 큰따옴표, 끝 쉼표 없음, 닫는 } 는 줄 맨 앞.
 * looks — 분위기(site.json 의 look) · fonts — 글꼴(font). 첫째가 기본. 이름은 artist.css 의 [data-look=…] · [data-font=…] 와 같아야 합니다(어긋나면 기본으로 나옴) */
export const meta = {
  "label": "작가형",
  "description": "그림을 한 점씩 크게 — 아래에 제목 · 연도 · 클라이언트 한 줄",
  "thumb": "",
  "looks": [
    { "name": "gallery", "label": "흰 갤러리", "description": "여백이 주인공, 글은 작게", "swatch": ["#ffffff", "#111111"] },
    { "name": "dark", "label": "어두운 전시실", "description": "그림만 빛나게", "swatch": ["#121212", "#c9a86a"] },
    { "name": "paper", "label": "따뜻한 종이", "description": "화첩처럼", "swatch": ["#f4efe6", "#8a4b2f"] }
  ],
  "fonts": [
    { "name": "light", "label": "가는 고딕", "description": "Pretendard Light" },
    { "name": "serif", "label": "가는 명조", "description": "마루부리 Light" }
  ]
}

export { default as Base } from './Base.astro'
export { default as Home } from './Home.astro'
export { default as PortfolioList } from './PortfolioList.astro'
export { default as TopPage } from './TopPage.astro'
export { default as Work } from './Work.astro'
export { default as NotFound } from './NotFound.astro'
export { default as PortfolioCell } from './PortfolioCell.astro'
