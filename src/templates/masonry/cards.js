/** 목록의 프로젝트(source.js 의 카드)를 쌓기 칸으로. 여러 카테고리를 섞을 때는 연월이 새것부터 — 같으면 원래 차례 */
export const tile = (p) => ({ href: p.href, img: p.cover, title: p.title, sub: p.price })

export function cards(categories) {
  return categories.flatMap((c) => c.projects)
    .map((p, i) => ({ p, i }))
    .sort((a, b) => String(b.p.date ?? '').localeCompare(String(a.p.date ?? '')) || a.i - b.i)
    .map(({ p }) => tile(p))
}
