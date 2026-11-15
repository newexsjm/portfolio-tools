/**
 * 「메이슨리」 템플릿 — 사진을 제 비율대로 엇갈려 쌓습니다. 내보내는 이름은 「기본」(../basic/index.js)과 같습니다.
 * 머리 · 메뉴 · 푸터와 기본 CSS 는 「기본」 것을 빌려 쓰고(Base.astro), 쌓기 규칙만 masonry.css 에 더합니다 —
 * 같은 모양을 두 벌로 들고 있지 않으려고. 그래서 「기본」의 site.css · Base.astro 를 고치면 이 템플릿도 함께 바뀝니다.
 */

/* tools/scan.mjs 의 listTemplates 가 글자로 읽어 JSON 으로 풉니다 — 키 · 글은 큰따옴표, 끝 쉼표 없음, 닫는 } 는 줄 맨 앞.
 * looks — 분위기(site.json 의 look). 첫째가 기본. 이름은 masonry.css 의 [data-look=…] · Grid.astro 의 GRID 와 같아야 합니다(어긋나면 그 분위기가 기본 색 · 틈으로 나옴) */
export const meta = {
  "label": "메이슨리",
  "description": "사진을 제 비율대로 엇갈려 쌓습니다 — 사진 위에 프로젝트 이름",
  "thumb": "",
  "looks": [
    { "name": "clean", "label": "깨끗한 흰 판", "description": "흰 바탕, 사진 아래쪽에 이름", "swatch": ["#ffffff", "#111111"] },
    { "name": "wall", "label": "검은 벽", "description": "사진이 좁은 틈으로 붙은 벽", "swatch": ["#0e0e0e", "#f2f2f0"] },
    { "name": "studio", "label": "부드러운 작업실", "description": "둥근 칸과 흰 이름표", "swatch": ["#efede8", "#2f5d50"] }
  ]
}

export { default as Base } from './Base.astro'
export { default as Home } from './Home.astro'
export { default as PortfolioList } from './PortfolioList.astro'
export { default as TopPage } from './TopPage.astro'
export { default as Work } from './Work.astro'
export { default as NotFound } from './NotFound.astro'
export { default as PortfolioCell } from './PortfolioCell.astro'
