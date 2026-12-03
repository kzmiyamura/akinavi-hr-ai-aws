// 駅名→都道府県の解決テスト（2026-08-18）
//
// 実害: 「【最寄】東武東上線 霞ヶ関駅(埼玉県)」が東京都として登録された。
//   原因1: ヶ→ケ 正規化が別駅を潰す（霞ヶ関=東武東上線/埼玉、霞ケ関=東京メトロ/東京）
//   原因2: ハードコードマップの '霞ヶ関' が東京都（値が逆）
//   原因3: 本文に明記された「(埼玉県)」が使われていない
//
// 判定ロジックは _extractors.gen.mjs 経由で index.ts の実物を読む（レプリカを持たない）。
// index.ts を変更したら先に node scripts/sync_extractors.mjs を実行すること。
//
//   node scripts/test_station_prefecture.mjs
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { join, dirname } from 'path'
import { extractPrefectureFromStationText, findPrefectureNextToStation, stationNameCandidates } from './_extractors.gen.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DB = JSON.parse(readFileSync(join(__dirname, '../supabase/functions/inbound-email/station_data.json'), 'utf8'))
const genSrc = readFileSync(join(__dirname, '_extractors.gen.mjs'), 'utf8')

const results = []
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

// ── 1. 明示された都道府県が最優先 ────────────────────────────
check('明示: 東武東上線 霞ヶ関駅(埼玉県) → 埼玉県',
  extractPrefectureFromStationText('東武東上線 霞ヶ関駅(埼玉県)') === '埼玉県')
check('明示: ※神奈川 のような接尾辞なし表記も拾う',
  extractPrefectureFromStationText('名鉄 犬山駅 ※神奈川') === '神奈川県')
check('明示なしなら null（推定に委ねる）',
  extractPrefectureFromStationText('霞ヶ関駅') === null)
check('明示なし: 路線名だけでは県を作らない',
  extractPrefectureFromStationText('東武東上線 霞ヶ関駅') === null)

// ── 2. ヶ/ケ を潰さない（原表記が先） ───────────────────────
{
  const cands = stationNameCandidates('東武東上線 霞ヶ関駅')
  const iRaw = cands.indexOf('霞ヶ関')
  const iNorm = cands.indexOf('霞ケ関')
  check('候補に原表記「霞ヶ関」が含まれる', iRaw >= 0, JSON.stringify(cands))
  check('候補に正規化形「霞ケ関」も残る（保土ヶ谷対策）', iNorm >= 0)
  check('原表記が正規化形より先に来る', iRaw >= 0 && iNorm >= 0 && iRaw < iNorm,
    `霞ヶ関=${iRaw} 霞ケ関=${iNorm}`)
}

// ── 3. データ側の事実（この前提が崩れたら上の修正は無意味） ──
check('station_data: 霞ヶ関 = 東武東上線・埼玉県',
  DB['霞ヶ関']?.every(e => e.prefecture === '埼玉県') && DB['霞ヶ関']?.some(e => e.line.includes('東武東上線')))
check('station_data: 霞ケ関 = 東京メトロ・東京都',
  DB['霞ケ関']?.every(e => e.prefecture === '東京都'))

// ── 4. ハードコードマップの事実誤りが消えている ──────────────
check("ハードコードから '霞ヶ関': '東京都' が消えている",
  !/'霞ヶ関'\s*:\s*'東京都'/.test(genSrc))
check("ハードコードから '町田': '神奈川県' が消えている（町田駅は東京都）",
  !/'町田'\s*:\s*'神奈川県'/.test(genSrc))

// ── 5. 保土ヶ谷（正規化が必要な既存ケース）を壊していない ────
{
  const cands = stationNameCandidates('JR横須賀線 保土ヶ谷駅')
  const hit = cands.find(c => DB[c])
  check('保土ヶ谷: 正規化フォールバックでDB命中する',
    !!hit && DB[hit].every(e => e.prefecture === '神奈川県'), `命中=${hit}`)
}

// ── 6. 駅のすぐ後ろの括弧の県（2026-12-03 Visionary AI 名簿） ──
// 件名は別人（TK・萩原天神駅（大阪府堺市））で、全文の最初の県が大阪府だった
{
  const text = '【1月〜】… / 萩原天神駅（大阪府堺市）/ 27歳男性\n）KT_瀬田駅（滋賀県大津市）\n　Java経験3年7ヶ月'
  check('括弧の県: 瀬田駅（滋賀県大津市）→ 滋賀県（件名の大阪府ではない）',
    findPrefectureNextToStation('瀬田駅', text) === '滋賀県')
  check('括弧の県: 駅名に「駅」が無くても引ける',
    findPrefectureNextToStation('瀬田', text) === '滋賀県')
  check('括弧の県: （JR京都線）は県ではない',
    findPrefectureNextToStation('高槻駅', '最寄：高槻駅（JR京都線）') === null)
  check('括弧の県: 括弧が無ければ null',
    findPrefectureNextToStation('瀬田駅', '最寄：瀬田駅 徒歩5分　大阪府在住') === null)
  check('括弧の県: 転居予定の県は居住地ではない',
    findPrefectureNextToStation('東新宿駅', '【最寄】東新宿駅（2027年1月頃に大分県へ転居予定）') === null)
  check('括弧の県: 同名駅を書き手の県で判別（香川駅（神奈川県））',
    findPrefectureNextToStation('香川駅', '【最 寄】香川駅（神奈川県）') === '神奈川県')
  check('括弧の県: 他の駅の括弧は見ない',
    findPrefectureNextToStation('瀬田駅', text.replace('瀬田駅（滋賀県大津市）', '瀬田駅')) === null)
}

const failed = results.filter(r => !r.ok)
console.log(`\n=== ${results.length - failed.length}/${results.length} PASS ===`)
if (failed.length) { console.log('失敗:', failed.map(f => f.name).join(', ')); process.exit(1) }
