#!/usr/bin/env node
// llm_extract/shadow_worker.mjs — LLM抽出シャドーワーカー（1日運転用）
//
// 本番regexパイプラインが作った新規候補者を5分おきにポーリングし、
// 同じ入力（経歴書xlsx・メール本文）を LLMルーター(Haiku→検証→Sonnet)で解析して
// llm_shadow テーブルに並記録する。本番フィールドには一切書き込まない。
//
// 起動（環境変数は ~/.akinavi_shadow.env から自動で読む。SUPABASE_URL / SUPABASE_SERVICE_KEY）:
//   Windows: pm2 start scripts/llm_extract/shadow_worker.mjs --name akinavi-shadow
//   Mac/Linux: nohup node scripts/llm_extract/shadow_worker.mjs >> ~/akinavi_shadow.log 2>&1 & disown
import fs from 'fs'
import os from 'os'
import path from 'path'
import { buildGridInput, buildTextGridInput, normTech } from './lib.mjs'
import { extractProjects, extractBodyFields, extractBodyFieldsBatch, extractProjectFields, extractProjectInterpretation, extractRecommendation } from './run.mjs'
import { projectText, candidateText, buildRecommendationRecord } from './recommend_lib.mjs'
import { buildPatch, pickBodyFieldsFor, mergeSkills, techsFromProjects, SKILLS_REPLACE, isUsableName } from './apply.mjs'
import { buildProjectPatch, buildInterpretationPatch, DEFAULT_TITLE } from './project_apply.mjs'
import { downloadBoxFile } from './box_fetch.mjs'
import { resolveLocalResume, refreshLocalResumeIndex, storeLocalResume } from './local_resume.mjs'
import { checkAndAlert } from './llm_health.mjs'
import {
  trimBodyForLlm, projectLooksComplete, parseSkillFilterValue, buildSkillFilterClause, pacedAllowance,
  looksLikeCandidateSubject,
  shouldSkipBodyLlm,
  jstDayKey,
  shouldReuseAttachment,
} from './shadow_worker_lib.mjs'

// 環境変数が無ければ ~/.akinavi_shadow.env から読む。
// 他の llm_extract スクリプト（correct_candidate.mjs 等）は元からこの読み方で、
// ワーカーだけが `source` 前提だった。Windows の PowerShell には source が無く、
// pm2 で常駐させるときに環境変数を渡す手段が別途必要になっていたため揃える。
// 既に process.env にある値は上書きしない（pm2 --update-env での上書き運用を壊さない）。
for (const line of (() => {
  try { return fs.readFileSync(path.join(os.homedir(), '.akinavi_shadow.env'), 'utf8').split('\n') } catch { return [] }
})()) {
  const m = line.match(/(?:export\s+)?(\w+)=(.*)/)
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
}

const SUPABASE_URL = process.env.SUPABASE_URL
const KEY = process.env.SUPABASE_SERVICE_KEY
if (!SUPABASE_URL || !KEY) {
  console.error('SUPABASE_URL / SUPABASE_SERVICE_KEY を設定してください')
  console.error('（環境変数、または ~/.akinavi_shadow.env に2行書く。docs/HandsOn_Setup.md 第9章）')
  process.exit(1)
}

const STATE_FILE = path.join(os.homedir(), '.akinavi_shadow_state.json')
const CYCLE_MS = 5 * 60 * 1000
const MAX_PER_CYCLE = 15        // 1サイクルのLLM対象候補者上限
// 本文抽出をまとめて処理する人数。大きいほど固定費は下がるが、
// 1回のプロンプトが長くなり取り違え・出力切れのリスクが増えるため中庸にする
const BODY_BATCH_SIZE = Number(process.env.SHADOW_BODY_BATCH ?? 5)
// 日次上限（サブスク枠保護）。到着は約750件/日で処理能力を大きく上回るため、
// この上限が実質的な支出コントロールになる。2026-08-10 に 400→100。
// 根拠: 同日 regex 側の skillYears を修正（回帰 2Pass→8Pass）して素の品質が上がり、
// AI補正の限界効用が下がった。新しい順に処理するので少数でも価値は落ちにくい
const MAX_PER_DAY_DEFAULT = Number(process.env.SHADOW_MAX_PER_DAY ?? 100)
/** 実際に使う日次上限。毎サイクル app_config.shadow_max_per_day から読み直す。
 *  DB が読めないときは上の既定にそのまま落ちる */
let effectiveMaxPerDay = MAX_PER_DAY_DEFAULT
// 提案所見の日次上限。プロフィール解析とは別枠にする。
// 同じ枠を共有していたとき、到着750件/日の解析が先に100枠を食い切り、
// 所見は毎日の余り（実測: 8/13 は11件、8/14 は0件）しか作れなかった。
// 所見は「各案件の上位10人」しか対象にしないので母数が小さく、
// 一度埋まればあとは新規案件と再マッチング分の維持だけで済む
const REC_MAX_PER_DAY = Number(process.env.SHADOW_REC_MAX_PER_DAY ?? 100)
// 何日前までを処理対象にするか。7日で archive-candidates がアーカイブへ移す。
//
// 3日 → 7日 に広げた（2026-09-22）。元の足切りは「古いものを掘り返して**予算**を
// 使い切らないため」だったが、ワーカーは claude -p（Max枠）で動いており予算は無い。
// 実測では、3日を過ぎて未校正のまま二度と拾われない人が1,498人いて、
// **うち668人は経歴書をStorageに持ったまま一度も読まれずに消えていた**。
// 経歴書が読まれない人は案件履歴もスキル年数も空のまま営業の前に出る。
//
// 新着を圧迫しない理由: 取得は created_at.desc（新しい順）なので、
// 古い人が枠を取るのは**新着を全部さらった後の余り枠だけ**。
// 7日より先は archive-candidates が candidates から外すので、ここが自然な上限。
const LOOKBACK_DAYS = Number(process.env.SHADOW_LOOKBACK_DAYS ?? 7)
// 失敗を繰り返すレコードの打ち切り回数。キュー方式は「未処理のもの」を拾い続けるため、
// 失敗を記録しないと同じレコードを永久に再処理し、枠を食い続ける
const MAX_ATTEMPTS = 3
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'akinavi-shadow-'))

// 経歴書をローカル控えから読めた回数／落とすしかなかった回数。
// 「効いている」と言い切るために数える。1件あたり実測156KB。
let localHits = 0, localMisses = 0

// 経歴書つきの人を何分寝かせてから校正するか。
// メールの控え（AkiNavi-MailExport）は15分おきなので、それを確実に跨ぐ値にする。
// 短いと控える前に処理して Storage から落とす羽目になり、長いと校正が遅れる。
const ARCHIVE_GRACE_MIN = Number(process.env.SHADOW_ARCHIVE_GRACE_MIN ?? 20)
// 本番 candidates への上書き。SHADOW_APPLY=0 で記録のみ（シャドー運転）に戻せる
const APPLY = process.env.SHADOW_APPLY !== '0'
// 処理対象のデータ環境。既定は prod（従来どおり）。
// 'demo' にすると検証データマークの付いた人材・案件だけを処理する。
// 検証で prod を引かないための逃げ道（2026-08-14 ユーザー方針）。
// 常駐プロセスとは**別に**起動すること（同じ state ファイルを共有するため、
// 日次カウンタを食い合わないよう SHADOW_MAX_PER_DAY を小さく指定して単発で回す）
const DATA_ENV = process.env.SHADOW_DATA_ENV === 'demo' ? 'demo' : 'prod'

const log = (...a) => console.log(new Date().toISOString(), ...a)
const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  : { watermark: new Date().toISOString(), day: '', dayCount: 0, dayCost: 0, recDayCount: 0 }
// 既存の state ファイルには recDayCount が無い。undefined のまま ++ すると NaN になり
// 上限判定が永久に false（NaN >= n）になって暴走するので、読み込み時に埋める
if (typeof state.recDayCount !== 'number') state.recDayCount = 0
const saveState = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state))

/** 日付が変わったら各カウンタを戻す。cycle() と recommendCycle() の両方から呼ぶ
 *  （cycle() が例外で落ちた日に所見側のカウンタが繰り越されないように） */
