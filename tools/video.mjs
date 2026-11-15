/**
 * 영상 — 올린 영상을 웹용 H.264 로 다시 압축합니다. 관리 서버(admin.mjs)가 가져다 씁니다.
 * 서버 없이 시험할 수 있게 관리 서버 밖에 둡니다(_scratch 의 시험이 이 파일을 직접 가져다 씁니다).
 * 설계는 PROJECT.md 「영상」.
 *
 * ffmpeg 는 저장소에도 package.json 에도 없습니다. 처음 영상을 올릴 때 한 번 받아
 * 자격 파일과 같은 자리(맥 ~/Library/Application Support/Nowfolio, 윈도우 %APPDATA%\Nowfolio)에 둡니다.
 * package.json 에 넣으면 Cloudflare 의 npm install 마다 리눅스 판을 받고, 그 받기가 실패하면 진만 사이트 배포가 멈춥니다.
 *
 * 받는 곳은 판마다 고정된 주소이고 우리가 호스팅하지 않습니다. 파일마다 크기와 sha256 을 여기 박아 두고
 * 하나라도 어긋나면 쓰지 않습니다 — 받는 곳의 파일이 바뀌거나 받다가 깨진 것을 그대로 돌리지 않으려는 것입니다.
 * 받은 것은 임시 이름에 두었다가 다 맞을 때만 제자리로 옮깁니다.
 *
 * 셋 다 GPL-3.0(nonfree 없음)이고 libx264 · zimg 가 들어 있어 같은 명령이 돕니다(2026-10-08 확인).
 * 맥 arm64 는 처음에 ffmpeg-static 의 판(osxexperts.net 6.0)이었는데 nonfree 로 빌드돼 스스로 「재배포 불가」라고
 * 밝혀서 martin-riedl.de 의 GPL 판으로 바꿨습니다.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile, readFile, readdir, chmod, copyFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createGunzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import path from 'node:path'
import { appDataDir } from './platform-publish.mjs'
import { VIDEO_MAX, VIDEO_WARN } from './scan.mjs'

/** 받는 것 — 바꿀 수 있는 것과, 못 바꿨을 때 그대로 받을 수 있는 것(브라우저가 바로 트는 것) */
export const VIDEO_IN = new Set(['.mp4', '.webm', '.mov'])
const VIDEO_OK = new Set(['.mp4', '.webm'])
/** 받는 영상의 상한. 넘으면 자르지 않고 받지 않습니다 */
export const VIDEO_IN_MAX = 500 * 1024 * 1024
export const VIDEO_SEC_MAX = 180
// 못 바꿨을 때는 해상도 · 비트레이트도 사람이 줄여야 하고, 바꾼 뒤에는 길이만 남습니다
const VIDEO_TIP = '8~10초 · 가로 1920 · 2~4MB 로 줄여서 올려 주세요.'
const SHORT_TIP = '배경 영상은 8~10초면 충분합니다 — 짧게 잘라서 다시 올리면 가벼워집니다.'
const mbText = (n) => `${(n / 1048576).toFixed(1)}MB`

const STATIC = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/'
const RIEDL = 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/'
// GPL-3.0 전문. ffmpeg-static 윈도우 판의 LICENSE 가 그것이라 세 판 모두 이 파일을 받아 둡니다
const GPL = { url: STATIC + 'win32-x64.LICENSE', size: 35147, sha256: '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903' }

/**
 * 플랫폼마다 받을 것. archive 는 받는 파일(gz · zip), bin 은 푼 실행 파일 — 둘 다 대조합니다.
 * notices 는 실행 파일 옆에 둘 만든 곳의 안내(save 이름으로)
 */
