/**
 * 상단 메뉴의 색 · 아래 선 · 로고 판단.
 *
 * 템플릿마다 머리를 따로 그리지만 이 판단은 하나입니다 — 템플릿마다 두면
 * 한쪽만 고쳐져 글자와 배경이 엇갈립니다. 템플릿은 돌려받은 값을 걸기만 합니다.
 *
 * 둘 다 비어 있으면 아무 변수도 걸지 않습니다 — 템플릿 색이 그대로 나옵니다.
 * 글자색만 비어 있으면 배경의 밝기를 재서 검정·흰색 중 대비가 큰 쪽을 씁니다.
 * 사람이 고른 배경 위에서 글자가 안 보이는 것이 제일 나쁩니다.
 */

const rgb = (hex) => {
  const h = String(hex ?? '').replace('#', '')
  const six = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
  const n = Number.parseInt(six.slice(0, 6), 16)
  return Number.isNaN(n) ? null : [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

// WCAG 상대 휘도. 눈은 초록에 가장 민감해서 채널마다 무게가 다릅니다
const lum = ([r, g, b]) => {
  const lin = [r, g, b].map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}

/** site 는 getSite() 의 것(로고가 이미 주소로 바뀐 것). 돌려주는 것: { sticky, style, logo } */
export function topbarLook(site) {
  const topBg = String(site.topbar?.bg ?? '').trim()
  const sticky = site.topbar?.sticky === true

  const bgRgb = rgb(topBg)
  const topFg = String(site.topbar?.fg ?? '').trim()
    || (bgRgb ? ((lum(bgRgb) + 0.05) / 0.05 >= 1.05 / (lum(bgRgb) + 0.05) ? '#000000' : '#ffffff') : '')

  /**
   * 아래 선은 글자색을 옅게 쓴 것입니다. 배경만 어둡게 바꾸면 선이 옛 밝은 색으로
   * 남아 흰 줄처럼 도드라집니다.
   *
   * 진하기는 배경 밝기로 나눕니다. 밝은 바탕의 검은 선은 조금만 넣어도 보이고,
   * 어두운 바탕의 흰 선은 같은 값이면 거의 안 보입니다.
   * 지금 쓰는 기본 선(#dfe3e7 on #f7f8f9)이 검정 0.09 쯤이라 밝은 쪽을 그 언저리에 두고,
   * 어두운 쪽은 눈에 걸릴 만큼 올렸습니다 — 검정 바탕에서 #383838 정도가 됩니다.
   */
  const fgRgb = rgb(topFg)
  const darkTop = bgRgb ? lum(bgRgb) < 0.5 : false
  const topRule = fgRgb ? `rgba(${fgRgb.join(',')},${darkTop ? '.22' : '.12'})` : ''

  /**
   * 로고도 배경 밝기로 고릅니다. 글자색을 검정·흰색 중 고른 것과 같은 판단(darkTop)이라
   * 규칙이 하나입니다 — 로고만 따로 정하게 두면 글자와 로고가 엇갈립니다.
   *
   * 어두운 배경용이 비면 밝은 배경용으로 내려갑니다. 반대는 없습니다 —
   * 밝은 배경용이 비면 지금처럼 글자 로고입니다.
   */
  const logo = (darkTop && site.logoDark) || site.logo

  const style = [
    topBg ? `--top-bg:${topBg}` : null,
    topFg ? `--top-fg:${topFg}` : null,
    // 색을 정했을 때만 메뉴 글자를 흐리게 두고 hover·현재 위치에서 또렷하게 합니다.
    // 안 정했으면 지금 쓰던 회색·먹색 그대로입니다
    topFg ? '--top-dim:.68' : null,
    topRule ? `--top-rule:${topRule}` : null,
  ].filter(Boolean).join(';')

  return { sticky, style, logo }
}
