// Supabase Edge Function: notify-candidates
// 通知ルール（notification_rules）に合致する新着人材が現れたらメール通知する。
// pg_cron 15分間隔（2026-12-01 に毎時から変更・ジョブ名は notify-candidates-hourly のまま）。
// 判定はルールベースのみ。ただし**送る前に常駐ワーカーの AI校正を待つ**（2026-12-01）:
// 未校正の人は notification_hold に入れて待たせ、ワーカーが先に校正する。
// 詳細は NOTIFY_LLM_WAIT_DEFAULT_MIN と supabase/migrations/20261201_1_notification_hold.sql。
//
// メール送信: Microsoft Graph sendMail。
//   トークンは通知専用キー graph_rt_notify を使う（poll-email とは分離）。
//   ※ Mail.Send スコープが必要。設定画面からのMicrosoft再連携（再同意）後に有効になる。
//   未同意の間は送信せず app_config.notify_last_error に理由を記録する。
//
//   【なぜ分離したか】2026-08-18
//   以前は poll-email と同じ graph_rt_human_prod を共有し、通知側もそこへ書き戻していた。
//   そのため 8/17 に通知(Mail.Send)の再同意を個人アカウントで行った際、受信用トークンが
//   個人アカウントのもので上書きされ、poll-email が丸1日「別のメールボックスを正常に
//   巡回して未読0件」を返し続けた（エラーは一切出ないため検知できなかった）。
//   通知の再連携が受信を壊さないよう、キーを分ける。
//
// 環境変数: GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET / GRAPH_REFRESH_TOKEN_HUMAN(初期値)
//
// 【試し送信】2026-10-10
//   cron は本文なし（`{}`）で呼ぶ。本文に `test` を入れると手動の試し送信になる:
//     node scripts/invoke_notify.mjs --test --days 7 --limit 10 --dry   # 下見（送らない）
//     node scripts/invoke_notify.mjs --test --days 7 --limit 10         # 実際に送る
//   本番と同じ判定・同じ本文で送り、違うのは「どこから人材を拾うか」と
//   「記録を残さないこと」だけ。notification_log もウォーターマークも動かさないので、
//   試し送信をしても本番の通知が飛ばされない。詳細は TestOptions のコメント。
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { matchesRule, matchedSkills, matchesText, ruleNeedsText, flowBucket, holdDecision, type CandidateLite, type NotifyRule } from './match.ts'

const CLIENT_ID = Deno.env.get('GRAPH_CLIENT_ID') ?? ''
const CLIENT_SECRET = Deno.env.get('GRAPH_CLIENT_SECRET') ?? ''
const SEND_SCOPE = 'offline_access Mail.Read Mail.ReadWrite Mail.Send'
/** 通知送信専用のリフレッシュトークン。poll-email とは共有しない（書き戻し先もここだけ） */
const TOKEN_CONFIG_KEY = 'graph_rt_notify'
/** 初回の種取り専用。poll-email の受信用キー。読むだけで、絶対に書き戻さない */
const TOKEN_SEED_KEY = 'graph_rt_human_prod'
const TOKEN_SECRET_FALLBACK = 'GRAPH_REFRESH_TOKEN_HUMAN'
/** 初回・長期停止後の暴発防止: この時間より昔の人材は通知対象にしない */
const MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000
/**
 * 通知の前に AI校正を待つ上限（分）。`app_config.notify_llm_wait_min` で上書き、0 で待たない。
 *
 * 何を守るか: AI校正前の誤った値（スキル年数など）で営業に通知が飛ぶこと（2026-12-01 指示）。
 * 待たせた人はワーカーが上限・順番を飛ばして先に校正する（notification_hold）。
 * 経歴書を持つ人の添付解析は1〜3分なので、通常は1サイクル（5分）＋解析で済む。
 * 90分はワーカーが止まった・詰まったときに通知を遅らせすぎないための上限で、
 * 過ぎたら「AI校正前の値です」と書いて送る。
 */
const NOTIFY_LLM_WAIT_DEFAULT_MIN = 90
/** 通知判定に使う列。窓の取得と「待ち時間を過ぎた人」の取得で共有する（文字列リテラルのまま＝型推論が効く） */
const CANDIDATE_COLS = 'id, name, candidate_no, skills, data_env, created_at, updated_at, experience_years, st:raw_profile->>nearestStation, pf:raw_profile->>prefecture, ag:raw_profile->>age, sy:raw_profile->skillYears, lv:raw_profile->_roleLevels, et:raw_profile->>employmentType, cf:raw_profile->>commercialFlow, ws:raw_profile->>workStyleTag, chk:raw_profile->>_llm_checked_at'
/** 1周回で見る人材の上限。超えた分は捨てずに次周へ繰り越す（下の processedUpTo 参照） */
const CANDIDATE_FETCH_LIMIT = 300
/** 試し送信で見る人数の上限。prod は保持7日で約2,000人なので、全員を見られる値にしておく */
const TEST_FETCH_MAX = 5000

const corsHeaders = { 'Access-Control-Allow-Origin': '*' }

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

/** 数値として読む。`"32歳"` のような表記も拾う。読めなければ null（0 にしない） */
function toInt(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null
  if (typeof v !== 'string') return null
  const m = v.match(/-?\d+/)
  if (!m) return null
  const n = Number(m[0])
  return Number.isFinite(n) ? n : null
}

/** `{スキル名: 年数}` として読む。`_` 始まりの内部キーは落とす */
function toNumberMap(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, number> = {}
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (k.startsWith('_')) continue
    const n = typeof raw === 'number' ? raw : Number(raw)
    if (Number.isFinite(n)) out[k] = n
  }
  return Object.keys(out).length > 0 ? out : null
}

