/**
 * 「상품 소개형」 템플릿 — 상품을 사진 · 이름 · 가격의 칸으로, 상세는 왼쪽 사진 · 오른쪽 이름 · 가격 · 「문의하기」.
 * 장바구니 · 결제는 없습니다 — 손님은 문의(사이트 설정의 연락처)나 판매처(프로젝트의 「홈페이지」)로 갑니다.
 * 내보내는 이름은 「기본」(../basic/index.js)과 같고, 머리 · 메뉴 · 푸터와 기본 CSS 는 「기본」 것을 빌려 씁니다(Base.astro) —
 * 그래서 「기본」의 site.css · Base.astro · CatNav.astro 를 고치면 이 템플릿도 바뀝니다.
 */

/* tools/scan.mjs 의 listTemplates 가 글자로 읽어 JSON 으로 풉니다 — 키 · 글은 큰따옴표, 끝 쉼표 없음, 닫는 } 는 줄 맨 앞.
 * fonts — 글꼴(site.json 의 font). 첫째가 기본. 이름은 product.css 의 [data-font=…] 와 같아야 합니다 */
export const meta = {
  "label": "상품 소개형",
  "description": "상품 사진 · 이름 · 가격과 「문의하기」 — 장바구니 · 결제는 없습니다. 손님은 문의 · 판매처로 갑니다",
  "thumb": "",
  "fonts": [
    { "name": "sans", "label": "고딕", "description": "Pretendard" },
    { "name": "serif", "label": "명조", "description": "마루부리" }
  ]
}

export { default as Base } from './Base.astro'
export { default as Home } from './Home.astro'
export { default as PortfolioList } from './PortfolioList.astro'
export { default as TopPage } from './TopPage.astro'
export { default as Work } from './Work.astro'
export { default as NotFound } from './NotFound.astro'
export { default as PortfolioCell } from './PortfolioCell.astro'