function rollDay() {
  // ⚠ 日境界は pacedAllowance と**必ず同じ**にすること（日本時間の0時）。
  //   以前は UTC 0時で、営業が出社する朝9時にカウンタがリセットされていた。
  //   片方だけ変えると、カウンタが残ったまま配分だけ0に戻って半日止まる。
  const today = jstDayKey()
  if (state.day === today) return
  state.day = today
  state.dayCount = 0
  state.dayCost = 0
  state.recDayCount = 0
}

async function rest(pathq, opts = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${pathq}`, {
    ...opts,
    headers: {
      apikey: KEY, Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates',
      ...(opts.headers || {}),
    },
  })
  // ⚠ **ステータスと本文を先に書く。** 呼び出し元は String(e).slice(0, 300) で
  //    保存・記録するので、長いクエリを先頭に置くと**原因が切り落とされる**。
  //    実害（2026-10-03）: Box 取込の失敗理由が
  //      `Error: candidates?select=id&raw_profile->>from=eq.…&raw_profile->>subject=eq.%E3%80%90GFD… ->`
  //    で終わっていた。URLエンコードした日本語の件名だけで300文字を使い切り、
  //    ステータスも本文も残っていなかったため**4日間原因が分からなかった**。
  if (!res.ok) {
    const bodyText = (await res.text()).slice(0, 200)
    throw new Error(`${res.status} ${bodyText} <- ${pathq}`)
  }
  // PostgREST のPOST(upsert)は 201 + 空ボディを返す。空はnull扱いにする
  const text = await res.text()
  return text.trim() ? JSON.parse(text) : null
}

async function saveShadow(row) {
  await rest('llm_shadow?on_conflict=candidate_id,source', {
    method: 'POST', body: JSON.stringify(row),
  })
}

/**
 * 添付解析の抽出器バージョン。
 * **抽出のしかたを変えたら必ず上げること。** 上げないと、同じ経歴書に対して
 * 古い結果が使い回され、改善が既存の人材に反映されない。
 * 上げると次回その人が再入したときに解析し直される（全件の再解析は走らない）。
 */
const EXTRACTOR_VERSION = '2026-09-22'

/**
 * 前回と同じ経歴書ならその解析結果を返す（無ければ null）。
 *
 * 安全性の根拠: Storage のファイル名は `stableResumeName()` が内容の SHA-256 先頭20桁を
 * 埋め込んでいるため、**URL が同じならファイルの中身はバイト単位で同じ**。
 * 中身が1バイトでも変われば別パスになるので、古い結果を誤って使い回すことはない。
 *
 * status='error' の行は source_url を書いていないので、失敗は必ず再試行される。
 */
async function cachedAttachment(candidateId, url) {
  if (!url) return null
  try {
    const rows = await rest(
      `llm_shadow?candidate_id=eq.${candidateId}&source=eq.attachment` +
      `&select=status,model,projects,skill_years,source_url,extractor_version&limit=1`,
    )
    const r = rows?.[0]
    if (!shouldReuseAttachment(r, url, EXTRACTOR_VERSION)) return null
    return { projects: r.projects, skill_years: r.skill_years, model: r.model, status: r.status, cached: true }
  } catch {
    return null   // 参照に失敗したら普通に解析する（キャッシュは高速化であって正ではない）
  }
}

/** skill_master 全件を正規化キー集合として1度だけ読み込む（skills 追加判定用） */
let _skillMaster = null
/** normTech(正式名・別名) → 正式名（スキル年数を正式名に寄せ、マスタに無い語を捨てる用） */
let _skillCanon = null
async function loadSkillMaster() {
  const s = new Set()
  const canon = new Map()
  for (let from = 0; ; from += 1000) {
    const rows = await rest(`skill_master?select=name,aliases&limit=1000&offset=${from}`)
    if (!rows?.length) break
    for (const r of rows) {
      for (const n of [r.name, ...(r.aliases || [])]) {
        const k = normTech(n)
        if (!k) continue
        s.add(k)
        // 正式名どうしの衝突は正式名そのものを優先（別名が他行の正式名を奪わない）
        if (!canon.has(k) || n === r.name) canon.set(k, r.name)
      }
    }
    if (rows.length < 1000) break
  }
  _skillMaster = s
  _skillCanon = canon
  log(`skill_master 読み込み ${s.size}語`)
}
async function skillMasterSet() {
  if (!_skillMaster) await loadSkillMaster()
  return _skillMaster
}
async function skillMasterCanon() {
  if (!_skillCanon) await loadSkillMaster()
  return _skillCanon
}

/** AI校正の進行状態を raw_profile._llm_stage に記録する（UI表示用）。
 *
 *  状態（2026-08-14 に Haiku 単独運用の実態へ再定義。'sonnet' 廃止・'failed' 追加）:
 *    印なし                        … 未処理             → UI「AI校正待ち」（キュー対象のときだけ）
 *    _llm_attempts>=1 かつ未完      … 失敗・再試行中     → UI「AI校正エラー」
 *    'body'                        … 本文Haiku済・添付解析中 → UI「AI校正中」
 *    checked_at + 'done'           … 完了               → UI 表示なし
 *    checked_at + 'failed'         … MAX_ATTEMPTS 打ち切り → UI「AI校正不可」
 *
 *  打ち切りにも checked_at を付けるのは再処理を止めるため。'done' と同じ印にすると
 *  「成功して直すところが無かった人」と区別できなくなるので stage で分ける。
 *  raw_profile は丸ごと送り返す必要がある（PostgREST の PATCH は列単位の置換のため）。
 *  進行表示のための書き込みなので、経歴書の解析が続く場合だけ呼ぶ（無駄書きを避ける） */
async function markStage(c, stage) {
  const rp = { ...(c.raw_profile || {}), _llm_stage: stage }
  await rest(`candidates?id=eq.${c.id}`, {
    method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ raw_profile: rp }),
  })
  c.raw_profile = rp   // 後続の PATCH が古い raw_profile で上書きしないよう手元も更新
}

/** 「AI校正が済んだ」印を残す。変更が無かった人・解析対象が無かった人にも必ず付ける。
 *  打ち切り時は stage='failed' を渡す（再処理は止めるが、成功と混ぜない）。 */
async function markLlmChecked(c, stage = 'done') {
  const rp = { ...(c.raw_profile || {}), _llm_checked_at: new Date().toISOString(), _llm_stage: stage }
  await rest(`candidates?id=eq.${c.id}`, {
    method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ raw_profile: rp }),
  })
}

/** 処理に失敗した回数を raw_profile._llm_attempts に積む。
 *  キュー方式は「_llm_checked_at が無いもの」を拾い続けるため、失敗を記録しないと
 *  同じレコードを永久に再処理して費用が出続ける。MAX_ATTEMPTS で打ち切る。 */
async function markAttempt(c, err) {
  const n = (c.raw_profile?._llm_attempts ?? 0) + 1
  const rp = { ...(c.raw_profile || {}), _llm_attempts: n, _llm_last_error: String(err).slice(0, 200) }
  log(`  [${c.name}] 失敗(${n}/${MAX_ATTEMPTS}):`, String(err).slice(0, 160))
  await rest(`candidates?id=eq.${c.id}`, {
    method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ raw_profile: rp }),
  }).catch(() => {})
}

/** LLM の抽出結果を本番 candidates に反映する */
async function applyToCandidate(c, { bodyFields, attachment }) {
  const { patch, changes } = buildPatch(c, { bodyFields, attachment }, { skillCanon: await skillMasterCanon() })
  if (!patch) {
    await markLlmChecked(c)
    log(`  [${c.name}] 変更なし（校正済みの印のみ記録）`)
    return
  }
  patch.raw_profile._llm_checked_at = new Date().toISOString()
  patch.raw_profile._llm_stage = 'done'

  // skills は skill_master にある未登録スキルの追加のみ（工程スキル等を消さないため）
  if (attachment?.projects?.length) {
    const techs = techsFromProjects(attachment.projects)
    if (SKILLS_REPLACE) {
      patch.skills = techs
      changes.push('skills(全置換)')
    } else {
      const merged = mergeSkills(c.skills, techs, await skillMasterSet())
      if (merged) { patch.skills = merged; changes.push(`skills(+${merged.length - (c.skills?.length ?? 0)})`) }
    }
  }

  await rest(`candidates?id=eq.${c.id}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify(patch),
  })
  log(`  [${c.name}] 上書き: ${changes.join(', ')}`)
}