/** `{役割: 'A'|'B'|'C'|'-'}` として読む */
function toStringMap(v: unknown): Record<string, string> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, string> = {}
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (typeof raw === 'string' && raw !== '') out[k] = raw
  }
  return Object.keys(out).length > 0 ? out : null
}

// deno-lint-ignore no-explicit-any
type Sb = any

/**
 * 経歴本文（添付テキスト＋自己PR）を、指定した人材ぶんだけ引く。
 *
 * ⚠ **他の条件を全部通った人にだけ呼ぶこと。** 本文は1人あたり12KBあり、
 * 5分ごとの全対象（実測 2,207行/日）ぶん引くと月1.3GB になる。
 * 本文キーワード条件を持つルールが1本も無ければ、この関数は呼ばれない。
 */
async function fetchTexts(sb: Sb, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (ids.length === 0) return out
  const { data, error } = await sb
    .from('candidates')
    .select('id, at:raw_profile->>attachmentText, pr:raw_profile->>selfPR')
    .in('id', ids)
  if (error) {
    // 本文が引けないことで通知全体を止めない。条件は満たせなかった扱いになる
    console.log('[notify] 経歴本文の取得に失敗:', error.message)
    return out
  }
  for (const row of data ?? []) {
    out.set(String(row.id), `${row.at ?? ''}\n${row.pr ?? ''}`)
  }
  return out
}

// ── 通知メールから1人を開くためのリンク（2026-10-10 営業から「開きにくい」指摘）────────
//
// それまでメールには氏名と最寄駅しか入っておらず、受け取った側は
// アプリ → 人材タブ → 絞り込みに氏名を打ち直していた。イニシャル氏名は
// prod 実測で同名10件超が52種・最大35件あるので、打ち直しても本人に辿り着けない。
//
// ⚠ **URL に氏名・メールアドレス・単価を入れないこと。** 受信側のメールソフトや
//   プロキシに URL ごと残る。入れるのは uuid と通し番号だけにする。

/** 既定の宛先。社内の別URLで運用するなら `app_config.app_base_url` に入れて上書きする */
const DEFAULT_APP_BASE_URL = 'https://akinavi-hr-ai-aws.vercel.app'

/**
 * `123` → `AK-000123`。
 * ⚠ **`src/lib/candidateCode.ts` の `formatCandidateNo` と同じ規則に保つこと。**
 *   Edge Function は Deno なので src/ を import できず、規則が2か所にある。
 *   ズレ検出は `src/lib/__tests__/candidateLinkParity.test.ts`。
 */
function formatCandidateNo(no: number | null | undefined): string | null {
  if (no == null || !Number.isFinite(Number(no))) return null
  return `AK-${String(Math.trunc(Number(no))).padStart(6, '0')}`
}

/** その人の詳細を直接開く URL。フロント側は `?c=` を uuid でも `AK-000123` でも受ける */
function candidateLink(base: string, id: string): string {
  return `${base.replace(/\/+$/, '')}/?c=${encodeURIComponent(id)}`
}

/**
 * 試し送信の指定（手動実行のときだけ本文に入る）。
 *
 * **なぜ別経路にせず本番の流れに条件を足したか**: メールの形を確認するための
 * 送信なので、本物と1文字でも違うと確認にならない。判定・本文組み立て・送信は
 * 同じコードを通し、違えるのは「どこから人材を拾うか」と「記録を残すか」だけにする。
 *
 * 試し送信では次をしない:
 *   ・notification_log に書かない（本番の通知が「送信済み」で止まらないように）
 *   ・notify_last_checked_at を進めない（本番の窓を飛ばさないように）
 *   ・取り込み停止・ストレージ逼迫の監視を回さない（別件の警告が混ざらないように）
 */
type TestOptions = {
  /** 何日ぶん遡るか（既定7日＝人材の保持期間。これより古い人材は消えている） */
  days: number
  /** メールに載せる人数の上限（既定10人） */
  limit: number
  /** 送らずに誰が載るかだけ返す */
  dryRun: boolean
  /** 対象ルール（未指定なら有効な全ルール） */
  ruleId: string | null
  /** 宛先の上書き（未指定ならルールの notify_email） */
  to: string | null
}

async function parseTestOptions(req: Request): Promise<TestOptions | null> {
  if (req.method !== 'POST') return null
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return null // cron は本文なし・`{}` で呼ぶ
  }
  const t = (raw as Record<string, unknown> | null)?.test
  if (!t || typeof t !== 'object') return null
  const o = t as Record<string, unknown>
  const num = (v: unknown, dflt: number, max: number) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), max) : dflt
  }
  return {
    days: num(o.days, 7, 30),
    limit: num(o.limit, 10, 50),
    dryRun: o.dryRun === true,
    ruleId: typeof o.ruleId === 'string' && o.ruleId.trim() !== '' ? o.ruleId.trim() : null,
    to: typeof o.to === 'string' && o.to.trim() !== '' ? o.to.trim() : null,
  }
}

async function getConfig(sb: Sb, key: string): Promise<string> {
  const { data } = await sb.from('app_config').select('value').eq('key', key).maybeSingle()
  return data?.value ?? ''
}

async function setConfig(sb: Sb, key: string, value: string): Promise<void> {
  await sb.from('app_config').upsert({ key, value }, { onConflict: 'key' })
}

