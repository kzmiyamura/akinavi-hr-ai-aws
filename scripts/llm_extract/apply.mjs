// llm_extract/apply.mjs — LLM抽出結果を candidates に反映する（本番上書き）
//
// 方針（2026-08-07 ユーザー判断「新規人材からAIで全上書き」）:
//  - 上書きするのは「AIが値を出せたフィールドのみ」。AIがnull/空なら regex の値を残す
//    （全項目を無条件にnullで潰すと、regexが正しく取れていた項目まで壊れるため）
//  - 上書き前の regex 値は raw_profile._regex_backup に退避（答え合わせ・巻き戻し用）
//  - skills 列だけは「追加のみ」。理由は下記 SKILLS_REPLACE 参照
//  - 変更が無ければ PATCH を投げない（Supabase書き込み回数の削減）
import { readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { normTech } from './lib.mjs'
import { isOwnCompany } from './own_company.mjs'
import { ROLE_LABEL_LIST } from './prompts.mjs'

/**
 * AI が返した所属会社の後始末。
 * regex 側の sanitizeFromCompany（inbound-email）と同じ考え方で、
 * 社名そのものでない付随表現を落とす。落としきれない形は null にして
 * 「間違った社名を書く」より「書かない」を選ぶ（2026-08-17 ユーザー指摘）。
 */
export function sanitizeAiCompany(value) {
  let s = String(value ?? '').trim()
  if (!s) return null
  // 「株式会社CyTechから社名変更になります」のような注記は社名ではない
  s = s.replace(/[（(]?\s*(?:旧|旧社名|株式会社)?[^（()]*?から社名変更(?:になります|しました)?[^）)]*[）)]?\s*/g, '').trim()
  // 末尾の敬称（「株式会社エクスプラザ様」「〜御中」「〜ご担当者様」）
  s = s.replace(/(?:様|御中|ご担当(?:者様)?)\s*$/, '').trim()
  // 行頭の記号・箇条書き
  s = s.replace(/^[・･\-‐−ー–—:：、。\s　]+/, '').trim()
  if (!s) return null
  if (isOwnCompany(s)) return null
  return s
}

/** 駅名→都道府県（inbound-email と同じスナップショットを共有する） */
const STATION_MAP = JSON.parse(readFileSync(
  join(resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
    'supabase/functions/inbound-email/station_data.json'), 'utf8'))

/**
 * 最寄駅の記載から都道府県を引く（路線名・注記・徒歩分数を除いて照合）。
 * 同名駅で複数県にまたがる場合は首都圏が1つだけならそれを採用、割れるなら null
 * （inbound-email の lookupStationPrefectureFromDb と同じ方針）。
 */