/** 非人材（案件メール等の誤登録）を一覧から隔離し、GitHub Issue で通知する。
 *  merged_into を自己参照にすると全一覧クエリ（merged_into IS NULL 前提）から消える。
 *  復活: node scripts/restore_candidate.mjs <id>（2026-08-10 ユーザー判断「隔離＋通知」） */
// 隔離の通知は1件ごとに出すと Issue が乱立する（実害: 3時間で20件・2026-08-10）。
// 溜めておき、1時間に1回だけ「まとめ」を1本投げる。データ自体は隔離済みで
// audit_quarantined.mjs からいつでも全件確認できるため、通知は気づきのきっかけで足りる。
const QUARANTINE_NOTIFY_INTERVAL_MS = 60 * 60 * 1000
const pendingQuarantines = []
let lastQuarantineNotifyAt = 0

async function quarantineCandidate(c, reason, detail) {
  const rp = { ...(c.raw_profile || {}), _quarantine: { reason, detail, at: new Date().toISOString() } }
  await rest(`candidates?id=eq.${c.id}`, {
    method: 'PATCH', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ merged_into: c.id, raw_profile: rp }),
  })
  log(`  [${c.name}] ${detail} → 隔離`)
  pendingQuarantines.push({
    name: c.name, company: c.from_company ?? '会社不明', id: c.id, detail,
    subject: c.raw_profile?.subject ?? '(件名不明)',
  })
}

/** 溜まった隔離をログに出す（サイクル末に呼ぶ）。
 *
 *  ⚠ 2026-08-19 に GitHub Issue の作成をやめた（ユーザー判断）。
 *  理由: Issue は「人が対応する作業」を置く場所だが、この通知は対応を求めていない。
 *  実際 #170〜#180 の11件は誰も触らないまま溜まり、しかも中身は
 *  **誤検知10件**（AI が人材メールを other と誤判定）だったのに気づけなかった。
 *  隔離データは DB に残るので、確認は `node scripts/audit_quarantined.mjs` と
 *  `/quality-check` に一本化する。 */
function flushQuarantineNotice() {
  if (!pendingQuarantines.length) return
  if (Date.now() - lastQuarantineNotifyAt < QUARANTINE_NOTIFY_INTERVAL_MS) return
  const items = pendingQuarantines.splice(0)
  lastQuarantineNotifyAt = Date.now()
  // 元メール（件名）ごとにまとめる。1通の名簿誤検出から何人も出るため
  const byMail = new Map()
  for (const q of items) {
    const k = `${q.company}｜${q.subject.slice(0, 50)}`
    if (!byMail.has(k)) byMail.set(k, [])
    byMail.get(k).push(q)
  }
  log(`隔離まとめ: ${items.length}件（元メール${byMail.size}通）— 確認は node scripts/audit_quarantined.mjs`)
  for (const [k, list] of byMail) {
    log(`  ■ ${k}（${list.length}件）: ${list.map((q) => q.name).join(', ')} / ${list[0].detail}`)
  }
}

/** 幽霊レコード検知（ルールベースの名簿誤検出で生まれた実在しない人材）。
 *  条件: 本文にはっきり人が書かれている / この人はその誰でもない / 人の属性が何も無い、の3点同時。
 *  名簿だけのメール（本文に人名なし）由来の正規の人材は bodyNames が空になるため対象外。
 *  regex が「存在しない人」を作るミスは項目の上書きでは直せないため、隔離で対処する。 */
function isPhantomRecord(c, bfCandidates) {
  const normName = (s) => String(s ?? '').replace(/[\s　・.,【】()（）]/g, '').toLowerCase()
  const bodyNames = (bfCandidates ?? []).filter((x) => isUsableName(x?.name)).map((x) => normName(x.name))
  if (bodyNames.length === 0) return false            // 名簿のみのメール → 判定しない（安全側）
  const mine = normName(c.name)
  if (!mine) return false
  const matchesBody = bodyNames.some((n) => n && (n === mine || n.includes(mine) || mine.includes(n)))
  if (matchesBody) return false                        // 本文の誰かと一致 → 実在
  const hasPersonAttr = !!(c.desired_rate || c.raw_profile?.age != null || c.raw_profile?.gender)
  return !hasPersonAttr                                // 人の属性が1つも無ければ幽霊
}

/** regex が主要項目を埋めきっていれば本文LLMを省く（コスト削減）。
 *  幽霊・非人材は属性が揃わないため、この条件を満たさず必ずAIの検査を通る */
function bodyLooksComplete(c) {
  const rp = c.raw_profile ?? {}
  return !!(isUsableName(c.name) && c.desired_rate && c.from_company &&
    (rp.age != null || rp.gender) && rp.nearestStation)
}