export const BUILDS = {
  'darwin-arm64': {
    version: '9.0.2', from: RIEDL,
    builder: 'https://ffmpeg.martin-riedl.de/ (Martin Riedl — Developer ID 서명 · Apple 공증)',
    source: 'https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz · 빌드 스크립트 https://git.martin-riedl.de/ffmpeg/build-script',
    archive: { url: RIEDL + 'ffmpeg.zip', kind: 'zip', size: 28395699, sha256: 'c8ed4c4e6978a03c485edbfe4e0a5dc2380f8a30bba5150531b31b094492d924' },
    bin: { size: 66332880, sha256: '2e11c6f90993cdb79fff84d3f90044d28316b310e75b3e030cfc9a54f2c9d384' },
    notices: [{ url: RIEDL + 'versions.txt', save: '구성.txt', size: 1948, sha256: 'fc92572e752e09b20e7ff28d64fb7096f7bc1a0d589b2e40f17ac91b7fd0ca61' }],
  },
  'darwin-x64': {
    version: '6.1.1', from: 'https://github.com/eugeneware/ffmpeg-static (릴리스 b6.1.1)',
    builder: 'https://evermeet.cx/ffmpeg/', source: 'https://ffmpeg.org/releases/ffmpeg-6.1.1.tar.xz',
    archive: { url: STATIC + 'ffmpeg-darwin-x64.gz', kind: 'gz', size: 25296431, sha256: '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106' },
    bin: { size: 78862176, sha256: 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894' },
    notices: [{ url: STATIC + 'darwin-x64.LICENSE', save: 'LICENSE.txt', size: 4346, sha256: '2e1d16c72fd74e12063776371da757322f8b77589386532f4fd8634bde7de1af' }],
  },
  'win32-x64': {
    version: '6.1.1', from: 'https://github.com/eugeneware/ffmpeg-static (릴리스 b6.1.1)',
    builder: 'https://www.gyan.dev/ffmpeg/builds/', source: 'https://github.com/FFmpeg/FFmpeg/commit/e38092ef93',
    archive: { url: STATIC + 'ffmpeg-win32-x64.gz', kind: 'gz', size: 29581307, sha256: '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77' },
    bin: { size: 82797568, sha256: '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00' },
    notices: [], // 이 판의 LICENSE 가 GPL 전문 자체
  },
}
const NOTICE_FILES = ['출처.txt', 'LICENSE.txt', '구성.txt', 'GPL-3.0.txt']

/** 사람에게 보일 이유를 담은 오류. code 로 갈래를 나눕니다(unsupported · offline · download · verify · broken · read · convert) */
export class VideoError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

const buildKey = () => `${process.platform}-${process.arch}`
/* 받는 폴더는 판마다 따로 — 이름에 판과 실행 파일 해시 앞 8자. 판을 바꾸면 새 이름이라 옛것을 안 쓰고 새로 받습니다
 * (옛 이름 ffmpeg-b6.1.1 은 세 판이 같은 이름이라 판별이 안 됐습니다) */
const folderOf = (b) => `ffmpeg-${b.version}-${b.bin.sha256.slice(0, 8)}`

/** ffmpeg 를 둘 자리. 이 컴퓨터에 맞는 판이 없으면 null. 시험은 home 을 따로 넘깁니다 */
export function ffmpegHome(base = appDataDir()) {
  const b = BUILDS[buildKey()]
  return b ? path.join(base, folderOf(b)) : null
}
const exeIn = (home) => path.join(home, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')

/** 받아 둔 것이 있으면 그 경로, 없으면 null. 크기만 봅니다 — 내용은 받을 때 대조했습니다 */
export async function ffmpegReady(home = ffmpegHome()) {
  const b = BUILDS[buildKey()]
  if (!b || !home) return null
  const s = await stat(exeIn(home)).catch(() => null)
  return s?.size === b.bin.size ? exeIn(home) : null
}

/** 받은 폴더에 둔 출처 · 라이선스를 한 글로. 없으면 null */
export async function ffmpegNotice(home = ffmpegHome()) {
  if (!(await ffmpegReady(home))) return null
  const parts = []
  for (const n of NOTICE_FILES) {
    const t = await readFile(path.join(home, n), 'utf8').catch(() => null)
    if (t) parts.push(`──── ${n} ────\n\n${t.trim()}\n`)
  }
  return parts.join('\n')
}

/* ------------------------------------------------------------------ *
 * 받기
 * ------------------------------------------------------------------ */

const IDLE_MS = 30_000 // 이만큼 한 바이트도 안 오면 끊긴 것으로 봅니다

/** 하나를 받아 dest 에 씁니다. 크기 · sha256 이 다르면 지우고 verify 오류 */
async function fetchVerified(url, dest, want, onBytes, fetchImpl) {
  const host = new URL(url).hostname
  const ctl = new AbortController()
  let idle = setTimeout(() => ctl.abort(), IDLE_MS)
  const poke = () => { clearTimeout(idle); idle = setTimeout(() => ctl.abort(), IDLE_MS) }
  let res
  try {
    res = await fetchImpl(url, { signal: ctl.signal, redirect: 'follow' })
  } catch (e) {
    clearTimeout(idle)
    throw new VideoError('offline', '인터넷에 연결되어 있지 않아 영상 도구를 받지 못했습니다. 연결한 뒤 다시 올려 주세요.')
  }
  if (!res.ok || !res.body) {
    clearTimeout(idle)
    throw new VideoError('download', `영상 도구를 받지 못했습니다(${host} 응답 ${res.status}). 잠시 뒤 다시 올려 주세요.`)
  }
  const hash = createHash('sha256')
  let got = 0
  const count = new Transform({
    transform(chunk, _enc, cb) {
      poke(); got += chunk.length; hash.update(chunk); onBytes(got)
      // 정해 둔 크기를 넘으면 더 받을 까닭이 없습니다
      cb(got > want.size ? new VideoError('verify', '') : null, chunk)
    },
  })
  try {
    await pipeline(Readable.fromWeb(res.body), count, createWriteStream(dest))
  } catch (e) {
    await rm(dest, { force: true })
    if (e instanceof VideoError) throw verifyError()
    throw new VideoError('offline', '받는 중에 인터넷이 끊겨 영상 도구를 받지 못했습니다. 다시 올려 주세요.')
  } finally {
    clearTimeout(idle)
  }
  if (got !== want.size || hash.digest('hex') !== want.sha256) {
    await rm(dest, { force: true })
    throw verifyError()
  }
}
const verifyError = () => new VideoError('verify',
  '받은 영상 도구가 정해 둔 것과 달라 쓰지 않습니다(받다가 깨졌거나 받는 곳의 파일이 바뀌었습니다). 다시 올려 보고, 같으면 진만에게 알려 주세요.')

async function sha256File(file) {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}

function runQuiet(exe, args, ms = 20_000) {
  return new Promise((resolve) => {
    let out = '', err = ''
    const p = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const t = setTimeout(() => p.kill(), ms)
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err += d })
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: String(e.message ?? e) }) })
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }) })
  })
}