export function prefectureFromStation(station) {
  const base = String(station ?? '').replace(/[※（(].*$/s, '')
    .replace(/徒歩\s*\d+\s*分|バス\s*\d+\s*分/g, '').trim()
  if (!base) return null
  const keys = []
  const push = (x) => {
    const k = x.replace(/駅$/, '').replace(/\s+/g, '').replace(/ヶ/g, 'ケ').trim()
    if (k && !keys.includes(k)) keys.push(k)
  }
  push(base)
  for (const tok of base.split(/[\s　、,/／]+/)) {
    if (!tok || /線$|鉄道$|電鉄$|^JR|^ＪＲ/.test(tok)) continue
    push(tok)
  }
  const KANTO = ['東京都', '神奈川県', '埼玉県', '千葉県']
  for (const k of keys) {
    const entries = STATION_MAP[k]
    if (!entries?.length) continue
    const prefs = [...new Set(entries.map((e) => e.prefecture))]
    if (prefs.length === 1) return prefs[0]
    const kanto = prefs.filter((p) => KANTO.includes(p))
    if (kanto.length === 1) return kanto[0]
    return null
  }
  return null
}

// skills 列を AI の techs で完全置換するか。
// false の理由: skills は skill_master 照合を通った正規化済みデータで、
// 「テスト/要件定義/保守運用」等の工程スキルは営業判断で意図的に含めている
// （CLAUDE.md Phase 4.x「残す方針に転換」）。AIプロンプトは工程名を除外する設計のため、
// 全置換すると営業が使っているスキルが消えてマッチングが劣化する。
// AI が見つけた技術のうち skill_master に存在して未登録のものだけ追加する。
export const SKILLS_REPLACE = false

/**
 * フィールドごとの上書き方針。2026-08-07 に実データ60件でドライランして決定。
 *   'overwrite' … regex に値があっても AI で置き換える（AIが明確に優れていた項目）
 *   'fill'      … regex が空のときだけ AI を入れる（AIが劣化させる実例が出た項目）
 * 根拠（ドライラン実例）:
 *   name         regex「年　数」「項番」「Frame」→ AI「TO」「KS」「M.Y」   … AI圧勝
 *   from_company regex「Visual StudioCo」→ AI「株式会社ai・more」          … AI圧勝
 *   desired_rate regex「61～65万円」→ AI「65万円」                         … 範囲の下限が消える
 *   nearestStation regex「西新宿五丁目駅」→ AI「月～都営大江戸線　西新宿五丁目駅」… ゴミ混入
 *                  かつ駅名→都道府県の逆引きに影響するため触らない
 *   availableFrom 「9月」→「9月～」等、意味が変わらない書き換えのみ
 *   employmentType AI「1社先個人事業主」は商流と雇用形態の混在。UI は両者を別扱いしており
 *                  (raw_profile.commercialFlow が「N社先」を保持)、さらに
 *                  MatchingPage が employmentType === '派遣社員' の完全一致で
 *                  派遣許可チェックを分岐させるため、書き換えると当該処理が無効化される
 */
export const FIELD_POLICY = {
  name: 'overwrite',
  from_company: 'overwrite',
  age: 'overwrite',
  gender: 'overwrite',
  experience_years: 'overwrite',
  skillYears: 'overwrite',
  projects: 'overwrite',
  desired_rate: 'fill',
  nearestStation: 'fill',
  availableFrom: 'fill',
  employmentType: 'fill',
  // 商流は regex 専任だった項目。regex が取れているものを AI で崩さないよう fill から始める
  commercialFlow: 'fill',
  /**
   * 役割（2026-09-16 追加。ユーザー指摘「フリーフォーマットはaiの校正がきくんでしょ。特に役割」）。
   *
   * ドライラン（role_dryrun.mjs・人材メール40通・haiku）:
   *   一致 8 / 食い違い 27 / 両方なし 5
   *   食い違い27件のうち **13件(48%)が「regexは何も取れず、AIは取れた」**。
   *   regex の役割ゼロは人材メール全体の約35%あり、そこが最大の穴だった。
   *   逆向き（regexが取れてAIがnull）は3件で、うち2件はAIの方が妥当だった
   *   （「PdM案件希望」＝希望であって経歴ではない）。
   *
   * ⚠ それでも 'fill' から始める。commercialFlow と同じ理由で、
   *   regex が明示的な職種名から取れているものを AI で崩すリスクを負わない。
   *   overwrite への昇格は、実データで劣化が無いことを測ってから。
   * ⚠ 「空」の判定は roles.length === 0 だけでなく、
   *   **主役割に弱い印（_roleEvidence の 工程/作業/希望）が付いている場合も空扱い**にする。
   *   印が付いている＝「職種としては名乗っていない」なので、AI に読ませる価値がある。
   */
  roles: 'fill',
}

const norm = s => String(s ?? '').replace(/[\s　・.,]/g, '').toLowerCase()

/**
 * AI が返した役割を、docs/ROLE_DEFINITION.md の一覧に収める（2026-09-16）。
 * 一覧外のラベルは捨てる。role_axis に無いラベルは role_affinity が 0.5 を返すため、
 * 「それらしい新語」を入れると順位が静かに狂う。
 */
export function normAiRoles(mainRole, subRoles) {
  const ok = v => typeof v === 'string' && ROLE_LABEL_LIST.includes(v.trim())
  const out = []
  if (ok(mainRole)) out.push(mainRole.trim())
  for (const s of Array.isArray(subRoles) ? subRoles : []) {
    if (ok(s) && !out.includes(s.trim())) out.push(s.trim())
    if (out.length >= 4) break
  }
  return out
}

/**
 * regex 側の役割が「弱い」か。弱ければ AI の読みで置き換えてよい。
 *   ・役割が1つも無い（人材メールの約35%）
 *   ・主役割に _roleEvidence の印（工程/作業/希望）が付いている
 *     ＝「職種としては名乗っていない」と regex 自身が判定している
 */
export function regexRolesAreWeak(rp) {
  const roles = Array.isArray(rp?.roles) ? rp.roles : []
  if (roles.length === 0) return true
  const ev = rp?._roleEvidence
  if (ev && typeof ev === 'object' && ev[roles[0]]) return true
  return false
}

/**
 * 氏名として使えるか。使えない名前が一覧の先頭に並ぶと製品の信頼を失うため、
 * 「人名でないと判るもの」を機械的に弾く（2026-08-10 ユーザー指摘）。
 *
 * 実際に本番へ入っていた例:
 *   「KM29蕨」          … 年齢・駅名の巻き込み
 *   「昭和３３年５月１３日」 … 生年月日。JSの \d は全角数字にマッチしないため素通りしていた
 *   「オープン系」        … スキル分類のラベル
 *   「25_62_IY伊」      … 経歴書ファイル名の管理番号
 *   「不明」            … 抽出失敗時のフォールバック
 */
export function isUsableName(n) {
  const s = String(n ?? '').trim()
  if (!s || s.length > 20) return false
  if (/[0-9０-９]/.test(s)) return false                       // 半角・全角とも数字混入は不可
  if (/(昭和|平成|令和|大正)/.test(s)) return false             // 元号＝生年月日
  if (/(オープン系|汎用系|制御系|組込|インフラ|ネットワーク|開発系|運用系)$/.test(s)) return false
  if (/^(不明|未定|なし|該当なし|要員|人材|エンジニア|技術者|氏名|名前|担当者)$/.test(s)) return false
  // 経歴書・スキルシートの見出し語（2026-09-18）。
  // 画面で「氏名＝専門分野」の人材が見つかった。しかもその行には
  // 「AIが補正した項目 3件」のバッジが付いていた。直っていなかった理由はこれ:
  //   bodyLooksComplete() が isUsableName('専門分野') を true と見なし、
  //   氏名・単価・会社・年齢・駅が揃っている＝「本文は充足済み」と判断して
  //   **本文LLMを丸ごと省略**していた。name の方針は overwrite なのに、
  //   AI は本文を一度も読んでいなかった。
  // ここで false を返せば本文LLMが走り、AI が氏名を直せる。
  // inbound-email 側の isLabelWordName と揃えること（片方だけ直すと漏れる）。
  if (/^(専門分野|得意分野|対応分野|専門|職種|業種|業務|業務内容|工程|対応工程|担当工程|作業工程|担当業務|開発言語|使用言語|言語|保有技術|技術|開発環境|使用環境|環境|ツール|フレームワーク|職務経歴|経歴|履歴|実績|概要|要約|サマリ|サマリー|特記事項|特記|事項|種別|属性|内容|詳細|情報|一覧|その他|以上|備考|補足|スキル|資格|学歴|所属|役職|部署|希望|単価|年齢|性別|住所|国籍|最寄駅|沿線|稼働)$/.test(s)) return false
  if (!/[A-Za-zＡ-Ｚａ-ｚぁ-んァ-ヶ一-龥]/.test(s)) return false  // 記号のみ
  return true
}

/** 性別は「男」「男性」等の表記ゆれがあるため意味で比較する（無意味な書き込みを防ぐ） */
export const genderMeaning = g => {
  const s = String(g ?? '')
  if (/^男/.test(s)) return 'M'
  if (/^女/.test(s)) return 'F'
  return null
}

/** 期間の暦union（月数）。lib.mjs と同じ考え方だが総経験年数用に全案件をまとめる */
export function unionMonths(intervals) {
  if (!intervals.length) return 0
  const s = intervals.slice().sort((a, b) => a[0] - b[0])
  let tot = 0, cs = s[0][0], ce = s[0][1]
  for (let i = 1; i < s.length; i++) {
    const [a, b] = s[i]
    if (a <= ce + 1) ce = Math.max(ce, b)
    else { tot += ce - cs + 1; cs = a; ce = b }
  }
  return tot + ce - cs + 1
}

const NOW_YM = (() => { const d = new Date(); return d.getFullYear() * 12 + d.getMonth() + 1 })()
const parseYM = s => {
  if (!s) return null
  if (/present|現在/i.test(String(s))) return NOW_YM
  const m = String(s).match(/(\d{4})[\/年.\-](\d{1,2})/)
  return m ? (+m[1]) * 12 + (+m[2]) : null
}

/**
 * 本文由来のスキル年数 {技術名: 年数(年)} を月数に直して受け入れる。
 * 経歴書（案件表の暦union）が取れているときはそちらが正なので、本文は
 * 「添付が無い／添付から取れなかった」ときのフォールバックとして使う。
 * 年数の妥当性は経歴書側と同じ考え方で 1〜480ヶ月に収める。
 */
export function bodySkillYearsToMonths(sy) {
  if (!sy || typeof sy !== 'object' || Array.isArray(sy)) return null
  const out = {}
  for (const [k, v] of Object.entries(sy)) {
    const name = String(k ?? '').trim()
    const years = typeof v === 'number' ? v : Number(String(v ?? '').match(/\d+(?:\.\d+)?/)?.[0])
    if (!name || name.length > 40 || !Number.isFinite(years)) continue
    const months = Math.round(years * 12)
    if (months < 1 || months > 480) continue      // 40年超は読み違い
    out[name] = months
  }
  return Object.keys(out).length ? out : null
}

/** 雇用形態の許容値。MatchingPage が employmentType === '派遣社員' の完全一致で
 *  派遣許可チェックを分岐するため、この集合から外れた値は書き込まない */
export const EMPLOYMENT_TYPES = ['正社員', '契約社員', '派遣社員', '業務委託', 'フリーランス']
export const normEmploymentType = (v) =>
  EMPLOYMENT_TYPES.includes(String(v ?? '').trim()) ? String(v).trim() : null

/** 商流は「自社」または「N社先」だけを受け付ける。
 *  以前は商流と雇用形態が混ざった文字列（「1社先個人事業主」）が来ていたため、
 *  形式に合わないものは捨てる */
export function normCommercialFlow(v) {
  const s = String(v ?? '').trim()
  if (s === '自社') return '自社'
  const m = s.match(/^([0-9０-９]+)社先$/)
  if (!m) return null
  const n = Number(m[1].replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)))
  return Number.isFinite(n) && n >= 1 && n <= 9 ? `${n}社先` : null
}