async function processCandidate(c, preBody = null) {
  let bodyFields = null, attachment = null

  // 本文フィールド（常にHaiku）
  const bodyText = c.raw_profile?.text ?? ''
  if (bodyText.length > 50 && !preBody && shouldSkipBodyLlm(c.resume_url, bodyLooksComplete(c))) {
    log(`  [${c.name}] 本文の主要項目は充足済み → 本文LLMを省略`)
  } else if (bodyText.length > 50) {
    try {
      const t0 = Date.now()
      const bf = preBody ?? await extractBodyFields(trimBodyForLlm(bodyText))
      await saveShadow({
        candidate_id: c.id, source: 'body', model: bf.model, status: 'ok',
        body_fields: bf.candidates, cost_usd: bf.costUsd, ms: Date.now() - t0,
      })
      state.dayCost += bf.costUsd || 0
      // 非人材検知: LLMが「人材メールではない」と判定し、かつ人材として扱える材料が
      // 何も無い場合だけ隔離する（実害例: 案件メールが「不明」人材として登録された 2026-08-10）。
      //
      // ⚠ 2026-08-19 修正: 以前の第2条件は「AI が返した人物配列に使える氏名が無いこと」
      //    だったが、**AI が「人材メールではない」と判断すれば人物も返さない**ため、
      //    第2条件は第1条件の副産物で実質チェックが1つしか無かった。
      //    実害: Haiku が「☆彡【直人材】Java/…」「営業人材一覧」を other と誤判定した
      //    14件のうち10件は本物の人材で、regex は氏名（NT・SR 等）を取れていたのに
      //    一覧から消えていた。第2条件を **regex が登録済みの氏名 c.name** で独立判定する。
      const regexFoundPerson = isUsableName(c.name)
      const aiFoundPerson = (bf.candidates ?? []).some(x => isUsableName(x?.name))
      const noUsablePerson = !regexFoundPerson && !aiFoundPerson
      // 件名が人材紹介だと明言しているものは、AI の判定より件名を信じる
      // （「☆彡【直人材】…」「【弊社社員】…」「営業人材一覧」が other にされた実例）
      const subjectSaysCandidate = looksLikeCandidateSubject(c.raw_profile?.subject)
      if (APPLY && bf.mailType && bf.mailType !== 'candidate' && noUsablePerson && !subjectSaysCandidate) {
        await quarantineCandidate(c, `mailType=${bf.mailType}`, `案件メール等の誤登録（AI判定: ${bf.mailType}）`)
        return
      }
      // 幽霊レコード検知（名簿誤検出で生まれた実在しない人材）
      if (APPLY && isPhantomRecord(c, bf.candidates)) {
        await quarantineCandidate(c, 'phantom', '本文の誰とも一致せず人の属性も無い（名簿誤検出の幽霊）')
        return
      }
      // 複数人メールでは自分の行だけを選ぶ。特定できなければ本文由来は上書きしない
      bodyFields = pickBodyFieldsFor(c.name, bf.candidates)
      if (bodyFields) bodyFields._model = bf.model  // _llm_applied.model 記録用（buildPatch が参照）
      if (!bodyFields && (bf.candidates?.length ?? 0) > 1) {
        log(`  [${c.name}] 本文に複数人・特定不可のため本文フィールドは上書きせず`)
      }
      // 経歴書の解析がこの後も続く場合だけ「本文解析済み」を記録する
      // （続かない場合は直後に完了印を書くので、無駄な書き込みを増やさない）
      if (APPLY && /\.(xlsx?|xlsm|docx|pdf)$/i.test(c.resume_url ?? '')) await markStage(c, 'body')
    } catch (e) {
      await saveShadow({ candidate_id: c.id, source: 'body', status: 'error', reasons: [String(e).slice(0, 200)] })
    }
  }

  // 経歴書（Haiku→検証→Sonnet）。xlsx系はグリッド、docx/pdfはテキスト行で抽出
  const url = c.resume_url
  const extMatch = url ? url.toLowerCase().match(/\.(xlsx?|xlsm|docx|pdf)$/) : null
  // 同じファイルを二度解析しない（2026-09-22）。
  // 取引先が同じ人材を再送すると inbound-email が raw_profile を差し替えて印が消え、
  // ワーカーに再入する（設計どおり）。しかし経歴書は**同じファイル**なので、
  // 一番重い添付解析（Haiku・1〜3分）をやり直して得る情報はゼロだった。
  // 実測（ログ5,093サイクル）: 添付解析2,974回のうち1,236回(41.6%)が2回目以降で、
  // うち602回は前回と1文字も違わない結果（実例 H.K は27回処理・毎回 proj=18）。
  // Storage のファイル名には内容のSHA-256が入るため「同じURL＝同じ中身」が保証される。
  const cachedAttach = extMatch ? await cachedAttachment(c.id, url) : null
  if (cachedAttach) {
    attachment = cachedAttach
    log(`  [${c.name}] 経歴書は解析済みの同一ファイル → 再解析せず結果を再利用（proj=${cachedAttach.projects?.length ?? 0}）`)
  }
  if (extMatch && !cachedAttach) {
    const ext = extMatch[1]
    let fp = path.join(TMP, `${c.id}.${ext}`)
    try {
      // ローカル控えを先に見る（2026-09-26）。
      // egress の84%がこのダウンロードだった（実測 156KB/件・約29MB/日＝月1GB）。
      // 同じファイルは D:\akinavi-archive\mail に原本ごと控えてあり、
      // Storage のファイル名は内容のSHA-256なので確実に突き合わせられる。
      // 当たらないのは主にリンク（Google Drive 等）由来で、その分は今までどおり落とす。
      const localFp = resolveLocalResume(url)
      if (localFp) {
        fp = localFp
        localHits++
        log(`  [${c.name}] 経歴書はローカル控えから読む（Storageから落とさない）`)
      } else {
        localMisses++
        let res = await fetch(url).catch(() => null)
        if (!res || !res.ok) { await new Promise(r => setTimeout(r, 3000)); res = await fetch(url) }
        if (!res.ok) throw new Error(`resume DL ${res.status}`)
        fs.writeFileSync(fp, Buffer.from(await res.arrayBuffer()))
      }
      let grid, kind = 'grid'
      if (ext === 'docx' || ext === 'pdf') {
        const { extractResumeText } = await import('./textract.mjs')
        grid = buildTextGridInput(await extractResumeText(fp, ext), ext)
        kind = 'text'
      } else {
        grid = buildGridInput(fp)
      }
      if (!grid) throw new Error(`no date cells in ${ext}`)
      // Haiku 単独運用のため昇格通知は無い（2026-08-10）。UI の段階も body → done の2つだけ
      const r = await extractProjects(grid, { log: m => log(`  [${c.name}]`, m), kind })
      await saveShadow({
        candidate_id: c.id, source: 'attachment', model: r.model, status: r.status,
        reasons: r.reasons, quality: r.quality, projects: r.projects, skill_years: r.skillYears,
        cost_usd: r.costUsd, ms: r.ms,
        source_url: url, extractor_version: EXTRACTOR_VERSION,
      })
      state.dayCost += r.costUsd || 0
      attachment = { projects: r.projects, skill_years: r.skillYears, model: r.model, status: r.status }
    } catch (e) {
      // 失敗は source_url を書かない。書くと「解析済み」に見えて永久に再試行されなくなる
      await saveShadow({ candidate_id: c.id, source: 'attachment', status: 'error', reasons: [String(e).slice(0, 200)], source_url: null })
    } finally {
      // ⚠ 消してよいのは自分が TMP に落としたものだけ。
      //    ローカル控えを読んだ場合 fp は D:\akinavi-archive\mail の**原本**を指しており、
      //    ここで消すとメールの控えそのものを壊す（しかも Outlook 側は掃除済みで戻せない）。
      if (fp.startsWith(TMP)) fs.rmSync(fp, { force: true })
    }
  }

  if (APPLY) {
    try {
      // 解析対象が無かった人（本文が短くリンクも添付も無い）にも校正済みの印は残す
      if (bodyFields || attachment) await applyToCandidate(c, { bodyFields, attachment })
      else { await markLlmChecked(c); log(`  [${c.name}] 解析対象なし（校正済みの印のみ記録）`) }
    } catch (e) { log(`  [${c.name}] 上書き失敗:`, String(e).slice(0, 200)) }
  }
}

/**
 * AI校正の対象を絞る条件を組み立てる（app_config.llm_filter_skills）。
 * 未設定・空配列なら絞り込みなし＝全件が対象（既定・後方互換）。
 *
 * 一致判定は2本立て:
 *   ① skills 列 … regex抽出済みで skill_master 照合を通っているため表記ゆれに強い
 *   ② メール本文 … skills が空（regexが取れなかった）人材を落とさないための保険
 *
 * ②は語境界付きの正規表現（imatch）。かつては部分一致で "Java" が "JavaScript" にも
 * 当たっていた（2026-08-14 修正・詳細は buildSkillFilterClause）。
 * サーバー側で絞るので Supabase の転送量も同時に減る。
 */
async function skillFilterClause() {
  let list = null
  try {
    const rows = await rest('app_config?select=value&key=eq.llm_filter_skills')
    list = parseSkillFilterValue(rows?.[0]?.value)
  } catch { /* 設定が読めないときは絞らない（安全側） */ }
  return { clause: buildSkillFilterClause(list), list }
}

/**
 * 日次上限を app_config から読む（env の SHADOW_MAX_PER_DAY より優先）。
 *
 * env で持っていると、値を変えるたびに pm2 を触って再起動することになる。
 * 常駐ワーカーを止めるのは事故のもとなので DB から読む。
 * `sender_daily_limit` を同じ理由で app_config に移した前例がある（CLAUDE.md §6）。
 *
 * 実測（2026-09-21）: 到着が1日約1,500人に増えたのに上限100のままで、
 * 直近3日の876人中 待ち277人・絞込対象外308人が積み上がっていた。
 * **上げるときは少しずつ**。Max枠の消費が増えるので、1日回して所要時間と
 * 失敗率を見てから次の段に上げること。
 *
 * 5分ごとに読むが、app_config は1行なので負荷は無視できる。
 * 読めない・不正な値なら env / 既定にそのまま落ちる（安全側）。
 */
async function maxPerDay() {
  try {
    const rows = await rest('app_config?select=value&key=eq.shadow_max_per_day')
    let v = rows?.[0]?.value
    for (let i = 0; i < 2 && typeof v === 'string'; i++) { try { v = JSON.parse(v) } catch { break } }
    const n = Number(v)
    if (Number.isFinite(n) && n > 0 && n <= 5000) return Math.floor(n)
  } catch { /* 読めないときは env / 既定を使う */ }
  return MAX_PER_DAY_DEFAULT
}

/** 1サイクルで先に校正する通知待ちの上限。通知に当たるのは1日数人なので普段は届かない */
const NOTIFY_HOLD_MAX_PER_CYCLE = 10

/**
 * 通知待ち（notification_hold）の人を先に校正する（2026-12-01 ユーザー指示
 * 「メール通知する前に強制的にai校正を挟める？」）。
 *
 * notify-candidates はルールに合った未校正の人を送らずにこの表へ入れて待つ。
 * 通常のキューは1日300人を時刻で均していて、本番実測（直近3日・優先スキル持ち859人）で
 * 校正済みは216人だけ＝通常の順番を待つと通知が何時間も遅れる。
 * 通知に当たるのは1日数人なので、ここだけ上限・ペース配分・スキル絞込・控え待ち（20分）を飛ばす。
 * 件数は dayCount に数える（Max枠の消費として正直に残す）が、上限で止めはしない。
 *
 * 校正の PATCH で updated_at が進み、次の通知で校正後の値によってルールに照らし直される。
 * 待ち表の行を消すのは notify-candidates 側（ここでは消さない＝判定の持ち主を1つにする）。
 */