/** 받은 묶음에서 실행 파일 하나를 꺼내 dest 로. zip 은 맥에만 있고 맥 기본 도구(ditto)로 풉니다 */
async function unpack(archive, kind, dest) {
  if (kind === 'gz') return pipeline(createReadStream(archive), createGunzip(), createWriteStream(dest))
  const out = `${dest}.d`
  await rm(out, { recursive: true, force: true })
  try {
    const r = await runQuiet('/usr/bin/ditto', ['-x', '-k', archive, out], 120_000)
    if (r.code !== 0) throw new VideoError('broken', `받은 영상 도구를 풀지 못했습니다(${r.err.trim().split('\n').pop() || r.code}).`)
    await rename(path.join(out, 'ffmpeg'), dest)
  } finally {
    await rm(out, { recursive: true, force: true })
  }
}

let installing = null

/**
 * ffmpeg 를 받아 둡니다. 이미 있으면 바로 경로를 돌려줍니다.
 * onState({ stage: 'download', got, total }) 로 받는 양을 알립니다.
 * 시험은 home · fetchImpl 을 갈아끼웁니다.
 */
export function ensureFfmpeg({ home = ffmpegHome(), onState = () => {}, fetchImpl = fetch } = {}) {
  installing ??= install({ home, onState, fetchImpl }).finally(() => { installing = null })
  return installing
}