/**
 * 通知送信用アクセストークンを取る。
 *
 * 参照順: graph_rt_notify → graph_rt_human_prod（初回の種取り） → Secret。
 * 種取りは「コピーして使う」だけで、poll-email 側のキーは読むのみ・書き換えない。
 * 初回実行で自分用の新しいリフレッシュトークンを graph_rt_notify に持つので、
 * 以後は完全に独立する（旧トークンには猶予があるため無停止で移行できる）。
 */
async function getAccessTokenForSend(sb: Sb): Promise<{ accessToken: string } | { error: string }> {
  const stored = await getConfig(sb, TOKEN_CONFIG_KEY)
  const seeded = stored || await getConfig(sb, TOKEN_SEED_KEY)
  const refreshToken = seeded || (Deno.env.get(TOKEN_SECRET_FALLBACK) ?? '')
  if (!refreshToken) return { error: 'リフレッシュトークン未設定' }
  if (!stored) console.log('[notify] graph_rt_notify が未設定のため受信用キーから種取りする（今回限り）')
  const res = await fetch('https://login.microsoftonline.com/consumers/oauth2/v2.0/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
      scope: SEND_SCOPE,
    }),
  })
  if (!res.ok) {
    const body = await res.text()
    // 保存済みトークンが失効した場合、放置すると stored が非空のまま再種取りされず
    // 通知が永久に止まる。空にして次回に受信用キーから取り直させる（自己修復）。
    // 失敗したリフレッシュはトークンを消費しないので、種側に副作用は無い。
    if (stored) {
      await setConfig(sb, TOKEN_CONFIG_KEY, '')
      console.warn('[notify] 保存済みトークンが失効。graph_rt_notify を空にして次回再取得する')
    }
    // Mail.Send 未同意（invalid_grant / consent_required）はここで判明する
    return { error: `トークン取得失敗(${res.status}): ${body.slice(0, 300)}` }
  }
  const j = await res.json()
  // ローテーション保存。書き戻し先は通知専用キーのみ。
  // ここで受信用キー(graph_rt_human_prod)へ書くと、通知の再連携が受信を壊す事故が再発する。
  if (j.refresh_token) await setConfig(sb, TOKEN_CONFIG_KEY, j.refresh_token)
  return { accessToken: j.access_token }
}

/**
 * メール取り込みの死活監視。
 *
 * 2026-08-28、Outlook 側が人間確認（bot判定）を出して poll-email が7時間止まった。
 * エラーは一切出ず、人材がゼロ件になるだけなので誰も気づけない。同種の事故は
 * 8/17 にも起きている（受信トークンが個人アカウントで上書きされ、丸1日「未読0件」を
 * 返し続けた）。**静かに止まる**のがこの仕組みの弱点なので、無音を異常として検知する。
 *
 * 判定: 直近の人材登録から STALL_HOURS 以上経っていたら通報。
 * 再送は RE_ALERT_HOURS ごと（止まっている間ずっと5分おきに送らないため）。
 * 復旧したら次に止まったとき即座に通報できるよう記録を消す。
 */
const STALL_DEFAULT_HOURS = 3
const RE_ALERT_HOURS = 6
/** 判定してよい時間帯（JST）。夜と休日は案件メールが来ないので無音が正常。
 *  実測（30日）では毎晩9〜12時間止まる。夜も見張ると毎晩誤報になる。
 *  日中に止まったのは 8/18 と 8/28 の2回だけで、どちらも本物の障害だった。 */
const BUSINESS_START_JST = 10
const BUSINESS_END_JST = 20

function jstNow(): { hour: number; day: number } {
  const d = new Date(Date.now() + 9 * 3600_000)
  return { hour: d.getUTCHours(), day: d.getUTCDay() }
}

async function checkInboundStall(sb: Sb, notifyTo: string): Promise<Record<string, unknown>> {
  const { hour, day } = jstNow()
  if (day === 0 || day === 6) return { checked: false, reason: 'weekend' }
  if (hour < BUSINESS_START_JST || hour >= BUSINESS_END_JST) return { checked: false, reason: 'off_hours' }

  const hours = Number(await getConfig(sb, 'inbound_stall_alert_hours')) || STALL_DEFAULT_HOURS
  const to = (await getConfig(sb, 'inbound_stall_alert_email')) || notifyTo
  if (!to) return { checked: false, reason: 'no_recipient' }

  const { data: last } = await sb
    .from('candidates')
    .select('created_at')
    .eq('data_env', 'prod')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!last?.created_at) return { checked: false, reason: 'no_candidates' }

  const silentMs = Date.now() - new Date(last.created_at).getTime()
  const silentHours = silentMs / 3600_000
  const lastAlert = await getConfig(sb, 'inbound_stall_last_alert_at')

  if (silentHours < hours) {
    // 復旧している。次の停止で即通報できるよう記録を消す
    if (lastAlert) await setConfig(sb, 'inbound_stall_last_alert_at', '')
    return { stalled: false, silentHours: Number(silentHours.toFixed(1)) }
  }

  // 通報済みで、まだ再送間隔に達していないなら黙る
  if (lastAlert && Date.now() - new Date(lastAlert).getTime() < RE_ALERT_HOURS * 3600_000) {
    return { stalled: true, silentHours: Number(silentHours.toFixed(1)), alerted: false, reason: 'throttled' }
  }

  const token = await getAccessTokenForSend(sb)
  if ('error' in token) return { stalled: true, alerted: false, reason: `token: ${token.error}` }

  const err = await sendMail(token.accessToken, to,
    `[AkiNavi] メール取り込みが ${silentHours.toFixed(1)} 時間止まっています`,
    `人材の新規登録が ${silentHours.toFixed(1)} 時間ありません（しきい値 ${hours} 時間）。\n\n` +
    `最後の登録: ${last.created_at}\n\n` +
    `よくある原因:\n` +
    `・Outlook 側が人間確認（bot判定）を出している → ブラウザで Outlook を開いて確認する\n` +
    `・Microsoft のトークンが失効した → 設定画面から再連携する\n` +
    `・受信箱に未読が無いだけ（正常）\n\n` +
    `実績として、この停止は人が手でサインインするまで復旧しません（8/18・8/28 とも）。\n` +
    `判定は平日 JST ${BUSINESS_START_JST}:00〜${BUSINESS_END_JST}:00 のみ（夜間・休日の無音は正常なため）。\n` +
    `この通知は復旧するまで ${RE_ALERT_HOURS} 時間おきに届きます。`)
  if (err) return { stalled: true, alerted: false, reason: err }

  await setConfig(sb, 'inbound_stall_last_alert_at', new Date().toISOString())
  return { stalled: true, silentHours: Number(silentHours.toFixed(1)), alerted: true, to }
}

