/** 위 메뉴의 포트폴리오 글 · 목록 쪽 제목. 주소는 그대로 /portfolio(source.js 의 PORTFOLIO.href) */
export const MENU = '상품'

/** 목록의 프로젝트(source.js 의 카드)를 상품 칸으로 */
export const item = (p) => ({ href: p.href, img: p.cover, title: p.title, price: p.price, tags: p.tags })
