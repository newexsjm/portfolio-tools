/** 목록의 프로젝트(source.js 의 카드)를 한 점으로 — 그림 아래 한 줄은 제목, 그 옆에 연도 · 클라이언트 · 가격 */
export const piece = (p) => ({
  href: p.href,
  img: p.cover,
  title: p.title,
  sub: [String(p.date ?? '').slice(0, 4), p.client, p.price].filter(Boolean).join(' · '),
})