async function processNotifyHolds() {
  if (DATA_ENV !== 'prod') return
  let holds
  try {
    holds = await rest(`notification_hold?select=candidate_id&order=held_at.asc&limit=${NOTIFY_HOLD_MAX_PER_CYCLE * 3}`)
  } catch (e) {
    // 表がまだ無い（マイグレーション前）なら黙って通常処理へ
    if (/notification_hold|42P01|PGRST205/.test(String(e))) return
    throw e
  }
  if (!holds?.length) return
  const ids = holds.map((h) => h.candidate_id).join(',')
  const rows = await rest(
    `candidates?select=id,name,resume_url,raw_profile,created_at,desired_rate,from_company,experience_years,skills` +
    `&id=in.(${ids})&merged_into=is.null&raw_profile->>_llm_checked_at=is.null&limit=${NOTIFY_HOLD_MAX_PER_CYCLE}`)
  if (!rows?.length) return
  log(`通知待ち ${rows.length}人を先に校正（上限・ペース配分の対象外）`)
  for (const c of rows) {
    if ((c.raw_profile?._llm_attempts ?? 0) >= MAX_ATTEMPTS) {
      log(`打ち切り（${MAX_ATTEMPTS}回失敗）: ${c.name}`)
      await markLlmChecked(c, 'failed').catch(() => {})
      continue
    }
    log(`処理(通知待ち): ${c.name} (${c.id})`)
    try {
      await processCandidate(c, null)
    } catch (e) {
      await markAttempt(c, e)
    }
    state.dayCount++
    saveState()
  }
}

async function cycle() {
  rollDay()
  // ローカル控えの索引を増分で更新する。一度ハッシュしたファイルは読み直さないので、
  // 2回目以降は新着ぶん（数十件）だけで済む。控えが無い環境では null が返り何もしない。
  try {
    const r = refreshLocalResumeIndex()
    if (r && r.added > 0) log(`ローカル控えの索引に${r.added}件追加（計${r.indexed}件・${r.ms}ms）`)
  } catch (e) { log(`ローカル索引の更新に失敗（Storageから落とす動作に退避）: ${e}`) }
  // 通知待ちの人を最優先で校正する（日次上限・ペース配分・スキル絞込・控え待ちの対象外）
  try { await processNotifyHolds() } catch (e) { log(`通知待ちの処理に失敗（通常の処理は続ける）: ${String(e).slice(0, 200)}`) }
  // 日次上限を DB から読み直す。pm2 を止めずに増減できるようにするため
  const nextMax = await maxPerDay()
  if (nextMax !== effectiveMaxPerDay) {
    log(`日次上限を変更: ${effectiveMaxPerDay} → ${nextMax}（app_config.shadow_max_per_day）`)
    effectiveMaxPerDay = nextMax
  }
  if (state.dayCount >= effectiveMaxPerDay) { log(`日次上限${effectiveMaxPerDay}到達、スキップ`); return }
  // 上限を24時間に均す。均さないと能力いっぱいで走って朝の数時間で使い切り、
  // 営業時間中に届いた人材が当日処理されない（新しい順にした意味が消える）
  const allowed = pacedAllowance(effectiveMaxPerDay)
  if (state.dayCount >= allowed) {
    log(`ペース配分により待機（この時刻の上限${allowed}件・処理済${state.dayCount}件）`)
    return
  }

  // buildPatch / mergeSkills が参照するトップレベル列は必ず select に含めること。
  // 欠けると「既存値なし」と誤認して fill 項目まで上書き・skills 全置換になる（2026-08-08 に実害）
  // キュー方式（2026-08-10 に watermark から変更）。
  // 旧方式は created_at 昇順に前進するカーソルで、到着(約750件/日)が処理能力を
  // 上回るため遅れが伸び続け、予算を「3〜5日前の、まもなくアーカイブされる人材」に
  // 使っていた（実測: 未処理839件・最古5日前）。
  //   ・新しい順に処理する      … 同じ支出で価値の高い人材から埋まる
  //   ・LOOKBACK_DAYS で足切り  … 古い在庫を掘り返して予算を溶かさない
  //   ・「印が無いもの」を拾う    … カーソルが詰まらず取りこぼしも自然に回収される
  // 再解析(inbound-email)は raw_profile を差し替えるため印も消え、自然に再入する
  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 3600 * 1000).toISOString()
  // buildPatch / mergeSkills が参照するトップレベル列は必ず select に含めること。
  // 欠けると「既存値なし」と誤認して fill 項目まで上書き・skills 全置換になる（2026-08-08 に実害）
  // このサイクルで実際に処理できる件数まで絞って取得する。
  // 多く取ると本文の一括抽出（有料）をその人数分行った上で、ペース配分で途中中断し、
  // 使わなかった抽出結果を捨てて次サイクルで同じ人を再抽出する＝払い直しになる
  // （ペース配分を入れた際に作り込んでしまった。15件抽出して1件処理という状態・2026-08-11）
  const room = Math.max(0, Math.min(effectiveMaxPerDay, allowed) - state.dayCount)
  const take = Math.min(MAX_PER_CYCLE, room)
  if (take <= 0) { log('ペース配分により待機（今サイクルの処理枠なし）'); return }
  const { clause: skillClause, list: skillList } = await skillFilterClause()
  // 経歴書を持つ人だけ、控えが追いつくまで待つ（2026-09-26）。
  // ローカル控えから読めば Storage のダウンロード（156KB/件）が要らないが、
  // **控えの取得は15分おきなのに、校正は登録から中央値6分で走っていた**
  // （実測: 直近3日286人のうち62%が15分以内）。つまり控える前に処理してしまい、
  // せっかくの控えがほぼ使われない。数十分ずらすだけで命中する。
  // 人材は7日で消えるので、この程度の遅れは実害にならない。
  // 経歴書を持たない人は控えを待つ意味がないので、今までどおり即処理する。
  const graceAt = new Date(Date.now() - ARCHIVE_GRACE_MIN * 60000).toISOString()
  const q = `candidates?select=id,name,resume_url,raw_profile,created_at,desired_rate,from_company,experience_years,skills` +
    `&data_env=eq.${DATA_ENV}&merged_into=is.null` +
    `&raw_profile->>_llm_checked_at=is.null` +
    `&created_at=gte.${encodeURIComponent(since)}` +
    `&or=(resume_url.is.null,created_at.lte.${encodeURIComponent(`"${graceAt}"`)})` +
    skillClause +
    `&order=created_at.desc&limit=${take}`
  const rows = await rest(q)
  const filterNote = skillList ? `・スキル絞込[${skillList.join(',')}]` : ''
  if (!rows.length) { log(`未処理なし（直近${LOOKBACK_DAYS}日${filterNote}）`); return }
  log(`未処理 ${rows.length}件を処理（新しい順・直近${LOOKBACK_DAYS}日${filterNote}・今サイクル枠${take}件）`)

  // 失敗を繰り返すレコードは打ち切る。印が付かないまま残ると永久に再処理される
  const givenUp = (c) => (c.raw_profile?._llm_attempts ?? 0) >= MAX_ATTEMPTS
  // 本文抽出をまとめて1回で済ませる（claude -p の固定オーバーヘッドを人数で割る）。
  // 取り違えが起きたら件数不一致で検出し、その回は1件ずつに落とす
  const bodyOf = new Map()
  const need = rows.filter((c) => !givenUp(c) && (c.raw_profile?.text ?? '').length > 50 &&
    !shouldSkipBodyLlm(c.resume_url, bodyLooksComplete(c)))
  for (let i = 0; i < need.length; i += BODY_BATCH_SIZE) {
    const chunk = need.slice(i, i + BODY_BATCH_SIZE)
    if (chunk.length < 2) break                       // 1件ならまとめる意味がない
    try {
      const t0 = Date.now()
      const b = await extractBodyFieldsBatch(chunk.map((c) => trimBodyForLlm(c.raw_profile.text)))
      state.dayCost += b.costUsd || 0
      if (!b.results) { log(`本文一括: ${b.reason} のため個別処理にフォールバック`); continue }
      const per = (b.costUsd ?? 0) / chunk.length
      chunk.forEach((c, j) => bodyOf.set(c.id, { ...b.results[j], model: b.model, costUsd: per }))
      // ログに金額を書かない（2026-09-22）。ワーカーは claude -p（Max枠）で動いており
      // costUsd は API 換算の参考値でしかない。ログに残ると引用のたびに
      // 「払っていない金額」を報告することになる。DB(llm_shadow.cost_usd)には引き続き入れる。
      // 消費を見たいときは node scripts/llm_extract/usage_split.mjs（トークンと実処理時間）
      log(`本文一括: ${chunk.length}人を1回で抽出（${((Date.now() - t0) / 1000).toFixed(0)}秒）`)
    } catch (e) {
      log('本文一括に失敗、個別処理にフォールバック:', String(e).slice(0, 120))
    }
  }

  for (const c of rows) {
    if (state.dayCount >= effectiveMaxPerDay) { log(`日次上限${effectiveMaxPerDay}到達、以降は次回`); break }
    // サイクル内でもペース上限を超えたら止める（1サイクル15件で使い切らないため）
    if (state.dayCount >= pacedAllowance(effectiveMaxPerDay)) { log('ペース配分により中断、以降は次回'); break }
    if (givenUp(c)) {
      log(`打ち切り（${MAX_ATTEMPTS}回失敗）: ${c.name}`)
      await markLlmChecked(c, 'failed').catch(() => {})
      continue
    }
    log(`処理: ${c.name} (${c.id})`)
    try {
      await processCandidate(c, bodyOf.get(c.id) ?? null)
    } catch (e) {
      // キュー方式では失敗を記録しないと同じレコードを拾い続けて費用が出続ける
      await markAttempt(c, e)
    }
    state.dayCount++
    saveState()
  }
  flushQuarantineNotice()
  // 金額は出さない（上のコメント参照）。進捗は件数で足りる
  const dl = localHits + localMisses
  const saved = dl ? `・経歴書 ローカル${localHits}/${dl}件（Storage節約 約${Math.round(localHits * 156 / 1024)}MB）` : ''
  log(`サイクル完了 day=${state.dayCount}件/${effectiveMaxPerDay}件${saved}`)
}