/**
 * ストレージ容量の監視（2026-08-30 追加）。
 *
 * 実害: raw/（受信添付の控え）が掃除の不具合で 1.7GB まで膨らみ、無料枠1GBを超過。
 * 2026-08-30 にプロジェクト全体が 402 を返して停止した（Fair Use Policy）。
 * このとき実サイズは既に 204MB まで削っていたが、Supabase が見るのは
 * **請求期間の平均**（Average in period）なので、超過した数日が平均を押し上げたまま
 * 解除されず、Pro へのアップグレードでしか復旧できなかった。
 *
 * つまり「超えてから減らす」では手遅れになる。超える前に気づくための監視。
 * 実サイズが枠の一定割合を超えたら通報する。
 */
const STORAGE_ALERT_DEFAULT_PCT = 70
const STORAGE_ALERT_INTERVAL_H = 24

async function checkStorageQuota(sb: Sb, notifyTo: string): Promise<Record<string, unknown>> {
  const to = (await getConfig(sb, 'inbound_stall_alert_email')) || notifyTo
  if (!to) return { checked: false, reason: 'no_recipient' }

  // 枠は契約プランで変わるので設定で持つ（Free=1GB / Pro=100GB）
  const quota = Number(await getConfig(sb, 'storage_quota_bytes')) || 1_073_741_824
  const alertPct = Number(await getConfig(sb, 'storage_alert_pct')) || STORAGE_ALERT_DEFAULT_PCT

  const { data, error } = await sb.rpc('storage_usage')
  if (error) return { checked: false, reason: `rpc: ${error.message}` }
  const rows = (data ?? []) as Array<{ bucket: string; files: number; bytes: number }>
  const bytes = rows.reduce((s, r) => s + Number(r.bytes ?? 0), 0)
  const pct = quota > 0 ? (100 * bytes) / quota : 0
  const mb = (n: number) => (n / 1024 / 1024).toFixed(0)

  if (pct < alertPct) return { pct: Number(pct.toFixed(1)), mb: mb(bytes), alerted: false }

  // 1日1回まで
  const last = await getConfig(sb, 'storage_alert_last_at')
  if (last && Date.now() - new Date(last).getTime() < STORAGE_ALERT_INTERVAL_H * 3600_000) {
    return { pct: Number(pct.toFixed(1)), mb: mb(bytes), alerted: false, reason: 'throttled' }
  }

  const token = await getAccessTokenForSend(sb)
  if ('error' in token) return { pct: Number(pct.toFixed(1)), alerted: false, reason: `token: ${token.error}` }

  const detail = rows.map((r) => `  ${r.bucket}: ${r.files}ファイル ${mb(Number(r.bytes))}MB`).join('\n')
  const err = await sendMail(token.accessToken, to,
    `[AkiNavi] ストレージが枠の ${pct.toFixed(0)}% に達しています`,
    `ストレージ使用量: ${mb(bytes)}MB / ${mb(quota)}MB（${pct.toFixed(1)}%）\n\n${detail}\n\n` +
    `超えるとプロジェクト全体が 402 を返して停止します（2026-08-30 に実際に停止しました）。\n` +
    `判定は「請求期間の平均」なので、超えてから減らしても即座には解除されません。\n` +
    `いま減らしてください。\n\n` +
    `減らし方:\n` +
    `・app_config.raw_retention_days（受信添付の控え・既定1日）を短くする\n` +
    `・app_config.storage_retention_days（経歴書・既定7日）を短くする\n` +
    `・設定画面の「ファイル保持期間」からも変更できます\n\n` +
    `この通知は ${STORAGE_ALERT_INTERVAL_H} 時間おきです。枠は app_config.storage_quota_bytes で変えられます。`)
  if (err) return { pct: Number(pct.toFixed(1)), alerted: false, reason: err }

  await setConfig(sb, 'storage_alert_last_at', new Date().toISOString())
  return { pct: Number(pct.toFixed(1)), mb: mb(bytes), alerted: true, to }
}