async function install({ home, onState, fetchImpl }) {
  const b = BUILDS[buildKey()]
  if (!b || !home) throw new VideoError('unsupported', `이 컴퓨터(${buildKey()})에서는 영상을 바꿀 도구가 없습니다.`)
  const ready = await ffmpegReady(home)
  if (ready) return ready

  await mkdir(home, { recursive: true })
  const exe = exeIn(home)
  const dl = `${exe}.download`, tmp = `${exe}.tmp`
  const extras = [...b.notices, { ...GPL, save: 'GPL-3.0.txt' }]
  try {
    const total = b.archive.size + extras.reduce((n, x) => n + x.size, 0)
    let before = 0
    const tick = (n) => onState({ stage: 'download', got: before + n, total })
    // 안내부터 — 실행 파일이 제자리에 있으면 출처와 라이선스도 반드시 옆에 있습니다
    for (const x of extras) {
      await fetchVerified(x.url, path.join(home, `${x.save}.tmp`), x, tick, fetchImpl)
      before += x.size
    }
    await fetchVerified(b.archive.url, dl, b.archive, tick, fetchImpl)

    onState({ stage: 'unpack' })
    await unpack(dl, b.archive.kind, tmp)
    const s = await stat(tmp)
    if (s.size !== b.bin.size || (await sha256File(tmp)) !== b.bin.sha256) throw verifyError()
    if (process.platform !== 'win32') await chmod(tmp, 0o755)
    // 돌아가는지 한 번. 아키텍처가 다르거나 막혀 있으면 여기서 압니다
    const v = await runQuiet(tmp, ['-hide_banner', '-version'])
    if (v.code !== 0 || !/^ffmpeg version/m.test(v.out)) {
      throw new VideoError('broken', `받은 영상 도구가 이 컴퓨터에서 돌지 않습니다(${(v.err || v.out).trim().split('\n').pop() || v.code}).`)
    }

    for (const x of extras) await rename(path.join(home, `${x.save}.tmp`), path.join(home, x.save))
    await writeFile(path.join(home, '출처.txt'), [
      `이 폴더의 ffmpeg 는 포트폴리오 관리 화면이 영상을 웹용으로 바꿀 때 씁니다.`,
      `받은 날: ${new Date().toISOString().slice(0, 10)}`,
      ``,
      `판: ffmpeg ${b.version} (${buildKey()})`,
      `받은 곳: ${b.archive.url}`,
      `  sha256 ${b.archive.sha256}`,
      `묶어 낸 곳: ${b.from}`,
      `만든 곳: ${b.builder}`,
      `소스: ${b.source}`,
      `  함께 묶인 라이브러리(x264 등)의 판은 ${b.notices.some((x) => x.save === '구성.txt') ? '구성.txt 를' : '만든 곳의 안내를'} 보십시오.`,
      ``,
      `라이선스: GPL-3.0 이상(libx264 를 넣어 만든 판이라 전체가 GPL 입니다).`,
      `전문은 GPL-3.0.txt${b.notices.some((x) => x.save === 'LICENSE.txt') ? ', 만든 곳이 붙인 안내는 LICENSE.txt' : ''} 입니다.`,
      `관리 화면은 이 프로그램을 고치지 않고 따로 실행해서 부르기만 합니다.`,
      ``,
    ].join('\n'))
    await rename(tmp, exe)
    await dropOld(home)
    return exe
  } finally {
    await rm(dl, { force: true })
    await rm(tmp, { force: true })
    for (const x of extras) await rm(path.join(home, `${x.save}.tmp`), { force: true })
  }
}

/** 새 판을 다 받은 뒤에 옆의 옛 판 폴더(ffmpeg-…)를 지웁니다. 언제든 다시 받을 수 있는 것이라 남길 까닭이 없습니다 */
async function dropOld(home) {
  const dir = path.dirname(home), keep = path.basename(home)
  for (const n of await readdir(dir).catch(() => [])) {
    if (n !== keep && /^ffmpeg-/.test(n)) await rm(path.join(dir, n), { recursive: true, force: true }).catch(() => {})
  }
}

/* ------------------------------------------------------------------ *
 * 읽기 · 바꾸기
 * ------------------------------------------------------------------ */