// ── 案件のLLM補正サイクル ──
// UI「新規登録」や（将来有効化する）メール由来で作られた新規案件を後追いで補正し、
// 人材と同じ品質にする（2026-08-08 ユーザー依頼「入力画面からの取り込みも人材レベルに」）。
// 方針は project_apply.mjs（既定 fill・required_skills は skill_master 照合の追加のみ）。
// 複数案件が1本文にまとまっている行（batchSize>1）は対応付けを誤ると壊すためスキップ。
const PROJ_MAX_PER_CYCLE = 10
const PROJ_SELECT = 'id,title,client,required_skills,budget_min,budget_max,start_date,work_location,' +
  'remote_policy,contract_type,headcount,workload,settlement_min,settlement_max,role_summary,industry,raw_data,created_at'

async function projectCycle() {
  if (state.dayCount >= effectiveMaxPerDay) return
  if (!state.projWatermark) { state.projWatermark = new Date().toISOString(); saveState() }
  const rows = await rest(
    `projects?select=${PROJ_SELECT}&data_env=eq.${DATA_ENV}&created_at=gt.${encodeURIComponent(state.projWatermark)}` +
    `&order=created_at.asc&limit=${PROJ_MAX_PER_CYCLE}`)
  if (!rows?.length) return
  log(`新規案件 ${rows.length}件`)
  for (const p of rows) {
    try {
      const text = String(p.raw_data?.text ?? '')
      const batchSize = p.raw_data?.batchSize ?? 1
      if (text.length < 50) log(`案件[${p.title}] 本文なし・スキップ`)
      else if (batchSize > 1) log(`案件[${p.title}] 複数案件メール由来(${batchSize}件)・対応付け不能のためスキップ`)
      else if (projectLooksComplete(p, DEFAULT_TITLE)) log(`案件[${p.title}] 主要項目は充足済み → LLMを省略`)
      else {
        const r = await extractProjectFields(text.slice(0, 8000))
        state.dayCost += r.costUsd || 0
        if ((r.projects?.length ?? 0) !== 1) {
          log(`案件[${p.title}] LLM検出${r.projects?.length ?? 0}件（1件でないためスキップ）`)
        } else if (APPLY) {
          const { patch, changes } = buildProjectPatch(p, { ...r.projects[0], _model: r.model }, await skillMasterSet())
          if (patch) {
            await rest(`projects?id=eq.${p.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch) })
            log(`案件[${p.title}] 上書き: ${changes.join(', ')}`)
          } else log(`案件[${p.title}] 変更なし`)
        }
      }
    } catch (e) {
      log(`案件[${p.title}] 失敗:`, String(e).slice(0, 200))
    }
    state.projWatermark = p.created_at
    state.dayCount++
    saveState()
  }
}

// ── 案件条件のAI解釈サイクル（2026-08-13 ユーザー合意） ──
// 案件登録時に1回だけLLMに条件を「解釈」させ、複数名前提フラグと関連スキル（尚可扱い）を立てる。
// 転記（projectCycle）と違い、書いていないことを読む役割。スコア計算はルールのまま。
// キュー方式: raw_data.aiInterpretation が無い open 案件を拾う。結果ゼロ・スキップでも
// 必ず印（aiInterpretation）を書くので同じ案件を二度は処理しない。
const INTERPRET_MAX_PER_CYCLE = 3

async function projectInterpretCycle() {
  if (state.dayCount >= effectiveMaxPerDay) return
  const rows = await rest(
    `projects?select=${PROJ_SELECT}&data_env=eq.${DATA_ENV}&status=eq.open` +
    `&raw_data->>aiInterpretation=is.null&order=created_at.desc&limit=${INTERPRET_MAX_PER_CYCLE}`)
  if (!rows?.length) return
  log(`AI解釈の未処理案件 ${rows.length}件`)
  for (const p of rows) {
    try {
      const text = String(p.raw_data?.text ?? '')
      const batchSize = p.raw_data?.batchSize ?? 1
      // 解釈できないものにも印を書く（書かないと永久に拾い続ける）
      const skip = text.length < 50 ? '本文なし'
        : batchSize > 1 ? `複数案件メール由来(${batchSize}件)・対応付け不能` : null
      if (skip) {
        const rd = { ...(p.raw_data || {}), aiInterpretation: { at: new Date().toISOString(), skipped: skip } }
        if (APPLY) await rest(`projects?id=eq.${p.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ raw_data: rd }) })
        log(`案件解釈[${p.title}] スキップ: ${skip}`)
      } else {
        const r = await extractProjectInterpretation(text.slice(0, 8000))
        state.dayCost += r.costUsd || 0
        const { patch, changes } = buildInterpretationPatch(p, r, await skillMasterSet())
        if (APPLY) await rest(`projects?id=eq.${p.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch) })
        log(`案件解釈[${p.title}] ${changes.length ? changes.join(', ') : '追加なし（印のみ記録）'}`)
        state.dayCount++
        saveState()
      }
    } catch (e) {
      // 失敗時は印を書かない＝次サイクルで再試行（案件は数が少なく暴走リスクが小さい）
      log(`案件解釈[${p.title}] 失敗:`, String(e).slice(0, 200))
    }
  }
}

// ── 提案所見サイクル（docs/matching_redesign.md 実装順①・2026-08-14） ──
// open prod 案件の上位N人の submissions に、案件本文×経歴を読み合わせた所見
// （推せる/条件付き/見送り・根拠付き）を書く。これが最終判断の本体で、
// ルール点数は候補出しの内部値という位置づけ。
// キュー方式: ai_raw.recommendation が無い上位ペアを拾う。出力不能でも印を書く。
// 再マッチングの upsert は ai_raw を丸ごと置き換えるので、顔ぶれ・スコアが変わると
// マーカーが消えて自動的に再生成対象へ戻る（明示的な無効化処理は不要）。
// 案件ごとの対象順位。営業は上位数名しか見ず、それ以外は人材検索から辿るので
// 10→5 に絞った（2026-08-14 ユーザー判断）。所見1件あたり60〜90秒かかるため
// ここを絞ることが所要時間にそのまま効く
const REC_TOP_N = 5
const REC_MAX_PER_CYCLE = 5    // 1サイクルの生成数（1件あたり約60〜90秒）

async function recommendCycle() {
  rollDay()
  if (state.recDayCount >= REC_MAX_PER_DAY) {
    log(`所見の日次上限${REC_MAX_PER_DAY}到達、スキップ`)
    return
  }
  const projects = await rest(
    'projects?select=id,title,client,required_skills,raw_data,work_location,remote_policy,contract_type,budget_max' +
    `&data_env=eq.${DATA_ENV}&status=eq.open&order=created_at.desc&limit=20`)
  if (!projects?.length) return
  let made = 0
  for (const p of projects) {
    if (made >= REC_MAX_PER_CYCLE || state.recDayCount >= REC_MAX_PER_DAY) return
    // ai_raw 丸ごとは重いのでマーカーだけ取る（egress 節約）
    const subs = await rest(
      `submissions?select=id,candidate_id,match_score,rec_at:ai_raw->recommendation->>at` +
      `&project_id=eq.${p.id}&data_env=eq.${DATA_ENV}&order=match_score.desc&limit=${REC_TOP_N}`)
    const todo = (subs ?? []).filter((s) => !s.rec_at)
    if (!todo.length) continue
    const pText = projectText(p)
    for (const sub of todo) {
      if (made >= REC_MAX_PER_CYCLE || state.recDayCount >= REC_MAX_PER_DAY) return
      try {
        const [c] = await rest(`candidates?select=id,name,skills,experience_years,desired_rate,from_company,raw_profile&id=eq.${sub.candidate_id}`) ?? []
        if (!c) continue
        const r = await extractRecommendation(pText, candidateText(c))
        state.dayCost += r.costUsd || 0
        // 読み直してからマージ（生成中に再マッチングで ai_raw が置き換わっている可能性がある。
        // その場合もこの書き込みは新しい ai_raw に所見を足すだけなので壊さない）
        const [cur] = await rest(`submissions?select=ai_raw&id=eq.${sub.id}`) ?? []
        const aiRaw = { ...(cur?.ai_raw ?? {}), recommendation: buildRecommendationRecord(r) }
        if (APPLY) await rest(`submissions?id=eq.${sub.id}`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ ai_raw: aiRaw }),
        })
        log(`所見[${p.title}] ${c.name}(${sub.match_score}点): ${r.verdict ?? '出力不能'} ${r.pitch ? r.pitch.slice(0, 60) : ''}`)
        made++
        state.recDayCount++
        saveState()
      } catch (e) {
        // 失敗時は印を書かない＝次サイクルで再試行（上位Nに限られ暴走リスクは小さい）
        log(`所見[${p.title}] ${sub.candidate_id} 失敗:`, String(e).slice(0, 200))
      }
    }
  }
}

// ── Box経歴書再解析キュー ──
// 対象: ①UI「AI取込」ボタン（box_status='fetch_requested'、全env）
//       ②全自動取込（box_status='pending' かつ resume_url なし、prodのみ・2026-08-08ユーザー判断）
// 流れ: Box からDL → inbound-email Edge Function に「元メール本文＋添付」で再解析依頼
// （regex再解析・storage保存・resume_url付与）→ LLM 再解析（processCandidate）→ 'enriched'。
// UI応答性のため本サイクル(5分)とは別に30秒間隔でポーリングする。
//
// 注意（2026-08-08 の実害から）:
// - 合成本文（Box経歴書ファイル取込:...）を送ると regex が「Box経歴書」を会社名として抽出し、
//   さらに inbound-email の UPDATE が desired_rate 等の本文由来フィールドを消す。
//   必ず元メール本文・元件名を送る（UI再解析ボタンと同じ流儀）。
// - 複数人メール由来の人材は再解析すると block[0] が target_candidate_id に強制適用され
//   別人のデータが混ざるためスキップする（同一 from+件名 の兄弟レコードで判定）
const BOX_POLL_MS = 30 * 1000
const CAND_SELECT = 'id,name,resume_url,raw_profile,created_at,desired_rate,from_company,experience_years,skills'
const BOX_SELECT = 'id,name,box_url,data_env,from_company,desired_rate,box_attempts,' +
  'mailfrom:raw_profile->>from,subject:raw_profile->>subject,body:raw_profile->>text'
const AUTO_BOX_PER_POLL = 2   // 全自動取込は1ポーリング2人まで（手動依頼を優先）
/** 一時的な失敗を何回まで試すか。404 等の恒久的な失敗はこの値まで一気に飛ばして打ち切る */
const BOX_MAX_ATTEMPTS = Number(process.env.SHADOW_BOX_MAX_ATTEMPTS ?? 3)
/** 一時的な失敗のあと、次に試すまで空ける時間（分） */
const BOX_RETRY_AFTER_MIN = Number(process.env.SHADOW_BOX_RETRY_MIN ?? 60)

/** 同一メール（from+件名）から複数人が登録されていたら true（再解析でデータ混線するため除外） */
async function hasSiblings(c) {
  if (!c.mailfrom || !c.subject) return false
  const q = `candidates?select=id&raw_profile->>from=eq.${encodeURIComponent(c.mailfrom)}` +
    `&raw_profile->>subject=eq.${encodeURIComponent(c.subject)}&data_env=eq.${c.data_env}&limit=2`
  const rows = await rest(q)
  return (rows?.length ?? 0) > 1
}

async function processBoxCandidate(c) {
  log(`Box取得: ${c.name} (${c.id})`)
  await rest(`candidates?id=eq.${c.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ box_status: 'fetching' }) })
  try {
    if (await hasSiblings(c)) throw new Error('複数人メール由来のためBox再解析不可（データ混線防止）')
    const f = await downloadBoxFile(c.box_url)
    log(`  [box:${c.name}] DL完了 ${f.name} (${f.buf.length}B)`)
    // ここで控えを取らないと原本がどこにも残らない（Storage は7日で消える・メール控えは
    // Outlook の添付からしか作られない）。失敗しても取り込みは続ける
    const kept = storeLocalResume(f.buf, f.name)
    log(kept
      ? `  [box:${c.name}] ローカル控え${kept.existed ? '済（同じ中身）' : 'に保存'}: ${kept.path}`
      : `  [box:${c.name}] ローカル控えは取れなかった（Storage のみ）`)
    // 過去の合成本文・合成件名（旧実装の残骸）は元本文扱いしない
    const origBody = c.body && !c.body.startsWith('Box経歴書ファイル取込') ? c.body : null
    const origSubject = c.subject && !c.subject.startsWith('【Box経歴書】') ? c.subject : null
    const resp = await fetch(`${SUPABASE_URL}/functions/v1/inbound-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({
        subject: origSubject ?? `Box経歴書取込 ${c.name ?? ''}`,
        body: origBody ?? '',
        from: c.mailfrom || `box+${c.id}@upload.invalid`,
        attachments: [{ data: f.buf.toString('base64'), mimeType: f.mimeType, name: f.name }],
        mode: c.data_env, type: 'candidate', force: true, target_candidate_id: c.id,
      }),
    })
    if (!resp.ok) throw new Error(`inbound-email ${resp.status}: ${(await resp.text()).slice(0, 200)}`)
    // inbound-email が本文の Box URL を再抽出して box_status を 'pending' に戻すため、
    // LLM解析中に UI の「AI取込」ボタンが復活して二重依頼できてしまう → 'fetching' に戻す
    await rest(`candidates?id=eq.${c.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ box_status: 'fetching' }) })
    // regex再解析後の最新状態で LLM 再解析（resume_url が付いている）
    const [fresh] = await rest(`candidates?select=${CAND_SELECT}&id=eq.${c.id}`)
    if (fresh) {
      // 元本文が無い場合、空本文の再解析で本文由来フィールドが消えるため元の値を復元する
      if (!origBody) {
        const restore = {}
        if (c.from_company && fresh.from_company !== c.from_company) restore.from_company = c.from_company
        if (c.desired_rate && !fresh.desired_rate) restore.desired_rate = c.desired_rate
        if (Object.keys(restore).length) {
          await rest(`candidates?id=eq.${c.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(restore) })
          Object.assign(fresh, restore)
          log(`  [box:${c.name}] 本文由来フィールド復元: ${Object.keys(restore).join(', ')}`)
        }
      }
      await processCandidate(fresh)
      state.dayCount++
      saveState()
    }
    await rest(`candidates?id=eq.${c.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ box_status: 'enriched' }) })
    log(`  [box:${c.name}] 完了`)
  } catch (e) {
    const reason = String(e).slice(0, 300)
    log(`  [box:${c.name}] 失敗:`, reason)
    // 何度やっても直らない失敗は、その場で打ち切る。
    // 以前は理由を見ずに 'failed' にするだけで、inbound-email が再登録時に
    // 状態を戻すため**毎日404を引き直していた**（2026-09-12 実測）。
    const permanent = isPermanentBoxFailure(reason)
    await rest(`candidates?id=eq.${c.id}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        box_status: 'failed',
        box_error: reason,
        box_attempts: permanent ? BOX_MAX_ATTEMPTS : (Number(c.box_attempts ?? 0) + 1),
        box_tried_at: new Date().toISOString(),
      }),
    }).catch(() => {})
  }
}

/** 何度やっても直らない失敗か。リンクが無い・DLが禁止されている、はブラウザでも直らない */
function isPermanentBoxFailure(reason) {
  return /box page 40[0-9]|returned html|parse failed|共有リンク/i.test(reason)
}

async function boxQueue() {
  if (state.dayCount >= effectiveMaxPerDay) return
  // ① 手動依頼（UIボタン）を最優先
  const manual = await rest(
    `candidates?select=${BOX_SELECT}&box_status=eq.fetch_requested&box_attempts=lt.${BOX_MAX_ATTEMPTS}` +
    `&order=created_at.asc&limit=3`) ?? []
  // ② 全自動取込: 経歴書未取得（resume_url なし）の pending prod 人材。
  //    旧条件は「_llm_checked_at がある＝AI校正済み」を要求していた（2026-08-10）。
  //    本文LLM処理との競合を避ける意図だったが、ワーカーは cycle() → boxQueue() を
  //    順に回す単一スレッドで、同時実行は起こらない。実害の方が大きかった:
  //      - 校正はペース配分で1人あたり13〜17分。校正が届かない人は Box にも永久に進まない
  //      - 2026-08-16 時点で pending 9件の全てが _llm_checked_at=null で、自動取得は0件稼働
  //      - 上書きで印を剥がすようにした（同日の inbound-email 修正）ため、この条件は更に外れやすい
  //    順序としてもBoxで経歴書を取ってから校正する方が良い（校正時に経歴書を読める）。
  //    進行中のものだけは触らないよう _llm_stage で除外する。
  //    古い在庫を掘り返さないよう本サイクルと同じ LOOKBACK_DAYS の足切りは残す
  //    2026-09-12: `resume_url=is.null` を外した。
  //    「経歴書がまだ無い人」だけを対象にしていたため、Box URL を持つ12人全員が
  //    対象外のまま永久に処理されず、画面には「処理待ち」と出続けていた。
  //    営業にボタンを押させない方針なので、**Box URL があれば必ず取りに行く**。
  //    紹介会社はメール添付に簡易版、Box に詳細版を置くことが多い。
  //    打ち切った失敗（box_attempts が上限）は二度と拾わない。
  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 3600 * 1000).toISOString()
  const retryBefore = new Date(Date.now() - BOX_RETRY_AFTER_MIN * 60 * 1000).toISOString()
  //    _llm_stage の条件も外した。「進行中は触らない」ための除外だったが、
  //    `is.null` は **完了(done)・打ち切り(failed) まで除外**してしまう。
  //    AI校正が終わった人は二度と Box を取りに行けない状態だった。
  //    そもそもこのワーカーは cycle() → boxQueue() を順に回す単一スレッドで、
  //    LLM 処理と Box 取込が同時に走ることはない（上のコメントに既出）。
  //    進行中(body/sonnet)の印は起動時の掃除で消える。
  //    2026-10-03: 対象に `failed` を足した。
  //    それまでの条件は `box_status=eq.pending` だけで、**一度 failed に落ちた人材は
  //    二度と拾われなかった**。つまり BOX_MAX_ATTEMPTS / BOX_RETRY_AFTER_MIN /
  //    box_tried_at / isPermanentBoxFailure の再試行の仕掛けが**丸ごと死んでいた**
  //    （上のコメントは「上限まで再試行する」前提で書かれていたのに、引き金が無かった）。
  //    実測: TA が 9/29 に失敗して 10/3 時点でも box_attempts=1 のまま4日間放置。
  //    営業が画面の「AI取込 再試行」を押す以外に復帰する道が無かった。
  //    恒久的な失敗（404・共有リンク切れ）は isPermanentBoxFailure が
  //    box_attempts を上限まで飛ばすので、ここに足しても引き直さない。
  const auto = manual.length >= 3 ? [] : (await rest(
    `candidates?select=${BOX_SELECT}&box_status=in.(pending,failed)&box_url=not.is.null` +
    `&data_env=eq.${DATA_ENV}` +
    `&box_attempts=lt.${BOX_MAX_ATTEMPTS}` +
    `&or=(box_tried_at.is.null,box_tried_at.lt.${encodeURIComponent(retryBefore)})` +
    `&created_at=gte.${encodeURIComponent(since)}` +
    `&order=created_at.desc&limit=${AUTO_BOX_PER_POLL}`)) ?? []
  for (const c of [...manual, ...auto]) {
    if (state.dayCount >= effectiveMaxPerDay) return
    await processBoxCandidate(c)
  }
}

log(`ワーカー起動 mode=${APPLY ? '本番上書き' : 'シャドー記録のみ'} env=${DATA_ENV} ` +
  `方式=キュー(新しい順・直近${LOOKBACK_DAYS}日) 上限=${MAX_PER_CYCLE}/cycle, ${effectiveMaxPerDay}/day`)
// 前回クラッシュで 'fetching' のまま残った依頼を復帰させる
await rest(`candidates?box_status=eq.fetching`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ box_status: 'fetch_requested' }) }).catch(() => {})
// 停止・クラッシュで進行中のまま残った _llm_stage を掃除する。
// UI は時間で古さを推測しない方針（CandidatePage.tsx）なので、印が残ると
// 止まっているのに「AI校正中」等が出たままになる（2026-08-10 実害1件）。
// box_status と違い raw_profile は jsonb 列ごと置換になるため1件ずつ読み書きする。
// 廃止した 'sonnet' 段階の残骸もここで消える。同じ処理は clear_stale_stage.mjs でも単体実行できる
try {
  const stale = await rest('candidates?select=id,raw_profile&raw_profile->>_llm_stage=in.(body,sonnet)&limit=200')
  for (const c of stale ?? []) {
    const rp = { ...(c.raw_profile || {}) }
    delete rp._llm_stage
    await rest(`candidates?id=eq.${c.id}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ raw_profile: rp }),
    })
  }
  if (stale?.length) log(`停止中に残った進行印を掃除: ${stale.length}件`)
} catch (e) { log('進行印の掃除に失敗:', String(e).slice(0, 120)) }
while (true) {
  try { await cycle() } catch (e) { log('cycle error:', String(e).slice(0, 300)) }
  try { await projectCycle() } catch (e) { log('project cycle error:', String(e).slice(0, 300)) }
  try { await projectInterpretCycle() } catch (e) { log('project interpret error:', String(e).slice(0, 300)) }
  try { await recommendCycle() } catch (e) { log('recommend cycle error:', String(e).slice(0, 300)) }
  // AI が止まっていたら管理者にメール（ログイン切れで2日気づかなかった・2026-11-25）
  try { await checkAndAlert(log) } catch (e) { log('AI停止の監視に失敗:', String(e).slice(0, 200)) }
  for (let i = 0; i < CYCLE_MS / BOX_POLL_MS; i++) {
    try { await boxQueue() } catch (e) { log('box queue error:', String(e).slice(0, 200)) }
    await new Promise(r => setTimeout(r, BOX_POLL_MS))
  }
}