async function sendMail(accessToken: string, to: string, subject: string, text: string): Promise<string | null> {
  const res = await fetch('https://graph.microsoft.com/v1.0/me/sendMail', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: 'Text', content: text },
        toRecipients: [{ emailAddress: { address: to } }],
      },
      saveToSentItems: false,
    }),
  })
  if (res.ok || res.status === 202) return null
  return `sendMail失敗(${res.status}): ${(await res.text()).slice(0, 300)}`
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const sb = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  )

  // 試し送信の指定（cron は本文なしなので常に null＝従来どおり）
  const test = await parseTestOptions(req)

  try {
    // 試し送信は notify_enabled を見ない（通知を止めている間にも形は確認したい）
    if (!test && (await getConfig(sb, 'notify_enabled')) === 'false') {
      return json(200, { ok: true, skipped: 'disabled' })
    }

    // ルール取得（テーブル未作成=マイグレーション前は静かにスキップ）
    const { data: ruleRows, error: ruleErr } = await sb
      .from('notification_rules')
      // 2026-10-01 追加の条件列も読む。ルール行は数十件しかないので列を足しても軽い。
      // ⚠ 文字列を連結して渡さないこと。supabase-js は select の**文字列リテラル**から
      //   戻り値の型を組み立てるので、連結すると GenericStringError[] に化けて deno check が落ちる
      .select('id, label, name_keyword, skill_keywords, station_keyword, notify_email, enabled, data_env, age_min, age_max, experience_years_min, skill_years_min, exclude_level_c, text_keywords, include_unknown, employment_types, commercial_flows, work_styles')
      .eq('enabled', true)
    if (ruleErr) {
      if (/notification_rules/.test(ruleErr.message)) {
        return json(200, { ok: true, skipped: 'table_missing' })
      }
      throw new Error(ruleErr.message)
    }
    const allRules = (ruleRows ?? []) as NotifyRule[]
    // 試し送信でルールを指定したときは、そのルールだけを対象にする
    const rules = test?.ruleId ? allRules.filter((r) => r.id === test.ruleId) : allRules

    // 死活監視は人材ルールと独立に毎回まわす（ルールが0件でも取り込みの停止は知りたい）。
    // 失敗しても通知本体を止めない。
    // 試し送信では回さない（メールの形を見たいだけなのに別件の警告が飛ぶのを防ぐ）。
    let stall: Record<string, unknown> = { checked: false, reason: 'test_send' }
    let storage: Record<string, unknown> = { checked: false, reason: 'test_send' }
    if (!test) {
      try {
        stall = await checkInboundStall(sb, rules[0]?.notify_email ?? '')
      } catch (e) {
        stall = { checked: false, reason: String(e).slice(0, 200) }
      }
      if (stall.alerted) console.log('[notify] 取り込み停止を通報:', JSON.stringify(stall))

      // ストレージ容量の監視も人材ルールと独立にまわす（失敗しても通知本体を止めない）
      try {
        storage = await checkStorageQuota(sb, rules[0]?.notify_email ?? '')
      } catch (e) {
        storage = { checked: false, reason: String(e).slice(0, 200) }
      }
      if (storage.alerted) console.log('[notify] ストレージ逼迫を通報:', JSON.stringify(storage))
    }

    if (rules.length === 0) return json(200, { ok: true, matched: 0, reason: 'no_rules', stall, storage })

    // チェック窓: 前回実行時刻から（上限24時間。復旧直後の大量流入で過去分を丸ごと通知しない）
    const runStartedAt = new Date().toISOString()
    const lastStr = await getConfig(sb, 'notify_last_checked_at')
    const floor = Date.now() - MAX_LOOKBACK_MS
    const last = Math.max(lastStr ? Date.parse(lastStr) || floor : floor, floor)
    // 試し送信は前回実行時刻ではなく指定日数ぶん遡る（24時間の上限も外す）。
    // ウォーターマークは進めないので、本番の窓には影響しない。
    const sinceIso = test
      ? new Date(Date.now() - test.days * 24 * 60 * 60 * 1000).toISOString()
      : new Date(last).toISOString()

    // 新着・更新された人材（email一致の再登録UPDATEも「現れた」に含める）
    //
    // ⚠ 取得は「更新の古い順」で、上限に達したらウォーターマークを**最後に見た行まで**しか
    // 進めない。以前は並び順なしの `.limit(300)` で、超過分を黙って捨てたうえで
    // ウォーターマークだけ実行時刻まで進めていたため、**あふれた人材は永久に通知されなかった**。
    // 実害: 2026-08-21 12:04 JST に保守作業で 1,234 件を一括 UPDATE した際、その窓に入った
    // 大阪ルール該当者2名（KI / I.T）が通知されずに落ちた。
    // 一括更新は普通に起きる（再マッチ・バックフィル・移行）ので、落とさず次の周回へ繰り越す。
    const envs = [...new Set(rules.map((r) => r.data_env))]
    const cands: CandidateLite[] = []
    /** この周回で実際に見終わった時刻。上限に達したらここまでしかウォーターマークを進めない */
    let processedUpTo: string | null = null
    let truncated = false
    // deno-lint-ignore no-explicit-any
    const toLite = (row: any): CandidateLite => ({
      id: String(row.id),
      name: String(row.name ?? ''),
      candidateNo: toInt(row.candidate_no),
      skills: Array.isArray(row.skills) ? (row.skills as string[]) : [],
      station: `${row.st ?? ''} ${row.pf ?? ''}`,
      data_env: String(row.data_env),
      // ── 2026-10-01 追加の条件で使う値。取れていなければ null のまま渡す ──────
      // 「取れていない＝条件を満たさない」ではないので、扱いは include_unknown に任せる
      age: toInt(row.ag),
      experienceYears: toInt(row.experience_years),
      skillYears: toNumberMap(row.sy),
      roleLevels: toStringMap(row.lv),
      employmentType: row.et == null ? null : String(row.et),
      commercialFlow: row.cf == null ? null : String(row.cf),
      workStyle: row.ws == null ? null : String(row.ws),
      // 打ち切り（_llm_stage='failed'）にも印は付く。それ以上待っても校正されないので「済み」扱い
      llmChecked: row.chk != null && String(row.chk) !== '',
      // 経歴本文はここでは引かない（重い）。text は undefined のままにしておき、
      // 他の条件を全部通った人にだけ後段で引く。matchesRule は undefined を
      // 「未取得」として扱い、本文条件をこの時点では判定しない
    })
    for (const env of envs) {
      // 試し送信は指定日数の全員を見る（2026-12-18）。以前は本番と同じ300件で打ち切り、
      // しかも新しい順なので、7日指定でも直近の300人（実測で約1日分）しか見ておらず、
      // 打ち切ったことも返していなかった。次世代SCM案件の試し送信で本命の2人
      // （KA・FM）が黙って抜けた。本番の周回は従来どおり上限＋繰り越し
      if (test) {
        const PAGE = 1000
        for (let from = 0; from < TEST_FETCH_MAX; from += PAGE) {
          const { data, error } = await sb
            .from('candidates')
            .select(CANDIDATE_COLS)
            .eq('data_env', env)
            .is('merged_into', null)
            .or(`created_at.gt.${sinceIso},updated_at.gt.${sinceIso}`)
            .order('updated_at', { ascending: false })
            .order('id', { ascending: true })
            .range(from, from + PAGE - 1)
          if (error) throw new Error(error.message)
          const rows = data ?? []
          for (const row of rows) cands.push(toLite(row))
          if (rows.length < PAGE) break
          if (from + PAGE >= TEST_FETCH_MAX) truncated = true
        }
        continue
      }
      const { data, error } = await sb
        .from('candidates')
        // ⚠ raw_profile を丸ごと引かない（2026-10-01）。1行20KBあり、実測で
        //   対象2,207行/日 × 20KB ＝ **44MB/日（月1.3GB＝Freeの5GB枠の26%）** だった。
        //   内訳は jsonRows 18MB / attachmentText 12MB / text 6MB で、**どれも通知判定に
        //   使っていない**。必要な項目だけを JSON パスで取ると 1.97MB/日 になる。
        //   経歴本文は他の条件を全部通った人にだけ後段で引く（下の fetchTexts）。
        // ⚠ 下の「待ち時間を過ぎた人」の取得と**同じ列**にすること（CANDIDATE_COLS）
        .select(CANDIDATE_COLS)
        .eq('data_env', env)
        .is('merged_into', null)
        .or(`created_at.gt.${sinceIso},updated_at.gt.${sinceIso}`)
        // 本番は「更新の古い順」（ウォーターマークを正しく進めるため）。
        // 試し送信は「直近」を見たいので新しい順にする
        .order('updated_at', { ascending: !test })
        .limit(CANDIDATE_FETCH_LIMIT)
      if (error) throw new Error(error.message)
      const rows = data ?? []
      if (rows.length >= CANDIDATE_FETCH_LIMIT) {
        truncated = true
        // 取り切れなかった。最後の行の updated_at までを「見た」とみなして次周に繰り越す
        const lastSeen = rows[rows.length - 1]?.updated_at as string | undefined
        if (lastSeen && (processedUpTo === null || lastSeen < processedUpTo)) processedUpTo = lastSeen
      }
      for (const row of rows) cands.push(toLite(row))
    }
    // 途中までしか見ていないならその時刻、全部見たなら実行開始時刻へ進める
    const nextWatermark = truncated && processedUpTo ? processedUpTo : runStartedAt
    if (truncated) {
      console.log(`[notify] 取得上限 ${CANDIDATE_FETCH_LIMIT} に到達。${nextWatermark} まで処理して次周に繰り越す`)
    }

    // ── 通知の前に AI校正を待つ（2026-12-01・notification_hold）──────────────────
    // 待たせた人は、ワーカーが校正すると updated_at が進むので自然に上の窓へ戻ってくる。
    // 校正されないまま待ち時間を過ぎた人は updated_at が動かず窓に戻らないので、
    // ここで拾い直して「AI校正未完了」として送る（取りこぼさない）。
    // 試し送信は待たない（形を見たいだけなので、待たせると何も届かない）。
    const nowMs = Date.now()
    // app_config.value は jsonb なので数値のまま返ることがある。空（未作成）なら既定
    const waitRaw: unknown = await getConfig(sb, 'notify_llm_wait_min')
    const waitCfg = waitRaw == null || waitRaw === '' ? NaN : Number(waitRaw)
    const waitMin = Number.isFinite(waitCfg) && waitCfg >= 0 ? waitCfg : NOTIFY_LLM_WAIT_DEFAULT_MIN
    let waitMs = test ? 0 : waitMin * 60_000
    const heldAt = new Map<string, number>()
    if (waitMs > 0) {
      const { data: holds, error: holdErr } = await sb.from('notification_hold').select('candidate_id, held_at')
      if (holdErr) {
        // 表が無い・読めないときは待たずに従来どおり送る（通知そのものを止めない）
        console.log('[notify] notification_hold が読めないので待たずに送る:', holdErr.message)
        waitMs = 0
      } else {
        for (const h of holds ?? []) heldAt.set(String(h.candidate_id), Date.parse(h.held_at))
        const inWindow = new Set(cands.map((c) => c.id))
        const overdue = [...heldAt].filter(([id, at]) => !inWindow.has(id) && nowMs - at >= waitMs).map(([id]) => id)
        if (overdue.length > 0) {
          const { data, error } = await sb.from('candidates').select(CANDIDATE_COLS)
            .in('id', overdue).is('merged_into', null)
          if (error) console.log('[notify] 待ち時間を過ぎた人の取得に失敗:', error.message)
          for (const row of data ?? []) cands.push(toLite(row))
        }
      }
    }

    /** 今回はじめて待たせる人 */
    const newHolds = new Set<string>()
    /** 今回も待ち続ける人（既に待っている人を含む） */
    const stillHeld = new Set<string>()
    /**
     * 待ち表を今回の判定に合わせる。消すのは「今回の窓で見て、もう待つ必要が無くなった人」だけ
     * （校正が済んだ・期限切れで送った・ルールから外れた）。送信に失敗したルールの人は残して次に回す。
     */
    const settleHolds = async (failed: Set<string>) => {
      if (test || waitMs <= 0) return
      if (newHolds.size > 0) {
        const { error } = await sb.from('notification_hold').upsert(
          [...newHolds].map((id) => ({ candidate_id: id })),
          { onConflict: 'candidate_id', ignoreDuplicates: true },
        )
        if (error) console.log('[notify] 待ち表への追加に失敗:', error.message)
      }
      const seen = new Set(cands.map((c) => c.id))
      const done = [...heldAt.keys()].filter((id) => seen.has(id) && !stillHeld.has(id) && !failed.has(id))
      if (done.length > 0) {
        const { error } = await sb.from('notification_hold').delete().in('candidate_id', done)
        if (error) console.log('[notify] 待ち表の削除に失敗:', error.message)
      }
    }

    if (cands.length === 0) {
      if (!test) await setConfig(sb, 'notify_last_checked_at', nextWatermark)
      return json(200, { ok: true, matched: 0, checked: 0, since: sinceIso, stall, storage })
    }

    // ルールごとのマッチ（通知済みは除外）
    const perRule = new Map<string, { rule: NotifyRule; hits: CandidateLite[] }>()
    for (const rule of rules) {
      let hits = cands.filter((c) => matchesRule(rule, c))
      // 本文キーワードは最後に見る。本文は1人12KBあるので、他の条件を全部通った
      // 人にだけ引く（全員ぶん引くと月1.3GB になる）
      if (hits.length > 0 && ruleNeedsText(rule)) {
        const texts = await fetchTexts(sb, hits.map((h) => h.id))
        hits = hits.filter((h) => matchesText(rule, texts.get(h.id) ?? ''))
      }
      if (hits.length === 0) continue
      // 試し送信は「送信済み」を見ない（すでに通知した人でも形を確認したい）。
      // 代わりに件数を絞る。cands は新しい順に積んであるので先頭が直近。
      if (test) {
        perRule.set(rule.id, { rule, hits: hits.slice(0, test.limit) })
        continue
      }
      const { data: logged } = await sb
        .from('notification_log')
        .select('candidate_id')
        .eq('rule_id', rule.id)
        .in('candidate_id', hits.map((h) => h.id))
      const done = new Set((logged ?? []).map((l: { candidate_id: string }) => l.candidate_id))
      const fresh = hits.filter((h) => !done.has(h.id))
      // 未校正の人は待たせる（判定は人ごとなので、どのルールでも同じ結論になる）
      const sendNow: CandidateLite[] = []
      for (const h of fresh) {
        const d = holdDecision(!!h.llmChecked, heldAt.get(h.id) ?? null, nowMs, waitMs)
        if (d === 'hold') {
          stillHeld.add(h.id)
          if (!heldAt.has(h.id)) newHolds.add(h.id)
        } else {
          sendNow.push(h)
        }
      }
      if (sendNow.length > 0) perRule.set(rule.id, { rule, hits: sendNow })
    }
    if (newHolds.size > 0 || stillHeld.size > 0) {
      console.log(`[notify] AI校正待ち: 新規${newHolds.size}人・継続${stillHeld.size - newHolds.size}人（上限${waitMs / 60_000}分）`)
    }
    if (perRule.size === 0) {
      await settleHolds(new Set())
      if (!test) await setConfig(sb, 'notify_last_checked_at', nextWatermark)
      return json(200, { ok: true, matched: 0, held: stillHeld.size, checked: cands.length, since: sinceIso, stall, storage })
    }

    // 試し送信の下見。誰が載るかだけ返して送らない
    if (test?.dryRun) {
      return json(200, {
        ok: true, dryRun: true, since: sinceIso, checked: cands.length, truncated,
        rules: [...perRule.values()].map(({ rule, hits }) => ({
          rule: rule.label || rule.id,
          to: test.to || rule.notify_email,
          count: hits.length,
          names: hits.map((h) => `${formatCandidateNo(h.candidateNo) ?? '(番号なし)'} ${h.name}`),
        })),
      })
    }

    // 送信トークン取得（Mail.Send 未同意ならここで止まる → エラーを画面から見える場所に記録）
    const token = await getAccessTokenForSend(sb)
    if ('error' in token) {
      // 試し送信の失敗は画面の「最後のエラー」を上書きしない（本番の記録を汚さない）
      if (!test) await setConfig(sb, 'notify_last_error',
        `メール送信不可: ${token.error}（設定画面からMicrosoft再連携でMail.Send権限の同意が必要な可能性）`)
      console.error('[notify] token error:', token.error)
      // 待たせる人は入れておく（ワーカーに先に校正させる）。送れなかった人の待ちは消さない
      await settleHolds(new Set([...perRule.values()].flatMap(({ hits }) => hits.map((h) => h.id))))
      // last_checked は進めない（同意後に再送させる）
      return json(200, { ok: false, matched: perRule.size, sent: 0, error: 'token' })
    }

    let sent = 0
    const errors: string[] = []
    /** 送信に失敗したルールの人。待ち表から消さずに次に回す */
    const failedIds = new Set<string>()
    // リンクの宛先。設定が空なら本番の URL（1周で1回だけ引く）
    const appBase = (await getConfig(sb, 'app_base_url')) || DEFAULT_APP_BASE_URL
    for (const { rule, hits } of perRule.values()) {
      const title = rule.label || [
        rule.name_keyword,
        rule.skill_keywords.join('+'),
        rule.station_keyword,
        // 名前を付けていないルールでも、何で絞ったかが件名で分かるようにする
        (rule.commercial_flows ?? []).filter((s) => s.trim() !== '').join('/'),
        (rule.employment_types ?? []).filter((s) => s.trim() !== '').join('/'),
        (rule.work_styles ?? []).filter((s) => s.trim() !== '').join('/'),
      ].filter(Boolean).join(' / ')
      // 「なぜ通知されたか」を先に出す（2026-09-01）。
      // 以前はスキルを先頭10件だけ並べており、24個中23番目に Java がある人が
      // 「C#でもJavaでもない人に通知が来た」と誤解される事故があった。
      // 合致したスキルを明示し、残りは件数で示す。
      const SKILL_PREVIEW = 10
      const lines = hits.map((h) => {
        const matched = matchedSkills(rule, h)
        const rest = h.skills.filter((s) => !matched.includes(s))
        const shown = rest.slice(0, SKILL_PREVIEW)
        const more = rest.length - shown.length
        // 番号は口頭・チャットでそのまま使える。リンクが押せない環境でも
        // 人材タブの「氏名 / 人材番号」欄に貼れば1件で引ける
        const no = formatCandidateNo(h.candidateNo)
        // ルールが雇用形態・商流で絞っているときは、その人の実際の値を出す（2026-10-12）。
        // 「自社正社員だけ通知」にしたのに根拠が見えないと、営業は通知を信用できない。
        // 取れていない人も既定では通知されるので、**取れていないことも書く**
        const wantsEmp = (rule.employment_types ?? []).some((s) => s.trim() !== '')
        const wantsFlow = (rule.commercial_flows ?? []).some((s) => s.trim() !== '')
        const attrs: string[] = []
        if (wantsFlow) attrs.push(flowBucket(h.commercialFlow) ?? '商流不明')
        if (wantsEmp) attrs.push((h.employmentType ?? '').trim() || '雇用形態不明')
        if ((rule.work_styles ?? []).some((s) => s.trim() !== '')) attrs.push((h.workStyle ?? '').trim() || '働き方不明')
        return [
          `・${no ? `${no} ` : ''}${h.name}${h.station.trim() ? `（${h.station.trim()}）` : ''}`
            + `${attrs.length > 0 ? ` ［${attrs.join('・')}］` : ''}`,
          `  該当: ${matched.join(', ') || '（スキル以外の条件で合致）'}`,
          `  他のスキル: ${shown.join(', ') || '－'}${more > 0 ? ` ほか${more}件` : ''}`,
          `  開く: ${candidateLink(appBase, h.id)}`,
          // 校正を待ちきれなかった人（2026-12-01）。値が誤っていることがあると分かるように書く
          ...(h.llmChecked ? [] : ['  ⚠ AI校正前の値です（スキル年数などが誤っていることがあります）']),
        ].join('\n')
      })
      const body = [
        test
          ? `【これは手動の試し送信です】通知ルール「${title}」に合致する直近${test.days}日の人材（${hits.length}名）。`
          : `通知ルール「${title}」に合致する人材が登録・更新されました（${hits.length}名）。`,
        '',
        ...lines,
        '',
        '※「開く」のリンクでその人の詳細が直接開きます。',
        '　開けないときは人材タブの「氏名 / 人材番号」欄に AK- の番号を貼ってください。',
        '　人材データは7日で自動削除されるため、古い通知のリンクは開けないことがあります。',
        '',
        '— AkiNavi HR-AI 自動通知',
      ].join('\n')
      const err = await sendMail(token.accessToken, test?.to || rule.notify_email,
        `【AkiNavi】${test ? '試し送信' : '人材通知'}: ${title}（${hits.length}名）`, body)
      if (err) {
        errors.push(`${rule.id}: ${err}`)
        for (const h of hits) failedIds.add(h.id)
        continue
      }
      sent++
      // 試し送信は「送信済み」を残さない。残すと本番の通知がこの人を飛ばしてしまう
      if (test) continue
      await sb.from('notification_log').upsert(
        hits.map((h) => ({
          rule_id: rule.id,
          candidate_id: h.id,
          candidate_name: h.name,
          sent_to: rule.notify_email,
        })),
        { onConflict: 'rule_id,candidate_id', ignoreDuplicates: true },
      )
    }

    await settleHolds(failedIds)
    // 試し送信はウォーターマークもエラー記録も動かさない（本番の通知を飛ばさない）
    if (!test) {
      await setConfig(sb, 'notify_last_checked_at', nextWatermark)
      await setConfig(sb, 'notify_last_error', errors.length > 0 ? errors.join(' | ').slice(0, 500) : '')
    }
    console.log(`[notify]${test ? ' TEST' : ''} checked=${cands.length} rules=${rules.length} sent=${sent} errors=${errors.length}`)
    return json(200, {
      ok: errors.length === 0, test: test ? { days: test.days, limit: test.limit } : undefined,
      since: sinceIso, checked: cands.length, sent, errors, stall, storage,
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[notify] FATAL:', msg)
    return json(500, { ok: false, error: msg })
  }
})