/**
 * 영상의 길이 · 크기 · 색을 ffmpeg -i 의 출력에서 읽습니다(ffprobe 는 안 받습니다).
 * 영상 트랙이 없거나 못 읽으면 read 오류
 */
export async function videoInfo(exe, file) {
  const r = await runQuiet(exe, ['-hide_banner', '-nostdin', '-i', file])
  const text = r.err
  const line = text.split('\n').find((l) => /Stream #\d+:\d+.*: Video:/.test(l))
  if (!line) {
    throw new VideoError('read', '영상을 읽지 못했습니다. 다른 앱에서 mp4 로 저장해 다시 올려 주세요.')
  }
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text)
  const size = /, (\d{2,5})x(\d{2,5})[ ,[]/.exec(line)
  const rot = /displaymatrix: rotation of (-?[\d.]+) degrees/.exec(text)
  // 「yuv420p10le(tv, bt2020nc/bt2020/arib-std-b67, progressive)」 — 행렬/원색/전달
  const color = /\((?:tv|pc), ([\w-]+)\/([\w-]+)\/([\w-]+)/.exec(line)
  const transfer = color?.[3] ?? (/\b(arib-std-b67|smpte2084)\b/.exec(line)?.[1] ?? '')
  return {
    codec: /Video: (\w+)/.exec(line)?.[1] ?? '',
    duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
    width: size ? Number(size[1]) : 0,
    height: size ? Number(size[2]) : 0,
    rotation: rot ? Number(rot[1]) : 0,
    matrix: color?.[1] ?? '', primaries: color?.[2] ?? '', transfer,
    hdr: transfer === 'arib-std-b67' || transfer === 'smpte2084',
  }
}

/* 압축 기준 — PROJECT.md 「영상」. 여기가 주인입니다.
 * 긴 변 1920 이하(키우지 않음, 짝수). ffmpeg 가 회전 표시대로 먼저 세우므로 iw·ih 는 세운 뒤의 크기입니다 */
const SCALE = "scale='if(gte(iw,ih),min(1920,trunc(iw/2)*2),-2)':'if(gte(iw,ih),-2,min(1920,trunc(ih/2)*2))'"
/* 아이폰은 HDR(HLG)로 찍습니다. 그대로 8비트로 담으면 회색으로 뜹니다(흰색이 75% 로 남음).
 * 기준 흰색(203nit)을 SDR 흰색에 맞추고 그 위는 mobius 0.8 로 부드럽게 눌러 담습니다 —
 * clip 은 흰색은 같지만 하늘 같은 밝은 곳이 한 덩어리가 되고, 기본값(0.3)은 흰색이 11% 어두워집니다(2026-10-08 실측) */
const tonemap = (i) => `zscale=tin=${i.transfer}:pin=${/^bt2020/.test(i.primaries) ? i.primaries : 'bt2020'}:min=${/^bt2020/.test(i.matrix) ? i.matrix : 'bt2020nc'}`
  + ':t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:param=0.8:desat=0,zscale=t=bt709:m=bt709:r=tv'

/* 색 표시는 장(frame)에도 답니다. 9.0 은 장의 표시를 따르고 -color_* 옵션은 무시해, SDR 영상이 표시 없이 나왔습니다
 * (6.x 는 옵션을 따름 — 둘 다 두면 세 판이 같은 결과). 화소는 안 바꾸고 이름표만 bt709 */
const BT709 = 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709'

export function encodeArgs(input, output, info, { hdr = info.hdr } = {}) {
  return ['-hide_banner', '-nostdin', '-y', '-i', input,
    '-map', '0:v:0', '-vf', [hdr ? tonemap(info) : null, SCALE, 'setsar=1', 'format=yuv420p', BT709].filter(Boolean).join(','),
    '-fpsmax', '30',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '24', '-maxrate', '4M', '-bufsize', '8M', '-profile:v', 'high',
    '-force_key_frames', 'expr:gte(t,n_forced*2)',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    // 소리 · 자막 · 위치 같은 메타데이터는 뺍니다 — 사이트는 소리 없이 돌고, 아이폰 영상에는 찍은 곳이 들어 있습니다
    '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-movflags', '+faststart', '-f', 'mp4',
    '-progress', 'pipe:1', '-nostats', output]
}

/**
 * input 을 웹용 mp4 로 바꿔 output 에 씁니다. onProgress(0~1).
 * HDR 바꾸기가 실패하면 톤매핑 없이 한 번 더 — 회색이라도 안 나오는 것보다 낫습니다
 */
export async function toWebVideo(exe, input, output, info, { onProgress = () => {}, timeoutMs = 20 * 60_000 } = {}) {
  let hdr = info.hdr
  let r = await encode(exe, encodeArgs(input, output, info, { hdr }), info, onProgress, timeoutMs)
  if (r.code !== 0 && hdr) { hdr = false; r = await encode(exe, encodeArgs(input, output, info, { hdr }), info, onProgress, timeoutMs) }
  if (r.code !== 0) {
    await rm(output, { force: true })
    const last = r.err.trim().split('\n').filter((l) => !/^\s*$/.test(l)).slice(-1)[0] ?? ''
    throw new VideoError('convert', `영상을 웹용으로 바꾸지 못했습니다${r.timedOut ? '(너무 오래 걸려 멈췄습니다)' : ''}${last ? ` — ${last.trim().slice(0, 160)}` : ''}`)
  }
  return { tonemapped: hdr }
}

function encode(exe, args, info, onProgress, timeoutMs) {
  return new Promise((resolve) => {
    let err = '', buf = '', timedOut = false
    const p = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const t = setTimeout(() => { timedOut = true; p.kill() }, timeoutMs)
    p.stdout.on('data', (d) => {
      buf += d
      const lines = buf.split('\n'); buf = lines.pop()
      for (const l of lines) {
        const m = /^out_time_us=(\d+)/.exec(l)
        if (m && info.duration > 0) onProgress(Math.min(1, Number(m[1]) / 1e6 / info.duration))
      }
    })
    // 오류의 마지막 몇 줄만 남깁니다 — 긴 영상의 경고가 메모리를 채우지 않게
    p.stderr.on('data', (d) => { err = (err + d).slice(-8000) })
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, err: String(e.message ?? e) }) })
    p.on('close', (code) => { clearTimeout(t); resolve({ code, err, timedOut }) })
  })
}