/** 申告年数として妥当な範囲か（1〜60年）。範囲外は読み違いとみなして捨てる */
export function sanitizeClaimedYears(v) {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').match(/\d+/)?.[0])
  return Number.isFinite(n) && n >= 1 && n <= 60 ? Math.round(n) : null
}

/**
 * 総経験年数を決める。案件表の計算値と自己PR等の申告値の「大きい方」を採る
 * （2026-08-10 ユーザー判断）。
 *
 * 根拠: 案件表は前職・研修期間・別フェーズの経験が載らないことが多く、
 * 過小評価になる。実例（HANDOFF_EXCEL_VERIFICATION.md）:
 *   IS 案件表6年 vs 自己PR12年 / IT 2年 vs 6年 / KK 11年 vs 17年
 * いずれも案件表側が取りこぼしており、マッチングの母数を不当に狭めていた。
 *
 * @returns {{ years:number|null, source:'projects'|'claimed'|null }}
 */
export function pickExperienceYears(fromProjects, claimedRaw) {
  const claimed = sanitizeClaimedYears(claimedRaw)
  const calc = Number.isFinite(fromProjects) ? fromProjects : null
  if (calc == null && claimed == null) return { years: null, source: null }
  if (calc == null) return { years: claimed, source: 'claimed' }
  if (claimed == null) return { years: calc, source: 'projects' }
  return claimed > calc ? { years: claimed, source: 'claimed' } : { years: calc, source: 'projects' }
}

