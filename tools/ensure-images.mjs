#!/usr/bin/env node
/**
 * ensure-images.mjs — 미리보기를 띄우기 전에 이미지가 「있기는 한지」만 본다.
 *
 * npm run dev 전용입니다. build 와 dev:full 은 언제나 images 를 돌리므로
 * 여기를 안 거칩니다.
 *
 * 왜 있는가 — src/lib/source.js 가 data/assets.json 을 정적 import 합니다.
 * 없으면 astro dev 가 뜨기도 전에 죽습니다. 속도 요령이 아니라 첫 실행
 * 준비입니다.
 *
 * 「최신인지」는 안 봅니다. 낡았으면 dev:full 로 돌리십시오.
 *
 * 옛 dev 스크립트는 이 판정을 셸에서 했습니다(test -d · test -f · 괄호).
 * 윈도우 cmd 에 test 가 없어 여기로 옮겼습니다. 남은 것은 && 뿐이고
 * 그것은 sh 와 cmd 양쪽이 압니다.
 */
import { statSync } from 'node:fs'

const isDir  = (p) => statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false
const isFile = (p) => statSync(p, { throwIfNoEntry: false })?.isFile() ?? false

// 옛 dev 스크립트의 test -d / test -f 와 같은 판정입니다.
if (isDir('public/img') && isFile('data/assets.json')) process.exit(0)

console.log('이미지가 아직 없습니다. 먼저 만듭니다…')

// 자식 프로세스를 만들지 않습니다. build-images.mjs 는 import 하는 순간
// 도는 스크립트라, 부르면 그만이고 출력도 종료코드도 그대로 이어집니다.
// spawn('npm', …) 이었으면 윈도우에서 npm.cmd 라 안 돕니다.
//
// 인자를 안 넘깁니다. build-images.mjs 의 기본값이 images 스크립트가
// 넘기는 셋과 같은 값이라, 여기서 또 적으면 주인이 셋이 됩니다.
await import('./build-images.mjs')