/** 다른 디스크로 옮길 때(EXDEV) — 옆에 숨긴 이름으로 복사해 두고 이름만 바꿉니다 */
export async function moveInto(from, to) {
  try { await rename(from, to); return } catch (e) { if (e.code !== 'EXDEV') throw e }
  const part = path.join(path.dirname(to), `.${path.basename(to)}.part`)
  try {
    await copyFile(from, part)
    await rename(part, to)
  } finally {
    await rm(part, { force: true })
    await rm(from, { force: true })
  }
}

/* ------------------------------------------------------------------ *
 * 업로드 한 건 — 관리 화면의 배경 영상 칸이 부릅니다(admin.mjs 의 addSiteVideo)
 * ------------------------------------------------------------------ */

/** onState 로 받은 것을 화면에 쓸 한 줄로 */
export function stateText(st) {
  if (st.stage === 'receive') return '영상을 받는 중…'
  if (st.stage === 'download') return `영상 도구를 받는 중 — 처음 한 번만 (${Math.round(st.got / 1048576)}MB / ${Math.round(st.total / 1048576)}MB)`
  if (st.stage === 'unpack') return '영상 도구를 확인하는 중…'
  if (st.stage === 'read') return '영상을 읽는 중…'
  if (st.stage === 'convert') return `영상을 웹용으로 바꾸는 중 — ${Math.floor((st.pct ?? 0) * 100)}%`
  return ''
}

const clock = (sec) => `${Math.floor(sec / 60)}분 ${Math.round(sec % 60)}초`