/** 案件の暦unionから総経験年数を算出。長年の課題だった「案件表の期間合計」をここで担う */
export function experienceYearsFromProjects(projects) {
  const iv = []
  for (const p of projects || []) {
    const s = parseYM(p.start), e0 = parseYM(p.end)
    if (s == null || e0 == null) continue
    iv.push([s, Math.max(s, e0)])
  }
  if (!iv.length) return null
  const y = Math.round(unionMonths(iv) / 12)
  // 実在しない値は採用しない（0年・60年超はグリッド誤読の疑い）
  return y >= 1 && y <= 60 ? y : null
}

/**
 * 複数人メールの場合 body_fields は全員分の配列になる。
 * この候補者レコードに対応する1件だけを名前で特定する。
 * 特定できなければ null（他人の年齢・単価を書き込む事故を防ぐ）
 */
export function pickBodyFieldsFor(candidateName, aiCandidates) {
  const list = (aiCandidates || []).filter(x => x && typeof x === 'object')
  if (!list.length) return null
  if (list.length === 1) return list[0]
  const target = norm(candidateName)
  if (!target) return null
  const exact = list.filter(x => norm(x.name) === target)
  if (exact.length === 1) return exact[0]
  const partial = list.filter(x => {
    const n = norm(x.name)
    return n && (n.includes(target) || target.includes(n))
  })
  return partial.length === 1 ? partial[0] : null
}