/**
 * 받은 영상(src, size 바이트)을 사이트에 둘 모양으로 만듭니다. 결과 파일은 workDir 안에 둡니다 —
 * 제자리로 옮기는 것은 부른 쪽이 합니다(이름 겹침 · _site/ 는 admin.mjs 의 몫).
 *
 * 돌려주는 것 { out, name, converted, size, before, tonemapped, notices[] }.
 * 받지 않을 때는 VideoError 를 던집니다 — 메시지가 곧 화면에 보일 문구입니다.
 *
 * 바꾸지 못하면(도구를 못 받음 · 못 읽음 · 바꾸기 실패) mp4 · webm 이고 20MB 이하일 때만
 * 원본 그대로 받고 그 이유를 notices 에 적습니다. 지금보다 나빠지는 길은 없습니다.
 */
export async function prepareVideo({ filename, src, size, workDir, home = ffmpegHome(), onState = () => {}, fetchImpl = fetch }) {
  const kind = path.extname(String(filename)).toLowerCase()
  const base = path.basename(String(filename), path.extname(String(filename))) || 'video'
  if (!VIDEO_IN.has(kind)) throw new VideoError('kind', `${kind || '이 파일'} 는 받지 않습니다. mp4 · mov · webm 으로 올려 주세요.`)
  if (size > VIDEO_IN_MAX) {
    throw new VideoError('too-big', `영상이 ${mbText(size)} 입니다. ${VIDEO_IN_MAX / 1048576}MB 를 넘으면 받지 않습니다(자르지 않습니다).\n\n${SHORT_TIP}`)
  }

  const asIs = (why) => {
    if (VIDEO_OK.has(kind) && size <= VIDEO_MAX) {
      const notices = [`웹용으로 바꾸지 못해 그대로 올렸습니다 — ${why}`]
      if (size > VIDEO_WARN) notices.push(`영상이 ${mbText(size)} 입니다. 느린 회선에서 안 뜰 수 있습니다.\n\n${VIDEO_TIP}`)
      return { out: src, name: base + kind, converted: false, size, before: size, tonemapped: false, notices }
    }
    const limit = VIDEO_OK.has(kind) ? ` 그대로 받기에는 ${mbText(size)} 라 ${VIDEO_MAX / 1048576}MB 를 넘습니다.` : ` ${kind} 는 브라우저가 바로 틀지 못해 그대로 받을 수도 없습니다.`
    throw new VideoError('fallback', `${why}${limit}\n\n${VIDEO_TIP}`)
  }

  let exe
  try { exe = await ensureFfmpeg({ home, onState, fetchImpl }) } catch (e) { return asIs(e.message) }

  onState({ stage: 'read' })
  let info
  try { info = await videoInfo(exe, src) } catch (e) { return asIs(e.message) }
  if (info.duration > VIDEO_SEC_MAX) {
    throw new VideoError('too-long', `영상이 ${clock(info.duration)} 입니다. ${VIDEO_SEC_MAX / 60}분을 넘으면 받지 않습니다(자르지 않습니다).\n\n${SHORT_TIP}`)
  }

  onState({ stage: 'convert', pct: 0 })
  const out = path.join(workDir, 'web.mp4')
  let r
  try { r = await toWebVideo(exe, src, out, info, { onProgress: (pct) => onState({ stage: 'convert', pct }) }) } catch (e) { return asIs(e.message) }

  // 바꾼 결과에도 같은 선을 긋습니다 — 마지막 방어선
  const outSize = (await stat(out)).size
  if (outSize > VIDEO_MAX) {
    await rm(out, { force: true })
    throw new VideoError('too-big', `웹용으로 바꿔도 ${mbText(outSize)} 입니다. ${VIDEO_MAX / 1048576}MB 를 넘으면 배포가 통째로 실패해서 받지 않습니다.\n\n${SHORT_TIP}`)
  }
  const notices = []
  if (outSize > VIDEO_WARN) notices.push(`웹용으로 바꾼 뒤에도 ${mbText(outSize)} 입니다. 느린 회선에서 늦게 뜰 수 있습니다.\n\n${SHORT_TIP}`)
  return { out, name: `${base}.mp4`, converted: true, size: outSize, before: size, tonemapped: r.tonemapped, notices }
}