const isEmpty = v => v == null || (typeof v === 'string' && !v.trim())

/**
 * 上書きパッチを組み立てる。
 * 返り値 { patch, changes } — changes が空なら DB を触らない
 */
export function buildPatch(cand, { bodyFields, attachment }, { skillCanon = null } = {}) {
  const rp = { ...(cand.raw_profile || {}) }
  const changes = []
  const backup = { ...(rp._regex_backup || {}) }
  const top = {}

  // 退避は初回のみ（2回目以降の上書きで regex 値を失わないため）
  const stash = (key, val) => { if (!(key in backup)) backup[key] = val ?? null }

  // eq: 意味が同じなら書き込まない比較関数（既定は文字列一致）
  const set = (key, val, { raw, eq } = {}) => {
    const cur = raw ? rp[key] : cand[key]
    if (isEmpty(val)) return
    // 既定は fill（安全側）。'overwrite' に明記した項目だけが既存値を置き換える
    if (FIELD_POLICY[key] !== 'overwrite' && !isEmpty(cur)) return
    const same = eq ? eq(cur, val) : String(cur ?? '') === String(val)
    if (same) return
    stash(key, cur)
    if (raw) rp[key] = val; else top[key] = val
    changes.push(key)
  }

  if (bodyFields) {
    if (isUsableName(bodyFields.name)) set('name', bodyFields.name)
    set('desired_rate', bodyFields.rate)
    // 当社名（宛先）は所属会社にしない。プロンプトでも禁じているが、
    // 本文冒頭が「株式会社ボイス / ご担当者様」で始まるメールで AI が拾ってしまう回がある
    // （2026-08-17 実害: R.I の所属会社が regex の誤値から「株式会社ボイス」へ"修正"された）。
    // 指示だけに頼らず書き込み側でも落とす。
    set('from_company', isOwnCompany(bodyFields.company) ? null : sanitizeAiCompany(bodyFields.company))
    set('age', typeof bodyFields.age === 'number' ? bodyFields.age : null, { raw: true })
    set('gender', bodyFields.gender, { raw: true, eq: (a, b) => genderMeaning(a) === genderMeaning(b) })
    set('nearestStation', bodyFields.station, { raw: true })
    // 駅を補完したら都道府県も引き直す。regex 側は駅が空の状態で本文から都道府県を
    // 推定しており（送信元住所を拾いがち）、駅だけ後から入ると矛盾が残るため
    // （実害: HH「練馬駅」なのに神奈川県。監査で15件検出・2026-08-10）
    if (changes.includes('nearestStation')) {
      const p = prefectureFromStation(rp.nearestStation)
      if (p && p !== rp.prefecture) {
        stash('prefecture', rp.prefecture ?? null)
        rp.prefecture = p
        changes.push('prefecture')
      }
    }
    set('availableFrom', bodyFields.availability, { raw: true })
    // 雇用形態は enum を厳守させたので、専用項目があればそちらを優先する。
    // 以前は商流と混ざった生文字列（「1社先個人事業主」）が来ており fill 止まりだった
    set('employmentType', normEmploymentType(bodyFields.employmentType) ?? bodyFields.employment, { raw: true })
    // 商流は今まで regex 専任だった項目。形式に合うものだけ入れる
    set('commercialFlow', normCommercialFlow(bodyFields.commercialFlow), { raw: true })

    // ── 役割（2026-09-16）────────────────────────────────────────────────
    // regex が取れていない、または主役割が「工程/作業/希望の記載だけ」の弱い印つきのとき、
    // AI の読みで置き換える。一覧外のラベルは捨てる（役割は role_axis と対でないと
    // role_affinity が 0.5 を返して静かに順位が狂う）。
    const aiRoles = normAiRoles(bodyFields.mainRole, bodyFields.subRoles)
    if (aiRoles.length && regexRolesAreWeak(rp)) {
      stash('roles', rp.roles ?? null)
      rp.roles = aiRoles
      // 印とスコアは regex の産物。AI で入れ替えたら古い印を残さない
      if (rp._roleEvidence) { stash('_roleEvidence', rp._roleEvidence); delete rp._roleEvidence }
      if (rp._roleScores) delete rp._roleScores
      rp._rolesBy = 'ai'
      changes.push('roles')
    }
  }

  if (attachment) {
    const projects = attachment.projects || []
    const sy = attachment.skill_years || attachment.skillYears || {}
    if (projects.length) {
      stash('projects', rp.projects ?? null)
      rp.projects = projects; changes.push('projects')
    }
    if (Object.keys(sy).length) {
      // 足し合わせの土台は regex の元の値。2回目の校正で前回の AI 値（機器名など）を
      // 「今の値」として抱え込まないよう、退避があればそちらを使う
      const base = 'skillYears' in backup ? backup.skillYears : rp.skillYears
      const merged = mergeSkillYears(base, sy, skillCanon)
      if (merged.dropped.length) rp._skillYearsDropped = merged.dropped.slice(0, 30)
      if (!sameSkillYears(rp.skillYears, merged.out)) {
        stash('skillYears', rp.skillYears ?? null)
        rp.skillYears = merged.out; changes.push('skillYears')
      }
    }
  }

  // 経歴書からスキル年数が取れなかった場合のみ、本文の明示記載を使う。
  // 案件表の暦unionの方が根拠が強いので、取れているときは触らない
  if (!changes.includes('skillYears')) {
    const fromBody = bodySkillYearsToMonths(bodyFields?.skillYears)
    if (fromBody && !Object.keys(rp.skillYears ?? {}).length) {
      stash('skillYears', rp.skillYears ?? null)
      rp.skillYears = fromBody
      changes.push('skillYears(本文)')
    }
  }

  // 総経験年数は本文の申告値と案件表の計算値の大きい方を採る。
  // 添付が無い人材でも本文に「業界6年目」等があれば拾えるよう attachment の外で判定する
  {
    const calc = attachment?.projects?.length ? experienceYearsFromProjects(attachment.projects) : null
    const { years, source } = pickExperienceYears(calc, bodyFields?.experienceYears)
    if (years != null && years !== cand.experience_years) {
      stash('experience_years', cand.experience_years)
      top.experience_years = years
      changes.push('experience_years')
      // どちらを採ったかを残す（後から妥当性を検証できるようにする）
      rp._experience_source = { source, fromProjects: calc ?? null, claimed: bodyFields?.experienceYears ?? null }
    }
  }

  if (!changes.length) return { patch: null, changes }

  rp._regex_backup = backup
  rp._llm_applied = {
    at: new Date().toISOString(),
    model: attachment?.model ?? bodyFields?._model ?? null,
    status: attachment?.status ?? null,
    fields: changes,
  }
  return { patch: { ...top, raw_profile: rp, updated_by: 'llm-overwrite' }, changes }
}

/**
 * 経歴書（AI）のスキル年数を、今の値（regex・本文）に**足し合わせる**（2026-12-02）。
 *
 * それまでは AI の値で丸ごと置き換えていた。実害:
 *  - KN: 本文にあった MySQL / PostgreSQL が消え、「タスク」という語が技術として入った
 *  - Ciel の K: 年数が DIGA・ミキサー・監視カメラ・iPhone…の機器名だけになり、
 *    「AI校正済み」なのに使える年数が1つも無かった（ユーザー「校正されてないぞ」）
 * 規則:
 *  - AI の語は skill_master（正式名＋別名）で正式名に寄せる。**マスタに無い語は捨てる**
 *    （機器・製品・作業名。マッチングも skill_master でしか照合しないので、残しても当たらない）。
 *    「Linux(RHEL8,9)」のような括弧付きは括弧の前で引き直す
 *  - 今の値にあって AI に無いスキルは残す（消さない）
 *  - 両方にあれば長い方（本文の申告と案件表の暦unionのどちらかが取りこぼしている）
 * skillCanon（normTech(語) → 正式名）が無いとき（単体テスト等）は寄せも捨てもせず足し合わせだけ。
 * 単位はどちらも月数。
 */
export function mergeSkillYears(current, ai, skillCanon) {
  const out = {}
  const dropped = []
  const canonOf = (k) => {
    if (!skillCanon) return String(k).trim()
    const tries = [k, String(k).replace(/[（(].*$/, '')]
    for (const t of tries) {
      const c = skillCanon.get(normTech(t))
      if (c) return c
    }
    return null
  }
  const put = (k, v) => {
    const n = Number(v)
    if (!Number.isFinite(n) || n <= 0 || n > 480) return
    out[k] = Math.max(out[k] ?? 0, Math.round(n))
  }
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    // 今の値は regex が skill_master で拾ったもの。寄せられれば寄せ、無ければそのまま残す
    for (const [k, v] of Object.entries(current)) put(canonOf(k) ?? k, v)
  }
  for (const [k, v] of Object.entries(ai || {})) {
    const c = canonOf(k)
    if (!c) { dropped.push(k); continue }
    put(c, v)
  }
  return { out, dropped }
}

const sameSkillYears = (a, b) => {
  const ka = Object.keys(a || {}), kb = Object.keys(b || {})
  return ka.length === kb.length && ka.every(k => (b || {})[k] === a[k])
}

/** skill_master に存在し、かつ未登録の AI 技術名を skills に追加する */
export function mergeSkills(existing, aiTechs, skillMasterNormSet) {
  const cur = Array.isArray(existing) ? existing : []
  const have = new Set(cur.map(normTech))
  const add = []
  for (const t of aiTechs) {
    const k = normTech(t)
    if (!k || k.length < 2 || have.has(k) || !skillMasterNormSet.has(k)) continue
    have.add(k); add.push(String(t).trim())
  }
  return add.length ? cur.concat(add) : null
}

export const techsFromProjects = projects =>
  [...new Set((projects || []).flatMap(p => p.techs || []).map(t => String(t).trim()).filter(Boolean))]
