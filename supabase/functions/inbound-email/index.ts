// Supabase Edge Function: Make.com (Outlook) → AI解析 → DB保存
// Runtime: Deno / タイムアウト: 最大150秒（Vercel Hobbyの10秒制限を回避）
// POST body (form-urlencoded or JSON):
//   type, from, subject, body
//   mode または data_env: prod | demo | dev（dev は demo と同じ。省略時は prod）
//   ?mode=demo や ?data_env=demo（Webhook URL のクエリ）も可（ボディが空のとき補完）
//   ヘッダ X-Data-Env / X-Mode も補完として利用可
//   attachment[data], attachment[mimeType], attachment[name]
//   attachmentsJson: JSON 配列文字列 [{data,mimeType,name?} | Pipedream: content_base64,content_type,name]
//   attachments: 上記と同じ配列を JSON.stringify したトップレベルキー（application/json ボディ時）
//   本文・添付とも空: HTTP 200 + skipped（Make 継続）。DB は書かない。
//   ※ 全体の壁時計は Edge の上限もあり（関連度判定・Drive取得・解析の合計。
//      プランにより概ね150〜400秒程度）
//
// 切り替え（**環境変数ではなく app_config**。デプロイ無しで変えられる）:
//   inbound_relevance_check  false で事前の無関係メール判定を止める（既定 true）
//   inbound_project_enabled  true で案件メールの解析・保存を有効にする（既定 false）
//   sender_daily_limit       1送信元あたり1日の取り込み上限（既定 200・0以下で無制限）
//   own_email_domain         自社ドメイン。送信元が一致したらスキップする
//   INBOUND_MAKE_SOFT_FAIL=true: 例外時も HTTP 200 + ok:false（Make がエラーでシナリオ停止しにくくする）

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
// Word/Excel: esm.sh の動的 import は Edge 上で ERR_MODULE_NOT_FOUND になることがあるため npm: を使用

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

interface Attachment {
  data: string
  mimeType: string
  name?: string
}

/**
 * 添付オブジェクトの配列を正規化（Pipedream 等: `content_base64` / `content_type` / `name`。
 * Make 互換: `data` / `mimeType` / `name`）
 */
function attachmentsFromParsedArray(parsed: unknown[]): Attachment[] {
  const out: Attachment[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const o = item as Record<string, unknown>
    const dataRaw = o.data ?? o.content_base64 ?? o.contentBytes
    if (typeof dataRaw !== 'string' || !dataRaw.trim()) {
      console.warn('[attach] data空のためスキップ:', { name: o.name, mimeType: o.mimeType, dataType: typeof dataRaw, dataLen: typeof dataRaw === 'string' ? dataRaw.length : 0 })
      continue
    }
    const mimeRaw = o.mimeType ?? o.content_type ?? o.contentType ?? ''
    const nameRaw = o.name
    out.push({
      data: dataRaw.trim(),
      mimeType: typeof mimeRaw === 'string' ? mimeRaw : String(mimeRaw ?? ''),
      name: nameRaw != null && String(nameRaw).trim() ? String(nameRaw) : undefined,
    })
  }
  return out
}

/** JSON 配列文字列（トップレベルが `attachments` として stringify されたもの） */
function attachmentsFromJsonArrayString(jsonStr: string): Attachment[] {
  const s = jsonStr.trim()
  if (!s.startsWith('[')) return []
  try {
    const parsed = JSON.parse(s) as unknown
    if (!Array.isArray(parsed)) return []
    return attachmentsFromParsedArray(parsed)
  } catch {
    return []
  }
}

const SUPPORTED_MIME = ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']

const WORD_MIME = [
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/vnd.ms-word.document.macroEnabled.12',                      // .docm
]
const EXCEL_MIME = [
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.ms-excel.sheet.macroEnabled.12',                        // .xlsm（マクロ有効）
  'application/vnd.ms-excel.sheet.binary.macroEnabled.12',                 // .xlsb（バイナリ）
]

/** ZIP と判定する MIME。Outlook/Graph は application/octet-stream で来ることが多いので拡張子も見る */
const ZIP_MIME = ['application/zip', 'application/x-zip-compressed', 'application/x-zip', 'multipart/x-zip']
/** ZIP から取り出す意味があるのは既存パーサ（Excel/Word/PDF）が読める形式だけ */
const ZIP_EXTRACTABLE_RE = /\.(xls[xmb]?|ods|csv|doc[xm]?|pdf)$/i
/** zip爆弾・巨大添付の防御。Edge の実行時間とメモリを守る */
const ZIP_MAX_ENTRIES = 20
const ZIP_MAX_TOTAL_BYTES = 40 * 1024 * 1024
const ZIP_MAX_ENTRY_BYTES = 15 * 1024 * 1024
/** 拡張子 → mimeType。ZIP 内のエントリは mimeType を持たないので拡張子から復元する */
const ZIP_EXT_MIME: Record<string, string> = { xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12', xlsb: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12', xls: 'application/vnd.ms-excel', ods: 'application/vnd.oasis.opendocument.spreadsheet', csv: 'text/csv', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', docm: 'application/vnd.ms-word.document.macroEnabled.12', doc: 'application/msword', pdf: 'application/pdf' }

function isZipAttachment(att: Attachment): boolean {
  return ZIP_MIME.includes(att.mimeType) || /\.zip$/i.test(att.name ?? '')
}

/** unzip 結果1エントリのうち、採否判断に必要な情報だけ */
interface ZipEntryStat { path: string; size: number }
/** 採用したエントリ（path は unzip 結果の引き当てキー） */
interface ZipPick { path: string; name: string; mimeType: string }

/**
 * ZIP内エントリの採否を決める（純関数）。展開結果のパスとサイズだけで判断するので
 * unzip 本体を動かさずにテストできる。実際の展開は expandZipAttachments が行う。
 *
 * - ディレクトリエントリと Mac/Windows が勝手に入れるゴミ（__MACOSX/.DS_Store/Thumbs.db）は捨てる
 * - Excel/Word/PDF 以外は採らない。ネスト ZIP もここで弾かれる（再帰の入口を作らない）
 * - 件数・単体サイズ・合計サイズの上限で zip 爆弾を防ぐ
 */
function planZipEntries(zipLabel: string, entries: ZipEntryStat[]): { picks: ZipPick[]; skipped: string[] } {
  const picks: ZipPick[] = []
  const skipped: string[] = []
  let total = 0

  for (const { path, size } of entries) {
    const base = path.split('/').pop() ?? ''
    if (!base || path.endsWith('/')) continue
    if (path.startsWith('__MACOSX/') || base.startsWith('.') || base === 'Thumbs.db') continue

    if (!ZIP_EXTRACTABLE_RE.test(base)) {
      skipped.push(`${zipLabel}/${base}: 未対応形式`)
      continue
    }
    if (picks.length >= ZIP_MAX_ENTRIES) { skipped.push(`${zipLabel}: エントリ数上限(${ZIP_MAX_ENTRIES})超過`); break }
    if (size > ZIP_MAX_ENTRY_BYTES) { skipped.push(`${zipLabel}/${base}: 単体サイズ上限超過`); continue }
    total += size
    if (total > ZIP_MAX_TOTAL_BYTES) { skipped.push(`${zipLabel}: 合計サイズ上限超過`); break }

    const ext = (base.match(ZIP_EXTRACTABLE_RE)?.[1] ?? '').toLowerCase()
    // ZIP 由来と分かる名前にする（resume_url やラベルにもこの名前が出る）
    picks.push({ path, name: `${zipLabel}:${base}`, mimeType: ZIP_EXT_MIME[ext] ?? 'application/octet-stream' })
  }
  if (picks.length === 0 && skipped.length > 0) skipped.push(`${zipLabel}: 展開できる Excel/Word/PDF が無かった`)
  return { picks, skipped }
}

function zipBytesToBase64(u8: Uint8Array): string {
  let s = ''
  const CHUNK = 0x8000  // 一括 apply は引数個数上限で落ちるため分割する
  for (let i = 0; i < u8.length; i += CHUNK) s += String.fromCharCode(...u8.subarray(i, i + CHUNK))
  return btoa(s)
}

function zipBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const u8 = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
  return u8
}

/**
 * ZIP添付を展開し、中の Excel/Word/PDF を通常の添付と同じ形に変換して返す。
 *
 * 営業メールはスキルシートを ZIP でまとめて送ってくることが多いが、従来は ZIP を
 * 未対応形式として丸ごと捨てていた（2026-08-10〜17 の保持期間内だけで74人分・
 * 未対応添付の91%が ZIP）。中身は既存の Excel/Word/PDF パーサでそのまま読めるため、
 * ここで「普通の添付が複数付いていた」状態に均してから既存の分類ループに渡す。
 *
 * - ZIP 自体は戻り値に含めない（展開済みなので二重計上しない）
 * - ネスト ZIP は展開しない（再帰の入口を作らない）
 * - 失敗しても本処理は止めず、理由を skipped に残す
 * - fflate はファイル名を UTF-8 前提で復号するため Windows 製（CP932）の日本語名は
 *   化けるが、拡張子は ASCII なので分類には影響しない
 */
async function expandZipAttachments(
  attachments: Attachment[],
): Promise<{ attachments: Attachment[]; notes: string[]; skipped: string[] }> {
  const out: Attachment[] = []
  const notes: string[] = []
  const skipped: string[] = []
  if (!attachments.some(isZipAttachment)) return { attachments, notes, skipped }

  const { unzipSync } = await import('npm:fflate@0.8.2') as { unzipSync: (data: Uint8Array) => Record<string, Uint8Array> }

  for (const att of attachments) {
    if (!isZipAttachment(att)) { out.push(att); continue }

    const zipLabel = att.name ?? 'archive.zip'
    let files: Record<string, Uint8Array>
    try {
      files = unzipSync(zipBase64ToBytes(att.data))
    } catch (e) {
      skipped.push(`${zipLabel}: 展開失敗 (${String(e).slice(0, 80)})`)
      console.warn(`[zip] 展開失敗: ${zipLabel}`, String(e).slice(0, 200))
      continue
    }

    const plan = planZipEntries(zipLabel, Object.entries(files).map(([path, bytes]) => ({ path, size: bytes.length })))
    for (const p of plan.picks) {
      out.push({ data: zipBytesToBase64(files[p.path]), mimeType: p.mimeType, name: p.name })
    }
    skipped.push(...plan.skipped)
    notes.push(`${zipLabel}: ${plan.picks.length}件展開`)
    console.log(`[zip] ${zipLabel}: ${plan.picks.length}件展開 / 除外${plan.skipped.length}件`)
  }
  return { attachments: out, notes, skipped }
}

function getEnv(key: string): string {
  const val = Deno.env.get(key)
  if (!val) throw new Error(`環境変数 ${key} が設定されていません`)
  return val
}

/** 人材・案件を1件も登録せずに終わったメールを ai_logs に1行残して 200 を返す。
 *
 *  これまでスキップは Edge のログにしか出ておらず、ログが失効すると
 *  「そのメールが来ていたのか」「添付が付いていたのか」を後から追えなかった。
 *  status='skipped' で success と混ぜずに残す（2026-08-16）。
 *  ログの失敗で本処理を止めないよう例外は握りつぶす。 */
async function respondSkipped(
  reason: string,
  ctx: { rid: string; type?: string; from: string; subject: string; attachments?: Attachment[]; body?: string },
  extra: Record<string, unknown> = {},
): Promise<Response> {
  const atts = ctx.attachments ?? []
  console.warn(`[SKIP_${reason}]`, { rid: ctx.rid, from: ctx.from, subject: ctx.subject, att: atts.length, ...extra })
  try {
    const supabase = createClient(getEnv('SUPABASE_URL'), getEnv('SUPABASE_SERVICE_ROLE_KEY'))
    await supabase.from('ai_logs').insert({
      type: ctx.type ?? 'unknown',
      model: 'no-ai',
      from_address: ctx.from,
      subject: ctx.subject,
      status: 'skipped',
      prompt_length: 0,
      ai_result: {
        reason,
        rid: ctx.rid,
        rawAttachmentCount: atts.length,
        attachmentNames: atts.map(a => a.name ?? '(名前なし)'),
        ...extra,
      },
      raw_body: ctx.body ? decodeHtmlEntities(ctx.body).slice(0, 3000) : null,
    })
  } catch (e) {
    console.error('[ai_logs skip insert error]', String(e).slice(0, 200))
  }
  return new Response(
    JSON.stringify({ ok: true, skipped: true, reason, ...extra }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
  )
}

/**
 * PostgreSQL の JSONB が受け取れない文字を落とす。
 *
 * 落とすのは2種類だけ:
 *   - null byte `\u0000` … JSONB が仕様として受け付けない
 *   - **孤立した**サロゲート … 対になっていない半分は正しい文字にならない
 *
 * ⚠ **対になっているサロゲートは絶対に落とさない。**
 *    以前の実装は `/[\uD800-\uDFFF]/g` で**全サロゲートを消していた**ので、
 *    U+20BB7（「つちよし」の異体字）のような基本多言語面の外の漢字や絵文字が
 *    丸ごと消えていた。氏名に使われる字なので、取り込めても別人の名前になる。
 */
const PG_JSON_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

function sanitizeForPgJson(s: string): string {
  return String(s ?? '').replace(/\u0000/g, '').replace(PG_JSON_LONE_SURROGATE_RE, '')
}

/**
 * 保存する値を**まるごと**歩いて PostgreSQL が弾く文字を落とす。
 *
 * ⚠ **項目ごとに落とす書き方にしない。** 2026-10-03 まで `sanitizeForPgJson` は
 *    本文（effectiveBody）とブロック本文の2か所にしか効いておらず、
 *    `name` / `attachmentText` / `selfPR` / `agentComment` / `skillSummary` は素通りだった。
 *    その結果 `候補者保存エラー: unsupported Unicode escape sequence` が**64件**出て、
 *    **その人材は保存されずに消えていた**（メールも7日で消えるので取り返せない）。
 *    raw_profile は項目が増え続けるので、落とす側を列挙で追いかけると必ず置いていかれる。
 *    **INSERT / UPDATE の直前で payload を1回歩く**のが唯一追従する形。
 */
function sanitizeDeepForPgJson<T>(value: T): T {
  if (typeof value === 'string') return sanitizeForPgJson(value) as unknown as T
  if (Array.isArray(value)) return value.map((v) => sanitizeDeepForPgJson(v)) as unknown as T
  // Date や null を壊さないよう、素のオブジェクトだけを歩く
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[sanitizeForPgJson(k)] = sanitizeDeepForPgJson(v)
    }
    return out as unknown as T
  }
  return value
}

/** Microsoft Graph API の from フィールド（JSON文字列の場合も）からメールアドレスを取り出す */
function parseFrom(from: string): string {
  try {
    const obj = JSON.parse(from)
    return obj?.emailAddress?.address ?? from
  } catch {
    return from
  }
}

/** メール本文中の HTML エンティティをデコードする（例: &#31292; → 稼） */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(parseInt(code, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

/** AI が返した日付を projects.start_date / end_date に渡せる YYYY-MM-DD のみ採用 */
function parseIsoDateOnly(value: unknown): string | null {
  if (value == null || typeof value !== 'string') return null
  const s = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  const t = Date.parse(`${s}T12:00:00`)
  if (Number.isNaN(t)) return null
  return s
}

function parseOptionalInt(value: unknown, min: number, max: number): number | null {
  if (value == null || value === '') return null
  const n = typeof value === 'number' ? value : parseInt(String(value).trim(), 10)
  if (!Number.isFinite(n)) return null
  const x = Math.trunc(n)
  if (x < min || x > max) return null
  return x
}

/** 月額万円など、AIが number / 数値文字列で返すフィールド向け */
function parseOptionalNumber(value: unknown): number | null {
  if (value == null || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const n = parseFloat(String(value).replace(/[,，]/g, '').trim())
  if (!Number.isFinite(n)) return null
  return n
}

function strOrNull(value: unknown): string | null {
  if (value == null) return null
  const s = String(value).trim()
  return s.length > 0 ? s : null
}

/** Make 等からの mode（prod | demo | dev）。dev は demo の別名。不正・省略は prod */
function resolveInboundDataEnv(modeRaw: unknown): 'prod' | 'demo' {
  const s = String(modeRaw ?? '').trim().toLowerCase()
  if (s === 'demo' || s === 'dev') return 'demo'
  return 'prod'
}

/** ボディに無いキーだけ URL クエリで埋める（Make が ?mode=demo を URL に付ける運用向け） */
function mergeUrlSearchParamsIntoRaw(req: Request, raw: Record<string, string>): void {
  let url: URL
  try {
    url = new URL(req.url)
  } catch {
    return
  }
  for (const [k, v] of url.searchParams.entries()) {
    const t = String(v ?? '').trim()
    if (!t) continue
    const cur = raw[k]
    if (cur == null || String(cur).trim() === '') {
      raw[k] = v
    }
  }
}

/**
 * Make が mode / data_env / 大小文字違い / URL・ヘッダで渡すケースをまとめて解決する。
 */
function pickInboundMode(raw: Record<string, string>, req: Request): unknown {
  const explicitKeys = ['mode', 'data_env', 'dataEnv']
  for (const k of explicitKeys) {
    const v = raw[k]
    if (v != null && String(v).trim() !== '') return v
  }
  for (const key of Object.keys(raw)) {
    const lower = key.toLowerCase()
    if (lower === 'mode' || lower === 'data_env') {
      const v = raw[key]
      if (v != null && String(v).trim() !== '') return v
    }
  }
  const h = req.headers.get('x-data-env') ?? req.headers.get('x-mode')
  if (h != null && String(h).trim() !== '') return h.trim()
  return undefined
}

/**
 * Make が type に空文字や未設定を渡すと raw.type ?? 'candidate' が効かず 400（不明な type）になるため正規化する。
 */
function normalizeInboundType(rawType: string | undefined): string {
  const t = String(rawType ?? '').trim().toLowerCase()
  if (t === '' || t === 'candidate' || t === 'human') return t === 'human' ? 'human' : 'candidate'
  if (t === 'project') return 'project'
  return 'candidate'
}

/** Make / Outlook 連携で本文フィールド名が揃わない場合のよくある別名 */
function pickEmailPlainBody(raw: Record<string, string>): string {
  const keys = [
    'body',
    'text',
    'plainText',
    'bodyText',
    'bodyPreview',
    'body_preview',
    'uniqueBody',
    'emailBody',
    'message',
    'content',
    'snippet',
  ]
  for (const k of keys) {
    const v = raw[k]
    if (v != null && String(v).trim().length > 0) return String(v)
  }
  return ''
}

/** Microsoft Graph のメール本文が JSON（contentType + content）で届く場合に本文だけ取り出す */
function unwrapMicrosoftGraphBody(text: string): string {
  const t = text.trim()
  if (!t.startsWith('{')) return text
  try {
    const o = JSON.parse(t) as Record<string, unknown>
    if (typeof o.content === 'string' && o.content.trim()) return o.content
    const b = o.body
    if (b && typeof b === 'object' && !Array.isArray(b)) {
      const inner = b as Record<string, unknown>
      if (typeof inner.content === 'string' && inner.content.trim()) return inner.content
    }
  } catch {
    return text
  }
  return text
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000
  let bin = ''
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)))
  }
  return btoa(bin)
}

/** AI校正ワーカーの進捗管理用キー。既存レコードを新しい内容で上書きしたとき、
 *  これらを引き継いではいけない。ワーカーは「_llm_checked_at が無い人」をキューに拾うため、
 *  印が残ると中身だけ新しくなった人が二度と校正されない
 *  （2026-08-16 フォスターネット16件。年齢が null の3人が埋まらない直接の原因）。
 *  剥がすと未校正に戻り、created_at も同時に更新されるのでキューの先頭で拾われる。 */
/** 既存 raw_profile と今回の raw_profile を合成する。
 *  今回 null/undefined の項目は既存値を残す（後続ブロックの劣化データが正しい値を潰すのを防ぐ）。
 *  ただし AI校正の進捗管理キーだけは引き継がず、未校正に戻す（LLM_BOOKKEEPING_KEYS 参照）。 */
function mergeRawProfileOnUpdate(
  existing: Record<string, unknown>,
  fresh: Record<string, unknown>,
): Record<string, unknown> {
  const LLM_BOOKKEEPING_KEYS = new Set([
    '_llm_checked_at', '_llm_stage', '_llm_applied', '_llm_attempts', '_llm_last_error', '_regex_backup',
  ])
  const merged: Record<string, unknown> = { ...fresh }
  for (const [k, v] of Object.entries(existing)) {
    if (LLM_BOOKKEEPING_KEYS.has(k)) continue
    if (merged[k] == null && v != null) merged[k] = v
  }
  for (const k of LLM_BOOKKEEPING_KEYS) delete merged[k]
  return merged
}

/** sameMailConflicts が見る属性（未取得は null/undefined） */
type DedupAttrs = { station?: unknown; prefecture?: unknown; age?: unknown; rate?: unknown }

/** 同一メール内で同名だった2ブロックが「別人」と言えるかを判定し、食い違った項目名を返す。
 *
 * 一斉配信メールは表示名がイニシャル（K.H）なので、同姓同名が同じメールに並ぶ。
 * 名前一致だけで UPDATE すると後勝ちで前の人が消える
 * （2026-08-16 フォスターネット: 18名紹介のうち K.H×2・S.Y×2 が潰れて 16件しか残らなかった）。
 * 一方で本文＋添付のように同一人物が複数ブロックに割れるケースもあるため、
 * 「両方に値があって食い違う」項目だけを別人の根拠にする（片方 null は根拠にしない）。
 * 1項目でも食い違えば別人（2026-08-16 ユーザー判断。同姓同名の別人を混ぜる害の方が大きい）。
 */
function sameMailConflicts(a: DedupAttrs, b: DedupAttrs): string[] {
  const norm = (v: unknown) => (v === '' || v === undefined ? null : v)
  const out: string[] = []
  const check = (label: string, x: unknown, y: unknown) => {
    const p = norm(x), q = norm(y)
    if (p !== null && q !== null && String(p) !== String(q)) out.push(label)
  }
  check('駅', a.station, b.station)
  check('都道府県', a.prefecture, b.prefecture)
  check('年齢', a.age, b.age)
  check('単価', a.rate, b.rate)
  return out
}

/**
 * 全角の英数字を半角に寄せるだけの正規化（氏名の突き合わせ用）。
 *
 * 名簿ブロックの氏名は `Ｋ.Ｔ` のように全角で来ることがあり、
 * `cleanDisplayName` を通した解決名（半角）と素のままでは一致しない。
 * 以前はブロック処理の中に同じ式がローカル定義されていたが、
 * **同じ規則を2か所で使いたくなった**ので上に出した（2026-10-04）。
 */
function normalizeFullWidthAZ(s: string): string {
  return String(s ?? '').replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
}

/** 重複判定で既存行から受け取る項目（単数経路は camelCase・RPC は snake_case で返す） */
type SamePersonRow = {
  id?: unknown
  subject?: unknown
  nearestStation?: unknown
  nearest_station?: unknown
  prefecture?: unknown
  age?: unknown
  experience_years?: unknown
  skills?: unknown
}

/** 重複判定で「自分側」に渡す値（未取得は null/undefined） */
type SamePersonMe = {
  subject?: string | null
  station?: unknown
  prefecture?: unknown
  age?: unknown
  experienceYears?: number | null
  skills?: readonly string[]
}

/** 重複判定の設定 */
type SamePersonOpts = {
  /** `attrs` = 属性一致（件名一致 or 2項目以上一致） / `jaccard` = スキル重なり */
  mode: 'attrs' | 'jaccard'
  /** この取り込みで既に割り当てた既存行の id。1行を2人に割り当てないための札 */
  usedIds?: ReadonlySet<string>
  /** 同一メール内に同名の別人がいたときは false（件名一致を本人の根拠にしない） */
  allowSameSubject?: boolean
  /**
   * 駅・県・年齢が**食い違う行を最初から外す**。同一メールに同名が2人以上いるときに使う。
   *
   * ⚠ 既定で有効にしてはいけない。1人メールでは「駅が更新された同じ人」が
   *   食い違いに見えるため、外すと毎回新規登録になる（重複を増やす方向）。
   */
  vetoConflicts?: boolean
  threshold?: number
}

/**
 * 行の表記ゆれ（camelCase / snake_case）を吸収して1つの形にする。
 *
 * ⚠ `scripts/sync_extractors.mjs` は**三項演算子の `: []` を型注釈として消す**ため、
 *   ここでは `? :` を使わずに書く（生成物が構文エラーになる・2026-10-04 に踏んだ）。
 */
function samePersonRowAttrs(r: SamePersonRow) {
  const skills = new Set<string>()
  if (Array.isArray(r.skills)) {
    for (const s of r.skills) skills.add(String(s).toLowerCase())
  }
  let exp: number | null = null
  if (r.experience_years != null) exp = Number(r.experience_years)
  let id = ''
  if (r.id != null) id = String(r.id)
  return {
    id,
    subject: r.subject ?? null,
    station: r.nearestStation ?? r.nearest_station ?? null,
    prefecture: r.prefecture ?? null,
    age: r.age ?? null,
    exp,
    skills,
  }
}

/**
 * 同名の既存行の中から「同じ人の行」を1つ選ぶ。選べなければ null。
 *
 * ## なぜ切り出したか（2026-10-04・同じ人が毎日増えていた）
 *
 * 同じ判定が**単数メールの経路と名簿ブロックの経路に2つ**書かれており、
 * しかも名簿側には穴があった。**同一メール内に同名が2人いると、
 * DB 側の重複判定ごと飛ばしていた**（`blockSameMailDistinct`）。
 *
 * 実害（控え実測）: JapanTechnology の日次名簿には `TY` が2人いる
 * （JR南草津駅の TY と 大阪府八尾市の TY）。2人目は毎日「DB 照会なし」で
 * INSERT され、**9日で同じ人が9行**になっていた。同型が24組・余分54行。
 *
 * 飛ばさずに済むように、**この取り込みで既に割り当てた行（`usedIds`）を除く**
 * という形に変えた。同名の別人を混ぜる害（後勝ちで前の人が消える・2026-08-16
 * フォスターネットの18名→16件）は、`usedIds` と属性の食い違いで防ぐ。
 *
 * @param mode `attrs` = 同一エージェント内の属性一致（件名一致 or 2項目以上一致）
 *             `jaccard` = スキル重なりで判定（駅・県・経験年数が食い違う行は除く）
 */
function pickSamePersonRow(
  rows: readonly SamePersonRow[],
  me: SamePersonMe,
  opts: SamePersonOpts,
): SamePersonRow | null {
  const used: ReadonlySet<string> = opts.usedIds ?? new Set()
  const threshold = opts.threshold ?? 0.4
  const mySkills = new Set<string>()
  for (const s of me.skills ?? []) mySkills.add(String(s).toLowerCase())
  const myStation = me.station ?? null
  const myPref = me.prefecture ?? null

  let bestRow: SamePersonRow | null = null
  let bestScore = -1
  for (const row of rows) {
    const r = samePersonRowAttrs(row)
    if (r.id && used.has(r.id)) continue

    // 食い違う行を外す（同名が2人以上いるメールのときだけ）。
    // **件名一致の近道より先に**置く。件名は「同じ送信元の同じメール」の証拠でしかないので、
    // 同名が2人いると**相手の行を掴む**（demo 実測: 大阪の ZQ が滋賀の ZQ の行を上書きし、
    // 滋賀の行が毎回新規登録されていた＝行が増えるだけでなく**県が書き換わる**）
    if (opts.vetoConflicts) {
      if (myStation && r.station && String(myStation) !== String(r.station)) continue
      if (myPref && r.prefecture && String(myPref) !== String(r.prefecture)) continue
      if (me.age != null && r.age != null && String(me.age) !== String(r.age)) continue
    }

    if (opts.mode === 'attrs') {
      if (opts.allowSameSubject !== false && me.subject != null && r.subject === me.subject) return row
      let hits = 0
      if (myStation && r.station && String(myStation) === String(r.station)) hits++
      if (myPref && r.prefecture && String(myPref) === String(r.prefecture)) hits++
      if (me.age != null && r.age != null && String(me.age) === String(r.age)) hits++
      if (me.experienceYears != null && r.exp != null && Math.abs(me.experienceYears - r.exp) < 2) hits++
      if (hits >= 2) return row
      continue
    }

    // jaccard: 食い違う行は別人として外す（片方 null は根拠にしない）
    if (myStation && r.station && String(myStation) !== String(r.station)) continue
    if (myPref && r.prefecture && String(myPref) !== String(r.prefecture)) continue
    if (me.experienceYears != null && r.exp != null && Math.abs(me.experienceYears - r.exp) >= 5) continue
    let inter = 0
    for (const s of mySkills) if (r.skills.has(s)) inter++
    const union = new Set([...mySkills, ...r.skills]).size
    if (union === 0) continue
    const jac = inter / union
    if (jac < threshold) continue
    // **最も重なる行を選ぶ**（先に見つかった行で確定すると、同名の別人を掴むことがある）
    if (jac > bestScore) { bestScore = jac; bestRow = row }
  }
  return bestRow
}

/** AI の skills 配列を trim・重複除去（大文字小文字無視） */
/** "27年9ヶ月" や "5" など様々な形式の経験年数を整数に変換する */
function toExperienceYears(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null
  const s = String(value)
  // 先頭の数字部分を取り出す（"27年9ヶ月" → 27、"5.5" → 5）
  const m = s.match(/^(\d+)/)
  if (!m) return null
  const years = parseInt(m[1], 10)
  // 0〜50年の範囲外は異常値（年号4桁誤マッチ・ハルシネーション等）として null に落とす
  if (years < 0 || years > 50) return null
  return years
}

/**
 * セクション見出しリストからテキストを抽出するユーティリティ。
 * 最大500文字・複数セクション発見時は \n\n で結合。見つからない場合は null。
 */
// 送信者署名の開始を示す行パターン（自己PR等の抽出をここで打ち切る）
const SIGNATURE_START_RE = /(?:^|\n)[ 　]*(?:株式会社|有限会社|合同会社|一般社団法人|一般財団法人|[\S]{2,15}株式会社)|(?:^|\n)[ 　]*(?:TEL|FAX|Tel|Fax|電話|℡)[ 　]*[：:（(]?\s*[\d(（0]|(?:^|\n)[ 　]*〒\d{3}[-ー]\d{4}|(?:^|\n)[ 　]*E[-－]?[Mm]ail\s*[：:]/m

function extractSectionsByLabels(text: string, labels: string[]): string | null {
  if (!text.trim()) return null
  const prefix = '[【◆■●▼★◎※◇☆]?'
  const suffix = '[】：: 　\n]+'
  const labelPattern = labels.map(l => `(?:${prefix}${l}${suffix})`).join('|')
  const sectionRe = new RegExp(`(?:${labelPattern})([\\s\\S]{1,600})`, 'gi')
  const found: string[] = []
  let match: RegExpExecArray | null
  while ((match = sectionRe.exec(text)) !== null) {
    let content = match[1]
    const nextLabel = new RegExp(`(?:${labelPattern})`, 'i')
    const cutIdx = content.search(nextLabel)
    if (cutIdx > 0) content = content.slice(0, cutIdx)
    const blankIdx = content.search(/\n\s*\n/)
    if (blankIdx > 0 && blankIdx < 300) content = content.slice(0, blankIdx)
    // 送信者署名の開始行で打ち切り（株式会社 / TEL / 〒 / Email 等）
    const sigIdx = content.search(SIGNATURE_START_RE)
    if (sigIdx > 0) content = content.slice(0, sigIdx)
    content = content.trim().slice(0, 500)
    if (content.length >= 5) found.push(content)
  }
  if (found.length === 0) return null
  return found.join('\n\n').slice(0, 500)
}

/** 候補者本人の自己PR（自己PR / PR / アピールポイント / 強み 等）を抽出する。
 * スプレッドシート等の添付データは対象外（誤マッチ防止）。 */
/** 自己PR に紛れ込んだ「プロフィール欄の見出し」。3つ以上並んでいたら自己PRではない */
const PROFILE_LABEL_RE =
  /【?\s*(?:氏\s*名|年\s*齢|単\s*[価金]|最寄|所\s*属|工\s*程|開発言語|稼\s*働|日本語|IT経験|実務経験|スキル)\s*】?\s*[:：]?/g

/**
 * 自己PR として保存してよい文章か整える。
 *
 * 実測（2026-09-21・ローカル控えで自己PRを持つ368人）:
 *   本来の自己PR              289人 (78.5%) 中央値189字
 *   プロフィール欄の丸写し      30人 (8.2%)  ← 自己PRではない
 *   URLが混ざっている           49人 (13.3%) ← スキルシートのリンク等
 *
 * 丸写しの例:
 *   「【氏 名】楊F(ヨウ) 【年 齢】40歳（男） 中国籍 【日本語】一級流暢 【経 験】17年
 *     【単 金】65万円 【工 程】基本設計、詳細設計、製造…」
 *   これは本文そのもので、氏名も年齢も単価も既に構造化された列に入っている。
 *   画面に二重で出るうえ長いだけなので捨てる。
 */
function sanitizeSelfPR(text: string | null): string | null {
  if (!text) return null
  // URL は自己PRの中身ではない（スキルシートへのリンクが本文ごと拾われる）
  let s = text.replace(/https?:\/\/\S+/g, '').replace(/[ \t　]{2,}/g, ' ').trim()
  // 区切り線だけの行を落とす
  s = s.replace(/^[-―ー─=＝_]{3,}$/gm, '').replace(/\n{3,}/g, '\n\n').trim()
  if (!s) return null
  // プロフィール欄の見出しが3つ以上 → 本文の丸写しなので自己PRとして扱わない
  const labels = (s.match(PROFILE_LABEL_RE) ?? []).length
  if (labels >= 3) return null
  // 整えた結果が短すぎるものは情報がない
  return s.length >= 10 ? s : null
}

function extractSelfPR(body: string, _attachText: string): string | null {
  // 'PR' 単体は短すぎてURL中・一般テキスト（PR会社等）に誤マッチするため除外
  // body は生HTML由来で &#26684; 等の数値文字参照が残ることがあるためデコードしてから抽出
  // （実害: エージェントコメントの「性格」が「性&#26684;」で保存された・2026-08-08）
  return sanitizeSelfPR(extractSectionsByLabels(decodeHtmlEntities(body), [
    '自己PR', 'アピールポイント', '特徴・強み', '強み', '紹介文', '本人PR',
  ]))
}

/** エージェントコメント（担当者所感・推薦コメント・人物評等）を抽出する。
 * スプレッドシート等の添付データは対象外（誤マッチ防止）。
 * 「備考」はメール内での用途が曖昧（候補者自身のメモにも使われる）ため除外。 */
function extractAgentComment(body: string, _attachText: string): string | null {
  // selfPR と同様、数値文字参照をデコードしてから抽出（「性&#26684;」対策）
  return extractSectionsByLabels(decodeHtmlEntities(body), [
    '弊社コメント', 'エージェントコメント', '担当者コメント', 'コーディネーターコメント',
    '営業コメント', '推薦コメント', '所感', '推薦理由', '特記事項',
    '人物像', '人物', '所見', '印象', '弊社担当者から一言',
    // 【紹　介】形式（全角スペース区切り、ドリームビジョン等）
    '紹　介', '紹介',
  ])
}

/** 自社名（受信側）として登録されてしまうことを防ぐ会社名リスト */
const OWN_COMPANY_NAMES = ['株式会社ボイス', 'i-voice', 'アキナビ', 'akinavi', '株式会社アキナビ']

// ── 法人格（会社等の種別）網羅表 ─────────────────────────────────────────
// 会社名抽出は必ずこの表を「正」として使う（前株・後株・全角半角括弧の略記・㈱・英語表記まで網羅）。
// 二度と会社名でバグらせないため、抽出・判定のすべてをこの定数経由に統一する。
const CORP_PREFIX_FORMS = [
  '株式会社', '有限会社', '合同会社', '合資会社', '合名会社',
  '一般社団法人', '一般財団法人', '公益社団法人', '公益財団法人',
  '社会福祉法人', '医療法人社団', '医療法人財団', '医療法人', '学校法人',
  '宗教法人', '独立行政法人', '国立大学法人', '公立大学法人',
  '特定非営利活動法人', 'ＮＰＯ法人', 'NPO法人',
] // 前株（法人格が名前の前）
const CORP_ABBR_FORMS = ['㈱', '㈲', '㈾', '（株）', '(株)', '（有）', '(有)', '（同）', '(同)', '（資）', '(資)', '（名）', '(名)']
const CORP_SUFFIX_JP_FORMS = ['株式会社', '有限会社', '合同会社', '合資会社', '合名会社'] // 後株（名前の後）
const reEscCorp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** 前に来る法人格（前株＋略記）の選択肢ソース */
const CORP_PREFIX_SRC = [...CORP_PREFIX_FORMS, ...CORP_ABBR_FORMS].map(reEscCorp).join('|')
/** 後ろに来る法人格（後株＋略記）の選択肢ソース */
const CORP_SUFFIX_SRC = [...CORP_SUFFIX_JP_FORMS, ...CORP_ABBR_FORMS].map(reEscCorp).join('|')
/** 全法人格（日本語）— 判定・除去用 */
const ANY_CORP_SRC = [...new Set([...CORP_PREFIX_FORMS, ...CORP_ABBR_FORMS, ...CORP_SUFFIX_JP_FORMS])].map(reEscCorp).join('|')
/** 英語の法人格（名前の後ろ。Co.,Ltd. / Inc. / Corp. / LLC / K.K. 等） */
// 長い表記を先に（Corporation を Corp より先に等、途中で切れないよう並べる）
const CORP_SUFFIX_EN_SRC = '(?:Corporation|Incorporated|Company|Holdings|Co\\.?\\s*,?\\s*Ltd\\.?|Co\\.?\\s*,?\\s*Inc\\.?|Pte\\.?\\s*Ltd\\.?|L\\.?L\\.?C\\.?|GmbH|Ltd\\.?|Inc\\.?|Corp\\.?|K\\.?K\\.?|G\\.?K\\.?|LLP|PLC|Co\\.?)'

/**
 * マッチ位置が括弧の内側かを判定する（同一行内で開き括弧の対応を数える）。
 *
 * 署名の社名には注記が括弧で続くことがある:
 *   「株式会社ai・more(株式会社CyTechから社名変更になります。)」
 * 最後のマッチを採る仕様のため、括弧内の旧社名を所属会社として拾ってしまう実害があった
 * （2026-08-18。「株式会社CyTechから社名変更になります」が会社名として登録された）。
 * 「（株）◯◯」のような法人格の略記は括弧が直ちに閉じるため、対応を数えれば誤検知しない。
 */
export function isInsideParens(text: string, matchIndex: number): boolean {
  const lineStart = text.lastIndexOf('\n', matchIndex - 1) + 1
  let depth = 0
  for (let i = lineStart; i < matchIndex; i++) {
    const ch = text[i]
    if (ch === '(' || ch === '（') depth++
    else if (ch === ')' || ch === '）') depth = Math.max(0, depth - 1)
  }
  return depth > 0
}

// ── 会社名の検閲（2026-08-29 追加） ──────────────────────────────────────────
// 会社名の抽出経路は5つ（前株・後株・英字社名・本文冒頭の「〜の〜担当です」・件名の【】）
// あり、それぞれが営業文の断片を拾っていた。経路ごとに直すと漏れるので、国籍と同じく
// 「返す直前に1か所で検閲する」方式にする。
// 実測（2026-08-29・直近7日）で 72人ぶんが下記のいずれかだった。

/** 文の断片。「医療法人Sクリニックにてスタッフマネージャー兼事務担当として」（25人） */
const COMPANY_NG_SENTENCE = /(にて|として|ました|ています|いたします|お願い|参画し|勤務し|在籍し|従事し)/
/** 人数表現。「PM・PMO・コンサル7名」「インフラ5名」「その他5名」（27人） */
const COMPANY_NG_HEADCOUNT = /\d+\s*名$|^その他/
/** 個人属性。「31歳女性」「27歳男性」（5人） */
const COMPANY_NG_PERSON = /^\d{1,2}\s*歳/
/** 日付。「10月」 */
const COMPANY_NG_DATE = /^\d{1,2}\s*月$/
/**
 * 宛名・敬称（2026-10-03 追加）。
 *
 * 人材メールは冒頭で**こちら**を呼ぶ（「ご担当者様」「お取引先 ご担当者各位」）。
 * これが社名として登録されていた（`ses.cre-co.jp` に「ご担当者」で9人ぶら下がっていた）。
 *
 * ⚠ COMPANY_NG_GENERIC は `担当` を**完全一致でしか**見ないので「ご担当者」が素通りした。
 */
const COMPANY_NG_SALUTATION =
  /^(?:お取引先[\s　]*)?(?:ご|御)?(?:担当|担当者|ご担当|関係者|取引先|各位|御中|皆様|諸氏)(?:様|殿|各位|さま)?$/
/**
 * 売り込み文句・メールの種別（2026-10-03 追加）。
 *
 * 件名の `【】` には社名ではなく**商品説明**が入ることがある。
 * COMPANY_NG_ROLE_ONLY は役割語の**完全一致の列**しか見ないので、
 * 「即戦力」「ご案内」のような修飾が付くと素通りした。ここは**語を含むか**で見る。
 *
 * 実例（2026-10-03・prod の agent_companies 268社を監査して発見）:
 *   「即戦力AIコンサル/PM」 … 件名 `【即戦力AIコンサル/PM】…`（extrapeach.jp）。
 *                              同じ送信元の 9/20 の人材では署名から「Peach株式会社」が
 *                              取れており、**署名を拾えたかどうかで結果が割れていた**
 *   「要因配信」            … staff.dream-v.co.jp に7人
 *   「IPS技術者のご案内」   … ips-j.co.jp
 *
 * ⚠ **法人格が無いときだけ**当てる。「株式会社案件ナビ」のような実在社名を消さないため。
 */
const COMPANY_NG_PITCH =
  /(即戦力|急募|おすすめ|優秀|ベテラン|経験者|実績あり|対応可能|歓迎|募集|稼働可能|参画可能|単価|案件|ご紹介|ご提案|推進|一気通貫|強み|配信|お知らせ|ご案内|新着|本日|週次|日次|定期便|まとめ|要員情報|人材情報|要員一覧|人材一覧)/
/** 役割・職種だけ。「QA/テスター」（9人）。法人格があれば社名の一部とみなして通す */
const COMPANY_NG_ROLE_ONLY =
  /^(QA|PM|PMO|PL|TL|SE|PG|BSE|インフラ|テスター|テスト|コンサル|コンサルタント|フリーランス|エンジニア|開発|運用|保守|営業|事務|ヘルプデスク|キッティング)(?:[\s　\/・、,＋+&]+(?:QA|PM|PMO|PL|TL|SE|PG|BSE|インフラ|テスター|テスト|コンサル|コンサルタント|フリーランス|エンジニア|開発|運用|保守|営業|事務|ヘルプデスク|キッティング))*$/
/** 一般語だけ。「ご依頼」「フリーランス」 */
const COMPANY_NG_GENERIC =
  /^(ご?依頼|ご?紹介|人材|要員|案件|不明|担当|営業|弊社|当社|自社|御社|貴社|プロパ|正社員|個人|直請|元請|企業|中小企業|大企業|法人|会社|組合)$/
/** ランダムな英数字列。「dYCOy6foGK」（識別子や短縮URLの断片） */
const COMPANY_NG_RANDOM = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9]{8,}$/
/** 法人格を含むか（含む場合は役割語・一般語の判定を通す） */
const COMPANY_HAS_CORP = /(株式会社|有限会社|合同会社|一般社団法人|医療法人|\(株\)|（株）|㈱|Inc\.?|Corp\.?|LLC|Ltd\.?|Co\.,?\s*Ltd)/
/** 法人格だけを外して識別名を取り出す（「株式会社営業部」→「営業部」） */
const COMPANY_CORP_STRIP =
  /^(?:株式会社|有限会社|合同会社|合資会社|一般社団法人|一般財団法人|医療法人|\(株\)|（株）|㈱)[\s　]*|[\s　]*(?:株式会社|有限会社|合同会社|合資会社|\(株\)|（株）|㈱)$/g
/**
 * 法人格を外すと部署名しか残らない。「株式会社営業部」（mts-soft.co.jp）
 * 「株式会社西日本営業部」（alten.com）が実際に登録されていた。
 * 署名の「株式会社◯◯ 西日本営業部」から社名部分だけ落ちた形。
 */
const COMPANY_NG_DEPT_ONLY =
  /^(?:東日本|西日本|関東|関西|東京|大阪|名古屋|福岡|札幌|北海道|九州|中部|東北|中国|四国)?(?:営業|技術|開発|人事|総務|経理|管理|事業|企画|システム|情報|製造|品質|採用)?(?:本部|支社|支店|事業部|部|課|室|係|グループ|チーム|センター)$/
/** 法人格を外すと数字・記号しか残らない。「6819_株式会社」（ait.co.jp）が実際に登録されていた */
const COMPANY_NG_NO_IDENT = /^[0-9０-９_＿\-‐－–—\s　.．,，]*$/

// ── 無関係メールの判定（2026-10-03 追加） ───────────────────────────────────
//
// ⚠ ファイル先頭のコメントは長らく `INBOUND_RELEVANCE_CHECK: false で事前の無関係
//    メール判定を無効化（既定は true）` と書いていたが、**その実装は存在しなかった**。
//    スキップ判定は MAILER_DAEMON / OWN_DOMAIN / BODY_TOO_SHORT / EMPTY / DUPLICATE /
//    SENDER_DAILY_LIMIT / NO_PERSON_FOUND / PROJECT_DISABLED の8つだけで、
//    迷惑メール判定は1つも無かった。
//
// そのため国税庁を騙るフィッシングや Amazon 偽装、広告メールが人材として登録されていた。
// 控え実測（prod 8,222件）:
//   人材語が1つも無い              20件（0.24%）
//     うち氏名も取れていない        19件 ← 全部フィッシング・広告・アンケート
//     うち氏名が取れた               1件 ← 取引先調査メール。これも人材ではない
// つまり**正当な人材メールの巻き込みはゼロ**だった。

/**
 * ゼロ幅文字。フィッシングメールが**1文字おきに挟んでフィルタを回避する**。
 * 実例: `還﻿付‍金` `国﻿税⁠庁‍`（U+200B〜U+200F / U+2060〜U+2064 / U+FEFF 等）。
 * 見た目は同じでも正規表現は一致しないので、判定の前に必ず落とす。
 */
const ZERO_WIDTH_RE = /[​-‏‪-‮⁠-⁤﻿᠎]/g

/**
 * 人材・案件メールであることの証拠。**1つでもあれば通す**（弾く側を極力狭くする）。
 * ここを削ると正当な人材メールを捨てることになるので、足すのは自由だが消すのは慎重に。
 */
const MAIL_HR_SIGNAL_RE =
  /(氏名|名前|イニシャル|年齢|歳|最寄|単価|スキル|稼働|経験年数|経験\d|所属|フリーランス|技術者|要員|人材|経歴|商流|面談|参画|常駐|リモート|案件|設計|開発|プログラ|エンジニア|資格|言語|FW|DB|インフラ|サーバ|クラウド)/

/** ゼロ幅文字を落とす。判定にも抽出にも効かせる（不可視文字は解析を壊すだけで意味を持たない） */
function stripZeroWidth(s: string): string {
  return String(s ?? '').replace(ZERO_WIDTH_RE, '')
}

/**
 * 自社（own_email_domain）が送ったメールの引用より下を切る（#187・2026-11-25）。
 *
 * こちらが送った案件紹介・見送り連絡への**返信**が人材メールとして取り込まれ、
 * 引用された**こちらの案件文（COBOL・DB2・勤務地…）が人材の本文として**扱われていた。
 * ローカル控えの全期間（9月〜）で10件。うち「氏名=不明」「C9」など人ではない行もあった。
 * 既存の引用除去は Outlook の区切り線・「From:」（200文字より後）しか見ておらず、
 * Gmail の「2026年11月11日(水) 14:09 <ikumi@i-voice.co.jp>:」を素通りしていた。
 *
 * **切るのは自社アドレスが入った引用だけ**。返信の上に書かれた取引先の文
 * （「以下の人材いかがでしょうか」＋紹介文）は残す。実際に「Re: 案件のご相談（株式会社ボイス）」
 * への返信で新しい人を提案してきた行がある（11-24）。他社どうしの引用は今まで通り触らない。
 * 上に何も残らない（先頭が引用）なら切らない＝今までと同じ挙動にする。
 */
function cutOwnDomainQuote(body: string, ownDomain: string | null): string {
  const dom = String(ownDomain ?? '').trim().toLowerCase()
  if (!dom || !body) return body
  const d = dom.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const heads = [
    // Gmail（日本語）: 「2026年11月11日(水) 14:09 <ikumi@i-voice.co.jp>:」。名前の後で折り返すことがある
    new RegExp(`^[ \\t>]*\\d{4}年\\d{1,2}月\\d{1,2}日[^\\n]{0,80}(?:\\r?\\n[^\\n]{0,80})?<[^<>\\s]+@${d}>\\s*:?[ \\t\\r]*$`, 'mi'),
    // Gmail（英語）: 「On Wed, Nov 11, 2026 at 2:09 PM Name <x@i-voice.co.jp> wrote:」
    new RegExp(`^[ \\t>]*On [^\\n]{0,160}@${d}(?![\\w.-])>?[^\\n]{0,40}wrote:[ \\t\\r]*$`, 'mi'),
    // Outlook / Thunderbird: 「From: 阿部 <x@i-voice.co.jp>」「差出人: …@i-voice.co.jp」「送信者：…」
    new RegExp(`^[ \\t>]*(?:From|差出人|送信者|送信元)\\s*[:：][^\\n]*@${d}(?![\\w.-])`, 'mi'),
  ]
  let cut = -1
  for (const re of heads) {
    const m = body.search(re)
    if (m > 0 && (cut < 0 || m < cut)) cut = m
  }
  // 「> 」で引用された塊（連続した > 行）の中に自社アドレスがある（ヘッダが消えて署名だけ残る形）。
  // 塊ごとに見るので、手前にある他社の引用は切らない
  const blockRe = /(?:^[ \t]*>[^\n]*(?:\n|$))+/gm
  for (let m = blockRe.exec(body); m; m = blockRe.exec(body)) {
    if (m.index > 0 && m[0].toLowerCase().includes('@' + dom)) {
      if (cut < 0 || m.index < cut) cut = m.index
      break
    }
    if (m[0].length === 0) blockRe.lastIndex++
  }
  if (cut <= 0) return body
  const head = body.slice(0, cut).trim()
  return head ? head : body
}

/**
 * 人材メールとして扱う価値が無いか。無関係なら理由、そうでなければ null。
 *
 * **判定は「人材語が1つも無い」だけ**にしてある。フィッシング語の一覧で弾く方式は、
 * 相手が文面を変えるたびに漏れる（しかもゼロ幅文字で回避される）。
 * 「人材メールなら必ず何かしら人材語が出る」という性質の方が安定している。
 *
 * ⚠ 添付がある場合は判定しない。本文が空で経歴書だけ付いたメールが実在するため。
 */
function irrelevantMailReason(subject: string, body: string, hasAttachment: boolean): string | null {
  if (hasAttachment) return null
  const text = stripZeroWidth(`${subject ?? ''}\n${body ?? ''}`)
  if (!text.trim()) return null          // 空は EMPTY_BODY_AND_ATTACHMENTS の担当
  if (MAIL_HR_SIGNAL_RE.test(text)) return null
  return 'NO_HR_SIGNAL'
}

/** 会社名として妥当か。ダメなら null にして「不明」として扱う（誤った社名より無しが安全） */
function isPlausibleCompanyName(name: string): boolean {
  const s = name.trim()
  if (s.length < 2 || s.length > 40) return false
  // 文の断片・人数・個人属性・日付・ランダム文字列は、法人格があっても社名ではない
  if (COMPANY_NG_SENTENCE.test(s)) return false
  if (COMPANY_NG_HEADCOUNT.test(s)) return false
  if (COMPANY_NG_PERSON.test(s)) return false
  if (COMPANY_NG_DATE.test(s)) return false
  if (COMPANY_NG_RANDOM.test(s)) return false
  // 宛名・敬称は法人格の有無に関係なく社名ではない（「ご担当者」・2026-10-03）
  if (COMPANY_NG_SALUTATION.test(s)) return false
  // 売り込み文句は**法人格が無いときだけ**弾く（「株式会社案件ナビ」を消さないため）
  if (!COMPANY_HAS_CORP.test(s) && COMPANY_NG_PITCH.test(s)) return false
  // 法人格が付いていても、それを外した識別名が部署名・役割語・一般語・数字だけなら
  // 社名ではない。法人格の有無を通行証にしていたため「株式会社営業部」「6819_株式会社」
  // が素通りしていた（2026-09-12・派遣会社管理の一覧で発覚）
  const core = s.replace(COMPANY_CORP_STRIP, '').trim()
  const target = COMPANY_HAS_CORP.test(s) ? core : s
  if (COMPANY_HAS_CORP.test(s) && COMPANY_NG_DEPT_ONLY.test(core)) return false
  if (COMPANY_HAS_CORP.test(s) && COMPANY_NG_NO_IDENT.test(core)) return false
  if (COMPANY_NG_ROLE_ONLY.test(target)) return false
  if (COMPANY_NG_GENERIC.test(target)) return false
  return true
}

/** 自社ドメイン。派遣・紹介会社の一覧には載せない */
const AGENT_OWN_DOMAIN = 'i-voice.co.jp'
/** 会社のドメインではない送信元（フリーメール・デモ用） */
const AGENT_NG_DOMAIN = /(^|\.)(gmail|yahoo|outlook|hotmail|icloud|demo\.invalid)(\.|$)/

/**
 * この送信元を「派遣・紹介会社」として登録してよいか。
 *
 * 会社名も許可番号も取れない送信元を登録しない。理由は2つ:
 *   ・verify-agent-license は社名で引くので、名前が無い行は**永久に未確認のまま**
 *   ・画面には「（会社名不明）」として並ぶだけで、免許確認の役に立たない
 * 実測（2026-09-12）: 321社のうち53社が会社名なしで、その中身は迷惑メールの
 * 送信ドメイン（arm.liangjiusheng.com 等）・通知メール・test.local / example.com だった。
 * 人材が purge されても会社の行だけは残り続けるので、入口で止めないと溜まる一方になる。
 *
 * 後のメールで署名が取れれば、そのとき upsert されて載る。取りこぼしにはならない。
 */
function shouldRegisterAgentCompany(
  emailDomain: string | null,
  companyName: string | null,
  licenseNumber: string | null | undefined,
): boolean {
  if (!emailDomain) return false
  if (emailDomain === AGENT_OWN_DOMAIN) return false
  if (AGENT_NG_DOMAIN.test(emailDomain)) return false
  return Boolean(companyName || licenseNumber)
}

/**
 * すでに妥当な社名が登録されているドメインでは、**登録済みの名前を正とする**（2026-10-03）。
 *
 * ## なぜ要るか
 *
 * 社名の抽出は署名が `bodyText.slice(-2000)` に入っているかどうかで結果が変わる。
 * 実測（extrapeach.jp）: 同じ送信元・同じ件名なのに
 *   9/20 の人材 … 署名が取れて「Peach株式会社」
 *   9/24 の人材 … 署名が押し出され件名の【】に落ちて「即戦力AIコンサル/PM」
 * 後から来たメールが**正しい名前を壊していく**。
 *
 * 検閲（isPlausibleCompanyName）はブロックリストなので必ず漏れる。
 * それより「ドメインは主キーで、一度まともな名前が確定したら動かさない」方が強い。
 *
 * @returns known … 登録済みの妥当な社名（無ければ null）
 *          write … agent_companies に書くべき名前（上書きしないなら null）
 */
async function resolveAgentCompanyName(
  supabase: { from: (t: string) => any },
  domain: string | null,
  guessed: string | null,
): Promise<{ known: string | null; write: string | null }> {
  if (!domain) return { known: null, write: guessed }
  try {
    const { data } = await supabase.from('agent_companies')
      .select('company_name').eq('domain', domain).maybeSingle()
    const existing = typeof data?.company_name === 'string' ? data.company_name.trim() : ''
    if (existing && isPlausibleCompanyName(existing)) {
      // 既に妥当な名前がある → 推測で上書きしない
      return { known: existing, write: null }
    }
    return { known: null, write: guessed }
  } catch {
    // 読めなくても取り込みは止めない。従来どおり推測を使う
    return { known: null, write: guessed }
  }
}

// ゼロ幅文字は上の ZERO_WIDTH_RE（フィッシング対策と共用）を使う。
// ⚠ ここに2つ目の const を置いて**本番の取り込みを起動不能にした**（2026-12-02）

function sanitizeFromCompany(value: string | null | undefined): string | null {
  if (!value) return null
  // ゼロ幅文字（HTMLメールの装飾由来）。目に見えないまま社名に混ざり、
  // 検索も突合も一致しなくなる（prod 実害:「‍お​届」が社名として登録されていた）
  let trimmed = value.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim()
  // 行頭の記号・箇条書き・罫線（「ーPlayGram株式会社」「・NG：株式会社◯◯」
  // 「━━アエスト株式会社」）を落とす
  trimmed = trimmed.replace(/^[・･\-‐−ー–—━─―＝=■□●○◆◇▼▲★☆*＊#＃:：、。\s　]+/, '')
  // 末尾の罫線（「株式会社WizTech━━━━━━━━━┓」実害）。
  // 長音「ー」とハイフンは社名の一部になりうる（「株式会社スカイツリー」）ので外さない
  trimmed = trimmed.replace(/[━─―＝=■□●○◆◇▼▲★☆＊#＃┓┏┛┗│┃｜|\s　]+$/, '')
  // 末尾の敬称（「株式会社エクスプラザ様」）を落とす。宛先判定をすり抜けて
  // 社名の一部として取り込まれることがある
  trimmed = trimmed.replace(/(?:様|御中|ご担当(?:者様)?)\s*$/, '').trim()
  // 自社名・空文字は null に落とす
  if (!trimmed) return null
  for (const own of OWN_COMPANY_NAMES) {
    if (trimmed.toLowerCase().includes(own.toLowerCase())) return null
  }
  // 法人格の後ろに続く部署名・担当者名を除去
  // 例: 「株式会社GFDの本田でございます。」→「株式会社GFD」
  //     「株式会社GFDビジネス推進本部の佐藤です。」→「株式会社GFDビジネス推進本部」
  // 「の」なし・漢字姓+丁寧表現: 「株式会社イチアール小島でございます」→「株式会社イチアール」
  // ※ 法人格+会社名(2文字以上)の後に1〜4文字の漢字姓+丁寧表現が続くパターン
  {
    // 「で御座います」（漢字表記）も対象（実害: 「株式会社JQIT営業部で御座います」が
    // 挨拶文からそのまま from_company に入った）
    const politePersonM = trimmed.match(new RegExp(`^((?:${CORP_PREFIX_SRC}).{2,}?)[一-龯々]{1,4}(?:で(?:ございます|御座います|ご座います)|です|と申します|でした)`))
    if (politePersonM) trimmed = politePersonM[1]
  }
  // 「の〇〇でございます」「の〇〇です」等が残っていれば除去（の付きのフォールバック）
  trimmed = trimmed.replace(/の[^\s　]{1,15}(?:で(?:ございます|御座います|ご座います)|です|と申します|でした).*$/, '')
  // 法人格の直後がいきなり短い漢字姓＋強い丁寧表現 = 会社名が無く送信者の自己紹介を拾っている
  //（例:「株式会社小川でございます」= 小川さんの挨拶。実会社名が無いので null。1-r.co.jp 実害）。
  // でございます/と申します/でした は個人の自己紹介専用表現でカタカナ社名等には付かないため安全。
  if (new RegExp(`^(?:${CORP_PREFIX_SRC})[一-龯々]{1,3}(?:で(?:ございます|御座います|ご座います)|と申します|でした)`).test(trimmed)) return null
  // 社名の直後にそのまま丁寧表現が続くケース（間に漢字姓も「の」も挟まない形）。
  // 上の2つは「漢字姓＋丁寧表現」「の＋名前＋丁寧表現」しか見ておらず、英字・カタカナ社名の
  // 「株式会社Flexibilityです。」がそのまま社名として登録されていた（2026-08-21 実害・prod 4件）。
  // 丁寧表現で終わる社名は実在しないため、法人格が残る限りは無条件に落として良い。
  {
    const politeTailM = trimmed.match(/^(.+?)(?:で(?:ございます|御座います|ご座います)|です|でした|と申します|となります|になります)[。．.、，]?$/)
    if (politeTailM && politeTailM[1].trim().length >= 2) trimmed = politeTailM[1].trim()
  }
  // 前株パターン: 法人格 + 会社名（英語2単語名「Knowledge Technologies」にも対応）
  // ただし「株式会社ヘルスベイシス https://...」のように直後にURLが続く場合、
  // urlの先頭語（https等）を会社名の一部として誤って取り込まないよう除外する
  const preM = trimmed.match(new RegExp(`^((?:${CORP_PREFIX_SRC})[^\\sの　\\n、。！（）【】「」]{2,30}(?:[ \\t]+(?!https?:)[A-Za-z][A-Za-z \\t&.]{0,20})?)`))
  if (preM) { trimmed = preM[1].trim(); }
  // 後株パターン: 会社名 + 法人格 (日本語＋略記。以降を除去)
  const postM = trimmed.match(new RegExp(`^([^\\sの　\\n、。！（）【】「」]{2,20}(?:${CORP_SUFFIX_SRC}))`))
  if (postM) { trimmed = postM[1]; }
  // 後株パターン(英語): XXX Co., Ltd. / XXX Inc. 等はその範囲までを会社名として保持
  const postEnM = trimmed.match(new RegExp(`^([A-Za-z][A-Za-z0-9&.\\- ]{1,40}?[ \\t]*,?[ \\t]*${CORP_SUFFIX_EN_SRC})(?![A-Za-z])`))
  if (postEnM) { trimmed = postEnM[1].trim(); }
  // 法人格のみ（識別名なし）は無効 — 例: 「株式会社の小川です」→「株式会社」→ null
  if (new RegExp(`^(?:${ANY_CORP_SRC})$`).test(trimmed)) return null
  // 役職・肩書き略称がそのまま会社名になっているケースは無効
  // 例: 「株式会社CTO」「株式会社CEO」— スキルシートの役職行が誤マッチした場合
  if (new RegExp(`^(?:${CORP_PREFIX_SRC})(?:CTO|CEO|COO|CFO|CMO|CXO|VP|SVP|EVP|PO|PM|PL|SE|SRE|TL)$`).test(trimmed)) return null
  // 対応する開き括弧のない閉じ括弧の残骸を除去（「株式会社ハイウェル)」実害）
  if (/[)）]$/.test(trimmed) && !/[（(]/.test(trimmed)) trimmed = trimmed.replace(/[)）]+$/, '').trim()
  // 文字（英字・かな・漢字）を1つも含まない値は社名ではない（「1～2」実害）
  if (!/[A-Za-zＡ-Ｚａ-ｚぁ-んァ-ヶ一-龯]/.test(trimmed)) return null
  return trimmed || null
}

/**
 * 雇用形態・所属を「商流位置」と「雇用形態」の2次元に分離して抽出する。
 * 単一候補パス・マルチ候補パス共通で使用。
 * 対応ラベル: 雇用形態 / 就業形態 / 立場 / 所属 / 属性 / 契約形態 / 【 所 属 】等
 *
 * 返り値:
 *   commercialFlow: 商流位置。'自社' | '1社先' | '2社先' | ... | null(不明)
 *     → 「うちの会社からの紹介で客先常駐できるか」の判断用（自社=直接可・N社先=N社挟む）
 *   employmentType: 雇用形態。'正社員' | 'フリーランス' | '契約社員' | '派遣社員' | '業務委託' | null
 *     → SESは「どこかの正社員が客先常駐する働き方」なので該当商流の正社員に開く（案B）
 *
 * 「1社先正社員」のように商流と形態が複合した表記も、両方を保持できる。
 */
const KANJI_TO_NUM: Record<string, string> = {
  '一': '1', '二': '2', '三': '3', '四': '4', '五': '5',
  '六': '6', '七': '7', '八': '8', '九': '9', '十': '10',
}
function normalizeShaNum(raw: string): string {
  // 全角数字→半角、漢数字→アラビア数字
  const zen = raw.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30))
  return KANJI_TO_NUM[zen] ?? zen
}
/** 値文字列から {商流位置, 雇用形態} を判定する（内部ヘルパー） */
function parseEmploymentValue(val: string): { commercialFlow: string | null; employmentType: string | null } {
  let commercialFlow: string | null = null
  let employmentType: string | null = null
  // 商流: N社先/N社下/N次請け（漢数字/全角対応）。「一社下正社員」=1社挟んだ先の正社員
  const nShaM = val.match(/([0-9０-９一二三四五六七八九十]+)[　 ]*(?:社[先下]|次請)/)
  if (nShaM) commercialFlow = `${normalizeShaNum(nShaM[1])}社先`
  // 協力会社の人（BP = ビジネスパートナー・協力会社・グループ会社）は**自社ではない**。
  // 送信元の給与を受けていないので1社挟む＝1社先。
  // ⚠ ここを自社に寄せると「自社だけ」の通知ルールに他社の人が混ざる（通知の信用を落とす）。
  // 控え実測（2026-10-20）: 「BP正社員」92人・「BP社員」35人・「BP要員」2人・
  // 「BPプロパー」1人・「弊社グループ会社正社員」2人
  // ⚠ 「弊社グループ会社」は 1社先にしない（2026-10-20 に入れて戻した）。
  //    控えで157人が自社→1社先に変わり、しかも本文に「※ご契約の際直接契約可」と
  //    書いてある。商流は「直接契約できるか」の判断材料なので、直接契約できる人を
  //    1社先に落とすと営業の読みを狂わせる。
  else if (/(?:^|[^A-Za-zＡ-Ｚ])(?:BP|ＢＰ)(?![A-Za-zＡ-Ｚ])|協力会社|ビジネスパートナー|パートナー(?:会社|企業)/.test(val)) {
    commercialFlow = '1社先'
  }
  // 雇用形態（SES→正社員に開く。N社先社員/正社員→正社員）
  if (/フリー(?:ランス)?|個人事業/.test(val)) employmentType = 'フリーランス'
  else if (/契約社員/.test(val)) employmentType = '契約社員'
  else if (/派遣社員|派遣/.test(val)) employmentType = '派遣社員'
  else if (/業務委託/.test(val)) employmentType = '業務委託'
  else if (/SES/.test(val)) employmentType = '正社員'
  // プロパー＝その会社の正規社員（BP プロパー＝協力会社の正社員）
  else if (/プロパー/.test(val)) employmentType = '正社員'
  else if (/正社員|社先[　 ]*社員|(?:BP|ＢＰ)[　 ]*社員/.test(val)) employmentType = '正社員'
  // 商流の記載がなく雇用形態が取れた場合は「自社」とみなす
  if (!commercialFlow && employmentType) commercialFlow = '自社'
  return { commercialFlow, employmentType }
}
function extractEmploymentType(bodyText: string, attachText: string): { commercialFlow: string | null; employmentType: string | null } {
  const t = bodyText + ' ' + attachText
  const fromLabel = employmentFromLabel(t)
  if (fromLabel.commercialFlow || fromLabel.employmentType) {
    // ラベルは具体的なので商流はラベルを採る。
    // ただしラベルが商流しか決めなかったとき（「[所 属] BP要員」等）は、
    // 雇用形態だけ文脈から補う。ここで打ち切ると、本文に「業務委託」と
    // 書いてあるのに取れない人が出る（2026-10-20 に控えで1人確認）
    if (fromLabel.employmentType) return fromLabel
    return {
      commercialFlow: fromLabel.commercialFlow,
      employmentType: employmentFromContext(t).employmentType,
    }
  }
  return employmentFromContext(t)
}

/**
 * ラベル（【所属】/[所 属]/所属：）の値から判定する。
 * どのラベルも値を決められなければ両方 null を返す（呼ぶ側はそれを「ラベル無し」として扱う）。
 * ⚠ 戻り値を `| null` にしないこと。sync_extractors の型除去が
 *   `: {...} | null` を落とせず、生成ファイルが構文エラーになる（2026-10-20 に踏んだ）
 */
function employmentFromLabel(t: string): { commercialFlow: string | null; employmentType: string | null } {
  // 【 所 属 】形式（スペース区切り全角ラベル）: SES業界の複数人材メールに多い
  const bracketM = t.match(/【[　 ]*所[　 ]*属[　 ]*】[　 ]*([^\n【】]{1,30})/)
  if (bracketM) {
    const r = parseEmploymentValue(bracketM[1].trim())
    if (r.commercialFlow || r.employmentType) return r
  }
  // [所 属] 形式（半角・全角の角括弧／コロン無し）。
  // 2026-10-20 に追加。ラベル判定が【 】とコロン区切りだけで、この形を読めていなかった。
  // 控え実測で134人（雇用形態が未取得の1,858人の7.2%）がこの形だけで書かれている
  // （ほぼ全部が1社の名簿メール。「[所 属] BP正社員」）
  const squareM = t.match(/[[［][　 ]*(?:所[　 ]*属|雇[　 ]*用[　 ]*形[　 ]*態|立[　 ]*場|契[　 ]*約[　 ]*形[　 ]*態)[　 ]*[\]］][　 ]*([^\n[\]［］]{1,30})/)
  if (squareM) {
    const r = parseEmploymentValue(squareM[1].trim())
    if (r.commercialFlow || r.employmentType) return r
  }
  // ラベルあり（コロン区切り）: 雇用形態・就業形態・立場・所属・属性等
  const labelM = t.match(/(?:雇用形態|就業形態|立場|エンジニアの立場|現在の立場|契約形態|ご状況|属性|所属)[　 ]*[：:][　 ]*([^\n]{1,30})/)
  if (labelM) {
    const r = parseEmploymentValue(labelM[1].trim())
    if (r.commercialFlow || r.employmentType) return r
  }
  return { commercialFlow: null, employmentType: null }
}

/** ラベルが無いときの文脈パターン */
function employmentFromContext(t: string): { commercialFlow: string | null; employmentType: string | null } {
  // 商流表現（弊社=自社／N社先）は文脈からも拾う
  const ctxNSha = t.match(/([0-9０-９一二三四五六七八九十]+)[　 ]*社[先下][　 ]*(正社員|社員|フリー(?:ランス)?)?/)
  if (ctxNSha) {
    const flow = `${normalizeShaNum(ctxNSha[1])}社先`
    // ⚠ 三項の後ろに `: null` を書かない。sync_extractors の型注釈除去が
    //    `) : null` を型と見て落とし、生成ファイルが構文エラーになる（2026-10-20 に踏んだ）
    let form: string | null = null
    if (ctxNSha[2]) form = /フリー/.test(ctxNSha[2]) ? 'フリーランス' : '正社員'
    return { commercialFlow: flow, employmentType: form }
  }
  if (/弊社[　 ]*(正社員|社員)/.test(t)) return { commercialFlow: '自社', employmentType: '正社員' }
  if (/[（(]正社員[）)]|正社員として登録|正社員エンジニア/.test(t)) return { commercialFlow: '自社', employmentType: '正社員' }
  if (/フリーランス(エンジニア|技術者|の方|候補|案件)?|個人事業主/.test(t)) return { commercialFlow: '自社', employmentType: 'フリーランス' }
  if (/業務委託(契約|のみ|希望|での)?/.test(t)) return { commercialFlow: '自社', employmentType: '業務委託' }
  if (/弊社SES|SES(?:エンジニア|技術者|正社員|社員)/.test(t)) return { commercialFlow: '自社', employmentType: '正社員' }
  if (/契約社員/.test(t)) return { commercialFlow: '自社', employmentType: '契約社員' }
  if (/派遣社員/.test(t)) return { commercialFlow: '自社', employmentType: '派遣社員' }
  return { commercialFlow: null, employmentType: null }
}

/**
 * メール本文から労働者派遣事業・職業紹介事業の許可番号を抽出する。
 * 署名欄の「派 13-317179」「13-ユ-123456」等に対応。
 */
function extractLicenseNumbers(text: string): { haken: string | null; shokai: string | null } {
  // 全角の数字・記号・空白を半角へ寄せてから照合する。
  // 署名欄は全角で書かれることが多く、半角前提だと丸ごと取りこぼしていた（2026-08-10）
  const t = String(text ?? '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[－ー−―‐]/g, '-')
    .replace(/[　]/g, ' ')

  // 派遣許可番号。2015年の法改正前は「般」(一般労働者派遣)「特」(特定労働者派遣)で、
  // 古い署名にはこれらが残っている。取りこぼすと verify-agent-license の照合が回らない。
  // 「派 13-317179」「派13-317179」「(派)13-317179」「般13-317179」「特13-317179」
  // 「派遣事業許可番号：派13-317179」のようなラベル付きも同じ形に収まる
  const hakenM = t.match(/[（(]?\s*([派般特])\s*[）)]?\s*[:：]?\s*(\d{2}\s*-\s*\d{6})/)
  const haken = hakenM ? `${hakenM[1]}${hakenM[2].replace(/\s+/g, '')}` : null

  // 職業紹介許可番号: 「13-ユ-123456」「13-ユ123456」「13ーユー123456」
  const shokaiM = t.match(/(\d{2})\s*-?\s*ユ\s*-?\s*(\d{6})/)
  const shokai = shokaiM ? `${shokaiM[1]}-ユ${shokaiM[2]}` : null
  return { haken, shokai }
}

/**
 * メール本文の文章からスキル別経験年数を抽出する（Excel/Word添付がない場合のフォールバック）。
 * 対応パターン:
 *   1. 「PHP(Laravel)、JavaScript(Vue)の経験がそれぞれ3年以上あります」→ PHP:36, JavaScript:36
 *   2. 「Javaの経験が5年以上」→ Java:60
 *   3. 「Python 3年」「AWS（2年）」→ Python:36, AWS:24（箇条書き風）
 */
function extractSkillYearsFromBodyText(text: string): Record<string, number> {
  text = normalizeDateNotation(text)
  const result: Record<string, number> = {}

  // 全角数字を半角に変換して年数を月数へ。「N年Mヶ月」の月も足す
  // （2026-12-01 まで年しか見ておらず「Java(2年2ヶ月)」が24ヶ月になっていた）
  const parseYearsToMonths = (s: string): number | null => {
    const m = s.match(/([0-9０-９]+)年(?:\s*([0-9０-９]{1,2})\s*[ヶかカヵｶ]?月)?/)
    if (!m) return null
    const toN = (x: string) => parseInt(x.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30)), 10)
    const n = toN(m[1])
    const mo = m[2] ? toN(m[2]) : 0
    if (isNaN(n) || n < 1 || n > 40) return null
    return n * 12 + (mo >= 1 && mo <= 11 ? mo : 0)
  }

  // 括弧内の補足・ラベルプレフィックスを除去してスキル名だけ返す
  // 「PHP(Laravel)」→「PHP」 / 「アピールポイント: PHP」→「PHP」
  const cleanSkillName = (s: string): string => {
    let r = s.replace(/\s*[（(][^）)]*[）)]/g, '').replace(/[・、,，\s　]+$/, '').trim()
    // コロン・全角コロンがある場合は最後のコロン以降を取る
    const colonIdx = Math.max(r.lastIndexOf('：'), r.lastIndexOf(':'))
    if (colonIdx >= 0) r = r.slice(colonIdx + 1).trim()
    return r
  }

  // スキル名として不適切な語句（除外リスト）
  const isNonSkill = (name: string): boolean => {
    if (name.length < 2 || name.length > 30) return true
    return /経験|以上|程度|開発|業務|システム|設計|構築|基盤|インフラ|サービス|アプリ|エンジニア|実務|案件|プロジェクト|当社|弊社|担当|スキル/.test(name)
  }

  // パターン1: 「スキル1、スキル2の経験がそれぞれN年以上」（複数スキル・同一年数）
  const patternEach = /([^\n。]{2,80})の経験がそれぞれ([0-9０-９]+年)/g
  let m: RegExpExecArray | null
  while ((m = patternEach.exec(text)) !== null) {
    const months = parseYearsToMonths(m[2])
    if (!months) continue
    const skills = m[1].split(/[、,，・とやおよび及び]/)
    for (const raw of skills) {
      const name = cleanSkillName(raw)
      if (!isNonSkill(name)) {
        result[name] = Math.max(result[name] ?? 0, months)
      }
    }
  }

  // パターン2: 「スキルの経験がN年以上」（単一スキル。それぞれ除外）
  const patternSingle = /([^\s　、,，・（(）)\n]{2,20})の経験が(?!それぞれ)([0-9０-９]+年)/g
  while ((m = patternSingle.exec(text)) !== null) {
    const name = cleanSkillName(m[1])
    const months = parseYearsToMonths(m[2])
    if (months && !isNonSkill(name)) {
      result[name] = Math.max(result[name] ?? 0, months)
    }
  }

  // パターン3: 「スキル：N年」「スキル（N年）」「スキル（約N年）」（明示的なコロン・括弧区切り必須）
  // 「スキル 年」のようなスペース区切りは日付と誤爆しやすいため除外
  // 約・おおよそ等のプレフィックスも対応
  const patternLabel = /([A-Za-z][A-Za-z0-9+#. _/-]{0,19}|[ァ-ヶー]{2,15}|[一-龯々]{2,10})\s*[：:（(]\s*約?\s*([0-9０-９]+年[0-9０-９]*[ヶかカ]?月?)/g
  while ((m = patternLabel.exec(text)) !== null) {
    const name = cleanSkillName(m[1])
    const months = parseYearsToMonths(m[2])
    if (months && !isNonSkill(name) && !(name in result)) {
      // パターン3は1,2で取得済みのキーには上書きしない
      result[name] = months
    }
  }

  // パターン3b: 「スキル（Nヶ月）」（月数のみ・年なし）
  // 例: Java(2年2ヶ月) は pattern3 で捕捉済み、Springboot(6ヶ月) はこちら
  //
  // ⚠ 「約」を許すこと（2026-09-22 実害）。グラントホープの要員メールは
  //   「C#・C#.NET(約122ヶ月) / VB.NET(約79ヶ月) / Windows(約199ヶ月)」の形で、
  //   **「約」が付く10件が1つも取れていなかった**。「約」無しの PL/SQL(4ヶ月) や
  //   Android(4ヶ月) は取れていたので、経験19年の人が「Java 経験なし」に見えていた。
  //   パターン3（年表記）は 約? を許していたのに、こちらだけ漏れていた。
  //
  // ⚠ スキル名の先頭を切らないこと。以前は `[A-Za-z]` で始めていたため
  //   「Salesforce Marketing Cloud」が「orce Marketing Cloud」、
  //   「Windowsタブレット」が「タブレット」になっていた。
  //   語の先頭から拾うため、直前が英数字**またはカナ**でないことを要求する。
  //   カナだけを除かないと「Windowsタブレット」が「ブレット」になる
  //   （`タ` の直前が `s` で弾かれ、次の `ブ` から始まってしまう）。
  //   あわせて英字側の名前にカナを含められるようにし、
  //   「Windowsタブレット」を1語として拾う。
  const patternMonthsOnly = /(?<![A-Za-z0-9ァ-ヶー])([A-Za-z][A-Za-z0-9+#.ァ-ヶー _/-]{0,29}|[ァ-ヶー][ァ-ヶーA-Za-z0-9 ]{1,29})\s*[（(]\s*約?\s*([0-9０-９]+)[ヶかカヵｶ]月\s*[）)]/g
  while ((m = patternMonthsOnly.exec(text)) !== null) {
    const name = cleanSkillName(m[1])
    const mo = parseInt(m[2].replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30)), 10)
    if (!isNaN(mo) && mo >= 1 && mo <= 360 && !isNonSkill(name) && !(name in result)) {
      result[name] = mo
    }
  }

  // パターン3c: 「スキル歴N年」「スキル歴N年以上」
  // 例: Laravel歴7年以上、Java歴10年
  const patternRekiYear = /([A-Za-z][A-Za-z0-9+#. _/-]{1,19}|[ァ-ヶー]{2,15}|[一-龯々]{2,10})歴\s*([0-9０-９]+)\s*年/g
  while ((m = patternRekiYear.exec(text)) !== null) {
    const name = cleanSkillName(m[1])
    const yrs = parseInt(m[2].replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30)), 10)
    if (!isNaN(yrs) && yrs >= 1 && yrs <= 40 && !isNonSkill(name) && !(name in result)) {
      result[name] = yrs * 12
    }
  }

  // パターン3e: 「Java経験3年8ヶ月」「C言語経験1年9ヶ月」「C++言語経験1年2ヶ月」「AWS経験8ヶ月」
  // （2026-12-01 実害・名簿メールの2人）。営業メールの見出し「【スキル】※Java経験3年8ヶ月」で
  // よく使う形だが、どのパターンにも当たらず Java 経験が空になっていた。
  // 英字始まりのスキル名に限る（「エンジニア歴」「開発経験」など総経験は別のパターン6で扱う）。
  // 「C言語」は1文字だと意味を失うので「言語」を残し、それ以外（C++言語・Java言語）は外す。
  // 名前は「Windows Server」「intra-mart」のように空白1つ・ハイフンを含められる
  // （含めないと "Server" "mart" だけが残る）。Web・EC・EUC は分野であってスキルではない。
  const patternKeiken = /(?<![A-Za-z0-9+#.\-])([A-Za-z][A-Za-z0-9+#.\-]{0,19}(?: [A-Z][A-Za-z0-9+#.\-]{1,15})?(?:言語)?)(?:の)?(?:実務|開発)?経験(?:年数)?\s*[：:]?\s*約?\s*((?:[0-9０-９]{1,2}年(?:\s*[0-9０-９]{1,2}\s*[ヶかカヵｶ]月)?)|(?:[0-9０-９]{1,3}\s*[ヶかカヵｶ]月))/g
  while ((m = patternKeiken.exec(text)) !== null) {
    let name = m[1]
    if (name.endsWith('言語') && name.length > 3) name = name.slice(0, -2)
    if (/^(IT|SE|PG|PM|PL|PMO|TL|SES|Web|EC|EUC|AI)$/i.test(name) || isNonSkill(name) || name in result) continue
    let months: number | null
    if (m[2].includes('年')) months = parseYearsToMonths(m[2])
    else {
      const mo = parseInt(m[2].replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30)), 10)
      months = !isNaN(mo) && mo >= 1 && mo <= 360 ? mo : null
    }
    if (months) result[name] = months
  }

  // パターン3d: 【スキル】セクション後のスラッシュ区切り「Java(約15年以上) / Kotlin(約8年)」
  // 行内のスラッシュで区切られた「スキル名(約?N年)」形式を一括抽出
  const slashSkillSection = text.match(/(?:【スキル】|スキル[：:]\n?)([^\n]{10,300})/)
  if (slashSkillSection) {
    const sectionLine = slashSkillSection[1]
    const slashParts = sectionLine.split(/\s*[/／]\s*/)
    for (const part of slashParts) {
      const pm = part.trim().match(/^([A-Za-z][A-Za-z0-9+#. _-]{0,19}|[ァ-ヶー]{2,15})\s*[（(]\s*約?\s*([0-9０-９]+)\s*年/)
      if (pm) {
        const name = cleanSkillName(pm[1])
        const yrs = parseInt(pm[2].replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30)), 10)
        if (!isNaN(yrs) && yrs >= 1 && yrs <= 40 && !isNonSkill(name)) {
          result[name] = Math.max(result[name] ?? 0, yrs * 12)
        }
      }
    }
  }

  // パターン4: Word文書の箇条書き形式「● Java　5年」「・Python　3年」「▪ AWS　2年」
  // 行頭に箇条書き記号 + スキル名 + スペース/タブ + N年  （コロン・括弧なし）
  // スペース区切り誤爆を防ぐため行頭記号必須とする
  const patternBullet = /^[●•・▪▶◆■○◇►➤※→]\s*([A-Za-z][A-Za-z0-9+#. _/-]{0,29}|[ァ-ヶー]{2,15}|[一-龯々]{2,10}(?:[　 ][A-Za-z0-9+#.]{1,15})?)\s*[　 \t]+([0-9０-９]+年(?:[0-9０-９]+[ヶかカ]?月?)?)/gm
  while ((m = patternBullet.exec(text)) !== null) {
    const name = cleanSkillName(m[1])
    const months = parseYearsToMonths(m[2])
    if (months && !isNonSkill(name) && !(name in result)) {
      result[name] = months
    }
  }

  // パターン4b: 箇条書きでスキル名と年数が密着している形「・JAVA10年以上」(#123)
  // 英字スキル名に限定（日本語だと名詞と数字の境界が曖昧で誤爆するため）。
  // 「・Windows10、」のような製品名+数字は直後に「年」が続かないため誤爆しない
  const patternBulletTight = /^[●•・▪▶◆■○◇►➤※→]\s*([A-Za-z][A-Za-z+#.]{1,19}?)[　 ]*([0-9０-９]{1,2})年(?:以上|超|近く|程度|弱|強)?/gm
  while ((m = patternBulletTight.exec(text)) !== null) {
    const name = cleanSkillName(m[1])
    const yrs = parseInt(m[2].replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30)), 10)
    if (!isNaN(yrs) && yrs >= 1 && yrs <= 40 && !isNonSkill(name) && !(name in result)) {
      result[name] = yrs * 12
    }
  }

  // パターン2b: 自然文「Javaは10年近くの実績」「Pythonも3年以上の経験」(#123)
  const patternProseExp = /([A-Za-z][A-Za-z+#.]{1,19})(?:は|も)\s*約?([0-9０-９]{1,2})年(?:近く|超|以上|程度|弱|強)?の(?:実績|経験)/g
  while ((m = patternProseExp.exec(text)) !== null) {
    const name = cleanSkillName(m[1])
    const yrs = parseInt(m[2].replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30)), 10)
    if (!isNaN(yrs) && yrs >= 1 && yrs <= 40 && !isNonSkill(name)) {
      result[name] = Math.max(result[name] ?? 0, yrs * 12)
    }
  }

  // パターン5: 「スキル名　N年」行（行末が年数・タブ/全角スペース区切り）
  // Word職務経歴書の表形式テキスト化で見られる「Java\t5年」「Python　3年以上」
  // 誤爆防止: 行頭がスキル名のみ（先行テキストなし）かつ後続に余分なテキストがない行に限定
  const patternTabYear = /^([A-Za-z][A-Za-z0-9+#. _/()-]{1,29}|[ァ-ヶー]{2,15})\t([0-9０-９]+年[0-9０-９]*[ヶかカ]?月?(?:以上|程度|超)?)\s*$/gm
  while ((m = patternTabYear.exec(text)) !== null) {
    const name = cleanSkillName(m[1])
    const months = parseYearsToMonths(m[2])
    if (months && !isNonSkill(name) && !(name in result)) {
      result[name] = months
    }
  }

  // パターン6: 総経験年数ラベル（「経験年数：N年」「IT経験：N年以上」「経験N年」）
  // → スキルと対応しないため _totalProjectMonths に収める
  const patternTotalExp = /(?:経験年数|IT経験|総経験|開発経験)[：:]\s*([0-9０-９]+)\s*年/g
  while ((m = patternTotalExp.exec(text)) !== null) {
    const yrs = parseInt(m[1].replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30)), 10)
    if (!isNaN(yrs) && yrs >= 1 && yrs <= 50 && !result['_totalProjectMonths']) {
      result['_totalProjectMonths'] = yrs * 12
    }
  }

  // パターン7: 「参画期間: YYYY年M月 〜 YYYY年M月」+ 近傍の「使用技術: スキル1/スキル2」
  // Word職務経歴書のプレーンテキスト形式（表なし）に対応
  // 行単位で「参画期間」ラベル + 日付範囲を探し、前後10行の「使用技術」行からスキルを取得
  {
    const lines = text.split(/\n/)
    const nowYM = new Date().getFullYear() * 12 + new Date().getMonth() + 1
    const parseYMBody = (s: string): number | null => {
      const m3 = s.match(/(\d{4})年(\d{1,2})月/)
      if (m3) return parseInt(m3[1]) * 12 + parseInt(m3[2])
      const m4 = s.match(/(\d{4})[\/\-.](\d{1,2})/)
      if (m4) return parseInt(m4[1]) * 12 + parseInt(m4[2])
      if (/現在|今|継続|在籍中/i.test(s)) return nowYM
      return null
    }
    const PERIOD_LABEL = /^(参画期間|在籍期間|稼働期間|作業期間|プロジェクト期間|PJ期間|期間)[：:]/
    const SKILL_LABEL = /^(使用技術|使用言語|技術スタック|技術環境|開発環境|使用環境|言語|環境|スキル)[・・（(]?[^：:]*[：:]\s*(.+)/
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li].trim()
      if (!PERIOD_LABEL.test(line)) continue
      // 期間を解析
      const periodStr = line.replace(PERIOD_LABEL, '').trim()
      const rangeM = periodStr.match(/(.+?)\s*[〜～~\-－]+\s*(.+)/)
      if (!rangeM) continue
      const startYM = parseYMBody(rangeM[1])
      const endYM = parseYMBody(rangeM[2])
      if (!startYM || !endYM) continue
      const months = endYM - startYM + 1
      if (months <= 0 || months > 600) continue
      // 前後10行で使用技術行を探す
      for (let di = -2; di <= 10; di++) {
        const sline = lines[li + di]?.trim() ?? ''
        const sm = sline.match(SKILL_LABEL)
        if (!sm) continue
        const skillStr = sm[2] ?? ''
        const skills = skillStr.split(/[\s\/／、，,・]+/).map(s => s.replace(/[（(][^）)]*[）)]/g, '').trim()).filter(s => s.length >= 2 && s.length <= 40 && !/^\d+$/.test(s))
        for (const skill of skills) {
          if (!isNonSkill(skill)) {
            result[skill] = (result[skill] ?? 0) + months
          }
        }
      }
    }
  }

  // パターン8: Word職務経歴書の「YYYY~YYYY /会社名：...【言語】A B C【OS】D E...」形式
  // 年代範囲（YYYY~YYYY または YYYY年M月～YYYY年M月）+ 【言語】【OS】【DB】【ツール】等のインライン埋め込み
  {
    const lines = text.split(/\n/)
    const nowYM = new Date().getFullYear() * 12 + new Date().getMonth() + 1
    // 年月パーサー（YYYY年M月, YYYY/M, YYYY.M, YYYY~YYYY の開始年のみ等）
    const parseYMSimple = (s: string): number | null => {
      const m1 = s.match(/(\d{4})年(\d{1,2})月/)
      if (m1) return parseInt(m1[1]) * 12 + parseInt(m1[2])
      const m2 = s.match(/(\d{4})[\/\-.:](\d{1,2})/)
      if (m2) return parseInt(m2[1]) * 12 + parseInt(m2[2])
      const m3 = s.match(/^(\d{4})$/)
      if (m3) return parseInt(m3[1]) * 12  // 年のみは1月扱い
      if (/現在|今|継続|在籍中|就業中/i.test(s)) return nowYM
      return null
    }
    // 行またはブロック内の【XXX】タグの後続テキストからスキルを収集
    const extractInlineTagSkills = (segment: string): string[] => {
      const skills: string[] = []
      // 【言語】【OS】【DB】【ツール】【FW】等のタグ後のスキル列
      const tagPattern = /【(?:言語|OS|DB|ツール|FW|フレームワーク|ミドル|MW|クラウド|インフラ|環境|開発環境|使用技術|技術)】([^【\n]{2,200})/g
      let tm: RegExpExecArray | null
      while ((tm = tagPattern.exec(segment)) !== null) {
        // スペース/スラッシュ/読点で分割
        const parts = tm[1].split(/[\s　\/／,、・]+/)
        for (const p of parts) {
          // タグ直後の区切りコロンが先頭に残るケースを除去（「【ツール】：JIRA」→「JIRA」）
          const s = p.replace(/[（(][^）)]*[）)]/g, '').replace(/^[：:]+/, '').trim()
          if (s.length >= 2 && s.length <= 40 && !/^\d+$/.test(s)) skills.push(s)
        }
      }
      return skills
    }

    // ブロック区切りのない連結行を含む処理: 各行でまず年代範囲を検出し、
    // その行（またはその行を含む前後数行）に【言語】等がある場合にスキルを抽出
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]
      // 年代範囲を含む行を検出 (YYYY~YYYY or YYYY年M月～YYYY年M月)
      const rangeMatch = line.match(/(\d{4}(?:年\d{1,2}月)?)\s*[〜～~\-－]+\s*(\d{4}(?:年\d{1,2}月)?|現在|今|継続|在籍中|就業中)/)
      if (!rangeMatch) continue
      const startYM = parseYMSimple(rangeMatch[1])
      const endYM = parseYMSimple(rangeMatch[2])
      if (!startYM || !endYM) continue
      const months = Math.max(1, endYM - startYM + 1)
      if (months <= 0 || months > 600) continue

      // この行と前後5行を連結してタグを検索
      const segment = lines.slice(Math.max(0, li), Math.min(lines.length, li + 6)).join(' ')
      if (!segment.includes('【')) continue
      const skills = extractInlineTagSkills(segment)
      for (const skill of skills) {
        if (!isNonSkill(skill)) {
          result[skill] = (result[skill] ?? 0) + months
        }
      }
    }

    // パターン8c: T.S型「MM/DD/YY 開始 + 【言語】ブロック + MM/DD/YY 終了 + N年Nヶ月」形式
    // 各行でMM/DD/YY（または類似）日付を見つけ、前後のセグメントに【言語】等があれば収集
    // 期間は明示された「N年Nヶ月」「（Nヶ月）」「Nヶ月間」テキストから取得
    {
      // 【言語】等を含む行のインデックスを収集
      const tagLineIdxs: number[] = []
      for (let li = 0; li < lines.length; li++) {
        if (/【(?:言語|OS|DB|ツール|FW|フレームワーク|ミドル|MW|クラウド|インフラ|環境|開発環境|使用技術|技術)】/.test(lines[li])) {
          tagLineIdxs.push(li)
        }
      }
      // 各タグブロックについて前後20行で明示的な期間テキストを探す
      for (const tli of tagLineIdxs) {
        // 前後のセグメントを連結
        const segStart = Math.max(0, tli - 5)
        const segEnd = Math.min(lines.length, tli + 20)
        const segLines = lines.slice(segStart, segEnd)
        const segText = segLines.join(' ')
        // 明示的な期間を探す（N年Nヶ月、Nヶ月間、(Nヶ月)等）
        let blockMonths = 0
        const durPatterns = [
          /(\d+)年(\d+)[ヶかカヵｶ]月/,
          /(\d+)[ヶかカヵｶ]月間/,
          /（(\d+)ヶ月）/,
          /\((\d+)ヶ月\)/,
          /(\d+)ヶ月/,
        ]
        for (const dp of durPatterns) {
          const dm = segText.match(dp)
          if (dm) {
            // 「リーダー経験8ヶ月」「テスト設計歴3年2ヶ月」等の自己申告（役割・スキル別の
            // 経験期間）はブロックの参画期間ではないため採用しない（JQIT実害:
            // ツール行のJIRA/slackに「リーダー経験8ヶ月」の8ヶ月が誤付与された）
            const before = segText.slice(Math.max(0, (dm.index ?? 0) - 6), dm.index ?? 0)
            if (/経験|歴/.test(before)) continue
            if (dp.toString().includes('年')) {
              blockMonths = parseInt(dm[1]) * 12 + parseInt(dm[2] ?? '0')
            } else {
              blockMonths = parseInt(dm[1])
            }
            if (blockMonths >= 1 && blockMonths <= 600) break
          }
        }
        if (!blockMonths) continue  // 期間が不明なブロックはスキップ
        // このブロックのスキルを収集
        const skills = extractInlineTagSkills(segText)
        for (const skill of skills) {
          if (!isNonSkill(skill)) {
            // 同一スキルが既に登録されている場合は最大値を取る（重複ブロックを避ける）
            result[skill] = Math.max(result[skill] ?? 0, blockMonths)
          }
        }
      }
    }

    // パターン8b: S.H型「数字: 期間 + 環境列（スペース区切り）」形式
    // 例: "1：2024年10月 ～2026年07月 ... EXADATAORACLE Linux8Oracle19c..."
    // 期間：ラベルを含む行の後続数行に技術名がスペース区切りで並ぶ場合
    const PERIOD_LABEL_2 = /(\d{4}年\d{1,2}月\s*[〜～~]+\s*(?:\d{4}年\d{1,2}月|現在|就業中))/
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]
      // "番号: YYYY年M月 ～ YYYY年M月" または "期間：YYYY年M月 ～ YYYY年M月" 形式
      if (!/^\d+[：:]\s*\d{4}年|^期間[：:]\s*\d{4}年/.test(line.trim())) continue
      const pm = line.match(PERIOD_LABEL_2)
      if (!pm) continue
      const parts = pm[1].split(/[〜～~]+/)
      const startYM = parseYMSimple(parts[0].trim())
      const endYM = parseYMSimple(parts[1]?.trim() ?? '')
      if (!startYM || !endYM) continue
      const months = Math.max(1, endYM - startYM + 1)
      if (months <= 0 || months > 600) continue
      // 同行〜次8行にある技術名を収集（"Linux(RHEL8)"、"Oracle19c"のような形）
      const segment = lines.slice(li, Math.min(lines.length, li + 9)).join(' ')
      // skill_masterに登録されているような技術名: 先頭大文字または英数字で始まるトークン
      const techTokens = segment.split(/[\s　]+/)
      for (const tok of techTokens) {
        const clean = tok.replace(/[（(][^）)]*[）)]/g, '').replace(/[,、・。]+$/, '').trim()
        if (clean.length >= 2 && clean.length <= 40 && /^[A-Z]/.test(clean) && !/^\d/.test(clean) && !/^[A-Z]{1}$/.test(clean)) {
          if (!isNonSkill(clean)) {
            result[clean] = (result[clean] ?? 0) + months
          }
        }
      }
    }
  }

  if (Object.keys(result).length > 0) {
    console.log(`[skillYears-body] count=${Object.keys(result).length} keys=${Object.keys(result).join(',')}`)
  }
  return filterSkillYears(result)
}

function dedupeTrimmedSkills(skills: unknown): string[] {
  if (!Array.isArray(skills)) return []
  return Array.from(
    new Map(
      skills
        .map((s) => String(s).trim())
        .filter((s) => s.length > 0)
        .map((s) => [s.toLowerCase(), s]),
    ).values(),
  )
}

/** 案件内容からマッチングウェイトを自動計算（フロントの calcProjectWeights と同ロジック） */
function calcProjectWeightsForEdge(project: {
  title?: string | null
  description?: string | null
  role_summary?: string | null
  required_skills?: string[]
  remote_policy?: string | null
}): { skill: number; exp: number; rate: number; location: number; remote: number } {
  const req = project.required_skills ?? []
  const fullText = [project.title, project.description, project.role_summary].filter(Boolean).join(' ')
  let skill = 40
  const hasLanguageSkill = req.some((s) => /英語|中国語|韓国語|語学|通訳|翻訳|TOEIC|英検/.test(s))
  if (hasLanguageSkill) skill += 15
  else if (req.length >= 5) skill += 10
  else if (req.length <= 2) skill -= 5
  let exp = 15
  if (/経験年数不問|未経験可|第二新卒|経験問わ/.test(fullText)) exp = 5
  else if (/\d+年以上|\d+年超|ベテラン|シニア/.test(fullText)) exp = 20
  let remote = 10
  const isFullRemote = /フルリモート|完全リモート|100[%％]リモート/.test(project.remote_policy ?? '')
  const hasRemote = /リモート|在宅/.test(project.remote_policy ?? '')
  if (isFullRemote) remote = 20
  else if (!hasRemote) remote = 5
  let location = 20
  if (isFullRemote) location = 10
  const rate = Math.max(5, 100 - skill - exp - location - remote)
  return { skill, exp, rate, location, remote }
}

/** Gemini の案件JSONが「空」とみなせるか（配列は全要素が空なら空） */
function isProjectAIResultEmpty(result: unknown): boolean {
  if (Array.isArray(result)) {
    if (result.length === 0) return true
    return result.every((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true
      const o = item as Record<string, unknown>
      const req = Array.isArray(o.requiredSkills) ? o.requiredSkills : []
      const nice = Array.isArray(o.niceToHaveSkills) ? o.niceToHaveSkills : []
      const desc = o.description
      const hasDesc = typeof desc === 'string' && desc.trim().length > 0
      return req.length === 0 && nice.length === 0 && !hasDesc
    })
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) return true
  const o = result as Record<string, unknown>
  const req = Array.isArray(o.requiredSkills) ? o.requiredSkills : []
  const nice = Array.isArray(o.niceToHaveSkills) ? o.niceToHaveSkills : []
  const desc = o.description
  const hasDesc = typeof desc === 'string' && desc.trim().length > 0
  return req.length === 0 && nice.length === 0 && !hasDesc
}

/** 単一オブジェクトまたは配列を案件オブジェクトの配列に正規化 */
function normalizeToProjectObjects(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    return result.filter((item): item is Record<string, unknown> =>
      item != null && typeof item === 'object' && !Array.isArray(item)
    )
  }
  if (result != null && typeof result === 'object' && !Array.isArray(result)) {
    return [result as Record<string, unknown>]
  }
  return []
}

/** true のとき FATAL でも HTTP 200（JSON は ok:false）。Make のシナリオ全体停止を避ける */
function isInboundMakeSoftFail(): boolean {
  return (Deno.env.get('INBOUND_MAKE_SOFT_FAIL') ?? '').toLowerCase() === 'true'
}



// ── skill_master DB照合（AIなし・高速） ──────────────────────────────────

/** skill_master DB エントリ */
interface SkillMasterEntry { id: string; name: string; category: string; aliases: string[] }

// ビルド時に同梱した skill_master のスナップショット（scripts/export_skill_master.mjs が生成）。
//
// ⚠ 2026-08-19: 以前はメール処理のたびに DB から全件（952行・1回131KB）読んでいた。
// モジュールスコープの5分キャッシュはあったが、Edge Function のインスタンスが
// 頻繁に作り直されるため効かず、ログ実測で **1時間124回＝1日約382MB**。
// PostgREST egress（190〜220MB/日）の大半がこれだった。station_data.json と同じ方式に変更。
import skillMasterSnapshot from './skill_master_data.json' with { type: 'json' }

/** Edge Function 起動中は5分間キャッシュ */
let _skillDbCache: SkillMasterEntry[] | null = null
let _skillDbCacheExpiry = 0

/** 同梱スナップショットを SkillMasterEntry[] に整える */
function snapshotEntries(): SkillMasterEntry[] {
  const raw = (skillMasterSnapshot as { entries?: Record<string, unknown>[] }).entries ?? []
  return raw.map((s) => ({
    id: s.id as string,
    name: s.name as string,
    category: s.category as string,
    aliases: Array.isArray(s.aliases) ? (s.aliases as string[]) : [],
  }))
}

async function getSkillMasterFromDb(
  supabase: ReturnType<typeof import('https://esm.sh/@supabase/supabase-js@2').createClient>,
): Promise<SkillMasterEntry[]> {
  if (_skillDbCache && Date.now() < _skillDbCacheExpiry) return _skillDbCache

  const bundled = snapshotEntries()
  const bundledCount = (skillMasterSnapshot as { count?: number }).count ?? bundled.length

  try {
    // 件数だけを HEAD で確認する（本文ゼロ・数十バイト）。
    // スキルが増減していたらそのときだけ全件を取り直すので、
    // 追加は再デプロイを待たずに反映される。
    // **別名だけの編集は件数が変わらないため反映されない** → export_skill_master.mjs を再実行する
    const { count } = await supabase
      .from('skill_master')
      .select('id', { count: 'exact', head: true })

    if (count != null && count !== bundledCount) {
      const { data } = await supabase.from('skill_master').select('id, name, category, aliases')
      _skillDbCache = (data ?? []).map((s: Record<string, unknown>) => ({
        id: s.id as string,
        name: s.name as string,
        category: s.category as string,
        aliases: Array.isArray(s.aliases) ? (s.aliases as string[]) : [],
      }))
      console.log(`[skill_master] 同梱${bundledCount}件 → DB${count}件のため取り直しました`)
    } else {
      _skillDbCache = bundled
    }
    _skillDbCacheExpiry = Date.now() + 5 * 60 * 1000
  } catch (e) {
    // 件数確認にも失敗したら同梱データで続行する（空配列にするとスキルが全滅する）
    console.warn('[skill_master] 件数確認に失敗、同梱データで続行:', String(e))
    _skillDbCache = bundled
    _skillDbCacheExpiry = Date.now() + 60 * 1000
  }
  return _skillDbCache!
}

/** skill_master の名前＋エイリアスを小文字 Set で保持（inSkillDeepDive 判定用） */
let _skillNameSet: Set<string> | null = null
let _skillNameSetExpiry = 0

/** skill_master のスキル名 Set を返す。getSkillMasterFromDb のキャッシュを流用 */
function getSkillNameSet(masterSkills: SkillMasterEntry[]): Set<string> {
  if (_skillNameSet && Date.now() < _skillNameSetExpiry) return _skillNameSet
  const s = new Set<string>()
  for (const entry of masterSkills) {
    s.add(entry.name.toLowerCase().replace(/\s+/g, ''))
    for (const alias of entry.aliases) {
      s.add(alias.toLowerCase().replace(/\s+/g, ''))
    }
  }
  _skillNameSet = s
  _skillNameSetExpiry = Date.now() + 5 * 60 * 1000
  return s
}

/**
 * テキストから skill_master エントリを照合してスキルを抽出する。
 * マッチしたスキルをテキストから除去した残テキストも返す。
 */
/**
 * テキスト中の「資格」見出し周辺（後方 windowSize 文字）を抽出する。
 * 保有資格・取得資格・資格一覧・資格・免許 等のヘッダ直後の行を対象にする。
 * 見出しが見つからない場合は空文字を返す（→ 資格マッチをスキップ）。
 */
function extractCertContext(text: string, windowSize = 500): string {
  const markers = ['保有資格', '取得資格', '資格・免許', '免許・資格', '資格一覧', '資格情報', '資格欄', '資格']
  const contexts: string[] = []
  for (const marker of markers) {
    let searchFrom = 0
    while (searchFrom < text.length) {
      const pos = text.indexOf(marker, searchFrom)
      if (pos === -1) break
      contexts.push(text.slice(pos, Math.min(pos + marker.length + windowSize, text.length)))
      searchFrom = pos + 1
    }
    if (contexts.length > 0) break // 最初に見つかったマーカーだけ使えば十分
  }
  return contexts.join('\n')
}

/**
 * テキストから URL を除去する。
 *
 * URL の path 部に含まれる "cc.php" や "https" 自体がスキル名のエイリアスに
 * マッチしてしまうケース（PHP / HTTPS の false positive）を防ぐためのヘルパー。
 * Google Drive など別の URL 検出ロジックはこの関数より前段で済んでいる前提。
 */
export function stripUrlsForSkillMatching(text: string): string {
  if (!text) return text
  return text.replace(/https?:\/\/[^\s\u3000<>"'\(\)\[\]｝】、，。]+/gi, ' ')
}

/**
 * メール末尾の送信者署名ブロックを除去する。
 *
 * 「━━━」「───」「===」等の長い区切り線で囲まれた領域は送信者署名とみなし、
 * 都道府県判定（送信者所在地の "東京都町田市" を候補者の都道府県と誤判定する問題）
 * の対象から除外するためのヘルパー。
 *
 * 区切り線が見つからない場合は元のテキストをそのまま返す。
 */
export function stripSenderSignature(text: string): string {
  if (!text) return text
  const lines = text.split(/\r?\n/)
  // 区切り線（東罫線・水平線・等号など8文字以上連続）を境界とみなす
  const separatorRe = /[━─=＝]{8,}/
  for (let i = 0; i < lines.length; i++) {
    if (separatorRe.test(lines[i])) {
      // 区切り線が本文中盤以前にあれば、それを境界とせず無視する
      // （末尾署名は通常テキスト全体の後半 60% 以降に出現する）
      if (i / lines.length >= 0.5) {
        return lines.slice(0, i).join('\n')
      }
    }
  }
  return text
}

/**
 * 駅名 → 都道府県マッピング。
 *
 * 送信者署名に書かれた会社所在地（多くは東京都）と候補者の所在地が混在する場合に、
 * 「最寄駅」から都道府県を逆引きして優先採用するための辞書。
 *
 * 全国の駅を網羅するのは現実的でないため、東京近郊で東京都と誤判定されやすい
 * 千葉・埼玉・神奈川の主要駅、および首都圏外の主要都市駅を中心に登録する。
 */
const STATION_TO_PREFECTURE: Record<string, string> = {
  // 千葉県
  '八街': '千葉県', '佐倉': '千葉県', '成東': '千葉県', '東金': '千葉県',
  '館山': '千葉県', '木更津': '千葉県', '茂原': '千葉県', '銚子': '千葉県',
  '柏': '千葉県', '松戸': '千葉県', '市川': '千葉県', '船橋': '千葉県',
  '津田沼': '千葉県', '稲毛': '千葉県', '海浜幕張': '千葉県', '幕張': '千葉県',
  '蘇我': '千葉県', '千葉': '千葉県', '本千葉': '千葉県', '西船橋': '千葉県',
  '南船橋': '千葉県', '新浦安': '千葉県', '浦安': '千葉県', '舞浜': '千葉県',
  '我孫子': '千葉県', '流山': '千葉県', '野田': '千葉県', '勝浦': '千葉県',
  '成田': '千葉県', '成田空港': '千葉県', '佐原': '千葉県', '東松戸': '千葉県',
  // 埼玉県
  '大宮': '埼玉県', '浦和': '埼玉県', '川口': '埼玉県', '所沢': '埼玉県',
  '熊谷': '埼玉県', '川越': '埼玉県', '春日部': '埼玉県', '越谷': '埼玉県',
  '草加': '埼玉県', '南越谷': '埼玉県', '新越谷': '埼玉県', '蕨': '埼玉県',
  '武蔵浦和': '埼玉県', '北浦和': '埼玉県', '西川口': '埼玉県', '志木': '埼玉県',
  '朝霞': '埼玉県', '和光市': '埼玉県', '小手指': '埼玉県',
  // 神奈川県
  '横浜': '神奈川県', '川崎': '神奈川県', '武蔵小杉': '神奈川県', '新横浜': '神奈川県',
  '関内': '神奈川県', '桜木町': '神奈川県', '上大岡': '神奈川県', '戸塚': '神奈川県',
  '藤沢': '神奈川県', '六会日大前': '神奈川県', '茅ヶ崎': '神奈川県', '平塚': '神奈川県', '小田原': '神奈川県',
  '鎌倉': '神奈川県', '逗子': '神奈川県', '横須賀': '神奈川県', '本厚木': '神奈川県',
  '海老名': '神奈川県', '相模大野': '神奈川県', /* '町田' は削除（2026-08-18）: 町田駅は東京都町田市。神奈川県に町田駅は無い */ // 町田駅は東京都だが署名誤検出回避目的
  '鶴見': '神奈川県', '大船': '神奈川県', '東神奈川': '神奈川県',
  '元住吉': '神奈川県', '日吉': '神奈川県', '綱島': '神奈川県', '青葉台': '神奈川県',
  'たまプラーザ': '神奈川県', '溝の口': '神奈川県', '武蔵中原': '神奈川県', '登戸': '神奈川県',
  '向ヶ丘遊園': '神奈川県', '川崎大師': '神奈川県', '矢向': '神奈川県',
  // 東京都（一部・駅名から判定しやすいもの）
  '大森': '東京都', '蒲田': '東京都', '品川': '東京都', '五反田': '東京都',
  '大崎': '東京都', '目黒': '東京都', '恵比寿': '東京都', '渋谷': '東京都',
  '新宿': '東京都', '池袋': '東京都', '上野': '東京都', '秋葉原': '東京都',
  '東京': '東京都', '有楽町': '東京都', '神田': '東京都', '浜松町': '東京都',
  '田町': '東京都', '高田馬場': '東京都', '中野': '東京都', '吉祥寺': '東京都',
  '三鷹': '東京都', '立川': '東京都', '八王子': '東京都', '府中': '東京都',
  '調布': '東京都', '西調布': '東京都', '新宿西口': '東京都', '四ツ谷': '東京都',
  '飯田橋': '東京都', '水道橋': '東京都', '御茶ノ水': '東京都', '代々木': '東京都',
  '原宿': '東京都', '表参道': '東京都', '六本木': '東京都', '虎ノ門': '東京都',
  /* '霞ヶ関' は削除（2026-08-18）: ヶ表記は東武東上線・埼玉県が正。東京メトロ側はケ表記 */
  '日比谷': '東京都', '銀座': '東京都', '新橋': '東京都',
  '豊洲': '東京都', '門前仲町': '東京都', '錦糸町': '東京都', '亀戸': '東京都',
  '北千住': '東京都', '綾瀬': '東京都', '葛西': '東京都', '葛西臨海公園': '東京都',
  // ※ 蒲田駅（東京都大田区）→ 上記に追加済み
  // 茨城県
  '水戸': '茨城県', 'つくば': '茨城県', '土浦': '茨城県', '取手': '茨城県',
  '守谷': '茨城県', '日立': '茨城県',
  // 大阪府
  '大阪': '大阪府', '梅田': '大阪府', '難波': '大阪府', 'なんば': '大阪府',
  '天王寺': '大阪府', '新大阪': '大阪府', '京橋': '大阪府', '本町': '大阪府',
  '淀屋橋': '大阪府', '心斎橋': '大阪府', '四ツ橋': '大阪府', '肥後橋': '大阪府',
  '北浜': '大阪府', '谷町四丁目': '大阪府', '天満橋': '大阪府', 'JR福島': '大阪府',
  '西九条': '大阪府', '大正': '大阪府', '鶴橋': '大阪府', '布施': '大阪府',
  '堺筋本町': '大阪府', '阿波座': '大阪府', '中津': '大阪府', '扇町': '大阪府',
  '天満': '大阪府', '野田阪神': '大阪府', '西梅田': '大阪府', '東梅田': '大阪府',
  '豊中': '大阪府', '千里中央': '大阪府', '吹田': '大阪府', '茨木': '大阪府',
  '高槻': '大阪府', '枚方': '大阪府', '寝屋川': '大阪府',
  // 京都府
  '京都': '京都府', '河原町': '京都府', '烏丸': '京都府', '四条': '京都府',
  '烏丸御池': '京都府', '五条': '京都府', '九条': '京都府', '東山': '京都府',
  '二条': '京都府', '丸太町': '京都府', '京都駅': '京都府',
  // 兵庫県
  '神戸': '兵庫県', '三宮': '兵庫県', '元町': '兵庫県', '新神戸': '兵庫県',
  '灘': '兵庫県', '六甲道': '兵庫県', '摂津本山': '兵庫県', '住吉': '兵庫県',
  '西宮': '兵庫県', '芦屋': '兵庫県', '尼崎': '兵庫県', '宝塚': '兵庫県',
  '明石': '兵庫県', '姫路': '兵庫県', '加古川': '兵庫県',
  // 奈良・和歌山
  '奈良': '奈良県', '和歌山': '和歌山県',
  // 愛知県
  '名古屋': '愛知県', '栄': '愛知県', '金山': '愛知県', '伏見': '愛知県',
  '丸の内': '愛知県', '国際センター': '愛知県', '名古屋駅': '愛知県',
  '千種': '愛知県', '今池': '愛知県', '本山': '愛知県', '八事': '愛知県',
  '岩塚': '愛知県', '中村区役所': '愛知県', '豊橋': '愛知県', '岡崎': '愛知県',
  '一宮': '愛知県', '春日井': '愛知県', '豊田': '愛知県',
  // 中部その他
  '岐阜': '岐阜県', '静岡': '静岡県', '浜松': '静岡県',
  '長野': '長野県', '松本': '長野県', '新潟': '新潟県',
  '富山': '富山県', '金沢': '石川県', '福井': '福井県',
  // 福岡県
  '福岡': '福岡県', '博多': '福岡県', '天神': '福岡県', '小倉': '福岡県',
  '箱崎': '福岡県', '吉塚': '福岡県', '千代': '福岡県', '馬出九大病院前': '福岡県',
  '中洲川端': '福岡県', '呉服町': '福岡県', '祇園': '福岡県', '博多駅': '福岡県',
  '西新': '福岡県', '藤崎': '福岡県', '姪浜': '福岡県', '福岡空港': '福岡県',
  '北九州': '福岡県',
  // 九州その他
  '熊本': '熊本県', '鹿児島中央': '鹿児島県', '長崎': '長崎県',
  '大分': '大分県', '宮崎': '宮崎県', '佐賀': '佐賀県',
  '那覇': '沖縄県',
  // 北海道・東北
  '札幌': '北海道', 'すすきの': '北海道', '函館': '北海道', '旭川': '北海道',
  '仙台': '宮城県', '盛岡': '岩手県', '青森': '青森県', '秋田': '秋田県',
  '山形': '山形県', '福島': '福島県', '郡山': '福島県',
}

/** own_email_domain キャッシュ（undefined = 未ロード、null = 未設定） */
let _ownEmailDomain: string | null | undefined = undefined
let _ownEmailDomainLoadedAt = 0
const OWN_DOMAIN_CACHE_MS = 5 * 60 * 1000

/**
 * 1送信元あたりの1日の取り込み上限（app_config `sender_daily_limit`・既定 200）。
 *
 * 2026-05-19 に「AIコスト急騰対策」として 50 で入れたが、その翌日に inbound-email から
 * AI解析を除去しており、守る対象が消えていた（詳細は使用箇所のコメント）。
 * 今の制約は Storage（Free 1GB）だが、保持7日で自動的に頭打ちになるため上限は緩めてよい。
 *
 * 0 以下にすると無制限。設定で変えられるようにしてあるのは、
 * 一斉配信で溢れたときにデプロイ無しで絞れるようにするため。
 */
let _senderDailyLimit: number | undefined
let _senderDailyLimitAt = 0
const SENDER_DAILY_LIMIT_DEFAULT = 200

async function getSenderDailyLimit(supabase: SupabaseClientLike): Promise<number> {
  const now = Date.now()
  if (_senderDailyLimit !== undefined && now - _senderDailyLimitAt < OWN_DOMAIN_CACHE_MS) {
    return _senderDailyLimit
  }
  try {
    const { data } = await supabase.from('app_config').select('value')
      .eq('key', 'sender_daily_limit').maybeSingle()
    const n = Number(data?.value)
    _senderDailyLimit = Number.isFinite(n) ? n : SENDER_DAILY_LIMIT_DEFAULT
  } catch {
    _senderDailyLimit = SENDER_DAILY_LIMIT_DEFAULT
  }
  _senderDailyLimitAt = Date.now()
  return _senderDailyLimit
}

/**
 * 無関係メール判定（`irrelevantMailReason`）を使うか（app_config
 * `inbound_relevance_check`・既定 true）。
 *
 * ⚠ **ファイル先頭のコメントが「`INBOUND_RELEVANCE_CHECK: false` で無効化できる」と
 *   書いていたのに、その実装は存在しなかった**（2026-10-03 に夜間健診が検出）。
 *   約束を消すのではなく実装側を合わせた。理由は、この種の門は**実際に誤爆した
 *   実績がある**こと（非人材検知が本物の人材を隔離していた）。誤爆したときに
 *   デプロイを待たずに止められる口が要る。
 *
 * 環境変数ではなく app_config にしたのは、`sender_daily_limit` と同じ理由＝
 * **デプロイ無しで切れるようにするため**。5分キャッシュ。
 *
 * ⚠ **supabase クライアントを受け取らない。** 呼ぶのはスキップ判定の段で、
 *   そこは `const supabase = createClient(...)` より**前**にある。
 *   クライアントを引数に取る形にすると
 *   `Cannot access 'supabase' before initialization` になる
 *   （`attachments` で同じ事故を起こしている）。`loadOwnEmailDomain` と同じ
 *   fetch 方式にそろえる。
 */
let _relevanceCheckEnabled: boolean | undefined
let _relevanceCheckAt = 0

async function isRelevanceCheckEnabled(supabaseUrl: string, serviceKey: string): Promise<boolean> {
  const now = Date.now()
  if (_relevanceCheckEnabled !== undefined && now - _relevanceCheckAt < OWN_DOMAIN_CACHE_MS) {
    return _relevanceCheckEnabled
  }
  // 既定は有効。読めなかったときも**判定を落とす方向に倒さない**
  let enabled = true
  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/app_config?select=value&key=eq.inbound_relevance_check&limit=1`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } },
    )
    if (res.ok) {
      const rows = await res.json() as { value: string }[]
      // 行が無ければ既定 true。`'false'` と明示されたときだけ止める
      enabled = String(rows[0]?.value ?? 'true').trim().toLowerCase() !== 'false'
    }
  } catch {
    enabled = true
  }
  _relevanceCheckEnabled = enabled
  _relevanceCheckAt = Date.now()
  return enabled
}

/** app_config から own_email_domain を取得（5分キャッシュ） */
async function loadOwnEmailDomain(supabaseUrl: string, serviceKey: string): Promise<string | null> {
  const now = Date.now()
  if (_ownEmailDomain !== undefined && now - _ownEmailDomainLoadedAt < OWN_DOMAIN_CACHE_MS) {
    return _ownEmailDomain
  }
  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/app_config?select=value&key=eq.own_email_domain&limit=1`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } },
    )
    if (res.ok) {
      const rows = await res.json() as { value: string }[]
      _ownEmailDomain = rows[0]?.value?.trim() || null
    }
  } catch {
    _ownEmailDomain = null
  }
  _ownEmailDomainLoadedAt = Date.now()
  return _ownEmailDomain ?? null
}

/**
 * 駅の記載に都道府県が明記されていればそれを返す（純関数）。
 *
 * 「東武東上線 霞ヶ関駅(埼玉県)」のように書き手が県を明示しているのに、駅名からの
 * 推定がそれを上書きして誤った県を入れる実害があった（2026-08-18）。
 * 明示は推定に優先する。「埼玉」のような「県」抜きの表記にも当てる。
 */
export function extractPrefectureFromStationText(station: string | null | undefined): string | null {
  if (!station) return null
  const t = String(station)
  const hit = PREFECTURES.find((p) => t.includes(p))
  if (hit) return hit
  // 「※埼玉」「(神奈川)」など接尾辞なしの表記。北海道・東京都は上で拾えるので対象外
  const bare = PREFECTURES.find((p) => {
    const stem = p.replace(/[都道府県]$/, '')
    return stem.length >= 2 && t.includes(stem)
  })
  return bare ?? null
}

/**
 * 本文中で駅名のすぐ後ろの括弧に書かれた都道府県を返す（「瀬田駅（滋賀県大津市）」→ 滋賀県）。
 * 「京都府」のように接尾辞まで揃った県名だけを見る。「（JR京都線）」は県ではない。
 */
export function findPrefectureNextToStation(station: string | null | undefined, text: string): string | null {
  if (!station || !text) return null
  const stem = station.replace(/駅$/, '')
  if (stem.length < 1) return null
  const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`${esc}駅?[ 　]*[（(]([^）)\\n]{1,20})[）)]`, 'g')
  for (const m of text.matchAll(re)) {
    // 「東新宿駅（2027年1月頃に大分県へ転居予定）」「千葉駅（2月から滋賀県へ転居予定）」は
    // 今の居住地ではない（2026-12-03 控えで実測した食い違い4件のうち2件）
    if (/転居|引[っ]?越|移住|出身|実家|予定/.test(m[1])) continue
    const hit = PREFECTURES.find((p) => m[1].includes(p))
    if (hit) return hit
  }
  return null
}

/**
 * 駅名（"八街駅" "八街" 等）からハードコードマップで都道府県を推定する。
 * 不一致時は null を返す（同期）。
 */
export function inferPrefectureFromStation(station: string | null | undefined): string | null {
  if (!station) return null
  // 書き手が県を明記していればそれが正。推定で上書きしない
  const explicit = extractPrefectureFromStationText(station)
  if (explicit) return explicit
  for (const cand of stationNameCandidates(station)) {
    const hit = STATION_TO_PREFECTURE[cand]
    if (hit) return hit
  }
  return null
}

/**
 * 最寄駅の記載を「路線名」と「駅名」に分解する。
 *
 * メールの書き方は順序も区切りも一定しない:
 *   「西武池袋線・東長崎駅」「東久留米・西武池袋線」「JR総武線「市川」」
 *   「桜台(西武池袋線)」「横浜市営地下鉄ブルーライン　駅 三ツ沢下町」「JR京浜東北線／蕨駅」
 * 順序を仮定した個別 regex を足していくと必ず逆順の書式で破綻する
 * （2026-08-20: 「東久留米・西武池袋線」で路線名だけが最寄駅として残った）。
 *
 * そこで並び順は一切見ず、語そのものの形で素直に分類する:
 *   「〜線」「〜ライン」= 路線名 / 「〜駅」= 駅名 / どちらでもない語 = 駅名候補
 *
 * 路線名は捨てずに返す。同名駅（桜台=東京/福岡、府中=東京/広島/徳島）の
 * 都道府県を station_master で判別するのに要るため。
 */
export function parseNearestStation(raw: string | null | undefined): { station: string | null; line: string | null } {
  if (!raw) return { station: null, line: null }
  // 注記・付帯情報を落としてから、あらゆる区切り文字を空白に寄せて語に割る
  const cleaned = String(raw)
    .replace(/[※＊].*$/s, ' ')
    .replace(/徒歩[　 ]*[0-9０-９]+[　 ]*分|バス[　 ]*[0-9０-９]+[　 ]*分/g, ' ')
    .replace(/(?:都内|都内へ)?(?:常駐|出勤|リモート|通勤|勤務)可能?/g, ' ')
    .replace(/[（()）「」『』【】［\[\]］、,／/・|｜：:～]/g, ' ')
    .trim()
  const tokens = cleaned.split(/[\s　]+/).filter(Boolean)

  // 路線名（「〜線」「〜ライン」）と、駅名になり得ない事業者名・ラベル語
  const isLine = (t: string) => /(?:線|ライン)$/.test(t)
  const OPERATOR_OR_LABEL_RE = /^(?:JR[東西]?日?本?|ＪＲ|東京メトロ|都営地下鉄|都営|市営地下鉄|地下鉄|新交通|新都市交通|モノレール|ゆりかもめ|名鉄|近鉄|京王|京急|京成|東急|小田急|西武|東武|相鉄|南海|阪急|阪神|京阪|各線|駅|沿線|通勤駅|最寄|最寄り|最寄駅|最寄り駅|イニシャル|代表者)$/

  // 「小田急小田原線本厚木駅」「西武池袋線桜台」のように区切りなしで直結した表記を割る。
  // 「新線新宿」「西線９条旭山公園通」を壊さないよう、路線名側が4文字以上のときだけ割る
  // （「日本ライン今渡」は4文字以上に該当するため個別に除外する）。
  const splitConcat = (t: string): { line: string | null; station: string } => {
    if (/^日本ライン/.test(t)) return { line: null, station: t }
    const m = t.match(/^(.{4,}?(?:線|ライン))(.{2,})$/)
    return m ? { line: m[1], station: m[2] } : { line: null, station: t }
  }

  let line: string | null = null
  const stationCands: string[] = []
  for (const tok of tokens) {
    // ラベル語の判定を先に置く（「沿線」「各線」は「線」で終わるが路線名ではない）
    if (OPERATOR_OR_LABEL_RE.test(tok)) continue
    if (isLine(tok)) { line ??= tok; continue }
    const sp = splitConcat(tok)
    if (sp.line) line ??= sp.line
    stationCands.push(sp.station)
  }

  // 「〜駅」と明示された語を最優先。無ければ最初の駅名候補
  let station = stationCands.find(t => /駅$/.test(t) && t !== '駅') ?? stationCands[0] ?? null

  // 「線」を持たない公営地下鉄・新交通等の事業者名プレフィックスを剥がす
  // 例:「横浜市営地下鉄岸根公園」→「岸根公園」「埼玉新都市交通伊奈中央」→「伊奈中央」
  // ただし「地下鉄成増」「地下鉄赤塚」等、事業者名で始まる正式駅名は剥がすと別駅になるため除外する
  if (station && !/^(地下鉄成増|地下鉄赤塚|モノレール[^\s　]|ゆりかもめ[^\s　])/.test(station)) {
    const stripped = station.replace(/^.*?(市営地下鉄|地下鉄|新都市交通|モノレール|ゆりかもめ)/, '')
    if (stripped) station = stripped
  }
  return { station: station || null, line }
}

/**
 * 最寄駅の記載から「駅名そのもの」の候補を列挙する。
 *
 * 実際の記載は路線名・注記・徒歩分数が混ざる:
 *   「名鉄 犬山駅 ※愛知」「JR根岸線 港南台駅 徒歩15分」「京浜急行線　井土ヶ谷駅（徒歩5分）」
 * 全体をそのまま辞書に当てると外れ、都道府県が本文の別の県（送信元の住所等）に
 * 引きずられる実害があった（#133: 犬山駅なのに東京都）。
 * 空白で分割した各語も候補にすることで、路線名や注記が付いていても駅名を拾える。
 */
function stationNameCandidates(station: string): string[] {
  const base = String(station)
    .replace(/[※（(].*$/s, '')                    // 「※愛知」「（徒歩5分）」以降を落とす
    .replace(/徒歩\s*\d+\s*分|バス\s*\d+\s*分/g, '')
    .trim()
  const out: string[] = []
  // 「ヶ」と「ケ」は別駅のことがある（霞ヶ関=東武東上線/埼玉、霞ケ関=東京メトロ/東京）。
  // 正規化だけすると埼玉の駅が東京の駅に化けるため、原表記を先に・正規化形を後に出す。
  // 正規化形は保土ヶ谷→保土ケ谷のような表記ゆれ吸収のフォールバックとして残す。
  const push = (s: string) => {
    const raw = s.replace(/駅$/, '').replace(/\s+/g, '').trim()
    // 「JR北新地駅」のように事業者名が駅名に直結している表記も駅名だけにする。
    // 下のトークン走査は語頭が JR の語を丸ごと除外するため、glue された表記は
    // 'JR北新地' しか候補にならず辞書に当たらなかった（#183: 大阪府と判定できず）。
    // 原表記を先に出すので、これが既存の一致を横取りすることはない。
    const noOperator = raw.replace(
      /^(?:JR[東西]?日?本?|ＪＲ|都営(?:地下鉄)?|東京メトロ|市営(?:地下鉄)?|地下鉄|新交通)/, '')
    for (const k of [raw, raw.replace(/ヶ/g, 'ケ'), noOperator, noOperator.replace(/ヶ/g, 'ケ')]) {
      if (k && !out.includes(k)) out.push(k)
    }
  }
  push(base)
  // 「名鉄 犬山駅」→ 語ごとに試す。路線名（〜線/〜鉄道等）は駅名ではないので除く
  for (const tok of base.split(/[\s　、,/／]+/)) {
    if (!tok || /線$|鉄道$|電鉄$|^JR|^ＪＲ/.test(tok)) continue
    push(tok)
  }
  return out
}

/**
 * 駅名として妥当か。**station_master（8,443駅）への照合で肯定的に確かめる**。
 *
 * NGワードを足していく方式では漏れ続けた。prod 実測（2026-09-07）で最寄駅を持つ
 * 3,259人のうち 86人（2.6%）が駅でない値だった:
 *   Excelの見出し … 最終学歴7・氏6・専攻学科2・誕生日2・生年月日・路線名・取得日
 *   性別欄        … 男・男性
 *   数値セル      … 28・3
 *   地名（駅でない）… 大阪府八尾市10・沖縄4・北津軽郡2
 * 「見出しの語」を列挙し続けるのではなく、駅名の一覧に**在ること**を要求する。
 *
 * 「〇〇駅」と明記されているものは master に無くても通す（新駅・表記ゆれの取りこぼしを防ぐ）。
 * 判定は stationNameCandidates と同じ候補生成を使うので、ヶ/ケ・路線名直結・
 * 「名鉄 犬山駅」形式はそのまま吸収される。
 */
function isPlausibleStation(name: string | null | undefined): boolean {
  const v = String(name ?? '').trim()
  if (!v) return false
  if (/駅$/.test(v)) return true
  // 「JR国分寺」「都営大江戸」のように運営者名が直結しているものも見る
  const stripped = v.replace(/^(JR|ＪＲ|都営|東京メトロ|地下鉄|市営)[\s　]*/, '')
  const candidates = [...stationNameCandidates(v), ...stationNameCandidates(stripped)]
  // 「小田急小田原線本厚木」のように路線名が区切りなしで直結している表記。
  // lookupStationPrefectureFromDb と同じ「最後の『線』以降」を候補に足す
  // （足さないと実在駅を弾いてしまう。テストで検出: stationGate.test.ts）
  const cleaned = v.replace(/駅$/, '').replace(/[\s　]+/g, '')
  const lastLineIdx = cleaned.lastIndexOf('線')
  if (lastLineIdx >= 0 && cleaned.length - lastLineIdx - 1 >= 2) {
    const tail = cleaned.slice(lastLineIdx + 1)
    candidates.push(tail, tail.replace(/ヶ/g, 'ケ'))
  }
  return candidates.some(c => !!STATION_MASTER_MAP[c])
}

/**
 * station_master のスナップショット（scripts/export_station_master.mjs で書き出し・
 * デプロイ物に同梱）。実行時のDB往復（egress・レイテンシ・DB障害時の欠損）を無くすため、
 * 静的importでバンドルする。DBを更新したら export_station_master.mjs を再実行してから
 * デプロイすること（sync_extractors.mjsと同じ「DBが正・デプロイ物は生成物」の思想）。
 *
 * 駅名は全国で一意ではない（例:「府中」は広島・徳島・東京に実在）ため、
 * 1駅名につき路線ごとの{line, prefecture}を複数保持する（出典: ekidata.jp実データ）。
 * 詳細設計: docs/station_prefecture_extraction_design.md
 */
import STATION_MASTER_DATA from './station_data.json' with { type: 'json' }
interface StationMasterEntry { line: string; prefecture: string }
const STATION_MASTER_MAP = STATION_MASTER_DATA as Record<string, StationMasterEntry[]>

/**
 * station_master のスナップショットに照合して都道府県を返す。
 * ハードコードマップ（STATION_TO_PREFECTURE）にない駅のフォールバック用。
 *
 * 路線名が区切りなしで駅名の前に直結している入力（例:「小田急小田原線本厚木駅」）に対応するため、
 * ①クリーニング済みフル文字列 → ②末尾の「線」以降の部分文字列、の順で駅名候補を照合する
 * （フル文字列を先に試すことで、駅名自体に「線」を含む駅＝相鉄本線・新線新宿等を壊さない）。
 *
 * 同名駅（複数都道府県に実在）の場合:
 *   - 入力から路線名候補が取れていれば、その路線と一致するエントリの都道府県を採用する
 *   - 路線名が取れず候補が複数県にまたがる場合は、誤った県を入れるより安全側で null を返す
 *     （station_prefecture_extraction_design.md §3 の方針）
 */
async function lookupStationPrefectureFromDb(station: string | null | undefined): Promise<string | null> {
  if (!station) return null
  // 書き手が県を明記していればそれが正（駅名推定より優先）
  const explicitPref = extractPrefectureFromStationText(station)
  if (explicitPref) return explicitPref
  // ヶ/ケ は別駅のことがあるため原表記を優先し、正規化形はフォールバックに回す
  const rawCleaned = station.replace(/駅$/, '').replace(/\s+/g, '').trim()
  const cleaned = rawCleaned.replace(/ヶ/g, 'ケ')
  if (!cleaned) return null

  const lastLineIdx = cleaned.lastIndexOf('線')
  const hasLineSplit = lastLineIdx >= 0 && cleaned.length - lastLineIdx - 1 >= 2
  // 「小田急小田原線」のような路線名候補（同名駅の disambiguation に使う。取れなければ null）
  const lineNameCandidate = hasLineSplit ? cleaned.slice(0, lastLineIdx + 1) : null
  // 路線名直結（小田急小田原線本厚木）に加え、空白区切り・注記付き（名鉄 犬山駅 ※愛知）にも対応する
  const stationCandidates = [
    // 原表記（ヶのまま）を先に見る。正規化形を先に見ると霞ヶ関(埼玉)が霞ケ関(東京)に化ける
    ...(hasLineSplit ? [rawCleaned, rawCleaned.slice(lastLineIdx + 1)] : [rawCleaned]),
    ...(hasLineSplit ? [cleaned, cleaned.slice(lastLineIdx + 1)] : [cleaned]),
    ...stationNameCandidates(station),
  ].filter((v, i, a) => v && a.indexOf(v) === i)

  for (const candidate of stationCandidates) {
    const entries = STATION_MASTER_MAP[candidate]
    if (!entries || entries.length === 0) continue
    const distinctPrefs = [...new Set(entries.map((e) => e.prefecture))]
    if (distinctPrefs.length === 1) return distinctPrefs[0]
    // 同名駅で複数都道府県にまたがる: 路線名候補があれば一致するものを優先採用
    if (lineNameCandidate) {
      const match = entries.find((e) =>
        e.line && (e.line === lineNameCandidate || e.line.includes(lineNameCandidate) || lineNameCandidate.includes(e.line)))
      if (match) return match.prefecture
    }
    // 路線不明の同名駅: 候補に首都圏があればそれを採用（2026-08-08 ユーザー判断）。
    // 案件・人材の大半が首都圏のため実用性を優先（実害例: 三田駅=東京/兵庫 で null になり
    // NH の県が空になった）。首都圏同士で割れる場合（例: 同名駅が東京と埼玉）は従来どおり null
    const KANTO_PREFS = ['東京都', '神奈川県', '埼玉県', '千葉県']
    const kantoHits = distinctPrefs.filter((p) => KANTO_PREFS.includes(p))
    if (kantoHits.length === 1) return kantoHits[0]
    // 判別できない（同名駅・路線不明・首都圏でも複数）: 誤った県を入れるより安全側でnull
    return null
  }
  return null
}

/**
 * 案件の勤務地文字列から都道府県を解決する。
 *
 * 人材側は raw_profile.prefecture に都道府県まで正規化して入るのに対し、案件側は
 * work_location が生文字列（例:「東品川（最寄りは青物横丁または品川シーサイド）」）のままで、
 * マッチングRPCの `(\S+?)[都道府県]` では都道府県が取れず勤務地の配点が丸ごと死んでいた。
 * 人材側と同じ粒度に揃えるため、駅名は station_master スナップショットで都道府県に解決する。
 *
 * 優先順位: ①文字列に都道府県が含まれる → ②勤務地を駅名候補に分解して照合 → ③本文から都道府県を拾う
 */
export function splitLocationTokens(workLocation: string): string[] {
  return workLocation
    // 「最寄りは」「または」等のつなぎ語を区切りに変換してから分割する
    .replace(/(最寄り(?:駅)?は?|または|もしくは|周辺|近郊|徒歩\s*\d+\s*分|各線|駅から)/g, ' ')
    .split(/[（）()\[\]「」、,，/／・|｜\s]+/)
    .map((s) => s.replace(/駅$/, '').trim())
    .filter((s) => s.length >= 2 && s.length <= 20)
}

async function resolveProjectPrefecture(
  workLocation: string | null | undefined,
  fallbackText: string,
): Promise<string | null> {
  const loc = (workLocation ?? '').trim()
  if (loc) {
    const direct = PREFECTURES.find((p) => loc.includes(p))
    if (direct) return direct
    for (const token of splitLocationTokens(loc)) {
      const pref = await lookupStationPrefectureFromDb(token)
      if (pref) return pref
    }
  }
  // 勤務地欄が空でも、本文に「・最寄り駅：JR北新地駅（駅から 徒歩3分）」と書かれていることがある。
  // 都道府県名の走査より先にここを見る（駅名のほうが勤務地として具体的なため）。
  // 実害(#183): 勤務地欄が空・本文に県名なしの案件で、大阪府と判定できなかった。
  const nearestLine = (fallbackText ?? '').match(
    /最[　 ]*寄[　 ]*り?[　 ]*駅?[　 ]*[：:][　 ]*([^\n\r]{2,40})/)
  if (nearestLine) {
    const rawLine = nearestLine[1].trim()
    for (const token of [rawLine, ...splitLocationTokens(rawLine)]) {
      const pref = await lookupStationPrefectureFromDb(token)
      if (pref) return pref
    }
  }

  // 勤務地欄から取れない場合のみ本文を走査（出現順で最初の都道府県を採用）
  let firstIdx = Infinity
  let firstPref: string | null = null
  for (const p of PREFECTURES) {
    const idx = (fallbackText ?? '').indexOf(p)
    if (idx !== -1 && idx < firstIdx) { firstIdx = idx; firstPref = p }
  }
  return firstPref
}

/**
 * 必須スキルの重み。skill_master のカテゴリで「技術の核か、工程語か」を分ける。
 *
 * 従来は必須スキルを全て等価に扱っていたため、「基本設計・テスト・保守開発」のような
 * 工程語だけ一致した候補者が、言語が全く合わないのに上位に来ていた。
 * 営業判断では言語スキルの一致が最も重いので、カテゴリで傾斜をつける。
 */
const SKILL_CATEGORY_WEIGHT: Record<string, number> = {
  languages: 4,
  frameworks: 3,
  databases: 3,
  clouds: 3,
  infrastructures: 3,
  dwh: 3,
  libraries: 2,
  os: 2,
  tools: 2,
  design: 2,
  marketing: 2,
  certifications: 1,
  methodologies: 1,   // 基本設計・テスト・保守開発・ヘルプデスク 等
  others: 1,          // 英語 等
}
const SKILL_WEIGHT_MAX = 6

/**
 * 案件の必須スキルごとの重みを決める（AI不使用）。
 *
 * 加点の根拠:
 *   - カテゴリ（言語=4 … 工程語=1）
 *   - 年数指定あり（「Javaでの開発経験（10年程度）」）= +2。年数を書くほど重視されている
 *   - 記載順の先頭 = +1。募集要件は重要なものから書かれる
 */
export function buildSkillWeights(
  requiredSkills: string[],
  categoryOf: (skill: string) => string | null,
  requiredSkillYears: Record<string, number[]>,
): Record<string, number> {
  const out: Record<string, number> = {}
  requiredSkills.forEach((skill, i) => {
    const base = SKILL_CATEGORY_WEIGHT[categoryOf(skill) ?? 'others'] ?? 1
    const yearBonus = (requiredSkillYears[skill]?.length ?? 0) > 0 ? 2 : 0
    const orderBonus = i === 0 ? 1 : 0
    out[skill] = Math.min(base + yearBonus + orderBonus, SKILL_WEIGHT_MAX)
  })
  return out
}

/**
 * 案件本文から募集要件の必要経験年数を抽出する（例:「実務経験5年以上」→ 5）。
 *
 * マッチングの経験年数の配点は候補者側の値だけを見た絶対評価（10年以上=満点）だったため、
 * 3年で足りる案件でもベテランが機械的に上位へ来ていた。案件側の要求年数を持たせて突合する。
 */
export function extractRequiredExperienceYears(text: string): number | null {
  if (!text) return null
  const t = text.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
  // 「以上」以外に「程度」「前後」も要件表現として拾う（実例:「Javaでの開発経験（10年程度）」）。
  // 数字の直前が数字でないことを要求して「2027年2月」の "27年" を誤って拾わないようにする
  const SUFFIX = '(?:以上|程度|前後|超)'
  const patterns = [
    new RegExp(`(?:実務|開発|業務|運用|設計|IT)?経験[^\\n。]{0,14}?(?<![\\d])(\\d{1,2})\\s*年${SUFFIX}`),
    new RegExp(`(?<![\\d])(\\d{1,2})\\s*年${SUFFIX}[^\\n。]{0,14}?(?:実務|開発|業務|運用|設計|IT)?経験`),
    /経験年数[^\n]{0,6}[：:]\s*(?<![\d])(\d{1,2})\s*年/,
  ]
  // 候補者側の experience_years は IT実務経験年数なので、それと突き合わせられない
  // 年数（社会人歴・現職の在籍年数）は拾わない。
  // 実例:「所属会社で1〜2年以上の勤務経験」「社会人経験3年以上」
  const NOT_IT_EXPERIENCE = /(社会人|勤務|就業|在籍|社歴|同一企業)/
  for (const re of patterns) {
    for (const m of t.matchAll(new RegExp(re.source, 'g'))) {
      const at = m.index ?? 0
      const ctx = t.slice(Math.max(0, at - 12), at + m[0].length + 12)
      if (NOT_IT_EXPERIENCE.test(ctx)) continue
      const n = parseInt(m[1], 10)
      // 1〜40年の範囲外は誤読（バージョン番号・西暦の混入等）とみなす
      if (Number.isFinite(n) && n >= 1 && n <= 40) return n
    }
  }
  return null
}

/**
 * スキルシートのフェーズ表ヘッダー行を検出する。
 *
 * 添付スキルシート（Excel→CSV）には次のような行が含まれる:
 *   「調査分析\t要件定義\t基本設計\t詳細設計\t製造/構築\t単体試験\t総合試験\t運用試験\t保守/運用」
 * これを PROSE_ROLES マッチに含めると候補者の経験有無に関わらず
 * 要件定義/基本設計/詳細設計 等が一律に役割として登録されてしまう false positive を起こす。
 *
 * 厳密なフェーズ用語（"単体試験" "結合試験" など、通常の散文ではまず4語以上同時に登場しない語）を
 * 4 種類以上含む行のみフェーズ表ヘッダーとみなして除外する。
 */
const STRICT_PHASE_HEADER_KEYWORDS = [
  '調査分析', '要件定義', '基本設計', '詳細設計',
  '単体試験', '結合試験', '総合試験', '運用試験', '受入試験',
  '単体テスト', '結合テスト', '総合テスト', '受入テスト',
] as const

export function isPhaseTableHeader(line: string): boolean {
  if (!line) return false
  let count = 0
  for (const kw of STRICT_PHASE_HEADER_KEYWORDS) {
    if (line.includes(kw)) {
      count++
      if (count >= 4) return true
    }
  }
  return false
}

/**
 * テキストからスキルを照合して抽出する。
 *
 * @param text         照合対象テキスト
 * @param masterSkills スキルマスター一覧
 * @param options.looseCert
 *   false（デフォルト・メール本文用）:
 *     資格は certContext（「資格」見出し周辺）のみ照合。見出しがなければスキップ。
 *   true（添付ファイル用）:
 *     certContext が見つかれば優先使用。見つからない場合はフォーマット崩れを考慮して
 *     テキスト全体を対象に照合（全文fallback）。
 */
// スキル照合の正規表現コンパイルキャッシュ。1660スキル×別名ぶんの new RegExp を毎回作り直すと
// 名簿(複数人)メールでブロック数×1660回コンパイルし546タイムアウトになる実害があった（1-r.co.jp）。
// パターン文字列は term から決まり決定的なので、コンパイル済み RegExp を使い回す（挙動は不変）。
const _skillRegexCache = new Map<string, RegExp>()
function _cachedSkillRegex(pattern: string): RegExp {
  let re = _skillRegexCache.get(pattern)
  if (!re) { re = new RegExp(pattern, 'gi'); _skillRegexCache.set(pattern, re) }
  re.lastIndex = 0 // g フラグ付き .test() は lastIndex を進めるため毎回リセット
  return re
}

/**
 * skill_master の語（正式名・別名）を本文から「語として」拾う正規表現。
 *
 * ## `_` を語の一部として扱わない（2026-10-04 修正）
 *
 * 以前の末尾条件は `(?![a-zA-Z0-9_.])` で、**`_` を語の一部**として扱っていた。
 * 意図は `JAVA_HOME` / `PHP_INI` のような識別子をスキル名と誤認しないこと。
 *
 * ところが**スペースの代わりに `_` を使う送信元**がいる。控えの実測（2026-10-04）:
 *
 *   【氏 名】H.K(32歳_男性) 常駐可 … 【スキル】Java_5年8ヶ月 【単 価】60万円
 *
 * この人の `skills` 列には Java が入らず、もう1人は**スキル列が空**だった。
 * 一覧の優先スキル絞り込みから丸ごと消えるので、営業から見ると存在しない人になる。
 *
 * そこで `_` の後ろを見て分ける:
 *   - `_` + 英字/`_`  → 識別子（`JAVA_HOME`）なのでマッチさせない
 *   - `_` + 数字/日本語/文末 → 区切りとして使われているのでマッチさせる
 *
 * ⚠ 2〜3文字の英小文字（`go` 等）だけは別扱いのまま。英語の自然文と区別できないため、
 *   直後が日本語・空白・文末のときしかマッチさせない（この条件は触っていない）。
 */
export function skillTermPattern(term: string): string {
  const escaped = term.replace(/[.+*?()[\]{}\\|^$]/g, '\\$&')
  const isShortLowerAscii = /^[a-z]{2,3}$/.test(term)
  return isShortLowerAscii
    ? `(?<![a-zA-Z0-9_#])${escaped}(?=[\\s\\u3000-\\u9FFF、。！？）」』]|$)`
    : `(?<![a-zA-Z0-9_#])${escaped}(?![a-zA-Z0-9.]|_[a-zA-Z_])`
}

function extractAndRemoveSkills(
  text: string,
  masterSkills: SkillMasterEntry[],
  options: { looseCert?: boolean } = {},
): { matched: { name: string; category: string }[]; remaining: string } {
  const matched: { name: string; category: string }[] = []
  // URL をスペース化してから照合（PHP / HTTPS の false positive 防止）
  const cleanedText = stripUrlsForSkillMatching(text)
  let remaining = cleanedText
  const certContext = extractCertContext(cleanedText)
  const { looseCert = false } = options

  // 資格の照合対象テキストを決定
  // - certContext あり: 見出し周辺のみ（本文・添付共通）
  // - certContext なし + looseCert=false（本文）: スキップ
  // - certContext なし + looseCert=true（添付）: テキスト全体をfallback
  const certMatchTarget = certContext || (looseCert ? text : null)

  for (const skill of masterSkills) {
    const isCert = skill.category === 'certifications'
    if (isCert && !certMatchTarget) continue
    const matchTarget = isCert ? certMatchTarget! : remaining

    const terms = [skill.name, ...skill.aliases]
    for (const term of terms) {
      if (!term || term.length < 2) continue
      // 語境界の規則は skillTermPattern に集約した（`_` の扱いの根拠はそちらに書いてある）
      const pattern = skillTermPattern(term)

      const regex = _cachedSkillRegex(pattern)
      if (regex.test(matchTarget)) {
        matched.push({ name: skill.name, category: skill.category })
        if (!isCert) {
          remaining = remaining.replace(_cachedSkillRegex(pattern), ' ')
        }
        break
      }
    }
  }

  // Phase2: 2文字以下の短いスキルを区切り文字+隣接スキルコンテキストで補完
  const matchedNameSet = new Set(matched.map(m => m.name))
  for (const skill of masterSkills) {
    if (skill.name.length > 2) continue
    if (matchedNameSet.has(skill.name)) continue
    const escaped = skill.name.replace(/[.+*?()[\]{}\\|^$]/g, '\\$&')
    // 区切り文字に挟まれたパターン（キャッシュ利用・while前に lastIndex=0 リセット済み）
    const delimRe = _cachedSkillRegex(
      `(?:^|[,，/／・\\t\\n\\r])\\s*(${escaped})\\s*(?=[,，/／・\\t\\n\\r]|$)`,
    )
    let m: RegExpExecArray | null
    while ((m = delimRe.exec(cleanedText)) !== null) {
      const pos = m.index
      // 前後100文字に既マッチのスキルがあるか確認
      const ctx = cleanedText.slice(Math.max(0, pos - 100), pos + m[0].length + 100)
      if ([...matchedNameSet].some(n => n.length > 2 && ctx.includes(n))) {
        matched.push({ name: skill.name, category: skill.category })
        matchedNameSet.add(skill.name)
        break
      }
    }
  }

  return { matched, remaining: remaining.replace(/\s{2,}/g, ' ').trim() }
}

/**
 * 日本式スキルシートの評価テーブル（A/B/C/D/E 評価）を検出し、
 * D/E 評価（実務経験なし）のスキルを除外する。
 *
 * Excel を CSV 化すると評価行は  "Python,3,B"  や  "Python,,○,,,"  のようになる。
 * 行に [ABC] が standalone で含まれれば高評価、[DE] のみなら低評価と判定する。
 * スキルシート形式でない場合（評価行 <5 行）は入力をそのまま返す。
 *
 * ## 評価は「次の行」にも来る（2026-10-21）
 *
 * 添付は CSV ではなく `gridToFieldText` で文字にしている。3セル以上の行は
 * **1セル1行**になるので、雛形の「C言語 | A」は `C言語` と `A` の2行に分かれる。
 * 同じ行だけを見ていた頃は、評価の付いたスキルも雛形の中では全部落ちていた。
 * そこで「スキル名の行の次の行が評価」も認める（年数のセルを1つ挟む形も）。
 *
 * もう1つ、**C 言語だけが必ず残っていた**。行「C」のスキル名そのものを評価の C と
 * 読んでいたため。雛形に印刷されているだけの C が、控えの実測（2026-09-18 以降）で
 * 多数の人に付いていた。評価はスキル名を取り除いてから探す。
 * テストは src/lib/__tests__/skillRatingFilter.test.ts
 */
type RatedSkill = { name: string; category: string }
// 評価だけのセル（「A」や凡例どおりの「【A】業務の独力遂行…」）と、年数だけのセル
const RATING_CELL_RE = /^(?:[ABC]|【[ABC]】.*)$/
const DURATION_CELL_RE = /^[\d.０-９]+\s*(?:年|ヶ月|か月|ヵ月|カ月)/
function filterBySkillRating(text: string, skills: RatedSkill[]): RatedSkill[] {
  if (!text.trim() || skills.length === 0) return skills

  const lines = text.split(/\r?\n/)
  // 行に独立した A〜E の 1 文字が含まれる行数でスキルシート形式かどうか判定
  const ratingLineCount = lines.filter(l => /(?:^|,|\t)\s*[ABCDE]\s*(?:,|\t|$)/.test(l)).length
  if (ratingLineCount < 5) {
    // スキルシート形式ではない → フィルターしない
    return skills
  }

  return skills.filter(skill => {
    const escaped = skill.name.replace(/[.*+?()[\]{}\\|^$]/g, '\\$&')
    const nameRe = new RegExp(`(?<![a-zA-Z0-9_])${escaped}(?![a-zA-Z0-9_])`, 'i')
    const nameReAll = new RegExp(nameRe.source, 'gi')
    const hitIdx = lines.flatMap((l, i) => (nameRe.test(l) ? [i] : []))

    if (hitIdx.length === 0) return true // 該当行なし → 保持

    // ホワイトリスト方式: いずれかの行に明示的な A/B/C が付いている場合のみ保持
    // 空欄・D/E はいずれも除外（スキルシート形式では評価なし＝経験なしとみなす）
    return hitIdx.some(i => {
      const l = lines[i]
      // 同じ行（スキル名そのものは評価と読まない）
      if (/(?:^|,|\t)\s*[ABC]\s*(?:,|\t|$)/.test(l.replace(nameReAll, ' '))) return true
      // 次の行（1セル1行になった雛形）。長い文の次の行は偶然なので、セルらしい短い行に限る
      if (l.trim().length > 30) return false
      const next = (lines[i + 1] ?? '').trim()
      if (RATING_CELL_RE.test(next)) return true
      return DURATION_CELL_RE.test(next) && RATING_CELL_RE.test((lines[i + 2] ?? '').trim())
    })
  })
}

/**
 * 案件テキストから「スキル別の必要経験年数」を抽出する。
 *
 * 例: 「VB.netのプログラミング経験5年以上 または VB.netプログラミング経験2年以上かつ
 *      JavaまたはC#.netによるプログラミング経験5年以上」
 *   → { "VB.NET": [2, 5], "Java": [5], "C#.NET": [5] }
 *
 * 同一スキルが複数の年数で言及される場合（5年以上/2年以上）は全て配列で保持する。
 * スキル名（および skill_master のエイリアス）の直後 25 文字以内（数字・句点・改行を挟まない範囲）に
 * 現れる「N年」を要求年数とみなす。
 */
function extractRequiredSkillYears(
  text: string,
  requiredSkills: string[],
  masterSkills: SkillMasterEntry[],
): Record<string, number[]> {
  if (!text || requiredSkills.length === 0) return {}
  // 全角数字 → 半角
  const norm = text.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30))
  const aliasMap = new Map(masterSkills.map(s => [s.name, s.aliases ?? []]))
  const result: Record<string, number[]> = {}
  for (const skill of requiredSkills) {
    const terms = [skill, ...(aliasMap.get(skill) ?? [])].filter(t => t && t.length >= 2)
    const years = new Set<number>()
    for (const term of terms) {
      const escaped = term.replace(/[.+*?()[\]{}\\|^$]/g, '\\$&')
      // term の直後 25 文字以内（数字・句点・改行を挟まない）に現れる「N年」を拾う
      const re = new RegExp(`${escaped}[^。\\n0-9]{0,25}?(\\d{1,2})\\s*年`, 'gi')
      let m: RegExpExecArray | null
      while ((m = re.exec(norm)) !== null) {
        const y = parseInt(m[1], 10)
        if (y >= 1 && y <= 30) years.add(y)
      }
    }
    if (years.size > 0) result[skill] = [...years].sort((a, b) => a - b)
  }
  return result
}

/**
 * 件名から候補者内部コードを抽出する（例: "IA62", "AS400", "FE3"）
 * name=不明のとき代替名として使用
 */
function extractCandidateCode(subject: string): string | null {
  // 【直人材/ AS/400, RPG/...】のようなパターンから英数コードを抽出
  // 1〜4文字のアルファベット + 1〜3桁の数字（例: IA62, FE3, AS400, AA11）
  const codePattern = /\b([A-Z]{1,4}\d{1,3})\b/g
  const matches = [...subject.matchAll(codePattern)].map(m => m[1])
  if (matches.length > 0) return matches[0]
  return null
}


/**
 * AI不使用・正規表現で候補者名をざっくり抽出する（全AI失敗時のフォールバック用）
 * ① 「氏名：田中」「名前 佐藤」などラベル直後の値
 * ② ラベルがなければ「T・Y」「T Y」形式のイニシャル（大文字2文字＋スペースor・）のみ
 * 直後に値がなければ即 null（不明）。
 */
/**
 * 「氏名」「フリガナ」「生年月日」のような**見出し語そのもの**を人名として採らない。
 *
 * Excel の見出し行が1人の人材として登録されていた（prod 実測 2026-09-09: 3,150人中4件。
 * アドリンクスの1通では「氏名」と「フリガナ」で2人分が起きた）。
 * `looksLikeRosterName` は名簿展開の経路にしか掛からず、本文ブロックや
 * `extractNameFallback` の経路は素通りしていたので、氏名を決める2か所で共通に検閲する。
 */
/**
 * 氏名に混ざった「別項目の始まり」で切る（2026-09-17）。
 *
 * prod 実測で出ていた壊れ方（いずれも氏名のあとに別の情報が続いている）:
 *   「S.H（男性」「M.Y（女性」「OY（40歳」 … 閉じない開き括弧
 *   「S.R、日本人」                        … 区切り記号のあとに国籍
 * 捨てるとその人が一覧から消えるので、**手前までを氏名として残す**。
 *
 * ⚠ 閉じ括弧まで揃っている「NK（長野に引っ越し予定）」は stripInitialSuffix の担当で、
 *   ここでは触らない（括弧が閉じているものは切らない）。
 */
function truncateNameAtBreak(v: string): string | null {
  let s = String(v ?? '').trim()
  if (!s) return null
  // 開き括弧があるのに閉じていない → 開き括弧の手前まで
  if (/[（(]/.test(s) && !/[）)]/.test(s)) s = s.split(/[（(]/)[0]
  // 区切り記号のあとは別項目（氏名に読点やスラッシュは入らない）
  s = s.split(/[、,，／|｜]/)[0]
  s = s.trim()
  return s || null
}

/**
 * 経歴書・スキルシートの「欄の名前」を人名として採らない。
 *
 * ⚠ 語を足すときは **人名として実在しうるか** を必ず考えること。
 *   完全一致（空白とコロンを除いて ^…$）なので、「学」「望」のような
 *   1字の語を入れると本物の人名を消す。1字の語は入れない。
 */
function isLabelWordName(v: string | null | undefined): boolean {
  const s = String(v ?? '').replace(/[\s　:：]+/g, '')
  if (!s) return true
  const WORDS = [
    // 従来からあるもの（2026-09-09 prod 実測で人材になっていた見出し語を含む）
    '氏名', 'お名前', '名前', '候補者名', 'フルネーム',
    'ふりがな', 'フリガナ', 'よみがな', 'ヨミガナ', 'カナ',
    '生年月日', '年齢', '性別', '住所', '現住所', '居住地',
    '最寄駅', '最寄り駅', '沿線', '国籍',
    '経験年数', '経験', 'スキル', '保有スキル',
    '希望単価', '単価', '希望', '備考', '補足', 'コメント',
    '専攻学科', '学歴', '最終学歴', '卒業', '資格', '保有資格',
    '所属', '会社名', '企業名', '担当', '役職', '部署',
    '自己PR', 'PR', '稼働', '稼働時期', '参画時期',
    '連絡先', '電話番号', 'メールアドレス',
    'No', 'NO', 'ナンバー', '番号', '項目', '区分', '状況', 'ステータス', '新規',

    // 2026-09-18 追加。スキルシートの見出し語が氏名になっていたのを画面で発見した。
    //   実害: (株)Dearism の1通で氏名が「専門分野」。
    //   本文には ≪N.M (36歳) 男性≫ とあり extractNameFallback は "N.M" を返せていたのに、
    //   添付から拾った regexFields.name が先に採用され、見出し語が本人を押しのけていた。
    //   ここで弾けば本文のイニシャルに落ちる。
    '専門分野', '得意分野', '対応分野', '専門分野等', '専門',
    '職種', '業種', '業務', '業務内容',
    '工程', '対応工程', '担当工程', '作業工程', '担当業務',
    '開発言語', '使用言語', '言語',
    '保有技術', '技術', '開発環境', '使用環境', '環境',
    'ツール', 'フレームワーク',
    '職務経歴', '経歴', '履歴', '実績', '概要', '要約', 'サマリ', 'サマリー',
    '特記事項', '特記', '事項', '種別', '属性',
    '内容', '詳細', '情報', '一覧', 'その他', '以上',
  ]
  const lower = s.toLowerCase()
  return WORDS.some((w) => w.toLowerCase() === lower)
}

function extractNameFallback(text: string): string | null {
  const v = extractNameFallbackRaw(text)
  return v && !isLabelWordName(v) ? v : null
}

function extractNameFallbackRaw(text: string): string | null {
  // ⓪ カンマ区切りイニシャル「【氏　名】：H,I」。①のキャプチャは , を終端として扱うため
  //    ここで先に拾わないと「H」だけになり、2文字未満として捨てられる（2026-08-18）。
  //    ラベル直後に限定しているので「言語：C,C++」等を名前と誤認する危険は無い。
  const commaInitial = text.match(
    /(?:氏[　 ]*名|名[　 ]*前|イニシャル)[　 ]*[】］)）]?[　 ]*[：:][　 ]*([A-Z])[,，]([A-Z])(?![A-Za-z0-9+])/
  )
  if (commaInitial) return `${commaInitial[1]}.${commaInitial[2]}`

  // ① ラベル（氏名/名前等）の直後: 「氏名：田中」「【名前】K.M」「名前 佐藤」形式
  //    【氏　名】のように全角スペースが挟まる表記も拾う
  const labelMatch = text.match(
    /(?:【[　 ]*(?:氏[　 ]*名|名[　 ]*前)[　 ]*】[　 ]*[：:]?[　 ]*|(?:氏名|名前|候補者名?|お名前|フルネーム|ご氏名)[　 ]?[：:][　 ]?)([^\n\r】、。,　 ]{1,20})/
  )
  if (labelMatch) {
    const v = labelMatch[1].trim()
    if (v && v.length >= 2) return v
  }

  // ①' 行頭の「イニシャル＋記号＋地名」表記（「YT☆福岡」「SY＠牛久」「YM＠鎌ヶ谷」）。
  //     区切りの無い大文字2文字は技術語（VC/VB/SQL/PM 等）と区別できないため、
  //     ☆＠等の記号が続く行頭表記に限って氏名として拾う。
  //     実害: 「YT☆福岡（弊社個人事業主）」の1名メールで本人が氏名なしになり、
  //     同送の名簿リンクから展開された別人3名だけが登録された（2026-08-21）。
  const markedInitial = text.match(/(?:^|[\n\r])[　 ]*[■●▪▶・]?[　 ]*([A-ZＡ-Ｚ]{2,3})[☆★＠@＃#※]/)
  if (markedInitial) {
    return markedInitial[1].replace(/[Ａ-Ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  }

  // ①'' 行頭の連番名簿の見出し（「1．ＢＢＫ（最寄駅：JR総武線・津田沼駅）」）。
  //     splitMultiCandidateBody が人の境目に使うのと同じ形だけを氏名として拾う
  //     （括弧の中が最寄駅・年齢・性別であることまで要求するので、
  //      「1．Java（5年）」のような技術の列挙は氏名にならない）。
  const numbered = text.match(NUMBERED_PERSON_NAME_RE)
  if (numbered) {
    return numbered[1].replace(/[Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  }

  // ② イニシャル: 大文字2文字の間にスペース・・.のいずれか（例: T・Y / T Y / K.M）
  // 直後が英数字でなければマッチ（】 _ スペース 末尾 等）
  // 地名・国名略称（例: 「アメリカC.A.」＝カリフォルニア州）を候補者名として誤認識しないよう除外
  const KNOWN_PLACE_ABBR = new Set(['CA', 'NY', 'UK', 'US', 'DC', 'LA', 'UAE', 'EU'])
  // 「C・C++」「C・C#」は言語の列挙（2026-12-03 件名「C・C++・Python」が氏名「C・C」になった）
  const initialRe = /\b([A-Z][　 ・.][A-Z])(?![a-zA-Z0-9+#＋＃])/g
  let initialMatch: RegExpExecArray | null
  while ((initialMatch = initialRe.exec(text)) !== null) {
    const normalized = initialMatch[1].replace(/[　 ・.]/g, '')
    if (KNOWN_PLACE_ABBR.has(normalized)) continue
    return initialMatch[1]
  }

  return null
}

/**
 * フィールド抽出ヘルパー（Phase0〜3）
 *
 * Phase0  本文ブロック絞り込み: 空行でブロック分割 → ラベルを含むブロック内で先に同行検索
 * Phase1  本文・ファイル名 全体 同一行: `ラベル[SEP]値`
 * Phase2a 添付テキスト 同一行         : `ラベル[SEP+カンマ]値`
 * Phase2b 添付テキスト 次行/テーブル  :
 *   - テーブル形式（CSV/TSV ヘッダ行）: ラベルの列インデックスで次行の対応セルを取得
 *   - 非テーブル形式: ラベルのみ行の直後行を取得
 * Phase3  全テキスト 単一半角SP区切り : 値が phase3MinLen 文字以上のみ採用
 *
 * 区切り文字 SEP: ：: \t 全角SP×1+ 半角SP×2+  （Phase0〜3共通）
 * 添付追加   ,，                                （Phase2a/2b追加）
 * 単独スペース                                  （Phase3のみ）
 */
/**
 * ラベル文字列に「単　価」「氏　名」のような全角・半角スペース挿入があってもマッチするよう、
 * 各文字の間に `[　 ]*` を挟んだ正規表現用文字列に変換する。
 *
 * メタ文字（? * + 等）は前文字に対する量指定子のため、メタ文字の直前には `[　 ]*` を挟まない。
 * メタ文字の直後には挟む（例: `最寄り?駅` → `最[　 ]*寄[　 ]*り?[　 ]*駅` で「最　寄り　駅」も拾える）。
 */
function flexLabel(label: string): string {
  const META = /[.*+?()[\]{}\\|^$]/
  let result = ''
  for (let i = 0; i < label.length; i++) {
    const ch = label[i]
    const isMeta = META.test(ch)
    result += isMeta ? ch : ch.replace(/[.*+?()[\]{}\\|^$]/g, '\\$&')
    if (i < label.length - 1) {
      const next = label[i + 1]
      const nextIsMeta = META.test(next)
      if (!nextIsMeta) result += '[　 ]*'
    }
  }
  return result
}

// Phase2bで「ラベルのみ行の直後行」を値として拾う際、直後行がこれら他フィールドの
// ラベル行（例:「年齢：31」）だった場合に誤ってその値を採用しないためのガード
/** 単独値の希望単価: XX万円以上 / XX万/月 / XX万程度。
 *  **スラッシュは全角も受ける。**「希望 57万／月（精算要）」が取れず、
 *  単価が丸ごと「希望案件」に化けていた（2026-09-14・ローカル控えとの突合で発覚） */
const RATE_STANDALONE_RE = /(\d{2,3})\s*万\s*円?(?:以上|[\/／]月|程度|台)/
/** 「・Ｉ．Ｙ（男性）」形式: 括弧の中に**性別だけ**があり、年齢は別の行にある。
 *  既存パターンは全て「括弧内に年齢と性別が揃っている」前提で、この形を拾えなかった。
 *  本番は氏名を「H」という別人の値で登録していた（2026-09-14 発覚） */
const NAME_GENDER_ONLY_RE =
  /(?:^|\n)[ 　]*[■●◆▶◇★※▼▪→・･]?[ 　]?([^\d\s　（(\n【]{1,20})[ 　]?[（(](男性|女性|男|女)[）)]/m
/** 名前と離れた行に単独で書かれた年齢（「51才」「45歳」）。
 *  「20代」「30歳以上」を年齢として拾わないよう直後を見る */
const AGE_ALONE_RE = /(?:^|[\s　（(])(\d{2})[才歳](?![以上代半])/m

const OTHER_LABEL_LINE_RE =/^[　 ]*(?:フリガナ|ふりがな|氏名|名前|お名前|年齢|性別|最寄駅|最寄り駅|最終学歴|学歴|現住所|住所|居住地|経験年数|経験|希望単価|希望月額|単価|希望稼働|稼働希望|参画時期|稼働時期|開始時期|自己PR|保有資格|資格|国籍)[　 ]?[：:]/

function extractFieldTwoPhase(
  labels: string[],
  bodyText: string,
  attachText: string,
  validate?: (v: string) => boolean,
  maxLen = 30,
  phase3MinLen = 3,
): string | null {
  const esc = labels.map(flexLabel).join('|')
  // 区切り文字。
  //   - 】 を含めることで「【単　価】65万」のような囲み記号ラベル直後に値が続くフォーマットも拾える。
  //   - ラベル直後（または半角スペース許容）にのみ ] として作用するため、本文中の単独「】」は誤検出しない。
  const SEP     = `(?:[：:\\t\\]】◆◇●■▼★]|　+| {2,})`
  const SEP_ATT = `(?:[：:\\t\\],，】◆◇●■▼★]|　+| {2,})`

  // ◆氏名◆ / ●名前● 等のデコレータ文字でラベルが囲まれているケースを正規化
  // 「◆氏名◆\nSS」→「氏名\nSS」、「◆氏名◆：SS」→「氏名：SS」
  const DECO_RE = /[◆◇●■▼★◎※▪]+([^◆◇●■▼★◎※▪\n]{1,30})[◆◇●■▼★◎※▪]+/g
  const normalBody   = bodyText.replace(DECO_RE,   (_, inner) => inner.trim())
  const normalAttach = attachText.replace(DECO_RE, (_, inner) => inner.trim())

  const check = (v: string, minLen = 1): string | null => {
    const t = v.trim().replace(/[　 ]+$/, '')
    if (!t || t.length < minLen || t.length > maxLen) return null
    if (validate && !validate(t)) return null
    return t
  }

  const rSameLine = (sep: string) =>
    // (?:（...）|(...))? — 全角括弧（氏名（フリガナ））と半角括弧（氏名(ｲﾆｼｬﾙ)）の両方を許容
    new RegExp(`(?:${esc})(?:[（(][^）)]{1,20}[）)])?[　 ]?${sep}[　 ]?[：:]?[　 ]?([^\\n,，]{1,${maxLen}})`, 'i')

  // ── Phase0: 本文ブロック絞り込み ──────────────────────────────
  // 空行2行以上でブロック分割し、ラベルを含む最初のブロック内で同行検索
  const bodyBlocks = normalBody.split(/\n{2,}/)
  if (bodyBlocks.length > 1) {
    const labelPresent = new RegExp(`(?:${esc})`, 'i')
    const block = bodyBlocks.find(b => labelPresent.test(b))
    if (block && block !== normalBody) {
      const m = block.match(rSameLine(SEP))
      if (m) { const v = check(m[1]); if (v) return v }
    }
  }

  // ── Phase1: 本文 全体 同一行 ──────────────────────────────────
  const mBody = normalBody.match(rSameLine(SEP))
  if (mBody) { const v = check(mBody[1]); if (v) return v }

  // ── Phase1b: 本文 次行（◆氏名◆\n値 等のデコレータ付きラベル対応） ──
  {
    // ラベル直後の括弧書き注釈（「氏 名（ﾌﾘｶﾞﾅ）」等）も許容してからラベル単独行と判定する
    const labelOnly1b = new RegExp(`^[　 ]*[■●▪▶【]?[　 ]?(?:${esc})(?:[（(][^）)]{1,20}[）)])?[　 ]?[】：:,，]?[　 ]*$`, 'i')
    const bodyLines = normalBody.split(/\r?\n/)
    for (let i = 0; i < bodyLines.length - 1; i++) {
      if (!labelOnly1b.test(bodyLines[i])) continue
      for (let j = i + 1; j < Math.min(i + 3, bodyLines.length); j++) {
        const v = check(bodyLines[j])
        if (v) return v
      }
    }
  }

  if (normalAttach.trim()) {
    // ── Phase2a: 添付 同一行 ──────────────────────────────────
    const mAtt = normalAttach.match(rSameLine(SEP_ATT))
    if (mAtt) { const v = check(mAtt[1]); if (v) return v }

    // ── Phase2b: 添付 次行 / テーブル構造 ────────────────────
    const lines = normalAttach.split(/\r?\n/)
    const labelExact = new RegExp(`^(?:${esc})$`, 'i')   // 完全一致（テーブルヘッダ用）
    // ラベル直後の括弧書き注釈（「氏 名（ﾌﾘｶﾞﾅ）」等）も許容
    const labelOnly  = new RegExp(`^[　 ]*(?:${esc})(?:[（(][^）)]{1,20}[）)])?[　 ]?[：:,，]?[　 ]*$`, 'i') // ラベルのみ行

    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i]
      const labelPresent = new RegExp(`(?:${esc})`, 'i')
      if (!labelPresent.test(line)) continue

      // テーブル形式: カンマ or タブ区切りで複数セルある場合
      const sep = line.includes('\t') ? /\t/ : /,/
      const headers = line.split(sep).map(h => h.trim())
      if (headers.length > 1) {
        const colIdx = headers.findIndex(h => labelExact.test(h))
        if (colIdx !== -1) {
          // ヘッダ行確定 → 次のデータ行の同列セルを取得
          for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
            const dataLine = lines[j].trim()
            if (!dataLine) continue
            const cells = dataLine.split(sep).map(c => c.trim())
            if (cells[colIdx]) {
              const v = check(cells[colIdx])
              if (v) return v
            }
            break // データ行は1行のみ試行
          }
          continue
        }
      }

      // 非テーブル: ラベルのみ行の直後行
      // ※ Excelの結合セル崩れ等で本来の値が失われ「ラベルのみ行」になった場合、
      //   直後行が「別の既知ラベル：値」（例:「年齢：31」）だと誤って自分の値として
      //   拾ってしまう（実例: 氏名の値が「年齢：31」になる）。次行が他フィールドの
      //   ラベル行なら、このラベルの値は取得不可として諦める。
      if (labelOnly.test(line)) {
        for (let j = i + 1; j < Math.min(i + 3, lines.length); j++) {
          if (OTHER_LABEL_LINE_RE.test(lines[j])) break
          const v = check(lines[j])
          if (v) return v
        }
      }
    }
  }

  // ── Phase3: 単一半角スペース区切り（最終フォールバック） ──────
  const allText = normalBody + '\n' + normalAttach
  const rSingle = new RegExp(`(?:${esc}) ([^ \\t,，\\n　]{1,${maxLen}})`, 'i')
  const mSingle = allText.match(rSingle)
  if (mSingle) { const v = check(mSingle[1], phase3MinLen); if (v) return v }

  return null
}

const PREFECTURES = [
  '北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県',
  '茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県',
  '新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県',
  '静岡県','愛知県','三重県','滋賀県','京都府','大阪府','兵庫県',
  '奈良県','和歌山県','鳥取県','島根県','岡山県','広島県','山口県',
  '徳島県','香川県','愛媛県','高知県','福岡県','佐賀県','長崎県',
  '熊本県','大分県','宮崎県','鹿児島県','沖縄県',
]

/**
 * AI抽出が空だった項目を正規表現で2段階補完する（人材メール用）。
 * bodyText = 件名+本文+ファイル名、attachText = 添付テキスト。
 */
function extractCandidateFieldsRegex(
  bodyText: string,
  attachText: string,
): {
  name: string | null
  age: number | null
  gender: string | null
  nationality: string | null
  nearestStation: string | null
  /** 最寄駅と併記された路線名。同名駅の都道府県判別に使う（保存はしない） */
  nearestStationLine: string | null
  prefecture: string | null
  experienceYears: number | null
  // 「経験年数：」「実務経験：」等の専用ラベルからの明示的な自己申告値かどうか。
  // trueの場合、Excel添付の日付スパン推定（前職期間等を含み過大評価しやすい）で
  // 安易に上書きしないための判定に使う。
  experienceYearsIsDedicated: boolean
  desiredRate: string | null
  availableFrom: string | null
  desiredProject: string | null
  fromCompany: string | null
  nameSkillYears: Record<string, number> | null
} {
  // ── 氏名 ──────────────────────────────────────────────────────
  // Phase3 は日本語の姓名（2文字〜）も有効なので phase3MinLen=2
  // Excel添付のヘッダ行「氏名,年齢,性別...」から Phase2a が「年齢」等を拾う誤抽出を防ぐため
  // フィールドラベル名として一般的な語は名前として採用しない
  const NAME_FIELD_LABELS = /^(年齢|性別|住所|スキル|経験|希望|単価|国籍|備考|資格|学歴|連絡先|電話|メール|生年|誕生|担当|会社|企業|所属|役職|部署|稼働|稼動|勤務|現住所|最寄|最寄り|駅名|沿線|フリガナ|ふりがな|読み|備考欄|コメント|評価|合計|レベル|スコア|期間|開始|終了|工程|規模|人数|契約|派遣|フリー|正社員|アルバイト|パート)$/
  let rawName = extractFieldTwoPhase(
    ['氏名等','氏名','名前','候補者名','お名前','フルネーム','ご氏名','氏　名','技術者名','技術者氏名','イニシャル'],
    bodyText, attachText,
    // 「性　別」「氏　名」のように全角スペースを挟んで表記されたラベル語も除外対象にする
    // （Excel結合セル崩れで隣の「性別」ラベル自体を氏名の値として誤って拾うケース）
    v => v.length >= 2 && !/^\d+$/.test(v) && !NAME_FIELD_LABELS.test(v.replace(/[\s　]/g, '')),
    40,
    2,
  )
  // カンマ区切りイニシャル補完: extractFieldTwoPhase は , を終端文字として扱うため
  // 「名前：M,T（23）」→ rawName=null になる。元テキストで「X,Y」を探してドット形式に補完。
  if (!rawName) {
    // 「【氏　名】：H,I」のようにラベルが【】で囲まれる形が多いため閉じ括弧を許す。
    // ラベル直後に限定しているので「言語：C,C++」等を名前と誤認する危険は無い
    const commaInitialM = (bodyText + '\n' + attachText).match(
      /(?:氏名等|氏名|名前|候補者名?|お名前|フルネーム|ご氏名|氏[　 ]*名|名[　 ]*前)[　 ]*[】］)）]?[　 ]*[：:][　 ]*([A-Z])[,，]([A-Z])(?![A-Za-z0-9+])/
    )
    if (commaInitialM) rawName = `${commaInitialM[1]}.${commaInitialM[2]}`
  }
  // 末尾コロン除去後に NAME_FIELD_LABELS に該当するものを除外（例: 「性別：」→ null）(#92)
  if (rawName) {
    const strippedColon = rawName.replace(/[：:　\s]+$/, '').trim()
    if (NAME_FIELD_LABELS.test(strippedColon.replace(/[\s　]/g, ''))) rawName = null
  }
  // 値全体が「ラベル：値」形式で、ラベル部分が個人情報ラベルの場合も除外
  // （例: 隣接する別ラベル行を氏名の値として誤って拾った「性別：男」等）
  if (rawName) {
    const labelPrefixMatch = rawName.match(/^([^\s　：:]{1,10})[：:]/)
    if (labelPrefixMatch && NAME_FIELD_LABELS.test(labelPrefixMatch[1])) rawName = null
  }
  // テンプレートプレースホルダー「イニシャル（性別、年齢）」等を名前として採用しない (#92)
  if (rawName && /^イニシャル/.test(rawName.trim())) rawName = null
  // 先頭の区切り文字（：: 等）を除去（「：T.B（27）」→「T.B（27）」）
  let cleanedName = rawName ? rawName.replace(/^[：:\s　]+/, '').trim() || null : null
  // イニシャル後の余分な説明文を除去:
  //   "N.S顧客折衝～ベンダー調整可能なエンジニア！" → "N.S"
  //   "NK（長野に引っ越し予定）" → "NK"
  //   "K.Y　サブリーダーあり" → "K.Y"
  // 条件: イニシャルパターン（X.Y / XX）が先頭にあり、全体がイニシャルより明らかに長い場合のみ
  // ただし「A.S（25）男性」のような年齢・性別の構造化情報は「余分な説明文」ではないため
  // 除去対象から除外する（除去すると直後の年齢・性別抽出が丸ごと失敗し、経験年数の
  // 年齢フォールバックも効かなくなる致命的な事故になる）
  //
  // ⚠ stripInitialSuffix は「：」以降を丸ごと落とすことがある。
  //   実データ:「【名 前】TS：57才(男性)」→ "TS"。切ったあとを見ると性別が消えている。
  //   2026-09-17 の名簿採点で、ウェブボルトの3人メールが**全員 gender が null** だった。
  //   stripInitialSuffix 側に「年齢・性別が続くなら切らない」を足すと、今度は
  //   氏名が "TS：57才" になってしまう（括弧の外の "：57才" は別の規則が落とさない）。
  //   そこで **氏名は切ったあと・年齢と性別は切る前** から取る。
  const nameBeforeStrip = cleanedName || ''
  if (cleanedName) cleanedName = stripInitialSuffix(cleanedName)
  // 名前から年齢・性別を抽出して除去
  // パターン1: (34歳/男性) (34才/女性) - スラッシュ区切り一体型
  // パターン2: 56才(男性) - 分離型
  let age: number | null = null
  let gender: string | null = null
  let nameStripped = cleanedName || ''
  /** 年齢・性別を探す元テキスト（氏名の書き換えには使わない） */
  const ageGenderSrc = nameBeforeStrip || nameStripped
  // パターンA: (26歳/男性) (26歳/男性/日本) (26歳：男性) — 年齢が先・末尾に/国籍等があっても可
  const agGenderUnified = nameStripped.match(/[\(（](\d{2})[才歳][ 　]*[/／：:・．][ 　]*(男性|女性|男|女)(?:[/／]([^)）]*))?[\)）]/)
  // パターンB: (男性/40歳) (女性/34歳) (男性：51歳) — 性別が先、/や：区切り
  // 「（男性/48歳、中国）」のように括弧内に国籍が続く形式にも対応
  const genderAgeUnified = !agGenderUnified ? nameStripped.match(/[\(（](男性|女性|男|女)[ 　]*(?:[/／：:・．][ 　]*|[ 　]+)(\d{2})[才歳](?:[、,\/／]([^)）]{1,15}))?[\)）]/) : null
  let nationality: string | null = null
  if (agGenderUnified) {
    age = parseInt(agGenderUnified[1], 10)
    gender = agGenderUnified[2]
    if (agGenderUnified[3]?.trim()) nationality = agGenderUnified[3].trim()
    nameStripped = nameStripped.replace(/[\s　]?[\(（]\d{2}[才歳][ 　]*[/／：:・．][ 　]*(?:男性|女性|男|女)(?:[/／][^)）]*)?[\)）]/, '').trim()
  } else if (genderAgeUnified) {
    gender = genderAgeUnified[1]
    age = parseInt(genderAgeUnified[2], 10)
    if (genderAgeUnified[3]?.trim() && !nationality) nationality = genderAgeUnified[3].trim()
    nameStripped = nameStripped.replace(/[\s　]?[\(（](?:男性|女性|男|女)[ 　]*(?:[/／：:・．][ 　]*|[ 　]+)\d{2}[才歳](?:[、,\/／][^)）]{1,15})?[\)） ]/, '').trim()
  } else {
    // スペースなしで括弧が直後に来るケース: YS(26歳) → スペース不要で拾う
    const ageMatch = nameStripped.match(/[\s　]?[\(（](\d{2})[才歳][\)）]?/)
    if (ageMatch) {
      age = parseInt(ageMatch[1], 10)
      nameStripped = nameStripped.replace(/[\s　]?[\(（]\d{2}[才歳][\)）]?/, '').trim()
    }
    const genderMatch = nameStripped.match(/[\s　]?[\(（](男性|女性|男|女)[\)）]/)
    if (genderMatch) {
      gender = genderMatch[1]
      nameStripped = nameStripped.replace(/[\s　]?[\(（](?:男性|女性|男|女)[\)）]/, '').trim()
    }
    // 括弧なしで末尾に gender が残るケース: K.T（32才）女性 → K.T
    if (gender === null) {
      const bareGenderMatch = nameStripped.match(/[ 　]?(男性|女性|男|女)$/)
      if (bareGenderMatch) {
        gender = bareGenderMatch[1]
        nameStripped = nameStripped.replace(/[ 　]?(?:男性|女性|男|女)$/, '').trim()
      }
    }
    // 括弧付き2桁数字（才歳なし）の年齢除去: T.N（34）→ T.N（CyTech等の形式）
    if (age === null) {
      const bareAgeMatch = nameStripped.match(/[\s　]?[\(（](\d{2})[\)）]/)
      if (bareAgeMatch) {
        age = parseInt(bareAgeMatch[1], 10)
        nameStripped = nameStripped.replace(/[\s　]?[\(（]\d{2}[\)）]/, '').trim()
      }
    }
  }

  // stripInitialSuffix が落としたぶんを、切る前の文字列から拾い直す。
  // 「TS：57才(男性)」は切ると "TS" になり、上のどの規則も性別に届かない。
  // 氏名（nameStripped）には触らない。拾うのは年齢と性別だけ
  if (gender === null) {
    const g = ageGenderSrc.match(/[\(（](男性|女性)[\)）]|[ 　](男性|女性)(?:[ 　]|$)/)
    if (g) gender = g[1] ?? g[2]
  }
  if (age === null) {
    const a = ageGenderSrc.match(/(?<!\d)(\d{2})[才歳]/)
    // 名前欄に紛れた数字を年齢にしないよう、人として有り得る範囲だけ採る
    if (a && Number(a[1]) >= 18 && Number(a[1]) <= 80) age = parseInt(a[1], 10)
  }

  // ── 独立した「年齢：」「性別：」ラベルからのフォールバック ──────────
  // 名前欄に年齢・性別が併記されず、別フィールドとして分離している経歴書
  // （例: 「氏名：IH」「年齢：24歳」「性別：女」が別々のラベルにある形式）向け。
  // 上記の名前直後括弧パターンで取得できなかった場合のみ試みる。
  if (age === null) {
    const ageFieldRaw = extractFieldTwoPhase(
      ['年齢', '年令', '満年齢'],
      bodyText, attachText,
      v => /^\d{2,3}[\s　]*[歳才]?$/.test(v.trim()),
      10, 1,
    )
    if (ageFieldRaw) {
      const ageNum = parseInt(ageFieldRaw.replace(/[歳才\s　]/g, '').trim(), 10)
      if (!isNaN(ageNum) && ageNum >= 15 && ageNum <= 90) age = ageNum
    }
  }
  if (gender === null) {
    const genderFieldRaw = extractFieldTwoPhase(
      ['性別'],
      bodyText, attachText,
      v => /^(男性|女性|男|女)$/.test(v.trim()),
      6, 1,
    )
    if (genderFieldRaw) gender = genderFieldRaw.trim()
  }

  // ── 名前後ろのスキル経験年数 (#79) ──────────────────────────────
  // 「K.T（Java 5年 / Python 3年）」のように名前の後ろ括弧にスキル年数が含まれるケース
  // 括弧内に「スキル名 X年」が1つ以上あれば nameSkillYears に抽出して括弧を除去
  let nameSkillYears: Record<string, number> | null = null
  {
    const skillYearBracket = nameStripped.match(/[\(（]([^)）]{3,80})[\)）]$/)
    if (skillYearBracket) {
      // ` / ` や `・` `、` `,` で区切られた各エントリを個別にパース
      const parts = skillYearBracket[1].split(/\s*[\/／・、,]\s*/)
      const entries: Record<string, number> = {}
      for (const part of parts) {
        const m = part.trim().match(/^(.+?)[ 　]+(\d+(?:\.\d+)?)\s*年/)
        if (m) {
          const skillName = m[1].trim()
          const yrs = parseFloat(m[2])
          if (skillName && yrs > 0 && yrs <= 50) entries[skillName] = Math.round(yrs * 12)
        }
      }
      if (Object.keys(entries).length > 0) {
        nameSkillYears = entries
        nameStripped = nameStripped.replace(/[\s　]?[\(（][^)）]{3,80}[\)）]$/, '').trim()
      }
    }
  }

  // ── ラベルなし 名前+年齢+性別 フォールバック ─────────────────────
  // 「■C-TN（44歳 / 男性）」のようにラベルなしで氏名・年齢・性別が記載されている場合
  // name/age/gender のいずれかが未取得なら全文スキャンで補完する
  // 数字のみになった名前は不明扱い（例: 氏名：0004 → null）(#67)
  let name: string | null = (nameStripped && !/^\d+$/.test(nameStripped)) ? nameStripped : null
  let bracketStation: string | null = null
  if (!name || age === null || gender === null) {
    const allTextForName = bodyText + '\n' + attachText
    // 行頭デコレータ（任意）＋名前＋（年齢 / 性別）パターン — 年齢先
    const noLabelPat = /(?:^|\n)[ 　]*[■●◆▶◇★※▼▪→]?[ 　]?([^\d\s　（(\n【]{1,20})[ 　]?[（(](\d{2})[才歳][ 　]*[/／：: ][ 　]*(男性|女性|男|女)(?:[/／][^)）]*)?[）)]/m
    // 行頭デコレータ（任意）＋名前＋（性別 / 年齢）パターン — 性別先
    const noLabelPatGF = /(?:^|\n)[ 　]*[■●◆▶◇★※▼▪→]?[ 　]?([^\d\s　（(\n【]{1,20})[ 　]?[（(](男性|女性|男|女)[ 　]*[/／][ 　]*(\d{2})[才歳][）)]/m
    const nlM = allTextForName.match(noLabelPat)
    const nlMGF = !nlM ? allTextForName.match(noLabelPatGF) : null
    // 【YY、46歳、男性、馬橋駅、弊社正社員】 形式（全情報をカンマ区切りで1行に記載）
    const bracketPat = /【([^\d、,】]{1,15})、(\d{1,3})[才歳]、(男性|女性)、([^、】]{2,20}?)(?:、[^】]*)?】/
    const nlBracket = (!nlM && !nlMGF) ? allTextForName.match(bracketPat) : null
    if (nlM) {
      // [氏名]OY のような半角ブラケットラベル前置きを除去
      if (!name)           name   = (nlM[1].trim().replace(/^\[[^\]]{1,10}\]/, '') || null)
      if (age === null)    age    = parseInt(nlM[2], 10)
      if (gender === null) gender = nlM[3]
    } else if (nlMGF) {
      if (!name)           name   = (nlMGF[1].trim().replace(/^\[[^\]]{1,10}\]/, '') || null)
      if (gender === null) gender = nlMGF[2]
      if (age === null)    age    = parseInt(nlMGF[3], 10)
    } else if (nlBracket) {
      if (!name)           name   = nlBracket[1].trim() || null
      if (age === null)    age    = parseInt(nlBracket[2], 10)
      if (gender === null) gender = nlBracket[3]
      // 4番目の要素が駅名であれば nearestStation にも設定（後でoverrideされる可能性あり）
      if (nlBracket[4]?.includes('駅')) bracketStation = nlBracket[4].trim()
    }
    // 「・Ｉ．Ｙ（男性）」形式: 括弧の中に**性別だけ**があり、年齢は別の行にある。
    // 既存パターンは全て「括弧内に年齢と性別が揃っている」前提で、この形を拾えず
    // 氏名も性別も落ちていた（2026-09-14・ローカル控えとの突合で発覚。
    // 本番は氏名を「H」という別人の値で登録していた）。
    // 行頭の「・」も装飾として認める。
    if (!name || gender === null) {
      const ngM = allTextForName.match(NAME_GENDER_ONLY_RE)
      if (ngM) {
        if (!name) name = ngM[1].trim() || null
        if (gender === null) gender = ngM[2]
      }
    }
    // 年齢が名前と離れた行に単独で書かれている形式（「51才」「45歳」）。
    // 「20代」「30歳以上」を年齢として拾わないよう直後を見る
    if (age === null) {
      const ageAlone = allTextForName.match(AGE_ALONE_RE)
      if (ageAlone) {
        const n = parseInt(ageAlone[1], 10)
        if (n >= 18 && n <= 75) age = n
      }
    }

    // ≪名前 (年齢歳) 性別≫ 形式（Dearism等の「≪≫」デリミタ形式）(#94)
    if (!name || age === null || gender === null) {
      const dearismPat = /≪([^≪≫（(\n]{1,20}?)[ 　]*[（(](\d{2})[才歳][）)][ 　]*(男性|女性|男|女)/
      const nlD = allTextForName.match(dearismPat)
      if (nlD) {
        if (!name)           name   = nlD[1].trim() || null
        if (age === null)    age    = parseInt(nlD[2], 10)
        if (gender === null) gender = nlD[3]
      }
    }
    // 「■MM（石川町）男性・57歳」形式（括弧内は駅名で年齢・性別ではなく、
    // 性別・年齢は括弧の外に「・」区切りで続く）
    if (!name || age === null || gender === null) {
      const stationParenPat = /(?:^|\n)[ 　]*[■●◆▶◇★※▼▪→]?[ 　]?([A-Za-zＡ-Ｚａ-ｚ]{1,10})[　 ]?[（(][^)）\d]{1,15}[）)][　 ]*(男性|女性|男|女)[・･][　 ]*(\d{2})[才歳]/m
      const nlSP = allTextForName.match(stationParenPat)
      if (nlSP) {
        if (!name)           name   = nlSP[1].trim() || null
        if (gender === null) gender = nlSP[2]
        if (age === null)    age    = parseInt(nlSP[3], 10)
      }
    }
    // 括弧なし「名前　N歳性別」形式（例: "MK_S　48歳男"）— 区切り文字が空白のみで
    // 括弧・記号を一切伴わない場合。行頭の非空白トークンを名前候補として採用する
    if (age === null || gender === null) {
      const bareAgeGenderPat = /(?:^|\n)[ 　]*([^\d\s　\n]{1,20})[　 ]+(\d{2})[才歳][　 ]?(男性|女性|男|女)/m
      const nlBare = allTextForName.match(bareAgeGenderPat)
      if (nlBare && !NAME_FIELD_LABELS.test(nlBare[1].trim())) {
        if (!name)           name   = nlBare[1].trim() || null
        if (age === null)    age    = parseInt(nlBare[2], 10)
        if (gender === null) gender = nlBare[3]
      }
    }
  }

  // 国籍 — 名前括弧内: （中国籍）（外国籍）（日本）等を抽出・除去
  if (!nationality) {
    const natInName = nameStripped.match(/[\s　]?[\(（]([^)）\d]{1,15}[籍人国])[\)）]/)
    if (natInName) {
      nationality = natInName[1].trim()
      nameStripped = nameStripped.replace(/[\s　]?[\(（][^)）\d]{1,15}[籍人国][\)）]/, '').trim()
    }
  }
  // 国籍 — 名前外 ※XX籍 / ※外国籍 パターン（括弧なし）
  if (!nationality) {
    nationality = extractNationalityMark(bodyText + '\n' + attachText)
  }
  // 国籍除去後のnameStrippedで上書き（フォールバックで取得済みなら維持）
  name = name || nameStripped || null
  // ※XX籍（在日N年）等が name に残っている場合は除去（#72）
  // 例: "A.E ※ナイジェリア籍（在日37年）" → "A.E"
  if (name) {
    name = name.replace(/[\s　]?[※＊\*][ 　]?[^\s,、。（）「」【】\t]{1,20}[籍国人](?:（[^）]*）)?/g, '').trim() || null
  }

  // ── 名前後処理: 残留汚染パターンを除去 ──────────────────────────
  // スラッシュ区切りで年齢が続くパターンを除去（例: "K.Y / 40歳 / 男性 / ベトナム籍" → "K.Y"）
  if (name) {
    const slashAgeM = name.match(/^([^/／]+?)[ 　]*[/／][ 　]*\d{1,2}[才歳]/)
    if (slashAgeM) {
      const beforeSlash = slashAgeM[1].trim()
      // スラッシュ前が1文字以上かつ数字のみでなければ名前として採用
      if (beforeSlash.length >= 1 && !/^\d+$/.test(beforeSlash)) {
        name = beforeSlash
      }
    }
  }
  // スラッシュ区切りの性別・国籍残留 (例: "O.A / 男性 / 日本）" → "O.A")
  if (name) {
    const trailGenderM = name.match(/[ 　]*[/／][ 　]*(男性|女性|男|女)[ 　]*(?:[/／][^）)]*)?[）)]?\s*$/)
    if (trailGenderM) {
      if (gender === null) gender = trailGenderM[1]
      name = name.replace(/[ 　]*[/／][ 　]*(男性|女性|男|女)[ 　]*(?:[/／][^）)]*)?[）)]?\s*$/, '').trim() || null
    }
  }
  // 末尾に国籍がベタ書きされているパターンを除去（例: "K.Y バングラデシュ籍" → "K.Y", nationality設定）
  if (name) {
    const natSuffix = name.match(/[ 　]([^\s　\d]{2,15}[籍])$/)
    if (natSuffix) {
      if (!nationality) nationality = natSuffix[1]
      name = name.replace(/[ 　][^\s　\d]{2,15}[籍]$/, '').trim() || null
    }
  }
  // 末尾に性別+閉じ括弧が残留 (例: "R・K　男性）" → "R・K")
  if (name) name = name.replace(/[ 　]*(男性|女性|男|女)[）)]\s*$/, '').trim() || null
  // 末尾にスペース+年齢が残留 (例: "MO 35歳", "AA　39歳")
  if (name && !age) {
    const trailingAgeM = name.match(/[ 　]+(\d{2})[才歳]$/)
    if (trailingAgeM) {
      age = parseInt(trailingAgeM[1], 10)
      name = name.replace(/[ 　]+\d{2}[才歳]$/, '').trim() || null
      if (name) name = name.replace(/[ 　]*[/／、，・][ 　]*$/, '').trim() || null
    }
  }
  // 末尾に括弧内2桁数字のみ = 年齢として取得 (例: "D.S（38）" → "D.S", age=38)
  if (name && !age) {
    const ageOnlyM = name.match(/[ 　]?[（(](\d{2})[）)]$/)
    if (ageOnlyM) {
      age = parseInt(ageOnlyM[1], 10)
      name = name.replace(/[ 　]?[（(]\d{2}[）)]$/, '').trim() || null
    }
  }
  // 名前中に【駅名】等の別フィールドが混入 (例: "【T・N】【豊岡】（男性..." → "T・N")
  if (name && name.includes('】【')) {
    // lookbehind で最初の 】 を残してそれ以降の【...】を除去（例:「【T・N】【豊岡】」→「T・N」）
    name = name.replace(/(?<=】)【.*$/, '').trim() || null
    if (name) name = name.replace(/^【([^】]+)】$/, '$1').trim() || null
  }

  // ── 最終安全網: 残留する年齢・性別を名前から除去 ─────────────────
  // 既存ロジックで捕捉しきれなかったパターンへの対策
  // ① カンマ・読点・スラッシュ区切りの年齢を除去 "W000085、57歳 男性..." → "W000085" / "MS/31歳/" → "MS"
  if (name) {
    const commaAgeM = name.match(/[、,/／]\s*(\d+)[才歳][\s\u3000]?(女性|男性|女|男)?/)
    if (commaAgeM) {
      if (age === null) age = parseInt(commaAgeM[1], 10)
      if (gender === null && commaAgeM[2]) gender = commaAgeM[2]
      name = name.replace(/[、,/／]\s*\d+[才歳].*$/, '').trim() || null
    }
  }
  // ② 年齢（2〜3桁+才/歳）が名前に含まれる場合はそこで切り捨て（直後の性別も同時に取得）
  // "YY　49才女性　日本籍..." → "YY" age=49 gender=女性 / "劉　KU　33歳　女性..." → "劉　KU" age=33
  if (name) {
    const ageInNameM = name.match(/^(.*?[^\d\s\u3000])[\s\u3000]?(\d{2,3})[才歳][\s\u3000]?(女性|男性|女|男)?/)
    if (ageInNameM && ageInNameM[1].trim().length >= 1) {
      if (age === null) age = parseInt(ageInNameM[2], 10)
      if (gender === null && ageInNameM[3]) gender = ageInNameM[3]
      name = ageInNameM[1].trim() || null
    }
  }
  // ③ 性別（男性/女性/男/女）が名前に含まれる場合はそこで切り捨て（スペースなし・後続テキスト付きでも対応）
  // "K.Y男性　香港籍" → "K.Y" / "K・M　男性" → "K・M" / "MOSN 男" → "MOSN"
  if (name) {
    const genderInNameM = name.match(/^(.+?)[\s\u3000]?(男性|女性|男|女).*$/)
    if (genderInNameM && genderInNameM[1].trim().length >= 1) {
      if (gender === null) gender = genderInNameM[2]
      name = genderInNameM[1].trim() || null
    }
  }
  // ④ 名前末尾の孤立した括弧・区切り記号を除去（例:「国PF（」→「国PF」）
  if (name) name = name.replace(/[（(【,、\/／・\s　]+$/, '').trim() || null
  // ⑤ 名前内に残留する括弧内コメントを除去（例: K.K（録音音声ございます！）→ K.K）(#89)
  // 年齢・性別・国籍・スキル年数は上位ステップで処理済みのため、残留括弧は全て不要情報
  if (name) {
    const firstBracket = name.search(/[（(]/)
    if (firstBracket > 0) {
      name = name.substring(0, firstBracket).trim() || null
    }
  }
  // ⑥ ☆フィールド区切り形式の残留を除去（例: "IA ☆最　寄：大村駅" → "IA"）
  // 「☆名　前：IA ☆最　寄：駅名 ☆稼　働：...」のように全フィールドが1行に並ぶ書式対応
  if (name) name = name.replace(/[ 　]*☆.*$/, '').trim() || null

  // ── イニシャルのみパターン フォールバック ─────────────────────
  // 「A.M」「K・S」「K.S（45歳/男性）」のようにラベルなしでイニシャルが記載されている場合
  // カンマ区切り「M,T」も拾い、ドット区切り「M.T」に正規化する
  // 既に名前が取れている場合はスキップ
  if (!name) {
    const allTextForInitials = bodyText + '\n' + attachText
    // パターン1: イニシャル + 年齢/性別 (例: K.S（45歳/男性）/ M,T（23）男性)
    const initialsPat = /(?:^|\n)[ 　]*[■●◆▶◇★※▼▪→]?[ 　]?([A-Z][.．・,][A-Z])[ 　]?[（(](\d{2})[才歳][^)）]*[）)]/m
    // パターン2: イニシャルのみ（行頭 + 任意デコレータ。例: G.S / ■G.S）
    const initialsOnlyPat = /(?:^|\n)[ 　]*[■●◆▶◇★※▼▪→]?[ 　]?([A-Z][.．・,][A-Z])(?:[ 　]|$)/m
    const imatch = allTextForInitials.match(initialsPat)
    const imatchOnly = !imatch ? allTextForInitials.match(initialsOnlyPat) : null
    if (imatch) {
      name = imatch[1].trim().replace(',', '.')
      if (age === null) age = parseInt(imatch[2], 10)
    } else if (imatchOnly) {
      name = imatchOnly[1].trim().replace(',', '.')
    }
  }

  // ── ラベルあり別行フォールバック（年齢：30歳 / 性別：女性 / 国籍：中国）─
  // 名前から取れなかった場合に本文ラベルから補完する
  if (age === null) {
    const allText = bodyText + '\n' + attachText
    const m = allText.match(/年\s*[　 ]*齢[\s　 ]*[：:]\s*(\d{2})[才歳]/)
    if (m) age = parseInt(m[1], 10)
  }
  // Excel CSV 形式フォールバック: 「年齢 / 34」（cleanseExcelCsv が / 区切りに変換する形式）
  if (age === null) {
    const allText = bodyText + '\n' + attachText
    const m = allText.match(/年\s*[　 ]*齢[\s　 ]*[/／]\s*(\d{2,3})(?!\s*[年ヶ月])/)
    if (m) { const v = parseInt(m[1], 10); if (v >= 18 && v <= 80) age = v }
  }
  if (gender === null) {
    const allText = bodyText + '\n' + attachText
    const m = allText.match(/性\s*[　 ]*別[\s　 ]*[：:]\s*(男性|女性|男|女)/)
    if (m) gender = m[1]
  }
  // Excel CSV 形式フォールバック: 「性別 / 男」
  if (gender === null) {
    const allText = bodyText + '\n' + attachText
    const m = allText.match(/性\s*[　 ]*別[\s　 ]*[/／]\s*(男性|女性|男|女)/)
    if (m) gender = m[1]
  }
  if (!nationality) {
    const allText = bodyText + '\n' + attachText
    const m = allText.match(/国\s*[　 ]*籍[\s　 ]*[：:]\s*([^\s\n、。]{1,15})/)
    if (m) nationality = m[1].trim()
  }
  // 国籍 — ラベル・括弧・マーカーなしのベタ書き（例: "K.Y男性　香港籍" "中国籍" "外国籍"）
  // 区切り（空白/スラッシュ/読点/括弧/行頭）の直後の「XX籍」を拾う。
  // 在籍・本籍・戸籍・書籍など一般語、および日本人前提の "日本籍" は誤検出を避けるため除外しない（情報として有用）
  if (!nationality) {
    const allTextForNatInline = bodyText + '\n' + attachText
    const natInline = allTextForNatInline.match(/(?:^|[\s　/／・,、|｜（(])((?:[ァ-ヶー]{2,8}|[一-龠]{2,6})籍)/m)
    // 「在籍」を含む語（大学在籍・現在在籍等）も除外する
    const EXCLUDE_NAT = /^(在籍|本籍|戸籍|書籍|移籍|国籍|原籍|入籍|除籍|学籍|党籍|軍籍|転籍|復籍|船籍)$|在籍$/
    if (natInline && !EXCLUDE_NAT.test(natInline[1])) {
      nationality = natInline[1].trim()
    }
  }

  // ── 最寄駅 ────────────────────────────────────────────────────
  // 「渋谷」「大阪」など2文字の駅名もあるので phase3MinLen=2
  let nearestStation = extractFieldTwoPhase(
    ['最寄り?駅','最寄駅','最寄り?','沿線','通勤駅'],
    bodyText, attachText,
    v => {
      const c = v.replace(/（[^）]*）.*$/, '').trim()
      // セクション見出しと判定されるラベルは駅名として拒否（#58）
      if (/^(自己PR|PR|アピール|強み|備考|補足|資格|スキル|経験|氏名|年齢|性別|国籍|連絡先|住所|現住所|職歴|学歴|希望|稼働|単価|単金|ご担当|担当者|得意)/.test(c)) return false
      // 「<路線名> 駅 <駅名>」の順序逆転テンプレートも許容（後処理で駅名部分を取り出す）
      // 例: 「横浜市営地下鉄ブルーライン　駅 三ツ沢下町」
      if (/(?:線|ライン)[　 ]+駅[　 ]*[^\x00-\x7F]/.test(c)) return true
      // 駅名のうしろに注記が続く形（2026-09-17 実測）。
      //   「最 寄 駅：京王線　八幡山駅　リモート併用案件希望　※通勤30分以内であれば常駐可」
      // 従来は `[駅線]$` を要求していたため、注記が付くと丸ごと捨てていた。
      // 途中に駅トークンがあれば通し、駅名の切り出しは parseNearestStation に任せる
      // （実測でこの関数は注記・括弧・徒歩分数を正しく落とす）。
      if (/[^\s　（(]{1,10}駅(?:[\s　（(]|$)/.test(c)) return true
      return /[駅線]$/.test(c) || (c.length <= 10 && /[^\x00-\x7F]/.test(c))
    },
    // ⚠ 30 だと上の実データ（35文字）が長さで先に落ちる。
    //   check() は maxLen を validate より先に見るため、ここを伸ばさないと validate に届かない。
    60,
    2,
  )
  // 【YY、46歳、男性、馬橋駅、...】形式から取得した駅名をフォールバックとして適用
  if (!nearestStation && bracketStation) nearestStation = bracketStation
  // ラベルなしフォールバック: 「○○駅徒歩N分」や「○○駅 」「○○駅.xlsx」（ファイル名含む）
  if (!nearestStation) {
    const allText = bodyText + '\n' + attachText
    // 駅名に含まれないセパレータ（_(アンダーバー)・()半角括弧）を除外してファイル名ベースの誤マッチを防ぐ
    const m = allText.match(/([^\s,、。（）()「」【】\t_]{1,10}駅)(?:[\s　_\-）」】()徒歩.)]|$)/)
    if (m) nearestStation = m[1].trim()
  }
  // 後処理: 路線名と駅名に分解し（順序は問わない）、ラベル自体が値になっているケースを除外
  let nearestStationLine: string | null = null
  if (nearestStation) {
    const parsed = parseNearestStation(nearestStation)
    nearestStation = parsed.station
    nearestStationLine = parsed.line
  }
  if (nearestStation) {
    // ラベルそのものや template text・セクション見出しは除外
    if (/^(最寄り?駅?|沿線|通勤駅|イニシャル|代表者|最寄り?$)/.test(nearestStation)
      || nearestStation.includes('イニシャル')
      || nearestStation.includes('最寄駅')
      || /^(自己PR|PR|アピールポイント|強み|備考|補足|資格|スキル|経験|希望|現住所|住所|氏名|年齢|性別|国籍|連絡先|所属|担当|役職)$/.test(nearestStation)
      // 明らかな非駅名ノイズ（誤抽出）を拒否。文中のどこにあっても対象（先頭一致に限定しない）
      || /(■|IT経験|経験年数|フルリモート|引っ越し|引越し|転居|首都圏|シリコンバレー)/.test(nearestStation)) {
      nearestStation = null
      nearestStationLine = null
    }
  }
  // 駅名一覧に無く「〇〇駅」でもない値は駅として採らない（上のNGワード列挙の取りこぼし対策）。
  // 捨てる前に地名を拾い直す: 「大阪府八尾市」のような値は駅ではないが居住地の情報なので
  // 都道府県として活かす（下の都道府県抽出でこれを初期値にする）
  let prefectureFromStation: string | null = null
  if (nearestStation && !isPlausibleStation(nearestStation)) {
    prefectureFromStation = PREFECTURES.find(p => nearestStation!.includes(p)) ?? null
    nearestStation = null
    nearestStationLine = null
  }
  // 駅のすぐ後ろの括弧に書き手が県を書いていれば、それが一番確か。
  //   実例（2026-12-03 Visionary AI 名簿）: 「KT_瀬田駅（滋賀県大津市）」なのに、
  //   件名（別人 TK の「萩原天神駅（大阪府堺市）」）の大阪府が先に出るため大阪府で登録された。
  //   瀬田駅は滋賀と熊本にあり、駅名だけでは引けない。
  // 県名は「〜県」まで揃ったものだけ見る（「高槻駅（JR京都線）」を京都府にしない）。
  const stationPrefHint = findPrefectureNextToStation(nearestStation, bodyText + '\n' + attachText)
  if (stationPrefHint) {
    // 下の DB 照合（路線名＋駅名で引く）でも県が明記されたものとして扱わせる
    nearestStationLine = stationPrefHint + (nearestStationLine ?? '')
  }

  // ── 都道府県 ──────────────────────────────────────────────────
  // ラベル付き抽出を優先し、なければ全文から都道府県リストを検索
  let prefecture = extractFieldTwoPhase(
    ['住所','居住地','在住','現住所','都道府県','居住エリア','在住地'],
    bodyText, attachText,
    v => PREFECTURES.some(p => v.includes(p)),
    40,
  ) ?? prefectureFromStation ?? stationPrefHint
  if (prefecture) {
    // 「大阪府大阪市〜」から都道府県部分だけ取り出す
    const found = PREFECTURES.find(p => prefecture!.includes(p))
    if (found) prefecture = found
  }
  if (!prefecture) {
    // 全文走査時に送信者署名（〒XXX-XXXX 東京都...）を除外して誤判定を防ぐ。
    // 同様に署名内の "■MAIL/TEL/FAX/URL" 行も除外する。
    const allText = stripSenderSignature(bodyText) + '\n' + attachText
    // PREFECTURES配列順ではなくテキスト内出現順で最初に登場する都道府県を採用する。
    // （配列順だと '東京都' が '大阪府' より前にあるため、大阪在住の候補者が東京と誤判定される問題を防ぐ）
    let firstIdx = Infinity
    let firstPref: string | null = null
    for (const p of PREFECTURES) {
      const idx = allText.indexOf(p)
      if (idx !== -1 && idx < firstIdx) {
        firstIdx = idx
        firstPref = p
      }
    }
    prefecture = firstPref
  }
  // 最寄駅から推定できる都道府県があれば最優先で採用する。
  // 送信者署名（東京都町田市等）由来の誤判定を上書きするため、
  // station 推定が一致した場合のみ駅由来を使う。
  const stationPrefecture = stationPrefHint ?? inferPrefectureFromStation(nearestStation)
  if (stationPrefecture) {
    if (!prefecture || prefecture !== stationPrefecture) {
      prefecture = stationPrefecture
    }
  }

  // ── 経験年数 ──────────────────────────────────────────────────
  let experienceYears: number | null = null
  // 全角数字→半角数字に正規化してからマッチ
  const normalizeDigits = (s: string) => s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30))
  // dedicated: 「経験年数：」等の専用ラベルからの明示的な自己申告値。候補者本人の意図的な
  //   申告なので、Excel添付の日付スパン推定（前職期間等も含みがちで過大評価しやすい）で
  //   安易に上書きしてはいけない。
  // !dedicated（汎用）: 「〇〇経験\nN年」のような自由文中の役割別内訳等に誤マッチしうるため、
  //   Excel実データの方が大きければそちらを優先してよい。
  const expPatterns: Array<{ re: RegExp; dedicated: boolean }> = [
    // 「エンジニア歴：10年」「SE歴：8年」「技術歴7年」など 職種/技術 + 歴 形式（セパレータ任意）
    { re: /(?:IT|エンジニア|SE|PG|開発|プログラム|システム|設計|インフラ|クラウド|技術|現場)(?:開発)?歴[：:\s　]*[約]?\s*(\d+)\s*年/, dedicated: true },
    // セパレータ必須にして「業務経験1年以上」等の凡例テキストへの誤マッチを防ぐ
    // 「【経験】：3年9カ月」のようにラベルが【】で囲まれ、閉じ括弧がセパレータの前に来る
    // 形式にも対応するため「】」を許容する
    { re: /経験[】]?[：:\s　]+[約]?\s*(\d+)\s*年/, dedicated: false },
    { re: /(\d+)\s*年[以上間程度]*(?:の)?(?:経験|実務|開発|IT|エンジニア)/, dedicated: false },
    // 「経験\r\n年数」のようにラベル自体が改行で分断されるケースがあるため、
    // 「経験」と「年数」の間に任意の空白（改行含む）を許容する
    { re: /(?:経験[\s　]*年数|開発経験|実務経験)[】]?[：:\s]*[約]?\s*(\d+)年/, dedicated: true },
    // 自然文中の「経験年数は約2年と若手ですが」のように助詞（は/が/も）を挟む言い回し
    { re: /経験[\s　]*年数[はがも]\s*[約]?\s*(\d+)\s*年/, dedicated: true },
    { re: /(?:社会人歴|就労歴|通算|合計|累計|キャリア)[：:\s　]*[約]?\s*(\d+)\s*年/, dedicated: true },
  ]
  let experienceYearsIsDedicated = false
  const allText = normalizeDigits(bodyText + '\n' + attachText)
  for (const { re: p, dedicated } of expPatterns) {
    // 同一パターンで複数箇所にマッチすることがある（例:「プログラマー経験\n2年7か月」
    // 「プランナー経験\n10年1ヶ月」のような役割別内訳の並記）。最初に見つかった箇所が
    // 必ずしも本来の主経験年数とは限らないため、そのパターン内での最大値を採用する。
    const globalP = new RegExp(p.source, p.flags.includes('g') ? p.flags : `${p.flags}g`)
    let maxY: number | null = null
    let m: RegExpExecArray | null
    while ((m = globalP.exec(allText)) !== null) {
      const y = parseInt(m[1], 10)
      // 4桁は西暦年（2020年等）の誤マッチの可能性が高いため除外
      if (y > 0 && y <= 50 && String(y).length < 4 && (maxY === null || y > maxY)) {
        maxY = y
      }
    }
    if (maxY !== null) { experienceYears = maxY; experienceYearsIsDedicated = dedicated; break }
  }
  // フォールバック: 「経験年数」を明言せず「・項目：期間」の箇条書き内訳のみのケース
  // （例: ・ヘルプデスク：10ヶ月 / ・テスト実施：5ヶ月）→ 合算して概算の経験年数とする
  // 2件以上の箇条書きがある場合のみ採用（1件だけだと単一案件の期間と区別できないため）
  if (experienceYears === null) {
    const bulletDurationRE = /^[・\-]\s*[^：:\n]{1,40}[：:]\s*((?:\d+\s*年)?\s*(?:\d+\s*[ヶかカヵｶ]月)?)\s*$/gm
    let totalMonths = 0
    let bulletCount = 0
    let bm: RegExpExecArray | null
    while ((bm = bulletDurationRE.exec(allText)) !== null) {
      const months = parseDurationToMonths(bm[1])
      if (months) { totalMonths += months; bulletCount++ }
    }
    if (bulletCount >= 2 && totalMonths > 0) {
      const y = Math.round(totalMonths / 12)
      if (y > 0 && y <= 50) experienceYears = y
    }
  }

  // ── 希望単価 ──────────────────────────────────────────────────
  let desiredRate: string | null = extractFieldTwoPhase(
    ['希望単価','目安単価','単価','単金','単　金','単 金','希望報酬','希望月額','月額','月単価','希望料金'],
    bodyText, attachText,
    v => /\d/.test(v),
    20,
  )
  if (!desiredRate) {
    // ① ラベル付き（単価: 65万 / 単価65万〜70万 / 単価60〜65万円 等）
    const rateM1 = allText.match(
      /(?:希望[単]?価|単価|月額|月単価)[：:\s　]*(\d{2,3}[〜~－\-]?\d{0,3})\s*万\s*円?(?:[以上\/月程度台〜~]|$|\D)/
    )
    // ② 範囲（終端に万）: 60〜65万円
    const rateM2 = !rateM1 ? allText.match(
      /(\d{2,3})\s*[〜~]\s*(\d{2,3})\s*万\s*円?/
    ) : null
    const rateM3 = (!rateM1 && !rateM2) ? allText.match(RATE_STANDALONE_RE) : null

    if (rateM1) {
      const raw = rateM1[1]
      const hasRange = /[〜~－\-]/.test(raw) && /\d{2,3}$/.test(raw)
      desiredRate = hasRange ? `${raw}万円` : `${raw}万円`
    } else if (rateM2) {
      const lo = parseInt(rateM2[1], 10), hi = parseInt(rateM2[2], 10)
      if (lo >= 20 && hi <= 300) desiredRate = `${lo}〜${hi}万円`
    } else if (rateM3) {
      const amount = parseInt(rateM3[1], 10)
      if (amount >= 20 && amount <= 300) {
        const raw = rateM3[0]
        const suffix = raw.includes('以上') ? '万円以上'
          : (raw.includes('/月') || raw.includes('／月')) ? '万円/月' : '万円'
        desiredRate = `${amount}${suffix}`
      }
    }
  }

  // ── 稼働可能時期 ──────────────────────────────────────────────
  // スペースを含む「稼 働」などもマッチさせるため、正規化テキストも用意
  const normalizedAllText = allText.replace(/稼\s+働/g, '稼働').replace(/参\s+画/g, '参画')
  let availableFrom = extractFieldTwoPhase(
    ['参画開始可能日','参画可能時期','参画可能','稼働開始月','稼働開始','稼働可能時期','稼働可能','稼働時期','開始可能日','稼動時期','稼働日','稼動日','稼動開始','稼動可能','稼働','稼動','参画時期','参画開始','就業開始','就業時期','就業可能時期'],
    normalizedAllText, attachText,
    v => v.length >= 2,
    30,
  )
  // 即日検出（【稼働】即日 / 稼働：即日 など）
  if (!availableFrom && /(?:^|[\s　【:：])即日(?:[\s　】]|$)/.test(normalizedAllText)) availableFrom = '即日'
  // 「6月〜」「7月上旬」「2026/6」「2026年6月」形式
  if (!availableFrom) {
    const dateM = normalizedAllText.match(/(?:稼働|参画|就業)[^。\n]{0,10}?([0-9０-９]{1,4}[\/年\-][0-9０-９]{1,2}(?:[\/月\-][0-9０-９]{1,2}日?)?)/i)
      ?? normalizedAllText.match(/(?:稼働|参画)[^。\n]{0,5}?([0-9]{1,2}月(?:上旬|中旬|下旬|初旬)?(?:[〜~])?)/i)
    if (dateM) availableFrom = dateM[1].trim()
  }

  // ── 希望案件 ──────────────────────────────────────────────────
  const desiredProject = extractFieldTwoPhase(
    ['希望案件','希望職種','希望業界','希望条件','希望業務','ご希望案件','ご希望','希望'],
    bodyText, attachText,
    v => v.length >= 2,
    50,
  )

  // ── 送信元会社名（from_company） ──────────────────────────────
  // メール署名エリア（末尾2000文字）から会社名を抽出。
  // 宛先側の会社名（〇〇御中・〇〇様）は除外。
  // 署名は常に本文（bodyText）側にあり添付ファイル（候補者の経歴書等）には通常含まれない。
  // allBodyText（本文+添付テキスト）の末尾から取ると、添付が長い場合（Excelの職務経歴が
  // 数千文字に及ぶ等）に本文末尾の署名が範囲外に押し出されてしまい、会社名抽出が丸ごと
  // 失敗して件名の壊れたブラケット等に誤ってフォールバックする事故になるため、
  // bodyText 単独から取得する。
  let fromCompany: string | null = null
  const allBodyText = bodyText + '\n' + attachText
  // ゼロ幅文字は先に消す（2026-12-01）。Visionary AI の署名は
  // 「株式会社V​i​s​i​o​n​a​r​y A​I」と1文字ごとに U+200B を挟んでおり、
  // 社名の正規表現が「A」と「I」の間で止まって「株式会社Visionary A」になっていた
  // （会社一覧で社名が欠け、厚労省の照合も「照合できず」になる）
  const sigArea = bodyText.slice(-2000).replace(ZERO_WIDTH_RE, '')

  // 宛先行チェック: マッチ位置の直後に「様」「御中」「ご担当」が続く場合は宛先として除外
  function isSalutation(text: string, matchIndex: number, matchLen: number): boolean {
    const after = text.slice(matchIndex + matchLen, matchIndex + matchLen + 40)
    // 社名の直後に略称の括弧が入る書き方がある（「株式会社◯◯（NRI）様」）。
    // 括弧を1つだけ読み飛ばしてから敬称を見る
    return /^[\r\n　 ]*(?:[（(][^）)]{0,20}[）)])?[\r\n　 ]*(?:様|御中|ご担当|担当者様|採用担当|ご関係者)/.test(after)
  }

  /**
   * 「NG先」として書かれた会社名かどうか。
   *
   * 人材メールには「・NG：株式会社◯◯（NRI）様」のように、**就業したくない会社**を
   * 書く欄がある。これを所属会社として登録してしまう実害があった（2026-08-13。
   * 所属は直フリーランスなのに NG 先が会社名として画面に出ていた）。
   * 判定範囲はマッチの**手前だけでなくマッチ自身も含めた行頭からの部分**にする。
   * 後株の正規表現は直前の文字も社名の一部として飲み込むため（「・NG：株式会社」を
   * まるごと社名として拾う）、手前だけを見ると素通りする。
   */
  function isNgContext(text: string, matchIndex: number, matchLen: number): boolean {
    const lineStart = text.lastIndexOf('\n', matchIndex - 1) + 1
    const upToMatchEnd = text.slice(lineStart, matchIndex + matchLen)
    return /(?:^|[^A-Za-z])(?:NG|ＮＧ|不可|お断り|避けたい|回避|除外|お控え)/i.test(upToMatchEnd)
  }

  // 全マッチを収集して宛先以外の最後のマッチを採用（送信者署名は末尾に近いため）
  // 前株（法人格が前）: 網羅表 CORP_PREFIX_SRC を使用（㈱・（株）・各種法人も対象）
  const CORP_PRE_HEAD = new RegExp(`^(?:${CORP_PREFIX_SRC})`)
  const PRE_RE = new RegExp(`(?:${CORP_PREFIX_SRC})[　 ]?([^\\s　の\\n（(、。！【】「」]{2,30}(?:[ \\t]+(?!https?:)[A-Za-z][A-Za-z \\t&.]{0,20})?)`, 'g')
  let bestPre: RegExpExecArray | null = null
  let m: RegExpExecArray | null
  while ((m = PRE_RE.exec(sigArea)) !== null) {
    // 直前が社名構成文字なら「◯◯株式会社」（後株）の一部であり前株ではない
    // （実害: 「ＷｅａＬｉｖｅ株式会社　徳田　です」→「株式会社徳田」と人名を誤抽出）
    const prevCh = m.index > 0 ? sigArea[m.index - 1] : ''
    if (prevCh && /[A-Za-zＡ-Ｚａ-ｚ0-9０-９ァ-ヶーｦ-ﾟ一-龯々]/.test(prevCh)) continue
    if (isInsideParens(sigArea, m.index)) continue
    if (!isSalutation(sigArea, m.index, m[0].length) && !isNgContext(sigArea, m.index, m[0].length)) bestPre = m
  }
  if (bestPre) fromCompany = sanitizeFromCompany(`${bestPre[0].match(CORP_PRE_HEAD)?.[0] ?? ''}${bestPre[1]}`)

  // 後株（法人格が後・日本語＋略記）: 「XXX株式会社」「XXX（株）」等（半角・全角スペース対応）
  if (!fromCompany) {
    // 英字の社名は語の間に半角スペースが入る（「Next IT Consulting株式会社」）。
    // 空白を跨げないと直前の1語しか拾えず「Consulting株式会社」になる実害があった。
    // 先行する英数字の語を3つまで取り込む（日本語社名の挙動は変えない）
    const POST_RE = new RegExp(`((?:[A-Za-z0-9&.\\-]{1,20}[ \\t]){0,3}[^（(（\\s　\\n、。！【】「」]{2,20})[　 ]?(?:${CORP_SUFFIX_SRC})`, 'g')
    let bestPost: RegExpExecArray | null = null
    while ((m = POST_RE.exec(sigArea)) !== null) {
      if (isInsideParens(sigArea, m.index)) continue
      if (!isSalutation(sigArea, m.index, m[0].length) && !isNgContext(sigArea, m.index, m[0].length)) bestPost = m
    }
    if (bestPost) fromCompany = sanitizeFromCompany(`${bestPost[1]}${bestPost[0].match(new RegExp(`(?:${CORP_SUFFIX_SRC})$`))?.[0] ?? ''}`)
  }

  // 英語法人格の後株（XXX Co., Ltd. / XXX Inc. / XXX Corporation 等）
  if (!fromCompany) {
    const POST_EN_RE = new RegExp(`([A-Za-z][A-Za-z0-9&.\\- ]{1,40}?)[ \\t]*,?[ \\t]*${CORP_SUFFIX_EN_SRC}(?![A-Za-z])`, 'g')
    let bestEn: RegExpExecArray | null = null
    while ((m = POST_EN_RE.exec(sigArea)) !== null) {
      if (isInsideParens(sigArea, m.index)) continue
      if (!isSalutation(sigArea, m.index, m[0].length) && !isNgContext(sigArea, m.index, m[0].length)) bestEn = m
    }
    if (bestEn) fromCompany = sanitizeFromCompany(bestEn[0].trim())
  }

  // ③ 本文冒頭の「XXXのXX担当です」パターン（法人格なしのカタカナ社名: フォスターネット等）
  if (!fromCompany) {
    const introArea = allBodyText.slice(0, 600)
    const introM = introArea.match(/\n([ァ-ヶーA-Za-z0-9&（）()．.]{2,20})の(?:[^\s　\n]{0,10})?(?:担当|営業|事業|部長|代表|スタッフ|コンサルタント|パートナー|アライアンス)/)
    if (introM) {
      const cand = introM[1].trim()
      if (cand.length >= 2 && !/弊社|御社|各社|自社|貴社/.test(cand)) {
        fromCompany = cand
      }
    }
  }

  // ④ 件名の【会社名】パターン（例: 「のご紹介【フォスターネット】」「【サクヤ 保母】」）
  // 会社名は件名の末尾ブラケットにあることが多い → 末尾（最後）の【...】を優先試行、
  // ダメなら先頭へフォールバックする
  if (!fromCompany) {
    const subjectLine = allBodyText.split('\n')[0]
    // スキル・職種・条件キーワードを含むブラケットは除外
    const BRACKET_NON_COMPANY = /グループ|正社員|プロパ|常駐|可能|フリー|派遣|紹介|エンジニア|人材|要員|スキル|案件|開発|設計|即日|リモート|テレワーク|在宅|経験|言語|Java|Python|PHP|Go|AWS|Azure|GCP|SQL|Vue|React|Angular|Spring|Kotlin|Swift|TypeScript|Ruby|COBOL|C\+\+|C#|Docker|Linux|Windows|月.*[〜~～]|[〜~～].*月|[0-9]+年/
    // まず最後の【...】を試みる
    const allBrackets = [...subjectLine.matchAll(/【([^】]{2,25})】/g)]
    let bracketCand: string | null = null
    // 後ろから順に適切な会社名候補を探す
    for (let i = allBrackets.length - 1; i >= 0; i--) {
      const inner = allBrackets[i][1].trim()
      const companyPart = inner.split(/[\s　]/)[0] // スペース前が会社名（「サクヤ 保母」→「サクヤ」）
      if (companyPart.length >= 2 && !BRACKET_NON_COMPANY.test(inner)) {
        bracketCand = companyPart
        break
      }
    }
    // スペースなしで「会社名+担当者姓」が結合しているケース（例:「サクヤ新山」＝会社名
    // 「サクヤ」+ 担当者姓「新山」）に対応する。本文署名に担当者の氏名が「姓　名」形式
    // （新山　あみ 等）で実在し、その姓が bracketCand の末尾と一致する場合は姓部分を除去する。
    if (bracketCand) {
      const staffNameMatch = sigArea.match(/(?:^|\n)[　 ]*([一-龯ぁ-んァ-ヶ]{1,4})[　 ]+[ぁ-んァ-ヶA-Za-z]/)
      if (staffNameMatch) {
        const staffSurname = staffNameMatch[1]
        if (staffSurname.length < bracketCand.length && bracketCand.endsWith(staffSurname)) {
          bracketCand = bracketCand.slice(0, -staffSurname.length)
        }
      }
    }
    if (bracketCand) fromCompany = bracketCand
  }

  // 国籍は抽出経路が多く営業文の断片を拾いやすいため、返す直前に1か所で整形・検閲する
  if (nationality) {
    const cleaned = cleanNationality(nationality)
    nationality = isValidNationality(cleaned) ? cleaned : null
  }
  // 氏名も同様に、Excel の見出し語そのものが人名として残らないよう検閲する
  // 氏名に構文の壊れが残っていたら、捨てずに**切り詰めて人を残す**（2026-09-17）。
  // 名簿の品質チェック（quality_truth_roster.mjs）と prod 実測で出たもの:
  //   「S.H（男性」「M.Y（女性」「OY（40歳」… 開き括弧のところで本文が途切れている
  //   「S.R、日本人」                        … 区切り記号のあとに別項目が続いている
  // 括弧や区切りの手前までが氏名なので、そこで切れば正しい氏名になる。
  if (name) name = truncateNameAtBreak(name)
  if (name && isLabelWordName(name)) name = null
  // 会社名も同じ理由で検閲する（抽出経路が5つあり、それぞれで営業文を拾っていた）
  if (fromCompany && !isPlausibleCompanyName(fromCompany)) fromCompany = null
  return { name, age, gender, nationality, nearestStation, nearestStationLine, prefecture, experienceYears, experienceYearsIsDedicated, desiredRate, availableFrom, desiredProject, fromCompany, nameSkillYears }
}

/**
 * 文章スキャンフェーズ（ProseExtract）
 *
 * ラベル-値ペアでは取れない roles / industries / workStyle を対象に、
 * 「文章的な行」（20文字超 or 読点・句点を含む）からキーワードリストで抽出する。
 * AI が空で返した場合のフォールバックとして呼び出す。
 */

/**
 * 役割語の検出とスコアリング（主・副の決定）。
 * 返り値の roles は「スコア降順」= 先頭が主役割、以降が副役割。
 * シグナル（重い順）:
 *   +5 明示ラベル同一行（「職種：SE」「ポジション：PMO」）/「◯◯として」「◯◯の経歴」
 *      ※「PMOとしても対応可能」等の営業の"盛り"（対応可・も可）は主の根拠にしない
 *   +3 冒頭200字（件名・売り文句 = 商品としての主役割）
 *   +2 ラベル行の次行（経歴表の「ポジション」\n「運用プランナー」型）
 *   +1×出現回数（最大3・弱いタイブレーカー）
 */
/**
 * 役割が1つも取れなかった人材について「どちらの系統寄りか」だけを粗く推定する（2026-08-20）。
 *
 * ⚠ これは**役割の推定ではない**。件名や本文に役割語が無い人材（例: 件名が
 * 「【BP社員/PHP/9月〜】【e-studio】RT31川口」でスキルしか書かれていない）に対し、
 * 「技術の実務者らしい」ことだけを記録する。具体的な役割（PG か TL か SE か）は決めない。
 *
 * なぜ具体名を付けないか: マッチングの役割加点は 同一+15 / 同系統+6 / 不明0 / 系統違い-9 で、
 * **外した役割は減点として効く**。不明のままなら0点で済む。
 * 「PHP要員だから PG だろう」は推測で、同じ PHP でも PM も運用保守もいる。
 * 推測で減点を招くより、系統だけを控えめに残す。
 *
 * 現時点では**表示・集計のみ**で採点には繋いでいない（効果を測ってから判断する）。
 *
 * @param roles            scoreProseRoles が返した役割（空のときだけ推定する）
 * @param skillsByCategory skill_master 照合済みスキルのカテゴリ別一覧
 * @param text             件名＋本文＋添付テキスト
 */
// 戻り値の型注釈は付けない（sync_extractors.mjs の TS→JS 変換がオブジェクト型リテラルを
// 落とせず、生成物が構文エラーになるため。型は推論に任せる）
function inferRoleFamilyHint(
  roles: string[],
  skillsByCategory: Record<string, string[]>,
  text: string,
) {
  // 定数は関数内に置く（sync_extractors.mjs は指定した関数だけを生成物へ写すため、
  // モジュールスコープの定数は生成物から欠落して ReferenceError になる）
  /** 技術の実務者であることを示すスキルカテゴリ（skill_master の category） */
  const TECHNICAL_SKILL_CATEGORIES = [
    'languages', 'frameworks', 'libraries', 'databases', 'dwh', 'clouds', 'infrastructures', 'os',
  ]
  /** 管理・調整が主だと読める語。1つでもあれば実装系と断定しない */
  const MANAGEMENT_HINT_RE =
    /進捗管理|課題管理|品質管理|要員管理|工数管理|ベンダーコントロール|マネジメント|折衝|取りまとめ|統括|PMO|プロジェクト[　 ]?マネージャー|管理業務/

  if (roles.length > 0) return null                      // 役割が取れていれば触らない
  if (MANAGEMENT_HINT_RE.test(text ?? '')) return null   // 管理寄りの語があれば断定しない

  const techNames = new Set<string>()
  for (const cat of TECHNICAL_SKILL_CATEGORIES) {
    for (const n of skillsByCategory?.[cat] ?? []) techNames.add(n)
  }
  // 3種類以上の技術を持つことを条件にする（1〜2個は案件説明の巻き添えでも起こる）
  if (techNames.size < 3) return null

  return {
    family: 'implementation',
    reason: `役割語なし・技術スキル${techNames.size}件（${[...techNames].slice(0, 5).join('・')}）`,
  }
}

function scoreProseRoles(
  prose: string,
  fullText: string,
): {
  roles: string[]
  roleScores: Record<string, number>
  roleLevels: Record<string, string>
  /** 根拠が弱い役割の理由。'工程'=工程の列挙の中 / '作業'=作業語だけ。営業に見せる印 */
  roleEvidence: Record<string, string>
} {
  const ROLE_DEFS: Array<{ re: RegExp; label: string; weak?: RegExp }> = [
    { re: /(?<![A-Z])PMO(?![A-Z])|プロジェクト[　 ]?マネジメント[　 ]?オフィス/, label: 'PMO' },
    // ⚠ 「PM補佐」を PM にしない（2026-09-16）。サブリーダーを PL にしないのと同じ理由。
    //   PM は権限L4（予算・契約・要員を自ら決め結果に責任を負う）で、補佐は決裁しない。
    //   実データ:「MESチームのPM補佐を担当」「資料作成、PMO補佐、SE補佐、ヘルプデスク」
    //   ※ PMO は定義そのものが支援（L1）なので「PMO支援」「PMO補佐」は除外しない。
    { re: /(?<![A-Z])PM(?!O)(?![A-Z])(?![　 ]?(?:補佐|補助))|プロジェクト[　 ]?マネージャー/, label: 'プロジェクトマネージャー' },
    // プロダクトマネージャー（2026-09-16 追加）。**PM とは作用対象が違う**。
    // PM は「成果（このPJのQCD）」に、PdM は「製品（何を作るか）」に働きかける。
    // 控え7,342通で109通が該当し、うち50通が PM に丸められていた（対象違いの誤り）。
    // プロダクトオーナーは同じマス（Scrum Guide: 製品価値の最大化に責任を持つ）なので
    // 別ラベルにせずここに寄せる。裸の `PO` は誤爆が多いので採らない。
    { re: /(?<![A-Za-z])PdM(?![A-Za-z])|プロダクト[　 ]?(?:マネージャー|マネジャー|オーナー)/, label: 'プロダクトマネージャー' },
    // 「リーダー」表記の取りこぼし（2026-08-29 追加）。役割ゼロ270人のうち100人が
    // 「リーダー経験あり」「サブリーダーを務めた」等と書いているのに拾えていなかった。
    // 綴りが違うだけで、仕事内容からの推論ではない。
    // リーダーシップ（資質の話）は除く。
    // ⚠ 「サブリーダー」を PL に含めないこと（2026-09-01 ユーザー指摘で除外）。
    //   前日に「リーダー表記の取りこぼし」を直した際、サブリーダーも PL に寄せてしまった。
    //   サブリーダーは PL の補佐で、責任範囲も規模も違う。マッチングは役割を
    //   同一+15 / 系統違い-9 で採点するため、サブリーダーの人が PL 案件で満点を取る。
    //   実測（2026-09-01・直近3日）で、サブリーダーだけを根拠に PL が付いた人が55人いた。
    //   先読みの (?<!サブ) は「サブリーダー」を除きつつ「チームリーダー」等は残すため。
    // ⚠ `PL/SQL`・`PL/pgSQL` を PL（役割）と読まないこと（2026-09-15 実測）。
    //   ローカル控え7,325通の監査で、**PLが付いた1,452通のうち248通(17.1%)が
    //   スキル一覧の PL/SQL だけを根拠**にしていた。どれも言語の列挙で役割ではない:
    //     「言語：C#.Net，Java，VB.NET，C言語，PL/SQL，JS，HTML，CSS」
    //     「ツール：Eclipse、A5MK2、VSCode、Git、PL/SQL Developer」
    //   `PL(?![A-Z])` は次が `/` だと通ってしまうため、明示的に除外する。
    // ⚠ 「サブPL」も PL にしない。2026-09-01 に「サブリーダーを PL に含めない」と
    //   決めたのにカナ側だけ直しており、略称の綴りでは素通りしていた。
    //   `PL SQL`（空白区切り）と `PL/I`・`PL/1`（IBM の言語）も除く。2026-09-16 の実データ:
    //     「DB2/IMS、PL SQL、Windows Server」「COBOL(UNIX)、JCL、SQL、PL/1、ISM」
    //   読点区切りの「PL、SQL」は役割＋スキルの並記なので**除かない**。
    { re: /(?<![A-Z])(?<!サブ)PL(?![A-Z])(?!(?:[\/／\-][　 ]?|[　 ])(?:pg|PG)?[Ss][Qq][Ll])(?![\/／][1IＩ](?![A-Za-z]))(?![　 ]?(?:補佐|補助))|(?<!サブ)(?:プロジェクト|チーム|開発|PJ)[　 ]?リーダー(?!シップ)|(?<!サブ)リーダー(?!シップ)(?=として|経験|を務め|業務|\/)/, label: 'プロジェクトリーダー' },
    // 同上。「サブTL」はテックリードにしない。`テックリード` は `テック[　 ]?リード` に
    // 完全に含まれるので選択肢は1本で足りる（監査で同数165通の重複として出ていた）
    { re: /(?<![A-Z])(?<!サブ)TL(?![A-Z])|テック[　 ]?リード/,   label: 'テックリード' },
    // ⚠ 英字の前後ガードが要る。`SE(?![A-Z])` だけだと DATABASE / BASE / LICENSE /
    //   RESPONSE / USE の末尾 SE に当たって「システムエンジニア」が付いていた（2026-08-21）。
    //   カナのガード（バックエンドSE 等を別役割に譲る）は従来どおり残す。
    // 「SE補佐」も本人の役割にしない（2026-09-16。PM補佐・サブリーダーと同じ理由）
    { re: /(?<![A-Za-zバックエンドフロントクラウドデータML])SE(?![A-Za-z])(?![　 ]?(?:補佐|補助))|システム[　 ]?エンジニア(?!長)/, label: 'システムエンジニア' },
    // 同上。`PG` 単独だと JPG / PNG / MPG / SPG に当たっていた
    { re: /(?<![A-Za-z])PG(?![A-Za-z])|プログラマー?/,    label: 'プログラマー' },
    // Web制作・コンテンツの職種（2026-09-21 追加）。
    // きっかけ: 【ONメンバー】【ディレクション、要件定義、ワイヤーフレーム作成、進行管理、
    //   バナー制作、顧客折衝】の人に役割が1つも付いていなかった（ユーザー指摘）。
    // 実測（言語スキル0本＝本当の非エンジニアに絞った568人中）:
    //   ディレクター 76人 単価78.5万 / マーケター 31人 単価90万
    //   （比較: 役割が付いている人の中央値は70万）。単価で分かれるので足す根拠がある。
    //   デザイナーは45人・単価70万で全体と同じだったため足さない
    //   （CLAUDE.md「分かれない役割に印を付けない。意味のない印は害になる」）。
    // ⚠ 「進行管理」はエンジニアも普通に書く。最初その語で数えて437人・単価70万と出て、
    //   役割持ちと1円も変わらなかった。**名乗っている形だけ**を拾い、作業語は weak に置く。
    { re: /ディレクター(?!ズ)|ディレクション/, label: 'ディレクター',
      weak: /(?:進行|制作)[　 ]?管理/ },
    { re: /マーケター|マーケティング[　 ]?(?:担当|責任者|マネージャー)|(?:Web|WEB|デジタル)[　 ]?マーケティング|広告[　 ]?運用/, label: 'マーケター',
      weak: /広告[　 ]?運用/ },
    // 「インフラエンジニア」と名乗っている人だけを拾っていたため、**仕事の書き方で
    // 書いている人を丸ごと落としていた**（ユーザー指摘・2026-09-19）。
    //   実例: 件名「インフラの玄人!【直人材】インフラ要件定義〜20年以上(AWS/Azure)/
    //         IaC(Terraform)/ミドルウェア設計(JP1/Hulft/Zabbix)/仮想化やコンテナも!」
    //         → 役割は PL / PM / 運用保守 だけで、インフラが付いていなかった。
    // 裸の「インフラ」は案件文にも普通に出るので使わない。**作業を表す語が続くときだけ**拾う。
    // 「インフラ運用」「インフラ保守」「インフラ周り」は作業の言い方であって職種の名乗りではない。
    // 役割は付ける（消さない）が weak にして主役割から外し、営業には「作業」の印で見せる。
    // 実測（人材メール9,687通）: 変更前568通 → 変更後1,291通。増えた723通のうち
    // 運用236・保守13・周り20 の計269通がこの weak 側に入る。
    { re: /インフラ[　 ]?(?:エンジニア|構築|設計|運用|保守|移行|刷新|要件定義|基盤|周り)/,
      label: 'インフラエンジニア',
      weak: /インフラ[　 ]?(?:運用|保守|周り)/ },
    { re: /フロントエンド[　 ]?エンジニア|フロント[　 ]?エンジニア/, label: 'フロントエンドエンジニア' },
    { re: /バックエンド[　 ]?エンジニア|バック[　 ]?エンジニア/,    label: 'バックエンドエンジニア' },
    { re: /フルスタック[　 ]?エンジニア/,                label: 'フルスタックエンジニア' },
    // モバイルが丸ごと抜けていた（2026-09-15 ユーザー指摘「iOSエンジニアって書いてるやん」）。
    // 「iOSエンジニアとしてSwift・SwiftUIを中心に長年の開発経験」と名乗っている人の役割が、
    // 末尾の「リーダー経験もあり」だけを拾った プロジェクトリーダー 1件になっていた。
    // 実測（prod 3,225人・2026-09-15）: モバイル開発を職種として書いている101人のうち
    // 33人が製品系の役割ゼロ。職種名を名乗る8人のうち7人が PL/PM/PMO 扱いだった。
    // ⚠ Swift/Kotlin/Xcode 等の**技術名からは推定しない**。技術はスキル側で持つ
    //   （裸の一般語から役割を起こさない・CLAUDE.md「役割・業界の抽出」と同じ理由）。
    // ⚠ 「アプリエンジニア」単独は Web アプリと紛れるので英字・ウェブの前置きガードを付ける。
    { re: /(?:iOS|Android|モバイル|スマ(?:ート)?(?:フォン|ホ))[　 ]?(?:アプリ(?:ケーション)?)?[　 ]?(?:エンジニア|開発者|開発)|(?<![A-Za-z]|ウェブ|ブラウザ)アプリ[　 ]?エンジニア/, label: 'モバイルアプリエンジニア' },
    { re: /クラウド[　 ]?エンジニア/,                    label: 'クラウドエンジニア' },
    { re: /データ[　 ]?エンジニア/,                      label: 'データエンジニア' },
    { re: /MLエンジニア|機械学習[　 ]?エンジニア/,       label: 'MLエンジニア' },
    { re: /スクラム[　 ]?マスター/,                      label: 'スクラムマスター' },
    { re: /アーキテクト/,                                label: 'アーキテクト' },
    { re: /コンサルタント/,                              label: 'コンサルタント' },
    // 「テスター」を追加（2026-08-29）。役割ゼロ270人中53人が該当。綴り違いの取りこぼし
    { re: /テスト[　 ]?(?:リード|エンジニア|設計)|テスター/,      label: 'テストエンジニア' },
    // 「保守運用」（語順違い）と「運用監視」を追加（2026-08-29）。
    // 実文面では「要件定義～保守運用まで全工程」のように「運用保守」と全く同じ使われ方で、
    // 綴りの違いだけで50人が取りこぼされていた。運用監視も「運用」の業務を明示している。
    { re: /運用[　 ]?(?:保守|管理|監視)|保守[　 ]?運用/,  label: '運用保守' },
    // SRE（2026-09-16 追加）。運用保守と**同じ対象（サービス）だが権限が1段上**。
    // Google SRE のエラーバジェット方針は「信頼性が枯れたらリリースを止める」判断権を持つ。
    // 決裁（予算・契約）は持たないので L3（統率）。控えで66通、いま運用保守23/インフラ18に散っていた。
    { re: /(?<![A-Za-z])SRE(?![A-Za-z])|サイト[　 ]?リライアビリティ/, label: 'SRE' },
    // 社内SE・情シス（2026-09-16 追加）。**作用対象が「事業（自社の業務・IT資産）」**で、
    // 受託の製品を作る SE とも、他社サービスを受ける ヘルプデスク とも違う。
    // 控えで340通。いま システムエンジニア153 / ヘルプデスク142 に割れていた。
    // 「情報システムエンジニア」（職種名）を巻き込まないよう部署語だけを見る。
    { re: /社内[　 ]?SE(?![A-Za-z])|情シス|情報[　 ]?システム[　 ]?(?:部|室|課|担当|部門)/, label: '社内SE' },
    // ヘルプデスクが抜けていた（2026-08-14 追加）。open 案件の半分が
    // ヘルプデスク系なのに人材側にラベルが付かず、役割マッチングが成立しなかった。
    // 「サービスデスク」「ユーザーサポート」「問い合わせ対応」も同じ役割として拾う
    // weak = 「その作業をした」だけで職種名ではない言い回し。役割は消さないが主役割にしない。
    // ITIL 4 のサービスデスクの定義は「提供組織と利用者の**単一窓口**として需要を受け付ける」で、
    // 問い合わせに答えたからヘルプデスクなのではない。運用・保守の技術者はほぼ全員が答える。
    { re: /ヘルプ[　 ]?デスク|サービス[　 ]?デスク|ユーザー[　 ]?サポート|問(?:い)?合(?:わ)?せ[　 ]?対応/, label: 'ヘルプデスク',
      weak: /ユーザー[　 ]?サポート|問(?:い)?合(?:わ)?せ[　 ]?対応/ },
  ]

  // ── 工程の列挙を「職種の主張」と読まないための下ごしらえ（2026-09-16）────────
  //
  // 背景（実測・prod 2,976人）: 運用保守が人材の67%、ヘルプデスクが29%に付いていた。
  // 3人に2人が運用保守というのは実態としてありえない。根拠を数えると、
  //   「要件定義から運用保守まで一連の工程を経験しました」
  //   「基本設計・詳細設計・製造・テスト・運用保守」
  // のような **工程の列挙**が大半だった。これは「どこまで関わったか」の説明であって
  // 「その職種だった」ではない。ヘルプデスクも同じで、714人中451人(63%)が
  // 「ヘルプデスク」と自称しておらず「問い合わせ対応」等の作業語だけで付いていた。
  //
  // ⚠ **役割は消さない**（docs/ROLE_DEFINITION.md）。消すと営業が根拠を確認できない。
  //   マッチングが見るのは `raw_profile->'roles'->>0` ＝ **主役割だけ**なので、
  //   弱い根拠のものを主役割にしなければ順位の害は消える。印を付けて残す。
  //
  // 長い語を先に並べること（運用保守 より先に 運用 が当たると連なりが切れる）。
  const PHASE_TOKEN =
    '調査分析|要件定義|要件分析|基本設計|詳細設計|外部設計|内部設計|方式設計|設計' +
    '|開発|製造|実装|コーディング|単体テスト|結合テスト|総合テスト|受入テスト|テスト' +
    '|移行|導入|リリース|運用保守|保守運用|運用|保守'
  const PHASE_LINK =
    '(?:[\\s　]*(?:[～〜~\\-−–—・,、，/／|｜]|から|まで|および|及び)[\\s　]*)+'
  /** 工程語が2つ以上つながっている塊（＝工程の列挙） */
  const PHASE_CHAIN_SRC = `(?:${PHASE_TOKEN})(?:${PHASE_LINK}(?:${PHASE_TOKEN}))+`
  /** 工程の列挙を同じ長さの空白に潰す。位置がずれないので他の判定を壊さない */
  const maskPhaseChains = (t: string): string =>
    t.replace(new RegExp(PHASE_CHAIN_SRC, 'g'), s => ' '.repeat(s.length))

  // ── 「希望案件」ブロックは“やりたいこと”であって“やったこと”ではない（2026-09-16）──
  //
  // ユーザー指摘「pm pl が多すぎる問題」。スコア1（略称が1回出ただけ）で PM が主役割に
  // なっている実物を見たところ、大半がこれだった:
  //   「【希望案件】■PM、PMO案件希望 ■JAVA案件も対応可能でございます」
  //   「【希望案件】kintone開発 / JavaScriptフロントエンド開発 / PM・PL（顧客折衝含む上流工程）」
  //   「PM/PMOの上流案件から、手を動かすポジションまでなんでもご紹介ください！！」
  // 営業が「この人にどんな案件を紹介してほしいか」を書いている欄で、経歴ではない。
  //
  // 見出しから、次の見出し・区切り線・空行までを1ブロックとして潰す。
  const WISH_BLOCK_SRC =
    '(?:【[　 ]*(?:希望案件|希望条件|希望業務|希望ポジション|ご希望|希望)[　 ]*】|(?:希望案件|希望条件|希望業務)[　 ]*[：:])'
    + '[\\s\\S]{0,400}?(?=【|[＝=]{3,}|[─ー―-]{5,}|\\n[　 ]*\\n|$)'
  // ⚠ ブロックの切り出しは **fullText** に対して行う。prose は
  //   「20文字超 or 、。を含む行」に絞られた後なので、「【希望案件】」の見出し行
  //   （6文字・句読点なし）が落ちていて、prose だけを見ると始まりが分からない。
  //   拾った行を行単位で覚えておき、prose 側の同じ行を潰す。
  const wishLines = new Set<string>()
  {
    const g = new RegExp(WISH_BLOCK_SRC, 'g')
    let w: RegExpExecArray | null
    while ((w = g.exec(fullText)) !== null) {
      for (const l of w[0].split(/\r?\n/)) {
        const t = l.trim()
        if (t) wishLines.add(t)
      }
    }
  }
  const maskWishBlocks = (t: string): string =>
    wishLines.size === 0 ? t
      : t.split('\n').map(l => (wishLines.has(l.trim()) ? ' '.repeat(l.length) : l)).join('\n')
  // ── 到達レベル（2026-09-01 追加）────────────────────────────────────────────
  // docs/ROLE_DEFINITION.md 軸3。**同じラベルの中を「どこまでやったか」で分ける。**
  //
  // 背景（ユーザー指摘 2026-09-01）:
  //   「pmoなんて議事録取ったり、新規人材の受け入れしたり、ほぼ事務職やん」
  //   「分からずにpmoとか書いて点数上げようとするバカ人材を見抜いて」
  //   実データで、大手金融・官公庁のPMO支援（RFP〜ベンダ評価）をやった人と、
  //   資格がPowerPoint上級・普通車免許の人が、同じ「PMO」ラベルで同じ点数だった。
  //
  // ⚠ **役割は消さない。** 消すと営業が根拠を確認できなくなる。印を付けて見せる。
  //   （2026-09-01 に「必須裏付けが無ければ役割を落とす」案を検討したが、
  //    テックリード200人は全員がカナで「テックリード」と書いており、
  //    落とす設計だと正しい129人を消すところだった。実測して回避した）
  //
  // ⚠ **実測で単価が分かれた役割にだけ付ける。** 分かれない役割に印を付けても
  //   意味が無いどころか誤解を招く。直近7日・prod の平均希望単価（A/B/C）:
  //     コンサルタント 117/99/74万・アーキテクト 111/99/72万・PMO 97/76/66万
  //     PM 106/85/77万・テックリード 105/89/79万・インフラ 81/66/56万
  //   採用しなかった役割（語彙が悪く分かれない。改善したら足す）:
  //     バックエンド(86/78/79 B<C逆転)・運用保守(80/72/76 逆転)
  //     ヘルプデスク(69/69/59 A=B)・テストエンジニア(74/70/72 差なし)
  //     クラウド(母数14で判断不能)
  const ROLE_LEVEL_DEFS: Record<string, { a: RegExp; b: RegExp; c: RegExp }> = {
    'PMO': {
      a: /全社|EPMO|複数プロジェクト|横断|標準化|RFP|ベンダ評価|グランドデザイン|経営報告|PMO立ち上げ|PMO構築/,
      // 工程管理・ベンダー調整を追加（2026-09-03）。
      // 「元請けSE / PMO支援として複数ベンダー調整、工程管理、要件定義・設計の対応経験」
      // という本物のPMOが「裏付けなし」と判定されていた（語彙の不足であって本人の問題ではない）
      b: /課題管理|リスク管理|進捗管理|工数管理|工程管理|見える化|プロセス改善|WBS|要員調整|ベンダー?(?:調整|コントロール)/,
      c: /議事録|資料作成|日程調整|入退場|アカウント発行|PC手配|備品|事務/,
    },
    'プロジェクトマネージャー': {
      a: /複数プロジェクト|全体統括|[0-9]+億|[0-9]+千万|役員|経営報告|部門横断/,
      b: /予算|見積|契約|要員計画|採算|原価|コスト管理|ベンダ|顧客折衝|体制構築/,
      c: /進捗管理|課題管理|報告/,
    },
    'コンサルタント': {
      a: /経営|役員|全社|中期計画|M&A|事業戦略/,
      b: /提案|RFP|As-?Is|ToBe|グランドデザイン|業務改革|BPR|診断|評価選定/,
      c: /支援|ヒアリング/,
    },
    'アーキテクト': {
      a: /全体最適|マルチクラウド|大規模|技術戦略|標準化/,
      b: /アーキテクチャ|方式設計|非機能|全体設計|技術選定|基盤設計/,
      c: /設計/,
    },
    'テックリード': {
      a: /技術戦略|技術標準|組織|内製化/,
      b: /コードレビュー|設計レビュー|技術支援|技術選定/,
      c: /リード|牽引/,
    },
    'インフラエンジニア': {
      a: /冗長|可用性|方式設計|インフラ設計|標準化/,
      b: /構築|Linux|Windows Server|VMware|仮想化/,
      c: /監視|運用/,
    },
  }
  /** その役割をどこまでやったか。A=主導 B=担当 C=従事 -=裏付けなし。判定できない役割は '' */
  const judgeRoleLevel = (label: string): string => {
    const d = ROLE_LEVEL_DEFS[label]
    if (!d) return ''
    if (d.a.test(fullText)) return 'A'
    if (d.b.test(fullText)) return 'B'
    if (d.c.test(fullText)) return 'C'
    return '-'
  }

  const roles: string[] = []
  const roleScores: Record<string, number> = {}
  const roleLevels: Record<string, string> = {}
  const roleEvidence: Record<string, string> = {}
  /** 役割ごとの「本文で最初に出た位置」。同点の決着に使う */
  const firstAt: Record<string, number> = {}
  if (!prose.trim()) return { roles, roleScores, roleLevels, roleEvidence }

  // ── 否定された役割を落とす（2026-08-29 追加） ──────────────────────────────
  // 「運用保守NG」「ヘルプデスク以外の業務を希望」「PMOの経験はありません」を
  // そのまま役割として付けていた（実測: 直近7日で10人）。マッチングは役割を
  // 同一+15 / 系統違い-9 で採点するため、否定された役割が付くと順位が狂う。
  //
  // ただし実文面を見ると、素朴な否定判定は新しい誤りを生む:
  //   「未経験領域も自走で完遂しました」    ← 未経験 だが肯定的
  //   「C#以外にもTypeScriptも経験がある」  ← 「以外にも」は追加であって否定ではない
  //   「NG企業：NRI、…」                    ← 役割とは無関係
  // そこで「役割語の直後（15文字以内）に否定が来る」形だけに限定する。
  const NEGATION_AFTER =
    '(?:' +
    'NG(?!企業)' +                        // 「運用保守NG」（NG企業 は除く）
    '|は?不可' +                          // 「PMOは不可」
    '|は?未経験(?!領域|技術|分野|の分野)' + // 「PMOは未経験」。未経験領域/技術は肯定文なので除く
    // 「経験はありません」だけを見ていたため「経験がない」を取りこぼしていた
    // （2026-09-15 実測。控え7,325通のうち65通がこの言い回し）。
    // 例:「Android開発に関してはほとんど経験がないので難しいです」→ モバイルが付いていた
    '|(?:の|が|は)?経験(?:は|が)?(?:(?:あり|ござい)ません|な(?:い|し|く))' +
    // 「希望せず」「得意ではありません」を追加（2026-09-16 実データ）:
    //   「PMやPMOなどの調整系は得意ではありませんが、サブリーダーなどは問題ありません」
    //   「PMポジションは希望せず、現場のエンジニアリング業務での稼働を希望」
    '|は?希望(?:しません|しない|せず|しておりません|外)' +
    '|は?得意で(?:は)?(?:あり|ござい)ません' +
    '|以外(?:の|を)' +                     // 「ヘルプデスク以外の業務を希望」（以外にも は除く）
    ')'
  /** その役割語の出現が「否定された」ものか */
  const isNegated = (text: string, roleSrc: string): boolean => {
    const neg = new RegExp(`(?:${roleSrc})[^。、，（(\\n]{0,15}?${NEGATION_AFTER}`)
    return neg.test(text)
  }
  /** 否定されている出現を取り除いたテキスト（数え上げから外すため） */
  const dropNegated = (text: string, roleSrc: string): string =>
    text.replace(new RegExp(`(?:${roleSrc})[^。、，（(\\n]{0,15}?${NEGATION_AFTER}`, 'g'), '')
  const head = fullText.slice(0, 200)
  const lines = fullText.split(/\r?\n/)
  for (const { re, label, weak } of ROLE_DEFS) {
    if (!re.test(prose)) continue
    // 否定されている出現を外したうえで、まだ残っているかを見る。
    // 「運用保守NG」しか書かれていない人には運用保守を付けない。
    const posProse = isNegated(prose, re.source) ? dropNegated(prose, re.source) : prose
    if (!re.test(posProse)) continue

    // ── 根拠の強さを見る（2026-09-16）────────────────────────────────────
    // 工程の列挙の中にしか出てこない／作業語でしか出てこない役割は、
    // 「その職種だった」の主張ではないので**主役割にしない**。ラベルは残す。
    const withoutWishes = maskWishBlocks(posProse)
    const withoutPhases = maskPhaseChains(withoutWishes)
    const strongProse = weak
      ? withoutPhases.replace(new RegExp(weak.source, 'g'), s => ' '.repeat(s.length))
      : withoutPhases
    if (!re.test(strongProse)) {
      // どれで消えたのかを区別して印にする（営業に理由を見せるため）
      roleEvidence[label] = !re.test(withoutWishes) ? '希望'
        : re.test(withoutPhases) ? '作業'
        : '工程'
      roles.push(label)
      roleScores[label] = 0.5          // 必ず最後尾。0 にしないのは「根拠はある」ため
      const lv = judgeRoleLevel(label)
      if (lv) roleLevels[label] = lv
      continue
    }

    let score = 0
    // 出現回数（最大3）。工程の列挙・作業語は数に入れない。
    // あわせて「本文で最初に出た位置」を控える（同点の決着に使う。下の sort 参照）
    const g = new RegExp(re.source, 'g')
    let count = 0
    let mm: RegExpExecArray | null
    while ((mm = g.exec(strongProse)) !== null && count < 3) {
      if (firstAt[label] === undefined) firstAt[label] = mm.index
      count++
    }
    score += count
    // 冒頭（件名・営業の売り文句）
    if (re.test(head)) score += 3
    // 明示ラベル同一行 /「として」「の経歴」（対応可・も可の"盛り"文脈は除外）
    const labelLineRE = new RegExp(`(?:職種|ポジション|役割|役職)[　 ]*[：:][　 ]*[^\\n]{0,20}?(?:${re.source})`)
    // 「〜として」に +5 を与えるのは、それが本人の主たる立場として書かれているとき。
    // 「…もあり」「…経験も」のように “ついでに書いてある” 言及には与えない。
    //
    // 実データ（2026-09-03 ユーザー指摘）:
    //   COBOL22年・経験39年のエンジニアの PR 末尾に
    //   「ExcelVBA・AccessVBAを用いたツール開発やPMOとしての進捗・障害・資産管理経験もあり」
    //   とあり、この +5 だけで PMO(6点) が 運用保守(4点) を抜いて**主役割**になっていた。
    //   ユーザー判断:「これはcobolエンジニアやって。pm補佐くらいならできるのかもね」
    //   ＝ PMO は副役割としては残してよいが、先頭に来てはいけない。
    // 並記されているときは、間に挟まった他の役割を飛ばして「として」を見る（2026-09-16）。
    // それまでは「PM/PMOとして」で**最後の PMO だけ**が +5 を得ていた。
    // 区切り記号で並べただけで順位が決まるのは根拠ではない（同点の決着と同じ問題）。
    const asRoleRE = new RegExp(
      `(?:${re.source})(?:[／/・､、,][^\\s。\\n]{1,12}){0,3}(?:として|を担当|の経歴|がメイン)`
      + `(?![^\\n。]{0,15}(?:対応可|も可))`
      + `(?![^\\n。]{0,30}(?:経験も|なども|等も|もあり|もある))`,
    )
    if (labelLineRE.test(fullText) || asRoleRE.test(fullText)) score += 5
    // ラベル行の次行（経歴表の縦積み: 「ポジション」\n「PMO」）
    for (let i = 0; i < lines.length - 1; i++) {
      if (!/^[　 ]*(?:職種|ポジション|役割|役職)[　 ]*[：:]?[　 ]*$/.test(lines[i])) continue
      let j = i + 1
      while (j < lines.length && !lines[j].trim()) j++
      if (j < lines.length && re.test(lines[j])) { score += 2; break }
    }
    roles.push(label)
    roleScores[label] = score
    const level = judgeRoleLevel(label)
    if (level) roleLevels[label] = level
  }
  // スコア降順。**同点は「本人が先に書いた方」を主役割にする**（2026-09-16）。
  //
  // それまでは sort の安定性に任せており、同点なら ROLE_DEFS の宣言順
  // （PMO → PM → PL → TL → SE → PG …）で決まっていた。これは実装の都合であって
  // 根拠ではない。実測（ローカル控えの人材メール3,463通）:
  //     主役割が同点で決まっている            589通 (17.0%)
  //     うち PMO が PM に勝った                86通
  //        PM が PL に勝った                  42通
  //        PMO が PL に勝った                 23通
  //        PMO = PM = PL の三つ巴             10通
  // PMO は権限L1（決裁権なし）、PM は L4。宣言順のせいで**最も弱い解釈を機械的に選んで**
  // いた。PM案件に対する role_affinity は PM なら 1.0、PMO なら 0.2 で、差が大きい。
  //
  // 「本文で先に出た順」にした理由:
  //   ・経歴書・PR文は重要な順に書かれる。**本人の並べ方**を尊重する
  //   ・権限の高い方／低い方を優先すると、体系的に盛る／削ることになる
  //   ・営業に説明できる（「ご本人がこの順で書いています」）
  //
  // ⚠ 2026-09-03 に「同点なら到達レベルが '-' の役割を後ろへ」を入れかけて取り下げた件は
  //   この決着とは別。レベル判定の対象外な役割（システムエンジニア等）は '-' にならないため、
  //   あれは「裏付けで決める」ではなく「判定していない方を優遇する」になっていた。
  //   出現位置は全役割に等しく存在するので、その偏りが無い。
  roles.sort((a, b) =>
    (roleScores[b] - roleScores[a])
    || ((firstAt[a] ?? Number.MAX_SAFE_INTEGER) - (firstAt[b] ?? Number.MAX_SAFE_INTEGER)))
  return { roles, roleScores, roleLevels, roleEvidence }
}

// 業界判定の false positive を避けるため、複合語や明示語のみマッチさせる。
// 例:
//   - "製造" 単独 → スキルシートのフェーズ名「製造/構築」に誤マッチするため "製造業" 等を要求
//   - "教育" 単独 → 「新人教育」「ITパスポート研修」のような社内研修にも誤マッチするため
//                   「教育機関」「学校法人」「EdTech」等の業界明示語のみマッチ
//   - "学習" 単独 → 「機械学習」「自己学習」等にも誤マッチするため削除
/**
 * 業界の判定パターン。
 *
 * 【設計原則（2026-08-21 の総点検で明文化）】
 * 経歴書は「その人が何の業界に居たか」を書いた文書ではない。学歴・技術用語・一般語が
 * 大量に混ざるので、**業界名として書かれた語だけ**を拾う。裸の一般語（「大学」「通信」
 * 「公共」「広告」「HR」等）を入れると、業界情報ではなく文書の語彙を測ってしまう。
 *
 * 総点検の実測（prod 2,077人・修正前）:
 *   教育       824人付与 → うち684人(83%)は**学歴欄の「大学」だけ**が根拠
 *   通信       840人付与 → うち548人(65%)は裸の「通信」だけ（通信設定・データ通信等）
 *   人材・HR    85人付与 → うち 78人(92%)は裸の「HR」「採用業務」だけ
 *   不動産・建設 395人付与 → うち176人(45%)は「建設」「住宅」だけ（住宅ローン等）
 *   マーケ     283人付与 → うち123人(43%)は裸の「マーケ」「広告」だけ
 *   製造       572人付与 → うち227人(40%)は裸の「メーカー」だけ
 *   結果、1人あたり平均3.07業界・**4業界以上が813人(39%)**・最大12業界（全14中）。
 *   これでは絞り込みにも表示にも使えないため、弱い語を業界名つきの表現に置き換えた。
 *
 * 業界は検索スコープ（search_candidates の ILIKE）だけで使われ、
 * マッチングのスコア計算には入っていない（2026-08-21 確認）。
 */
const PROSE_INDUSTRIES: Array<{ re: RegExp; label: string }> = [
  { re: /金融機関|銀行|証券会社|証券系|保険会社|生命?保険|損害?保険|信用金庫|信託銀行|FinTech|フィンテック|金融業界|金融系|勘定系/, label: '金融' },
  { re: /医療機関|ヘルスケア|病院|クリニック|製薬|医薬品|MedTech|医療業界|電子カルテ/, label: '医療・ヘルスケア' },
  // 「メーカー」単独は「メーカー系SIer」「機器メーカーのサポート窓口」等で誤爆するため、
  // 業種を伴う複合語だけにする
  { re: /製造業|(?:電機|電気|自動車|精密|化学|食品|部品|重工|機器|半導体|産業機械)メーカー|メーカー系|大手メーカー|プラント|工場(?!勤務|常駐|地域|長)|IoT分野|FAシステム|自動車業界|電気業界|製造業界|生産管理システム/, label: '製造' },
  { re: /(?:^|[^A-Z])EC(?![A-Z])|イーコマース|eコマース|電子商取引|物流(?!倉庫担当)|運送業|商社/, label: 'EC・物流' },
  { re: /小売(?:業)?|流通(?:業)?|リテール|百貨店|スーパー|コンビニ/, label: '小売・流通' },
  // 「通信」単独はネットワーク技術者の文書に必ず出る（データ通信・通信設定・通信プロトコル）。
  // 「キャリア」単独も「キャリアパス」「キャリアシート」で誤爆していた
  { re: /通信業界|通信業|通信会社|通信キャリア|通信事業者?|通信機器メーカー|テレコム|移動体通信|携帯キャリア|キャリア(?:各社|系)/, label: '通信' },
  { re: /ゲーム業界|エンタメ|エンターテインメント|メディア業界|動画配信|配信プラットフォーム/, label: 'ゲーム・エンタメ' },
  // 「建設」「住宅」単独は「住宅ローン」（金融）「建設中」等で誤爆する
  { re: /不動産|建設業界|建設業|建設会社|建設系|ゼネコン|住宅メーカー|住宅設備|注文住宅|プロパティ|デベロッパー/, label: '不動産・建設' },
  // 「公共」単独は「公共施設」「公共交通」等で誤爆する
  { re: /官公庁|自治体|公共(?:系|分野|事業|機関|団体|案件|向け)|行政|省庁|外務省|区役所|市役所|県庁|地方公共団体/, label: '公共・官公庁' },
  // 「大学」「高校」「専門学校」は**学歴欄に必ず載る**。業界としては使えない
  { re: /教育機関|学校法人|学習塾|EdTech|eLearning|教育業界|学校教育|大学(?:向け|法人|事務|生協|システム)|文教(?:系|分野|向け)?/, label: '教育' },
  { re: /SES(?![A-Z])|受託開発|SIer|SI(?!P|[A-Z])|システムインテグレーション/, label: 'SES・SI' },
  { re: /スタートアップ|ベンチャー(?:企業)?/, label: 'スタートアップ' },
  // 「HR」「採用業務」単独は誤爆が92%だった
  { re: /人材業界|人材業|人材サービス|人材ビジネス|HRTech|HR系|採用プラットフォーム|採用マーケット/, label: '人材・HR' },
  // 「マーケ」「広告」単独は誤爆が43%だった
  { re: /マーケティング(?:業界|職|支援|部|会社)|広告代理店|広告業界|デジタルマーケ|アドテク/, label: 'マーケティング' },
]

/**
 * リモート可否を三値で決める。true=可 / false=不可 / null=記載なし。
 *
 * 以前は boolean 固定で、既定が false だった。そのためメールにリモートの記載が
 * 一切無い人材まで「リモート0/10(不可)」と断定して表示していた（2026-08-13 実害。
 * 営業から「人材の情報が足りていないのに不可と書くと、判定そのものが疑われる」と指摘）。
 * match-batch 側は null を「可否不明」として中間点にする実装が既にあるので、
 * 分からないものは null で渡す。
 */
function deriveRemoteAvailable(
  aiRemoteAvailable: boolean | null | undefined,
  workStyle: string | null,
): boolean | null {
  if (aiRemoteAvailable === true) return true
  if (workStyle === 'フルリモート' || workStyle === 'リモート可' || workStyle === 'リモート希望') return true
  if (workStyle === '常駐可') return false   // 常駐と明記されている＝根拠のある「不可」
  return null                                 // 記載なし。false（不可）と混同しない
}

const PROSE_WORKSTYLE: Array<{ re: RegExp; label: string }> = [
  { re: /フルリモート|完全リモート|100%リモート/,      label: 'フルリモート' },
  { re: /週[234]日.*リモート|リモート.*週[234]日/,     label: 'リモート可' },
  { re: /リモート[　 ]?[可能OK]/,                      label: 'リモート可' },
  { re: /常駐[　 ]?(?:不可|なし)|在宅[　 ]?希望/,     label: 'リモート希望' },
  { re: /常駐[　 ]?(?:可|OK|あり)|フル常駐/,          label: '常駐可' },
]

/**
 * 本文からワークスタイル（リモート/常駐/出社）の記載文をそのまま抽出する。
 * 「フルリモート（梅田／神戸は常駐可能）、東京は初日・緊急時出社可」のような拠点別・条件付きの
 * ニュアンスは分類では潰れるため、生の条件文を残して人が判断できるようにする（設計書:
 * docs/employment_commercialflow_design.md 同様の思想。ワークスタイルは自由記述が多い）。
 * 該当キーワードを含む文（改行・句点区切り）を最大60字程度で切り出す。無ければ null。
 */
function extractWorkStyleNote(bodyText: string, attachText: string): string | null {
  // 勤務条件は営業がメール本文で述べるもの。経歴書には案件の業務内容として
  // 「取引先に常駐し…」等が頻出し、それは本人の勤務条件ではない。
  // 本文を優先し、本文に記載が無いときだけ添付を見る
  // （実害: 23年前の案件の業務内容「取引先に常駐し小規模案件のメンテナンスが中心」が
  //  勤務形態として登録されていた・2026-08-10）
  return findWorkStyleIn(bodyText, false) ?? findWorkStyleIn(attachText, true)
}

/**
 * 1つのテキストから勤務形態の条件文を探す。
 * @param fromAttachment 添付(経歴書)由来か。案件の業務内容を強く弾く
 */
function findWorkStyleIn(src: string, fromAttachment: boolean): string | null {
  // 経歴書の案件説明を示す語。これを含む行は「本人の勤務条件」ではない。
  // sync_extractors.mjs は関数単位で複製するため、定数は関数内に置く
  const PROJECT_DESC_RE = /担当|参画|受注|従事|構築|開発|メンテナンス|運用|保守|対応|案件を/
  const t = String(src ?? '').replace(/\r/g, '')
  const KW = /(?:フル)?リモート|在宅|テレワーク|常駐|出社/g
  let m: RegExpExecArray | null
  while ((m = KW.exec(t)) !== null) {
    const idx = m.index
    let start = idx
    while (start > 0 && !/[\n。]/.test(t[start - 1]) && idx - start < 60) start--
    let end = idx
    while (end < t.length && !/[\n。]/.test(t[end]) && end - idx < 60) end++
    const rawLine = t.slice(start, end)
    // 件名・条件列挙行（「★要員即日／PMO／経験7年／…」等）は勤務形態の説明文ではない。
    // ／や/が3個以上連なる列挙・件名装飾（★【 件名:）を含む行はスキップして次の出現を探す
    const seps = (rawLine.match(/[／/｜|]/g) ?? []).length
    if (seps >= 3 || /[★]|件名[:：]/.test(rawLine)) continue
    // 人物評（PR文）は勤務形態の条件ではない。「リモート環境でも自発的に情報共有〜」等の
    // 文章を勤務形態として登録した実害があった（#132 RADSTATE MS）
    if (/コミュニケーション|人柄|性格|意欲|姿勢|貢献|対応力|力を持ち|印象|安心して|きめ細か/.test(rawLine)) continue
    // 営業の見出し・件名は個人の勤務条件ではない。bodyText は「件名＋本文」で構成されるため
    // （index.ts の bodyText 生成箇所参照）、件名がそのまま候補に上がってくる。
    // 勤務条件は一人について述べるものなので、人数や紹介文言を含む行は該当しない
    // （実害: 件名「【常駐いけます！】出社可能なエンジニア18名をご紹介！」がそのまま
    //  勤務形態として登録されていた・2026-08-10）
    if (/\d+\s*名|ご紹介|ご案内|紹介します|ご提案/.test(rawLine)) continue
    // 行全体が括弧で囲まれているものは見出し（例:「《セキュリティ・NW／リモート併用》」）。
    // ラベル付きの値（例:「【所属】弊社正社員」）は閉じ括弧で終わらないので影響しない
    // ⚠ 開き括弧と閉じ括弧が対になっているときだけ見出しとみなす。以前は「【で始まり）で終わる」
    //   も見出し扱いで、「【出社条件】 フルリモート希望（…関西圏は訪問可）」を捨てていた（2026-12-18 FM）
    if (/^\s*(?:《[^《》]*》|【[^【】]*】|〔[^〔〕]*〕|\[[^[\]]*\]|（[^（）]*）|\([^()]*\))\s*$/.test(rawLine)) continue
    // 最寄駅の行のかっこ書きに勤務条件を書く人がいる（「鷹取駅 (フルリモート希望)」2026-12-18 KA）。
    // 駅の行そのものは下で捨てるので、かっこの中身だけを勤務条件として採る。
    // 採るのはリモート・在宅の希望だけ（「新宿駅（常駐可）」は従来どおり拾わない＝既存テスト）
    if (/最[\s　]*寄/.test(rawLine)) {
      const inner = rawLine.match(/[（(]([^（）()]*(?:リモート|在宅|テレワーク)[^（）()]*)[）)]/)
      if (inner && inner[1].trim().length <= 40) return inner[1].trim()
    }
    // 案件の説明文（「元請け企業配下にて客先常駐し、〜の機能追加・改修業務に参画」等）や
    // 最寄駅の行に「常駐可」が含まれるだけの行も勤務形態の条件ではない。
    // 監査で勤務形態の12.7%が40字超の長文だった（2026-08-10）
    if (/最[\s　]*寄|沿線|徒歩\d|業務に参画|に従事|機能追加|改修業務|案件概要|プロジェクトにて/.test(rawLine)) continue
    // 添付(経歴書)側では案件の業務内容を強く弾く。本人の勤務条件ではないため。
    // 箇条書き記号を落とす前に判定する（「・」で始まることが案件説明の手がかりになる）
    if (fromAttachment && PROJECT_DESC_RE.test(rawLine)) continue
    let phrase = rawLine.trim().replace(/^[・■※☆\s　>：:【\-]+/, '').replace(/[【】]/g, '').trim()
    // 長文は勤務形態に触れている節だけに絞る（読点・中黒・全角空白で分割して該当節を採用）
    if (phrase.length > 40) {
      const seg = phrase.split(/[、。]/).find((s) => KW.test(s))
      KW.lastIndex = 0
      if (seg && seg.trim()) phrase = seg.trim()
    }
    if (phrase.length > 60) continue   // それでも長い行は説明文とみなして採用しない
    if (phrase) return phrase
  }
  return null
}

/**
 * ワークスタイル文から「客先常駐に出せるか」のざっくりタグを導出する。
 *   常駐可 / 併用可（ハイブリッド=一部出社可） / リモート希望（常駐は難しい） / null(不明)
 * あくまでヒント。判断材料の生フレーズ（extractWorkStyleNote）を必ず併記して人が正せる前提。
 */
function deriveWorkStyleTag(phrase: string | null): string | null {
  if (!phrase) return null
  const p = phrase
  const hasRemoteWord = /リモート|在宅|テレワーク/.test(p)
  const hasOnsiteWord = /常駐|出社/.test(p)
  const strictFullRemote = /フルリモート(?:のみ|必須|限定|希望)|完全リモート|リモートのみ|常駐(?:不可|なし|NG|×)/.test(p)
  // 「フルリモート希望　※初週や緊急時の出社は問題ございません」のように、出社が例外扱い
  // （初週・緊急時・必要時のみ）と明記されている場合は併用ではなくリモート希望とする（#135）
  // オンボーディング・立ち上げ・キャッチアップ期間だけの出社も例外扱い
  // （「フルリモート希望（オンボーディング時は東京へ1週間程度出社可）」2026-12-18 FM）
  const onsiteIsException = /(?:初週|初日|初回|緊急時|必要時|有事|たまに|稀に|月[1-2]回|オンボーディング|立ち上げ|立上げ|キャッチアップ|参画当初|入場時)[^\n]{0,16}(?:出社|常駐)/.test(p)
  if (/フルリモート|完全リモート/.test(p) && onsiteIsException) return 'リモート希望'
  const onsiteOk = /常駐[　 ]?(?:可|OK|あり|可能)|フル常駐|出社[　 ]?(?:可|OK|可能|必須)|週[1-5][〜~－-]?\d?[　 ]?日?[　 ]?(?:出社|リモート)|月[1-9]回?[　 ]?(?:程度)?[　 ]?出社|尚可|相談可|併用|ハイブリッド|(?:初日|緊急時)[^\n]{0,4}出社|出社まで可/.test(p)
  if (strictFullRemote && !onsiteOk) return 'リモート希望'
  if (hasRemoteWord && (hasOnsiteWord || onsiteOk)) return '併用可'
  if (/フルリモート|完全リモート|リモート(?:のみ|必須|希望|優先|限定|前提|頻度高|メイン|ベース)/.test(p)) return 'リモート希望'
  if (hasOnsiteWord) return '常駐可'
  if (hasRemoteWord) return '併用可'
  return null
}

/**
 * 営業の「他にもこういう人がいます」定型文を落とす。
 *
 * SES の紹介メールには、本人と無関係な売り込み文が入る:
 *   ※※※※※※※※
 *   以下要員以外にも多数
 *   開発、テスター、インフラ(SV,NW運用監視～構築設計)、ヘルプデスク,キッティング等
 *   エンジニアがおりますので案件を頂けますと幸いです。
 *   ※※※※※※※※
 * ここを本人の役割として拾うと、その送信元の人材全員に「ヘルプデスク」「運用保守」が付く。
 * 複数人材メールは区切り線で人ごとに分割されるため混ざらないが、
 * **1人だけのメールは本文全体が本人の欄になるので混ざる**
 * （2026-08-17 ユーザー指摘。実測: ai・more 由来のヘルプデスク率 17.4% vs 他社 11.3%）。
 *
 * 落とすのは「他の要員がいる」と明示している文の周辺だけ。
 * 本人の記述を巻き込まないよう、宣伝の合図から次の空行までに限定する。
 */
function stripAgentSolicitation(text: string): string {
  const lines = String(text ?? '').split(/\r?\n/)
  // 宣伝の始まり: 「以下要員以外にも」「上記以外にも」「他にも多数」など
  // 「要員/人材/エンジニア」という語を伴う売り込みだけを対象にする。
  // 「業務システム以外にも経験があります」のような本人の記述を巻き込まないため、
  // 単なる「以外にも」では発動させない（合成ケースで固定）
  const START_RE = /(?:要員|人材|エンジニア|技術者)\s*以外にも|他にも多数|多数(?:の)?(?:エンジニア|技術者|要員|人材)\s*が?(?:おり|ござい)/
  // 宣伝の終わり: 依頼文で締めることが多い
  const END_RE = /(?:おりますので|幸いです|お願い(?:致します|いたします|します)|ご紹介可能|募集中)/
  const out: string[] = []
  let dropping = false
  for (const line of lines) {
    if (!dropping && START_RE.test(line)) {
      dropping = true
      continue
    }
    if (dropping) {
      // 空行・区切り線・締めの文まで捨てる（最大でもその範囲で必ず抜ける）
      if (line.trim() === '' || /^[※*＊\-－—ー=＝_]{3,}$/.test(line.trim())) { dropping = false; continue }
      if (END_RE.test(line)) { dropping = false; continue }
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** 1人に付ける業界の上限。長い経歴書は本当に多業界に触れるため、全部並べると
 *  絞り込みにも表示にも使えない（2026-08-21 実測: 4業界以上が39%・最大12業界／全14中）。
 *  出現回数の多い順に主な業界だけ残す。 */
const INDUSTRY_MAX = 4

function extractFromProse(bodyText: string, attachText: string): {
  roles: string[]
  industries: string[]
  workStyle: string | null
  roleScores: Record<string, number>
  /** 役割ごとの到達レベル（A主導 / B担当 / C従事 / -裏付けなし）。判定対象外の役割はキーごと無い */
  roleLevels: Record<string, string>
  /** 根拠が弱い役割の印。'工程'=工程の列挙の中だけ / '作業'=作業語だけ。営業に理由を見せる */
  roleEvidence: Record<string, string>
  industryScores: Record<string, number>
} {
  // URL を除去（"https://example.com/cc.php" 等が PHP/HTTPS に誤マッチするのを防ぐ）
  // あわせて営業の「他にも多数おります」定型文を落とす（本人の役割ではないため）
  const cleanedBody = stripUrlsForSkillMatching(stripAgentSolicitation(bodyText))
  const cleanedAttach = stripUrlsForSkillMatching(attachText)
  const allText = cleanedBody + '\n' + cleanedAttach

  // 文章判定: 20文字超 or 読点・句点を含む行のみ抽出してスキャン
  // ただしスキルシートのフェーズ表ヘッダー行（"調査分析 要件定義 基本設計 ..." 等）は
  // 役割の false positive を引き起こすため除外する。
  // また Excel JSON 化で生成される「担当工程：xxx」等の工程キー行も除外する
  // （工程フェーズの値 "運用保守" 等が役割として誤抽出されるのを防ぐ）。
  const PROCESS_KEY_RE = /^(担当工程|担当フェーズ|参画工程|フェーズ|工程|作業工程|担当フェーズ|プロセス|process)[：:]/i
  const proseLines = allText.split(/\r?\n/).filter(
    l => (l.length > 20 || /[、。]/.test(l)) && !isPhaseTableHeader(l) && !PROCESS_KEY_RE.test(l),
  )
  const prose = proseLines.join('\n')

  // 役割: スコアリングして主（先頭）・副（以降）の順に並べる
  const { roles, roleScores, roleLevels, roleEvidence } = scoreProseRoles(prose, allText)

  // 業界判定もフェーズ表ヘッダー行を除外したテキストを対象にする
  // （以前は短い単語も拾うため全文対象だったが、誤検出が多いためフィルタ済みテキストに変更）
  const industryScanText = allText.split(/\r?\n/).filter(l => !isPhaseTableHeader(l)).join('\n')
  // 出現回数でスコア付けして多い順に並べ、上位 INDUSTRY_MAX 件だけ残す。
  // 「1回でも出たら全部付ける」だと文書の語彙を測っているだけになる（上のコメント参照）。
  const industryScores: Record<string, number> = {}
  for (const { re, label } of PROSE_INDUSTRIES) {
    const g = new RegExp(re.source, 'g')
    let count = 0
    // 20回で打ち切り（順位付けに十分・巨大な経歴書で走査が伸びるのを防ぐ）
    while (count < 20 && g.exec(industryScanText) !== null) count++
    if (count > 0) industryScores[label] = count
  }
  // 同点は PROSE_INDUSTRIES の定義順を維持（Array.sort の安定性に依拠）
  const industries = Object.keys(industryScores)
    .sort((a, b) => industryScores[b] - industryScores[a])
    .slice(0, INDUSTRY_MAX)

  let workStyle: string | null = null
  for (const { re, label } of PROSE_WORKSTYLE) {
    if (re.test(allText)) { workStyle = label; break }
  }

  return { roles, industries, workStyle, roleScores, roleLevels, roleEvidence, industryScores }
}


function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

/** Base64データをUint8Arrayに変換 */
function base64ToUint8Array(base64: string): Uint8Array {
  // data:...;base64, 形式や空白を許容
  let s = base64.trim()
  const dataUrlIdx = s.indexOf('base64,')
  if (s.startsWith('data:') && dataUrlIdx >= 0) {
    s = s.slice(dataUrlIdx + 'base64,'.length)
  }
  s = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  // padding
  const pad = s.length % 4
  if (pad === 2) s += '=='
  else if (pad === 3) s += '='
  else if (pad === 1) throw new Error('Invalid base64 length')

  const binary = atob(s)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** npm 動的 import の default / namespace 差を吸収 */
function npmDefault<T extends Record<string, unknown>>(mod: T): T {
  const d = mod as { default?: T }
  if (d.default && typeof d.default === 'object') {
    const def = d.default as Record<string, unknown>
    if (typeof def.read === 'function' || typeof def.extractRawText === 'function') return d.default as T
  }
  return mod
}

/**
 * .doc（旧バイナリ形式）からテキストを抽出するフォールバック
 * OLE2バイナリをUTF-16LEでデコードし日本語・ASCII文字列を抽出する
 */
function extractDocRawText(bytes: Uint8Array): string {
  try {
    const utf16 = new TextDecoder('utf-16le', { fatal: false }).decode(bytes)
    const matches = utf16.match(/[\u3000-\u9FFF\uFF00-\uFFEF\u30A0-\u30FF\u3040-\u309Fa-zA-Z0-9\s\u3001\u3002\uff0c\uff0e\uff1a\uff1b\uff08\uff09\u300c\u300d\u300e\u300f\u3010\u3011\u30fb\u2015\u2212\uff0d]{3,}/g) ?? []
    const result = matches.join(' ').replace(/\s+/g, ' ').trim()
    if (result.length > 50) {
      return result
    }
    return ''
  } catch {
    return ''
  }
}

/** Word(.docx/.doc)をテキストに変換 */
/** Word HTML を JSON 構造に変換する型 */
interface WordHtmlJson {
  tables: string[][][]   // tables[tableIdx][rowIdx][cellIdx]
  paragraphs: string[]   // テーブル外の段落テキスト
  cells: SpanCell[]      // colspan/rowspan を保持した結合セル情報（Excel の worksheetToCells 相当）
}

/**
 * mammoth の convertToHtml 出力を JSON 構造に変換する（node-html-parser 使用）。
 *
 * tables: テーブルごとに行・セルの2次元配列
 *   例: [[["氏名","山田太郎"],["最寄駅","渋谷"]], [["スキル","経験年数"],["Java","8年"]]]
 * paragraphs: テーブル外の段落テキスト一覧
 */
// セル内 <br> を \n に変換してテキスト抽出するヘルパー
function cellInnerText(el: { innerHTML: string }): string {
  return el.innerHTML
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .trim()
}

// 日本語履歴書の典型的なラベル語を検出するパターン
const WORD_LABEL_RE = /氏名|ふりがな|フリガナ|年齢|性別|住所|最寄|学歴|卒業|生年月|連絡先|電話番|メール|経験年|スキル|希望|単価|参画|勤務|国籍|資格|在住|案件名|環境・|役割|役職|規模|人数|担当工|期間|備考|補足|所属|会社名|企業名/

/** 値セル群を結合。全セルが1文字アルファベット（イニシャル）なら "H.S." 形式に */
function joinValueCells(valCells: string[]): string {
  if (valCells.length === 0) return ''
  const allInitials = valCells.length >= 2 && valCells.every(c => /^[A-Za-z]$/.test(c.trim()))
  if (allInitials) return valCells.map(c => c.trim()).join('.') + '.'
  return valCells.join(' ')
}

/**
 * テーブル行の cells を複数ラベル判定で分割して行文字列の配列を返す。
 *   ["氏　　名","H","S","性　　別","男"] → ["氏　　名：H.S.", "性　　別：男"]
 *   ["氏　　名","田中","太郎","性　　別","男"] → ["氏　　名：田中 太郎", "性　　別：男"]
 *   ["スキル","Java"] → ["スキル：Java"]
 */
function splitRowIntoLines(cells: string[]): string[] {
  if (cells.length <= 2) return [cells.join('：')]
  const lines: string[] = []
  let start = 0
  for (let i = 1; i < cells.length; i++) {
    const bare = cells[i].replace(/[\s　]/g, '')
    if (bare.length <= 8 && WORD_LABEL_RE.test(bare)) {
      // ラベル(start) + 値セル群を結合 → "氏名：田中 太郎" / "氏名：H.S."
      const label = cells[start]
      const valCells = cells.slice(start + 1, i)
      const values = joinValueCells(valCells)
      lines.push(values ? `${label}：${values}` : label)
      start = i
    }
  }
  const label = cells[start]
  const values = joinValueCells(cells.slice(start + 1))
  lines.push(values ? `${label}：${values}` : label)
  return lines.filter(l => l.trim())
}

/**
 * Word の <table> 1つを SpanCell[] に変換する（Excel の worksheetToCells 相当）。
 * colspan/rowspan を読み取り、結合セルの rowEnd/colEnd を正確に算出する。
 * HTML中間変換でも colspan/rowspan さえ保持されればExcelの !merges と同等の情報になる。
 */
function htmlTableToSpanCells(
  table: { querySelectorAll: (sel: string) => unknown[] },
  rowOffset: number
): { cells: SpanCell[]; rowCount: number } {
  const cells: SpanCell[] = []
  const occupied = new Set<string>()
  let r = 0
  const trs = table.querySelectorAll('tr') as Array<{ querySelectorAll: (sel: string) => unknown[] }>
  for (const tr of trs) {
    let c = 0
    const tds = tr.querySelectorAll('td, th') as Array<{ innerHTML: string; getAttribute: (n: string) => string | null }>
    for (const cellEl of tds) {
      while (occupied.has(`${r},${c}`)) c++
      const colspan = Math.max(1, parseInt(cellEl.getAttribute('colspan') || '1') || 1)
      const rowspan = Math.max(1, parseInt(cellEl.getAttribute('rowspan') || '1') || 1)
      const rEnd = r + rowspan - 1
      const cEnd = c + colspan - 1
      const value = cellInnerText(cellEl)
      if (value) cells.push({ row: r + rowOffset, col: c, colEnd: cEnd, rowEnd: rEnd + rowOffset, value })
      for (let rr = r; rr <= rEnd; rr++) {
        for (let cc = c; cc <= cEnd; cc++) occupied.add(`${rr},${cc}`)
      }
      c = cEnd + 1
    }
    r++
  }
  return { cells, rowCount: r }
}

async function htmlToWordJson(html: string): Promise<WordHtmlJson> {
  const { parse } = await import('npm:node-html-parser@6.1.13')
  const root = parse(html)

  const tables: string[][][] = []
  const cells: SpanCell[] = []
  let rowOffset = 0
  for (const table of root.querySelectorAll('table')) {
    const rows: string[][] = []
    for (const tr of table.querySelectorAll('tr')) {
      const rowCells = tr.querySelectorAll('td, th').map((cell: unknown) => cellInnerText(cell as unknown as { innerHTML: string })).filter(Boolean)
      if (rowCells.length > 0) rows.push(rowCells)
    }
    if (rows.length > 0) tables.push(rows)

    const { cells: tableCells, rowCount } = htmlTableToSpanCells(table as unknown as { querySelectorAll: (sel: string) => unknown[] }, rowOffset)
    cells.push(...tableCells)
    rowOffset += rowCount
  }

  const paragraphs: string[] = []
  for (const p of root.querySelectorAll('p, li')) {
    const text = cellInnerText(p as unknown as { innerHTML: string })
    if (text) paragraphs.push(text)
  }

  return { tables, paragraphs, cells }
}

/**
 * WordHtmlJson をフィールド抽出用テキストに変換する。
 *
 * 行内に複数ラベルがある場合は splitRowIntoLines で分割して出力。
 * セル内の \n（<br>由来）はそのまま保持。
 */
function wordJsonToText(json: WordHtmlJson): string {
  const lines: string[] = []
  // 段落（氏名・自己PR等の基本情報は通常テーブルより前に書かれている）を先に出力する。
  // テーブルを先にすると、案件履歴テーブルが長い経歴書で文字数上限
  // （cleanseWordTextのmaxChars等）に達し、末尾の基本情報が丸ごと切り捨てられる事故になる。
  for (const p of json.paragraphs) {
    lines.push(p)
  }
  for (const rows of json.tables) {
    for (const cells of rows) {
      for (const line of splitRowIntoLines(cells)) {
        lines.push(line)
      }
    }
  }
  return lines.join('\n')
}

/** Wordプロジェクト経歴テーブルから YYYY年MM月 / 現在 を収集して総月数を返す */
function parseYearMonth(s: string): Date | null {
  // 康熙部首の⽉(U+2F49/U+2F54)を標準の月(U+6708)に正規化してからマッチ
  const normalized = s.replace(/[\u2F00-\u2FFF]/g, c => {
    const map: Record<string, string> = { '\u2F49': '月', '\u2F54': '月', '\u2F22': '年' }
    return map[c] ?? c
  })
  const m = normalized.match(/(\d{4})年\s*(\d{1,2})月/)
  if (m) return new Date(parseInt(m[1]), parseInt(m[2]) - 1)
  if (/^(現在|現職|present)$/i.test(s.trim())) return new Date()
  return null
}

/** セル全体から YYYY年MM月 / 現在 パターンをすべて抽出して Date[] で返す */
function extractDatesFromCell(cell: string): Date[] {
  const normalized = normalizeDateNotation(cell).replace(/[\u2F00-\u2FFF]/g, c => {
    const map: Record<string, string> = { '\u2F49': '月', '\u2F54': '月', '\u2F22': '年' }
    return map[c] ?? c
  })
  const results: Date[] = []
  // YYYY年MM月 を全件マッチ
  for (const m of normalized.matchAll(/(\d{4})年\s*(\d{1,2})月/g)) {
    results.push(new Date(parseInt(m[1]), parseInt(m[2]) - 1))
  }
  // "現在" / "現職" / "present" が含まれていれば今日を追加（重複防止のため1回だけ）
  if (results.length === 0 && /現在|現職|present/i.test(normalized)) {
    results.push(new Date())
  }
  return results
}

function calcWordProjectMonths(json: WordHtmlJson): number | null {
  // ヘッダーチェックなし：職歴テーブルはページ分割で複数テーブルに分かれるため全テーブルをスキャン
  const dates: Date[] = []
  for (const rows of json.tables) {
    for (const row of rows) {
      for (const cell of row) {
        for (const d of extractDatesFromCell(cell)) dates.push(d)
      }
    }
  }
  if (dates.length < 2) {
    return null
  }
  dates.sort((a, b) => a.getTime() - b.getTime())
  const min = dates[0], max = dates[dates.length - 1]
  const months = (max.getFullYear() - min.getFullYear()) * 12 + (max.getMonth() - min.getMonth())
  return months > 0 ? months : null
}

/**
 * WordHtmlJson の段落・セルから「スキル名 N年」パターンを抽出して
 * { スキル名: 月数 } を返す。
 *
 * 対象: カンマ/読点で区切られた各セグメント内で
 *   - "Laravel 4年" → { Laravel: 48 }
 *   - "React 4年, Next 3年" → { React: 48, Next: 36 }
 */
function extractWordSkillYears(json: WordHtmlJson): Record<string, number> {
  const result: Record<string, number> = {}
  const allTexts = [
    ...json.paragraphs,
    ...json.tables.flat(2),
  ]
  for (const text of allTexts) {
    const segments = text.split(/[,、，\n]/)
    for (const seg of segments) {
      const m = seg.trim().match(/^(.+?)\s+(\d+(?:\.\d+)?)年(?:[^\d]|$)/)
      if (!m) continue
      let skill = m[1].trim()
      // "フレームワーク/ライブラリ: Laravel" → "Laravel"（ラベルプレフィックス除去）
      const colonIdx = Math.max(skill.lastIndexOf(':'), skill.lastIndexOf('：'))
      if (colonIdx >= 0) skill = skill.slice(colonIdx + 1).trim()
      const years = parseFloat(m[2])
      if (skill && years > 0 && years <= 50 && !/^\d/.test(skill)) {
        result[skill] = Math.round(years * 12)
      }
    }
  }
  return result
}

/**
 * PDF抽出テキストの康熙部首・CJK部首補助の正規化。
 * PDF生成ソフト（Chrome印刷・一部のExcel/Word→PDF変換）はフォントの都合で
 * 「氏→⽒(U+2F92)」「西→⻄(U+2EC4)」のような部首コードポイントを出力することがあり、
 * そのままだと【氏名】・駅名・スキル名のregexが一切マッチしない（実PDFテストで発見）。
 * 康熙部首(U+2F00-2FD5)はNFKCで通常漢字に戻る。CJK部首補助(U+2E80-2EF3)はNFKC非対応のため、
 * 単独の漢字と見た目同形のものだけ明示マップで戻す（左偏用の⺅⺡等は単独漢字の代替に使われないので放置）。
 */
function normalizePdfRadicals(text: string): string {
  const RADICAL_FIX: Record<string, string> = {
    '⺠': '民', '⻁': '虎', '⻄': '西', '⻆': '角', '⻉': '貝', '⻑': '長', '⻘': '青', '⻗': '雨',
    '⻝': '食', '⻣': '骨', '⻤': '鬼', '⻥': '魚', '⻨': '麦', '⻩': '黄', '⻫': '斉', '⻭': '歯',
    '⻯': '竜', '⻲': '亀',
  }
  return text.replace(/[⺀-⿟]/g, (ch) => RADICAL_FIX[ch] ?? ch.normalize('NFKC'))
}

/**
 * PDF（base64）からテキストを抽出する。
 * スキャンPDF（画像のみ）の場合は空文字を返す。
 */
async function extractPdfText(base64: string): Promise<string> {
  const bytes = (() => { try { return Uint8Array.from(atob(base64), c => c.charCodeAt(0)) } catch { return null } })()
  if (!bytes) return ''

  // ① 文字の描画位置(Y座標)から行を復元する。
  // extractText(mergePages) は文字列を空白で連結するだけで改行を残さないため、
  // 経歴書PDFが「改行ゼロの巨大な1行」になり、行×列の対応付けが全滅していた
  // （実害: HT の経歴書が3,755文字1行 → 技術トークン0・案件0件・2026-08-11）。
  try {
    const { getDocumentProxy } = await import('npm:unpdf@1.6.2') as {
      getDocumentProxy: (d: Uint8Array) => Promise<{
        numPages: number
        getPage: (n: number) => Promise<{ getTextContent: () => Promise<{ items: unknown[] }> }>
      }>
    }
    const pdf = await getDocumentProxy(bytes)
    const lines: string[] = []
    for (let p = 1; p <= pdf.numPages; p++) {
      const content = await (await pdf.getPage(p)).getTextContent()
      // Y座標でまとめる。同じ行の文字は Y がほぼ一致する（1未満の差は同一行とみなす）
      const byRow = new Map<number, { x: number; s: string }[]>()
      for (const it of content.items) {
        const item = it as { str?: string; transform?: number[] }
        const s = item.str ?? ''
        if (!s.trim()) continue
        const tr = item.transform
        if (!Array.isArray(tr) || tr.length < 6) continue
        const key = Math.round(tr[5])          // transform[5] = Y
        if (!byRow.has(key)) byRow.set(key, [])
        byRow.get(key)!.push({ x: tr[4], s })  // transform[4] = X
      }
      // Y は下から上に増えるので降順、行内は X 昇順で左から順に並べる
      for (const y of [...byRow.keys()].sort((a, b) => b - a)) {
        const raw = byRow.get(y)!.sort((a, b) => a.x - b.x).map((v) => v.s).join(' ')
        // pdf.js は文字を細かい単位で返すため「2026 年 7 月 14 日」のように空白が入り、
        // 日付検出（(19|20)\d{2}[年/.-]\d{1,2}）が効かなくなる。
        // 同じ問題は buildTextGridInput 側では既知だったが、regex 側には入っていなかった
        // （Issue #126 と同種。ここで詰めれば両方の経路が救われる）
        const row = raw
          .replace(/(\d)\s+([年月日])/g, '$1$2')
          .replace(/([年月])\s+(\d)/g, '$1$2')
          .replace(/(\d)\s+[\/／]\s+(\d)/g, '$1/$2')
          .trim()
        if (row) lines.push(row)
      }
    }
    if (lines.length > 1) {
      const text = lines.join('\n')
      console.log(`[PDF] テキスト抽出完了(行復元): ${pdf.numPages}ページ / ${lines.length}行 / ${text.length}文字`)
      return normalizePdfRadicals(text)
    }
    console.warn('[PDF] 行復元で1行以下。従来方式にフォールバック')
  } catch (e) {
    console.warn('[PDF] 行復元に失敗、従来方式にフォールバック:', e instanceof Error ? e.message : String(e))
  }

  // ② フォールバック: 従来どおり連結テキストを取る（スキャンPDF等はここも空になる）
  try {
    const { extractText } = await import('npm:unpdf@1.6.2') as { extractText: (pdf: Uint8Array, opts?: { mergePages?: boolean }) => Promise<{ text: string; totalPages: number }> }
    const { text, totalPages } = await extractText(bytes, { mergePages: true })
    console.log(`[PDF] テキスト抽出完了: ${totalPages}ページ / ${text.length}文字`)
    return normalizePdfRadicals(text ?? '')
  } catch (e) {
    console.warn('[PDF] テキスト抽出失敗（スキャンPDF等）:', e instanceof Error ? e.message : String(e))
    return ''
  }
}

async function extractWordText(base64: string): Promise<{ text: string; totalProjectMonths?: number; skillYears?: Record<string, number>; grid?: string[][]; links?: { cell: string; url: string }[] }> {
  try {
    const mammothMod = npmDefault(await import('npm:mammoth@1.8.0'))
    const mammoth = mammothMod as {
      extractRawText?: (o: Record<string, unknown>) => Promise<{ value?: string }>
      convertToHtml?:  (o: Record<string, unknown>) => Promise<{ value?: string }>
    }
    if (!mammoth.extractRawText && !mammoth.convertToHtml) throw new Error('mammoth が見つかりません')

    const bytes = base64ToUint8Array(base64)
    if (bytes.byteLength === 0) throw new Error('Word添付のBase64が空です')

    const tryCall = async (fn: (o: Record<string, unknown>) => Promise<{ value?: string }>): Promise<string | null> => {
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      try {
        return (await fn({ arrayBuffer: ab })).value ?? null
      } catch {
        const Buf = (globalThis as unknown as { Buffer?: { from: (u: Uint8Array) => unknown } }).Buffer
        if (Buf) return (await fn({ buffer: Buf.from(bytes) as unknown })).value ?? null
        return (await fn({ buffer: bytes as unknown })).value ?? null
      }
    }

    // convertToHtml を優先: テーブル構造をセル単位で保持できるため精度が高い
    if (mammoth.convertToHtml) {
      try {
        const html = await tryCall(mammoth.convertToHtml)
        if (html) {
          const wordJson = await htmlToWordJson(html)
          const text = wordJsonToText(wordJson)
          const totalProjectMonths = calcWordProjectMonths(wordJson) ?? undefined
          // Word・Excel 統合方式で skillYears 抽出（列名・配列・テキストパターンを全試行）
          const wordGrid = wordJson.tables.flat(1)
          const syGrid = extractSkillYearsUnified(wordGrid, wordJson.paragraphs)
          // SpanCell（colspan/rowspan保持）ベースでも抽出し、Excelと同じく品質スコアで勝者選択
          const syCells = filterSkillYears(extractSkillYearsFromCells(wordJson.cells))
          const countGrid = scoreSkillQuality(syGrid, _skillNameSet)
          const countCells = scoreSkillQuality(syCells, _skillNameSet)
          let skillYears: Record<string, number> = {}
          if (countCells > 0 || countGrid > 0) {
            skillYears = countCells >= countGrid ? syCells : syGrid
            if (syCells['_totalProjectMonths'] && !skillYears['_totalProjectMonths']) {
              skillYears['_totalProjectMonths'] = syCells['_totalProjectMonths']
            }
            if (syCells['_dateSpanMonths'] && !skillYears['_dateSpanMonths']) {
              skillYears['_dateSpanMonths'] = syCells['_dateSpanMonths']
            }
            // SpanCellベース勝者には経路コード50を付与（gridベースはUnified内で付与済み）
            if (skillYears['_extractMethod'] === undefined) skillYears['_extractMethod'] = 50
            // 確定後に必ずフィルタ（40年超・ノイズ語除外。syGrid勝者の巨大値対策）
            skillYears = filterSkillYears(skillYears)
            console.log(`[Word-skillYears-pick] grid=${countGrid} cells=${countCells} winner=${countCells >= countGrid ? 'cells' : 'grid'}`)
          }
          // Word内のハイパーリンク（Excelのrels解析相当・名簿リンク型検出用）
          const wordLinks = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m, i) => ({ cell: `a${i + 1}`, url: m[1] }))
          return { text, totalProjectMonths, skillYears: Object.keys(skillYears).length > 0 ? skillYears : undefined, grid: wordGrid, links: wordLinks.length > 0 ? wordLinks : undefined }
        }
      } catch (e) {
        console.warn('[Word] convertToHtml 失敗、extractRawText へフォールバック', e)
      }
    }

    // フォールバック: extractRawText（従来動作）
    if (mammoth.extractRawText) {
      const text = await tryCall(mammoth.extractRawText)
      if (text) return { text }
    }

    throw new Error('mammoth いずれの変換も失敗')
  } catch (e) {
    console.warn('[Word] mammoth失敗、.doc バイナリ抽出へフォールバック', e)
    const bytes = base64ToUint8Array(base64)
    return { text: extractDocRawText(bytes) }
  }
}

/**
 * CSV文字列をAIが読みやすい形式にクレンジングする
 * - 空セルが大半の行を除去（スキルシートの広大な空白部分を削除）
 * - 連続する空行を1行に圧縮
 * - 各行のセルを「値1 / 値2 / ...」形式に整形（空セルは除外）
 * - 最大文字数を制限
 */
/** スキルシート関連キーワード（Excel向け行優先フィルター用） */
const SKILL_KEYWORDS = [
  // 技術系
  'Java', 'Python', 'JavaScript', 'TypeScript', 'Go', 'Rust', 'Ruby', 'PHP', 'Swift', 'Kotlin',
  'C++', 'C#', 'Scala', 'R言語', 'COBOL', 'VBA', 'SQL', 'HTML', 'CSS',
  'React', 'Vue', 'Angular', 'Next', 'Nuxt', 'Spring', 'Django', 'Rails', 'Laravel', 'FastAPI',
  'AWS', 'GCP', 'Azure', 'Docker', 'Kubernetes', 'Terraform', 'Linux', 'Windows', 'Mac',
  'PostgreSQL', 'MySQL', 'Oracle', 'MongoDB', 'Redis', 'Elasticsearch', 'DynamoDB', 'BigQuery',
  'Git', 'GitHub', 'GitLab', 'Jenkins', 'CI/CD', 'Jira', 'Confluence', 'Slack',
  'TensorFlow', 'PyTorch', 'scikit', 'LLM', 'ChatGPT', 'Gemini', 'Bedrock',
  'Koa', 'Express', 'Flask', 'NestJS', 'GraphQL', 'REST', 'gRPC',
  // 業務・人材系
  '開発', '設計', '運用', '保守', 'テスト', 'レビュー', 'アーキテクチャ', 'インフラ',
  'プロジェクト', 'マネジメント', 'リーダー', 'スクラム', 'アジャイル', 'ウォーターフォール',
  'スキル', '経験', '期間', '年', 'ヶ月', '担当', '業務', '職務', '資格', '得意',
  '機械学習', '深層学習', 'データ分析', 'BI', 'ETL', 'バッチ', 'API', 'マイクロサービス',
]

/** 装飾・罫線系の記号パターン（Excelスキルシートによく含まれる） */
const DECORATION_RE = /^[\s★■□●◆◇▼▽△▲◎○※・－—─━═＝=\-─*#~_|/\\]+$/

function cleanseExcelCsv(csv: string, maxChars = 6000): string {
  const lines = csv.split('\n')
  const priorityLines: string[] = []  // スキル関連キーワードを含む行
  const otherLines: string[] = []     // その他の行
  let emptyLineCount = 0

  for (const line of lines) {
    // カンマ区切りでセルを分割し、空白・空セル・装飾のみセルを除去
    const cells = line.split(',')
      .map(c => c.trim().replace(/^"|"$/g, ''))  // クォート除去
      .filter(c => c !== '' && !DECORATION_RE.test(c))

    if (cells.length === 0) {
      if (emptyLineCount < 1) {
        otherLines.push('')
        emptyLineCount++
      }
      continue
    }

    emptyLineCount = 0

    const joined = cells.length === 1 ? cells[0] : cells.join(' / ')

    // スキル関連キーワードを含む行は優先バケツへ
    if (SKILL_KEYWORDS.some(kw => joined.includes(kw))) {
      priorityLines.push(joined)
    } else {
      otherLines.push(joined)
    }
  }

  // 優先行を先頭に、その他を後ろに結合
  const combined = [...priorityLines, '', ...otherLines]
  const result = combined.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return result.length > maxChars ? result.slice(0, maxChars) + '\n...(省略)' : result
}

/**
 * Word文書テキストをAIが読みやすい形式にクレンジング
 * - 連続する空行・スペースを圧縮
 * - ページ番号・ヘッダーフッターパターンを除去
 * - 連続する重複行を除去
 * - 最大文字数を制限
 */
function cleanseWordText(text: string, maxChars = 6000): string {
  const lines = text.split('\n')
  const cleaned: string[] = []
  let prevLine = ''
  let emptyLineCount = 0

  for (const rawLine of lines) {
    const line = rawLine
      // 連続スペース・全角スペースを1スペースに圧縮
      .replace(/[ \u3000\t]+/g, ' ')
      .trim()

    // ページ番号パターンを除去（「- 1 -」「1 / 5」「Page 1」「1ページ」等）
    if (/^[-\s]*\d+\s*[/／]\s*\d+[-\s]*$/.test(line)) continue
    if (/^[-\s]*\d+[-\s]*$/.test(line) && line.length <= 6) continue
    if (/^Page\s*\d+$/i.test(line)) continue
    if (/^\d+ページ$/.test(line)) continue

    // 装飾のみの行（罫線・区切り記号）を除去
    if (line.length > 0 && DECORATION_RE.test(line)) continue

    if (line === '') {
      // 空行は連続2行まで
      if (emptyLineCount < 1) {
        cleaned.push('')
        emptyLineCount++
      }
      continue
    }

    emptyLineCount = 0

    // 直前と同じ行（繰り返し）をスキップ
    if (line === prevLine) continue

    cleaned.push(line)
    prevLine = line
  }

  const result = cleaned.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return result.length > maxChars ? result.slice(0, maxChars) + '\n...(省略)' : result
}

/** 期間テキスト（"10年9ヶ月" "10ヶ月" "1年" 等）を月数に変換 */
function parseDurationToMonths(text: string): number | null {
  if (!text || typeof text !== 'string') return null
  // <Nヶ月> / 【Nヶ月】 形式（S.H型: "<6ヶ月>"）の角括弧を除去して通常パターンで処理
  const t = text.trim().replace(/^[<【〈《「『](.+)[>】〉》」』]$/, '$1')
  let months = 0
  const yearMatch = t.match(/(\d+)\s*年/)
  const monthMatch = t.match(/(\d+)\s*[ヶかカヵｶ]月/)
  if (yearMatch) {
    const y = parseInt(yearMatch[1])
    // 50年超は西暦年（例: 2020年）の誤マッチとして無視
    if (y > 50) return null
    months += y * 12
  }
  if (monthMatch) months += parseInt(monthMatch[1])
  if (months > 0) return months
  // 漢数字・書き言葉の月数対応（O.Y型: 「六ヶ月」「一年九ヶ月」「二年六ヶ月」）
  const KANJI_NUM: Record<string, number> = {
    '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6,
    '七': 7, '八': 8, '九': 9, '十': 10, '十一': 11, '十二': 12,
  }
  const kanjiYear = t.match(/([一二三四五六七八九十]+)\s*年/)
  const kanjiMonth = t.match(/([一二三四五六七八九十]+)\s*[ヶかカヵｶ]月/)
  if (kanjiYear && KANJI_NUM[kanjiYear[1]] !== undefined) months += KANJI_NUM[kanjiYear[1]] * 12
  if (kanjiMonth && KANJI_NUM[kanjiMonth[1]] !== undefined) months += KANJI_NUM[kanjiMonth[1]]
  return months > 0 ? months : null
}

/**
 * 列構造が崩れて期間列・スキル列を検出できないExcel（ゲーム業界の自由記述型経歴書等）向けの
 * 最終フォールバック。セル値が「N年」「N年Mヶ月」等の期間表記だけで構成されている箇所を
 * 全セルから拾い集めて合算する。長文中の年数表記（誤爆防止のため）は対象にせず、
 * セル全体が期間表記のみの場合に限定する。
 */
function sumStandaloneDurationValues(rows: Array<Record<string, string>>): number {
  const STANDALONE_DURATION_RE = /^\d+年(?:\d+[ヶかカヵｶ]月)?$|^\d+[ヶかカヵｶ]月$/
  let total = 0
  const seen = new Set<string>()
  for (const row of rows) {
    for (const [key, rawValue] of Object.entries(row)) {
      const v = String(rawValue ?? '').trim()
      if (!STANDALONE_DURATION_RE.test(v)) continue
      const months = parseDurationToMonths(v)
      if (!months || months <= 0 || months > 600) continue
      const dedupeKey = `${key} ${v}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      total += months
    }
  }
  return total
}

/**
 * 上記と同じく列構造が崩れた自由記述型経歴書向けのフォールバック。
 * 「2016年5月〜2022年10月」のような日付範囲や単発の「YYYY年M月」表記を全セルから集め、
 * 最も古い年月から最も新しい年月（または「現在」）までのスパンを概算の総経験月数とする。
 * ※ 個々の案件期間を合算する方式（sumStandaloneDurationValues）は、同一在籍期間中の
 *   複数案件が重複してカウントされ過大評価になるリスクがあるため、これは併用しない。
 */
function estimateDateSpanMonthsFromRows(rows: Array<Record<string, string>>): number | null {
  const allText = rows.map(r => Object.values(r).join('\n')).join('\n')
  const yms: number[] = []
  const re = /(\d{4})年(\d{1,2})月/g
  let m: RegExpExecArray | null
  while ((m = re.exec(allText)) !== null) {
    const year = parseInt(m[1], 10)
    const month = parseInt(m[2], 10)
    if (year >= 1970 && year <= 2100 && month >= 1 && month <= 12) {
      yms.push(year * 12 + month)
    }
  }
  if (/現在|継続中/.test(allText)) {
    const now = new Date()
    yms.push(now.getFullYear() * 12 + (now.getMonth() + 1))
  }
  if (yms.length < 2) return null
  const span = Math.max(...yms) - Math.min(...yms)
  return span > 0 && span <= 600 ? span : null
}

/** Excelシリアル日付（整数）を "YYYY/M" 形式に変換 */
function excelSerialToDateStr(s: string): string {
  const n = parseInt(s)
  // 25569〜50000 = 1970年〜2036年の範囲のみ変換（誤認識防止）。
  // 旧下限36526(2000年)では1990年代開始のキャリア（F.K型の1987年〜等）が読めなかった
  if (isNaN(n) || n < 25569 || n > 50000) return s
  const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000)
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}`
}

/** セル内に "2025年3月\n～\n2026年2月" 形式で開始〜終了が入っている場合に月数を抽出 */
function calcMonthsFromMultilineCell(cellValue: string): number | null {
  const parts = cellValue.split(/[\r\n]+/).map(s => s.trim())
    .filter(s => s && !/^[～~〜\-－]$/.test(s) && s !== '現在' && s !== '継続中')
  if (parts.length < 2) return null
  return calcMonthsFromDates(parts[0], parts[parts.length - 1])
}

/** 年月文字列を {year, month} に解析（元号プレフィックス・Excelシリアル・US日付形式に対応）
 *  戻り値型は sync_extractors のTS→JS変換の制約により注釈せず推論に任せる */
function parseYMParts(s: string) {
  s = normalizeDateNotation(s)
  // 和暦（昭和/平成/令和・S/H/R）+ 1〜2桁年は西暦に換算する。
  // 従来の「プレフィックス除去だけ」だと H30/4 → "30/4" → 2030年4月 と未来に誤変換されていた
  // （正: 平成30年 = 2018年）。3〜4桁年（R2020/04 等の誤記）は従来どおり除去して西暦扱い
  const eraM = s.trim().match(/^(昭和|平成|令和|[SsHhRr])\s*(\d{1,2}|元)\s*[\/\-年.]\s*(\d{1,2})/)
  if (eraM) {
    const offset = /^(?:昭和|[Ss])/.test(eraM[1]) ? 1925 : /^(?:平成|[Hh])/.test(eraM[1]) ? 1988 : 2018
    const year = offset + (eraM[2] === '元' ? 1 : parseInt(eraM[2]))
    const month = parseInt(eraM[3])
    if (month >= 1 && month <= 12 && year >= 1970 && year <= 2100) return { year, month }
  }
  // 元号プレフィックス（g=Gregorian表記・昭和/平成/令和アルファベット）を除去
  const cleaned = s.trim().replace(/^[gGhHrRsS]/, '')
  const normalized = excelSerialToDateStr(cleaned)
  // "/" "-" "年" に加えて "." も区切り文字として許容（例: "1991.10"）
  // 空白許容: mammoth(Word変換)がrun間に空白を挟むため「2008 年 5 月」形式が実在する
  const m = normalized.match(/(\d{2,4})\s*[\/\-年.]\s*(\d{1,2})/)
  if (m) {
    let year = parseInt(m[1])
    if (year < 100) year = year < 50 ? 2000 + year : 1900 + year
    const month = parseInt(m[2])
    // 月の妥当性チェック（1〜12）が欠けていたため、日付ではない小数（案件行の参加人数・
    // 生の月数等。例: "38.53333333333333"）を「年.月」と誤読し、月=53のような無効値を
    // そのまま year*12+month の計算に使ってしまい、実在しない未来日付（2042年等）を
    // 作っていた実害があった（H.Rさん: 特許システム終了日が2012→2042に誤爆）
    if (month >= 1 && month <= 12 && year >= 1970 && year <= 2100) return { year, month }
  }
  // US 日付形式 M/D/YY or M/D/YYYY（Excel が日付セルを M/D/YY で出力するケース）
  const usm = normalized.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/)
  if (usm) {
    const month = parseInt(usm[1])
    let year = parseInt(usm[3])
    if (year < 100) year = year < 50 ? 2000 + year : 1900 + year
    if (month >= 1 && month <= 12 && year >= 1970 && year <= 2100) return { year, month }
  }
  return null
}

/** "2025/06" と "2026/03" のような開始・終了年月から月数を計算（Excelシリアル日付も対応） */
function calcMonthsFromDates(start: string, end: string): number | null {
  const s = parseYMParts(start)
  const e = parseYMParts(end)
  if (!s || !e) return null
  const months = (e.year - s.year) * 12 + (e.month - s.month) + 1
  return months > 0 ? months : null
}

/**
 * 抽出結果の品質スコア。方式の勝者選択を「件数」から「正しさの重み付き合計」に変える。
 * skill_master（名前+エイリアスの正規化Set）に載っているキー=3点、載っていないキー=1点。
 * 「ゴミを多く出す方式が、正確に少なく出す方式に勝つ」従来の件数比較の欠陥への対策。
 * masterSet が null（コールドスタート・ローカルテスト）のときは全キー1点=件数と同等に退化する。
 * masterSet の型は sync_extractors のTS→JS変換の制約で any（実体は Set<string> | null）
 */
// deno-lint-ignore no-explicit-any
function scoreSkillQuality(sy: Record<string, number>, masterSet: any = null): number {
  let score = 0
  for (const k of Object.keys(sy)) {
    if (k.startsWith('_')) continue
    if (masterSet && masterSet.has(k.toLowerCase().replace(/\s+/g, ''))) score += 3
    else score += 1
  }
  return score
}

/** 期間区間（year*12+month の開始・終了ペア）の和集合を月数化する。
 * 重複・並行期間は1回だけ数える。連続区間（前の終了月の翌月から開始）は結合されるため、
 * 重複が無い場合の合計は単純加算と完全に一致する */
function unionIntervalMonths(iv: number[][]): number {
  const sorted = iv.slice().sort((a, b) => a[0] - b[0])
  let total = 0
  let curS = sorted[0][0]
  let curE = sorted[0][1]
  for (let x = 1; x < sorted.length; x++) {
    const s2 = sorted[x][0]
    const e2 = sorted[x][1]
    if (s2 <= curE + 1) curE = Math.max(curE, e2)
    else { total += curE - curS + 1; curS = s2; curE = e2 }
  }
  return total + (curE - curS + 1)
}

/** Excel シートデータ（2D 配列）からスキル別経験月数を抽出
 * Method1: プロジェクト経歴型（「使用言語」列ヘッダーを持つ形式）
 * Method2: スキル一覧型（スキル名 | X年 が近接している形式）
 */
function extractSkillYearsFromSheetData(data: string[][]): Record<string, number> {
  // ── 事前スキャン: Excel上部の「IT経験」「経験年数」宣言セルを探す ──
  // 例: 「IT経験」「7年」が同行または隣接セルにある場合
  // ★ 早期 return せず、値を記録してから Method 1〜3 を続行する
  // （経験年数宣言があってもプロジェクト行からスキル別年数を取れる場合がある）
  let headerTotalMonths: number | null = null
  const EXP_LABEL = /IT経験|開発経験|エンジニア歴|経験年数|総経験|業務経験/
  for (let i = 0; i < Math.min(30, data.length); i++) {
    const row = data[i]
    for (let j = 0; j < row.length; j++) {
      const v = String(row[j] ?? '').trim()
      if (!EXP_LABEL.test(v)) continue
      // 凡例・定義行（「凡例：◎＝業務経験1年以上」等）は経験年数の宣言ではないためスキップ
      if (/凡例|◎＝|○＝|◇＝|△＝|▲＝/.test(v)) continue
      // 同セル内に年数が含まれる場合: "IT経験: 7年" など
      const inCell = parseDurationToMonths(v)
      if (inCell) { headerTotalMonths = inCell; break }
      // 隣接セル（右±3）に年数がある場合
      for (let k = j + 1; k <= Math.min(row.length - 1, j + 3); k++) {
        const adj = parseDurationToMonths(String(row[k] ?? ''))
        if (adj) { headerTotalMonths = adj; break }
      }
      if (headerTotalMonths) break
    }
    if (headerTotalMonths) break
  }

  // ── Method 1: プロジェクト経歴型 ──
  /** 空白除去済みのヘッダー文字列が「言語/技術の列」を指すか。
   *  縦積みヘッダーにも当てられるよう、先頭行・全行連結の双方から呼ぶ */
  const isLangHeaderText = (h: string): boolean => {
    // 全角ASCII→半角ASCII正規化（"ＯＳ/ＤＢ/言語" → "OS/DB/言語"）: TMK-S型対応
    const a = h.replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    return h.includes('使用言語') || h === '言語' || h.includes('使用技術') || h.includes('技術スタック')
      || h === '技術' || h === '言語/技術'
      || h.includes('開発言語') || h.includes('PG言語')  // "OS・DB・開発言語" / "PG言語" 等の複合ヘッダー対応
      // 複合列ヘッダー対応: "言語　FW" / "言語/FW" / "言語・FW" / "言語 ツール" / "言語/DB" 等
      || (h.includes('言語') && (h.includes('FW') || h.includes('ツール') || h.includes('技術') || h.includes('DB') || h.includes('OS') || h.includes('環境') || h.includes('その他')))
      // 全角ASCII含む複合ヘッダー: "ＯＳ/ＤＢ/環境/言語/他" など（TMK-S型）
      || (h.includes('言語') && (a.includes('OS') || a.includes('DB') || a.includes('FW')))
      // "利用技術" / "機種/OS/DB等" / "OS/言語/DB" 等のヘッダー
      || h.includes('利用技術') || /機種.*OS|OS.*言語|言語.*DB|言語.*OS/i.test(h)
      // 全角ASCII正規化後の照合
      || /OS.*言語|言語.*OS|言語.*DB/i.test(a)
  }
  let langColIdx = -1
  let fwColIdx = -1
  let headerRowIdx = -1
  let durationColIdx = -1  // 「作業月数」等の純整数の月数列
  let startDateColIdx = -1
  let endDateColIdx = -1
  let noColIdx = -1  // 行番号列（通常 col[0] だが "No." ヘッダーが別列にある場合）
  let langColIdxFallback = -1
  let headerRowIdxFallback = -1
  for (let i = 0; i < Math.min(60, data.length); i++) {
    const row = data[i]
    for (let j = 0; j < row.length; j++) {
      // セル内改行がある場合は先頭行のみ使用（"言語\nDB" → "言語"）
      const v = String(row[j] ?? '').split(/[\r\n]/)[0].trim()
      // ヘッダーは通常20文字前後の短い単語。Word職務経歴書（改行のない自由文段落セル）で
      // 500文字超の長文の中にたまたま「言語」等の部分文字列が含まれるだけで、そのセル
      // 全体を言語ヘッダー列と誤認する実害があった（H.M型: 業務内容の長文が丸ごとスキル名
      // として誤爆・コロン付きゴミキー「リリース統括環境ＨＷ：SUN」等の温床になっていた）
      if (v.length > 30) continue
      // 全角スペース・半角スペースを除去した正規化ヘッダー（"言　　語" → "言語"）
      const vNorm = v.replace(/[\s　]+/g, '')
      // 複数行セルを結合した正規化ヘッダー（"作業\n月数" → "作業月数"）
      const vFull = String(row[j] ?? '').replace(/[\r\n]+/g, '').replace(/[\s　]+/g, '')
      // 言語列ヘッダーの判定。先頭行(vNorm)と全行連結(vFull)の両方で照合する。
      // 以前は先頭行しか見ておらず、"機器\nﾊﾟｯｹｰｼﾞ\nﾂｰﾙ類\nPG言語" のように
      // 目的の語が2行目以降にある縦積みヘッダーで言語列が見つからず、Method 1 全体が
      // 動かずスキル年数が0件になっていた（回帰10件中6件がこの形・2026-08-10）。
      // vFull は同じループ内で月数列・No列の判定に既に使われていたものを流用する。
      if ((isLangHeaderText(vNorm) || (vFull.length <= 30 && isLangHeaderText(vFull)))
         && langColIdx < 0) {
        // スキル一覧表（技術名を並べただけの表）のヘッダーを案件表の技術列と誤認しない。
        // 案件表は見出しのすぐ下に期間が並ぶが、スキル一覧表は技術名だけで日付が無い
        // （A_S「言　語」7行目・Y_O「開発言語」6行目を誤採用していた実害・2026-08-10）
        let hasDateBelow = false
        for (let k = i + 1; k <= Math.min(data.length - 1, i + 5); k++) {
          if ((data[k] ?? []).some((cell) => /(19|20)\d{2}[\/年.\-]\d{1,2}/.test(String(cell ?? '')))) {
            hasDateBelow = true; break
          }
        }
        if (hasDateBelow) { langColIdx = j; headerRowIdx = i }
        // 検証を通る見出しが1つも無ければ、最初の候補を使う（従来動作へのフォールバック）
        else if (langColIdxFallback < 0) { langColIdxFallback = j; headerRowIdxFallback = i }
      }
      // 「開発環境」は具体列名（言語・使用言語等）が最後まで見つからなかった場合の保険。
      // 「開発環境」は機種/OS/言語/DB/ツールをまとめた"グループ見出し"であることが多く（H.R型）、
      // 直接ヒットさせると本物の「言語」列より先にスキャンが打ち切られ、隣の「機種」列
      // （Win10等のOS名）が言語列として誤採用される実害があった。ループを抜けた後にだけ判定する
      if (vNorm.includes('開発環境') && langColIdxFallback < 0) { langColIdxFallback = j; headerRowIdxFallback = i }
      if ((vNorm.includes('FW') || vNorm.includes('ツール') || vNorm.includes('フレームワーク') || vNorm.includes('ミドル')) && fwColIdx < 0 && j !== langColIdx) fwColIdx = j
      // 純整数の月数列を検出（「作業月数」「月数」「期間（月）」「期間」等）
      // vFull も使うことで "作業\n月数" → "作業月数" のような改行含みヘッダーも検出できる（ＹＫ型）
      if ((/^作業月数$|^月数$|^期間[\(（]月|^期間$/.test(vNorm) || /^作業月数$|^月数$|^期間[\(（]月|^期間$/.test(vFull)) && durationColIdx < 0) durationColIdx = j
      // 作業期間列（"2017.04 ～ 2019.12" 形式の日付範囲を含む列）→ periodRangeColIdx として別途管理
      if ((/^作業期間$|^稼働期間$|^プロジェクト期間$|^PJ期間$|^参画期間$|^在籍期間$|^業務期間$|^開発期間$/.test(vNorm) || /^作業期間$|^稼働期間$|^プロジェクト期間$|^PJ期間$|^参画期間$|^在籍期間$|^業務期間$|^開発期間$/.test(vFull)) && durationColIdx < 0) durationColIdx = j
      // 開始・終了日付列（"終了年月：システム名" のような複合ヘッダーにも対応）
      if ((/^開始年月$|^開始$/.test(vNorm) || /^開始年月$|^開始$/.test(vFull)) && startDateColIdx < 0) startDateColIdx = j
      if ((/^終了年月$|^終了$/.test(vNorm) || /^終了年月$|^終了$/.test(vFull) || vNorm.startsWith('終了年月') || vNorm.startsWith('終了：')) && endDateColIdx < 0) endDateColIdx = j
      // 行番号列（"No." "No" "№" "項番" 等）。
      // 「項番」が未登録だったため noColIdx が見つからず、col[1]の値が日付にも
      // 継続行の終了日にもなる列でdurCellIsDate判定が誤って有効化され、プロジェクトの
      // 終了日だけの継続行が独立したデータ行として二重計上される実害があった（S.Y型）
      if ((/^(No\.?|No|№|番号|項目番号|項番)$/i.test(vNorm) || /^(No\.?|No|№|番号|項目番号|項番)$/i.test(vFull)) && noColIdx < 0) noColIdx = j
    }
    if (langColIdx >= 0) break
  }
  // 具体列名が最後まで見つからなかった場合のみ「開発環境」保険を採用（K.J型）
  if (langColIdx < 0 && langColIdxFallback >= 0) {
    langColIdx = langColIdxFallback
    headerRowIdx = headerRowIdxFallback
  }
  if (langColIdx >= 0) {
    const skillMonths: Record<string, number> = {}
    // スキルごとの期間記録: 日付が特定できた行は区間として貯め、後で和集合で月数化する。
    // 並行案件で同じスキルが複数行にあると単純加算では実年数（年齢）を超えるための対策。
    // 日付が取れない行（純整数の月数列等）は時間軸に置けないため従来どおり加算
    const skillIntervals: Record<string, number[][]> = {}
    const skillDatelessMonths: Record<string, number> = {}
    // プロジェクト期間の重複なし合計（経験年数推定用）
    const projectPeriods: Array<{ start: string; end: string; months: number; startYM: number | null; endYM: number | null }> = []
    let prevProcessedNo = ''  // マージセル重複スキップ用
    for (let i = headerRowIdx + 1; i < data.length; i++) {
      const row = data[i]
      // noCell: col[0] の最初の行だけを使用（マルチライン "1\n(6ヶ月間)\n..." → "1"）
      // 丸数字（①②…⑳）も行番号として扱う（K.J型のWord経歴表）
      const circled = (s: string) => s.replace(/[①-⑳]/g, (c) => String(c.charCodeAt(0) - 0x2460 + 1))
      const noCell = circled(String(row[0] ?? '').split(/[\r\n]/)[0].trim()).replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      // 通常: col[0] が行番号（数字）かどうか。
      // 例外1: 開始年月列が col[0] の場合（「開始年月」ヘッダーが検出済み）は日付でもOK
      // 例外2: "No." 列が col[0] 以外にある場合（noColIdx > 0）は該当列の値を確認
      const altNoCell = noColIdx > 0 ? circled(String(row[noColIdx] ?? '').trim()).replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)) : ''
      // durationColIdx に日付が入っているケース（行番号なし・noColIdx未検出）:
      // TMK-S型: 行番号なし、作業期間 col[0〜] に日付が直接入っているパターン
      const durDateRaw = durationColIdx >= 0 ? String(row[durationColIdx] ?? '').trim() : ''
      const durCellIsDate = durationColIdx >= 0 && noColIdx < 0 &&
        /^\d{4}[\/\-年.]\d{1,2}|^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(durDateRaw)
      // O.M型: No列が無く行頭が空でも、言語セルが埋まっていて行内に日付があればデータ行。
      // M.N型: [2026][年][4][月] のように年月が別セルに分割される形式は結合してから判定
      const langCellPeek = String(row[langColIdx] ?? '').trim()
      // col[0]（行番号列）は結合対象から除外する。含めると行番号("3")が隣接の年("2023")と
      // 連結され「32023」のような架空の年になる実害があった（N.J型: 1987年に誤爆）
      const joinRowHead = (rw: string[]) => (rw ?? []).slice(1, 8).map((c) => String(c ?? '').trim()).join('')
      // 「) : null」で行が終わると sync_extractors が戻り値型注釈と誤認するため null 側を先に書く
      const joinedRowDate = langCellPeek === '' ? null : parseYMParts(joinRowHead(row))
      const rowAnyDate = langCellPeek !== '' && (joinedRowDate !== null || row.some((c, ci) => {
        if (ci === langColIdx) return false
        const t = String(c ?? '').trim()
        return t !== '' && t.length <= 40 && (parseYMParts(t) !== null || /^(現在|継続中?)$/.test(t))
      }))
      const isDataRow = /^\d+$/.test(noCell) ||
        (startDateColIdx === 0 && /\d/.test(noCell)) || // 開始日付が col[0] の場合
        (noColIdx > 0 && /^\d+$/.test(altNoCell)) || // "No." 列が別にある場合
        durCellIsDate ||  // TMK-S型: durationCol に日付がある場合（行番号なし）
        rowAnyDate  // O.M型
      const effectiveNoCell = noCell || altNoCell || (durCellIsDate ? durDateRaw : '') || (rowAnyDate ? 'D' : '')
      if (!effectiveNoCell || !isDataRow) continue
      // マージセルで同じ行番号が複数行に展開されている場合の重複スキップ
      // （A.I型: No.列が2,3列ともに"1"として展開される）
      if (noColIdx > 0 && altNoCell === prevProcessedNo) continue
      prevProcessedNo = altNoCell || noCell
      const langCell = String(row[langColIdx] ?? '').trim()
      const fwCell = fwColIdx >= 0 ? String(row[fwColIdx] ?? '').trim() : ''
      // この行の期間が日付として特定できたら記録する（スキル別の区間マージ用）
      let rowStartYM: number | null = null
      let rowEndYM: number | null = null
      const calcSpan = (a: string, bRaw: string): number | null => {
        // 「現在」「継続中」は今日の年月として扱う（現職案件）
        const b = /^(現在|継続中?|present)$/i.test(bRaw.trim())
          ? `${new Date().getFullYear()}/${new Date().getMonth() + 1}`
          : bRaw
        const m = calcMonthsFromDates(a, b)
        if (m) {
          const sP = parseYMParts(a)
          const eP = parseYMParts(b)
          if (sP && eP) { rowStartYM = sP.year * 12 + sP.month; rowEndYM = eP.year * 12 + eP.month }
        }
        return m
      }
      // calcMonthsFromMultilineCell と同じ分解ロジックで、日付の記録だけ追加したもの
      const spanFromMultiline = (cellValue: string): number | null => {
        const parts = cellValue.split(/[\r\n]+/).map(s => s.trim())
          .filter(s => s && !/^[～~〜\-－]$/.test(s) && s !== '現在' && s !== '継続中')
        if (parts.length < 2) return null
        return calcSpan(parts[0], parts[parts.length - 1])
      }
      // 期間は次の行の "10年9ヶ月" テキストから取得（最大3行後まで・col[1]とcol[2]を確認）
      let months: number | null = null
      // HM型: col[0] にマルチライン "1\n(6ヶ月間)\n..." 形式で期間が埋め込まれている場合
      {
        const col0Full = String(row[0] ?? '').trim()
        if (col0Full.includes('\n')) {
          months = parseDurationToMonths(col0Full) || null
        }
      }
      // ★ 作業月数列（純整数 or 日付範囲）が検出済みの場合は優先使用
      // ただし durationColIdx が行番号列（noColIdx=0 または col[0]）と同じ場合は純整数として使わない
      // （S.K型: 「期間」が col[0] だが data rows の col[0] は行番号 "1","2"... なのでその値は月数ではない）
      const durColIsRowNumCol = durationColIdx >= 0 && (durationColIdx === 0 || durationColIdx === noColIdx)
      if (durationColIdx >= 0) {
        const durRaw = String(row[durationColIdx] ?? '').trim()
        const durNum = parseInt(durRaw, 10)
        if (!durColIsRowNumCol && !isNaN(durNum) && durNum > 0 && durNum <= 600 && String(durNum) === durRaw) {
          months = durNum
          // 「期間」列は月数のはずが、実際には開始〜終了の日数が入っている表記が存在する
          // （H.H型: 例 開始/終了差2557日に対し「期間」列2569。総経験が数百年になる実害）。
          // 本物の開始・終了列が同じ行にあれば、そこから計算した月数と突き合わせ、
          // 「期間」列の値が日数（月数の目安20〜40倍）に見えるときはそちらを信頼する
          if (startDateColIdx >= 0 && endDateColIdx >= 0) {
            const dateSpan = calcSpan(String(row[startDateColIdx] ?? ''), String(row[endDateColIdx] ?? ''))
            if (dateSpan && dateSpan > 0 && durNum / dateSpan >= 20 && durNum / dateSpan <= 40) {
              months = dateSpan
            }
          }
        }
        // 期間列が日付範囲 "2017.04 ～ 2019.12" / "2020/04〜2023/03" 形式の場合
        if (!months) {
          // マルチライン（"2017.04\n～\n2019.12"）にも対応
          months = spanFromMultiline(durRaw)
          if (!months) {
            const rangeM = durRaw.match(/(.+?)\s*[〜～~\-－]+\s*(.+)/)
            if (rangeM) {
              const endVal = /現在|今|present|継続/i.test(rangeM[2]) ? new Date().getFullYear() + '/' + (new Date().getMonth() + 1) : rangeM[2]
              months = calcSpan(rangeM[1], endVal)
            }
          }
          // parseDuration も試す（"1年6ヶ月" 等）
          if (!months) months = parseDurationToMonths(durRaw)
        }
        // durationColIdx列が日付(>600)でmonthsがまだ未取得の場合、隣接列の純整数を月数として試用。
        // ただし [2026][年][4][月] の分割セル日付行（M.N型）では「4」を月数と誤認するため無効化
        if (!months && !joinedRowDate) {
          for (let adj = 1; adj <= 8 && !months; adj++) {
            const adjIdx = durationColIdx + adj
            if (adjIdx >= row.length) break
            const adjRaw = String(row[adjIdx] ?? '').trim()
            const adjNum = parseInt(adjRaw, 10)
            if (!isNaN(adjNum) && adjNum > 0 && adjNum <= 600 && String(adjNum) === adjRaw) {
              months = adjNum
            }
          }
        }
      }
      if (!months) {
        // TMK-S型（durCellIsDate=true）: durationColIdx に日付がある → ～行を探して終了日を見つける
        if (durCellIsDate) {
          const startDateStr = String(row[durationColIdx] ?? '').trim()
          let endDateStr = ''
          let durTextStr = ''
          for (let di = 1; di <= 20 && !months; di++) {
            if (i + di >= data.length) break
            const subRow = data[i + di]
            const subDurCell = String(subRow[durationColIdx] ?? '').trim()
            if (/^[〜～~]$/.test(subDurCell)) continue  // ～ 行はスキップ
            // 期間テキスト（"08年05ヶ月" 形式）優先
            const durParsed = parseDurationToMonths(subDurCell)
            if (durParsed && durParsed > 0) { months = durParsed; break }
            // 終了日（"2002/8" 形式）
            if (!endDateStr && /^\d{4}[\/\-年.]\d{1,2}|^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(subDurCell)) {
              endDateStr = subDurCell
            } else if (endDateStr && di > 3) {
              // 終了日は見つかったがduration textがない → date計算で確定
              months = calcSpan(startDateStr, endDateStr); break
            }
            // 次のプロジェクト開始日（終了日確認後さらに新しい日付）が来たら終了
            if (endDateStr && /^\d{4}[\/\-年.]\d{1,2}/.test(subDurCell) && subDurCell !== endDateStr) {
              months = calcSpan(startDateStr, endDateStr); break
            }
          }
          if (!months && endDateStr) months = calcSpan(startDateStr, endDateStr)
        } else {
          // 同一行の日付ペアと近傍行の期間テキストを両方求めて突き合わせる（2026-07-20）:
          //  - 両方あり かつ ±2ヶ月で一致 → 日付ペアを採用（区間になり重複期間マージが効く）
          //  - 両方あり かつ 乖離 → 本人が明記した期間テキストを信頼（MK型: 日付ペアが実稼働と
          //    合わない行が実在。区間は信頼できないため日付なし扱い）
          //  - 片方のみ → ある方を採用（N_Y型: 旧テキスト優先では日付しか無い案件を数え漏れ）
          const pairMonths = calcSpan(String(row[1] ?? ''), String(row[3] ?? ''))
            ?? calcSpan(String(row[1] ?? ''), String(row[2] ?? ''))
          const pairStartYM = rowStartYM
          const pairEndYM = rowEndYM
          let textMonths: number | null = null
          const maxDi = durationColIdx >= 0 ? 5 : 3  // durationColIdx あり → 最大5行後まで確認
          for (let di = 1; di <= maxDi && !textMonths; di++) {
            if (i + di < data.length) {
              const subRow = data[i + di]
              // durationColIdx の列も確認（S.K/S.I型: 期間列に "4カ月" / "0年10ヶ月" が別行に入る）
              if (durationColIdx >= 0) {
                textMonths = parseDurationToMonths(String(subRow[durationColIdx] ?? ''))
              }
              if (!textMonths) {
                // col[0] も確認（HM型: 期間が "1\n(6ヶ月間)" → 次行 col[0] = "(6ヶ月間)"）
                textMonths = parseDurationToMonths(String(subRow[0] ?? ''))
                     ?? parseDurationToMonths(String(subRow[1] ?? ''))
                     ?? parseDurationToMonths(String(subRow[2] ?? ''))
              }
            }
          }
          if (pairMonths && textMonths) {
            if (Math.abs(pairMonths - textMonths) <= 2) {
              months = pairMonths
              rowStartYM = pairStartYM
              rowEndYM = pairEndYM
            } else {
              months = textMonths
              rowStartYM = null  // 区間として信頼できないため日付なし扱い（単純加算）
              rowEndYM = null
            }
          } else if (!months) {
            months = pairMonths ?? textMonths
            if (textMonths && !pairMonths) { rowStartYM = null; rowEndYM = null }
          }
        }
      }
      // col[1] に "2025年3月\n～\n2026年2月" 形式で開始〜終了が入っている場合
      if (!months) months = spanFromMultiline(String(row[1] ?? ''))
      // col[1] が日付範囲 "2017.04 ～ 2019.12" の場合（単一セル）
      if (!months) {
        const col1 = String(row[1] ?? '').trim()
        const rangeM1 = col1.match(/(.+?)\s*[〜～~\-－]+\s*(.+)/)
        if (rangeM1) {
          const endVal1 = /現在|今|present|継続/i.test(rangeM1[2]) ? new Date().getFullYear() + '/' + (new Date().getMonth() + 1) : rangeM1[2]
          months = calcSpan(rangeM1[1], endVal1)
        }
      }
      // 明示的な開始・終了列がある場合
      if (!months && startDateColIdx >= 0 && endDateColIdx >= 0) {
        months = calcSpan(String(row[startDateColIdx] ?? ''), String(row[endDateColIdx] ?? ''))
      }
      // col[1]/col[2] が開始・終了日付（M/D/YY形式 等）の場合
      if (!months) months = calcSpan(String(row[1] ?? ''), String(row[2] ?? ''))
      // col[1]/col[3] が別々の日付の場合（またはExcelシリアル日付）
      if (!months) months = calcSpan(String(row[1] ?? ''), String(row[3] ?? ''))
      // ペア行型: 次行の col[0] or col[1] が "～" で始まる場合、次行の col[1] or col[2] が終了日 (SH型・K.U型)
      if (!months && i + 1 < data.length) {
        const nextRow = data[i + 1]
        const nextCol0 = String(nextRow[0] ?? '').trim()
        const nextCol1 = String(nextRow[1] ?? '').trim()
        const nextCol2 = String(nextRow[2] ?? '').trim()
        if (/^[〜～~]/.test(nextCol0)) {
          // K.U型: nextRow[0]="～1996.3" or nextRow[0]="～", nextRow[1]="38657"
          const endDate = nextCol0.replace(/^[〜～~：:]+/, '').trim()
          if (endDate) months = calcSpan(String(row[1] ?? ''), endDate)
          if (!months) months = calcSpan(String(row[1] ?? ''), nextCol1)
          if (!months) months = calcSpan(String(row[1] ?? ''), nextCol2)
        } else if (/^[〜～~]/.test(nextCol1)) {
          // SH型: nextRow[1]="～", nextRow[2]=endSerial
          if (!months) months = calcSpan(String(row[1] ?? ''), nextCol2)
        }
        // K.U型2: nextRow[1] が "～YYYY.M" 形式
        if (!months && /^[〜～~]/.test(nextCol1)) {
          const endDate2 = nextCol1.replace(/^[〜～~：:]+/, '').trim()
          if (endDate2) months = calcSpan(String(row[1] ?? ''), endDate2)
        }
      }
      // 汎用横断走査（RH型）: 日付列の位置が不定でも、行内の日付セル（先頭16列）を集めて
      // 最初=開始・最後=終了とみなす。誤検出を避けるため2個以上あるときのみ
      if (!months) {
        const rowYMs: number[] = []
        for (let ci = 0; ci < Math.min(row.length, 16); ci++) {
          if (ci === langColIdx || ci === fwColIdx) continue
          const t = String(row[ci] ?? '').trim()
          if (!t || t.length > 40) continue
          if (/^(現在|継続中?)$/.test(t)) { rowYMs.push(new Date().getFullYear() * 12 + new Date().getMonth() + 1); continue }
          const p = parseYMParts(t)
          if (p) rowYMs.push(p.year * 12 + p.month)
        }
        if (rowYMs.length >= 2 && rowYMs[rowYMs.length - 1] >= rowYMs[0]) {
          const spanM = rowYMs[rowYMs.length - 1] - rowYMs[0] + 1
          if (spanM <= 600) {
            months = spanM
            rowStartYM = rowYMs[0]
            rowEndYM = rowYMs[rowYMs.length - 1]
          }
        }
      }
      // K.I型: durationCol（作業期間等）の列に日付が縦積み（開始→～→終了/現在）
      if (!months && durationColIdx >= 0) {
        const sC = parseYMParts(String(row[durationColIdx] ?? '').trim())
        if (sC) {
          for (let dj = 1; dj <= 3 && !months; dj++) {
            const v = String((data[i + dj] ?? [])[durationColIdx] ?? '').trim()
            if (!v || /^[〜～~\-－]+$/.test(v)) continue
            const eC = /^(現在|継続中?)$/.test(v)
              ? { year: new Date().getFullYear(), month: new Date().getMonth() + 1 }
              : parseYMParts(v)
            if (eC) {
              const sI = sC.year * 12 + sC.month
              const eI = eC.year * 12 + eC.month
              if (eI >= sI && eI - sI <= 600) { months = eI - sI + 1; rowStartYM = sI; rowEndYM = eI }
            }
            break
          }
        }
      }
      // M.N型: 分割セル結合日付の縦積み（本行=開始・2〜3行下=終了。間の「～」行はスキップ）
      if (!months && joinedRowDate) {
        for (let dj = 1; dj <= 3 && !months; dj++) {
          const joined = joinRowHead(data[i + dj] ?? [])
          if (!joined || /^[〜～~\-－]+$/.test(joined)) continue
          const eJ = parseYMParts(joined)
          if (eJ) {
            const sI = joinedRowDate.year * 12 + joinedRowDate.month
            const eI = eJ.year * 12 + eJ.month
            if (eI >= sI && eI - sI <= 600) { months = eI - sI + 1; rowStartYM = sI; rowEndYM = eI }
          }
          break
        }
      }
      // 縦積み日付型（F.K型）: 開始日付が本行col[1]・終了日付が次行col[1]。
      // 次行が新しい案件行（col[0]が行番号）の場合は別案件の開始日と誤ペアになるため除外
      if (!months && i + 1 < data.length) {
        const nrow = data[i + 1] ?? []
        const nextNo = String(nrow[0] ?? '').split(/[\r\n]/)[0].trim()
        if (!/^\d+$/.test(nextNo)) {
          months = calcSpan(String(row[1] ?? ''), String(nrow[1] ?? ''))
        }
      }
      if (!months || months <= 0) continue
      projectPeriods.push({ start: String(row[1] ?? ''), end: String(row[3] ?? ''), months, startYM: rowStartYM, endYM: rowEndYM })
      // 【DBツール】等のセクション見出しは除去（IS型Word: 「【DBツール】GCP・BigQuery」対策）。
      // 中点・は「ASCIIを含むトークンのみ」さらに分割する（GCP・BigQuery は分割し、
      // 運用・保守 のような日本語複合語は壊さない）
      const rawSkillLines = (langCell + '\n' + fwCell).replace(/【[^】\n]*】/g, '\n')
        .split(/[\n\r、，,／]+/)
        .flatMap((s) => /[A-Za-z]/.test(s) ? s.split(/[・]/) : [s])
        .map(s => s.trim())
        .filter(s => s && s !== '-' && s !== '－' && !/^[\s\-－]+$/.test(s))
      const skillTexts: string[] = []
      for (const line of rawSkillLines) {
        // "OS : Windows NT" / "言語　：　Access/VBA" / "Server：日立、DELL、HP" 等の
        // 「カテゴリ: 値」形式を値部分だけ取り出す（F.K型: Server/PC ラベルが未対応で
        // ラベル込みの値がゴミキー化していた実害）
        const colonIdx = Math.max(line.lastIndexOf('：'), line.lastIndexOf(':'))
        if (colonIdx > 0 && colonIdx < line.length - 1) {
          const prefix = line.slice(0, colonIdx).replace(/[\s　]+/g, '')
          // OS/DB/言語/FW/MW等の短いカテゴリラベルの場合はコロン後を値として使う
          if (/^(OS|DB|言語|FW|MW|NW|環境|ツール|その他|Server|PC|サーバ|サーバー|機種|ハードウェア|HW|クラウド)$/i.test(prefix)) {
            const vals = line.slice(colonIdx + 1).split(/[\s　\/、]+/).map(s => s.trim()).filter(s => s.length >= 2)
            skillTexts.push(...vals)
            continue
          }
        }
        skillTexts.push(line)
      }
      const hasRowDates = rowStartYM !== null && rowEndYM !== null && rowEndYM >= rowStartYM
      for (const skill of skillTexts) {
        if (hasRowDates) {
          if (!skillIntervals[skill]) skillIntervals[skill] = []
          skillIntervals[skill].push([rowStartYM as number, rowEndYM as number])
        } else {
          skillDatelessMonths[skill] = (skillDatelessMonths[skill] ?? 0) + months
        }
      }
    }
    for (const skill of Object.keys(skillIntervals)) {
      skillMonths[skill] = (skillMonths[skill] ?? 0) + unionIntervalMonths(skillIntervals[skill])
    }
    for (const skill of Object.keys(skillDatelessMonths)) {
      skillMonths[skill] = (skillMonths[skill] ?? 0) + skillDatelessMonths[skill]
    }
    if (Object.keys(skillMonths).length > 0) {
      // プロジェクト合計月数を特殊キーとして付与（経験年数フォールバック用）
      // headerTotalMonths（上部宣言）が取れていれば優先的に使用
      if (headerTotalMonths && !skillMonths['_totalProjectMonths']) {
        skillMonths['_totalProjectMonths'] = headerTotalMonths
      }
      if (projectPeriods.length > 0) {
        // 総経験は「並行案件の月数を単純合計」ではなく、スキル別と同じくunion-mergeする。
        // 個人事業主・フリーランスが複数契約を並行稼働するケースで単純合計すると、
        // 実年齢を大きく超える総経験（H.H型: 588年）になっていた実害があった。
        // 日付区間のない行（期間テキストのみ）は従来どおり単純加算で埋め合わせる
        const periodsWithDates = projectPeriods.filter(p => p.startYM !== null && p.endYM !== null && (p.endYM as number) >= (p.startYM as number))
        const periodsWithoutDates = projectPeriods.filter(p => !(p.startYM !== null && p.endYM !== null && (p.endYM as number) >= (p.startYM as number)))
        const unionMonths = periodsWithDates.length > 0
          ? unionIntervalMonths(periodsWithDates.map(p => [p.startYM as number, p.endYM as number]))
          : 0
        const datelessSum = periodsWithoutDates.reduce((s, p) => s + p.months, 0)
        const totalProjectMonths = unionMonths + datelessSum
        if (!skillMonths['_totalProjectMonths']) skillMonths['_totalProjectMonths'] = totalProjectMonths
        // max日付 − min日付 スパン（空白期間込みのキャリア全体幅）
        // 解決済みの startYM/endYM を優先して使う。生文字列を再パースすると「現在」「継続中」で
        // 終わる進行中案件の end が落ち、スパンが「最後の日付付き終了」で打ち切られる
        // （2020/10〜現在 の経歴が 2025/02 までの53ヶ月＝4年になっていた実害があった）。
        // 上流の endYM は既に「現在」を今月に解決している（同関数内の期間セル解析と同じ扱い）
        const parseYM = (s: string) => {
          const m = s.match(/(\d{2,4})[\/\-年](\d{1,2})/)
          if (!m) return null
          let year = parseInt(m[1])
          if (year < 100) year = year < 50 ? 2000 + year : 1900 + year
          return year * 12 + parseInt(m[2])
        }
        const starts = projectPeriods.map(p => p.startYM ?? parseYM(p.start)).filter((v): v is number => v !== null)
        const ends   = projectPeriods.map(p => p.endYM   ?? parseYM(p.end)).filter((v): v is number => v !== null)
        if (starts.length > 0 && ends.length > 0) {
          const spanMonths = Math.max(...ends) - Math.min(...starts) + 1
          if (spanMonths > 0) skillMonths['_dateSpanMonths'] = spanMonths
        }
      }
      skillMonths['_extractMethod'] = 10  // Method 1: プロジェクト経歴型（列ヘッダー）
      return filterSkillYears(skillMonths)
    }
  }
  // ── Method 1.6: 複数年数列テーブル型（W.S/T.S/K.M型）──
  // ヘッダー行に「年数」が複数回現れ、各スキル種別（開発言語/DB/OS等）が横並びに配置される形式
  // 例: "開発言語 | 年数 | DB・FW | 年数 | OS | 年数" の各列ペアからスキルと年数を抽出
  {
    const YEAR_NUM_HEADER = /^年数$|^Years?$/i
    const SKIP_SKILL_HEADER = /^業務経験$|^業務工程$|^担当工程$|^役割$|^規模$|^人数$|^備考$|^その他$|^合計$|^環境[・ツール]?$/
    // ヘッダー行を探す: 「年数」が2回以上出現する行
    let m16HeaderRow = -1
    const m16YearCols: number[] = []   // 「年数」列の idx
    const m16SkillCols: number[] = []  // 各「年数」列に対応するスキル列 idx
    for (let i = 0; i < Math.min(40, data.length); i++) {
      const row = data[i]
      const yearIdxs: number[] = []
      for (let j = 0; j < row.length; j++) {
        const v = String(row[j] ?? '').replace(/[\r\n]+/g, '').replace(/[\s　]+/g, '')
        if (YEAR_NUM_HEADER.test(v)) yearIdxs.push(j)
      }
      if (yearIdxs.length >= 2) {
        m16HeaderRow = i
        for (const yj of yearIdxs) {
          // スキル列 = 年数列の直前に最も近い空でないセル（ただし別の年数列は除く）
          for (let k = yj - 1; k >= 0; k--) {
            const sv = String(row[k] ?? '').replace(/[\r\n]+/g, '').replace(/[\s　]+/g, '')
            if (!sv || yearIdxs.includes(k)) continue
            if (!SKIP_SKILL_HEADER.test(sv)) {
              m16YearCols.push(yj)
              m16SkillCols.push(k)
            }
            break
          }
        }
        if (m16YearCols.length >= 2) break
      }
    }
    if (m16HeaderRow >= 0 && m16YearCols.length >= 2) {
      const SM16: Record<string, number> = {}
      for (let i = m16HeaderRow + 1; i < data.length; i++) {
        const row = data[i]
        for (let ci = 0; ci < m16YearCols.length; ci++) {
          const yCol = m16YearCols[ci]
          const sCol = m16SkillCols[ci]
          const yearRaw = String(row[yCol] ?? '').trim()
          const yearsNum = parseFloat(yearRaw)
          if (isNaN(yearsNum) || yearsNum <= 0 || yearsNum > 50) continue
          const skillRaw = String(row[sCol] ?? '').trim()
          if (!skillRaw || skillRaw.length < 2 || /^\d+$/.test(skillRaw)) continue
          // スキルが複数行で記述されている場合は各行を個別に処理
          for (const skill of skillRaw.split(/[\r\n、，,]+/).map(s => s.trim()).filter(s => s && s.length >= 2 && !/^\d+$/.test(s))) {
            const mths = Math.round(yearsNum * 12)
            SM16[skill] = Math.max(SM16[skill] ?? 0, mths)
          }
        }
      }
      if (Object.keys(SM16).length > 0) {
        if (headerTotalMonths && !SM16['_totalProjectMonths']) SM16['_totalProjectMonths'] = headerTotalMonths
        SM16['_extractMethod'] = 16  // Method 1.6: 複数年数列テーブル型
        return filterSkillYears(SM16)
      }
    }
  }
  // ── Method 1.5: 項番ブロック型（KITAGAWA型）──
  // 「項番」が col[0] に出現し、各プロジェクトが複数行ブロックで記述されるパターン
  // 構造: 項番行 → 開始日行 → ～行 → 終了日行 → (N ） 行（月数）
  {
    const hasKoban = data.some(row => String(row[0] ?? '').trim() === '項番')
    if (hasKoban) {
      const SM15: Record<string, number> = {}
      let langColIdx15 = -1
      // lang列を検出: 項番行の直前にある「業務経歴」セクションヘッダー行で「言語」ヘッダーを探す
      // col[0]="言語" はスキルマトリクスの行ラベルなのでj>=1のものを優先
      const firstKobanRow = data.findIndex(row => String(row[0] ?? '').trim() === '項番')
      for (let i = Math.max(0, firstKobanRow - 5); i < firstKobanRow; i++) {
        for (let j = 1; j < data[i].length; j++) {
          const v = String(data[i][j] ?? '').split(/[\r\n]/)[0].trim()
          if ((v === '言語' || v.includes('使用言語') || v === '技術' || v === '言語/技術'
            || (v.includes('言語') && (v.includes('FW') || v.includes('DB') || v.includes('OS')))) && langColIdx15 < 0) {
            langColIdx15 = j
          }
        }
      }
      // セクションヘッダー行が見つからない場合は全体スキャン（j>=2のみ対象）
      if (langColIdx15 < 0) {
        for (let i = 0; i < Math.min(firstKobanRow < 0 ? 60 : firstKobanRow + 1, data.length); i++) {
          for (let j = 2; j < data[i].length; j++) {
            const v = String(data[i][j] ?? '').split(/[\r\n]/)[0].trim()
            if ((v === '言語' || v.includes('使用言語')
              || (v.includes('言語') && (v.includes('FW') || v.includes('DB') || v.includes('OS')))) && langColIdx15 < 0) {
              langColIdx15 = j
            }
          }
        }
      }
      for (let i = 0; i < data.length; i++) {
        const col0 = String(data[i][0] ?? '').trim()
        if (col0 !== '項番') continue
        // 次のブロック：当行および直後数行から開始日・終了日・月数・lang を取得
        let startDate = '', endDate = '', blockMonths: number | null = null
        const blockLang: string[] = []
        let inTilde = false
        // 項番行自体（di=0）から lang を取得（KITAGAWA型: lang が項番行と同じ行の結合セルに存在）
        if (langColIdx15 >= 0) {
          const lv0 = String(data[i][langColIdx15] ?? '').trim()
          if (lv0 && lv0 !== '-' && lv0 !== '－') blockLang.push(...lv0.split(/[\r\n、，,]+/).map(s => s.trim()).filter(s => s))
        }
        for (let di = 1; di <= 15 && i + di < data.length; di++) {
          const nrow = data[i + di]
          const nc0 = String(nrow[0] ?? '').trim()
          const nc1 = String(nrow[1] ?? '').trim()
          // 開始日（Excelシリアル or 日付形式 "4/1/06" / "2006/4" / "2006.4" 等）
          const isDateVal = (s: string) => /^\d{4,6}$/.test(s) || /^\d{1,4}[\/\-．年.]\d{1,2}/.test(s)
          if (!startDate && isDateVal(nc0)) startDate = nc0
          // ～ 行（"～" 単独または "〜"）
          if (/^[〜～~]$/.test(nc0)) { inTilde = true }
          // 終了日
          if (inTilde && !endDate && isDateVal(nc0) && nc0 !== startDate) endDate = nc0
          // (N ）形式の月数 → col[0]="(" col[1]="48" or "48 ヶ月"
          if (nc0 === '(') {
            const mNum = parseInt(nc1)
            if (!isNaN(mNum) && mNum > 0 && mNum <= 600) blockMonths = mNum
          }
          // lang列（マージセルで空になっている行は skip）
          if (langColIdx15 >= 0) {
            const lv = String(nrow[langColIdx15] ?? '').trim()
            if (lv && lv !== '-' && lv !== '－') blockLang.push(...lv.split(/[\r\n、，,]+/).map(s => s.trim()).filter(s => s))
          }
          // 次の「項番」行が来たら終了
          if (di > 1 && nc0 === '項番') break
        }
        if (!blockMonths && startDate && endDate) {
          blockMonths = calcMonthsFromDates(startDate, endDate)
        }
        if (!blockMonths || blockMonths <= 0) continue
        // 重複排除（マージセルにより同じスキルが複数行に現れるため）
        const uniqueSkills = [...new Set(blockLang)]
        for (const skill of uniqueSkills) {
          if (skill && skill.length >= 2 && !/^\d+$/.test(skill)) {
            SM15[skill] = (SM15[skill] ?? 0) + blockMonths
          }
        }
      }
      if (Object.keys(SM15).filter(k => !k.startsWith('_')).length > 0) {
        if (headerTotalMonths && !SM15['_totalProjectMonths']) SM15['_totalProjectMonths'] = headerTotalMonths
        SM15['_extractMethod'] = 15  // Method 1.5: 項番ブロック型
        return filterSkillYears(SM15)
      }
    }
  }
  // ── Method 1.7: KVブロック型（S.I型）──
  // 「No.|期間|内容」のブロックヘッダー行が案件ごとに繰り返され、期間は開始/終了の
  // 日付セル（Excelシリアル含む）、スキルは「環境」等の行ラベルの下のセルに書かれる形式。
  // 列ヘッダー前提のMethod 1では構造的に取れない。Excelステートマシン（spanCellsToJson）が
  // 読むKV/コンテナ構造のうち「期間×環境」パターンをグリッド上で直接マイニングする
  {
    const BLOCK_PERIOD_LABEL = /^(期間|プロジェクト期間|PJ期間|参画期間|在籍期間)$/
    const BLOCK_SKILL_LABEL = /^(環境|開発環境|使用環境|技術環境|使用言語|言語|使用技術)$/
    // ラベル同列下方の収集打ち切り: 別セクションのラベルが現れたら以降は文章セル等の
    // 別セクション（K.F型実害: 「開発環境」の下の業務内容の文章がスキルとして混入）
    const BLOCK_SECTION_STOP = /^(業務内容|開発手法|担当フェーズ|備考|心掛けたこと|アピールポイント|自己PR|ポジション|プロジェクト名)$/
    const normCell = (v: string) => String(v ?? '').split(/[\r\n]/)[0].replace(/[\s　]+/g, '').trim()
    // ブロックヘッダー行の検出: No.セルと期間セルが同一行に並ぶ
    const blockHeaderRows: number[] = []
    const blockSkillCols: number[] = []  // 見出し行の環境/言語系ラベルの列（-1=なし→期間列±3を探索）
    let blockPeriodCol = -1
    for (let i = 0; i < data.length; i++) {
      const row = data[i]
      let noIdx = -1
      let perIdx = -1
      for (let j = 0; j < row.length; j++) {
        const v = normCell(String(row[j]))
        if (/^(No\.?|№|項番|番号)$/i.test(v) && noIdx < 0) noIdx = j
        if (BLOCK_PERIOD_LABEL.test(v) && perIdx < 0) perIdx = j
      }
      // B.S型: 「No.」ラベルではなく行頭セルが整数そのもの + 期間ラベル + プロジェクト名/案件名ラベル
      let bsForm = false
      if (noIdx < 0 && perIdx >= 0) {
        const head = normCell(String(row[0]))
        const hasPjLabel = row.some((c) => /^【?(プロジェクト名|案件名)】?$/.test(normCell(String(c))))
        if (/^\d{1,3}$/.test(head) && hasPjLabel) bsForm = true
      }
      if ((noIdx >= 0 && perIdx > noIdx) || bsForm) {
        blockHeaderRows.push(i)
        if (blockPeriodCol < 0) blockPeriodCol = perIdx
        // 見出し行に環境/言語/ソフト系ラベルがあればその列をスキル探索対象として記録
        let skillCol = -1
        for (let j = 0; j < row.length; j++) {
          if (/環境|言語|使用ソフト|ツール/.test(normCell(String(row[j]))) && j !== perIdx) { skillCol = j; break }
        }
        blockSkillCols.push(skillCol)
      }
    }
    if (blockHeaderRows.length >= 1 && blockPeriodCol >= 0) {
      const intervals17: Record<string, number[][]> = {}
      const dateless17: Record<string, number> = {}
      const allIntervals: number[][] = []
      let allDateless = 0
      for (let b = 0; b < Math.min(blockHeaderRows.length, 30); b++) {
        const bStart = blockHeaderRows[b] + 1
        const bEnd = b + 1 < blockHeaderRows.length ? blockHeaderRows[b + 1] : Math.min(data.length, bStart + 25)
        // 期間の検出（優先順）:
        //  ① ブロック先頭データ行の期間列〜+12列の日付セル（最初=開始・最後=終了。S.I型）
        //  ② 期間列セル内の日付範囲 "2023/01～2023/05"（1セル型）
        //  ③ 期間列の縦積み日付（開始行・～行・終了行に分かれる型）
        //  「現在」「継続中」セルは今日の年月として扱う（現職案件）
        let sYM: number | null = null
        let eYM: number | null = null
        let blockMonths: number | null = null
        const nowYM = new Date().getFullYear() * 12 + (new Date().getMonth() + 1)
        {
          const dataRow = data[bStart] ?? []
          const ymList: number[] = []
          for (let j = blockPeriodCol; j < Math.min(dataRow.length, blockPeriodCol + 12); j++) {
            const cell = String(dataRow[j] ?? '').trim()
            const p = parseYMParts(cell)
            if (p) ymList.push(p.year * 12 + p.month)
            else if (/^(現在|継続中?|present)$/i.test(cell)) ymList.push(nowYM)
          }
          if (ymList.length >= 2 && ymList[ymList.length - 1] >= ymList[0]) {
            sYM = ymList[0]
            eYM = ymList[ymList.length - 1]
          }
        }
        // ② 期間列セル内の日付範囲（"2023/01～2023/05" / "2023/01〜現在"）
        if (sYM === null) {
          for (let r = bStart; r < bEnd; r++) {
            const cell = String((data[r] ?? [])[blockPeriodCol] ?? '').trim()
            const m = cell.match(/(.+?)\s*[〜～~\-－]+\s*(.+)/)
            if (!m) continue
            const sP = parseYMParts(m[1])
            const eP = /現在|継続|present/i.test(m[2]) ? { year: Math.floor((nowYM - 1) / 12), month: ((nowYM - 1) % 12) + 1 } : parseYMParts(m[2])
            if (sP && eP) {
              const s2 = sP.year * 12 + sP.month
              const e2 = eP.year * 12 + eP.month
              if (e2 >= s2) { sYM = s2; eYM = e2; break }
            }
          }
        }
        // ③ 期間列の縦積み日付（開始・終了が別行。「～」だけの行を挟む形も可）
        if (sYM === null) {
          const ymList: number[] = []
          for (let r = bStart; r < bEnd; r++) {
            const cell = String((data[r] ?? [])[blockPeriodCol] ?? '').trim()
            if (!cell) continue
            const p = parseYMParts(cell)
            if (p) ymList.push(p.year * 12 + p.month)
            else if (/^(現在|継続中?|present)$/i.test(cell)) ymList.push(nowYM)
          }
          if (ymList.length >= 2 && ymList[ymList.length - 1] >= ymList[0]) {
            sYM = ymList[0]
            eYM = ymList[ymList.length - 1]
          }
        }
        // フォールバック: ブロック内の期間列に "0年10ヶ月" 等の期間テキスト
        if (sYM === null) {
          for (let r = bStart; r < bEnd && !blockMonths; r++) {
            blockMonths = parseDurationToMonths(String((data[r] ?? [])[blockPeriodCol] ?? ''))
          }
        }
        if (sYM === null && !blockMonths) continue
        // スキル: ブロック内の「環境」等ラベルセルの右隣 + 同列の下方セルから収集。
        // ラベルは期間列の近傍（±3列）に限定する — 遠い列の「言語」等は経歴書フォームの
        // 別セクション（能力評価表・個人情報欄）のラベルで、誤発動の原因になる（H_O実害）
        // sync_extractors のTS→JS変換の制約により new Set<string>() 形式は使わない（型は変数側に注釈）
        const blockSkills: Set<string> = new Set()
        const skillColOfBlock = blockSkillCols[b] ?? -1
        for (let r = bStart; r < bEnd; r++) {
          const row = data[r] ?? []
          // 見出し行で特定したスキル列（B.S型: 期間列から遠い環境列）の値を直接収集
          if (skillColOfBlock >= 0) {
            const v = String(row[skillColOfBlock] ?? '').trim()
            if (v && !/環境|使用ソフト/.test(v)) {
              const cleaned = v.replace(/【[^】\n]*】/g, '\n')
              for (const line of cleaned.split(/[\r\n、，,\/／]+/)) {
                const t = line.trim().replace(/^[・\-‐–—■●▼◆\s　]+/, '').trim()
                if (!t || t.length < 2 || /^\d+$/.test(t)) continue
                if (/[：:]\s*$/.test(t) || /^[（(][^）)]*[）)]$/.test(t) || /^[ｦ-ﾟ]+$/.test(t)) continue
                // 文章断片（長文・句点・敬体）はスキルではない
                if (t.length > 18 || /[。]/.test(t) || /(?:です|ます|ました|しました)$/.test(t)) continue
                blockSkills.add(t)
              }
            }
          }
          for (let j = Math.max(0, blockPeriodCol - 3); j <= blockPeriodCol + 3 && j < row.length; j++) {
            const rawCell = String(row[j] ?? '')
            const candidates: string[] = []
            // インライン型: 「環境：PHP/MySQL」のようにラベルと値が同一セル
            const inline = rawCell.trim().match(/^(環境|開発環境|使用環境|技術環境|使用言語|言語|使用技術)\s*[：:]\s*([\s\S]+)/)
            if (inline) {
              candidates.push(inline[2])
            } else if (BLOCK_SKILL_LABEL.test(normCell(rawCell))) {
              if (String(row[j + 1] ?? '').trim()) candidates.push(String(row[j + 1]))
              for (let r2 = r + 1; r2 < bEnd; r2++) {
                const v2 = String((data[r2] ?? [])[j] ?? '').trim()
                if (!v2) continue
                // 同列下方に別セクションのラベルが現れたら収集を打ち切る
                if (BLOCK_SECTION_STOP.test(normCell(v2))) break
                candidates.push(v2)
              }
            } else {
              continue
            }
            for (const cand of candidates) {
              // 【環境/ツール】のようなセクション見出しは "/" 分割で壊れる前に丸ごと除去する
              const cleaned = cand.replace(/【[^】\n]*】/g, '\n')
              for (const line of cleaned.split(/[\r\n、，,\/／]+/)) {
                const t = line.trim().replace(/^[・\-‐–—■●▼◆\s　]+/, '').trim()
                if (!t || t.length < 2 || /^\d+$/.test(t)) continue
                if (/[：:]\s*$/.test(t)) continue          // 「能力指標：」等のラベル残骸
                if (/^[（(][^）)]*[）)]$/.test(t)) continue  // 「(遠隔操作用)」等の注記のみ
                if (/^[ｦ-ﾟ]+$/.test(t)) continue           // 半角カナのみ（ﾌﾘｶﾞﾅ等のフォームラベル）
                // 文章断片（長文・句点・敬体）はスキルではない（K.F型: 業務内容の文章混入対策）
                if (t.length > 18 || /[。]/.test(t) || /(?:です|ます|ました|しました)$/.test(t)) continue
                blockSkills.add(t)
              }
            }
          }
        }
        if (blockSkills.size === 0) continue
        if (sYM !== null && eYM !== null) {
          allIntervals.push([sYM, eYM])
          for (const sk of blockSkills) {
            if (!intervals17[sk]) intervals17[sk] = []
            intervals17[sk].push([sYM, eYM])
          }
        } else if (blockMonths) {
          allDateless += blockMonths
          for (const sk of blockSkills) {
            dateless17[sk] = (dateless17[sk] ?? 0) + blockMonths
          }
        }
      }
      const sm17: Record<string, number> = {}
      for (const sk of Object.keys(intervals17)) {
        sm17[sk] = (sm17[sk] ?? 0) + unionIntervalMonths(intervals17[sk])
      }
      for (const sk of Object.keys(dateless17)) {
        sm17[sk] = (sm17[sk] ?? 0) + dateless17[sk]
      }
      // フィルタ後の実スキルが3件以上のときだけ採用する。それ未満はブロック検出の
      // 誤発動（経歴書フォームの別表をブロックと誤認）の可能性が高く、早期returnすると
      // 後続のMethod 3/2が本来取れるはずの結果を潰してしまう（H_Oで実害を確認）
      const filtered17 = filterSkillYears(sm17)
      if (Object.keys(filtered17).filter(k => !k.startsWith('_')).length >= 3) {
        filtered17['_totalProjectMonths'] = headerTotalMonths
          ?? ((allIntervals.length > 0 ? unionIntervalMonths(allIntervals) : 0) + allDateless)
        filtered17['_extractMethod'] = 17  // Method 1.7: KVブロック型
        return filtered17
      }
    }
  }

  // ── Method 1.8: 期間|業務内容の繰り返し表型（M.K型のWord経歴書）──
  // 「期間|業務内容」だけの小表が案件ごとに繰り返される形式（mammoth変換のWord職歴書に多い）。
  // 環境ラベルが無いため、スキルは業務内容テキスト中のASCII技術語から拾い、期間はセル内の
  // 日付範囲から取る。技術語3件未満なら総経験のみ記録して他Methodへ委譲する（誠実な退化）
  {
    const PERIOD_H = /^(期間|開発期間|業務期間|作業期間)$/
    const CONTENT_H = /^(業務内容|担当業務|作業内容|職務内容|内容|担当フェーズ|環境・?言語等?)$/
    const normC = (v: string) => String(v ?? '').split(/[\r\n]/)[0].replace(/[\s　]+/g, '').trim()
    const hdrs: number[] = []
    for (let i = 0; i < data.length; i++) {
      const row = data[i] ?? []
      if (row.length >= 2 && PERIOD_H.test(normC(String(row[0]))) && row.slice(1).some((c) => CONTENT_H.test(normC(String(c))))) hdrs.push(i)
    }
    // ヘッダーが2回以上繰り返される場合のみこの型と認定（1回だけの通常表と誤判定しない）
    if (hdrs.length >= 2) {
      const iv18: Record<string, number[][]> = {}
      const dl18: Record<string, number> = {}
      const allIv: number[][] = []
      let allDl = 0
      const nowYM18 = new Date().getFullYear() * 12 + (new Date().getMonth() + 1)
      for (let b = 0; b < Math.min(hdrs.length, 30); b++) {
        const bS = hdrs[b] + 1
        const bE = b + 1 < hdrs.length ? hdrs[b + 1] : Math.min(data.length, bS + 12)
        let s18: number | null = null
        let e18: number | null = null
        let m18: number | null = null
        const toks: Set<string> = new Set()
        for (let r = bS; r < bE; r++) {
          for (const cRaw of data[r] ?? []) {
            const cell = String(cRaw)
            if (!cell.trim()) continue
            if (s18 === null && !m18) {
              const rg = cell.match(/([^\s〜～~]+)\s*[〜～~\-－]+\s*([^\s〜～~]+)/)
              if (rg) {
                const a = parseYMParts(rg[1])
                const z = /現在|継続|present/i.test(rg[2]) ? { year: Math.floor((nowYM18 - 1) / 12), month: ((nowYM18 - 1) % 12) + 1 } : parseYMParts(rg[2])
                if (a && z) {
                  const aa = a.year * 12 + a.month
                  const zz = z.year * 12 + z.month
                  if (zz >= aa) { s18 = aa; e18 = zz }
                }
              }
              if (s18 === null && !m18) m18 = parseDurationToMonths(cell)
            }
            // ASCII技術語トークン（日本語の一般語・会社名は対象外。精度はfilter+品質スコアで担保）。
            // 「TeraTermを使用」のように日本語が密着するため、分割ではなくASCII連続列を直接抽出する
            for (const mt of cell.matchAll(/[A-Za-z][A-Za-z0-9+.#-]{1,24}/g)) {
              toks.add(mt[0])
            }
          }
        }
        const months18 = s18 !== null && e18 !== null ? e18 - s18 + 1 : m18
        if (!months18 || months18 <= 0 || months18 > 600) continue
        if (s18 !== null && e18 !== null) allIv.push([s18, e18])
        else allDl += months18
        for (const t of toks) {
          if (s18 !== null && e18 !== null) {
            if (!iv18[t]) iv18[t] = []
            iv18[t].push([s18, e18])
          } else {
            dl18[t] = (dl18[t] ?? 0) + months18
          }
        }
      }
      const sm18: Record<string, number> = {}
      for (const k of Object.keys(iv18)) sm18[k] = (sm18[k] ?? 0) + unionIntervalMonths(iv18[k])
      for (const k of Object.keys(dl18)) sm18[k] = (sm18[k] ?? 0) + dl18[k]
      const total18 = (allIv.length > 0 ? unionIntervalMonths(allIv) : 0) + allDl
      const f18 = filterSkillYears(sm18)
      if (Object.keys(f18).filter(k => !k.startsWith('_')).length >= 3) {
        f18['_totalProjectMonths'] = headerTotalMonths ?? total18
        f18['_extractMethod'] = 18
        return f18
      }
      // スキルが作れなくても総経験だけは残す（関数末尾の最終フォールバックが拾う）
      if (!headerTotalMonths && total18 > 0) headerTotalMonths = total18
    }
  }

  // ── Method 1.9: セル内テキスト日付範囲型（H.M型のWord経歴表）──
  // 「役割（…2019年4月〜2020年3月…）| 内容」のように、期間がセルの文章中に埋め込まれた表。
  // 日付範囲を含む行が3行以上ある表を対象に、行=案件として ASCII技術語×期間で集計する
  {
    const RANGE_RE = /((?:19|20)\d{2}\s*年\s*\d{1,2}\s*月|(?:19|20)\d{2}[\/.]\d{1,2})\s*[〜～~\-－]\s*(現在|継続中?|(?:19|20)\d{2}\s*年\s*\d{1,2}\s*月|(?:19|20)\d{2}[\/.]\d{1,2})/
    const nowYM19 = new Date().getFullYear() * 12 + (new Date().getMonth() + 1)
    const rowsWithRange: Array<{ r: number; s: number; e: number }> = []
    for (let r = 0; r < data.length; r++) {
      for (const c of data[r] ?? []) {
        const cell = String(c)
        if (cell.length < 12 || cell.length > 1200) continue
        const mm = cell.match(RANGE_RE)
        if (!mm) continue
        const a = parseYMParts(mm[1])
        const z = /現在|継続/.test(mm[2]) ? { year: Math.floor((nowYM19 - 1) / 12), month: ((nowYM19 - 1) % 12) + 1 } : parseYMParts(mm[2])
        if (a && z) {
          const aa = a.year * 12 + a.month
          const zz = z.year * 12 + z.month
          if (zz >= aa && zz - aa <= 600) { rowsWithRange.push({ r, s: aa, e: zz }); break }
        }
      }
    }
    if (rowsWithRange.length >= 3) {
      const iv19: Record<string, number[][]> = {}
      const allIv19: number[][] = []
      for (const { r, s, e } of rowsWithRange.slice(0, 40)) {
        allIv19.push([s, e])
        const toks: Set<string> = new Set()
        const ROLE_ABBR = /^(PM|PL|PG|SE|PO|PMO|QA|TL|IT|OA|AI|IoT|FX|EC|BtoB|BtoC|SNS|No|OK|NG)$/i
        for (const c of data[r] ?? []) {
          for (const mt of String(c).matchAll(/[A-Za-z][A-Za-z0-9+.#-]{1,24}/g)) {
            if (!ROLE_ABBR.test(mt[0])) toks.add(mt[0])
          }
        }
        for (const t of toks) {
          if (!iv19[t]) iv19[t] = []
          iv19[t].push([s, e])
        }
      }
      const sm19: Record<string, number> = {}
      for (const k of Object.keys(iv19)) sm19[k] = unionIntervalMonths(iv19[k])
      const f19 = filterSkillYears(sm19)
      if (Object.keys(f19).filter(k => !k.startsWith('_')).length >= 3) {
        f19['_totalProjectMonths'] = headerTotalMonths ?? unionIntervalMonths(allIv19)
        f19['_extractMethod'] = 19
        return f19
      }
      if (!headerTotalMonths && allIv19.length > 0) headerTotalMonths = unionIntervalMonths(allIv19)
    }
  }

  // ── Method 3: スキル一覧型（経験年数列が数値のみ） ──
  // 例: "スキル名 | 5 | ◎" のように経験年数が整数で表現されている形式
  {
    const EXP_YEAR_HEADER = /^(経験年数|経験年|経験\(年\)|年数|年|Years?|Exp\.?|経験期間)$/i
    // 「ツール・言語・環境」等の複合列名にも対応（M.K型の「保有スキル」表: 分類|ツール・言語・環境|経験期間）
    const SKILL_COL_HEADER = /^(スキル名?|技術名?|使用技術|言語|技術スタック|item|技術項目|ツール[・･].{0,6}言語|.{0,6}言語[・･].{0,6}環境)$/i
    let expYrCol = -1
    let skillCol3 = -1
    let hdrRow3 = -1
    for (let i = 0; i < Math.min(60, data.length); i++) {
      const row = data[i]
      for (let j = 0; j < row.length; j++) {
        const v = String(row[j] ?? '').trim()
        if (EXP_YEAR_HEADER.test(v) && expYrCol < 0) { expYrCol = j; hdrRow3 = i }
        if (SKILL_COL_HEADER.test(v) && skillCol3 < 0) skillCol3 = j
      }
      if (expYrCol >= 0 && skillCol3 >= 0) break
    }
    if (expYrCol >= 0 && skillCol3 >= 0 && skillCol3 !== expYrCol) {
      const SM3: Record<string, number> = {}
      const BLOCKLIST3 = /^(自己PR|PR|備考|補足|資格|氏名|年齢|性別|国籍|住所|学歴|経歴|担当|役割|役職|ポジション|立場|評価|合計|スコア|レベル|プロジェクト名|企業名|規模|人数|期間|開始|終了|弊社社員|自社社員|社員|派遣|契約|フリー)$/
      for (let i = hdrRow3 + 1; i < data.length; i++) {
        const row = data[i]
        const expRaw = String(row[expYrCol] ?? '').trim()
        // 数値のみを年数として解釈（"5" → 60ヶ月、"2.5" → 30ヶ月）
        const yearsNum = parseFloat(expRaw)
        if (isNaN(yearsNum) || yearsNum <= 0 || yearsNum > 50) continue
        const skillName = String(row[skillCol3] ?? '').trim()
        if (!skillName || skillName.length < 2 || /^\d+$/.test(skillName) || BLOCKLIST3.test(skillName)) continue
        const months = Math.round(yearsNum * 12)
        SM3[skillName] = Math.max(SM3[skillName] ?? 0, months)
      }
      if (Object.keys(SM3).length > 0) {
        if (headerTotalMonths && !SM3['_totalProjectMonths']) SM3['_totalProjectMonths'] = headerTotalMonths
        SM3['_extractMethod'] = 30  // Method 3: スキル一覧型（数値列）
        return filterSkillYears(SM3)
      }
    }
  }

  // ── Method 2: スキル一覧型 ──
  // セクション見出し語（スキル名として誤採用しないもの）
  const SKILL_LABEL_BLOCKLIST = /^(自己PR|PR|アピールポイント|強み|備考|補足|資格|氏名|年齢|性別|国籍|住所|学歴|経歴|勤務先|担当|役割|役職|ポジション|立場|所属|評価|合計|スコア|レベル|備考欄|担当工程|プロジェクト名|案件名|企業名|会社名|規模|人数|期間|開始|終了|備考・コメント|弊社社員|自社社員|社員|派遣|契約|フリー)$/
  const isSkillLabelCandidate = (s: string): boolean =>
    s.length >= 2 && !/^\d+$/.test(s) && !/^[\s\-－◎○●▲×]+$/.test(s) && !SKILL_LABEL_BLOCKLIST.test(s)
  const skillMonths2: Record<string, number> = {}
  for (const row of data) {
    if (!row || row.length < 2) continue
    // 行内の「期間セル」位置を事前収集（隣のスキルの領域に越境しないための境界として使う）
    const durIdxs: number[] = []
    for (let j = 0; j < row.length; j++) {
      if (parseDurationToMonths(String(row[j] ?? ''))) durIdxs.push(j)
    }
    for (const j of durIdxs) {
      const months = parseDurationToMonths(String(row[j] ?? ''))!
      let matched = false
      // ① 左方向に境界探索（他の期間セルを跨いだら停止）: "スキル名 ... 期間" の一般的な並びを優先
      //    列間隔が広いシート（ラベルと値が3列以上離れている）でも正しく対応付けられる
      const prevDur = [...durIdxs].reverse().find(d => d < j)
      const leftBound = prevDur !== undefined ? prevDur + 1 : 0
      for (let k = j - 1; k >= leftBound; k--) {
        const candidate = String(row[k] ?? '').trim()
        if (isSkillLabelCandidate(candidate)) {
          skillMonths2[candidate] = Math.max(skillMonths2[candidate] ?? 0, months)
          matched = true
          break
        }
      }
      if (matched) continue
      // ② 左に見つからない場合: 従来通り右側 ±3 セルを探索（"期間 スキル名" の並びに対応）
      const nextDur = durIdxs.find(d => d > j)
      const rightBound = Math.min(row.length - 1, j + 3, nextDur !== undefined ? nextDur - 1 : row.length - 1)
      for (let k = j + 1; k <= rightBound; k++) {
        const candidate = String(row[k] ?? '').trim()
        if (isSkillLabelCandidate(candidate)) {
          skillMonths2[candidate] = Math.max(skillMonths2[candidate] ?? 0, months)
          break
        }
      }
    }
  }
  if (Object.keys(skillMonths2).length > 0) {
    if (headerTotalMonths && !skillMonths2['_totalProjectMonths']) skillMonths2['_totalProjectMonths'] = headerTotalMonths
    skillMonths2['_extractMethod'] = 20  // Method 2: 近接探索型（最後の受け皿・比率上昇は品質劣化のサイン）
    return filterSkillYears(skillMonths2)
  }

  // ── headerTotalMonths のみ取れた場合（スキル別年数なし）は早期リターン ──
  if (headerTotalMonths) return { _totalProjectMonths: headerTotalMonths }

  // ── 最終フォールバック: 日付の最小〜最大期間から総経験月数を算出 ──
  // シリアル日付（数値型）とテキスト日付（"2020/04"等）の両方を収集し、
  // 最も古い日付〜最も新しい日付の差分を総経験月数とみなす。
  // Wordの calcWordProjectMonths と同じ考え方（最小〜最大の引き算）
  {
    // 「年月の整数値（year*12+month）」に統一して比較
    const ymValues: number[] = []

    // Excelシリアル日付（整数で36526〜48000の範囲: 2000年〜2031年）をYM変換
    const SERIAL_MIN = 36526
    const SERIAL_MAX = 48000
    const serialToYM = (serial: number) => {
      // Excelシリアル日付 → JSのDate（1899-12-30基点）
      const d = new Date(Date.UTC(1899, 11, 30) + serial * 86400000)
      return d.getUTCFullYear() * 12 + d.getUTCMonth()
    }

    // テキスト日付パターン: "2020/04" "2020-04" "2020.04" "2020年4月" "2020年4"
    // g1991.10 のような元号プレフィックスも許容（g を除去）
    const TEXT_DATE_RE = /(?<![g\d])([gGhHrR]?\d{4})[\/\-年.](\d{1,2})(?:[月]|(?!\d))/

    for (const row of data) {
      for (const cell of row) {
        const raw = cell ?? ''
        // シリアル日付
        const num = parseFloat(String(raw))
        if (!isNaN(num) && num === Math.floor(num) && num >= SERIAL_MIN && num <= SERIAL_MAX) {
          ymValues.push(serialToYM(num))
          continue
        }
        // テキスト日付（g/h/r/s プレフィックスを除去してから年数をパース）
        const tm = String(raw).match(TEXT_DATE_RE)
        if (tm) {
          const y = parseInt(tm[1].replace(/^[gGhHrRsS]/, ''), 10), mo = parseInt(tm[2])
          if (y >= 1990 && y <= 2035 && mo >= 1 && mo <= 12) {
            ymValues.push(y * 12 + mo)
          }
        }
      }
    }

    if (ymValues.length >= 2) {
      const minYM = Math.min(...ymValues)
      const maxYM = Math.max(...ymValues)
      const months = maxYM - minYM
      if (months > 0 && months < 600) {
        return { _totalProjectMonths: months }
      }
    }
  }

  return {}
}

// ── Excel（SheetJS）直接→ JSON/グリッド変換ユーティリティ ────────────────────

/** セルアドレス (A1形式) を行・列インデックスから生成 */
function encodeXlsxCell(r: number, c: number): string {
  let col = ''
  let n = c + 1
  while (n > 0) {
    col = String.fromCharCode(((n - 1) % 26) + 65) + col
    n = Math.floor((n - 1) / 26)
  }
  return col + (r + 1)
}

/** "A1:CJ30" 形式の範囲文字列を { s, e } に変換 */
function decodeXlsxRange(ref: string): { s: { r: number; c: number }; e: { r: number; c: number } } {
  const decodeAddr = (addr: string) => {
    const m = addr.match(/^([A-Z]+)(\d+)$/)
    if (!m) return { r: 0, c: 0 }
    const col = m[1].split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0) - 1
    return { r: parseInt(m[2]) - 1, c: col }
  }
  const parts = ref.split(':')
  return { s: decodeAddr(parts[0]), e: decodeAddr(parts[1] || parts[0]) }
}

type XlsxMerge = { s: { r: number; c: number }; e: { r: number; c: number } }
type XlsxCell = { v?: unknown; w?: string }

/**
 * 日付の書き方を「西暦の半角」に揃える（2026-12 ユーザー指示「日付型と日付文字に注意。Excelだけじゃない」）。
 *
 * 日付は2通りで届く。
 *   - 日付型（Excel の日付セル）… cellToText が yyyy/M/d に揃えるので書式に左右されない
 *   - 日付の文字（本文・Word・PDF・CSV・Excel の文字セル）… 書いた人の書き方のまま来る
 * 期間を読む関数はそれぞれ別の正規表現で読んでいて、文字の書き方ごとに読めたり
 * 読めなかったり、**別の日付に化けたり**していた。読む前にここで1つに揃える。
 *
 * 控え7日（メール12,271通・Excel 3,207件・Word 319件）で実在を確かめた書き方だけを扱う:
 *   - 全角数字「２０２６年９月 ～ 現在」… どの経路でも読めていなかった
 *   - 和暦の略記「H30/10/1 ～ R2/3/31」「R7.9」… 表の経路で全スキル一律6ヶ月になっていた
 *   - 米国式で年が4桁の「10/1/2026」… 先頭の「10/1」を 2010年1月 と読む（年が2桁の
 *     「10/1/26」は 2026年10月1日 とも 2010年1月26日 とも読めるので触らない。控えに実例なし）
 * 年や月が範囲外になるものは変えない（「Windows Server 2012R2/2016」等を日付にしない）。
 */
function normalizeDateNotation(s: string): string {
  if (!s) return s
  let t = s
  // 全角の数字と日付の区切りを半角へ（数字に隣接するものだけ。文中の全角記号は触らない）
  if (/[０-９]/.test(t)) {
    t = t.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/(\d)\s*[／]\s*(?=\d)/g, '$1/').replace(/(\d)\s*[．]\s*(?=\d)/g, '$1.').replace(/(\d)\s*[－]\s*(?=\d)/g, '$1-')
  }
  // 和暦 → 西暦。英字1文字の略記は前が英数字なら対象外（「2012R2」「OS10」等）
  t = t.replace(/(令和|平成|昭和|(?<![A-Za-z0-9])[RHS])\s*(元|\d{1,2})\s*([年\/.\-])\s*(\d{1,2})(?!\d)/g, (all, era, yy, sep, mo) => {
    const off = /^(令和|R)$/.test(era) ? 2018 : /^(平成|H)$/.test(era) ? 1988 : 1925
    const y = off + (yy === '元' ? 1 : +yy)
    if (+mo < 1 || +mo > 12 || y < 1950 || y > 2100) return all
    return sep === '年' ? `${y}年${mo}` : `${y}/${mo}`
  })
  // 米国式で年が4桁: M/D/YYYY → YYYY/M/D
  t = t.replace(/(?<![\d\/.])(1[0-2]|0?[1-9])\/(3[01]|[12]\d|0?[1-9])\/((?:19|20)\d{2})(?![\d\/])/g, '$3/$1/$2')
  return t
}

/**
 * セル値をテキスト化する共通関数。
 * 書式の無い日付セルは cellDates:true で Date オブジェクトになるが、String(Date) だと
 * 「Sun Jun 01 2026」の英語文字列に、cellDates 無しだと生シリアル「46143」になり、
 * 日付パーサ（2026/6・2026年6月・和暦のみ想定）が読めず期間が壊れる実害があった（M.T経歴書:
 * Excel等が60年になる）。日付は必ず yyyy/M/d に正規化して全抽出経路(grid/cells/視覚)の入力を揃える。
 */
function cellToText(cell: XlsxCell | undefined): string {
  if (!cell) return ''
  const v = cell.v
  if (v instanceof Date) {
    const y = v.getUTCFullYear(), mo = v.getUTCMonth() + 1, d = v.getUTCDate()
    // 1910年より前は実在の日付ではなく、日付書式が付いた小さい数値が cellDates:true で
    // Date に化けたもの。「期間」列に日数を入れて "00年9ヶ月" と表示するファイルが実在する
    // （実例 T.A: 253日 → 1900/9/9 に化けて期間列が壊れ、52スキルあるシートが
    //  grid=0 / cells=0 で全滅していた）。表示文字列(w)の方が正しいのでそちらに任せる。
    // w が無いときだけ従来どおり日付として出す（後方互換）。
    if ((y >= 1910 || !cell.w) && y <= 2100) return `${y}/${mo}/${d}`
  }
  return normalizeDateNotation(String(cell.w ?? (v !== undefined ? v : '')).replace(/\r\n?/g, '\n').trim())
}

/**
 * SheetJS worksheet から直接 2D グリッド（string[][]）を生成する。
 * sheet_to_html → parseHtmlTableToGrid の代替。HTML 経由をなくして中間変換ノイズを除去。
 * 結合セルの左上セルのみ値を出力し、非左上セルはスキップ（jagged gridになる）。
 */
function worksheetToGrid(sheet: Record<string, unknown>): string[][] {
  const ref = sheet['!ref'] as string | undefined
  if (!ref) return []
  const range = decodeXlsxRange(ref)
  const merges = (sheet['!merges'] as XlsxMerge[]) || []
  const skipCells = new Set<string>()
  for (const merge of merges) {
    for (let r = merge.s.r; r <= merge.e.r; r++) {
      for (let c = merge.s.c; c <= merge.e.c; c++) {
        if (r !== merge.s.r || c !== merge.s.c) skipCells.add(`${r},${c}`)
      }
    }
  }
  const grid: string[][] = []
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row: string[] = []
    for (let c = range.s.c; c <= range.e.c; c++) {
      if (skipCells.has(`${r},${c}`)) {
        row.push('')  // 結合セル内部は空文字で列位置を保持（sheet_to_json の defval:'' と同等）
        continue
      }
      const cell = sheet[encodeXlsxCell(r, c)] as XlsxCell | undefined
      row.push(cellToText(cell))
    }
    if (row.some(v => v)) grid.push(row)
  }
  return grid
}

/**
 * parseHtmlTableToGrid の出力（2D グリッド）を読みやすいテキストに変換する。
 * sheet_to_csv の代替。結合セルが正確に展開されているため構造が保たれる。
 * - 空セル・装飾セルを除去
 * - 連続する同値セル（colspan展開の重複）を排除
 * - 2セル行は「ラベル：値」形式、それ以外はスペース区切り
 * ※ フィールド抽出には gridToFieldText を使うこと（3列以上行のスペース結合問題を回避）
 */
function gridToText(grid: string[][], maxChars = 6000): string {
  const lines: string[] = []
  for (const row of grid) {
    const cells: string[] = []
    let prev = ''
    for (const c of row) {
      const v = c?.trim() ?? ''
      if (!v || DECORATION_RE.test(v)) continue
      if (v !== prev) cells.push(v)
      prev = v
    }
    if (cells.length === 0) continue
    lines.push(cells.length === 2 ? `${cells[0]}：${cells[1]}` : cells.join(' '))
  }
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return text.length > maxChars ? text.slice(0, maxChars) + '\n...(省略)' : text
}

/**
 * フィールド抽出用テキスト変換（HTML展開済みグリッド向け）
 * - 1セル行: そのまま出力
 * - 2セル行: 「ラベル：値」形式
 * - 3+セル行: 既知フィールドラベルを検出して隣の値とペア化し「ラベル：値」を複数行生成
 *   例: ["氏名","D.U","年齢","34","保有資格"] → "氏名：D.U\n年齢：34\n保有資格"
 */
function gridToFieldText(grid: string[][], maxChars = 6000): string {
  const FIELD_LABELS = new Set([
    'フリガナ','ふりがな','氏名','名前','お名前','年齢','性別','最寄駅','最寄り駅',
    '最終学歴','学歴','現住所','住所','居住地','経験年数','経験','希望単価','希望月額',
    '単価','希望稼働','稼働希望','参画時期','稼働時期','開始時期','自己PR','保有資格',
    '資格','国籍','備考','メモ','その他','スキルサマリ','サマリ','得意分野',
  ])
  const lines: string[] = []
  for (const row of grid) {
    const cells: string[] = []
    let prev = ''
    for (const c of row) {
      const v = c?.trim() ?? ''
      if (!v || DECORATION_RE.test(v)) continue
      if (v !== prev) { cells.push(v); prev = v }
    }
    if (cells.length === 0) continue
    if (cells.length === 1) {
      lines.push(cells[0])
    } else if (cells.length === 2) {
      lines.push(`${cells[0]}：${cells[1]}`)
    } else {
      // 3+セル: 既知ラベルを起点にペア化（次のセルも既知ラベルなら値と見なさずスキップ）
      let i = 0
      while (i < cells.length) {
        if (FIELD_LABELS.has(cells[i]) && i + 1 < cells.length && !FIELD_LABELS.has(cells[i + 1])) {
          lines.push(`${cells[i]}：${cells[i + 1]}`)
          i += 2
        } else {
          lines.push(cells[i])
          i++
        }
      }
    }
  }
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return text.length > maxChars ? text.slice(0, maxChars) + '\n...(省略)' : text
}


/** 2D グリッド → ヘッダー付き JSON 行配列（後方互換・extractSkillYearsUnified 内部から呼ばれる） */
// 戻り値型は sync_extractors のTS→JS変換の制約により注釈せず推論に任せる
function gridToJsonRows(grid: string[][]) {
  // 優先: プロジェクト表のヘッダー行（期間 / 開始 / 終了 / 言語 / OS / DB / FW を含む行）
  const PROJECT_HDR = /^(期間|プロジェクト期間|PJ期間|参画期間|在籍期間|作業期間|稼働期間|開始|開始年月|終了|終了年月|FROM|TO|使用言語|使用技術|言語|OS|DB|FW|ツール|フレームワーク|ミドル|作業月数|月数)$/i
  let headerIdx = -1
  // スコア最大のヘッダー候補行を選択（プロジェクト表ヘッダーを個人情報行より優先）
  let bestScore = -1
  for (let i = 0; i < Math.min(80, grid.length); i++) {
    const row = grid[i]
    const nonEmpty = row.map(v => v?.trim()).filter(v => v)
    if (nonEmpty.length < 2 || new Set(nonEmpty).size < 2) continue
    // プロジェクト表ヘッダースコア: PROJECT_HDR に一致するセル数
    const score = nonEmpty.filter(v => PROJECT_HDR.test(v.replace(/[\s　]+/g, ''))).length
    if (score > bestScore) { bestScore = score; headerIdx = i }
    // スコアが高い行が見つかったら早期終了（スコア≥2で十分）
    if (score >= 2) break
  }
  // フォールバック: 最初の2+ユニーク非空行
  if (headerIdx < 0) {
    headerIdx = grid.findIndex(row => {
      const nonEmpty = row.map(v => v?.trim()).filter(v => v)
      return nonEmpty.length >= 2 && new Set(nonEmpty).size >= 2
    })
  }
  if (headerIdx < 0) return []
  const headers = grid[headerIdx]
  const result: Array<Record<string, string>> = []
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const row = grid[i]
    if (!row?.some(v => v?.trim())) continue
    const obj: Record<string, string> = {}
    for (let j = 0; j < headers.length; j++) {
      const k = headers[j]?.trim()
      if (k) obj[k] = row[j]?.trim() ?? ''
    }
    if (Object.keys(obj).length > 0) result.push(obj)
  }
  return result
}

interface SpanCell { row: number; col: number; colEnd: number; rowEnd: number; value: string }

/**
 * SheetJS worksheet から直接 SpanCell[] を生成する（sheet_to_html 経由なし）。
 * !merges を参照して結合情報を正確に取得する。HTML 中間変換による情報欠落を回避。
 */
function worksheetToCells(sheet: Record<string, unknown>): SpanCell[] {
  const cells: SpanCell[] = []
  const ref = sheet['!ref'] as string | undefined
  if (!ref) return cells
  const range = decodeXlsxRange(ref)
  const merges = (sheet['!merges'] as XlsxMerge[]) || []
  // merge の左上セル → rowEnd/colEnd
  const mergeInfo = new Map<string, { rowEnd: number; colEnd: number }>()
  const skipCells = new Set<string>()
  for (const merge of merges) {
    mergeInfo.set(`${merge.s.r},${merge.s.c}`, { rowEnd: merge.e.r, colEnd: merge.e.c })
    for (let r = merge.s.r; r <= merge.e.r; r++) {
      for (let c = merge.s.c; c <= merge.e.c; c++) {
        if (r !== merge.s.r || c !== merge.s.c) skipCells.add(`${r},${c}`)
      }
    }
  }
  for (let r = range.s.r; r <= range.e.r; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      if (skipCells.has(`${r},${c}`)) continue
      const cell = sheet[encodeXlsxCell(r, c)] as XlsxCell | undefined
      const info = mergeInfo.get(`${r},${c}`)
      const rowEnd = info?.rowEnd ?? r
      const colEnd = info?.colEnd ?? c
      const val = cellToText(cell)
      if (val) cells.push({ row: r, col: c, colEnd, rowEnd, value: val })
    }
  }
  return cells
}

// ─── Excel ステートマシン ─────────────────────────────────────────────────
// 設計書: docs/ExcelStateMachine.md
// 状態は4つ: `const enum Sm { START, KEY_H, KEY_V, END }`（下の方で定義）
//
// ⚠ ここには長いあいだ
//     `状態: KEY_H / KEY_V / READ_COL_HEADERS / CONTAINER / KV_DONE / NEW_ROW / END`  selfcheck:no-promise
//   と書いてあったが、**これらは実装に存在しない**（初期の設計案の名残。
//   設計書の方は4状態で正しい）。
//   コンテナや列見出しは状態ではなく、KEY_H / KEY_V の中の分岐
//   （colSpan / rowSpan の大小比較 + 下の2辞書）で扱っている。
//   2026-10-03 に夜間健診の検出器②が「コメントにしか無い名前」として拾った。

/**
 * 辞書A: 構造キー辞書（A ⊂ B）。常にキーとして出現し、値にはならない語。
 * 兄弟キー判定に使う（`colSpan` / `rowSpan` が key と同じなら兄弟 → KEY_V へ）。
 */
const STRUCTURE_KEY_DICT =
  /^(No\.?|計画立案|要件定義|基本設計|詳細設計|外部設計|内部設計|製造|コーディング|単体試験|結合試験|総合試験|運用保守|期間|プロジェクト期間|PJ期間|参画期間|在籍期間|開始|終了|業務内容|内容|案件名|使用言語|使用技術|技術スタック|担当工程|規模|開発人数|備考|ポジション|チーム規模|担当業務|氏名|ふりがな|フリガナ|年齢|性別|住所|最寄駅?|学歴|最終学歴|卒業|生年月日?|連絡先|電話番号?|メールアドレス?|経験年数?|資格|保有資格|国籍|在住|所属|会社名|企業名|スキルサマリ[ー]?|自己PR|PR|アピールポイント|強み|希望勤務|希望単価|参画時期|稼働|業務経験|知識有り)$/

/**
 * 辞書B: タグ辞書（B ⊃ A）。構造キー＋スキル深掘り語＋サブラベルの全部入り。
 * B \ A = スキル深掘り語（PM/TL 等）。キーにも値にもなる。
 *
 * 使うのは2か所:
 *   - 兄弟キー判定（`inSkillDeepDive` のときだけ A の代わりに B で見る）
 *   - コンテナ昇格（B に一致し、かつ span が key より小さいなら子として下げる）
 * 以前ここに書いていた `_isColTag` という補助関数は存在しない（上の ⚠ を参照）。
 */
const TAG_DICT =
  /^(No\.?|計画立案|要件定義|基本設計|詳細設計|外部設計|内部設計|製造|コーディング|単体試験|結合試験|総合試験|運用保守|期間|プロジェクト期間|PJ期間|参画期間|在籍期間|開始|終了|業務内容|内容|案件名|使用言語|使用技術|技術スタック|担当工程|役割|規模|開発人数|ITコンサル|PM|PMO|TL|SE|PL|PG|マネージャー|リーダー|メンバー|備考|ポジション|チーム規模|担当業務|氏名|ふりがな|フリガナ|年齢|性別|住所|最寄駅?|学歴|最終学歴|卒業|生年月日?|連絡先|電話番号?|メールアドレス?|経験年数?|資格|保有資格|国籍|在住|所属|会社名|企業名|スキルサマリ[ー]?|自己PR|PR|アピールポイント|強み|希望勤務|希望単価|参画時期|稼働|補足|メモ|コメント|環境|言語|OS|DB|ツール|開発環境|フレームワーク|クラウド|インフラ|ミドルウェア|その他|立場|開発規模|人数|スキル|コンピュータ言語|サーバ[ー]?OS|業務経験|知識有り)$/

/** フェーズ評価列のみ（projectPhaseMap に登録する列。コンテンツ列=期間等は含めない） */
const PHASE_EVAL_RE =
  /^(計画立案|要件定義|基本設計|詳細設計|外部設計|内部設計|製造|コーディング|単体試験|結合試験|総合試験|運用保守)$/

// ═══════════════════════════════════════════════════════════════════════
// 視覚エンジン（罫線・色・文字の複合信号でスキル年数を読む・語彙非依存）
// ローカル検証済み（scripts/parse_xlsx_cell_styles.mjs, _color_kv_reader.mjs,
// _visual_router.mjs / testData/excel 14件で回帰0件・KS 11→28正解に改善）を
// Deno(fflate)へ忠実に移植。失敗時は必ず null/空 を返し、呼び出し側は既存の
// grid/cells方式にフォールバックする（劣化させない安全設計）。
// ═══════════════════════════════════════════════════════════════════════

interface CellStyle {
  border: { L: string | null; R: string | null; T: string | null; B: string | null }
  fill: string | null
  bold: boolean
  fontColor: string | null
}

/** xlsx styles.xml をパースして borders/fills/fonts/cellXfs を返す（純関数） */
function parseXlsxStylesXml(stylesXml: string): {
  borders: CellStyle['border'][]
  fills: (string | null)[]
  fonts: { bold: boolean; color: string | null }[]
  cellXfs: { borderId: number; fillId: number; fontId: number }[]
} {
  const getBlock = (tag: string) => new RegExp(`<${tag}[\\s\\S]*?</${tag}>`).exec(stylesXml)?.[0] ?? ''
  const bBlock = getBlock('borders')
  const borderEls = bBlock.match(/<border(?:\s[^>]*)?>[\s\S]*?<\/border>/g) ?? []
  const getSide = (b: string, side: string) => new RegExp(`<${side}\\s+style="([^"]+)"`).exec(b)?.[1] ?? null
  const borders = borderEls.map((b) => ({ L: getSide(b, 'left'), R: getSide(b, 'right'), T: getSide(b, 'top'), B: getSide(b, 'bottom') }))

  const fBlock = getBlock('fills')
  const fillEls = fBlock.match(/<fill>[\s\S]*?<\/fill>/g) ?? []
  const fills = fillEls.map((f) => {
    const m = /fgColor rgb="([0-9A-Fa-f]{6,8})"/.exec(f)
    if (!m) return null
    return m[1].length === 8 ? m[1].slice(2) : m[1]
  })

  const fontsBlock = getBlock('fonts')
  const fontEls = fontsBlock.match(/<font>[\s\S]*?<\/font>/g) ?? []
  const fonts = fontEls.map((f) => {
    const bold = /<b\/>|<b\s/.test(f)
    const m = /<color[^>]*rgb="([0-9A-Fa-f]{6,8})"/.exec(f)
    let color = m ? m[1] : null
    if (color && color.length === 8) color = color.slice(2)
    return { bold, color }
  })

  const xBlock = getBlock('cellXfs')
  const xfEls = xBlock.match(/<xf\s[^>]*\/>|<xf\s[^>]*>[\s\S]*?<\/xf>/g) ?? []
  const cellXfs = xfEls.map((x) => ({
    borderId: Number(/borderId="(\d+)"/.exec(x)?.[1] ?? 0),
    fillId: Number(/fillId="(\d+)"/.exec(x)?.[1] ?? 0),
    fontId: Number(/fontId="(\d+)"/.exec(x)?.[1] ?? 0),
  }))
  return { borders, fills, fonts, cellXfs }
}

/** xl/workbook.xml + xl/_rels/workbook.xml.rels から シート名→実ファイル名(worksheets/sheetN.xml) を解決する（純関数） */
function resolveSheetXmlFile(workbookXml: string, relsXml: string, sheetName: string): string | null {
  const sheetEls = workbookXml.match(/<sheet\s[^>]*\/>/g) ?? []
  let rId: string | null = null
  for (const s of sheetEls) {
    const nameM = /name="([^"]*)"/.exec(s)
    if (nameM && nameM[1] === sheetName) {
      rId = /r:id="([^"]+)"/.exec(s)?.[1] ?? null
      break
    }
  }
  if (!rId) return null
  const relEls = relsXml.match(/<Relationship\s[^>]*\/>/g) ?? []
  for (const r of relEls) {
    if (new RegExp(`Id="${rId}"`).test(r)) {
      const target = /Target="([^"]+)"/.exec(r)?.[1]
      if (target) return target.startsWith('worksheets') ? `xl/${target}` : target.replace(/^\/?/, '')
    }
  }
  return null
}

/** セル参照(A1形式)ごとの罫線・色・文字書式マップを構築する（純関数） */
function buildCellStyleMap(sheetXml: string, styles: ReturnType<typeof parseXlsxStylesXml>, deadline = 0): Map<string, CellStyle> {
  const map = new Map<string, CellStyle>()
  const rowEls = sheetXml.match(/<row\s[^>]*>[\s\S]*?<\/row>/g) ?? []
  for (const row of rowEls) {
    if (deadline && Date.now() > deadline) break
    const cellEls = row.match(/<c\s[^>]*\/>|<c\s[^>]*>[\s\S]*?<\/c>/g) ?? []
    for (const c of cellEls) {
      const ref = /r="([A-Z]+\d+)"/.exec(c)?.[1]
      if (!ref) continue
      const s = Number(/\ss="(\d+)"/.exec(c)?.[1] ?? 0)
      const xf = styles.cellXfs[s] ?? { borderId: 0, fillId: 0, fontId: 0 }
      const border = styles.borders[xf.borderId] ?? { L: null, R: null, T: null, B: null }
      const fill = styles.fills[xf.fillId] ?? null
      const font = styles.fonts[xf.fontId] ?? { bold: false, color: null }
      map.set(ref, { border, fill, bold: font.bold, fontColor: font.color })
    }
  }
  return map
}

/**
 * xlsxバイト列から、指定シートのセル別スタイル(罫線・色・文字)マップを取得する。
 * SheetJSは背景色は取れるが罫線・線種・フォントを落とすため zip 直パースが必須。
 * 失敗時は null（呼び出し側は必ず既存方式にフォールバックする）。
 */
async function extractCellStylesFromXlsx(bytes: Uint8Array, sheetName: string, deadline = 0): Promise<Map<string, CellStyle> | null> {
  try {
    const { unzipSync } = await import('npm:fflate@0.8.2') as { unzipSync: (data: Uint8Array) => Record<string, Uint8Array> }
    const files = unzipSync(bytes)
    const decode = (u8?: Uint8Array) => (u8 ? new TextDecoder().decode(u8) : '')
    const workbookXml = decode(files['xl/workbook.xml'])
    const relsXml = decode(files['xl/_rels/workbook.xml.rels'])
    const stylesXml = decode(files['xl/styles.xml'])
    if (!workbookXml || !relsXml || !stylesXml) return null
    const sheetPath = resolveSheetXmlFile(workbookXml, relsXml, sheetName)
    if (!sheetPath || !files[sheetPath]) return null
    const sheetXml = decode(files[sheetPath])
    const styles = parseXlsxStylesXml(stylesXml)
    return buildCellStyleMap(sheetXml, styles, deadline)
  } catch (e) {
    console.warn('[visual-engine] スタイル取得失敗（既存方式にフォールバック）:', String(e))
    return null
  }
}

/** 絶対日付表記(2025年8月・2025/8等)の検出（案件系シグナル） */
const VISUAL_ABS_DATE_RE = /(?:19|20)\d{2}[年\/\-.]\d{1,2}/
/** 相対期間表記(4年4カ月・1カ月・10年以上・1-2年等)の検出（スキル系シグナル）。全体一致のみ＝単発日付混入を避ける */
const VISUAL_REL_DUR_RE = /^\d{1,2}年(?:\d{1,2}[ヶかカヵｶ]?月)?$|^\d{1,3}[ヶかカヵｶ]月$|^\d{1,2}年以上$|^\d(?:\.\d)?\s*[-〜～]\s*\d{1,2}(?:\.\d)?年$/
/** セルの罫線が「箱」を持つか（いずれかの辺に線種がある） */
const visualHasBorderBox = (b?: CellStyle['border']) => !!b && !!(b.L || b.R || b.T || b.B)

/**
 * コンテナ(シート)の視覚系統を判定する。語彙非依存、期間の書式だけを見る。
 *   - 相対期間(「4年4カ月」等)のセルが5件以上・絶対日付より多い → スキル系（明示スキル表）
 *   - または相対期間が3件以上で絶対日付がゼロ → スキル系（小さい明示スキル表。M.K型・4件など）。
 *     案件履歴ブロックは必ず案件期間の絶対日付を持つため、絶対日付ゼロは強いスキル表の証拠。
 *     誤って通っても視覚リーダー側が罫線ボックス＋列頻度3を要求するため空振り時はnullでgridに戻る。
 *   - それ以外 → 案件系（プロジェクト履歴表。期間は日付レンジで書かれる）
 * KS型（明示スキル表）とI.S型（案件履歴表）はこの書式差だけで実データ上分離できることを確認済み。
 */
function classifyContainerType(cells: SpanCell[]): 'skill' | 'project' {
  let rel = 0, abs = 0
  for (const c of cells) {
    const v = c.value.replace(/\s/g, '')
    if (VISUAL_ABS_DATE_RE.test(v)) abs++
    else if (VISUAL_REL_DUR_RE.test(v)) rel++
  }
  return (rel >= 5 && rel > abs) || (rel >= 3 && abs === 0) ? 'skill' : 'project'
}

/**
 * 空行（内容セルの無い行）を区切りとしてセル群をブロックに分割する。
 * ユーザーのKVコンテナ設計「空行＝コンテナの切れ目」を踏襲。混在シート（明示スキル表＋
 * 案件履歴表）を、シート全体の多数決ではなくブロック単位で判定するために使う。案件は
 * 「1案件＝1ブロック（日付2件ずつ）」に割れ、スキル表だけが「相対期間の塊・絶対日付ゼロ」の
 * ブロックとして浮かび上がるため、classifyContainerType をブロックに適用すると分離できる。
 */
function segmentBlocksByBlankRows(cells: SpanCell[]): SpanCell[][] {
  if (cells.length === 0) return []
  const contentRows = new Set<number>()
  let maxRow = 0
  for (const c of cells) {
    if (c.value.trim()) contentRows.add(c.row)
    if (c.rowEnd > maxRow) maxRow = c.rowEnd
  }
  const blocks: SpanCell[][] = []
  let curRows = new Set<number>()
  const flush = () => {
    if (curRows.size === 0) return
    const rs = curRows
    blocks.push(cells.filter((c) => rs.has(c.row)))
    curRows = new Set<number>()
  }
  for (let r = 0; r <= maxRow; r++) {
    if (contentRows.has(r)) curRows.add(r)
    else flush()
  }
  flush()
  return blocks
}

/** 相対期間表記(全体一致)のみを厳密に月数へ変換する（曖昧一致を避けるための専用パーサ） */
function strictDurationToMonths(s: string): number | null {
  const t = s.trim().replace(/\s/g, '')
  const ym = /^(\d{1,2})年(\d{1,2})[ヶかカヵｶ]?月$/.exec(t)
  if (ym) return Number(ym[1]) * 12 + Number(ym[2])
  const ijou = /^(\d{1,2})年以上$/.exec(t) // 「10年以上」→ 10年（明示スキル表の年数欄に多い）
  if (ijou) return Number(ijou[1]) * 12
  const range = /^\d(?:\.\d)?[-〜～](\d{1,2}(?:\.\d)?)年$/.exec(t) // 「1-2年」「0.5-1年」→ 上限を採用
  if (range) return Math.round(Number(range[1]) * 12)
  const y = /^(\d{1,2})年$/.exec(t)
  if (y) return Number(y[1]) * 12
  const m = /^(\d{1,3})[ヶかカヵｶ]月$/.exec(t)
  if (m) return Number(m[1])
  return null
}

/**
 * 視覚色KVリーダー（罫線＋色＋文字の複合信号でスキル年数を直読み。語彙非依存）。
 * 明示スキル表（KS型: 「スキル名｜年月」が罫線の箱で並ぶ表）専用。案件系コンテナには使わない
 * （classifyContainerTypeで'skill'と判定された場合のみ呼び出すこと）。
 *   1. シート内で繰り返し出る「見出し色」を自己学習（非白fillが3セル以上のもの）
 *   2. 見出し色でない・罫線の箱を持つセルをスキル候補とし、同じ行の右隣で期間セルとペアリング
 *   3. 列ペア(スキル列,期間列)の出現回数が3行未満（単発）のペアは不採用
 *      （経験年数/歳/駅名等の単発ラベル誤爆を、語彙ではなく「テーブルの密度」で排除する）
 */
function extractSkillYearsVisualKV(cells: SpanCell[], styleMap: Map<string, CellStyle>): Record<string, number> {
  const styled = cells.map((c) => ({
    ...c,
    ...(styleMap.get(encodeXlsxCell(c.row, c.col)) ?? { border: { L: null, R: null, T: null, B: null }, fill: null, bold: false, fontColor: null }),
  }))
  const fillCount: Record<string, number> = {}
  for (const c of styled) {
    if (!c.fill) continue
    const f = c.fill.toUpperCase()
    if (f === 'FFFFFF') continue
    fillCount[f] = (fillCount[f] ?? 0) + 1
  }
  const headerColors = new Set(Object.entries(fillCount).filter(([, n]) => n >= 3).map(([f]) => f))
  // 見出し判定は「色」だけに頼らない。本文セルは表の罫線ボックスの中にある（縞・強調で
  // 色が付いていても罫線は一様）。fill色だけで見出し扱いすると、KS型のゼブラ縞や本人が
  // 強調のために塗ったスキル行を丸ごと捨ててしまう（実データで確認）。よって「見出し色」は
  // 罫線ボックスを持たないセルにのみ適用する。真の見出し行（カテゴリ|項目|経験年数 等）は
  // 期間セルと対にならず strictDurationToMonths が null になるため構造的に除外される。
  const isHeader = (c: (typeof styled)[number]) =>
    !!c.fill && headerColors.has(c.fill.toUpperCase()) && !visualHasBorderBox(c.border)

  const isSkillCandidate = (name: string): boolean => {
    const n = name.replace(/^[\s　・\-]+/, '').trim()
    if (!n) return false
    if (/^\d+$/.test(n)) return false
    if (n.length > 25) return false
    if (VISUAL_REL_DUR_RE.test(n)) return false
    if (VISUAL_ABS_DATE_RE.test(n)) return false
    if (/^[-―ー~〜、。：:／\/]+$/.test(n)) return false
    return true
  }

  const pairs: { skillCol: number; durCol: number; skill: string; months: number }[] = []
  const byRow: Record<number, (typeof styled)> = {}
  for (const c of styled) (byRow[c.row] ??= []).push(c)
  for (const rcells of Object.values(byRow)) {
    rcells.sort((a, b) => a.col - b.col)
    for (let i = 0; i < rcells.length; i++) {
      const sc = rcells[i]
      if (isHeader(sc) || !visualHasBorderBox(sc.border) || !isSkillCandidate(sc.value)) continue
      for (let j = i + 1; j < rcells.length; j++) {
        const dc = rcells[j]
        if (isSkillCandidate(dc.value)) break
        const months = strictDurationToMonths(dc.value)
        if (months !== null && months >= 1 && months <= 600 && visualHasBorderBox(dc.border) && !isHeader(dc)) {
          const skill = sc.value.replace(/^[\s　・\-]+/, '').trim().replace(/\n[\s\S]*/, '')
          pairs.push({ skillCol: sc.col, durCol: dc.col, skill, months })
          break
        }
      }
    }
  }
  const colFreq: Record<string, number> = {}
  for (const p of pairs) colFreq[`${p.skillCol},${p.durCol}`] = (colFreq[`${p.skillCol},${p.durCol}`] ?? 0) + 1
  const result: Record<string, number> = {}
  for (const p of pairs) {
    if ((colFreq[`${p.skillCol},${p.durCol}`] ?? 0) < 3) continue
    if (p.skill.length > 20) continue
    result[p.skill] = Math.max(result[p.skill] ?? 0, p.months)
  }
  return result
}

/**
 * 視覚エンジンでの抽出を試みる。スキル系コンテナと判定され、かつ結果が得られた場合のみ
 * 値を返す。それ以外（判定失敗・案件系・スタイル取得失敗・0件）は null を返し、
 * 呼び出し側は必ず既存の grid/cells 方式にフォールバックする（劣化させない安全設計）。
 */
async function tryVisualSkillExtraction(bytes: Uint8Array, sheetName: string, cells: SpanCell[], deadline = 0): Promise<Record<string, number> | null> {
  if (deadline && Date.now() > deadline) return null
  const styleMap = await extractCellStylesFromXlsx(bytes, sheetName, deadline)
  if (!styleMap) return null
  if (deadline && Date.now() > deadline) return null
  // 空行でブロック分割し、skill系ブロックだけを視覚リーダーで読む（混在シート対応）。
  // シート全体では案件履歴の日付数に負けて 'project' になる表でも、スキル表ブロックは
  // 単体で 'skill' 判定されるため拾える。複数の skill ブロックがあれば union する。
  const skillBlocks = segmentBlocksByBlankRows(cells).filter((b) => classifyContainerType(b) === 'skill')
  // 後方互換: ブロック分割で拾えない単一表(KS型等)はシート全体で従来判定にフォールバック。
  const targets = skillBlocks.length > 0
    ? skillBlocks
    : (classifyContainerType(cells) === 'skill' ? [cells] : [])
  if (targets.length === 0) return null
  const merged: Record<string, number> = {}
  for (const blk of targets) {
    if (deadline && Date.now() > deadline) break
    const r = extractSkillYearsVisualKV(blk, styleMap)
    for (const [k, v] of Object.entries(r)) merged[k] = Math.max(merged[k] ?? 0, v)
  }
  // 明示スキル表は必ず複数スキルが縦に並ぶ。抽出結果が2件以下の場合は「役割別の経験年数
  // サマリ（PG:6年 / PG,SE,PM:14年 等）」を誤検出している可能性が高いので採用しない。
  // 語彙で役割語を弾くのではなく、テーブルの件数（構造）で弾く。実データ上、真のスキル表は
  // 最小でも4件（M.K型）だったため3件を下限とする。
  return Object.keys(merged).length >= 3 ? merged : null
}

// ===== 案件系スキル年数 視覚プロジェクトリーダー =====
// スキル表を持たない「案件履歴フォーマット」向け。縦結合セル(rowspan)で「1案件=複数行ブロック」を
// 認識し、ブロック内の期間(開始〜終了/期間)を、ブロック内の tech(指定列＋【】自由記述)に区間unionで与える。
// 人間が「罫線で囲まれた塊=1案件」と見るのを再現。gridには無い機能（罫線・結合が見えないため）。
// 信頼ゲート: tech列2本以上＋案件3件以上＋結果3件以上の時だけ非nullを返す（散らかった表では発火しない）。
const PROJ_TECHCOL = /(使用言語|開発言語|^言語|ＯＳ|^OS|サーバ|データベース|^DB|フレームワーク|ミドル|ツール|機種|開発環境|環境・言語|環境\/言語|得意技術|利用技術|^技術$|技術・環境|環境等|ＤＢ|使用ＤＢ|使用DB|DB関連|FW\/Tool|FW\/ツール)/
const PROJ_PERIODCOL = /(期間|稼働)/
const KAKKO_TECH = /^(OS|ＯＳ|言語|開発言語|使用言語|DB|ＤＢ|データベース|FW|フレームワーク|ミドル|ミドルウェア|サーバ|MW)/
const KAKKO_SKIP = /^(役割|規模|担当|フェーズ|工程|人数|チーム|概要|プロジェクト|業務|実績|取り組|備考|ツール|その他|IDE|環境|機材|計測|画像処理)/
const PROJ_JUNK = /^(SDK|ver|version|v|IDE|pro|＋|拡張機能|既存コード解析|ライブラリ|エディタ|各種|他|その他|等|ＦＷ|Framework|フレームワーク|画像処理ライブラリ|計測器|開発ツール|開発環境|Server|Basic|Studio|Code|Cloud|on|Native)$/i
const PROJ_MON: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }

function projParsePeriod(text: string, nowMonth: number): { start: number | null; end: number | null; dur: number | null } {
  const v = normalizeDateNotation(text).replace(/\s/g, '')
  const nums: number[] = []
  let now = /現在|現時点|継続|至現在/.test(v)
  // 月は 1〜12 のみ採用する。検証しないと「(2026/05/18 現在)」の "05/18" が
  // 2005年18月として通り、そこから現在までの20年ブロックに化ける（PDF経歴書で実害）
  const mo12 = (n: number) => n >= 1 && n <= 12
  for (const m of v.matchAll(/(19|20)(\d{2})[年\/.\-](\d{1,2})/g)) { if (mo12(+m[3])) nums.push((+`${m[1]}${m[2]}`) * 12 + +m[3]) }
  for (const m of v.matchAll(/(\d{2})年([A-Za-z]{3})/g)) { const mo = PROJ_MON[m[2].toLowerCase()]; if (mo) nums.push((2000 + +m[1]) * 12 + mo) }
  // 2桁年（"24/04"）は、4桁年の日付を消してから探す。消さないと「2026/10/1」の
  // 月日 "10/1" が \b に当たって 2010年1月 として混ざり、案件が16年ぶんに化ける。
  // Excel の日付セルは cellToText で yyyy/M/d になるので、月が2桁・日が1桁
  // （10〜12月の1〜9日）の日付で必ず起きる（2026-12 実害: 「2026/10/1〜現在」が203ヶ月、
  // 「2022/11/1〜2024/1/1」が157ヶ月）。Edge は UTC で動くため月初の日付がそのまま出る
  const vShort = v.replace(/(19|20)\d{2}[年\/.\-]\d{1,2}(?:[月\/.\-]\d{1,2}日?)?/g, ' ')
  // 前後が数字・区切りなら対象外（「Windows 7/10/11」の "10/11" を 2010年11月 にしない）
  for (const m of vShort.matchAll(/(?<![\d\/.])(\d{2})[\/.](\d{1,2})(?![\d\/.])/g)) { if (+m[1] <= 40 && mo12(+m[2])) nums.push((2000 + +m[1]) * 12 + +m[2]) }
  let dur: number | null = null
  const dm = v.match(/(\d{1,2})年(\d{1,2})[ヶかカ]月|(\d{1,2})年(?!\d)|(\d{1,3})[ヶかカ]月/)
  if (dm) { const mo = dm[1] ? +dm[1] * 12 + +dm[2] : dm[3] ? +dm[3] * 12 : +dm[4]; if (mo >= 1 && mo <= 600) dur = mo }
  if (nums.length >= 2) return { start: Math.min(...nums), end: now ? nowMonth : Math.max(...nums), dur }
  if (nums.length === 1 && now) return { start: nums[0], end: nowMonth, dur }
  return { start: null, end: null, dur }
}
// 単一スペースで割ると壊れる複合スキル名（SQL Server, Visual Basic, PL/SQL 等）
const PROJ_KEEP_WHOLE = /(SQL\s*Server|Visual\s*Basic|Visual\s*Studio|Transact[- ]?SQL|PL\/?SQL|Ruby\s*on\s*Rails|Amazon\s*Web\s*Services|Google\s*Cloud|Windows\s*Server|Objective[- ]?C|Node\.?js|Power\s*Automate|Power\s*BI|Power\s*Query|\.NET\s*Core|ASP\.NET)/gi
function projSplitTokens(s: string): string[] {
  // 複合名を退避(KWH記号)→空白分割→復元。実バージョン番号(Windows2012等)と衝突しない
  const held: string[] = []
  s = s.replace(PROJ_KEEP_WHOLE, (m) => { held.push(m.replace(/\s+/g, ' ').trim()); return `KWH${held.length - 1}KWH` })
  const restore = (x: string) => x.replace(/KWH(\d+)KWH/g, (_, i) => held[+i] || '')
  return s.split(/[\/／、,\n\r・（(）)]|\s{2,}|　| /).map((x) => x.replace(/^[◆■●・\s]+/, '').trim())
    .map((x) => /KWH\d+KWH/.test(x) ? restore(x) : restore(x.replace(/[\s]*\d+(\.\d+)*[a-z]?$/i, '').replace(/等$|など$/, '').trim()))
    .filter((x) => x && x.length >= 2 && x.length <= 24 && !/^[-―ー~〜:：+＋]+$/.test(x) && !/^\d+$/.test(x)
      && !/(作成|開発|設計|テスト|実装|運用|保守|担当|業務|効率|改修|移行|対応|管理)$/.test(x) && !PROJ_JUNK.test(x))
}
const PROJ_PREFIX_RE = /(OS|ＯＳ|言語|開発言語|使用言語|DB|ＤＢ|データベース|FW|フレームワーク|ミドル|ミドルウェア|サーバ|MW|役割|規模|担当|工程|人数|チーム)[-－:：]/g
function projParseKakko(text: string): string[] {
  const out: string[] = []
  // ① 【カテゴリ】値 形式
  const parts = text.split(/【([^】]*)】/)
  if (parts.length > 1) {
    out.push(...projSplitTokens(parts[0])) // 最初の【】より前の平文もtechとして拾う(隣の説明セルが横に混入する型)
    for (let i = 1; i < parts.length; i += 2) {
      const cat = parts[i].trim(); const val = parts[i + 1] || ''
      if (KAKKO_SKIP.test(cat)) continue
      if (KAKKO_TECH.test(cat)) out.push(...projSplitTokens(val))
    }
    return out
  }
  // ② 「言語-…」「OS-…」「DB-MySQL」等の接頭辞形式（ハイフン/コロン区切り）
  const markers = [...text.matchAll(PROJ_PREFIX_RE)]
  if (markers.length > 0) {
    for (let i = 0; i < markers.length; i++) {
      const cat = markers[i][1]
      const s = markers[i].index! + markers[i][0].length
      const e = i + 1 < markers.length ? markers[i + 1].index! : text.length
      if (KAKKO_SKIP.test(cat)) continue
      if (KAKKO_TECH.test(cat)) out.push(...projSplitTokens(text.slice(s, e)))
    }
    return out
  }
  // ③ 接頭辞なし→そのまま分割
  return projSplitTokens(text)
}
function projMergeMonths(iv: [number, number][]): number {
  if (!iv.length) return 0
  const s = iv.filter(([a, b]) => b >= a).sort((x, y) => x[0] - y[0])
  if (!s.length) return 0
  let t = 0, cs = s[0][0], ce = s[0][1]
  for (let i = 1; i < s.length; i++) { const [a, b] = s[i]; if (a <= ce + 1) { if (b > ce) ce = b } else { t += ce - cs + 1; cs = a; ce = b } }
  return t + ce - cs + 1
}
/**
 * 叙述型の職務経歴書テキストから「期間ブロック × そのブロックに出てくるスキル」で
 * スキル別経験月数を組み立てる。主に PDF 経歴書向け。
 *
 * PDF の skillYears 取得率は 42%（Excel は 95%）で、空の116件を実測したところ
 * スキャンPDFは0件・全件テキストもスキルも取れていた（2026-08-13）。
 * 取れていなかったのは年数だけで、理由は「PDFに年数の入る場所が無い」から。
 * Excel はスキル表のセルに年数が入るが、叙述型の職務経歴書はこう書かれる:
 *
 *   2017年4月〜2023年4月 ｜ 株式会社W
 *   ● サーバリプレイス・インフラ移行： オンプレミス→CCMS
 *   2023年5月〜2025年3月 ｜ 株式会社B
 *   ・メガバンク基幹システム刷新の PMO
 *
 * つまり年数は期間見出しにしか無く、スキルは配下の行にある。
 * extractSkillYearsFromBodyText は「Java 5年」型の明示表記しか拾えないので
 * この形は素通りしていた。ここは extractSkillYearsVisualProject（Excelの案件ブロック
 * union）のテキスト版で、期間の重なりを union する点まで意味論を合わせてある。
 *
 * 照合コストに注意: masterSkills 全件（約1,660件×別名）の走査は全文に対して1回だけ行い、
 * ブロックごとの判定はそこでヒットした数十件に絞る。ブロック数×全件を回すと
 * 546（WORKER_RESOURCE_LIMIT）に落ちる（既知の実害あり）。
 */
function extractSkillYearsFromCareerBlocks(
  text: string,
  masterSkills: SkillMasterEntry[],
  nowMonth: number,
): Record<string, number> {
  if (!text || masterSkills.length === 0) return {}
  const lines = normalizeDateNotation(text).split(/\r?\n/)

  // ① 期間見出し行を拾う。
  // 範囲記号を必須にするのが肝。これが無いと「2026年7月13日現在」（作成日）が
  // 「その月から現在まで」の巨大ブロックとして全文を覆ってしまう。
  const RANGE_RE = /[〜～~]|から/
  const DATE_RE = /(19|20)\d{2}\s*[年\/.\-]/
  const heads: { line: number; start: number; end: number }[] = []
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    // 見出し行自体に年が要る。これが無いと「プロジェクト人数」のような無関係な行が
    // 後続2行を巻き込んで見出しに化ける
    if (!DATE_RE.test(l)) continue
    // 長い散文は見出しではない（「要件定義〜運用保守まで一貫して…」等）
    if (l.replace(/\s/g, '').length > 60) continue
    // 期間が3行に分かれる表がある（PDFの表を行復元するとこうなる）:
    //   01 2025年5月12 ヶ月 データ統合開発 …
    //   ～ Azureパイプライン・snowflakeデータメンテ …
    //   現在 【担当フェーズ】 …
    // 開始・範囲記号・終了が別行なので1行では判定できない。後続2行まで含めて見る
    // 窓は必要な分だけ広げる。常に3行つなぐと隣の案件の日付まで拾って期間が膨らむ
    // （実測: 1案件3.8年のスキルが20.3年になった）。1行で解ければ1行で確定させる
    let head: { start: number; end: number } | null = null
    for (let w = 1; w <= 3 && !head; w++) {
      const win = lines.slice(i, i + w).join(' ')
      if (!RANGE_RE.test(win)) continue
      const { start, end } = projParsePeriod(win, nowMonth)
      if (start === null || end === null || end < start || end - start > 600) continue
      head = { start, end }
    }
    if (!head) continue
    heads.push({ line: i, start: head.start, end: head.end })
  }
  // 信頼ゲート①: 期間見出しが2つ以上（1つだけの表は経歴表とみなせない）
  if (heads.length < 2) return {}

  // ② 全文に対して1回だけ全スキル照合し、以降の対象を絞る
  const present: { name: string; terms: string[] }[] = []
  for (const skill of masterSkills) {
    // 資格は期間に紐づかない（取得年であって従事期間ではない）ので対象外
    if (skill.category === 'certifications') continue
    const terms = [skill.name, ...skill.aliases].filter((t) => t && t.length >= 2)
    if (terms.some((t) => _careerTermRe(t).test(text))) present.push({ name: skill.name, terms })
  }
  if (present.length === 0) return {}

  // ③ 見出しごとに、次の見出しの直前までを配下ブロックとみなす
  const skillIv: Record<string, [number, number][]> = {}
  for (let k = 0; k < heads.length; k++) {
    const from = heads[k].line + 1
    // 最後の見出しは以降全部。ただし署名・フッタまで飲み込まないよう行数を制限する
    const to = k + 1 < heads.length ? heads[k + 1].line : Math.min(lines.length, from + 60)
    if (to <= from) continue
    const blockText = lines.slice(from, to).join('\n').slice(0, 4000)
    if (!blockText.trim()) continue
    for (const sk of present) {
      if (sk.terms.some((t) => _careerTermRe(t).test(blockText))) {
        (skillIv[sk.name] ??= []).push([heads[k].start, heads[k].end])
      }
    }
  }

  const res: Record<string, number> = {}
  for (const [name, iv] of Object.entries(skillIv)) {
    const months = projMergeMonths(iv)
    if (months > 0) res[name] = Math.min(months, 360)
  }
  // 信頼ゲート②: 3件以上取れたときだけ採用（誤検出した見出し1本で数件だけ出る型を弾く）
  return Object.keys(res).length >= 3 ? res : {}
}

/** extractSkillYearsFromCareerBlocks 用の語境界つきスキル照合regex（extractAndRemoveSkills と同じ規則） */
function _careerTermRe(term: string): RegExp {
  const escaped = term.replace(/[.+*?()[\]{}\\|^$]/g, '\\$&')
  // 純粋な英小文字2〜3文字（go 等）は英語自然文と区別できないため直後を限定する
  const pattern = /^[a-z]{2,3}$/.test(term)
    ? `(?<![a-zA-Z0-9_#])${escaped}(?=[\\s\\u3000-\\u9FFF、。！？）」』]|$)`
    : `(?<![a-zA-Z0-9_#])${escaped}(?![a-zA-Z0-9_.])`
  return _cachedSkillRegex(pattern)
}

function extractSkillYearsVisualProject(cells: SpanCell[], deadline = 0): Record<string, number> | null {
  if (deadline && Date.now() > deadline) return null
  const nowMonth = new Date().getFullYear() * 12 + (new Date().getMonth() + 1)
  const byRow: Record<number, SpanCell[]> = {}
  for (const c of cells) if (c.value.trim()) (byRow[c.row] ??= []).push(c)
  const rows = Object.keys(byRow).map(Number).sort((a, b) => a - b)
  // 各行が日付セルを含むか（案件表ヘッダーは「下に日付データが続く」ことで判別。PR/要約欄の
  // 単発tech語の誤選択を防ぐ）
  const PROJ_ABS = /(19|20)\d{2}\s*[\/年.\-]\s*\d{1,2}|\d{2}[\/.]\d{1,2}|(\d{2})年[A-Za-z]{3}|平成|令和|昭和/
  const dateRow: Record<number, boolean> = {}
  for (const r of rows) dateRow[r] = byRow[r].some((c) => PROJ_ABS.test(c.value.replace(/\s/g, '')))
  // ヘッダー検出: tech列見出し数＋期間見出し＋直下に日付行が続くかで加点
  let hdr = -1, best = -1, tcols: number[] = [], pcols: number[] = []
  for (const r of rows) {
    const tc: number[] = [], pc: number[] = []
    // 見出しは字間スペースを除去してから照合（"O S"→"OS"、"期 間"→"期間"）。長い結合見出し
    // （"開発環境（OS／言語…）"等）も30字までは substring で拾う。
    for (const c of byRow[r]) { const v = c.value.replace(/\s/g, '').trim(); if (v.length <= 30 && PROJ_TECHCOL.test(v)) tc.push(c.col); if (v.length <= 10 && PROJ_PERIODCOL.test(v)) pc.push(c.col) }
    for (const c of byRow[r]) { if (/【\s*(OS|ＯＳ|言語|DB|ＤＢ)/.test(c.value) && !tc.includes(c.col)) tc.push(c.col) }
    if (tc.length === 0) continue
    const below = rows.filter((x) => x > r && x <= r + 30 && dateRow[x]).length
    // tech列数を強めに重み付け（2行ヘッダーで「期間/開発環境」の粗い行より、ＯＳ/ＤＢ/言語と
    // 細かく分かれた行=本物の列見出しを優先）
    const score = tc.length * 3 + (pc.length ? 3 : 0) + (below >= 2 ? 10 : 0) + Math.min(below, 5)
    if (score > best) { best = score; hdr = r; tcols = [...new Set(tc)]; pcols = pc }
  }
  if (hdr < 0 || tcols.length < 2) return null // 信頼ゲート①: tech列2本以上
  // 案件ブロック化: tech列の結合セル ＋「結合セル(rowspan2〜20)を持つ任意の列」を案件境界に使う。
  // No列や内容列が縦結合で案件を定義する表(No毎に1案件・c0=Noがrowspanで全行を覆う型)でも、
  // 結合されていない tech(言語/DB)をその案件範囲に正しく束ねられる。span>20の巨大結合は除外。
  const blocks: { r0: number; r1: number }[] = []
  for (const c of cells) {
    if (c.row <= hdr || !c.value.trim()) continue
    const span = c.rowEnd - c.row + 1
    if (tcols.includes(c.col) || (span >= 2 && span <= 20)) blocks.push({ r0: c.row, r1: c.rowEnd })
  }
  blocks.sort((a, b) => a.r0 - b.r0)
  const merged: { r0: number; r1: number }[] = []
  for (const b of blocks) { const last = merged[merged.length - 1]; if (last && b.r0 <= last.r1) last.r1 = Math.max(last.r1, b.r1); else merged.push({ ...b }) }
  if (merged.length < 3) return null // 信頼ゲート②: 案件3件以上
  const minTech = Math.min(...tcols)
  const colv = (r0: number, r1: number, col: number) => cells.filter((c) => c.col <= col && c.colEnd >= col && c.row >= r0 && c.row <= r1).map((c) => c.value).join(' \n ')
  const skillIv: Record<string, [number, number][]> = {}, skillFloat: Record<string, number> = {}
  for (const b of merged) {
    // 期間はブロック内の「tech列でない全セル」から抽出（期間列はtech列の左右どちらにもあり得る。
    // projParsePeriodが日付/期間だけ拾い他テキストは無視するため、位置を限定しない）
    const perText = cells.filter((c) => c.row >= b.r0 && c.row <= b.r1 && !tcols.some((tc) => c.col <= tc && c.colEnd >= tc)).map((c) => c.value).join(' ')
    const { start, end, dur } = projParsePeriod(perText, nowMonth)
    const techs = new Set<string>()
    for (const tc of tcols) for (const t of projParseKakko(colv(b.r0, b.r1, tc))) techs.add(t)
    if (techs.size === 0) continue
    if (start !== null && end !== null && end >= start && end - start <= 600) { for (const t of techs) (skillIv[t] ??= []).push([start, end]) }
    else if (dur !== null) { for (const t of techs) skillFloat[t] = (skillFloat[t] ?? 0) + dur }
  }
  const res: Record<string, number> = {}
  for (const sk of new Set([...Object.keys(skillIv), ...Object.keys(skillFloat)])) res[sk] = projMergeMonths(skillIv[sk] ?? []) + (skillFloat[sk] ?? 0)
  return Object.keys(res).length >= 3 ? res : null // 信頼ゲート③: 結果3件以上
}


const _cs = (c: SpanCell) => c.colEnd - c.col + 1   // colSpan
const _rs = (c: SpanCell) => c.rowEnd - c.row + 1   // rowSpan


/** セルから次の走査座標を取得。null なら初期値 (0,0)、KEY_H なら右へ、KEY_V なら下へ */
function getNextCoord(cell: SpanCell | null, state: 'KEY_H' | 'KEY_V'): [number, number] {
  if (!cell) return [0, 0]
  if (state === 'KEY_H') return [cell.row, cell.colEnd + 1]
  return [cell.rowEnd + 1, cell.col]
}

/** START 状態のハンドラー */
function handleStart(
  cell: SpanCell | undefined,
  row: number,
  col: number,
  context: { smKey: SpanCell | null; currentRecord: Record<string, unknown>; recordStack: Record<string, unknown>[]; keyStack: SpanCell[]; inSkillDeepDive: boolean; visited: Set<SpanCell> },
  skillNameSet: Set<string>
): [Sm, [number, number], boolean] {
  // 見つかったセルが親コンテナからはみ出ているかチェック
  // はみ出ていたら親から独立させる。親の親からもはみ出ていたら更に独立させる。
  // これを繰り返す。
  if (cell) {
    while (context.keyStack.length > 0) {
      const parentContainer = context.keyStack[context.keyStack.length - 1]

      // はみ出しをチェック
      if (cell.col < parentContainer.col ||                                              // 左にはみ出し
          cell.row < parentContainer.row ||                                              // 上にはみ出し
          (parentContainer.colEnd < cell.col && parentContainer.rowEnd < cell.rowEnd) || // 横の子のはみ出し
          (parentContainer.rowEnd < cell.row && parentContainer.colEnd < cell.colEnd)) { // 縦の子のはみ出し
        // はみ出ている → 親から独立
        context.currentRecord = context.recordStack.pop()!
        context.keyStack.pop()
      } else {
        // はみ出ていない → 親内におさまっている
        break
      }
    }
  }

  if (!cell) {
    return [Sm.START, [row, col + 1], false]
  }
  const keyValue = cell.value.trim()
  context.smKey = cell
  context.currentRecord[keyValue] = undefined

  // inSkillDeepDive をセット: キー自体がスキル名（PHP, Java 等）のとき true
  // スキルがキー位置に来る場合（PHP | 3年）、右隣の TAG_DICT 語を兄弟キーとして扱うため
  context.inSkillDeepDive = skillNameSet.has(keyValue.toLowerCase().replace(/\s+/g, ''))

  return [Sm.KEY_H, getNextCoord(cell, 'KEY_H'), true]
}

/** KEY_H 状態のハンドラー */
function handleKeyH(
  cell: SpanCell | undefined,
  row: number,
  col: number,
  context: { smKey: SpanCell | null; currentRecord: Record<string, unknown>; recordStack: Record<string, unknown>[]; keyStack: SpanCell[]; inSkillDeepDive: boolean; visited: Set<SpanCell> },
  skillNameSet: Set<string>
): [Sm, [number, number], boolean] {
  const right = cell
  if (!right) {
    // キーバリュー成立: undefined を "" に変換
    const keyName = context.smKey!.value.trim()
    if (context.currentRecord[keyName] === undefined || context.currentRecord[keyName] === "") {
      context.currentRecord[keyName] = ""
    }
    return [Sm.KEY_H, [row, col + 1], false]
  }

  const key = context.smKey!
  const keyRS = _rs(key)
  const rightRS = _rs(right)
  const rightValue = right.value.trim()
  const keyValue = key.value.trim()

  // 完全なる親からのはみ出し判定
  while (context.keyStack.length > 0) {
    const parentContainer = context.keyStack[context.keyStack.length - 1]
    // はみ出しをチェック
    if (parentContainer.colEnd <= right.col && parentContainer.rowEnd <= right.row) {
      if (context.currentRecord[keyValue] === undefined) {
        // 兄弟キー → currentRecord に追加してから key のままで KEY_V へ
        return [Sm.KEY_V, getNextCoord(key, 'KEY_V'), false]
      } else {
        context.smKey = cell
        context.currentRecord[rightValue] = undefined

        // inSkillDeepDive をセット: キー自体がスキル名（PHP, Java 等）のとき true
        // スキルがキー位置に来る場合（PHP | 3年）、右隣の TAG_DICT 語を兄弟キーとして扱うため
        context.inSkillDeepDive = skillNameSet.has(rightValue.toLowerCase().replace(/\s+/g, ''))

        return [Sm.KEY_H, getNextCoord(cell, 'KEY_H'), true]
      }
    }
  }

  if (rightRS === keyRS) {
    const isStructureKey = STRUCTURE_KEY_DICT.test(rightValue)
    const isTagKey = TAG_DICT.test(rightValue)
    const shouldBeSibling = isStructureKey || (context.inSkillDeepDive && isTagKey)

    console.log(`[KEY_H] key="${keyValue}" right="${rightValue}" rs=${keyRS}==${rightRS} struct=${isStructureKey} tag=${isTagKey} skill=${context.inSkillDeepDive} -> sibling=${shouldBeSibling}`)

    if (shouldBeSibling) {
      if (context.currentRecord[keyValue] === undefined) {
        // 兄弟キー → currentRecord に追加してから key のままで KEY_V へ
        return [Sm.KEY_V, getNextCoord(key, 'KEY_V'), false]
      } else {
        context.smKey = cell
        context.currentRecord[rightValue] = undefined

        // inSkillDeepDive をセット: キー自体がスキル名（PHP, Java 等）のとき true
        // スキルがキー位置に来る場合（PHP | 3年）、右隣の TAG_DICT 語を兄弟キーとして扱うため
        context.inSkillDeepDive = skillNameSet.has(rightValue.toLowerCase().replace(/\s+/g, ''))

        return [Sm.KEY_H, getNextCoord(cell, 'KEY_H'), true]
      }
    }
  }

  if (rightRS > keyRS) {
    context.smKey = cell
    context.currentRecord[rightValue] = undefined

    // inSkillDeepDive をセット: キー自体がスキル名（PHP, Java 等）のとき true
    // スキルがキー位置に来る場合（PHP | 3年）、右隣の TAG_DICT 語を兄弟キーとして扱うため
    context.inSkillDeepDive = skillNameSet.has(rightValue.toLowerCase().replace(/\s+/g, ''))

    return [Sm.KEY_H, getNextCoord(cell, 'KEY_H'), true]
  }

  if (rightRS < keyRS) {
    if (TAG_DICT.test(rightValue)) {
      // コンテナ昇格: key の値を {} にし、その中に rightValue をキーとして追加
      const keyName = key.value.trim()
      const newContainer: Record<string, unknown> = {}
      context.currentRecord[keyName] = newContainer
      newContainer[rightValue] = ""
      context.recordStack.push(context.currentRecord)
      context.keyStack.push(key)  // 親キーセルを積む（rowEnd/colEnd で範囲判定）
      context.currentRecord = newContainer
      return [Sm.KEY_H, getNextCoord(key, 'KEY_H'), true]
    }
  }

  // 値確定前に親からのはみ出し判定
  while (context.keyStack.length > 0) {
    const parentContainer = context.keyStack[context.keyStack.length - 1]

    // はみ出しをチェック
    if (right.col < parentContainer.col ||                                               // 左にはみ出し
        right.row < parentContainer.row ||                                               // 上にはみ出し
        (parentContainer.colEnd < right.col && parentContainer.rowEnd < right.rowEnd) || // 横の子のはみ出し
        (parentContainer.rowEnd < right.row && right.colEnd < parentContainer.colEnd)) { // 縦の子のはみ出し
      // はみ出ている → 親から独立
      context.currentRecord = context.recordStack.pop()!
      context.keyStack.pop()
    } else {
      // はみ出ていない → 親内におさまっている
      break
    }
  }

  // 共通：値確定処理
  const keyName = key.value.trim()

  if (context.currentRecord[keyName] === undefined || context.currentRecord[keyName] === "") {
    // undefined から値に
    context.currentRecord[keyName] = rightValue
  } else if (Array.isArray(context.currentRecord[keyName])) {
    // すでに配列なら要素追加
    if (rightValue !== "") {
      (context.currentRecord[keyName] as unknown[]).push(rightValue)
    }
  } else {
    // 既存値があれば配列化
    if (rightValue !== "") {
      const existing = context.currentRecord[keyName]
      context.currentRecord[keyName] = [existing, rightValue]
    }
  }
  // 値確定後は さらなるバリューを求めてKEY_Hのまま次へ
  return [Sm.KEY_H, getNextCoord(key, 'KEY_H'), true]
}

/** KEY_V 状態のハンドラー */
function handleKeyV(
  cell: SpanCell | undefined,
  row: number,
  col: number,
  context: { smKey: SpanCell | null; currentRecord: Record<string, unknown>; recordStack: Record<string, unknown>[]; keyStack: SpanCell[]; inSkillDeepDive: boolean; visited: Set<SpanCell> },
  skillNameSet: Set<string>
): [Sm, [number, number], boolean] {
  const below = cell
  if (!below) {
    // 下セルなし → キーの値は空文字のまま確定、親に遡って兄弟キーを探す
    if (context.recordStack.length > 1) {
      context.currentRecord = context.recordStack.pop()!
      context.keyStack.pop()
      return [Sm.KEY_H, getNextCoord(context.smKey!, 'KEY_H'), false]
    }
    // 右セルなし → START へ
    const nextCoord = getNextCoord(context.smKey!, 'KEY_H')
    context.smKey = null
    return [Sm.START, nextCoord, false]
  }

  const key = context.smKey!
  const keyCS = _cs(key)
  const belowCS = _cs(below)
  const belowValue = below.value.trim()

  // 完全なる親からのはみ出し判定
  while (context.keyStack.length > 0) {
    const parentContainer = context.keyStack[context.keyStack.length - 1]
    // はみ出しをチェック
    if (parentContainer.colEnd <= below.col && parentContainer.rowEnd <= below.row) {
      const keyName = key.value.trim()
      if (context.currentRecord[keyName] === undefined) {
        // キーの値が未確定 → KEY_V で下へ進む（次の兄弟キーか値を探す）
        return [Sm.KEY_V, getNextCoord(key, 'KEY_V'), false]
      } else {
        // キーの値が既に確定 → 新しい兄弟キーを登録
        context.smKey = below
        context.currentRecord[belowValue] = ""
        // KEY_H へ → 右隣の値を取りに行く
        return [Sm.KEY_H, getNextCoord(below, 'KEY_H'), true]
      }
    }
  }

  // 兄弟キー: colSpan が同じかつ (STRUCTURE_KEY_DICT or (inSkillDeepDive && TAG_DICT))
  if (belowCS === keyCS && (STRUCTURE_KEY_DICT.test(belowValue) || (context.inSkillDeepDive && TAG_DICT.test(belowValue)))) {
    const keyName = key.value.trim()
    if (context.currentRecord[keyName] === undefined) {
      // キーの値が未確定 → KEY_V で下へ進む（次の兄弟キーか値を探す）
      return [Sm.KEY_V, getNextCoord(key, 'KEY_V'), false]
    } else {
      // キーの値が既に確定 → 新しい兄弟キーを登録
      context.smKey = below
      context.currentRecord[belowValue] = ""
      // KEY_H へ → 右隣の値を取りに行く
      return [Sm.KEY_H, getNextCoord(below, 'KEY_H'), true]
    }
  }

  // コンテナ昇格: TAG_DICT 一致かつ colSpan < key → 階層を下げる
  if (TAG_DICT.test(belowValue) && belowCS < keyCS) {
    const keyName = key.value.trim()
    const newContainer: Record<string, unknown> = {}
    context.currentRecord[keyName] = newContainer
    newContainer[belowValue] = ""
    context.recordStack.push(context.currentRecord)
    context.keyStack.push(key)  // 親キーセルを積む（rowEnd/colEnd で範囲判定）
    context.currentRecord = newContainer
    context.smKey = below
    return [Sm.KEY_H, getNextCoord(below, 'KEY_H'), true]
  }

  // 値確定前に親からのはみ出し判定
  while (context.keyStack.length > 0) {
    const parentContainer = context.keyStack[context.keyStack.length - 1]

    // はみ出しをチェック
    if (below.col < parentContainer.col ||                                               // 左にはみ出し
        below.row < parentContainer.row ||                                               // 上にはみ出し
        (parentContainer.colEnd < below.col && parentContainer.rowEnd < below.rowEnd) || // 横の子のはみ出し
        (parentContainer.rowEnd < below.row && parentContainer.colEnd < below.colEnd)) { // 縦の子のはみ出し
      // はみ出ている → 親から独立
      context.currentRecord = context.recordStack.pop()!
      context.keyStack.pop()
    } else {
      // はみ出ていない → 親内におさまっている
      break
    }
  }

  // 値確定
  const keyName = key.value.trim()
  if (context.currentRecord[keyName] === undefined || context.currentRecord[keyName] === "") {
    context.currentRecord[keyName] = belowValue
  } else if (Array.isArray(context.currentRecord[keyName])) {
    (context.currentRecord[keyName] as unknown[]).push(belowValue)
  } else {
    const existing = context.currentRecord[keyName]
    context.currentRecord[keyName] = [existing, belowValue]
  }
  return [Sm.KEY_V, getNextCoord(below, 'KEY_V'), true]
}


/** V1 processExcelWithStateMachine は テストスクリプト (test_excel_statemachine.mjs) に移動済み */

// ─── spanCellsToJson 用共有ヘルパー ─────────────────────────────────────────

/** container の座標内にある子セルを返す（container 自身は除く） */
function _childCells(all: SpanCell[], cont: SpanCell): SpanCell[] {
  // 通常ケース: rowSpan > 1 → rowEnd で範囲を確定。col は左端のみ判定
  if (cont.rowEnd > cont.row) {
    return all.filter(c =>
      c !== cont &&
      c.row >= cont.row && c.rowEnd <= cont.rowEnd &&
      c.col >= cont.col
    )
  }
  // rowSpan=1 ケース: col 範囲内にセルが存在しない行（空行）が来るまで下方向にスキャン
  const candidates = all.filter(c =>
    c !== cont &&
    c.row > cont.row &&
    c.col >= cont.col
  )
  if (candidates.length === 0) return []
  const rowsWithCells = new Set(candidates.map(c => c.row))
  let limitRow = cont.row
  for (let r = cont.row + 1; rowsWithCells.has(r); r++) limitRow = r
  return candidates.filter(c => c.row <= limitRow)
}

/** key の直下（rowEnd+1 の行、col 範囲内）の最初のセルを返す */
function _belowCell(sorted: SpanCell[], key: SpanCell): SpanCell | undefined {
  return sorted.find(c =>
    c.row === key.rowEnd + 1 && c.col >= key.col && c.col <= key.colEnd
  )
}

/** spanCellsToJson 内のステートマシン状態 */
const enum Sm { START = 0, KEY_H = 1, KEY_V = 2, END = 3 }

/**
 * CONTAINER: 子セルをステートマシンで再帰スキャンし、1つのオブジェクトに結合して返す。
 * 子が単一セルのみの場合はその value を直接返す。
 */
// deno-lint-ignore no-explicit-any
function _scanContainer(cells: SpanCell[], deadline = 0): Record<string, any> | string {
  if (cells.length === 1) return cells[0].value.trim()
  const rows = spanCellsToJson(cells, deadline)
  // deno-lint-ignore no-explicit-any
  const merged: Record<string, any> = {}
  for (const r of rows) Object.assign(merged, r)
  if (Object.keys(merged).length === 0 && cells.length > 0) {
    return cells[0].value.trim()
  }
  return merged
}

/**
 * SpanCell 配列をステートマシンで走査し JSON 行配列に変換する。
 *
 * 状態遷移: START → (KEY_H or KEY_V) → ... → END/新行へ
 *
 * 入力: cells (SpanCell[])
 * 出力: Array<Record<string, any>> (各行ごとの record を push)
 */
/**
 * deadline: Date.now() 基準の締切ミリ秒（0 = 無制限）。
 * _scanContainer 経由の再帰が結合セルの多い経歴書で組合せ爆発し、457セルのシートで
 * 1回のパースに30分以上かかる実害があった（本番Edgeではワーカー強制終了= メールsilent drop）。
 * 締切超過時はそこまでの結果を返して打ち切る（jsonRowsはHF品質チェック用の補助データであり、
 * テキスト抽出・skillYears grid抽出は別経路なので主要機能は影響を受けない）。
 */
// deno-lint-ignore no-explicit-any
function spanCellsToJson(cells: SpanCell[], deadline = 0): Array<Record<string, any>> {
  if (cells.length === 0) return []
  if (deadline > 0 && Date.now() > deadline) return []

  const sorted = [...cells].sort((a, b) =>
    a.row !== b.row ? a.row - b.row : a.col - b.col
  )
  const byRow = new Map<number, SpanCell[]>()
  for (const c of sorted) {
    if (!byRow.has(c.row)) byRow.set(c.row, [])
    byRow.get(c.row)!.push(c)
  }
  const rowNums = [...byRow.keys()].sort((a, b) => a - b)

  // deno-lint-ignore no-explicit-any
  const results: Array<Record<string, any>> = []

  for (const rowNum of rowNums) {
    if (deadline > 0 && Date.now() > deadline) break
    const rowCells = byRow.get(rowNum) ?? []
    if (rowCells.filter(c => c.value.trim()).length === 0) continue

    // deno-lint-ignore no-explicit-any
    const record: Record<string, any> = {}
    let smI = 0
    let smKey: SpanCell | null = null
    let sm = Sm.START
    let inSkillDeepDive = false

    // START: 次のキー候補を読む
    const smStart = (): Sm => {
      if (smI >= rowCells.length) return Sm.END

      smKey = rowCells[smI]
      const kv = smKey.value.trim()

      // inSkillDeepDive: TAG_DICT に一致するが STRUCTURE_KEY_DICT に一致しない → スキル深掘り語
      inSkillDeepDive = TAG_DICT.test(kv) && !STRUCTURE_KEY_DICT.test(kv)

      // インラインKV: キー候補セルに ： を含む → 値確定
      const ci = smKey.value.indexOf('：')
      if (ci > 0) {
        record[smKey.value.slice(0, ci).trim()] = smKey.value.slice(ci + 1).trim()
        smI++
        return Sm.START
      }

      // 右セルがあれば KEY_H、なければ KEY_V
      return rowCells[smI + 1] ? Sm.KEY_H : Sm.KEY_V
    }

    // KEY_H: 右セルを確認して判定
    const smKeyH = (): Sm => {
      const key = smKey!
      const right = rowCells[smI + 1]

      // 兄弟判定（rowSpan == key.rowSpan かつ STRUCTURE_KEY_DICT or (inSkillDeepDive && TAG_DICT)）→ KEY_V
      if (_rs(right) === _rs(key)) {
        if (STRUCTURE_KEY_DICT.test(right.value.trim())) return Sm.KEY_V
        if (inSkillDeepDive && TAG_DICT.test(right.value.trim())) return Sm.KEY_V
      }

      // コンテナ判定（TAG_DICT かつ rowSpan < key.rowSpan）→ 子ステートマシン実行
      if (TAG_DICT.test(right.value.trim()) && _rs(right) < _rs(key)) {
        const ch = _childCells(sorted, right)
        record[key.value.trim()] = _scanContainer(ch, deadline)
        smI += 2
        return Sm.START
      }

      // 値判定（rowSpan == key.rowSpan）→ 値確定 + 右方向継続チェック
      if (_rs(right) === _rs(key)) {
        let kvValue = right.value.trim()
        smI += 2
        // KV_DONE: 右方向の値継続をチェック
        const keyRS = _rs(key)
        let prevColEnd = right.colEnd
        while (smI < rowCells.length) {
          const next = rowCells[smI]
          const nv = next.value.trim()
          if (_rs(next) !== keyRS) break
          if (TAG_DICT.test(nv) || STRUCTURE_KEY_DICT.test(nv)) break
          // ギャップ検出
          if (prevColEnd >= 0 && next.col > prevColEnd + 1) break
          kvValue += nv
          prevColEnd = next.colEnd
          smI++
        }
        record[key.value.trim()] = kvValue
        return Sm.START
      }

      // KEY_V へ（rowSpan に差がある・その他の場合）
      return Sm.KEY_V
    }

    // KEY_V: 下セルを確認して判定
    const smKeyV = (): Sm => {
      const key = smKey!
      const below = _belowCell(sorted, key)

      // 下にセルなし → 次キーへ
      if (!below) {
        smI++
        return Sm.START
      }

      // 兄弟判定（colSpan == key.colSpan かつ TAG_DICT）→ KEY_V で次キー候補へ
      if (_cs(below) === _cs(key) && TAG_DICT.test(below.value.trim())) {
        smI++
        return Sm.START
      }

      // コンテナ判定（TAG_DICT かつ colSpan < key.colSpan）→ 子ステートマシン実行
      if (TAG_DICT.test(below.value.trim()) && _cs(below) < _cs(key)) {
        const ch = _childCells(sorted, key)
        record[key.value.trim()] = _scanContainer(ch, deadline)
        smI++
        return Sm.START
      }

      // 値判定（colSpan == key.colSpan の非タグ or その他）→ 値確定 + 下方向継続チェック
      if (_cs(below) === _cs(key) || _cs(below) > _cs(key)) {
        let kvValue = below.value.trim()
        smI++
        // KEY_V 値継続: 下方向チェック
        const keyCS = _cs(key)
        let prevRowEnd = below.rowEnd
        while (smI < rowCells.length) {
          const next = rowCells[smI]
          const nv = next.value.trim()
          if (_cs(next) !== keyCS) break
          if (TAG_DICT.test(nv)) break
          // ギャップ検出（行の連続性）
          if (prevRowEnd >= 0 && next.row > prevRowEnd + 1) break
          kvValue += nv
          prevRowEnd = next.rowEnd
          smI++
        }
        record[key.value.trim()] = kvValue
        return Sm.START
      }

      // デフォルト（colSpan < key.colSpan かつ非タグ）→ 複数値配列（値の縦継続）
      let kvValues: string[] = []
      kvValues.push(below.value.trim())
      smI++
      const keyCS = _cs(key)
      let scanRow = below.rowEnd + 1
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const candidates = sorted.filter(c =>
          c.row === scanRow && c.col >= key.col && c.colEnd <= key.colEnd
        ).sort((a, b) => a.col - b.col)
        if (candidates.length === 0) break
        if (TAG_DICT.test(candidates[0].value.trim())) break
        let spanSum = 0
        const rowVals: string[] = []
        for (const c of candidates) {
          if (TAG_DICT.test(c.value.trim())) break
          rowVals.push(c.value.trim())
          spanSum += _cs(c)
        }
        if (rowVals.length > 0) kvValues.push(...rowVals)
        if (spanSum < keyCS) break
        scanRow = candidates[candidates.length - 1].rowEnd + 1
      }
      record[key.value.trim()] = kvValues.length === 1 ? kvValues[0] : kvValues
      return Sm.START
    }

    while (sm !== Sm.END) {
      if (deadline > 0 && Date.now() > deadline) break
      switch (sm) {
        case Sm.START:  sm = smStart(); break
        case Sm.KEY_H:  sm = smKeyH(); break
        case Sm.KEY_V:  sm = smKeyV(); break
        default:             sm = Sm.END
      }
    }

    if (Object.keys(record).length > 0) results.push(record)
  }

  // NOTE: ここでの console.log は禁止。_scanContainer 経由で再帰呼び出しされるため、
  // 結合セルの多い経歴書（実例: 315KBのOH.xlsx）では1パースあたり数百万回実行され、
  // ログ出力だけで1リクエスト145秒かかる実害があった。ログは呼び出し元（extractExcelAll）で出す
  return results
}

/** JSON 行配列（列名ベース）からスキル別経験月数を抽出 */
// rows の型は Record<string,string>[]（sync_extractors の変換制約により any[] 注釈）
// deno-lint-ignore no-explicit-any
function extractSkillYearsFromSheetJson(rows: any[]): Record<string, number> {
  if (rows.length === 0) return {}
  const headers = Object.keys(rows[0])

  // 全角スペースを除去して列名を正規化（「言　語」→「言語」「O　S」→「OS」）
  const normalizeHeader = (h: string): string => h.replace(/[\s　]+/g, '').trim()

  // 列名パターン
  const PERIOD_COL  = /^(期間|プロジェクト期間|PJ期間|参画期間|在籍期間|作業期間|開始.{0,4}終了)$/
  const START_COL   = /^(開始|開始年月|FROM|開始日)$/i
  const END_COL     = /^(終了|終了年月|TO|終了日)$/i
  const DURATION_COL = /^(期間\(月\)|月数|期間月数|経験月数|在籍月数|作業月数|Months?)$/i
  const SKILL_COL   = /使用言語|使用技術|技術スタック|技術(?!力|的)|言語(?!\s*能)|FW|フレームワーク|ミドル|ツール|DB(?!A)|OS(?!\s*名)|インフラ|skill/i

  const periodCol   = headers.find(h => PERIOD_COL.test(normalizeHeader(h)))
  const startCol    = headers.find(h => START_COL.test(normalizeHeader(h)))
  const endCol      = headers.find(h => END_COL.test(normalizeHeader(h)))
  const durationCol = headers.find(h => DURATION_COL.test(normalizeHeader(h)))
  const skillCols   = headers.filter(h => SKILL_COL.test(normalizeHeader(h)))
  // 「期間」列が純整数値（月数）を持つかチェック（H.I 型: 「期間: 22」「期間: 6」等）。
  // ただし gridToJsonRows はヘッダー行に空セルがあると該当列を丸ごと落とすため、
  // 「期間」の隣に無題の日付列（開始/終了serial）がある表では、本来は行番号でしかない
  // 1,2,3…が「期間」列の値として残ってしまう。この行番号を月数と誤読すると、
  // 本当の日付が失われた上に桁違いに小さい月数を「確定値」として作ってしまい、
  // 件数（スキル数）で選ぶ勝者選択に間違って勝ってしまう実害があった（I.Sさん: Java 288→28ヶ月）。
  // 行順に厳密に 1,2,3,…,N と並ぶ（＝行番号そのもの）場合は月数として信頼しない
  const rawPeriodColName = headers.find(h => normalizeHeader(h) === '期間')
  // 1案件が複数行（データ行＋補足行）に渡る表では、値が入るのはデータ行だけで
  // 間に空文字の行を挟む（1, "", "", 2, "", "", 3, ...）。空文字は除外してから連番判定する
  const rawPeriodIntsAll = rawPeriodColName ? rows.map(r => {
    const v = String(r[rawPeriodColName] ?? '').trim()
    const n = parseInt(v, 10)
    return !isNaN(n) && n > 0 && n <= 600 && String(n) === v ? n : null
  }) : []
  // 「1から始まり、隣接値の差が0(マージセル展開による重複行)か1」なら行番号列とみなす。
  // 厳密な n===idx+1 判定だと、マージセルの重複展開（1,2,3,…,13,13,14,15）で外れてしまう
  const rawPeriodIntsNonNull = rawPeriodIntsAll.filter((n): n is number => n !== null)
  const looksLikeRowIndex = rawPeriodIntsNonNull.length >= 3
    && rawPeriodIntsNonNull[0] === 1
    && rawPeriodIntsNonNull.every((n, idx) => idx === 0 || (n - rawPeriodIntsNonNull[idx - 1] === 0 || n - rawPeriodIntsNonNull[idx - 1] === 1))
  const rawPeriodIsIntMonths = !looksLikeRowIndex && rawPeriodIntsAll.some(n => n !== null)

  if (skillCols.length === 0) return {}

  const skillMonths: Record<string, number> = {}
  const projectPeriods: Array<{ startYM: number; endYM: number }> = []
  const nowYM = new Date().getFullYear() * 12 + new Date().getMonth() + 1

  const parseYM = (s: string): number | null => {
    const m = s.match(/(\d{2,4})[\/\-年.](\d{1,2})/)
    if (m) {
      let year = parseInt(m[1])
      if (year < 100) year = year < 50 ? 2000 + year : 1900 + year
      if (year >= 1970 && year <= 2100) return year * 12 + parseInt(m[2])
    }
    // US 日付形式 M/D/YY or M/D/YYYY
    const usm = s.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/)
    if (usm) {
      const month = parseInt(usm[1])
      let year = parseInt(usm[3])
      if (year < 100) year = year < 50 ? 2000 + year : 1900 + year
      if (month >= 1 && month <= 12 && year >= 1970 && year <= 2100) return year * 12 + month
    }
    return null
  }
  const resolveEndYM = (s: string): number | null => {
    if (/現在|今|present|継続|在籍中/i.test(s)) return nowYM
    return parseYM(s)
  }

  for (const row of rows) {
    let months: number | null = null
    let startYM: number | null = null
    let endYM: number | null = null

    // 優先1: 月数列（「作業月数」「月数」等の明示的な月数列）
    if (durationCol) months = parseDurationToMonths(row[durationCol] ?? '')
    // 優先1b: 「期間」列が純整数月数の場合
    if (!months && rawPeriodIsIntMonths && rawPeriodColName) {
      const v = String(row[rawPeriodColName] ?? '').trim()
      const n = parseInt(v, 10)
      if (!isNaN(n) && n > 0 && n <= 600 && String(n) === v) months = n
    }

    // 優先2: 期間列（"2020/04〜2023/03" 形式。「2026年2月〜2026年7月」「2026年2月1日〜
    // 2026年7月31日」のように開始側の年月（＋日）直後に「月」「日」が付く自然な表記
    // （区切り記号の前）にも対応する）
    if (!months && periodCol && row[periodCol]) {
      const ptext = row[periodCol]
      const m = ptext.match(/(\d{4}[\/年]\d{1,2})月?(?:\d{1,2}日)?\s*[〜～\-〜]\s*(\S+)/)
      if (m) {
        startYM = parseYM(m[1])
        endYM   = resolveEndYM(m[2])
        if (startYM && endYM) months = endYM - startYM + 1
      } else {
        months = parseDurationToMonths(ptext)
      }
    }

    // 優先3: 開始列 + 終了列
    if (!months && startCol && endCol && row[startCol] && row[endCol]) {
      startYM = parseYM(row[startCol])
      endYM   = resolveEndYM(row[endCol])
      if (startYM && endYM) months = endYM - startYM + 1
    }

    if (!months || months <= 0 || months > 600) continue
    if (startYM && endYM) projectPeriods.push({ startYM, endYM })

    // スキル抽出
    for (const col of skillCols) {
      const val = row[col] ?? ''
      const JSON_SKILL_BLOCKLIST = /^(自己PR|PR|備考|補足|資格|氏名|年齢|性別|国籍|住所|学歴|経歴|担当|役割|役職|ポジション|立場|評価|合計|スコア|レベル|プロジェクト名|企業名|規模|人数|期間|開始|終了|弊社社員|自社社員|社員|派遣|契約|フリー|なし|特になし|未経験|なし$)$/
      const skills = val.split(/[\n\r、，,\/・]+/).map(s => s.trim()).filter(s => s && s !== '-' && s !== '－' && s.length >= 2 && !/^\d+$/.test(s) && !JSON_SKILL_BLOCKLIST.test(s))
      for (const skill of skills) {
        skillMonths[skill] = (skillMonths[skill] ?? 0) + months
      }
    }
  }

  if (Object.keys(skillMonths).length === 0) return {}

  // _totalProjectMonths / _dateSpanMonths
  if (projectPeriods.length > 0) {
    skillMonths['_totalProjectMonths'] = projectPeriods.reduce((s, p) => s + (p.endYM - p.startYM + 1), 0)
    const allStarts = projectPeriods.map(p => p.startYM)
    const allEnds   = projectPeriods.map(p => p.endYM)
    const span = Math.max(...allEnds) - Math.min(...allStarts) + 1
    if (span > 0) skillMonths['_dateSpanMonths'] = span
  }
  return skillMonths
}

/**
 * skillYears 抽出結果から非スキルエントリを除去するフィルター。
 * 以下のようなエントリを除外する:
 *   - セクションヘッダーラベル（言語/FW, OS／MW, クラウド, ライブラリ 等）
 *   - 単価・金額表現（105万, 80万円 等）
 *   - 業務・工程語（概要, 今年度, 業務経験年数 等）
 *   - 過剰に長いキー（30文字超）
 * 内部メタキー（_ プレフィックス）はそのまま保持。
 */
/**
 * スキル別経験月数を「その人の職歴の長さ」で頭打ちにする。
 *
 * スキルの経験年数が本人の経験年数を超えることは原理的にありえない。
 * それでも実際に起きる（2026-08-13 実害: 25歳・経験2年10ヶ月の人材で
 * PHP 16.3年 / Linux 16年 と表示された）。営業が画面で見て一目で嘘と分かる値が
 * 1件でも出ると数字全体が信用されなくなるので、抽出経路がどれであっても
 * 保存直前にここを通す。
 *
 * 上限の作り方:
 *   ・経験年数が分かっていれば「経験年数 + 1年」。**年齢基準より優先する**。
 *     画面には「経験2年」と並べて出るので、緩い方（年齢-18=7年）に倒すと
 *     「経験2年 / PHP 7年」となって矛盾が残り、直したことにならない
 *   ・経験年数が無いときだけ年齢から「年齢 - 18歳」
 *   ・どちらも無ければ従来どおり無制限（filterSkillYears の40年上限だけ効く）
 * 超えた値は捨てずに上限へ丸める。スキル自体はあるので落とすと情報が減る。
 */
function capSkillYearsByCareer(
  sy: Record<string, number>,
  opts: { experienceYears?: number | null; age?: number | null },
): Record<string, number> {
  let cap: number | null = null
  if (typeof opts.experienceYears === 'number' && opts.experienceYears > 0) {
    cap = (opts.experienceYears + 1) * 12
  } else if (typeof opts.age === 'number' && opts.age >= 20) {
    cap = (opts.age - 18) * 12
  }
  if (cap === null) return sy
  const out: Record<string, number> = {}
  let capped = 0
  for (const [k, v] of Object.entries(sy)) {
    // 内部キー（_totalProjectMonths 等）は経験年数推定の材料なので触らない
    if (k.startsWith('_')) { out[k] = v; continue }
    if (typeof v === 'number' && v > cap) { out[k] = cap; capped++ } else { out[k] = v }
  }
  if (capped > 0) {
    console.log(`[skillYears-cap] ${capped}件を上限${cap}ヶ月(${(cap / 12).toFixed(1)}年)に丸めた（経験${opts.experienceYears ?? '—'}年・年齢${opts.age ?? '—'}）`)
  }
  return out
}

function filterSkillYears(sy: Record<string, number>): Record<string, number> {
  // スキル名として不適切なヘッダーラベル・金額・業務語をフィルター
  // 例: 「言語／FW」「OS／MW」「概要」「105万」等
  const NON_SKILL_RE = /^(?:言語[/／・]?(?:FW|ツール|DB|技術|OS)?|OS[/／・]?M?W?|DB[/／・]?(?:DC|OS|MW)?|FW(?:[/／・]ツール)?|ライブラリ|クラウド(?:[/／・]NW)?|ツール(?:[/／・]技術)?|MW(?:[/／・]DB)?|NW(?:[/／・]クラウド)?|概要|今年度|業務経験(?:年数)?|業種|工程|フェーズ|役割|開発規模|使用言語|使用技術|技術スタック|開発環境|言語[・]FW|言語[/]技術|技術[/]環境)$/
  const MONEY_RE = /\d+万(?:円)?|円$/
  // 個人情報・履歴ラベルをスキル名として誤抽出しないためのブロックリスト
  const PERSONAL_INFO_RE = /^(学歴|最終学歴|氏名|ふりがな|フリガナ|生年月日|年齢|性別|住所|国籍|最寄[駅]?|電話|メール|資格|自己PR|PR|所属|経験年数|合計|総計|計|小計|期間合計|担当工程|在籍期間|参画期間|携わ)$/
  // 勤務形態・出社条件の語（名簿・条件欄から混入。「フルリモート=38年」「常駐可=27年」の実害）。
  // 「リモートデスクトップ」等の実スキルを守るため、リモートは末尾一致/併用形のみ
  const WORK_STYLE_RE = /リモート(?!デスクトップ)|常駐|出社|通勤|^在宅|応相談|^\d{2,3}-\d{2,3}$|以内$|以上$|時間まで$/
  // 勤務先の会社名・組織名（職歴欄から混入。「株式会社クロノス=31年」の実害）
  const COMPANY_NAME_RE = /株式会社|有限会社|合同会社|合資会社|事務所$|法人|財団|協会$|組合$|センター$|銀行$|信用金庫$/
  // 業務経歴テーブルの「工程」列見出し（要件定義/基本設計/...）・期間セクションのラベルは
  // スキル名ではなく、Excel添付テキストからの本文パターン誤マッチで拾われることがある
  const PHASE_LABEL_RE = /^(要件|定義|要件定義|基本設計|詳細設計|外部設計|内部設計|製造|コーディング|単体試験|結合試験|総合試験|受入試験|運用保守|期間|稼働月数|担当範囲|体制|担当|作業内容|業務内容|担当業務|経験技術|作業概要|能力指標|能力判断|得意技術・?分野|得意分野|チーム|人数|全体|規模|開始時期|終了時期|開始|終了|プロジェクト名|チーム人数|ポジション|管理・教育|開発手法)$/
  // 日付・期間範囲がキーになっている場合を除外（例: "2022/2～2022/9", "2019年〜現在"）
  const DATE_RANGE_RE = /\d{4}[\/年]\d{1,2}/
  // キー自体が「8ヶ月」「0年8カ月」等の期間表記そのものになっている自己参照的な誤マッチを除外
  // （K.F実害: 視覚エンジンが期間セル「0年8カ月」をスキルキーとして返した）
  const SELF_DURATION_RE = /^(?:\d+\s*[年ヶかカヵ]?[月]?|\d+\s*年\s*\d+\s*[ヶかカヵ]?月)$/
  // Excelの壊れた数式参照（削除されたセル・シートを指す数式が残っている場合）はスキル名として無効
  const FORMULA_ERROR_RE = /^#(?:REF!|VALUE!|NAME\?|DIV\/0!|N\/A|NULL!|NUM!)$/
  // 「【言語】」「【DB】」「【FW】」等、隅付き括弧で囲まれたセクション見出しはスキル名として無効
  // （経歴書の「担当業務」自由記述欄によくある環境見出しパターン）
  const BRACKET_HEADER_RE = /^【[^】]{1,10}】$/
  const result: Record<string, number> = {}
  // ── キー正規化パス（TMK実害: grid抽出の結合セル・ラベル残りが混入）──
  //   ①「フレームワーク : Flask」等のセクションラベル前置きはスキル名部分だけ残す
  //   ②「Perl    Ksh」等の連続スペースは別スキルの結合セル → 分割して各々に同月数
  const SECTION_LABEL_COLON_RE = /^(?:言語|フレームワーク|FW|ツール|DB|OS|環境|開発環境|ミドル(?:ウェア)?|クラウド|インフラ|その他|技術|サーバー?)[　 ]*[：:][　 ]*(.+)$/
  const entries: Array<[string, number]> = []
  for (const [kRaw0, v0] of Object.entries(sy)) {
    if (kRaw0.startsWith('_')) { entries.push([kRaw0, v0]); continue }
    const labelM = kRaw0.match(SECTION_LABEL_COLON_RE)
    const base = labelM && labelM[1].trim() ? labelM[1].trim() : kRaw0
    for (const part of base.split(/[　 ]{2,}/)) {
      const p = part.trim()
      if (p) entries.push([p, v0])
    }
  }
  for (const [kRaw, v] of entries) {
    if (kRaw.startsWith('_')) { result[kRaw] = v; continue }
    // 「経験年数」「IT経験年数」「総経験年数」等の総経験ラベルキーはスキルではない
    // （prod実データで15件確認。剥がすと「IT」「総」等の無意味な残骸になるため丸ごと落とす）
    if (/^(?:IT|ＩＴ|業界|総|通算|開発|実務|業務)?経験年数[：:]?$/.test(kRaw.replace(/[　 ]/g, ''))) continue
    // 「QAエンジニア　経験年数」のように見出し語が末尾に連結された複合キーは
    // スキル名部分だけ残す（Excelセル「<職種> 経験年数」＋期間セルの組で発生する実害）。
    // 剥がして空になるキー（「経験年数」単独等）は元のまま後段の PERSONAL_INFO_RE で落とす
    const k = kRaw.replace(/[　 ]*(?:の)?(?:業務|実務)?経験年数[　 ]*$/, '').trim() || kRaw
    // 単一スキルの経験月数が40年(480ヶ月)を超えるのは非現実的。
    // 「工程」列見出しや期間セルの取り違えでブロック内の全ラベルに同じ
    // 巨大な月数が誤って割り当てられるケース（SQL:518ヶ月＝43年等）を弾く
    if (v > 480) continue
    if (k.length > 30) continue
    // 純粋な数字（行番号・案件番号等）はスキルとして無効。全角・混在数字
    // （「１０」「20１2」= Windows 10/2012 の断片）も半角化して判定する
    const kHalf = k.trim().replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30))
    if (/^\d+$/.test(kHalf)) continue
    // 数字始まりの短い英字サフィックス（「9i」「11g」= Oracleバージョン断片）も無効
    if (/^\d+[A-Za-z]{1,2}$/.test(kHalf)) continue
    const kNoSpace = k.replace(/[　 ]/g, '')
    if (NON_SKILL_RE.test(kNoSpace)) continue
    if (MONEY_RE.test(k)) continue
    if (PERSONAL_INFO_RE.test(kNoSpace)) continue
    if (PHASE_LABEL_RE.test(kNoSpace)) continue
    if (WORK_STYLE_RE.test(kNoSpace)) continue
    if (COMPANY_NAME_RE.test(kNoSpace)) continue
    // 「期間：」「能力指標　：」等のラベル残骸（末尾コロン）はスキル名ではない
    if (/[：:]\s*$/.test(kNoSpace)) continue
    // 半角カナのみ（ﾌﾘｶﾞﾅ等のフォームラベル）
    if (/^[ｦ-ﾟ]+$/.test(kNoSpace)) continue
    // 読点・句点を含む＝文章の断片（「運用・保守から参画し、…」等）
    if (/[、。]/.test(k)) continue
    // 読点で分割された後の文章断片: 助詞・接続で終わる／指示語で始まる
    // （「運用・保守から参画し」「その後移行」等。実スキル名はこの形にならない）
    if (/(し|して|した|する|から|まで|など)$/.test(kNoSpace)) continue
    if (/^(その|この|当該|同上)/.test(kNoSpace)) continue
    // ＜見出し＞形式のセクションラベル
    if (/^[＜<]|[＞>]$/.test(kNoSpace)) continue
    // 先頭が助詞の短いキー（「の名称」等、表のラベルが欠けた残骸）。
    // 「でんさいネット」等の実在語を守るため4文字以下に限定
    if (kNoSpace.length <= 4 && /^[のがをにへとで]/.test(kNoSpace)) continue
    if (SELF_DURATION_RE.test(k.trim())) continue
    if (DATE_RANGE_RE.test(k)) continue
    if (FORMULA_ERROR_RE.test(k.trim())) continue
    if (BRACKET_HEADER_RE.test(k.trim())) continue
    // 括弧の対応が崩れている断片（自由記述の途中で改行/スペース分割された残骸。
    // 例: "(Big" "Sur)" "(CentOS"）はスキル名として無効
    const openParens = (k.match(/[（(]/g) ?? []).length
    const closeParens = (k.match(/[）)]/g) ?? []).length
    if (openParens !== closeParens) continue
    // 見出し語剥がしで既存キーと衝突した場合は最大値を採用
    result[k] = Math.max(result[k] ?? 0, v)
  }
  return result
}

/**
 * 「名称」セルに複数のスキルが詰め込まれた文字列を、個々のスキルに割る（2026-09-23）。
 *
 *   'Java（Spring、SpringBoot、MyBatis）、PHP（CodeIgniter、WordPress 等）'
 *     → Java / Spring / SpringBoot / MyBatis / PHP / CodeIgniter / WordPress
 *
 * 括弧の中は「その技術の内訳」なので、親と同じ年数を与えてよい。
 * 括弧の外だけで区切ると `AWS（VPC、EC2…）` が1つの巨大なスキル名になる。
 */
function splitSkillNameCell(cell: string): string[] {
  const out: string[] = []
  const push = (s: string) => {
    const t = s.replace(/\s*(等|など|ほか|その他)\s*$/, '').replace(/^[・･\-—\s]+/, '').trim()
    // 1文字・長すぎ・数字だけ・説明文（読点が残る＝区切れていない）は名前ではない
    if (!t || t.length < 2 || t.length > 40) return
    if (/^[0-9０-９.\s]+$/.test(t)) return
    if (/[。]/.test(t)) return
    out.push(t)
  }
  // 括弧の外側だけで区切る。深さを数えるので入れ子でも壊れない
  let depth = 0
  let buf = ''
  const flushTop = () => {
    const seg = buf.trim()
    buf = ''
    if (!seg) return
    // 「親（子、子、子）」を親と子に分ける
    const m = seg.match(/^([^（(]+)[（(](.+)[）)]\s*$/)
    if (m) {
      push(m[1])
      for (const child of m[2].split(/[、,，/／・]/)) push(child)
    } else {
      push(seg)
    }
  }
  for (const ch of cell) {
    if (ch === '（' || ch === '(') { depth++; buf += ch; continue }
    if (ch === '）' || ch === ')') { depth = Math.max(0, depth - 1); buf += ch; continue }
    if (depth === 0 && /[、,，/／\n]/.test(ch)) { flushTop(); continue }
    buf += ch
  }
  flushTop()
  return [...new Set(out)]
}

/**
 * 保有スキル詳細テーブル型のスキル年数を取る（2026-09-23 追加・方式8）。
 *
 * 想定する形（実物: 株式会社Tech Lab の KY スキルシート）:
 *   カテゴリ | 名称                                  | 経験年数 | レベル
 *   言語・FW | Python（業務自動化、API連携…）         | 2年以上  | ○
 *   言語・FW | Java（Spring、MyBatis）、PHP（…）      | 3年以上  | ○
 *
 * 既存方式が取れなかった理由:
 *   方式1（列名ベース）は「経験年数」列を見るが **1セルに複数スキル** を想定していない。
 *   方式3（テキスト）は「スキル名 N年」の並びを見るが、ここは年数が別セルにある。
 *
 * 誤爆を避けるため、**見出し行に「名称（またはスキル/技術）」と「経験年数」が
 * 揃っているときだけ**動く。職務経歴の「環境」行などは見出しが無いので掛からない。
 */
function extractSkillYearsFromNamedTable(grid: string[][]): Record<string, number> {
  const out: Record<string, number> = {}
  const NAME_H = /^(名\s*称|スキル(名|名称)?|技術(名|要素)?|言語・?FW|ツール名)$/
  const YEAR_H = /(経験年数|経験月数|年\s*数|経験期間)/
  for (let h = 0; h < grid.length; h++) {
    const head = grid[h] ?? []
    const nameCol = head.findIndex((c) => NAME_H.test((c ?? '').trim()))
    const yearCol = head.findIndex((c) => YEAR_H.test((c ?? '').trim()))
    if (nameCol < 0 || yearCol < 0 || nameCol === yearCol) continue
    let gap = 0
    for (let r = h + 1; r < grid.length && gap < 4; r++) {
      const row = grid[r] ?? []
      const nameCell = (row[nameCol] ?? '').trim()
      const yearCell = (row[yearCol] ?? '').trim()
      if (!nameCell || !yearCell) { gap++; continue }
      // 「2年以上」「3年」「6ヶ月」「1年6ヶ月」。全角数字も受ける
      const months = parseDurationToMonths(yearCell)
      if (!months || months <= 0 || months > 600) { gap++; continue }
      gap = 0
      for (const skill of splitSkillNameCell(nameCell)) {
        // 同じスキルが複数行に出たら長い方を採る
        out[skill] = Math.max(out[skill] ?? 0, months)
      }
    }
    if (Object.keys(out).length > 0) break   // 最初に見つかった表だけを使う
  }
  return out
}

/**
 * グリッド（2D 配列）からスキル別経験月数を統合抽出する。
 * Word・Excel 両形式に対応。3方式を試して最も取れた方を採用。
 *   方式1: 列名ベース（Excel スキル一覧型: 「経験年数」「使用言語」列を探す）
 *   方式2: 2D配列ベース（列名が読み取れない場合のフォールバック）
 *   方式3: テキストパターンベース（Word 型: 「スキル名 X年」パターン）
 *
 * @param grid  parseHtmlTableToGrid の出力
 * @param extraTexts Word の段落テキスト等、グリッド外のテキスト（省略可）
 */
function extractSkillYearsUnified(grid: string[][], extraTexts: string[] = []): Record<string, number> {
  // 方式1: 列名ベース
  const jsonRows = gridToJsonRows(grid)
  const sy1 = extractSkillYearsFromSheetJson(jsonRows)

  // 方式2: 2D配列ベース
  const sy2 = extractSkillYearsFromSheetData(grid)

  // 方式3: テキストパターンベース（「スキル名 X年」）
  const sy3: Record<string, number> = {}
  for (const text of [...grid.flat(), ...extraTexts]) {
    for (const seg of text.split(/[,、，\n]/)) {
      const m = seg.trim().match(/^(.+?)\s+(\d+(?:\.\d+)?)年(?:[^\d]|$)/)
      if (!m) continue
      let skill = m[1].trim()
      const colonIdx = Math.max(skill.lastIndexOf(':'), skill.lastIndexOf('：'))
      if (colonIdx >= 0) skill = skill.slice(colonIdx + 1).trim()
      const years = parseFloat(m[2])
      if (skill && years > 0 && years <= 50 && !/^\d/.test(skill)) {
        sy3[skill] = Math.round(years * 12)
      }
    }
  }

  // 方式4: Word 職務経歴書型（YYYY年MM月~約N年間 + [OS]/[言語]/[DB] パターン）
  const sy4: Record<string, number> = {}
  {
    let curMonths = 0
    const parseWordPeriod = (line: string): number => {
      // 約N年Mか月 / 約N年Mヶ月間 / 約N年間
      const m1 = line.match(/約(\d+)年(?:(\d+)[ヵヶか]ヶ?月)?間?/)
      if (m1) return parseInt(m1[1]) * 12 + parseInt(m1[2] || '0')
      if (/約半年/.test(line)) return 6
      // 約N年Mか月（間なし）
      const m2 = line.match(/約(\d+)年(\d+)か月/)
      if (m2) return parseInt(m2[1]) * 12 + parseInt(m2[2])
      // YYYY年MM月~YYYY年MM月
      const m3 = line.match(/(\d{4})年(\d{1,2})月[〜~～\-]+(\d{4})年(\d{1,2})月/)
      if (m3) {
        const sYM = parseInt(m3[1]) * 12 + parseInt(m3[2])
        const eYM = parseInt(m3[3]) * 12 + parseInt(m3[4])
        return Math.max(0, eYM - sYM + 1)
      }
      // YYYY年MM月~現在
      const m4 = line.match(/(\d{4})年(\d{1,2})月[〜~～\-]+現在/)
      if (m4) {
        const sYM = parseInt(m4[1]) * 12 + parseInt(m4[2])
        const nowYM = new Date().getFullYear() * 12 + new Date().getMonth() + 1
        return Math.max(0, nowYM - sYM + 1)
      }
      return 0
    }
    const SKIP_RE = /^(なし|[-－ー]|特記|注|備考)\s*[：:]?$/
    const TECH_LBL_RE = /^(OS|DB|言語|ミドルウェア|その他|ツール|クラウド|フレームワーク|FW|MW|サーバ)/i
    const extractFromSkillLine = (line: string) => {
      const markerRE = /[\[【]([^\]】]{1,20})[\]】]\s*([^\[【]*)/g
      let mm: RegExpExecArray | null
      while ((mm = markerRE.exec(line)) !== null) {
        const label = mm[1].trim()
        const content = mm[2].replace(/全\d+名.*$/, '').trim()
        if (!TECH_LBL_RE.test(label)) continue
        for (const raw of content.split(/[,、，]+/).map(s => s.trim())) {
          const skill = raw.trim()
          if (!skill || skill.length < 2 || SKIP_RE.test(skill)) continue
          if (/^(特記|注|備考)\s*[：:]/.test(skill)) continue
          if (/^\d+$/.test(skill)) continue // 純粋な数字はOSバージョンなので除外
          sy4[skill] = (sy4[skill] ?? 0) + curMonths
        }
      }
    }
    for (const para of extraTexts) {
      const months = parseWordPeriod(para)
      if (months > 0) { curMonths = months; continue }
      if (curMonths > 0 && (para.includes('[') || para.includes('【'))) {
        extractFromSkillLine(para)
      }
    }
  }

  // 方式5: キャリアシート型（「スキル名 [N] 年 [M] ヶ月」が1行に複数並ぶ形式）
  // 例: "Win 28 年 2 ヶ月 Java 16 年 4 ヶ月 Oracle 16 年 2 ヶ月"（各トークンが別セル）
  const sy5: Record<string, number> = {}
  {
    // ヘッダー行に「OS」「経験年数」「言語」が並ぶキャリアシートのみ対象
    const isCareerSheet = grid.slice(0, 30).some(row => {
      const joined = row.join('\t')
      return /OS.*経験年数.*言語|経験年数.*言語.*経験年数|技術.*経験.*OS.*言語/i.test(joined)
    })
    if (isCareerSheet) {
      // 業務スキル・業種名は除外（技術スキルのみ抽出）
      const BIZ_SKILL_RE = /^(金融|流通|公共|官公庁|人事|給与|医療|保険|製造|販売|管理|保守|業務|マイグレ|マイグレーション|小売|通信|社会保険|不動産|電力|自治体)/
      for (const row of grid) {
        // 連続トークンとして「[スキル名] [N] 年 [M?] ヶ月」を全検索
        // 年・月が別セルで存在するため、行全体をスペース結合してスキャン
        const line = row.join(' ')
        const re = /([^\s\d年ヶ月][^\s]{0,19})\s+(\d+)\s+年(?:\s+(\d+)\s+ヶ月|\s+ヶ月)?/g
        let mm: RegExpExecArray | null
        while ((mm = re.exec(line)) !== null) {
          const skill = mm[1].trim()
          const years = parseInt(mm[2])
          const months = parseInt(mm[3] ?? '0')
          const totalMonths = years * 12 + months
          if (!skill || years <= 0 || years > 50) continue
          if (/^\d/.test(skill) || BIZ_SKILL_RE.test(skill)) continue
          sy5[skill] = Math.max(sy5[skill] ?? 0, totalMonths)
        }
      }
    }
  }

  // 方式6: 能力評価型（◎/○/△/☆形式のスキルシート）
  // 例: "VBA ... 〇" → 12ヶ月（実務経験1年以上）、"事務 ... ◎" → 36ヶ月（3年以上）
  const sy6: Record<string, number> = {}
  {
    const RATING_MARKS: Record<string, number> = { '◎': 36, '○': 12, '〇': 12, '△': 6, '▲': 6 }
    const RATING_RE = /^[◎○〇△▲]$/
    // ヘッダー行に「能力」が3回以上ある行 = 能力評価型スキルシート
    const isRatingSheet = grid.some(row => row.filter(c => c === '能力').length >= 3)
    if (isRatingSheet) {
      const SKIP_CELLS = new Set(['能力', 'スキル', 'その他', '業務', '環境', '言語', 'ライブラリ', 'アピールポイント', '経歴', '資格', 'OS', 'DB', 'フリガナ', '氏名', '最寄駅', '最終学歴'])
      for (const row of grid) {
        for (let i = 0; i < row.length - 1; i++) {
          const cell = row[i].trim()
          if (!cell || RATING_RE.test(cell)) continue
          if (cell.length > 25) continue
          if (SKIP_CELLS.has(cell)) continue
          if (/^[【≪\d（(]/.test(cell)) continue
          // 後続セルにレーティングがある（途中は空白セルのみ）
          for (let j = i + 1; j <= Math.min(i + 14, row.length - 1); j++) {
            const nc = row[j].trim()
            if (!nc) continue
            if (RATING_RE.test(nc)) {
              const months = RATING_MARKS[nc]
              if (months) sy6[cell] = Math.max(sy6[cell] ?? 0, months)
              break
            } else {
              break // 空白以外の非レーティングセル → 別ペアの開始
            }
          }
        }
      }
    }
  }

  // 方式7: 文章行の期間×技術語（narrative Word: 「2007年6月〜2009年7月（…）…Javaで開発」）。
  // 期間範囲を含む行が3行以上あるときだけ発動（誤爆防止）。技術語はASCII連続列、期間は行内の範囲
  const sy7: Record<string, number> = {}
  {
    const RANGE7 = /((?:19|20)\d{2}\s*年\s*\d{1,2}\s*月|(?:19|20)\d{2}[\/.]\d{1,2})\s*[〜～~\-－]\s*(現在|継続中?|(?:19|20)\d{2}\s*年\s*\d{1,2}\s*月|(?:19|20)\d{2}[\/.]\d{1,2})/
    const ROLE7 = /^(PM|PL|PG|SE|PO|PMO|QA|TL|IT|OA|AI|IoT|FX|EC|BtoB|BtoC|SNS|No|OK|NG|ERP)$/i
    const nowY7 = new Date().getFullYear() * 12 + (new Date().getMonth() + 1)
    const iv7: Record<string, number[][]> = {}
    let rangeLines = 0
    for (const line of [...grid.flat(), ...extraTexts]) {
      const s = String(line)
      if (s.length < 12 || s.length > 2000) continue
      const mm = s.match(RANGE7)
      if (!mm) continue
      const a = parseYMParts(mm[1])
      const z = /現在|継続/.test(mm[2]) ? { year: Math.floor((nowY7 - 1) / 12), month: ((nowY7 - 1) % 12) + 1 } : parseYMParts(mm[2])
      if (!a || !z) continue
      const aa = a.year * 12 + a.month
      const zz = z.year * 12 + z.month
      if (zz < aa || zz - aa > 600) continue
      rangeLines++
      for (const mt of s.matchAll(/[A-Za-z][A-Za-z0-9+.#-]{1,24}/g)) {
        if (ROLE7.test(mt[0])) continue
        if (!iv7[mt[0]]) iv7[mt[0]] = []
        iv7[mt[0]].push([aa, zz])
      }
    }
    if (rangeLines >= 3) {
      for (const k of Object.keys(iv7)) sy7[k] = unionIntervalMonths(iv7[k])
    }
  }

  // 方式8: 保有スキル詳細テーブル型（2026-09-23）。
  //
  //   カテゴリ | 名称                                   | 経験年数 | レベル
  //   言語・FW | Python（業務自動化、API連携…）          | 2年以上  | ○
  //   言語・FW | Java（Spring、SpringBoot…）、PHP（…）   | 3年以上  | ○
  //   クラウド | AWS（VPC、EC2、RDS、S3、Lambda 等）     | 2年以上  | ○
  //
  // 実害（ユーザー報告・株式会社Tech Lab KY・2026-09-23）:
  //   この表がそのまま載っているのに1件も取れず、代わりに職務経歴の行ラベル
  //   「環境」をスキル名と誤認して `{"環境":30}` だけが入っていた。
  //
  // 既存方式が効かない理由:
  //   方式1(列名)は「経験年数」列を見るが、**1セルに複数スキルが入る**形を想定していない。
  //   方式3(テキスト)は「スキル名 N年」の並びを見るが、ここは年数が別セルにある。
  const sy8 = extractSkillYearsFromNamedTable(grid)

  // 勝者選択（2026-07-20変更）: 「件数の多い方式」→「フィルタ後の品質スコアが最高の方式」。
  // 旧実装は (a)ゴミを多く出す方式が正確な方式に勝てる (b)方式2だけフィルタ後件数・他はフィルタ前
  // という不公平があった。全方式をフィルタしてから skill_master 照合の重み付きスコアで比較する
  // 起動時プリフェッチ済みキャッシュ（null時はスコア=件数に退化）。
  // typeof 判定は sync_extractors で切り出したローカルテスト実行時（モジュール変数なし）への配慮
  const masterSet = typeof _skillNameSet === 'undefined' ? null : _skillNameSet
  const candidates: Array<{ sy: Record<string, number>; method: string }> = [
    { sy: sy8, method: 'named-table' },
    { sy: sy1, method: 'column' },
    { sy: sy2, method: 'array' },
    { sy: sy5, method: 'career-sheet' },
    { sy: sy6, method: 'rating' },
    { sy: sy4, method: 'word-narrative' },
    { sy: sy7, method: 'narrative-range' },
    { sy: sy3, method: 'text' },
  ]
  let best: Record<string, number> = {}
  let bestMethod = 'none'
  let bestScore = 0
  for (const c of candidates) {
    const filtered = filterSkillYears(c.sy)
    const score = scoreSkillQuality(filtered, masterSet)
    // 同点は先勝ち（配列順=従来の優先順位を維持）
    if (score > bestScore) { best = filtered; bestMethod = c.method; bestScore = score }
  }

  if (bestMethod !== 'none') {
    const count = Object.keys(best).filter(k => !k.startsWith('_')).length
    console.log(`[skillYears-unified] method=${bestMethod} count=${count} score=${bestScore}${masterSet ? '' : ' (master未取得=件数退化)'}`)
  }
  // 経路の永続記録（_extractMethod → raw_profile / pipeline_trace の B-SY-METHOD）。
  // 方式2(array)=extractSkillYearsFromSheetData は内部でより細かい番号
  // （10=列型 15=項番 16=複数年数列 17=KVブロック 20=近接探索 30=数値一覧）を設定済みのため上書きしない
  const DISPATCH_CODE: Record<string, number> = { column: 41, text: 43, 'word-narrative': 44, 'career-sheet': 45, rating: 46, 'narrative-range': 47 }
  if (bestMethod !== 'none' && best['_extractMethod'] === undefined && DISPATCH_CODE[bestMethod] !== undefined) {
    best['_extractMethod'] = DISPATCH_CODE[bestMethod]
  }
  return filterSkillYears(best)
}

/**
 * R.O 型: 「期間」ヘッダーが同一列に複数回繰り返す形式。
 * 各プロジェクトが独自の「期間」ヘッダーを持ち、隣列にプロジェクト番号/☆ マーカーが並ぶ。
 * スキルは「【言語】\n...\n【OS】\n...」形式のセルに格納される。
 */
function extractSkillYearsRepeatPeriodHeader(sorted: SpanCell[], periodHeaders: SpanCell[]): Record<string, number> {
  const maxRow = Math.max(...sorted.map(c => c.rowEnd))
  const skillMonths: Record<string, number> = {}
  let totalProjectMonths = 0
  const projectPeriods: Array<{ startYM: number; endYM: number }> = []
  const SERIAL_MIN = 25569
  const SERIAL_MAX = 48000
  const nowYM = new Date().getFullYear() * 12 + new Date().getMonth() + 1

  const parseSerial = (s: string): number | null => {
    const num = parseFloat(s)
    if (!isNaN(num) && num >= SERIAL_MIN && num <= SERIAL_MAX) {
      const d = new Date(Date.UTC(1899, 11, 30) + num * 86400000)
      return d.getUTCFullYear() * 12 + d.getUTCMonth() + 1
    }
    // SheetJS が Excel シリアル日付を M/D/YY 形式でフォーマットする場合に対応
    const mdyM = s.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/)
    if (mdyM) {
      let y = parseInt(mdyM[3])
      if (y < 100) y = y < 50 ? 2000 + y : 1900 + y
      const mo = parseInt(mdyM[1])
      if (mo >= 1 && mo <= 12 && y >= 1990 && y <= 2040) return y * 12 + mo
    }
    const m = s.match(/(\d{2,4})[\/\-年](\d{1,2})/)
    if (m) {
      let year = parseInt(m[1])
      if (year < 100) year = year < 50 ? 2000 + year : 1900 + year
      return year * 12 + parseInt(m[2])
    }
    return null
  }

  for (let i = 0; i < periodHeaders.length; i++) {
    const ph = periodHeaders[i]
    const blockStart = ph.row
    const blockEnd = i + 1 < periodHeaders.length ? periodHeaders[i + 1].row - 1 : maxRow
    const blockCells = sorted.filter(c => c.row >= blockStart && c.rowEnd <= blockEnd)

    // 期間の抽出
    let months: number | null = null
    let startYM: number | null = null
    let endYM: number | null = null

    // ① 明示的な "X年Yヶ月" / "Xヶ月" / "X年"（K_M型: 月なしの年単位表記）
    for (const bc of blockCells) {
      const v = bc.value.trim()
      const dm = v.match(/(\d+)年(\d+)[ヵヶか]月/)
      if (dm) { months = parseInt(dm[1]) * 12 + parseInt(dm[2]); break }
      const mm = v.match(/^(\d+)[ヵヶか]月$/)
      if (mm) { months = parseInt(mm[1]); break }
      const ym = v.match(/^(\d{1,2})年$/)
      if (ym) { months = parseInt(ym[1]) * 12; break }
    }
    // ② シリアル日付（SheetJS が M/D/YY にフォーマットした日付も対象）
    if (!months) {
      const dateCells = blockCells.filter(c => {
        const v = c.value.trim()
        const num = parseFloat(v)
        if (!isNaN(num) && num >= SERIAL_MIN && num <= SERIAL_MAX) return true
        // SheetJS M/D/YY 形式: "10/1/25" = Oct 2025
        const mdyM = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/)
        if (mdyM) {
          const y = parseInt(mdyM[3]) < 100 ? (parseInt(mdyM[3]) < 50 ? 2000 + parseInt(mdyM[3]) : 1900 + parseInt(mdyM[3])) : parseInt(mdyM[3])
          return y >= 1990 && y <= 2040
        }
        // テキスト年月形式: "2020/04" "2020-4" "2020年4月"（K_M型実害: フィルターが弾いて
        // parseSerial に届かずブロック丸ごと欠落した）
        const ymM = v.match(/^(\d{4})[\/\-年.](\d{1,2})月?$/)
        if (ymM) {
          const y = parseInt(ymM[1]); const mo = parseInt(ymM[2])
          return y >= 1990 && y <= 2040 && mo >= 1 && mo <= 12
        }
        return false
      })
      const presentCell = blockCells.find(c => /^(現在|今|継続|在籍中)$/i.test(c.value.trim()))
      if (dateCells.length >= 2) {
        const yms = dateCells.map(c => parseSerial(c.value.trim())).filter((v): v is number => v !== null)
        if (yms.length >= 2) { startYM = Math.min(...yms); endYM = Math.max(...yms); months = endYM - startYM + 1 }
      } else if (dateCells.length === 1 && presentCell) {
        startYM = parseSerial(dateCells[0].value.trim())
        if (startYM) { endYM = nowYM; months = nowYM - startYM + 1 }
      }
    }

    if (!months || months <= 0 || months > 600) continue
    totalProjectMonths += months
    if (startYM && endYM) projectPeriods.push({ startYM, endYM })

    // スキルの抽出: 「【言語】\n...\n【OS】\n...」形式
    const ENV_LBL_RE = /^【(言語|OS|FW|フレームワーク|ツール|DB|データベース|ミドルウェア|クラウド|インフラ|その他|NW|環境|開発環境|サーバー?)】/
    for (const bc of blockCells) {
      if (!bc.value.includes('【')) continue
      const lines = bc.value.split(/\r?\n/).map(l => l.replace(/^[　\s・]+/, '').trim()).filter(l => l)
      let inSection = false
      for (const line of lines) {
        if (ENV_LBL_RE.test(line)) { inSection = true; continue }
        if (/^【/.test(line)) { inSection = false; continue }
        if (!inSection || line === '-' || line === '－' || line.length < 2) continue
        for (const skill of line.split(/[、，,\/]+/).map(s => s.trim())) {
          if (skill && skill.length >= 2 && skill !== '-' && !/^\d+$/.test(skill)) {
            skillMonths[skill] = (skillMonths[skill] ?? 0) + months
          }
        }
      }
    }
  }

  if (Object.keys(skillMonths).length === 0) return {}
  if (totalProjectMonths > 0) skillMonths['_totalProjectMonths'] = totalProjectMonths
  if (projectPeriods.length > 0) {
    const span = Math.max(...projectPeriods.map(p => p.endYM)) - Math.min(...projectPeriods.map(p => p.startYM)) + 1
    if (span > 0) skillMonths['_dateSpanMonths'] = span
  }
  console.log(`[skillYears-repeat-period] projects=${periodHeaders.length} skills=${Object.keys(skillMonths).filter(k => !k.startsWith('_')).length}`)
  return skillMonths
}

/**
 * 期間ヘッダー型（M.A / Y.Y / M.T / M.H 型）:
 * 「No.」「項番」も丸数字もないが、「期間」ヘッダーの下に数字(1,2,3...)が並ぶ
 * 日本ITスキルシートの一般的なフォーマット。
 * - Col 0: 数字（プロジェクト番号、複数行をまたぐ結合セルのこともある）
 * - Col 1: 開始日シリアル / Col 3: 終了日シリアル or 「現在」
 * - 別行に "X年Yヶ月" / "Xヶ月" が入ることも多い
 * - スキル列: 「使用言語」「DB」「サーバOS」「ミドルウェア」「FW・MW」等
 */
function extractSkillYearsPeriodHeader(sorted: SpanCell[]): Record<string, number> {
  const periodHeader = sorted.find(c => /^期間$/.test(c.value.replace(/[　 ]/g, '')))  // 「期　間」（全角スペース入り）対応
  if (!periodHeader) return {}

  // 同列(c.col === periodHeader.col)の下に数字(1,2,3...)があるか確認
  const periodCol = periodHeader.col

  // R.O 型: 同じ列に「期間」ヘッダーが複数回繰り返す（各プロジェクトが独自ヘッダーを持つ）
  const allPeriodHeaders = sorted.filter(c =>
    /^期間$/.test(c.value.replace(/[　 ]/g, '')) && c.col === periodCol
  ).sort((a, b) => a.row - b.row)
  if (allPeriodHeaders.length >= 2) {
    return extractSkillYearsRepeatPeriodHeader(sorted, allPeriodHeaders)
  }

  const numberCells = sorted.filter(c =>
    c.col === periodCol && c.row > periodHeader.rowEnd && /^\d+$/.test(c.value.trim())
  ).sort((a, b) => a.row - b.row)
  if (numberCells.length === 0) return {}

  // ヘッダー行からスキル列を特定
  const headerRowCells = sorted.filter(c =>
    c.row >= periodHeader.row && c.row <= periodHeader.rowEnd + 1
  )
  const SKILL_HDR_RE = /^(使用言語|言語|DB|ＤＢ|サーバ[ーー]?OS|OS等?|ミドルウェア|NW機器|ツール(他|類)?|FW[・\/]MW|パッケージ|クラウド|環境|フレームワーク|技術スタック|使用技術|機種[・]?OS)/i
  const skillHeaderCells = headerRowCells.filter(c => {
    const v = c.value.trim().replace(/[\r\n]+/g, ' ')
    const vn = v.replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    return SKILL_HDR_RE.test(vn)
  })
  if (skillHeaderCells.length === 0) return {}

  // 「期間」列のヘッダー位置（OMT型: 小数値が入る "期間" 列）
  const durationHeaderCell = headerRowCells.find(c =>
    /^期間$/.test(c.value.replace(/[　 ]/g, '')) && c !== periodHeader
  )

  const skillMonths: Record<string, number> = {}
  const nowYM = new Date().getFullYear() * 12 + new Date().getMonth() + 1
  const maxRow = Math.max(...sorted.map(c => c.rowEnd))
  let totalProjectMonths = 0
  const projectPeriods: Array<{ startYM: number; endYM: number }> = []

  const SERIAL_MIN = 25569 // 1970-01-01（古い案件対応）
  const SERIAL_MAX = 48000
  const parseSerial = (s: string): number | null => {
    const num = parseFloat(s)
    if (!isNaN(num) && num >= SERIAL_MIN && num <= SERIAL_MAX) {
      const d = new Date(Date.UTC(1899, 11, 30) + num * 86400000)
      return d.getUTCFullYear() * 12 + d.getUTCMonth() + 1
    }
    const m = s.match(/(\d{2,4})[\/\-年](\d{1,2})/)
    if (m) {
      let year = parseInt(m[1])
      if (year < 100) year = year < 50 ? 2000 + year : 1900 + year
      return year * 12 + parseInt(m[2])
    }
    return null
  }

  for (let i = 0; i < numberCells.length; i++) {
    const nc = numberCells[i]
    const startRow = nc.row
    const endRow = nc.rowEnd > nc.row
      ? nc.rowEnd
      : (i + 1 < numberCells.length ? numberCells[i + 1].row - 1 : maxRow)
    const blockCells = sorted.filter(c => c.row >= startRow && c.rowEnd <= endRow)

    // ── 期間の抽出 ──
    let months: number | null = null
    let startYM: number | null = null
    let endYM: number | null = null

    // ① 明示的な "X年Yヶ月" / "Xヶ月" を優先
    for (const bc of blockCells) {
      const v = bc.value.trim()
      const dm = v.match(/(\d+)年(\d+)[ヵヶか]月/)
      if (dm) { months = parseInt(dm[1]) * 12 + parseInt(dm[2]); break }
      const mm = v.match(/^(\d+)[ヵヶか]月$/)
      if (mm) { months = parseInt(mm[1]); break }
    }

    // ② シリアル日付から計算
    if (!months) {
      const dateCells = blockCells.filter(c => {
        const num = parseFloat(c.value.trim())
        return !isNaN(num) && num >= SERIAL_MIN && num <= SERIAL_MAX
      })
      const presentCell = blockCells.find(c => /^(現在|今|継続|在籍中)$/i.test(c.value.trim()))
      if (dateCells.length >= 2) {
        const yms = dateCells.map(c => parseSerial(c.value.trim())).filter((v): v is number => v !== null)
        if (yms.length >= 2) {
          startYM = Math.min(...yms); endYM = Math.max(...yms)
          months = endYM - startYM + 1
        }
      } else if (dateCells.length === 1 && presentCell) {
        startYM = parseSerial(dateCells[0].value.trim())
        if (startYM) { endYM = nowYM; months = nowYM - startYM + 1 }
      }
    }

    // ③ 「期間」列の小数値（OMT型: "16.9856262" など）
    if (!months && durationHeaderCell) {
      const durCells = blockCells.filter(c =>
        c.col >= durationHeaderCell.col && c.col <= durationHeaderCell.colEnd
      )
      for (const dc of durCells) {
        const num = parseFloat(dc.value.trim())
        if (!isNaN(num) && num > 0 && num < 600) { months = Math.round(num); break }
      }
    }

    if (!months || months <= 0 || months > 600) continue
    totalProjectMonths += months
    if (startYM && endYM) projectPeriods.push({ startYM, endYM })

    // ── スキルの抽出 ──
    for (const hdr of skillHeaderCells) {
      const colCells = blockCells.filter(c =>
        c.col >= hdr.col && c.col <= hdr.colEnd
      )
      for (const cc of colCells) {
        const v = cc.value.trim()
        if (!v || v === '-' || v === '－' || v.length < 2) continue
        for (const line of v.split(/[\r\n]+/)) {
          let skill = line.trim()
          if (!skill || skill.length < 2 || skill === '-' || skill === '－') continue
          // 括弧不完全なフラグメント処理
          const op = (skill.match(/[（(]/g) || []).length
          const cl = (skill.match(/[）)]/g) || []).length
          if (op > cl) { skill = skill.replace(/[（(].*$/, '').trim(); if (!skill || skill.length < 2) continue }
          else if (cl > op) continue
          if (skill.length <= 50) {
            skillMonths[skill] = (skillMonths[skill] ?? 0) + months
          }
        }
      }
    }
  }

  if (Object.keys(skillMonths).length === 0) return {}

  if (totalProjectMonths > 0) skillMonths['_totalProjectMonths'] = totalProjectMonths
  if (projectPeriods.length > 0) {
    const allStarts = projectPeriods.map(p => p.startYM)
    const allEnds = projectPeriods.map(p => p.endYM)
    const span = Math.max(...allEnds) - Math.min(...allStarts) + 1
    if (span > 0) skillMonths['_dateSpanMonths'] = span
  }

  console.log(`[skillYears-period] projects=${numberCells.length} skills=${Object.keys(skillMonths).filter(k => !k.startsWith('_')).length}`)
  return skillMonths
}

/**
 * S.Y 型: 丸数字（①〜⑳）始まりセルをプロジェクト境界として経験月数を抽出するサブ関数。
 * - プロジェクト行: c1-4 に "⑫保険業..." など丸数字始まりのタイトル
 * - 期間セル: 同じ行の別セル（c5-7）に "YYYY年M月 〜 YYYY年M月 / X年Yヶ月"
 * - 環境行: "開発環境" ラベルの右のセルにスキルが ／ 区切りで入る
 */
function extractSkillYearsCircledNum(sorted: SpanCell[]): Record<string, number> {
  // ①〜⑳ (U+2460-U+2473)
  const CIRCLED_RE = /^[①-⑳]/
  const projectCells = sorted.filter(c => CIRCLED_RE.test(c.value.trim()))
  if (projectCells.length === 0) return {}

  const skillMonths: Record<string, number> = {}
  const nowYM = new Date().getFullYear() * 12 + new Date().getMonth() + 1
  const maxRow = Math.max(...sorted.map(c => c.rowEnd))
  let totalProjectMonths = 0
  const projectPeriods: Array<{ startYM: number; endYM: number }> = []

  for (let i = 0; i < projectCells.length; i++) {
    const ph = projectCells[i]
    const startRow = ph.row
    const endRow = i + 1 < projectCells.length
      ? projectCells[i + 1].row - 1
      : maxRow
    const blockCells = sorted.filter(c => c.row >= startRow && c.rowEnd <= endRow)

    // ── 期間の抽出 ──
    let months: number | null = null
    let startYM: number | null = null
    let endYM: number | null = null

    // ヵ/ヶ/か すべて対応する月パターン
    const tryExtractMonths = (v: string): number | null => {
      const dm = v.match(/[/／（(]\s*(\d+)年(\d+)[ヵヶか]月/)
      if (dm) return parseInt(dm[1]) * 12 + parseInt(dm[2])
      const dm2 = v.match(/(\d+)年(\d+)[ヵヶか]月/)
      if (dm2) return parseInt(dm2[1]) * 12 + parseInt(dm2[2])
      const ym3 = v.match(/[/／]\s*(\d+)年\s*$/)
      if (ym3) return parseInt(ym3[1]) * 12
      const mmS = v.match(/[（(]\s*(\d+)[ヵヶか]月\s*[）)]/)
      if (mmS) return parseInt(mmS[1])
      const mmS2 = v.match(/[/／]\s*(\d+)[ヵヶか]月/)
      if (mmS2) return parseInt(mmS2[1])
      return null
    }

    // まず同行から探す
    const sameRowCells = sorted.filter(c => c.row === ph.row && c !== ph)
    for (const rc of sameRowCells) {
      const v = rc.value.trim()
      months = tryExtractMonths(v)
      // "YYYY年M月 〜 YYYY年M月" → startYM/endYM を記録
      const rm = v.match(/(\d{4})年(\d{1,2})月.*?[〜～].*?(\d{4})年(\d{1,2})月/)
      if (rm) {
        startYM = parseInt(rm[1]) * 12 + parseInt(rm[2])
        endYM = parseInt(rm[3]) * 12 + parseInt(rm[4])
        if (!months) months = endYM - startYM + 1
      }
      if (!months) {
        const rm2 = v.match(/(\d{4})年(\d{1,2})月.*?[〜～].*?(現在|今|継続|在籍中)/i)
        if (rm2) {
          startYM = parseInt(rm2[1]) * 12 + parseInt(rm2[2])
          endYM = nowYM
          months = nowYM - startYM + 1
        }
      }
      if (months) break
    }

    // 同行になければブロック内全体を検索（NS型: 期間が別行に入るフォーマット）
    if (!months) {
      for (const bc of blockCells) {
        months = tryExtractMonths(bc.value.trim())
        if (months) break
      }
    }

    if (!months || months <= 0 || months > 600) continue
    totalProjectMonths += months
    if (startYM && endYM) projectPeriods.push({ startYM, endYM })

    // ── スキルの抽出 ──
    for (const cell of blockCells) {
      const cv = cell.value.trim()
      // S.Y型: 「開発環境」ラベル単体 → 右隣セルが値
      if (/^開発環境$/.test(cv)) {
        const valueCell = sorted.find(c => c.row === cell.row && c.col > cell.col)
        if (valueCell) {
          for (const seg of valueCell.value.split(/[/／\r\n、，,]+/)) {
            const skill = seg.trim()
            if (skill.length >= 2 && skill.length <= 50) {
              skillMonths[skill] = (skillMonths[skill] ?? 0) + months
            }
          }
        }
        break
      }
      // NS型: 「【開発環境】\nOS:...\nミドルウェア:...」マルチラインセル
      if (cv.includes('【開発環境】') || /^開発環境[:：]/.test(cv)) {
        const envContent = cv.replace(/^【?開発環境】?\s*/, '').replace(/^[:：]\s*/, '')
        for (const line of envContent.split(/[\r\n]+/)) {
          // "OS:" "ミドルウェア:" 等のラベルを除去して値だけ取る
          const colonIdx = Math.max(line.indexOf(':'), line.indexOf('：'))
          const content = colonIdx >= 0 ? line.slice(colonIdx + 1) : line
          for (const seg of content.split(/[、，,/／\s]+/)) {
            const skill = seg.trim()
            if (skill.length >= 2 && skill.length <= 50) {
              skillMonths[skill] = (skillMonths[skill] ?? 0) + months
            }
          }
        }
        break
      }
    }
  }

  if (Object.keys(skillMonths).length === 0) return {}

  if (totalProjectMonths > 0) skillMonths['_totalProjectMonths'] = totalProjectMonths
  if (projectPeriods.length > 0) {
    const allStarts = projectPeriods.map(p => p.startYM)
    const allEnds = projectPeriods.map(p => p.endYM)
    const span = Math.max(...allEnds) - Math.min(...allStarts) + 1
    if (span > 0) skillMonths['_dateSpanMonths'] = span
  }

  console.log(`[skillYears-circled] projects=${projectCells.length} skills=${Object.keys(skillMonths).filter(k => !k.startsWith('_')).length}`)
  return skillMonths
}

/**
 * SpanCell[] からプロジェクトブロック単位でスキル別経験月数を抽出する。
 * grid ベースの extractSkillYearsUnified が失敗するケース（セル結合で列構造が崩れるフォーマット）のフォールバック。
 *
 * 対応フォーマット:
 *   - D.U 型: No. ヘッダー行 → 日付行 → 【言語】マルチラインブロック
 *   - T.K/H.A 型: No.(rs≥3) → 期間(rs≥3) → 日付行 → 「言語 FW」行 → スキル行
 *   - S.Y 型: ①〜⑳始まりセル → 同行の期間セル → 「開発環境」行のスキル（extractSkillYearsCircledNum にフォールバック）
 */
function extractSkillYearsFromCells(cells: SpanCell[], deadline = 0): Record<string, number> {
  if (cells.length === 0) return {}
  if (deadline && Date.now() > deadline) return {}
  const sorted = [...cells].sort((a, b) => a.row !== b.row ? a.row - b.row : a.col - b.col)
  const _rsC = (c: SpanCell) => c.rowEnd - c.row + 1

  // ── Step 1: No. セルでプロジェクト境界を特定 ──
  const noCells = sorted.filter(c => /^(No\.?|№|項番)$/i.test(c.value.trim()))
  if (noCells.length === 0) {
    const circled = extractSkillYearsCircledNum(sorted)
    if (Object.keys(circled).length > 0) return circled
    return extractSkillYearsPeriodHeader(sorted)
  }

  // ヘッダー No.（最初の No.）とデータ No. を分離
  // ヘッダー行: 同じ行に「期間」「内容」等のラベルが並ぶ
  const firstNo = noCells[0]
  const sameRowLabels = sorted.filter(c => c.row === firstNo.row && c !== firstNo)
  const isHeaderRow = sameRowLabels.some(c => /^(期間|内容|案件名|業務内容|システム名|業種)$/.test(c.value.trim()))

  // プロジェクト境界の行範囲を決定
  interface ProjectBlock { startRow: number; endRow: number }
  const blocks: ProjectBlock[] = []

  // D.U 型: ヘッダー行(rs=1) の下に No.=1,2,3... が来るのではなく、
  //          ヘッダー行が繰り返される（各プロジェクトが独立したヘッダー+データ構造）
  // T.K 型: No.(rs≥3) 自体がプロジェクトブロックの開始マーカー
  // M.T 型: No ヘッダーが1個だけ → 下の数字セル(1,2,3...)でブロック分割

  if (noCells.length === 1) {
    // M.T 型: No ヘッダーが1個だけ → 下の同列にある数字セル(1,2,3...)をプロジェクト境界にする
    // isHeaderRow に依存せず、数字セルの有無で判断（KK 型: "開始年月"等のラベルでも対応）
    const noCol = firstNo.col
    const numberCells = sorted.filter(c =>
      c.col === noCol && c.row > firstNo.rowEnd && /^\d+$/.test(c.value.trim())
    ).sort((a, b) => a.row - b.row)
    if (numberCells.length > 0) {
      for (let i = 0; i < numberCells.length; i++) {
        const startRow = numberCells[i].row
        const endRow = i + 1 < numberCells.length ? numberCells[i + 1].row - 1 : Math.max(...sorted.map(c => c.rowEnd))
        blocks.push({ startRow, endRow })
      }
    } else {
      // 数字セルが見つからない場合はヘッダー行以降を1ブロックとする
      blocks.push({ startRow: firstNo.row, endRow: Math.max(...sorted.map(c => c.rowEnd)) })
    }
  } else if (isHeaderRow) {
    // D.U 型: ヘッダー行が繰り返されるパターン
    // 各 No. セルの行 = ヘッダー行、その下がデータ
    // A.N 型: 各 No. セクション内に数字セルが存在する場合はさらに M.T 型分割を適用
    const maxRow = Math.max(...sorted.map(c => c.rowEnd))
    for (let i = 0; i < noCells.length; i++) {
      const sectionStart = noCells[i].row
      const sectionEnd = i + 1 < noCells.length ? noCells[i + 1].row - 1 : maxRow
      const noCol = noCells[i].col
      const subNums = sorted.filter(c =>
        c.col === noCol && c.row > noCells[i].rowEnd && c.row <= sectionEnd && /^\d+$/.test(c.value.trim())
      ).sort((a, b) => a.row - b.row)
      if (subNums.length > 0) {
        // A.N 型: セクション内を数字セルでさらに分割
        for (let j = 0; j < subNums.length; j++) {
          const startRow = subNums[j].row
          const endRow = j + 1 < subNums.length ? subNums[j + 1].row - 1 : sectionEnd
          blocks.push({ startRow, endRow })
        }
      } else {
        blocks.push({ startRow: sectionStart, endRow: sectionEnd })
      }
    }
  } else {
    // T.K 型: No.(rs≥3) 自体がブロック開始
    for (let i = 0; i < noCells.length; i++) {
      const startRow = noCells[i].row
      const endRow = i + 1 < noCells.length ? noCells[i + 1].row - 1 : Math.max(...sorted.map(c => c.rowEnd))
      blocks.push({ startRow, endRow })
    }
  }

  // ── Step 2: 各ブロックから期間（月数）とスキルを抽出 ──
  const skillMonths: Record<string, number> = {}
  // スキル別に「案件の暦区間」を集め、最後に union する（同一スキルが複数案件に跨っても
  // 実カレンダー上の重複を二重計上しない）。開始/終了年月が取れないブロック（"1年"等の
  // 期間のみ）は timeline に載せられないので looseMonths として別途加算する。
  const skillIntervals: Record<string, [number, number][]> = {}
  const skillLooseMonths: Record<string, number> = {}
  const projectPeriods: Array<{ startYM: number; endYM: number }> = []
  const DATE_RE = /(\d{2,4})[\/\-年](\d{1,2})/
  const SERIAL_MIN = 36526 // 2000-01-01
  const SERIAL_MAX = 48000 // ~2031
  const nowYM = new Date().getFullYear() * 12 + new Date().getMonth() + 1

  // US 日付形式 M/D/YY or M/D/YYYY
  const US_DATE_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/

  const parseYM = (s: string): number | null => {
    // Excel シリアル日付
    const num = parseFloat(s)
    if (!isNaN(num) && num >= SERIAL_MIN && num <= SERIAL_MAX) {
      const d = new Date(Date.UTC(1899, 11, 30) + num * 86400000)
      return d.getUTCFullYear() * 12 + d.getUTCMonth() + 1
    }
    // YYYY/MM or YY年MM月 形式
    const m = s.match(DATE_RE)
    if (m) {
      let year = parseInt(m[1])
      if (year < 100) year = year < 50 ? 2000 + year : 1900 + year
      return year * 12 + parseInt(m[2])
    }
    // US 日付形式 M/D/YY → YY<50 は 20YY、50以上は 19YY
    const usm = s.trim().match(US_DATE_RE)
    if (usm) {
      const month = parseInt(usm[1])
      let year = parseInt(usm[3])
      if (year < 100) year = year < 50 ? 2000 + year : 1900 + year
      if (month >= 1 && month <= 12 && year >= 1970 && year <= 2100) return year * 12 + month
    }
    return null
  }
  const resolveEnd = (s: string): number | null => {
    if (/現在|今|present|継続|在籍中/i.test(s)) return nowYM
    return parseYM(s)
  }

  // スキルブロッカー（スキルとして拾わないラベル）
  const SKILL_BLOCK = /^(No\.?|期間|案件名|内容|業務内容|計画立案|要件定義|基本設計|詳細設計|外部設計|内部設計|製造|コーディング|単体試験|結合試験|総合試験|運用保守|担当工程|担当業務|規模|開発人数|備考|ポジション|役割|雇用形態|チーム|人数|改修|調査|テスト|固定|立場|氏名|年齢|性別|言語|FW|ツール|OS|DB|環境|フレームワーク|ミドル|インフラ|クラウド|データベース|スキル|経歴|能力指標|OS\s.*etc)$/i

  for (const block of blocks) {
    const blockCells = sorted.filter(c => c.row >= block.startRow && c.row <= block.endRow)

    // ── 期間の抽出 ──
    let months: number | null = null
    let startYM: number | null = null
    let endYM: number | null = null

    // ① 分割セル型の期間集計（H.E 型: "0"+"年"+"9"+"ヶ月" が別セルに分散）— 最優先
    {
      const rowNums = [...new Set(blockCells.map(c => c.row))]
      for (const rn of rowNums) {
        const rowCells = blockCells.filter(c => c.row === rn)
        const monthMarker = rowCells.find(c => /^[ヶか]月$/.test(c.value.trim()))
        const yearMarker = rowCells.find(c => c.value.trim() === '年')
        if (monthMarker && yearMarker) {
          const yearNumCell = rowCells.filter(c => c.col < yearMarker.col && /^\d+$/.test(c.value.trim())).pop()
          const monthNumCell = rowCells.filter(c => c.col > yearMarker.col && c.col < monthMarker.col && /^\d+$/.test(c.value.trim())).pop()
          if (yearNumCell && monthNumCell) {
            const yy = parseInt(yearNumCell.value.trim())
            const mm = parseInt(monthNumCell.value.trim())
            if (yy >= 0 && yy <= 50 && mm >= 0 && mm <= 11) {
              months = yy * 12 + mm
              if (months === 0) months = null
              if (months) break
            }
          }
        }
      }
    }

    // ② 分割セル型の開始/終了年月（H.E 型: "2025"+"年"+"9"+"月"）
    {
      const rowNums = [...new Set(blockCells.map(c => c.row))]
      const dateYMs: number[] = []
      for (const rn of rowNums) {
        const rowCells = blockCells.filter(c => c.row === rn)
        const yearMarker = rowCells.find(c => c.value.trim() === '年')
        const monthMarkerExact = rowCells.find(c => c.value.trim() === '月')
        if (yearMarker && monthMarkerExact) {
          const yearNumCell = rowCells.filter(c => c.col < yearMarker.col && /^\d{4}$/.test(c.value.trim())).pop()
          const monthNumCell = rowCells.filter(c => c.col > yearMarker.col && c.col < monthMarkerExact.col && /^\d{1,2}$/.test(c.value.trim())).pop()
          if (yearNumCell && monthNumCell) {
            const y = parseInt(yearNumCell.value.trim())
            const m = parseInt(monthNumCell.value.trim())
            if (y >= 1970 && y <= 2100 && m >= 1 && m <= 12) dateYMs.push(y * 12 + m)
          }
        }
        const currentCell = rowCells.find(c => /^(現在|今|present|継続|在籍中)$/i.test(c.value.trim()))
        if (currentCell) dateYMs.push(nowYM)
      }
      if (dateYMs.length >= 2) {
        startYM = Math.min(...dateYMs)
        endYM = Math.max(...dateYMs)
        if (!months) months = endYM - startYM + 1
      }
    }

    // ③ 日付っぽいセルを収集（YYYY/MM、US形式 M/D/YY、シリアル日付）
    if (!months) {
      const dateCells = blockCells.filter(c => {
        const v = c.value.trim()
        return DATE_RE.test(v) || US_DATE_RE.test(v) || (!isNaN(parseFloat(v)) && parseFloat(v) >= SERIAL_MIN && parseFloat(v) <= SERIAL_MAX)
      })
      if (dateCells.length >= 2) {
        const yms = dateCells.map(c => parseYM(c.value.trim())).filter((v): v is number => v !== null)
        if (yms.length >= 2) {
          startYM = Math.min(...yms)
          endYM = Math.max(...yms)
          months = endYM - startYM + 1
        }
      } else if (dateCells.length === 1) {
        const ym = parseYM(dateCells[0].value.trim())
        if (ym) { startYM = ym; endYM = ym; months = 12 }
      }
    }

    // ④ 期間テキスト（"2020/04〜2023/03" 形式）
    if (!months) {
      for (const c of blockCells) {
        const pm = c.value.match(/(\d{4}[\/年]\d{1,2})\s*[〜～\-〜]\s*(\S+)/)
        if (pm) {
          startYM = parseYM(pm[1])
          endYM = resolveEnd(pm[2])
          if (startYM && endYM) { months = endYM - startYM + 1; break }
        }
      }
    }

    // ⑤ "X年Yヶ月" / "Xか月" 単一セル（M.T 型）
    if (!months) {
      for (const c of blockCells) {
        const v = c.value.trim()
        const dm = v.match(/(\d+)年(\d+)[ヶか]月/)
        if (dm) { months = parseInt(dm[1]) * 12 + parseInt(dm[2]); break }
        const mm = v.match(/^(\d+)[ヶか]月$/)
        if (mm) { months = parseInt(mm[1]); break }
        const normalized = v.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
        const dm3 = normalized.match(/(\d+)年(\d+)[ヶか]月/)
        if (dm3) { months = parseInt(dm3[1]) * 12 + parseInt(dm3[2]); break }
        const mm2 = normalized.match(/^(\d+)[ヶか]月$/)
        if (mm2) { months = parseInt(mm2[1]); break }
      }
    }

    if (!months || months <= 0 || months > 600) continue
    if (startYM && endYM) projectPeriods.push({ startYM, endYM })

    // ── スキルの抽出 ──
    const blockSkills: string[] = []

    // パターン A: 【言語】マルチラインブロック（D.U 型）
    const langBlocks = blockCells.filter(c => c.value.includes('【言語】') && _rsC(c) >= 3)
    if (langBlocks.length > 0) {
      for (const lb of langBlocks) {
        // 【言語】\r\n Java\r\n Python\r\n【OS】\r\n Mac... から言語セクションを抽出
        const lines = lb.value.split(/\r?\n/).map(l => l.trim()).filter(l => l)
        let inLangSection = false
        for (const line of lines) {
          if (/^【(言語|FW|フレームワーク|ツール|DB|データベース|インフラ|クラウド|ミドルウェア)】/.test(line)) {
            inLangSection = true
            continue
          }
          if (/^【/.test(line)) { inLangSection = false; continue }
          if (inLangSection && line !== '-' && line !== '－' && line.length >= 2) {
            // "/" 区切りも分割（"HTML/CSS" → "HTML/CSS" はそのまま）
            blockSkills.push(line)
          }
        }
      }
    }

    // パターン B: 「言語 FW」ラベルの下方（同列範囲のみ）からスキル値を収集（T.K/H.A 型）
    if (blockSkills.length === 0) {
      const langLabelCells = blockCells.filter(c =>
        /^(言語|使用言語|言語\s*FW|使用技術|技術スタック)$/i.test(c.value.trim().replace(/[\r\n]/g, ' ').trim())
      )
      for (const ll of langLabelCells) {
        // ラベルと同じ列範囲の下方セルのみ検索（右の業務内容を拾わない）
        const candidates = blockCells.filter(c =>
          c !== ll && c.row > ll.row && c.row <= ll.row + 5 &&
          c.col >= ll.col && c.colEnd <= ll.colEnd + 2
        )
        for (const cc of candidates) {
          const v = cc.value.trim()
          if (v && v !== '-' && v !== '－' && v.length >= 2 && v.length <= 50 && !SKILL_BLOCK.test(v) && !/^[◎○◇△▲×〇]+$/.test(v)) {
            for (const s of v.split(/[\n\r、，,]+/).map(s2 => s2.trim()).filter(s2 => s2 && s2.length >= 2 && s2 !== '-')) {
              blockSkills.push(s)
            }
          }
        }
      }
    }

    // パターン C: 【OS】/【環境】マルチラインブロック（rs≥2）からツール名を抽出
    const osEnvBlocks = blockCells.filter(c => c.value.includes('【OS】') && _rsC(c) >= 2)
    for (const ob of osEnvBlocks) {
      const lines = ob.value.split(/\r?\n/).map(l => l.trim()).filter(l => l)
      let inSection = false
      for (const line of lines) {
        if (/^【(OS|環境|ツール|アプリ|ミドルウェア)】/.test(line)) { inSection = true; continue }
        if (/^【/.test(line)) { inSection = false; continue }
        if (inSection && line !== '-' && line !== '－' && line.length >= 2 && line.length <= 40) {
          blockSkills.push(line)
        }
      }
    }

    // パターン D: M.T 型 — ヘッダー行の「OS等」「DB/DC」「言語/ツール等」列位置から、同列のブロック内セルを取得
    if (blockSkills.length === 0) {
      // ヘッダー行（blocks の前）からスキル列の位置を特定
      const headerCells = sorted.filter(c => c.row >= firstNo.row && c.row <= firstNo.rowEnd)
      const skillColCells = headerCells.filter(c => {
        // 改行区切りのセル（"言語\nツール" / "OS\nDB"）は各行を個別に検査
        const lines = c.value.trim().split(/[\r\n]+/).map(l => l.trim()).filter(l => l)
        const v = lines.join(' ')
        // 全角英数→半角英数に正規化してマッチ
        const vNorm = v.replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
        return /^(OS等?|DB\/DC|言語\/ツール等?|言語|ツール|DB|DCその他|環境|機種)$/.test(vNorm) ||
          /機種\s*OS|使用言語|使用技術|技術スタック|サーバ\s*OS|FW[・／]|ミドルウェア|開発環境/i.test(vNorm) ||
          /^環境[・・]?(言語|ツール|スキル)|^(言語|ツール)[・・]?環境|(言語|環境)[・・]?等$/.test(vNorm) ||
          /機種[・]?OS|ツール(他|類)$|ＤＢ/i.test(vNorm) ||
          // 複数行ヘッダー: "言語\nツール" / "OS\nDB" → 各行を個別チェック
          lines.some(l => {
            const ln = l.replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
            return /^(OS等?|言語|ツール|DB|FW)$/.test(ln)
          }) ||
          // I.T 型: 「インフラ環境」/「アプリケーション環境」列ヘッダー
          /インフラ環境|アプリケーション環境/.test(vNorm)
      })
      for (const hdr of skillColCells) {
        // ヘッダーと同じ列のブロック内セルからスキルを取得（「機種」列は PC/サーバ等でスキップ）
        if (/^機種$/.test(hdr.value.trim())) continue
        const colCells = blockCells.filter(c =>
          c.col >= hdr.col && c.col <= hdr.colEnd && c.row > firstNo.rowEnd
        )
        for (const cc of colCells) {
          const v = cc.value.trim()
          if (!v || v === '-' || v === '－' || v.length < 2) continue
          // 業務内容テキスト（長文）は除外（ただし改行区切りのスキルリストは許容: 200文字まで）
          if (v.length > 200 && v.includes('\n')) continue
          // 改行→行ごとに2+空白/全角スペース/カンマで分割（"Excel VBA"の単一スペースは保持）
          for (const line of v.split(/[\r\n]+/)) {
            // ラベル専用セル（"OS："/ "開発言語："等、末尾が：のみの行）はスキップ
            if (/[：:]\s*$/.test(line.trim())) continue
            for (let s of line.split(/[、，,]+|　|\s{2,}/).map(s2 => s2.trim()).filter(s2 => s2 && s2.length >= 2 && s2 !== '-' && s2 !== '－')) {
              // バージョン番号サフィックスを除去: "Laravel：12.0" → "Laravel"
              const colonVerIdx = s.indexOf('：')
              if (colonVerIdx > 0 && /^\d[\d.]+$/.test(s.slice(colonVerIdx + 1).trim())) {
                s = s.slice(0, colonVerIdx).trim()
                if (!s || s.length < 2) continue
              }
              // 括弧が不完全なフラグメントを処理: "Azure(RG" → "Azure", "WAF等)" → skip
              const openP = (s.match(/[（(]/g) || []).length
              const closeP = (s.match(/[）)]/g) || []).length
              if (openP > closeP) {
                s = s.replace(/[（(].*$/, '').trim()
                if (!s || s.length < 2) continue
              } else if (closeP > openP) {
                continue
              }
              if (!SKILL_BLOCK.test(s) && !/^[◎○◇△▲×〇]+$/.test(s) && !/^\d+$/.test(s) && !/^[<＜][^>＞]+[>＞]$/.test(s)) {
                blockSkills.push(s)
              }
            }
          }
        }
      }
    }

    // パターン E: インラインラベル値ペア（I.T 型）
    // 同一行内で「技術ラベル：」のセルの右隣セルがスキル値（"OS：" → "Windows11"）
    if (blockSkills.length === 0) {
      const INLINE_LBL_RE = /^(OS|開発?言語|Framework|FW|DB|データベース|クラウド|ミドルウェア|仮想化|Network|Storage|Strage|Application|Other)[：:]\s*$/i
      const sortedBlock = [...blockCells].sort((a, b) => a.row !== b.row ? a.row - b.row : a.col - b.col)
      for (let i = 0; i < sortedBlock.length - 1; i++) {
        const lbl = sortedBlock[i]
        if (!INLINE_LBL_RE.test(lbl.value.trim())) continue
        const nxt = sortedBlock[i + 1]
        if (nxt.row !== lbl.row || nxt.col <= lbl.colEnd) continue
        let sv = nxt.value.trim()
        if (!sv || sv === '-' || sv === '－' || sv.length < 2) continue
        // バージョン番号サフィックスを除去: "Laravel：12.0" → "Laravel"
        const cvIdx = sv.indexOf('：')
        if (cvIdx > 0 && /^\d[\d.]+$/.test(sv.slice(cvIdx + 1).trim())) sv = sv.slice(0, cvIdx).trim()
        if (!sv || SKILL_BLOCK.test(sv) || /^[◎○◇△▲×〇]+$/.test(sv)) continue
        for (const part of sv.split(/[,、，\/]+/).map(s => s.trim()).filter(s => s.length >= 2 && s !== '-')) {
          blockSkills.push(part)
        }
      }
    }

    // スキルに月数を加算（先頭の「- 」「・」を除去、改行区切りの複合セルは個別スキルに分離）
    // 同一ブロック内で複数スキル列に同じスキルが重複しないよう Set で正規化してから加算
    const blockSkillSet = new Set<string>()
    for (let skill of blockSkills) {
      // セル内改行で複数スキルが入っている場合は分離（例: "Win10\nAWS\nLinux"）
      const subSkills = skill.includes('\n') ? skill.split('\n') : [skill]
      for (let sub of subSkills) {
        sub = sub.replace(/^[-・]\s*/, '').trim()
        // 括弧付き補足を除去（例: "(CloudSearch)" → 独立扱いしない）
        if (/^\([^)]+\)$/.test(sub) || /^（[^）]+）$/.test(sub)) continue
        if (sub.length < 2) continue
        blockSkillSet.add(sub)
      }
    }
    for (const sub of blockSkillSet) {
      if (startYM && endYM) (skillIntervals[sub] ??= []).push([startYM, endYM])
      else skillLooseMonths[sub] = (skillLooseMonths[sub] ?? 0) + months
    }
  }

  // スキル別に暦区間を union（重複期間の二重計上を排除）＋日付の無いブロックの期間を加算
  for (const sub of new Set([...Object.keys(skillIntervals), ...Object.keys(skillLooseMonths)])) {
    const unioned = skillIntervals[sub]?.length ? unionIntervalMonths(skillIntervals[sub]) : 0
    skillMonths[sub] = unioned + (skillLooseMonths[sub] ?? 0)
  }

  if (Object.keys(skillMonths).length === 0) return {}

  // _totalProjectMonths / _dateSpanMonths
  if (projectPeriods.length > 0) {
    skillMonths['_totalProjectMonths'] = projectPeriods.reduce((s, p) => s + (p.endYM - p.startYM + 1), 0)
    const allStarts = projectPeriods.map(p => p.startYM)
    const allEnds = projectPeriods.map(p => p.endYM)
    const span = Math.max(...allEnds) - Math.min(...allStarts) + 1
    if (span > 0) skillMonths['_dateSpanMonths'] = span
  }

  console.log(`[skillYears-cells] projects=${blocks.length} skills=${Object.keys(skillMonths).filter(k => !k.startsWith('_')).length}`)
  return filterSkillYears(skillMonths)
}

/** スキル別経験月数を Excel ファイル（base64）から抽出 */
async function extractSkillYearsFromExcel(base64: string): Promise<Record<string, number>> {
  const { skillYears } = await extractExcelAll(base64)
  return skillYears
}

/**
 * Excel を 1 回だけパースし、テキストと skillYears を同時に返す。
 * SheetJS の !merges を直接読み取り、HTML 経由なしで grids / SpanCell[] を生成する。
 * sheet_to_html を廃止して中間変換ノイズ（空セル混入・文字列変換ズレ）を除去。
 * sheet_to_json では結合セルが __EMPTY_N になり構造が破壊されるため使用しない。
 */
async function extractExcelAll(base64: string, opts?: { gidCsvRows?: string[][] }): Promise<{ text: string; skillYears: Record<string, number>; jsonRows?: Array<Record<string, string>>; skillSummary?: string; parseError?: string; grid?: string[][]; links?: { cell: string; url: string }[]; sheetPickedBy?: 'gid' | 'keyword' }> {
  try {
    const XLSX = npmDefault(await import('npm:xlsx@0.18.5')) as {
      read: (data: Uint8Array, opts: { type: 'array' }) => { SheetNames: string[]; Sheets: Record<string, unknown> }
    }
    const bytes = base64ToUint8Array(base64)
    const workbook = XLSX.read(bytes, { type: 'array', cellDates: true })
    const PRIORITY_KEYWORDS = ['スキル', '経歴', '職務', 'スキルシート', 'skill', 'career', 'profile', '人材']
    // 「〜（入力後に非表示）」「チェックリスト」等、作成者向けの記入補助・確認用シートは
    // 候補者の実データを含まない（テンプレートの選択肢例や別人の記入例が残っていることがある）ため除外する。
    // これらのシート名はテンプレート製作者名に依存せず概ね共通のパターンで出現する。
    // 「〜（比較用）」は、旧テンプレートを流用した際に残った全く無関係な別人の経歴書が
    // 比較参考として同梱されているケースがあり、混入すると経験年数・スキル年数が
    // 誤って計算される（実例: IT.xlsx に「現行経歴書(比較用)」として無関係な別候補者の
    // 経歴書が同梱され、その短い前職バイト歴が本人の経験年数として誤って採用された）。
    const EXCLUDE_SHEET_RE = /入力後.{0,2}非表示|非表示|チェックリスト|記入例|Sample|テンプレート|比較用/i
    const sortedNames = [...workbook.SheetNames]
      .filter(name => !EXCLUDE_SHEET_RE.test(name))
      .sort((a, b) => {
        const ap = PRIORITY_KEYWORDS.some(kw => a.toLowerCase().includes(kw.toLowerCase())) ? 0 : 1
        const bp = PRIORITY_KEYWORDS.some(kw => b.toLowerCase().includes(kw.toLowerCase())) ? 0 : 1
        return ap - bp
      })
    // ゾーンB: gidフィンガープリント照合（設計書v4・穴①対策）
    // Sheetsリンク経由でgid指定CSVが取れている場合、その中身と一致するシートを最優先にする。
    // 送信者が明示的に指したタブという添付には無い強いシグナルを活かし、キーワードソートより
    // 確実に対象シートを特定する。照合不能ならキーワードソートに落ちるだけで後退はしない。
    let sheetPickedBy: 'gid' | 'keyword' | undefined
    if (opts?.gidCsvRows && opts.gidCsvRows.length > 0 && sortedNames.length > 1) {
      const heads = sortedNames.slice(0, 8).map(name => {
        const sh = workbook.Sheets[name] as Record<string, unknown> | undefined
        if (!sh || !sh['!ref']) return { name, head: [] as string[][] }
        return { name, head: worksheetToGrid(sh).slice(0, 6) }
      })
      const matched = matchSheetByFingerprint(heads, opts.gidCsvRows)
      if (matched) {
        sortedNames.splice(sortedNames.indexOf(matched), 1)
        sortedNames.unshift(matched)
        sheetPickedBy = 'gid'
      }
    }
    if (!sheetPickedBy && sortedNames.length > 0) sheetPickedBy = 'keyword'
    const texts: string[] = []
    let skillYears: Record<string, number> = {}
    let firstJsonRows: Array<Record<string, string>> | undefined
    let firstGrid: string[][] | undefined
    // 実スキルが1件でも取れているか。_totalProjectMonths / _dateSpanMonths は
    // 経験年数推定用の内部キーで、スキルが取れたことにはならない
    const hasRealSkillYears = (o: Record<string, number>) => Object.keys(o).some(k => !k.startsWith('_'))
    // 添付全体の時間予算（シートを跨いで共有）。1シート目で使い切ったら
    // 2シート目以降は見ずに打ち切る。546（WORKER_RESOURCE_LIMIT）を出さないための上限
    const excelDeadline = Date.now() + 4500
    // セル単位ハイパーリンク（rels相当・SheetJSのlプロパティ）— 名簿リンク型検出の基盤
    const allLinks: { cell: string; url: string }[] = []
    for (const sheetName of sortedNames.slice(0, 3)) {
      const sheet = workbook.Sheets[sheetName]
      if (!sheet || !(sheet as Record<string, unknown>)['!ref']) {
        console.warn(`[Excel] シート "${sheetName}" は空のためスキップ`)
        continue
      }

      // Excel（SheetJS）直接 → グリッド / SpanCell[]（HTML 経由廃止）
      const sheetObj = sheet as Record<string, unknown>
      const mergeCount = ((sheetObj['!merges'] as unknown[]) || []).length
      const grid = worksheetToGrid(sheetObj)
      const cells = worksheetToCells(sheetObj)
      console.log(`[Excel-parse] sheet="${sheetName}" merges=${mergeCount} cells=${cells.length} gridRows=${grid.length}`)
      if (!firstGrid && grid.length > 0) firstGrid = grid
      for (const [addr, cellVal] of Object.entries(sheetObj)) {
        if (addr.startsWith('!')) continue
        const linkTarget = (cellVal as { l?: { Target?: string } }).l?.Target
        if (linkTarget && /^https?:\/\//.test(linkTarget)) allLinks.push({ cell: addr, url: linkTarget })
      }

      // フィールド抽出用テキスト（gridToText 経由）
      const gridText = gridToFieldText(grid)
      // 全テキストを1000字ずつ分割してログ出力
      const chunkSize = 1000
      for (let ci = 0; ci < gridText.length; ci += chunkSize) {
        console.log(`[Excel-text] sheet="${sheetName}" chunk=${Math.floor(ci/chunkSize)} text=${JSON.stringify(gridText.slice(ci, ci + chunkSize))}`)
      }
      if (gridText.trim()) texts.push(`--- シート: ${sheetName} ---\n${gridText}`)

      // skillYears 抽出: grid ベースと SpanCell ベースの両方を試し、スキル数が多い方を採用
      //
      // 続行条件は「実スキルが取れていないこと」。以前は内部キーだけの結果
      // （下のフォールバックが付ける _dateSpanMonths 等）でも非空と見なして打ち切っていたため、
      // 1シート目が表紙・職務要約で2シート目に実績表がある経歴書を丸ごと取りこぼしていた
      // （実例: H.I の「職務経歴書」→スキル0・スパンのみ / 「実績一覧」→27スキル。
      //  シート名の優先キーワードに「職務」が入っているので表紙の方が先に来る）
      if (!hasRealSkillYears(skillYears)) {
        if (Date.now() > excelDeadline) {
          console.warn(`[Excel] シート "${sheetName}" 以降は時間予算超過のため skillYears 抽出をスキップ`)
          continue
        }
        // 全抽出で共有する1つの時間予算（合計3.5秒）。各関数に別々の予算を渡すと順次実行で合算され
        // 13秒以上かかり546リソース超過→候補者消失になる実害があった（1-r.co.jp「展開用」テンプレ）。
        // 546は6.4秒でも発動するため、抽出以外の処理(~2秒)を足しても6秒未満に収まるよう短めにする。
        // 超過時は各関数が部分結果/空を返し、最終的に軽量な grid 結果へ退化する（546を根絶）。
        // 添付全体の予算（excelDeadline）も超えないようにして、複数シートを見ても総時間が伸びないようにする。
        const sheetDeadline = Math.min(Date.now() + 3500, excelDeadline)
        // 前のシートがフォールバックで付けた内部キー。実スキルが取れても失わないよう退避する
        const prevMeta = skillYears
        const jsonRows = spanCellsToJson(cells, sheetDeadline)
        if (Date.now() > sheetDeadline) console.warn(`[Excel-json] TIMEOUT sheet="${sheetName}" 時間予算超過のため部分結果で打ち切り rows=${jsonRows.length}`)
        console.log(`[Excel-json] sheet="${sheetName}" totalRows=${jsonRows.length} rows=${JSON.stringify(jsonRows.slice(0, 10))}`)
        const syGrid = extractSkillYearsUnified(grid)
        const syCells = filterSkillYears(extractSkillYearsFromCells(cells, sheetDeadline))
        // 視覚エンジン（罫線・色・文字。明示スキル表と判定された場合のみ・失敗時は必ずnull）
        const syVisual = Date.now() > sheetDeadline ? null : await tryVisualSkillExtraction(bytes, sheetName, cells, sheetDeadline)
        // 案件系視覚リーダー（スキル表が無い案件履歴向け。縦結合セルで案件ブロック化→期間×tech区間union。
        // 信頼ゲート＝tech列2本以上＋案件3件以上＋結果3件以上を満たす時のみ非null）
        const syProject = (syVisual || Date.now() > sheetDeadline) ? null : extractSkillYearsVisualProject(cells, sheetDeadline)
        // 品質スコア比較（件数→skill_master照合の重み付き。同点は SpanCell 優先＝空間構造が正確）
        const countGrid = scoreSkillQuality(syGrid, _skillNameSet)
        const countCells = scoreSkillQuality(syCells, _skillNameSet)
        const countVisual = syVisual ? scoreSkillQuality(syVisual, _skillNameSet) : 0
        const countProject = syProject ? scoreSkillQuality(syProject, _skillNameSet) : 0
        if (countGrid > 0 || countCells > 0 || countVisual > 0 || countProject > 0) {
          // 明示スキル表（本人申告）を第一優先。tryVisualSkillExtraction は空行ブロック単位で
          // 'skill' 判定・罫線ボックス・列頻度3以上を満たす真の明示スキル表ブロックからしか
          // 非nullを返さないため、読めた時点でそれを最優先する（案件tech列×期間のunionより、
          // 本人が申告した「スキル歴N年」を優先するというユーザー方針）。
          if (syVisual && countVisual > 0) {
            skillYears = syVisual
            skillYears['_extractMethod'] = 60 // 視覚エンジン（明示スキル表・罫線色KV）勝者
          } else if (syProject && countProject >= countGrid) {
            // スキル表が無い案件履歴。案件系視覚リーダーが信頼ゲートを通り、gridと同等以上に
            // 取れた時は grid より優先（構造で読む方がノイズが少なく期間×tech対応も正確）。
            skillYears = syProject
            skillYears['_extractMethod'] = 61 // 視覚エンジン（案件ブロック区間union）勝者
          } else {
            skillYears = countCells >= countGrid ? syCells : syGrid
          }
          // cells ベースの _totalProjectMonths / _dateSpanMonths を常に保持（grid にはこの情報がない）
          if (syCells['_totalProjectMonths'] && !skillYears['_totalProjectMonths']) {
            skillYears['_totalProjectMonths'] = syCells['_totalProjectMonths']
          }
          if (syCells['_dateSpanMonths'] && !skillYears['_dateSpanMonths']) {
            skillYears['_dateSpanMonths'] = syCells['_dateSpanMonths']
          }
          // SpanCellベース勝者には経路コード50を付与（gridベースはUnified内で付与済み）
          if (skillYears['_extractMethod'] === undefined) skillYears['_extractMethod'] = 50
          // 勝者が syGrid(未フィルタ)の場合、案件期間の単純合算で「Excel=60年」等の非現実的な
          // 巨大値が残る実害があった（M.T型）。確定後に必ずフィルタを通し 40年超・ノイズ語を除外する。
          skillYears = filterSkillYears(skillYears)
          // 前のシートで拾った経験年数の材料を落とさない（このシートで取れた方を優先）
          for (const k of ['_totalProjectMonths', '_dateSpanMonths']) {
            if (!skillYears[k] && prevMeta[k]) skillYears[k] = prevMeta[k]
          }
          firstJsonRows = jsonRows
          const winner = (syVisual && countVisual > 0) ? 'visual'
            : (syProject && countProject >= countGrid) ? 'project'
            : (countCells >= countGrid ? 'cells' : 'grid')
          console.log(`[skillYears-pick] grid=${countGrid} cells=${countCells} visual=${countVisual} project=${countProject} winner=${winner}`)
        } else {
          console.log(`[skillYears-miss] sheet="${sheetName}" totalRows=${grid.length} head=${JSON.stringify(grid.slice(0, 3).map(r => r.slice(0, 8)))}`)
          if (!firstJsonRows) firstJsonRows = jsonRows
          // フォールバック: 列構造が崩れてスキル列・期間列を検出できない自由記述型の
          // 経歴書（ゲーム業界のプロジェクト単位の記述等）でも、案件ごとの「期間」セル単体
          // （例: "0年11ヶ月"）が jsonRows に残っていることがあるため、それらを合算する
          const fallbackMonths = sumStandaloneDurationValues(jsonRows)
          if (fallbackMonths > 0) {
            // 先に見たシートの内部キーは残す（後のシートで上書きしない）。
            // 実スキルは取れていないので、次のシートの探索は続く
            skillYears = { _totalProjectMonths: fallbackMonths, ...skillYears }
            firstJsonRows = jsonRows
            console.log(`[skillYears-fallback] sheet="${sheetName}" totalProjectMonths=${fallbackMonths}（単体期間セル合算）`)
          } else {
            // さらなるフォールバック: 「2016年5月〜2022年10月」のような日付範囲表記から
            // 在籍全体のスパンを概算する（外資コンサル系の職務経歴書等で使用）
            const spanMonths = estimateDateSpanMonthsFromRows(jsonRows)
            if (spanMonths && spanMonths > 0) {
              skillYears = { _dateSpanMonths: spanMonths, ...skillYears }
              firstJsonRows = jsonRows
              console.log(`[skillYears-fallback] sheet="${sheetName}" dateSpanMonths=${spanMonths}（日付スパン概算）`)
            }
          }
        }
      }
    }
    const text = texts.join('\n\n')
    // スキルサマリをjsonRowsから抽出
    const SKILL_SUMMARY_RE = /^スキルサマリ[ー]?$/
    let skillSummary: string | undefined
    if (firstJsonRows) {
      for (const row of firstJsonRows) {
        const key = Object.keys(row).find(k => SKILL_SUMMARY_RE.test(k.trim()))
        if (key && row[key]) { skillSummary = row[key]; break }
      }
    }
    return { text, skillYears, jsonRows: firstJsonRows, skillSummary, grid: firstGrid, links: allLinks.length > 0 ? allLinks : undefined, sheetPickedBy }
  } catch (e) {
    console.warn('[Excel] 抽出失敗', e)
    return { text: '', skillYears: {}, parseError: e instanceof Error ? e.message : String(e) }
  }
}

/** Excel(.xlsx/.xls)をCSVテキストに変換してクレンジング（最初の3シートまで） */
async function extractExcelText(base64: string): Promise<string> {
  const { text } = await extractExcelAll(base64)
  return text
}

/** 10秒タイムアウト付きfetch */
async function fetchWithTimeout(url: string, timeoutMs = 1800): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 統一入力パイプライン（設計書v4: ゾーンA〜E・T）
// メール添付・Drive単体ファイル・Sheetsリンク・Docsリンクの4系統を SourceEntry に
// 正規化し、これより下流には入力ソース別の分岐を置かない。
// ═══════════════════════════════════════════════════════════════════════════

/** ゾーンA: 正規化済み入力エントリ（全ソース共通・officeTextContents互換の上位集合） */
interface SourceEntry {
  entryId: number
  label: string
  content: string
  filename: string
  kind: 'excel' | 'word' | 'pdf' | 'text'
  origin: 'attachment' | 'drive' | 'sheets' | 'docs' | 'link'
  skillYears?: Record<string, number>
  attachment?: Attachment
  jsonRows?: Array<Record<string, string>>
  skillSummary?: string
  grid?: string[][]
  links?: { cell: string; url: string }[]
  totalProjectMonths?: number
  gidHint?: { gid: string; csvRows?: string[][] }
  sourceUrl?: string
  /** 名簿行エントリの場合のみ: 親エントリID */
  parentId?: number
  /** 名簿行エントリの場合のみ: 行の氏名（氏名照合ゲート・新規候補者化で使用） */
  rosterRowName?: string
  /**
   * 名簿行エントリの場合のみ: その行に書かれた本人の経歴書リンク（Google スプレッドシート等）。
   * リンク先を取り込めなくても（時間予算切れ・取得失敗）経歴書の場所としては正しいので
   * resume_url に使う。Visionary AI の名簿は1人1シートで、予算切れの人は経歴書なしで
   * 登録されていた（2026-11-24〜12-02 控え: 65人中60人が resume_url なし・全員リンクあり）
   */
  rowLinkUrl?: string
}

/**
 * ゾーンT: エントリ台帳。各エントリのステージコード列と不変条件違反を記録する。
 * 台帳の最終コードが「どこでこけたか」を示す。全ログに [trace:rid] を統一装着し、
 * Supabaseログで1通の全行程をgrep一発で追えるようにする。
 */
function createLedger(rid: string) {
  const rows: { entryId: number | null; code: string; detail?: string }[] = []
  const violations: string[] = []
  let seq = 0
  return {
    rid,
    nextEntryId(): number { seq += 1; return seq },
    log(entryId: number | null, code: string, detail?: string) {
      rows.push({ entryId, code, detail })
      console.log(`[trace:${rid}] [${code}]${entryId != null ? ` entry=${entryId}` : ''}${detail ? ` ${detail}` : ''}`)
    },
    /** 不変条件違反（サイレント失敗の検出器）。処理は止めず記録のみ */
    violate(code: string, detail?: string) {
      violations.push(detail ? `${code}(${detail.slice(0, 120)})` : code)
      console.warn(`[trace:${rid}] [${code}] INVARIANT VIOLATION ${detail ?? ''}`)
    },
    /** 候補者割当エントリの台帳＋メール全体サマリーを raw_profile.pipeline_trace 用に直列化（8KB上限） */
    serializeTrace(assignedEntryIds: number[]): Record<string, unknown> | undefined {
      const byEntry = new Map<number, string[]>()
      for (const r of rows) {
        if (r.entryId == null) continue
        const list = byEntry.get(r.entryId) ?? []
        list.push(r.detail ? `${r.code}(${r.detail.slice(0, 60)})` : r.code)
        byEntry.set(r.entryId, list)
      }
      // メール単位の行は少数なので、添付インベントリだけはファイル名が切れないよう長めに残す
      const emailCodes = rows.filter(r => r.entryId == null)
        .map(r => (r.detail ? `${r.code}(${r.detail.slice(0, r.code === 'A-ATT-INVENTORY' ? 400 : 60)})` : r.code))
      const trace: Record<string, unknown> = {
        assigned: Object.fromEntries(
          assignedEntryIds.filter(id => byEntry.has(id)).map(id => [id, byEntry.get(id)]),
        ),
        summary: Object.fromEntries(
          [...byEntry.entries()].map(([id, codes]) => [id, codes[codes.length - 1]]),
        ),
        emailCodes,
        invariantViolations: violations,
      }
      if (rows.length === 0 && violations.length === 0) return undefined
      const json = JSON.stringify(trace)
      if (json.length <= 8192) return trace
      const compact = { summary: trace.summary, emailCodes: emailCodes.slice(-40), invariantViolations: violations, truncated: true }
      return JSON.stringify(compact).length <= 8192 ? compact : { invariantViolations: violations, truncated: true }
    },
    get invariantViolations(): string[] { return violations },
  }
}
type Ledger = ReturnType<typeof createLedger>

/** content-disposition ヘッダから実ファイル名を取得（Drive経路の既存手法を全ソースへ共通化） */
function filenameFromDisposition(res: Response): string | null {
  const cd = res.headers.get('content-disposition') ?? ''
  // RFC 6266: filename* があればそちらが正。postory は `filename="download"; filename*=UTF-8''<本名>`
  // の順で返すため、前から1つ目を取ると全員「download」になる（2026-11-27 実物で確認）
  const m = cd.match(/filename\*=(?:UTF-8'')?["']?([^"';\n]+)["']?/i) ?? cd.match(/filename=["']?([^"';\n]+)["']?/i)
  if (!m) return null
  let name: string
  try { name = decodeURIComponent(m[1].trim()) } catch { name = m[1].trim() }
  // Google Driveは日本語ファイル名を生のUTF-8バイト列のままヘッダに載せることがあり、
  // fetchのヘッダ読み出し（latin1解釈）で「ã‚¢ã‚¤ã‚¹…」型の文字化けになる（実リンク検証で発見）。
  // latin1域の文字を含み日本語を含まない場合のみ latin1→UTF-8 再デコードを試し、
  // 正当なUTF-8として日本語が復元できた場合に限り置き換える
  if (/[\u0080-\u00ff]/.test(name) && !/[\u3000-\u9fff\uff00-\uffef]/.test(name)) {
    try {
      const redecoded = new TextDecoder('utf-8', { fatal: true })
        .decode(Uint8Array.from(name, c => c.charCodeAt(0) & 0xff))
      if (/[\u3000-\u9fff\uff00-\uffef]/.test(redecoded)) name = redecoded
    } catch { /* 正当なUTF-8でなければ化けていない通常のlatin1名としてそのまま */ }
  }
  return name
}

/** ゾーンA: 本文から Google 系リンクを3種類、独立に検出（ID単位で重複排除） */
function detectGoogleLinks(body: string): {
  sheets: { id: string; gid: string }[]
  docs: { id: string }[]
  drive: { id: string; index: number }[]
} {
  const sheets: { id: string; gid: string }[] = []
  const seenSheets = new Set<string>()
  for (const m of body.matchAll(/https:\/\/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]{25,})[^\s]*/g)) {
    if (seenSheets.has(m[1])) continue
    seenSheets.add(m[1])
    // gid は「?gid=」「&gid=」だけでなくシートタブURLの「#gid=」（ハッシュ形式）でも指定される
    const gidMatch = m[0].match(/[?&#]gid=(\d+)/)
    sheets.push({ id: m[1], gid: gidMatch ? gidMatch[1] : '0' })
  }
  const docs: { id: string }[] = []
  const seenDocs = new Set<string>()
  for (const m of body.matchAll(/https:\/\/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]{25,})/g)) {
    if (seenDocs.has(m[1])) continue
    seenDocs.add(m[1])
    docs.push({ id: m[1] })
  }
  const drive: { id: string; index: number }[] = []
  const seenDrive = new Set<string>()
  for (const m of body.matchAll(/https:\/\/drive\.google\.com\/(?:file\/d\/|open\?id=)([a-zA-Z0-9_-]{25,})/g)) {
    if (seenDrive.has(m[1])) continue
    seenDrive.add(m[1])
    drive.push({ id: m[1], index: m.index ?? 0 })
  }
  return { sheets, docs, drive }
}

/**
 * gid照合用フィンガープリント: gid指定CSVを取得して2D配列化する。
 * エクスポートXLSXにはGoogleのgidが含まれないため、このCSV（=送信者が指したタブの中身）を
 * XLSX内の各シートと突き合わせて対象シートを特定する。XLSX失敗時の保険テキストも兼ねる。
 */
async function fetchCsvFingerprint(id: string, gid: string): Promise<{ rows: string[][]; raw: string } | null> {
  try {
    const res = await fetchWithTimeout(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`)
    if (!res.ok) return null
    const raw = await res.text()
    // レート制限・権限なしのHTMLページはCSVとして扱わない
    if (/^\s*</.test(raw) || /text\/html/.test(res.headers.get('content-type') ?? '')) return null
    // 引用符内の改行・カンマ・""エスケープに対応した1パスCSVパース。
    // 行分割を先にやると「"シメイ\n氏名"」のような複数行セルが壊れてゴミセルになり、
    // gidフィンガープリント照合のスコアが実データで届かない実害があった（実リンク検証で発見）
    const rows: string[][] = []
    let cells: string[] = []
    let cur = ''
    let inQuote = false
    for (let i = 0; i < raw.length && rows.length < 200; i++) {
      const ch = raw[i]
      if (inQuote) {
        if (ch === '"') {
          if (raw[i + 1] === '"') { cur += '"'; i++ }  // "" は引用符1個
          else inQuote = false
        } else cur += ch
      } else if (ch === '"') {
        inQuote = true
      } else if (ch === ',') {
        cells.push(cur); cur = ''
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && raw[i + 1] === '\n') i++
        cells.push(cur); cur = ''
        rows.push(cells); cells = []
      } else cur += ch
    }
    if (cur !== '' || cells.length > 0) { cells.push(cur); rows.push(cells) }
    return { rows, raw }
  } catch { return null }
}

const XLSX_EXPORT_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const DOCX_EXPORT_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const DRIVE_SKIP_KEYWORDS = ['ポートフォリオ', '作品集', 'portfolio', 'Portfolio']

/**
 * GoogleのエクスポートAPIはレート制限・権限なし時も HTTP 200 で HTMLページを返すため、
 * res.ok だけでは検知できない（HTMLを経歴書として保存する事故になる）。
 * xlsx/docx は zip形式＝先頭が "PK" であることを利用して実体を検証する。
 */
function looksLikeZipBytes(ab: ArrayBuffer): boolean {
  const b = new Uint8Array(ab.slice(0, 2))
  return b.length >= 2 && b[0] === 0x50 && b[1] === 0x4B
}

/** ゾーンA①: Sheetsリンク → XLSX本流（bytes保持）・CSVは照合用フィンガープリント＋保険 */
async function fetchSheetsEntry(link: { id: string; gid: string }, ledger: Ledger): Promise<SourceEntry | null> {
  const entryId = ledger.nextEntryId()
  const fp = await fetchCsvFingerprint(link.id, link.gid)
  const sourceUrl = `https://docs.google.com/spreadsheets/d/${link.id}/edit#gid=${link.gid}`
  try {
    const res = await fetchWithTimeout(`https://docs.google.com/spreadsheets/d/${link.id}/export?format=xlsx`, 1800)
    if (res.ok) {
      const ab = await res.arrayBuffer()
      if (!looksLikeZipBytes(ab)) {
        // レート制限・権限なしのHTMLページ。catch節でA-FETCH-FAILを記録しCSV保険へフォールバック
        throw new Error('xlsxがHTML応答(レート制限/権限なし)')
      }
      const b64 = arrayBufferToBase64(ab)
      const filename = filenameFromDisposition(res) ?? `GoogleSheet_${link.id}.xlsx`
      ledger.log(entryId, 'A-XLSX-OK', `${filename} ${Math.round(b64.length * 3 / 4 / 1024)}KB`)
      return {
        entryId, label: `Googleスプレッドシート(${filename})`, content: '', filename,
        kind: 'excel', origin: 'sheets',
        attachment: { data: b64, mimeType: XLSX_EXPORT_MIME, name: filename.endsWith('.xlsx') ? filename : `${filename}.xlsx` },
        gidHint: { gid: link.gid, csvRows: fp?.rows },
        sourceUrl,
      }
    }
    ledger.log(entryId, 'A-FETCH-FAIL', `sheets xlsx status=${res.status}`)
  } catch (e) { ledger.log(entryId, 'A-FETCH-FAIL', `sheets xlsx ${e instanceof Error ? e.message : String(e)}`) }
  // 保険: CSVテキスト（旧本流・bytesなしのためStorage候補にはならない）
  if (fp && fp.raw.trim()) {
    ledger.log(entryId, 'A-CSV-FB', `sheets ${link.id}`)
    const sy = extractSkillYearsFromSheetData(fp.rows)
    return {
      entryId, label: `Googleスプレッドシート(${link.id})`, content: fp.raw,
      filename: `GoogleSheet_${link.id}.csv`, kind: 'text', origin: 'sheets',
      skillYears: Object.keys(sy).length > 0 ? sy : undefined,
      sourceUrl,
    }
  }
  return null
}

/** ゾーンA②: Docsリンク → DOCX本流（bytes保持）・txtは保険 */
async function fetchDocsEntry(link: { id: string }, ledger: Ledger): Promise<SourceEntry | null> {
  const entryId = ledger.nextEntryId()
  const sourceUrl = `https://docs.google.com/document/d/${link.id}/edit`
  try {
    const res = await fetchWithTimeout(`https://docs.google.com/document/d/${link.id}/export?format=docx`, 1800)
    if (res.ok) {
      const ab = await res.arrayBuffer()
      if (!looksLikeZipBytes(ab)) throw new Error('docxがHTML応答(レート制限/権限なし)')
      const b64 = arrayBufferToBase64(ab)
      const filename = filenameFromDisposition(res) ?? `GoogleDoc_${link.id}.docx`
      ledger.log(entryId, 'A-DOCX-OK', filename)
      return {
        entryId, label: `Googleドキュメント(${filename})`, content: '', filename,
        kind: 'word', origin: 'docs',
        attachment: { data: b64, mimeType: DOCX_EXPORT_MIME, name: filename.endsWith('.docx') ? filename : `${filename}.docx` },
        sourceUrl,
      }
    }
    ledger.log(entryId, 'A-FETCH-FAIL', `docs docx status=${res.status}`)
  } catch (e) { ledger.log(entryId, 'A-FETCH-FAIL', `docs docx ${e instanceof Error ? e.message : String(e)}`) }
  // 保険: txtエクスポート（旧本流）
  try {
    const res = await fetchWithTimeout(`https://docs.google.com/document/d/${link.id}/export?format=txt`, 1800)
    if (res.ok && !/text\/html/.test(res.headers.get('content-type') ?? '')) {
      ledger.log(entryId, 'A-TXT-FB', `docs ${link.id}`)
      return {
        entryId, label: `Googleドキュメント(${link.id})`, content: await res.text(),
        filename: `GoogleDoc_${link.id}.txt`, kind: 'text', origin: 'docs', sourceUrl,
      }
    }
    ledger.log(entryId, 'A-FETCH-FAIL', `docs txt status=${res.status}`)
  } catch (e) { ledger.log(entryId, 'A-FETCH-FAIL', `docs txt ${e instanceof Error ? e.message : String(e)}`) }
  return null
}

/** ゾーンA③: Drive単体ファイルリンク（旧fetchGoogleLinksのDrive経路を移植・bytesを保持） */
async function fetchDriveEntry(link: { id: string; index: number }, body: string, ledger: Ledger): Promise<SourceEntry | null> {
  // ポートフォリオ等、経歴書以外のファイルはスキップ（リンク直前150文字で判定・既存動作）
  const preceding = body.slice(Math.max(0, link.index - 150), link.index)
  if (DRIVE_SKIP_KEYWORDS.some(kw => preceding.includes(kw))) {
    ledger.log(null, 'A-SKIP-PORTFOLIO', `drive ${link.id}`)
    return null
  }
  const entryId = ledger.nextEntryId()
  const sourceUrl = `https://drive.google.com/file/d/${link.id}/view`
  try {
    const res = await fetchWithTimeout(`https://drive.google.com/uc?export=download&id=${link.id}`, 1800)
    return await fileEntryFromResponse(res, {
      entryId, sourceUrl, origin: 'drive', tag: 'drive', labelPrefix: 'Drive', fallbackName: `drive_${link.id}`,
    }, ledger)
  } catch (e) {
    ledger.log(entryId, 'A-FETCH-FAIL', `drive ${e instanceof Error ? e.message : String(e)}`)
    return null
  }
}

/**
 * ファイルを直接返すダウンロード応答を経歴書エントリにする（Drive と配信サービスの直リンクで共有）。
 * HTML 応答（権限なし・確認ページ・期限切れ）は経歴書として取り込まない。
 * application/octet-stream で返すサービスがある（postory）ので、型が曖昧なときは
 * ファイル名の拡張子と中身（xlsx/docx は zip＝先頭 "PK"、PDF は "%PDF"）で決める。
 */
async function fileEntryFromResponse(
  res: Response,
  o: { entryId: number; sourceUrl: string; origin: SourceEntry['origin']; tag: string; labelPrefix: string; fallbackName: string },
  ledger: Ledger,
): Promise<SourceEntry | null> {
  const { entryId, sourceUrl, origin, tag, labelPrefix } = o
  if (!res.ok) { ledger.log(entryId, 'A-FETCH-FAIL', `${tag} status=${res.status}`); return null }
  const ct = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (ct === 'text/html') {
    // レート制限・権限なし・ウイルススキャン確認ページ等。HTMLをテキスト経歴書として取り込まない
    ledger.log(entryId, 'A-FETCH-FAIL', `${tag}がHTML応答(レート制限/権限/確認ページ)`)
    return null
  }
  const filename = filenameFromDisposition(res) ?? o.fallbackName
  if (ct.startsWith('text/') || ct.includes('csv')) {
    ledger.log(entryId, 'A-DRIVE-OK', `${tag} text ${filename}`)
    return { entryId, label: `${labelPrefix}ファイル(${filename})`, content: await res.text(), filename, kind: 'text', origin, sourceUrl }
  }
  const ab = await res.arrayBuffer()
  const head = new Uint8Array(ab.slice(0, 4))
  const isZip = looksLikeZipBytes(ab)
  const isPdfBytes = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46
  const isPdf = ct.includes('pdf') || /\.pdf$/i.test(filename) || isPdfBytes
  const isExcel = EXCEL_MIME.includes(ct) || ct.includes('spreadsheet') || ct.includes('excel') || /\.(xls[xmb]?|ods)$/i.test(filename)
  const isWord = WORD_MIME.includes(ct) || ct.includes('msword') || ct.includes('wordprocessingml') || /\.(doc[xm]?)$/i.test(filename)
  if (isPdf) {
    ledger.log(entryId, 'A-DRIVE-OK', `${tag} pdf ${filename}`)
    return { entryId, label: `${labelPrefix} PDF(${filename})`, content: '', filename, kind: 'pdf', origin, attachment: { data: arrayBufferToBase64(ab), mimeType: 'application/pdf', name: filename }, sourceUrl }
  }
  if (isExcel || isWord) {
    // 型の名乗りは Office でも中身が HTML のことがある（期限切れページ）。xlsx/docx は zip なので確かめる。
    // 古い .xls/.doc は zip ではないので、拡張子が新形式のときだけ見る
    if (/\.(xlsx|xlsm|docx)$/i.test(filename) && !isZip) {
      ledger.log(entryId, 'A-FETCH-FAIL', `${tag} 中身がzipでない ${filename}`)
      return null
    }
    const mimeType = ct && ct !== 'application/octet-stream' ? ct : (isExcel ? XLSX_EXPORT_MIME : DOCX_EXPORT_MIME)
    ledger.log(entryId, 'A-DRIVE-OK', `${tag} ${isExcel ? 'excel' : 'word'} ${filename}`)
    return {
      entryId, label: `${labelPrefix} ${isExcel ? 'Excel' : 'Word'}(${filename})`, content: '', filename,
      kind: isExcel ? 'excel' : 'word', origin,
      attachment: { data: arrayBufferToBase64(ab), mimeType, name: filename },
      sourceUrl,
    }
  }
  ledger.log(entryId, 'A-FETCH-FAIL', `${tag} 未対応タイプ(${ct}) ${filename}`)
  return null
}

/**
 * 配信サービスの「資料ダウンロード」直リンク（2026-11-27）。
 *
 * Visionary AI の配信（postory）は経歴書を添付せず、本文の末尾に
 *   資料ダウンロード
 *   * 職務経歴書_<イニシャル>_<最寄駅>.xlsx <https://postory.visionary-jp.com/api/materials/<64桁hex>>
 * とだけ書く。リダイレクトではなく**その URL が xlsx 本体を返す**ので、
 * resolveResumeShortLinks（Google に着くリダイレクトだけを追う）では拾えず、経歴書なしで登録されていた。
 * 同じメールに配信停止リンク（unsubscribe.resend.com）も並ぶので、**形を決め打ちで**拾う
 * （ドメインだけで広く拾わない。配信停止を踏むと取引先からのメールが止まる）。
 */
// ⚠ 1行で書くこと（RESUME_LINK_CONTEXT_RE のコメント参照）
const DIRECT_FILE_CONTEXT_RE = /資料ダウンロード/
// ⚠ 1行で書くこと（RESUME_LINK_CONTEXT_RE のコメント参照）
const DIRECT_FILE_LINK_RE = /https:\/\/postory\.[a-z0-9-]+(?:\.[a-z0-9-]+)+\/api\/materials\/[0-9a-f]{32,128}(?![0-9a-z])/gi

/** 本文中の直リンク（DIRECT_FILE_LINK_RE）を重複なく最大 max 件返す。純関数 */
function detectDirectFileLinks(body: string, max = 3): string[] {
  const out: string[] = []
  for (const m of body.matchAll(DIRECT_FILE_LINK_RE)) {
    const url = m[0]
    if (NEVER_FOLLOW_RE.test(url) || out.includes(url)) continue
    out.push(url)
    if (out.length >= max) break
  }
  return out
}

/** ゾーンA④: 配信サービスの直リンク → ファイル本体 */
async function fetchDirectFileEntry(url: string, ledger: Ledger): Promise<SourceEntry | null> {
  const entryId = ledger.nextEntryId()
  try {
    const res = await fetchWithTimeout(url, 1800)
    return await fileEntryFromResponse(res, {
      entryId, sourceUrl: url, origin: 'link', tag: 'link', labelPrefix: 'リンク', fallbackName: `link_${url.slice(-12)}`,
    }, ledger)
  } catch (e) {
    ledger.log(entryId, 'A-FETCH-FAIL', `link ${e instanceof Error ? e.message : String(e)}`)
    return null
  }
}

/**
 * ゾーンB: gidフィンガープリント照合 — CSV（送信者が指したタブ）の先頭セル群と
 * XLSX各シートの先頭グリッドを突き合わせ、一致したシート名を返す。
 * 8割以上一致した場合のみ認定（偶然一致の誤爆防止）。照合不能なら null（キーワードソートに落ちる）。
 */
function matchSheetByFingerprint(
  sheetHeads: { name: string; head: string[][] }[],
  csvRows: string[][],
): string | null {
  const fpCells = csvRows.slice(0, 5).flat().map(c => c.trim()).filter(c => c.length >= 2).slice(0, 20)
  if (fpCells.length < 3) return null
  let best: { name: string; score: number } | null = null
  for (const sheet of sheetHeads) {
    const sheetCells = new Set(sheet.head.flat().map(c => (c ?? '').trim()).filter(Boolean))
    const score = fpCells.filter(c => sheetCells.has(c)).length
    if (score > (best?.score ?? 0)) best = { name: sheet.name, score }
  }
  return best && best.score >= Math.ceil(fpCells.length * 0.8) ? best.name : null
}

/** ゾーンB: kind別ディスパッチ — bytesを持つエントリを2関数（extractExcelAll/extractWordText）で抽出 */
async function extractEntry(entry: SourceEntry, ledger: Ledger): Promise<SourceEntry> {
  if (!entry.attachment?.data) return entry
  if (entry.kind === 'excel') {
    const { text, skillYears, jsonRows, skillSummary, parseError, grid, links, sheetPickedBy } =
      await extractExcelAll(entry.attachment.data, { gidCsvRows: entry.gidHint?.csvRows })
    if (sheetPickedBy === 'gid') ledger.log(entry.entryId, 'B-SHEET-GID')
    if (parseError) ledger.log(entry.entryId, 'B-PARSE-ERR', parseError.slice(0, 80))
    else ledger.log(entry.entryId, text.trim() ? 'B-EXTRACT-OK' : 'B-EXTRACT-EMPTY', `t=${text.length} sy=${Object.keys(skillYears).filter(k => !k.startsWith('_')).length}`)
    // どの抽出Methodがスキル年数を出したか（10=列型 15=項番 16=複数年数列 17=KVブロック 20=近接探索 30=数値一覧）。
    // pipeline_trace に残り、「Method 2（最後の受け皿）比率の上昇=上流の劣化」を後から観測できる
    if (typeof skillYears['_extractMethod'] === 'number') {
      ledger.log(entry.entryId, 'B-SY-METHOD', `M${skillYears['_extractMethod']}`)
    }
    if (links && links.length > 0) ledger.log(entry.entryId, 'B-LINKS', `${links.length}件`)
    return {
      ...entry, content: text,
      skillYears: Object.keys(skillYears).length > 0 ? skillYears : undefined,
      jsonRows: jsonRows && jsonRows.length > 0 ? jsonRows : undefined,
      skillSummary, grid, links,
    }
  }
  if (entry.kind === 'word') {
    const { text: rawText, totalProjectMonths, skillYears, grid, links } = await extractWordText(entry.attachment.data)
    const text = rawText.trim() ? cleanseWordText(rawText) : ''
    ledger.log(entry.entryId, text ? 'B-EXTRACT-OK' : 'B-EXTRACT-EMPTY', `t=${text.length}`)
    if (typeof skillYears?.['_extractMethod'] === 'number') {
      ledger.log(entry.entryId, 'B-SY-METHOD', `M${skillYears['_extractMethod']}`)
    }
    if (links && links.length > 0) ledger.log(entry.entryId, 'B-LINKS', `${links.length}件`)
    return { ...entry, content: text, totalProjectMonths, skillYears, grid, links }
  }
  if (entry.kind === 'pdf') {
    const pdfText = await extractPdfText(entry.attachment.data)
    ledger.log(entry.entryId, pdfText.trim() ? 'B-EXTRACT-OK' : 'B-EXTRACT-EMPTY', `pdf t=${pdfText.length}`)
    return { ...entry, content: pdfText.slice(0, 8000) }
  }
  return entry
}

/**
 * 経歴書を指していそうな文脈か（URLの前後にスキルシート等の語があるか）。
 * 短縮URL・配信サービスの追跡URLを辿ってよいかの唯一の判断材料。
 */
// ⚠ 1行で書くこと。sync_extractors.mjs の extractConst は**単一行の const しか拾えない**ため、
//    改行して書くと生成JSが `const X =` で終わって構文エラーになる（2026-09-23 に踏んだ）
const RESUME_LINK_CONTEXT_RE = /スキルシート|スキル\s*シート|経歴書|技術経歴|職務経歴|レジュメ|skill\s*sheet|プロフィールシート|要員情報|人材情報/i

/**
 * **絶対に辿ってはいけない**URL。押した時点で相手側に副作用が出る。
 *
 * 配信サービスの追跡ドメインは、経歴書リンクと配信停止リンクが**同じドメイン**で同居する。
 * 文脈だけに頼ると、経歴書のつもりで配信停止を踏んで**取引先からのメールが止まる**。
 * URL自体と、その前後の文言の両方で弾く。
 */
// ⚠ 1行で書くこと（RESUME_LINK_CONTEXT_RE のコメント参照）
// ⚠ 日本語は助詞が入る。「配信停止」だけを見ていると「配信**を**停止」を素通りする
//    （テストで実際に捕まえた）。語の間に数文字の隙間を許すこと。
//    取りこぼす側（辿らない）に倒れるのは構わない。踏む側に倒れると取引先のメールが止まる。
const NEVER_FOLLOW_RE = /(unsubscribe|opt[-_]?out|optout|remove|cancel|delete|withdraw|reject|deny|approve|confirm|配信[^。\n]{0,8}(停止|解除|中止|不要)|(購読|受信|メール)[^。\n]{0,6}(解除|停止|拒否)|退会|解約)/i

/** 既に Google のリンクか（既存経路がそのまま拾うので辿る必要がない） */
const GOOGLE_LINK_RE = /^https:\/\/(?:docs|drive)\.google\.com\//i

// 経歴書が置かれることのないサービス。営業の署名で経歴書の近くに並ぶため文脈判定をすり抜ける。
// 実測（控え7日）で line.me だけで249件拾っており、1通3件までの枠を食い潰していた。
// ⚠ 1行で書くこと（RESUME_LINK_CONTEXT_RE のコメント参照）
const NEVER_RESUME_HOST_RE = /^https?:\/\/(?:[a-z0-9-]+\.)*(?:line\.me|lin\.ee|twitter\.com|x\.com|facebook\.com|fb\.com|instagram\.com|youtube\.com|youtu\.be|wantedly\.com|note\.com|linkedin\.com)\//i

/**
 * この短縮URL・追跡URLを辿ってよいか（2026-09-23）。
 *
 * **ここが配信停止を踏まないための門番。** 判断を1か所の純関数に閉じてテストで固定する。
 *
 * 辿ってよい条件（すべて満たすこと）:
 *   ① Google のリンクではない（Googleなら既存経路が拾う）
 *   ② URL自体に副作用の匂いが無い（unsubscribe / 配信停止 / approve / delete …）
 *   ③ 経歴書が置かれないサービスではない（LINE・SNS。署名で経歴書の近くに並ぶ）
 *   ④ 周辺の文言に経歴書の手がかりがある（スキルシート・経歴書・レジュメ …）
 *   ⑤ 周辺の文言に副作用の匂いが無い
 *
 * ③④を両方見るのは、配信サービスの追跡ドメインでは
 * **経歴書リンクと配信停止リンクが同じドメインに同居する**ため。
 * URLの形だけでは見分けられず、踏むと取引先からのメールが止まる。
 *
 * @param url    候補のURL
 * @param around URLの前後（±120文字程度）の本文
 */
function shouldFollowResumeLink(url: string, around: string): boolean {
  if (!url || GOOGLE_LINK_RE.test(url)) return false
  if (NEVER_FOLLOW_RE.test(url)) return false
  if (NEVER_RESUME_HOST_RE.test(url)) return false
  if (!RESUME_LINK_CONTEXT_RE.test(around)) return false
  if (NEVER_FOLLOW_RE.test(around)) return false
  return true
}

/**
 * 短縮URL・配信サービスの追跡URLを辿って、その先の Google リンクを取り出す（2026-09-23）。
 *
 * ■ なぜ要るか（実測・直近7日 7,862通）
 *   「経歴書の文脈」のURL 2,920件のうち **1,079件(37%) が未対応ドメイン**だった。
 *   最大は bit.ly 365件、次いで配信サービスのクリック追跡（cuenote・awstrack・hm-f.jp 等）。
 *
 *   未対応URLを39件実際に辿ったところ、**34件(87%) が docs/drive.google.com に着いた**。
 *     bit.ly              → docs.google.com
 *     f.bmb.jp            → drive.google.com
 *     cuenote クリック追跡  → docs.google.com
 *     awstrack(SES追跡)    → docs.google.com
 *   つまり **1回リダイレクトを追うだけで既存の Google 取得経路にそのまま乗る**。
 *   新しいダウンローダは要らない。
 *
 * ■ 安全側に倒していること
 *   ・経歴書の文脈があるURLしか辿らない（本文中の全URLを踏みに行かない）
 *   ・配信停止・承認・削除の匂いがするURL／文言は**辿らない**（NEVER_FOLLOW_RE）
 *   ・辿った先が Google 以外なら捨てる（実体は取りに行かない）
 *   ・1通あたり MAX_FOLLOW 件まで。edge の時間予算（deadline）も見る
 *   ・実体は受け取らない（Range: bytes=0-0）。欲しいのは Location ヘッダだけ
 *
 * @returns 見つかった Google URL の配列（本文に追記して detectGoogleLinks に渡す）
 */
async function resolveResumeShortLinks(
  body: string,
  ledger: Ledger,
  deadline = 0,
): Promise<string[]> {
  const MAX_FOLLOW = 3
  const MAX_HOPS = 4
  const HOP_TIMEOUT_MS = 1500
  const GOOGLE_HOST_RE = GOOGLE_LINK_RE

  const targets: string[] = []
  const seen = new Set<string>()
  for (const m of body.matchAll(/https?:\/\/[^\s"'<>）」】、,]+/g)) {
    const url = m[0]
    if (seen.has(url)) continue
    const around = body.slice(Math.max(0, (m.index ?? 0) - 120), (m.index ?? 0) + 120)
    if (!shouldFollowResumeLink(url, around)) continue
    seen.add(url)
    targets.push(url)
    if (targets.length >= MAX_FOLLOW) break
  }
  if (targets.length === 0) return []

  const found: string[] = []
  for (const start of targets) {
    if (deadline > 0 && Date.now() > deadline) {
      ledger.log(null, 'A-REDIR-BUDGET', '時間予算で打ち切り')
      break
    }
    let cur = start
    let landed: string | null = null
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), HOP_TIMEOUT_MS)
      let res: Response
      try {
        res = await fetch(cur, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          // 実体は要らない。Location ヘッダだけが欲しい
          headers: { Range: 'bytes=0-0' },
        })
      } catch (e) {
        ledger.log(null, 'A-REDIR-FAIL', `${start.slice(0, 40)} ${e instanceof Error ? e.message : ''}`)
        break
      } finally {
        clearTimeout(timer)
      }
      const loc = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && loc) {
        let next: string
        try { next = new URL(loc, cur).toString() } catch { break }
        if (NEVER_FOLLOW_RE.test(next)) break       // 転送先が配信停止なら追わない
        if (GOOGLE_HOST_RE.test(next)) { landed = next; break }
        cur = next
        continue
      }
      break                                          // リダイレクトで終わらなければ対象外
    }
    if (landed) {
      found.push(landed)
      ledger.log(null, 'A-REDIR-OK', `${start.slice(0, 32)} → ${landed.slice(0, 48)}`)
    }
  }
  return found
}

/** ゾーンA+B: 本文中のGoogle系リンクを統一エントリとして取得・抽出するオーケストレータ */
async function collectGoogleEntries(body: string, ledger: Ledger, deadline = 0, rawHtml = ''): Promise<SourceEntry[]> {
  const out: SourceEntry[] = []
  // リンク先取得は外部への同期HTTP。edge の実質制限(~6秒)内に収めるため deadline を超えたら
  // 残りのリンクは取りに行かず打ち切る（リンクは本文に残るので後段/再解析で拾える）。
  const overBudget = () => deadline > 0 && Date.now() > deadline

  // ⚠ 配信サービスの直リンク（その人の経歴書そのもの）は**最初に**取る（2026-12-01）。
  //   以前は Google リンクの後ろに回していた。Visionary AI のメールは本文に
  //   「弊社プロパー一覧」（69人の名簿シート）のリンクも並ぶので、そちらで 1.5秒の予算を
  //   使い切り、本人の経歴書が毎回「A-LINK-BUDGET(link打ち切り)」で落ちていた
  //   （控えの実測: 11/25〜11/30 の Visionary AI 9人のうち経歴書が取れたのは1人）。
  //   本人の経歴書は名簿より価値が高いので先に取る。1件ごとの上限は fetchDirectFileEntry の 1.8秒。
  // 直リンクは HTML の href にしか無いことがある（postory は表示文字がファイル名だけ）。
  // stripHtml は <a> を落とすので、HTML 原文からも探す
  // ただし HTML 原文は引用を切る前なので、切った後の本文に「資料ダウンロード」が残るときだけ見る
  // （他社の返信が引用した Visionary のメールから、別人の経歴書を取らないため）
  const directSrc = DIRECT_FILE_CONTEXT_RE.test(body) ? `${body}\n${rawHtml}` : body
  for (const url of detectDirectFileLinks(directSrc)) {
    if (overBudget()) { ledger.log(null, 'A-LINK-BUDGET', 'link打ち切り'); break }
    const e = await fetchDirectFileEntry(url, ledger)
    if (e) out.push(await extractEntry(e, ledger))
  }

  // 短縮URL・配信サービスの追跡URLの先にある Google リンクを本文に足してから解析する。
  // 実測で未対応URLの87%がここで拾える（resolveResumeShortLinks のコメント参照）
  const viaRedirect = await resolveResumeShortLinks(body, ledger, deadline)
  const links = detectGoogleLinks(viaRedirect.length > 0 ? `${body}\n${viaRedirect.join('\n')}` : body)
  for (const s of links.sheets) {
    if (overBudget()) { ledger.log(null, 'A-LINK-BUDGET', 'sheets打ち切り'); break }
    const e = await fetchSheetsEntry(s, ledger)
    if (e) out.push(await extractEntry(e, ledger))
  }
  for (const d of links.docs) {
    if (overBudget()) { ledger.log(null, 'A-LINK-BUDGET', 'docs打ち切り'); break }
    const e = await fetchDocsEntry(d, ledger)
    if (e) out.push(await extractEntry(e, ledger))
  }
  for (const dr of links.drive) {
    if (overBudget()) { ledger.log(null, 'A-LINK-BUDGET', 'drive打ち切り'); break }
    const e = await fetchDriveEntry(dr, body, ledger)
    if (e) out.push(await extractEntry(e, ledger))
  }
  return out
}

/**
 * 名簿の氏名列の値として妥当か。
 * 縦型経歴書ではラベル列（生年月日/学歴/期間/作業概要…）や日付・技術用語が
 * 「氏名」と同じ列に並ぶため、これらを人名と誤認すると経歴書1枚を名簿と誤検出し、
 * ゴミ候補者（「要件定義」「1989年4月」等）を大量登録する実害があった（ローカルテストで検出）。
 */
function looksLikeRosterName(s: string): boolean {
  const t = s.trim()
  if (t.length < 1 || t.length > 25) return false
  // 経歴書・スキルシートの見出し語/セクション語は人名ではない。
  // 「年　数」「期　間」のような全角スペース入り見出しがすり抜けた実害があるため、
  // 判定はスペースを除去した文字列に対して行う（eyebrains 2026-08-05）
  const tNoSpace = t.replace(/[　 ]/g, '')
  // 職務経歴書の学歴欄の学校名（早稲田大学/愛知県立刈谷工科高等学校（三年制） 等）を
  // 名簿の人材行と誤認して人材登録した実害（2026-08-08 ブライトスター経歴書で量産）。
  // 「学」1字の人名（中村 学 等）は含まれないので誤爆しない
  if (/大学|高等学校|高校|学院|学校|短大|専門学校|学部|学科|卒業|入学|中退|大卒|高卒|院卒|専卒/.test(tNoSpace)) return false
  // 「勤務地」「場所」「常駐先」は案件表の列見出し。個人スキルシートの勤務地列を氏名列と
  // 誤認し、勤務地の駅名を人材として登録した実害（2026-08-10 トリニタス）
  // 「顧客」は経歴書の顧客欄セルが氏名列に並ぶと、取引先企業名の幽霊人材を量産する
  // （2026-08-11 Trinitas 経歴書で11件隔離: 日新火災・野村証券・中外製薬…）
  if (/生年月日|年月日|学歴|住所|期間|概要|案件|要件|作業|工程|役割|人数|規模|環境|備考|資格|スキル|言語|OS\b|フレームワーク|ツール|自己PR|経験|年数|性別|年齢|最寄|駅|単価|金額|稼働|開始|終了|合計|小計|通勤|沿線|会社|所属|部署|電話|メール|mail|TEL|FAX|プロジェクト|システム|開発|設計|テスト|運用|保守|担当|内容|詳細|日付|時期|現在|以上|以下|合否|評価|№|No\.?|保有|得意|分野|技術|職種|職務|要約|サマリ|紹介|実績|成果|履歴|勤務|場所|常駐|出社|拠点|顧客/i.test(tNoSpace)) return false
  // スキルシートのカテゴリ見出し（データベース/ネットワーク等のカタカナ分類語）は人名ではない。
  // 1人分のスキルシートを名簿と誤検出し、分類セルを人名行として展開する事故を防ぐ（Y.M_沼津.xlsx 実害）
  if (/^(?:データベース|ネットワーク|サーバ(?:ー)?|ミドルウェア|インフラ(?:ストラクチャ)?|クラウド|セキュリティ|ストレージ|プラットフォーム|アプリケーション|オペレーティングシステム|ハードウェア|ソフトウェア|プログラミング|マネジメント|コミュニケーション|プログラム|アーキテクチャ)$/.test(t)) return false
  // 日付・数字始まり（1989年4月、2026/05 等）は人名ではない
  if (/^[\d０-９(（]/.test(t)) return false
  // 全角英字は半角に正規化してから判定（「ＯＳ」「ＷＥＢ」が半角前提の判定をすり抜けた実害）
  const tAscii = t.replace(/[Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
  // 英字1単語3文字以上（Unix/PHP/Mysql/Apa等の技術用語）は除外。
  // イニシャル（A.M / K.T / OH）とスペース区切りローマ字（Tanaka Taro）は許容
  if (/^[A-Za-z]{3,}$/.test(tAscii)) return false
  // スキルシートの2文字セクション見出し。イニシャル（OH等）と形が同じため、
  // 実害が確認された語のみ個別除外（OS/DB は 2026-08-08 に人材として登録された）
  if (/^(?:OS|DB|NW)$/i.test(tAscii)) return false
  return true
}

/**
 * 名簿候補の「氏名」列が実は駅名列である誤検出を弾く。
 * 実害: トリニタスの営業状況スプレッドシートで最寄駅列が氏名列として19行展開され、
 * 「大手町」「新横浜」等の駅名人材が量産された（2026-08-10）。
 * 目黒・横浜など駅名と同形の実在姓があるため1件では判定せず、過半数一致で列ごと弾く。
 */
function isMostlyStationNames(names: string[]): boolean {
  if (names.length < 2) return false
  let hit = 0
  for (const n of names) {
    const k = n.trim().replace(/駅$/, '').replace(/\s+/g, '').replace(/ヶ/g, 'ケ')
    if (STATION_MASTER_MAP[k]) hit++
  }
  return hit >= Math.ceil(names.length / 2)
}

/**
 * ゾーンC: 名簿判定 — このエントリは複数人分の名簿か。
 * 1) グリッド型: 名簿ヘッダ行（氏名列+年齢/駅/単価等のヘッダ語）があり、人名らしい行が2行以上。
 *    セル参照の行番号からその行のハイパーリンクも対応付ける（リンク型名簿の基盤）。
 * 2) テキスト型: 【氏名】等のラベル組が2セット以上。
 */
function detectRoster(entry: SourceEntry): { isRoster: boolean; rows: { name: string; rowText: string; links: { cell: string; url: string }[] }[] } {
  if (entry.grid && entry.grid.length >= 3) {
    const NAME_COL_RE = /^(?:氏\s*名|名\s*前|イニシャル|お名前|姓名)$/
    // 名簿のヘッダ行に氏名と並んで現れる典型的な列名。
    // 縦型経歴書では「氏名」セルの右隣は本人の氏名の値（人名）なのでこれに一致せず、
    // 経歴書のラベル列を名簿ヘッダと誤認するのを防ぐ
    const ROSTER_HEADER_HINT_RE = /年齢|性別|最寄|駅|単価|金額|希望|経験|年数|スキル|稼働|時期|所属|国籍|勤務|備考|リンク|URL|経歴書|レジュメ|エリア|地域|区分|状況|ステータス/
    for (let h = 0; h < Math.min(5, entry.grid.length); h++) {
      const headerRow = entry.grid[h]
      const nameCol = headerRow.findIndex(c => NAME_COL_RE.test((c ?? '').trim()))
      if (nameCol === -1) continue
      // ヘッダ行検証: 氏名セルと同じ行に名簿ヘッダらしい列名が1つ以上無ければ名簿ではない
      const headerHints = headerRow.filter((c, i) => i !== nameCol && ROSTER_HEADER_HINT_RE.test(c ?? ''))
      if (headerHints.length < 1) continue
      const dataRows: { name: string; rowText: string; links: { cell: string; url: string }[] }[] = []
      // 名簿の人材行はヘッダ直下に連続して並ぶ。空行・無効行が3行続いたら表の終わりとみなす。
      // 1人用プロフィール表（氏名+年齢+駅ヘッダ）の列のはるか下にある無関係セル
      // （実例: OH.xlsxのイニシャルセル）を別の人材行として拾う誤検出を防ぐ
      let gapRows = 0
      for (let r = h + 1; r < entry.grid.length; r++) {
        if (gapRows >= 3 && dataRows.length > 0) break
        const row = entry.grid[r]
        const name = (row[nameCol] ?? '').trim()
        if (!name || name.length > 30) { gapRows++; continue }
        if (!looksLikeRosterName(name)) { gapRows++; continue }
        const otherCells = row.filter((c, i) => i !== nameCol && (c ?? '').trim().length > 0)
        if (otherCells.length < 2) { gapRows++; continue }
        gapRows = 0
        const rowText = headerRow.map((hc, i) => {
          const v = (row[i] ?? '').trim()
          return (hc ?? '').trim() && v ? `【${hc.trim().slice(0, 12)}】${v}` : null
        }).filter(Boolean).join('\n')
        // セル参照 "G8" の行番号（1-based）= グリッドindex+1 でリンクを行に対応付け
        const rowLinks = (entry.links ?? []).filter(l => {
          const m = l.cell.match(/(\d+)$/)
          return m ? Number(m[1]) === r + 1 : false
        })
        // ハイパーリンクになっていない素のURLも拾う。Googleスプレッドシートを
        // xlsx 出力すると、文字列として入れたURLはハイパーリンクにならないため
        // （実測: D-code名簿はハイパーリンク0件・素のURL133件）
        const bare = bareResumeUrlsInRow(row, r).filter(
          b => !rowLinks.some(l => l.url === b.url))
        dataRows.push({ name, rowText, links: [...rowLinks, ...bare] })
      }
      // 氏名列の過半数が駅名 = 最寄駅列を誤って掴んでいる → この見出し行は名簿ではない
      if (dataRows.length >= 2 && isMostlyStationNames(dataRows.map((x) => x.name))) continue
      if (dataRows.length >= 2) return { isRoster: true, rows: dataRows }
    }

    // グリッド型②: サマリー列名簿 — 「氏名」ヘッダ列が無く、1つの列に【氏名】：I.S 形式の
    // サマリーセルが縦に並ぶ形式（実例: アイスタンダード注力フリーランス一覧・117人）。
    // グリッドはテキストと違い文字数上限で切り詰められないため全行を検出でき、
    // 行番号からスキルシート列のハイパーリンクとも対応付けられる（リンク型名簿の基盤）
    {
      const globalNameReG = new RegExp(MULTI_NAME_FIELD_RE.source, 'm')
      const trySummaryRoster = (
        grid: string[][],
        links: { cell: string; url: string }[],
      ): { name: string; rowText: string; links: { cell: string; url: string }[] }[] | null => {
        const colCount = Math.max(...grid.map(r => r.length), 0)
        let best: { col: number; rows: number[] } | null = null
        for (let c = 0; c < colCount; c++) {
          const rowIdxs: number[] = []
          for (let r = 0; r < grid.length; r++) {
            const cell = (grid[r][c] ?? '').trim()
            if (cell.length >= 30 && globalNameReG.test(cell) && MULTI_CANDIDATE_FIELD_RE.test(cell)) rowIdxs.push(r)
          }
          if (rowIdxs.length >= 2 && rowIdxs.length > (best?.rows.length ?? 0)) best = { col: c, rows: rowIdxs }
        }
        if (!best) return null
        // ヘッダ行（先頭行に短い列名が2つ以上並ぶ場合）を行テキストのラベルに使う
        const headerRow = grid[0] ?? []
        const hasHeader = headerRow.filter(c => { const t = (c ?? '').trim(); return t.length > 0 && t.length <= 15 }).length >= 2
          && !best.rows.includes(0)
        const dataRows: { name: string; rowText: string; links: { cell: string; url: string }[] }[] = []
        for (const r of best.rows) {
          const summaryCell = (grid[r][best.col] ?? '').trim()
          // 「【氏名】：I.S」形式ではラベル後の「：」まで名前として拾われるため先頭の区切りを除去
          const name = (extractNameFallback(summaryCell) ?? '').replace(/^[：:\s　]+/, '')
          if (!name || !looksLikeRosterName(name)) continue
          const otherFields = grid[r].map((v, i) => {
            if (i === best!.col) return null
            const val = (v ?? '').trim()
            if (!val) return null
            const label = hasHeader ? (headerRow[i] ?? '').trim().slice(0, 12) : ''
            return label ? `【${label}】${val}` : val
          }).filter(Boolean).join('\n')
          const rowLinks = links.filter(l => {
            const m = l.cell.match(/(\d+)$/)
            return m ? Number(m[1]) === r + 1 : false
          })
          // グリッド型①と同じ理由で、素のテキストURLも行リンクとして拾う
          const bare = bareResumeUrlsInRow(grid[r], r).filter(
            b => !rowLinks.some(l => l.url === b.url))
          dataRows.push({
            name,
            rowText: [otherFields, summaryCell].filter(Boolean).join('\n'),
            links: [...rowLinks, ...bare],
          })
        }
        if (isMostlyStationNames(dataRows.map((x) => x.name))) return null
        const distinct = new Set(dataRows.map(x => x.name.replace(/[.\s　・]/g, '').toLowerCase()))
        return dataRows.length >= 2 && distinct.size >= 2 ? dataRows : null
      }

      // 行方向（人が行に並ぶ・リンクは同じ行）を先に試す
      const rowWise = trySummaryRoster(entry.grid, entry.links ?? [])
      if (rowWise) return { isRoster: true, rows: rowWise }

      // フォールバック: 転置して列方向（人が列に並ぶ・リンクは同じ列）。
      // グリッドを転置し、リンクのセル番地は「列」を疑似行番号（T<列index+1>）へ変換することで
      // 行方向と完全に同じアルゴリズム・同じガードを通す
      const maxCols = Math.max(...entry.grid.map(r => r.length), 0)
      if (maxCols >= 3 && entry.grid.length >= 2) {
        const tGrid: string[][] = Array.from({ length: maxCols }, (_, c) =>
          entry.grid!.map(row => row[c] ?? ''))
        const tLinks = (entry.links ?? []).map(l => {
          const ci = colIndexFromCellRef(l.cell)
          return ci >= 0 ? { cell: `T${ci + 1}`, url: l.url } : null
        }).filter((x): x is { cell: string; url: string } => x !== null)
        const colWise = trySummaryRoster(tGrid, tLinks)
        if (colWise) return { isRoster: true, rows: colWise }
      }
    }
  }
  // テキスト型（splitMultiCandidateBody と同じ氏名・フィールド判定を流用）。
  // 判定は「同一シート内」で行う: 1人分の経歴書ワークブックは履歴書シートと経歴書シートの
  // 両方に氏名が書かれており、シートを跨いで数えると同一人物を2人の名簿と誤認して
  // 重複登録する実害があった（実例: OH.xlsx = 氏名:OH + 氏名:小日向 秀樹 は同一人物）
  const globalNameRe = new RegExp(MULTI_NAME_FIELD_RE.source, 'gm')
  const sections = entry.content.split(/^--- シート: [^\n]+ ---$/m)
  for (const section of sections) {
    const nameMatches = [...section.matchAll(globalNameRe)]
    if (nameMatches.length < 2) continue
    const rows: { name: string; rowText: string; links: { cell: string; url: string }[] }[] = []
    for (let i = 0; i < nameMatches.length; i++) {
      const start = nameMatches[i].index ?? 0
      const end = i + 1 < nameMatches.length ? (nameMatches[i + 1].index ?? section.length) : section.length
      const seg = section.slice(start, end).trim()
      if (seg.length < 30 || !MULTI_CANDIDATE_FIELD_RE.test(seg)) continue
      const name = (extractNameFallback(seg) ?? '').replace(/^[：:\s　]+/, '')
      if (!name || !looksLikeRosterName(name)) continue
      rows.push({ name, rowText: seg, links: [] })
    }
    // 相異なる氏名が2人以上いて初めて名簿。1人の経歴書は表紙と本文などで同じ氏名ラベルが
    // 2回出ることが多く（実例: 実DOCXで同一人物が2候補者に分裂した）、同名のみなら単票扱い
    if (isMostlyStationNames(rows.map((r) => r.name))) continue
    const distinctNames = new Set(rows.map(r => r.name.replace(/[.\s　・]/g, '').toLowerCase()))
    if (rows.length >= 2 && distinctNames.size >= 2) return { isRoster: true, rows }
  }
  return { isRoster: false, rows: [] }
}

/**
 * 名簿の行に紐づくリンク1件（セル参照とURL）。
 *
 * ⚠ 戻り値の型を `{ cell: string; url: string }[]` のようなオブジェクトリテラルで書くと、
 *    `scripts/sync_extractors.mjs` の型剥がしが `{` を関数本体の開始と誤認して
 *    生成JSを壊す（2026-09-23 に踏んだ）。**名前付きの型にしておくこと。**
 */
interface RosterRowLink { cell: string; url: string }

/**
 * 名簿の行セルに **素のテキストとして書かれた** 経歴書URLを拾う（2026-09-23）。
 *
 * ■ なぜ必要か（実測）
 *   名簿の経歴書リンクは `entry.links`（セルのハイパーリンク）からしか拾っていなかった。
 *   ところが Google スプレッドシートを xlsx としてエクスポートすると、
 *   **URLを文字列として入力したセルはハイパーリンクにならない**。
 *
 *   実例: 株式会社D-code の名簿（2026-09-23 13:15 のメールから56人が登録された）
 *     D列の見出しは「経歴書」
 *     ハイパーリンク付きセル     0件
 *     素のテキストURL          133件（140人中・95%）
 *   取引先はきちんとURLを載せているのに、こちらが1件も拾えていなかった。
 *   その結果「名簿から登録された人は全員、経歴書リンクなし」になっていた。
 *
 * ■ 拾う範囲を絞る理由
 *   行には会社HP・LINE・配信停止など経歴書でないURLも混ざる。
 *   **Google ドライブ / ドキュメント / スプレッドシートだけ**に限定する。
 *   `fetchLinkedResume` が扱えるのもこの3種類なので、ここで絞っても取りこぼさない。
 *
 * @param row      名簿1行ぶんのセル
 * @param rowIndex グリッド上の行index（0始まり）。セル参照の組み立てに使う
 */
function bareResumeUrlsInRow(row: string[], rowIndex: number): RosterRowLink[] {
  const out: RosterRowLink[] = []
  const seen = new Set<string>()
  // 末尾の `)` `」` 等はURLに含めない。全角スペース・改行でも切る
  const URL_RE = /https:\/\/(?:drive|docs)\.google\.com\/[^\s"'<>）」】,、]+/g
  for (let c = 0; c < row.length; c++) {
    const v = (row[c] ?? '').trim()
    if (!v || !v.includes('google.com')) continue
    for (const m of v.matchAll(URL_RE)) {
      const url = m[0]
      if (seen.has(url)) continue
      seen.add(url)
      // セル参照は既存のリンクと同じ形（"D14"）にする。行番号は1始まり
      out.push({ cell: `${colLettersFromIndex(c)}${rowIndex + 1}`, url })
    }
  }
  return out
}

/** 0始まりの列index → 列文字（0→A, 25→Z, 26→AA）。colIndexFromCellRef の逆 */
function colLettersFromIndex(index: number): string {
  let n = index + 1
  let s = ''
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

/** セル参照 "G14" / "AA3" の列文字を0始まりの列indexへ変換（転置名簿のリンク対応付け用） */
function colIndexFromCellRef(cell: string): number {
  const m = cell.match(/^([A-Za-z]+)/)
  if (!m) return -1
  let n = 0
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

/** ゾーンC: 名簿行内のリンク先を再取得する。深さ1で打ち切り（名簿の名簿は展開しない） */
async function fetchLinkedResume(url: string, ledger: Ledger, depth: number): Promise<SourceEntry | null> {
  if (depth >= 1) {
    ledger.log(null, 'C-DEPTH-CUT', url.slice(0, 60))
    return null
  }
  const links = detectGoogleLinks(url)
  let fetched: SourceEntry | null = null
  if (links.sheets[0]) fetched = await fetchSheetsEntry(links.sheets[0], ledger)
  else if (links.docs[0]) fetched = await fetchDocsEntry(links.docs[0], ledger)
  else if (links.drive[0]) fetched = await fetchDriveEntry({ id: links.drive[0].id, index: 0 }, '', ledger)
  else {
    const direct = detectDirectFileLinks(url, 1)[0]
    if (direct) fetched = await fetchDirectFileEntry(direct, ledger)
  }
  if (!fetched) return null
  return await extractEntry(fetched, ledger)
}

/**
 * イニシャルの後ろに続く説明文を除去する。
 *   "N.S顧客折衝～ベンダー調整可能なエンジニア！" → "N.S"
 *   "NK（長野に引っ越し予定）"                     → "NK"
 *
 * 【重要】イニシャル判定は最大3文字までしか見ないため、続きが英字の場合は
 * 「イニシャル＋説明文」ではなく「4文字以上の氏名」である。切ってはいけない。
 * 実害: 「tani（38歳・男性）」→「tan」、「Kengo」→「Ken」と全員3文字に切られた（2026-08-10 #128）。
 * 年齢・性別が続く場合も、除去すると直後の年齢・性別抽出が失敗するため対象外にする。
 */
/**
 * 画面に出す氏名から、氏名ではない付属物を落とす。**氏名が決まった最後の1回だけ**掛ける。
 *
 * ⚠ ここは抽出の後。年齢・性別・国籍は既に regex が取り終わっている（extractCandidateFieldsRegex は
 *   切る前の文字列 ageGenderSrc から読む）。だから落としても情報は失われない。
 *   逆に**抽出より前に掛けてはいけない**。年齢・性別が丸ごと取れなくなる。
 *
 * prod 実測（2026-09-19・3,008人）で、氏名に数字が混ざっているのは85人。内訳:
 *   約75人  「KS（30歳男性）」「HS（男性・31歳）」型 … 年齢・性別が氏名欄に残っている
 *     6人  「24_17_KS加」型                        … 名簿の行番号が前に付いている
 *     3人  「NH640」「N57」型                      … 送信元の管理番号
 *     数人  「OS※23年1ヶ月」「OY（40歳」          … 注記・閉じ括弧の欠け
 *
 * 括弧は**中身が年齢・性別・国籍だけのときにしか落とさない**。
 * 「NK（長野に引っ越し予定）」のような但し書きは氏名の一部として扱う送信元があるため残す。
 *
 * 元の表記は raw_profile.text に残るので、営業が原文を確認する手段は失われない。
 */
function cleanDisplayName(name: string): string {
  let s = String(name ?? '').trim()
  if (!s || s === '不明') return s

  // ① 名簿の行番号（「24_17_KS加」「25_171_KA金」）。先頭の「数字_」の連なりだけ落とす
  s = s.replace(/^(?:[0-9０-９]{1,3}[_＿]){1,3}/, '').trim()

  // ② ※ 以降の注記（「OS※23年1ヶ月」）。氏名に ※ は付かない
  s = s.replace(/[\s　]*[※＊][\s\S]*$/, '').trim()

  // ③ 末尾の括弧。中身が年齢・性別・国籍だけのものに限って落とす。
  //    閉じ括弧が無い「OY（40歳」も同じ扱いにする（送信元の書き落とし）
  s = s.replace(/[\s　]*[（(][^）)]{0,24}[）)]?[\s　]*$/, (m) => {
    const inner = m.replace(/[\s　（）()]/g, '')
    if (!inner) return ''
    return /^(?:[0-9０-９]{2}[才歳]?|男性|女性|男|女|日本|中国|韓国|台湾|ベトナム|[^\x00-\x7F]{1,6}籍|[・･/／:：、,．.\-]){1,8}$/.test(inner)
      ? '' : m
  }).trim()

  // ④ 送信元の管理番号（「NH640」「IC023009」）。英字1〜3文字のあとが数字だけなら落とす。
  //    2026-09-17 は「呼称の一部だろう」と残す判断にしたが、画面で見ると氏名として読めない
  //    （ユーザー指摘・2026-09-19）。原文は raw_profile.text に残るので追跡はできる。
  s = s.replace(/^([A-Za-z][.\s・]?[A-Za-z]?[.\s・]?[A-Za-z]?)[\s　_＿-]*[0-9０-９]{2,}$/, '$1').trim()

  return s || String(name ?? '').trim()
}

function stripInitialSuffix(name: string): string {
  const initM = name.match(/^([A-Za-zＡ-Ｚａ-ｚ][.\s　・]*[A-Za-zＡ-Ｚａ-ｚ](?:[.\s　・]*[A-Za-zＡ-Ｚａ-ｚ])?)/)
  if (!initM || name.length <= initM[1].length + 2) return name
  const remainder = name.slice(initM[1].length)
  if (/^[A-Za-zＡ-Ｚａ-ｚ]/.test(remainder)) return name          // 4文字以上の氏名 → 切らない
  // ハイフンで続く識別子は、それ全体が営業の使う呼称（2026-09-17 実測）。
  //   実データ:「氏名：IT-OGK　56歳　男性」→ "IT" に切っていた
  if (/^[-‐‑–—―ー−ｰ][A-Za-zＡ-Ｚａ-ｚ0-9０-９]/.test(remainder)) return name
  // 数字だけが続いて終わるものは管理番号つきの呼称。これも切らない。
  //   実データ:「氏名：IC023009」→ "IC" に切っていた
  // ⚠ 「KM29蕨」のように数字のあとに更に文字が続くものは従来どおり切る
  //   （年齢29＋駅名"蕨"の巻き込みで、氏名ではない）。3桁以上を要求して年齢と区別する
  if (/^[0-9０-９]{3,}$/.test(remainder)) return name
  if (/^[\s　]*[\(（]\d{2}[才歳]?[\)）]?/.test(remainder)) return name  // 年齢が続く → 切らない
  // 「K.H（男性/42歳）」のように性別が先に来る形式も構造化情報なので切らない。
  // 切ると直後の年齢・性別抽出が丸ごと失敗する（2026-08-16 フォスターネット18名は
  // 全員この形式で、regex の年齢取得率が 0/18 だった）。
  if (/^[\s　]*[\(（][^）)]{0,20}(?:\d{2}[才歳]|男性|女性)/.test(remainder)) return name
  return initM[1]
}

/**
 * 「※中国籍」「※ナイジェリア籍」等の注記から国籍を取り出す。
 *
 * 「籍」で終わる語は国籍としてほぼ確実だが、「人」「国」で終わる語は営業文の一部を
 * 拾いやすい。実害: 「※上記人材にマッチする案件〜」から「上記人」を国籍として登録した（#134）。
 * そのため 人/国 で終わる場合は既知の国名に限定する。
 */
/** 国籍として認める国名・地域名。「〜籍」「〜人」を剥がした芯がこれで終わることを要求する。 */
const NATIONALITY_NAMES = [
  '日本', '中国', '韓国', '朝鮮', '台湾', '香港', 'マカオ',
  'ベトナム', 'インド', 'ネパール', 'フィリピン', 'ミャンマー', 'インドネシア',
  'タイ', 'マレーシア', 'シンガポール', 'カンボジア', 'ラオス', 'スリランカ',
  'バングラデシュ', 'パキスタン', 'モンゴル', 'ウズベキスタン', 'カザフスタン',
  'ブラジル', 'ペルー', 'メキシコ', 'アルゼンチン', 'コロンビア', 'チリ',
  'アメリカ', 'カナダ', 'イギリス', 'フランス', 'ドイツ', 'イタリア', 'スペイン',
  'ポルトガル', 'オランダ', 'ベルギー', 'スイス', 'オーストリア', 'ポーランド',
  'ロシア', 'ウクライナ', 'ルーマニア', 'ハンガリー', 'チェコ', 'ギリシャ',
  'スウェーデン', 'ノルウェー', 'デンマーク', 'フィンランド',
  'オーストラリア', 'ニュージーランド',
  'トルコ', 'イラン', 'イスラエル', 'エジプト', 'モロッコ',
  'ナイジェリア', 'ケニア', 'ガーナ', 'エチオピア', 'カメルーン',
  '外国', '海外',                        // 国名を伏せた「外国籍」「海外籍」
]

/**
 * 国籍として妥当な値か。抽出経路が7か所あり、それぞれで「※上記人材」「1人」「全国」等の
 * 営業文の断片を拾っていた（直近7日の監査で国籍付き394件中109件=27.7%が不正値）。
 * 経路ごとに直すのではなく、最終的にこの1か所で検閲する。
 *
 * 2026-09-09: 「籍で終われば通す」をやめた。経歴書の業務内容にある「電子書籍」24件・
 * 「多国籍」12件・「現在も在籍」が国籍として保存されていた（prod 実測。国籍付き約450人中38件）。
 * 経路ごとの NG ワード列挙（EXCLUDE_NAT に 書籍/在籍/国籍 を並べる方式）は
 * 「電子書籍」「多国籍」のような複合語をすり抜けるので収束しない。最寄駅と同じく、
 * **国名を要求する**方向に反転させた。
 */
/**
 * 国籍の前後に付いた余計な文字を落とす。
 *
 * 2026-09-15: 判定（isValidNationality）の中だけで整形していたため、
 * **通ってしまった値はゴミが付いたまま保存されていた**。
 *   本文「国籍：中国（ビザは技術・人文知識…）」→ DB「中国籍（ビザは技術・人文知識・」
 *   本文「男性/日本人」                        → DB「男性/日本人」
 * ラベル方式の regex は 15 文字まで何でも取るので、抽出側を1本ずつ直しても
 * 経路が9つあり収束しない。**返す直前に1か所で整える**方向に寄せた。
 */
function cleanNationality(v: string): string {
  let s = String(v ?? '').trim()
  // 前置きの記号・性別（「：中国」「男性・日本籍」「男性/日本人」）
  s = s.replace(/^[：:・／/\s　]+/, '').replace(/^(?:男性|女性|男|女)[\s　・／/,、]*/, '')
  // 括弧・※以降の補足（「中国籍（ビザは技術・人文知識・」）
  s = s.split(/[（(※＊]/)[0]
  // 区切り以降の続き（「中国／日本語ネイティブ」「日本、永住権あり」）
  s = s.split(/[／/、,|｜]/)[0]
  return s.trim()
}

function isValidNationality(v: string): boolean {
  const s = cleanNationality(v)
  if (!s || s.length > 15) return false
  if (/[0-9０-９]/.test(s)) return false                        // 「1人」等
  if (/^(?:上記|下記|当該|該当|本人|弊社|貴社|全|各)/.test(s)) return false
  // 「籍」「国籍」「人」「系」等を剥がしながら、どの段階でも国名で終われば妥当。
  // 交替1本で剥がすと分岐を取り逃す（「中国籍」から先に"国籍"が取れて「中」になる）ので全通り試す
  const SUFFIXES = ['国籍', '籍', '人', '系', '出身', '在住', '生まれ']
  const cores = new Set([s])
  for (let depth = 0; depth < 3; depth++) {
    for (const c of [...cores]) {
      for (const suf of SUFFIXES) {
        if (c.length > suf.length && c.endsWith(suf)) cores.add(c.slice(0, -suf.length))
      }
    }
  }
  return [...cores].some(c => NATIONALITY_NAMES.some(n => c.endsWith(n)))
}

function extractNationalityMark(text: string): string | null {
  const m = text.match(/[※＊\*][ 　]?([^\s,、。（）「」【】\t]{1,15}籍)/)
  if (m) return m[1].trim()
  const COUNTRIES = '日本|中国|韓国|台湾|ベトナム|インド|ネパール|フィリピン|ミャンマー|インドネシア|' +
    'ブラジル|ペルー|アメリカ|イギリス|フランス|ドイツ|ロシア|モンゴル|スリランカ|バングラデシュ|' +
    'パキスタン|タイ|マレーシア|シンガポール|ウズベキスタン|外国'
  const m2 = text.match(new RegExp(`[※＊\\*][ 　]?((?:${COUNTRIES})[人国])`))
  if (m2) return m2[1].trim()
  return null
}

/** 名簿1個から展開する行数の上限（異常に大きい名簿による処理爆発の防止）。
 *  15 だった間、実在の65行名簿（UNITE NEO「弊社個人」一覧）が毎回50人切り捨てられていた
 *  （2026-08-12 pipeline_trace 実測: C-ROSTER-CAP 14名簿・約246行/3日）。
 *  実測最大65行に余裕を持たせた値。行は looksLikeRosterName と人の属性2種ゲートを
 *  通るため、上限を上げても幽霊の量産には直結しない */
const ROSTER_MAX_ROWS = 70

/**
 * その添付・リンクが「本文で名指しされた人本人の経歴書」か。
 *
 * 【設計原則（2026-08-10）】本人の経歴書は定義上1人分の文書であり、名簿ではない。
 * 名簿として展開すると案件表の列（勤務地・工程等）が氏名列と誤認され、実在しない人材が
 * 量産される（トリニタスで駅名人材11件・ブライトスターで学校名人材が発生した真因）。
 * ファイル名に本文の人材名が入っていれば本人の経歴書と判断し、名簿判定自体を行わない。
 *
 * 逆に「営業中一覧」等の別文書は本文の人材名を含まないため、従来どおり名簿として扱える
 * （本文で1名を紹介しつつ別途117人の一覧を送る運用が実在するため、
 *  「本文に無い人は作らない」と一律に決めると実在人材を大量に失う）。
 */
function isOwnersResumeFile(filename: string, bodyNames: string[]): boolean {
  const fn = normalizeNameForFileMatch(filename)
  if (!fn) return false
  return bodyNames.some((n) => {
    const k = normalizeNameForFileMatch(n)
    return k.length >= 2 && fn.includes(k)
  })
}

/**
 * 紹介会社名を「同じ会社か」を判定できる形に揃える（法人格・記号・全角半角を落とす）。
 *
 * 重複判定で使う。**同じ会社から同じ人が再送されたら1レコードに統合**し、
 * 別会社から来た同じ人は分けて残す（2026-08-20 ユーザー判断「別で見れる方がいい」。
 * 同じ人でも会社によって単価が違う）。だからこの正規化を間違えると、
 * 統合すべき再送が別行として増えるか、別会社の単価が片方消える。
 *
 * `src/lib/companyName.ts` の `normalizeCompany` と同じ規則。
 * 控えの重複調査（`archive_query.mjs dup`）も**この関数を import して**測る
 * （書き写すと本番と違う判定で「取りこぼし」を数えることになる）。
 */
export function normalizeAgentCompany(v: string | null | undefined): string {
  return String(v ?? '')
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/(株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|一般財団法人|医療法人|\(株\)|（株）|\(有\)|（有）|㈱|㈲|Inc\.?|Corp(?:oration)?\.?|Co\.,?\s*Ltd\.?|Ltd\.?|LLC|K\.?K\.?)/gi, '')
    .replace(/[\s　・･\-‐−ー–—.,、。]/g, '')
    .toLowerCase()
}

/**
 * ケースB（名前はあるが添付が割り当たらなかったブロックが1人だけ）で、
 * **残り1件の添付を渡してよいか**。他のブロックの氏名がファイル名に入っていたら渡さない。
 *
 * ## なぜ要るか（2026-10-04 控え実測で3件确認）
 *
 * ケースBは「未確定が1人なら残り1件はその人のもの」という残余マッチングだが、
 * **同じ人の添付が2枚ある**メールでは成り立たない。実例（サイトプラン株式会社）:
 *
 *   本文: ■SN（五月台）男性・58歳 / ■JH（東戸塚）男性・60歳
 *   添付: SN の表 2枚（.xlsm と .xls）
 *   結果: SN は名前一致で1枚目 → 残った2枚目が **JH** に付いた
 *         ＝営業が JH を開くと SN の経歴書が出る
 *
 * 同じ形が `SK ← WH の2枚目`・`ＮＴ ← KS の2枚目` でも起きていた（計3人）。
 *
 * 上の設計方針どおり「**誤った経歴書を見せるより無しの方が安全**」に倒す。
 *
 * ## `isOwnersResumeFile` と判定を共有しない理由（部分一致だと塞ぎすぎる）
 *
 * `isOwnersResumeFile` は正規化後の**部分一致**で見る。本人判定ではそれでよい
 * （名簿として展開する方が害が大きいので、迷ったら本人に倒す）。
 * だがこちらは**逆向き**で、当たると経歴書を渡さない＝営業の画面から消える。
 * イニシャルは2文字が普通なので部分一致では偶然当たる:
 *
 *   `tasks_list.xlsx` に他ブロックの氏名 `KS` → `taskslist`.includes('ks') = true
 *
 * そこでファイル名を区切り（`_` `-` 空白 `.` 括弧 中黒 等）で割った**トークンの完全一致**
 * だけを「他の人のファイル」と見る。実例3件はいずれも `<イニシャル>_<ハッシュ>.xls*` 形で
 * トークン一致する。区切りの無い `スキルシートSN.xlsx` は当たらない＝従来どおり渡す
 * （塞ぎ漏れは現状維持にしかならないが、塞ぎすぎは今見えている経歴書を消す）。
 */
function leftoverBelongsToOther(filename: string, otherBlockNames: string[]): boolean {
  const others = otherBlockNames
    .map((n) => normalizeNameForFileMatch(n))
    .filter((n) => n.length >= 2)
  if (!others.length) return false
  const tokens = filenameNameTokens(filename)
  return tokens.some((t) => others.includes(t))
}

/** ファイル名を区切り記号で割り、氏名と比べられる形に正規化したトークン列にする。 */
function filenameNameTokens(filename: string): string[] {
  return String(filename ?? '')
    .split(/[._\-\s　・,【】()（）．，、〔〕［］｛｝「」『』〈〉<>|｜/／\\+]+/)
    .map((t) => normalizeNameForFileMatch(t))
    .filter((t) => t.length >= 2)
}

/**
 * 氏名とファイル名を突き合わせるための正規化（全角→半角・区切り記号の除去）。
 *
 * ## 全角の記号も落とす（2026-10-04 追加）
 *
 * 以前は半角の `.` と `・` だけを落としており、**全角の `．` が残っていた**。
 * 控えの実測で、氏名 `K．Y`（全角ピリオド）と経歴書 `KY_<ハッシュ>.xlsx` が
 * 「別人」と判定されていた。本人の経歴書を他人の文書として扱うと、
 * 名簿として展開して**実在しない人材を量産する**側に倒れる（上のコメント参照）。
 *
 * 落とすのは区切りとして使われる記号だけ。全角の中黒・読点・括弧・空白まで含める。
 */
function normalizeNameForFileMatch(s: string): string {
  return String(s ?? '')
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[.\s　・,_\-【】()（）．，、〔〕［］｛｝「」『』〈〉<>|｜/／\\]/g, '')
    .toLowerCase()
}


/**
 * 同名の既存候補を引く（重複判定の入口）。
 *
 * イニシャル氏名は同名が非常に多い（prod実測 90日: 「K.K」35件・「TK」27件・「SY」18件）。
 * 入口が並び順なしの `.limit(5)` だったため、18件中5件しか見ずに本人を取り逃し、
 * 同じ人が毎日**新規レコードとして**増えていた。結果、同じ会社・同じ人のペアが
 * 245組でき、「別の紹介会社から来た同一人材」バッジが同一社内で出ていた（2026-08-21 実害）。
 *
 * 最寄駅で絞った照会を先に当てて本人を確実に射抜き、その後に新しい順の一般照会を足す。
 * 取得列は判定に使うものだけ（raw_profile 全体は1件20〜60KBなので引かない）。
 */
async function fetchSameNameRows(
  db: SupabaseClientLike,
  select: string,
  name: string,
  dataEnv: string,
  station: string | null,
  narrow?: (q: any) => any,
): Promise<Record<string, unknown>[]> {
  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString()
  const base = () => {
    const q = db.from('candidates').select(select)
      .eq('data_env', dataEnv)
      .eq('name', name)
      .eq('duplicate_flag', false)
      .is('merged_into', null)
      .gte('created_at', since)
    return narrow ? narrow(q) : q
  }
  const rows: Record<string, unknown>[] = []
  const seen = new Set<string>()
  const push = (data: unknown) => {
    for (const r of (data ?? []) as Record<string, unknown>[]) {
      const id = String(r.id ?? '')
      if (id && !seen.has(id)) { seen.add(id); rows.push(r) }
    }
  }
  // ①最寄駅が一致する行（同名多数でも本人はここで取れる）
  if (station) {
    const { data } = await base().eq('raw_profile->>nearestStation', station).limit(5)
    push(data)
  }
  // ②新しい順の一般照会（駅が未取得・表記ゆれのときの受け皿）
  const { data: recent } = await base().order('created_at', { ascending: false }).limit(30)
  push(recent)
  return rows
}

/** fetchSameNameRows が使う最小限のクライアント型（createClient の戻り値をそのまま渡す） */
type SupabaseClientLike = { from: (t: string) => any }

/**
 * ゾーンC: 名簿判定・行展開のオーケストレータ。
 * 名簿は行ごとに独立エントリへ展開してから返す（「1エントリ=1人」を下流に保証する）。
 * リンク型の行はリンク先を再取得して本人エントリに差し替える（Google系のみ・深さ1）。
 */
/** 名簿1通あたりのリンク先取得に使える時間予算（ms）。超過後の行は埋め込み型に降格して継続 */
const ROSTER_LINK_FETCH_BUDGET_MS = 2500

async function expandRosterEntries(entries: SourceEntry[], ledger: Ledger, linkBudgetMs = ROSTER_LINK_FETCH_BUDGET_MS, priorityNames: string[] = []): Promise<SourceEntry[]> {
  const linkFetchStart = Date.now()
  const out: SourceEntry[] = []
  // 本文で紹介されている人材の行を先頭へ（安定ソート）。
  // 行数上限（ROSTER_MAX_ROWS）とリンク取得予算は先頭から消費されるため、並べ替えないと
  // 「本文に名前がある人が名簿の後方行にいる」場合に行情報とリンク先経歴書ごと失われる。
  const normName = (s: string) => s.replace(/[.\s　・]/g, '').toLowerCase()
  const priNorms = priorityNames.map(normName).filter(n => n.length >= 2)
  const isPriority = (rowName: string) => {
    const rn = normName(rowName)
    return rn.length >= 2 && priNorms.some(p => p.includes(rn) || rn.includes(p))
  }
  for (const entry of entries) {
    // 本文で名指しされた人本人の経歴書は名簿判定にかけない（幽霊量産の構造的な防止）
    if (isOwnersResumeFile(entry.filename ?? entry.label ?? '', priorityNames)) {
      ledger.log(entry.entryId, 'C-OWNER-RESUME', `本人の経歴書のため名簿判定せず:${entry.filename ?? entry.label}`)
      out.push(entry)
      continue
    }
    const roster = detectRoster(entry)
    if (!roster.isRoster) {
      out.push(entry)
      continue
    }
    ledger.log(entry.entryId, 'C-ROSTER', `${roster.rows.length}行に展開`)
    let orderedRows = roster.rows
    if (priNorms.length > 0) {
      const pri = roster.rows.filter(r => isPriority(r.name))
      if (pri.length > 0) {
        orderedRows = [...pri, ...roster.rows.filter(r => !isPriority(r.name))]
        ledger.log(entry.entryId, 'C-ROSTER-PRI', `本文人材${pri.length}人の行を優先`)
      }
    }
    if (orderedRows.length > ROSTER_MAX_ROWS) ledger.log(entry.entryId, 'C-ROSTER-CAP', `${orderedRows.length}→${ROSTER_MAX_ROWS}`)
    for (const row of orderedRows.slice(0, ROSTER_MAX_ROWS)) {
      const rowEntryId = ledger.nextEntryId()
      let rowEntry: SourceEntry = {
        entryId: rowEntryId, parentId: entry.entryId,
        label: `${entry.label}#${row.name}`, content: row.rowText,
        filename: entry.filename, kind: 'text', origin: entry.origin,
        rosterRowName: row.name, sourceUrl: entry.sourceUrl,
      }
      const googleLink = row.links.find(l => /docs\.google\.com|drive\.google\.com/.test(l.url))
      if (googleLink && Date.now() - linkFetchStart >= linkBudgetMs) {
        // Edge Functionのワーカー時間制限対策: 予算超過後の行はリンク先を取得せず
        // 行テキストの埋め込みで登録を継続する（登録漏れよりリンク先情報の欠落を選ぶ）
        ledger.log(rowEntryId, 'C-ROW-LINK-SKIP', `リンク取得予算(${Math.round(linkBudgetMs / 1000)}s)超過`)
        rowEntry.content += `\n${googleLink.url}`
        rowEntry.rowLinkUrl = googleLink.url
        out.push(rowEntry)
        continue
      }
      if (googleLink) {
        const linked = await fetchLinkedResume(googleLink.url, ledger, 0)
        // リンク先の氏名検証: 取得した経歴書のファイル名+中身に本人の氏名/イニシャルが
        // 見えなければ採用しない（行ズレ・転置判定ミス等で他人の経歴書を紐づける事故の
        // 最終防衛線。誤った紐づけより無しの方が安全）。見送った行は埋め込みで登録継続
        const rowNorm = row.name.replace(/[.\s　・]/g, '').toLowerCase()
        const linkedHay = linked ? `${linked.filename}\n${linked.content}`.replace(/[.\s　・]/g, '').toLowerCase() : ''
        if (linked && rowNorm.length >= 2 && !linkedHay.includes(rowNorm)) {
          ledger.log(rowEntryId, 'C-ROW-LINK-REJ', `リンク先に氏名(${row.name})が見当たらないため採用見送り`)
          rowEntry.content += `\n${googleLink.url}`
        } else if (linked) {
          ledger.log(rowEntryId, 'C-ROW-LINK-OK', googleLink.url.slice(0, 60))
          rowEntry = {
            ...linked,
            entryId: rowEntryId, parentId: entry.entryId,
            label: `${entry.label}#${row.name}`,
            content: `${row.rowText}\n${linked.content}`,
            rosterRowName: row.name,
            rowLinkUrl: googleLink.url,
          }
          // リンク先自体が名簿でも展開しない（深さ1・1人分として扱う）
          if (detectRoster(rowEntry).isRoster) ledger.log(rowEntryId, 'C-DEPTH-CUT', 'リンク先も名簿構造だが展開しない')
        } else {
          ledger.log(rowEntryId, 'C-ROW-LINK-FAIL', googleLink.url.slice(0, 60))
          // 取れなかっただけで、本人の行に書かれたリンクであることは変わらない
          rowEntry.rowLinkUrl = googleLink.url
        }
      } else {
        // Box等の認証必須リンクはダウンロードせず、行テキストに残して既存のextractBoxUrlsに拾わせる
        const nonGoogle = row.links[0]
        if (nonGoogle) rowEntry.content += `\n${nonGoogle.url}`
        ledger.log(rowEntryId, 'C-ROW-EMBED', row.name)
      }
      out.push(rowEntry)
    }
  }
  return out
}

/**
 * ゾーンD: 単一人材メール用の氏名照合ゲート。
 * 現行は単一人材だと検証なしで全エントリが本人に紐づいていた（F.Kさん事故の構造的原因）。
 * 誤った紐づけをするより紐づけ無しの方が安全、の方針で選別する。
 */
function gateSingleCandidate(
  meta: { name: string | null },
  entries: SourceEntry[],
  ledger: Ledger,
): { assigned: SourceEntry[]; rejected: SourceEntry[] } {
  const myNorm = (meta.name ?? '').replace(/[.\s　・]/g, '').toLowerCase()
  if (myNorm.length < 2) {
    if (entries.length > 0) ledger.log(null, 'D-GATE-NONAME', '本文から氏名が取れないため全エントリを許可（従来動作）')
    return { assigned: entries, rejected: [] }
  }
  const assigned: SourceEntry[] = []
  const neutral: SourceEntry[] = []
  const rejected: SourceEntry[] = []
  for (const e of entries) {
    const hay = `${e.filename}\n${e.content}`.toLowerCase().replace(/[.・]/g, '')
    if (hay.includes(myNorm)) {
      assigned.push(e)
      ledger.log(e.entryId, 'D-GATE-OK')
      continue
    }
    // 名簿行由来で行の氏名が別人 → 明確に他人のデータなので本人に紐づけない
    if (e.rosterRowName) {
      const rowNorm = e.rosterRowName.replace(/[.\s　・]/g, '').toLowerCase()
      if (rowNorm.length >= 2 && rowNorm !== myNorm) {
        rejected.push(e)
        ledger.log(e.entryId, 'D-GATE-REJ', `他人の名簿行:${e.rosterRowName}`)
        continue
      }
    }
    neutral.push(e)
  }
  // 氏名シグナルの無いエントリ（汎用ファイル名・氏名レス経歴書）は従来動作を維持して許可する。
  // 明確に他人と判定されたもの（rejected）だけを除外する安全側の縮小。
  if (neutral.length > 0) {
    assigned.push(...neutral)
    ledger.log(null, 'D-GATE-ALL', `氏名シグナルなし${neutral.length}件を許可`)
  }
  return { assigned, rejected }
}

/**
 * 名簿行テキストに「人の属性」が何種類あるか。2種類以上で新規人材として起こす。
 * 案件表の行（期間・業務内容・勤務地・役割…）にはこれらが並ばないため、
 * 経歴書の案件表を名簿と誤検出しても人材化されない。
 * ※ _extractors.gen.mjs は関数単位で切り出すため、パターン表は関数内に置く
 */
function personAttrScore(rowText: string): number {
  const PERSON_ATTR_PATTERNS = [
    /(?:年齢|歳)/,
    /(?:性別|男性|女性)/,
    /(?:単価|単金|希望額|月額)/,
    /(?:所属|雇用|個人事業主|正社員|契約社員|フリーランス|派遣)/,
    /(?:稼働|参画|開始可能|即日|即可)/,
    /(?:国籍|日本人|外国籍)/,
    /(?:最寄|通勤|住所)/,
  ]
  return PERSON_ATTR_PATTERNS.reduce((n, re) => n + (re.test(rowText) ? 1 : 0), 0)
}

/** 1つの添付・リンクから新規に起こしてよい人材数の上限。
 *  これを超える膨張は名簿誤検出の疑いが濃いため、全件を捨ててアラームを出す。
 *  ROSTER_MAX_ROWS と連動させること: これが行上限より小さいと、正当な大型名簿
 *  （実測65行）が全件却下になる（2026-08-12 に 15/30 → 70/70 へ引き上げ） */
const MAX_PROMOTED_PER_ENTRY = 70

/**
 * ゾーンD: 名簿にしか載っていない人材を新規候補者ブロックとして起こす。
 * 既存ブロックの氏名と一致しない名簿行エントリの行テキストを返す（本文ブロックと同じ検証・dedupを通す）。
 *
 * 【設計原則（2026-08-10 に構造対策として導入）】
 * 添付・リンクは「人を新規に生む」権限を無条件には持たない。行に人の属性（年齢・性別・単価・
 * 所属・稼働・国籍・最寄）が2種類以上そろって初めて人材として起こす。
 * 経歴書の案件表を名簿と誤検出しても、案件行には人の属性が無いため人材化されない
 * （実害: 個人スキルシートの「勤務地」列から駅名人材が11件生まれた・2026-08-10）。
 * 語のブロックリストを増やす対症療法ではなく、生成側に裏付けを要求する構造で防ぐ。
 */
function promoteUnassignedRosterEntries(
  rosterEntries: SourceEntry[],
  existingBlockNames: (string | null)[],
  ledger: Ledger,
): { name: string; rowText: string }[] {
  const norm = (s: string) => s.replace(/[.\s　・]/g, '').toLowerCase()
  const known = new Set(existingBlockNames.filter((n): n is string => !!n).map(norm))
  const out: { name: string; rowText: string }[] = []
  const perEntry = new Map<string, number>()
  for (const e of rosterEntries) {
    if (!e.rosterRowName) continue
    const n = norm(e.rosterRowName)
    if (n.length < 2 || known.has(n)) continue
    const score = personAttrScore(e.content)
    if (score < 2) {
      ledger.log(e.entryId, 'D-PROMOTE-REJ', `人の属性${score}種のみ:${e.rosterRowName}`)
      continue
    }
    known.add(n)
    ledger.log(e.entryId, 'D-NEWBLOCK', e.rosterRowName)
    // 由来（同一添付/リンク）ごとの生成数。entryId は行ごとに一意なので親IDで束ねる
    const originId = String(e.entryId).replace(/[#:].*$/, '')
    perEntry.set(originId, (perEntry.get(originId) ?? 0) + 1)
    out.push({ name: e.rosterRowName, rowText: e.content })
  }
  // 異常膨張ガード: 1つの添付から上限を超えて人が生まれるのは名簿誤検出の疑いが濃い。
  // 静かに大量登録するより、全件捨てて記録を残す（取りこぼしは再解析で回復できる）
  for (const [originId, count] of perEntry) {
    if (count > MAX_PROMOTED_PER_ENTRY) {
      ledger.log(originId, 'D-PROMOTE-ABORT', `${count}人は異常膨張のため全件却下`)
      console.error(`[roster-anomaly] entry=${originId} が${count}人を生成しようとしたため全件却下`)
      return []
    }
  }
  return out
}

/** 本文中の Google URL から経歴書リンク候補を1つ選ぶ（ゾーンEでは保険に降格・旧ロジック移植） */
function pickBodyResumeLink(body: string): string | null {
  const GOOGLE_URL_RE = /https:\/\/(?:drive\.google\.com\/(?:file\/d\/|open\?id=)|docs\.google\.com\/(?:spreadsheets|document)\/d\/)[^\s<>"'）\]]+/gi
  const allGoogleUrls = [...body.matchAll(GOOGLE_URL_RE)].map(m => ({ url: m[0], index: m.index ?? 0 }))
  if (allGoogleUrls.length === 0) return null
  const RESUME_KEYWORDS = ['スキルシート', '職務経歴書', '経歴書', 'レジュメ', 'resume', 'スキル']
  for (const kw of RESUME_KEYWORDS) {
    const kwIdx = body.toLowerCase().indexOf(kw.toLowerCase())
    if (kwIdx === -1) continue
    const nearby = allGoogleUrls.find(u => u.index >= kwIdx && u.index <= kwIdx + 200)
    if (nearby) return nearby.url
  }
  return allGoogleUrls.find(u => u.url.includes('spreadsheets'))?.url ?? allGoogleUrls[0].url
}

/**
 * ゾーンE: resume_url の決定（優先順位を反転）。
 * 本人に割り当てられた解析済みファイルの Storage URL が最優先。本文リンクは何も無い場合の保険。
 * 旧実装は本文リンクがあると正しくパースされた添付のアップロード自体をスキップしていた（F.Kさん実害）。
 */
async function resolveResumeUrl(
  assigned: SourceEntry[],
  rawAttachments: Attachment[],
  bodyResumeLink: string | null,
  candName: string | null,
  ledger: Ledger,
): Promise<string | null> {
  const uploadOne = async (name: string | undefined, mimeType: string, data: string, entryId: number | null): Promise<string | null> => {
    const ext = (name ?? 'bin').split('.').pop() ?? 'bin'
    // 内容ハッシュベースの安定名（再処理での重複複製を防ぐ・stableResumeName のコメント参照）
    const safeName = await stableResumeName(candName ?? 'cand', data, ext)
    const url = await uploadToStorage(safeName, mimeType, data)
    if (url) ledger.log(entryId, 'E-STO-OK', safeName)
    else ledger.log(entryId, 'E-STO-FAIL', name ?? '')
    return url
  }
  for (const e of assigned) {
    if (!e.attachment?.data) continue
    const url = await uploadOne(e.attachment.name ?? e.filename, e.attachment.mimeType, e.attachment.data, e.entryId)
    if (url) { ledger.log(e.entryId, 'E-URL-STORAGE'); return url }
  }
  // 保険: 解析対象にならなかった添付（テキスト層なしのスキャンPDF等）も旧動作どおりStorage候補にする
  for (const att of rawAttachments) {
    const isOffice = EXCEL_MIME.includes(att.mimeType) || WORD_MIME.includes(att.mimeType)
      || /\.(xlsx?|xls|docx?|ods|csv)$/i.test(att.name ?? '')
    const isPdf = att.mimeType === 'application/pdf' || /\.pdf$/i.test(att.name ?? '')
    if ((!isOffice && !isPdf) || !att.data) continue
    const url = await uploadOne(att.name, att.mimeType, att.data, null)
    if (url) { ledger.log(null, 'E-URL-STORAGE', '未解析添付フォールバック'); return url }
  }
  if (bodyResumeLink) {
    // 解析済みファイルがあるのに本文リンクへ落ちるのは Storage 失敗時のみ（設計上の不変条件）
    if (assigned.some(e => e.attachment?.data)) ledger.violate('INV-E-BODYLINK-SKIP', 'Storage失敗により本文リンクへフォールバック')
    ledger.log(null, 'E-URL-BODYLINK', bodyResumeLink.slice(0, 60))
    return bodyResumeLink
  }
  ledger.log(null, 'E-URL-NONE')
  return null
}

/** ゾーンE: skillYears を本人に割り当てられたエントリからのみ採用（旧driveSheetSkillYears無条件上書きの廃止） */
function pickSkillYears(assigned: SourceEntry[], ledger: Ledger): Record<string, number> {
  for (const e of assigned) {
    const sy = e.skillYears ?? {}
    if (Object.keys(sy).filter(k => !k.startsWith('_')).length > 0) {
      ledger.log(e.entryId, 'E-SY-FROM')
      return { ...sy }
    }
  }
  for (const e of assigned) {
    const sy = e.skillYears ?? {}
    if (Object.keys(sy).length > 0) {
      ledger.log(e.entryId, 'E-SY-FROM', '内部キーのみ')
      return { ...sy }
    }
  }
  for (const e of assigned) {
    if (e.totalProjectMonths && e.totalProjectMonths > 0) {
      ledger.log(e.entryId, 'E-SY-FROM', 'word月数')
      return { _totalProjectMonths: e.totalProjectMonths }
    }
  }
  return {}
}

/** HTMLタグを除去してプレーンテキストに変換 */
function stripHtml(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    // テーブルセル: </td> / </th> はタブ区切り、</tr> は改行
    // → 「氏名：田中」形式のHTMLテーブルでラベルと値が正しく分離される
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&thinsp;/g, ' ')
    .replace(/&#8203;/g, '')   // zero-width space
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\r\n/g, '\n')
    .replace(/\t{2,}/g, '\t')  // 連続タブを1つに
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ── Supabase Storage アップロード ────────────────────────────────────────

/**
 * ファイルを Supabase Storage の attachments バケットにアップロードし、公開URLを返す
 */
async function uploadToStorage(
  filename: string,
  mimeType: string,
  dataB64: string,
): Promise<string | null> {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !serviceRoleKey) {
    console.warn('[Storage Upload] SUPABASE_URL または SUPABASE_SERVICE_ROLE_KEY が未設定')
    return null
  }
  try {
    const fileBytes = Uint8Array.from(atob(dataB64), c => c.charCodeAt(0))
    // Storage キーに使えない文字（日本語・スペース・括弧等）を除去
    const safeFilename = filename.replace(/[^\w.\-]/g, '_').replace(/_+/g, '_')
    const path = `resumes/${safeFilename}`
    const client = createClient(supabaseUrl, serviceRoleKey)
    const { error } = await client.storage
      .from('attachments')
      // cacheControl: ファイル名に内容ハッシュが入っている（= 同じパスなら同じ中身）ので
      // 長期キャッシュしてよい。既定のままだと CDN・ブラウザとも保持せず、
      // 経歴書を開くたびに実体が egress として出ていく。
      // サイズ実測（2026-09-22・AI校正対象634ファイルに HEAD）:
      //   平均 180KB / 中央 63KB / 最大 5.9MB
      //   （それ以前に書いてあった「平均315KB・最大1.8MB」は母集団も時期も違う古い値）
      .upload(path, fileBytes, { contentType: mimeType, upsert: true, cacheControl: '31536000' })
    if (error) {
      console.error(`[Storage Upload] アップロード失敗: ${error.message}`)
      return null
    }
    const { data: urlData } = client.storage.from('attachments').getPublicUrl(path)
    const publicUrl = urlData.publicUrl
    return publicUrl
  } catch (e) {
    console.error('[Storage Upload] 例外:', e)
    return null
  }
}

// ── Box URL 連携 ──────────────────────────────────────────────────────────

/** メール本文から Box 共有URLを抽出する */
function extractBoxUrls(body: string): string[] {
  const matches = body.matchAll(/https?:\/\/(?:[\w-]+\.)?box\.com\/s\/[\w-]+/g)
  return [...new Set([...matches].map(m => m[0]))]
}

/**
 * Google サービスアカウント JSON から OAuth2 アクセストークンを取得する（RS256 JWT）
 * Deno の crypto.subtle を使用するため Node.js の crypto 不要
 */
async function getGoogleAccessToken(
  sa: { client_email: string; private_key: string },
  scope: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const encodeBase64Url = (obj: object) =>
    btoa(JSON.stringify(obj)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  const headerB64 = encodeBase64Url({ alg: 'RS256', typ: 'JWT' })
  const payloadB64 = encodeBase64Url({
    iss: sa.client_email,
    scope,
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  })
  const signingInput = `${headerB64}.${payloadB64}`

  // PEM → DER 変換
  const pemBody = sa.private_key
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s/g, '')
  const derBuffer = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0))

  const privateKey = await crypto.subtle.importKey(
    'pkcs8',
    derBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(signingInput),
  )
  const signatureB64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')

  const jwt = `${signingInput}.${signatureB64}`

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  })
  if (!tokenRes.ok) {
    throw new Error(`Google OAuthトークン取得失敗: ${tokenRes.status} ${await tokenRes.text()}`)
  }
  const tokenData = (await tokenRes.json()) as { access_token: string }
  return tokenData.access_token
}

/**
 * Box URL を Googleスプレッドシートの boxurl 列（A列）に追記する
 * 失敗してもメイン処理には影響させない（try/catch で握りつぶす）
 */
async function appendToBoxSpreadsheet(boxUrls: string[]): Promise<void> {
  if (boxUrls.length === 0) return
  const spreadsheetId = Deno.env.get('BOX_SPREADSHEET_ID')
  const saJson = Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON')
  if (!spreadsheetId || !saJson) {
    console.warn('[BoxSheet] BOX_SPREADSHEET_ID または GOOGLE_SERVICE_ACCOUNT_JSON が未設定のためスキップ')
    return
  }
  try {
    let sa: { client_email: string; private_key: string }
    try {
      sa = JSON.parse(saJson) as { client_email: string; private_key: string }
    } catch {
      console.error('[BoxSheet] GOOGLE_SERVICE_ACCOUNT_JSON が有効なJSONではありません。Supabase Secretsに正しいサービスアカウントJSONを登録してください。')
      return
    }
    const accessToken = await getGoogleAccessToken(sa, 'https://www.googleapis.com/auth/spreadsheets')
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/A:A:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values: boxUrls.map((u) => [u]) }),
    })
    if (!res.ok) {
      console.error('[BoxSheet] スプレッドシート書き込みエラー', res.status, await res.text())
    }
  } catch (e) {
    console.error('[BoxSheet] スプレッドシート書き込み例外:', e)
  }
}

/**
 * 本文に「人の履歴」が書かれているか（氏名の見出し ＋ 年齢/単価/最寄駅）。
 *
 * 営業メール用のスキップ判定（研修報告・案件勧誘・商用勧誘・件名キーワード）を
 * 掛けてよいかの門番。**poll-email の hasCandidateProfileBody と同じ判定**で、
 * 片方だけ直すと段で落ちるので必ず両方そろえること。
 *
 * 氏名の見出しは `氏名：` だけでなく `【氏名】` `【名　前】` `要員番号` も拾う。
 * 送信元ごとに書式が違い、コロン限定では大半が漏れていた。
 * 案件メールの募集年齢（「45歳まで」「23歳以上」）は人の年齢ではないので除く。
 */
function bodyHasCandidateProfile(text: string): boolean {
  const s = String(text ?? '').slice(0, 4000)
  const hasNameLabel =
    /(?:氏\s*名|お名前|ご氏名|名\s*前|要員番号|技術者番号|イニシャル)\s*[：:】]/.test(s) ||
    /【\s*(?:氏\s*名|名\s*前|お名前)\s*】/.test(s)
  if (!hasNameLabel) return false
  const hasPersonAttr =
    /\d{2}\s*歳/.test(s) ||
    /(?:年\s*齢|単\s*価|希望単価|最寄\s*り?\s*駅|稼[働動]\s*開始)\s*[：:】]/.test(s) ||
    /【\s*(?:年\s*齢|単\s*価|最寄\s*り?\s*駅)\s*】/.test(s)
  if (!hasPersonAttr) return false
  const onlyAgeRequirement =
    /\d{2}\s*歳\s*(?:位|くらい|程度|前後)?\s*(?:まで|迄|以下|未満|以上)/.test(s) &&
    !/(?:年\s*齢|単\s*価|最寄\s*り?\s*駅)\s*[：:】]/.test(s)
  return !onlyAgeRequirement
}

/** SHA-256 を16進文字列で返す */
async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Storage 保存用の安定ファイル名を生成する。
 * ファイル名の一意部分に「アップロード時刻(Date.now)」ではなく「ファイル内容のSHA-256」を使う。
 *  - 同一内容を再処理した場合 → 同じハッシュ = 同じパス = upsert で上書き（重複ファイルを作らない）
 *  - 別内容（同姓同名の別人など）→ 違うハッシュ = 別パス（衝突して上書きし合う事故を防ぐ）
 * これにより「poll-email の再処理ループで同じ添付が別名で大量複製される」問題と、
 * 「同名衝突で別人のファイルを上書きする」問題を同時に防ぐ。
 * @param prefix 人が読める接頭辞（候補者名や駅名など。無くても正しく動作する）
 * @param dataB64 添付本体（base64）。ハッシュ計算の対象
 */
async function stableResumeName(prefix: string, dataB64: string, ext: string): Promise<string> {
  const hash = (await sha256Hex(dataB64)).slice(0, 20)
  const safePrefix = (prefix || 'cand').replace(/[.\s　・]/g, '_').replace(/[^\w]/g, '').slice(0, 40)
  return `${safePrefix}_${hash}.${ext}`
}

/**
 * 重複メール判定（from + subject + 本文先頭200文字のハッシュ）
 * @param dedupSalt 添付分割時に各呼び出しを区別するためのサフィックス（省略時は空文字）
 * @returns true なら重複（処理済み）
 * 非重複の場合、ハッシュを app_config に記録して次回以降の判定に使う
 */
async function checkEmailDuplicate(
  supabase: ReturnType<typeof import('https://esm.sh/@supabase/supabase-js@2').createClient>,
  from: string,
  subject: string,
  body: string,
  dedupSalt = '',
): Promise<{ isDuplicate: boolean; configKey: string }> {
  try {
    const hash = await sha256Hex(`${from}|${subject}|${body.slice(0, 200)}|${dedupSalt}`)
    const configKey = `ehash_${hash.slice(0, 24)}`
    const { data } = await supabase.from('app_config').select('value').eq('key', configKey).maybeSingle()
    if (data?.value) {
      const storedAt = new Date(data.value).getTime()
      if (Date.now() - storedAt < 12 * 60 * 60 * 1000) {
        return { isDuplicate: true, configKey }
      }
    }
    return { isDuplicate: false, configKey }
  } catch (e) {
    console.warn('[DEDUP] 重複判定失敗、続行:', String(e))
    return { isDuplicate: false, configKey: '' }
  }
}

/** 処理成功時にDEDUPハッシュを確定記録する */
async function markEmailProcessed(
  supabase: ReturnType<typeof import('https://esm.sh/@supabase/supabase-js@2').createClient>,
  configKey: string,
): Promise<void> {
  if (!configKey) return
  try {
    await supabase.from('app_config').upsert(
      { key: configKey, value: new Date().toISOString() },
      { onConflict: 'key' },
    )
  } catch (e) {
    console.warn('[DEDUP] ハッシュ記録失敗:', String(e))
  }
}

/** 処理失敗時にDEDUPハッシュを削除して次回再試行できるようにする */
async function unmarkEmailProcessed(
  supabase: ReturnType<typeof import('https://esm.sh/@supabase/supabase-js@2').createClient>,
  configKey: string,
): Promise<void> {
  if (!configKey) return
  try {
    await supabase.from('app_config').delete().eq('key', configKey)
    console.log('[DEDUP] 処理失敗のためハッシュを削除、次回再試行:', configKey)
  } catch (e) {
    console.warn('[DEDUP] ハッシュ削除失敗:', String(e))
  }
}

/**
 * 複数人材メールで、ブロック（人材）と添付ファイルを名前・駅名で「全体最適」に割り当てる。
 *
 * 送信側が「1メール複数人材 + 各人のExcelを1ファイルずつ添付」する形式に対応:
 *   - ファイル名 "Y.N_神立.xlsx" → 名前 "Y.N" もしくは駅名 "神立" を手がかりに紐付け
 *
 * 2 パス方式で誤割当を防ぐ:
 *   - パス1 名前マッチ（厳密）: ファイル名にイニシャル/フルネームが含まれるブロックへ確実に割り当て
 *   - パス2 駅名マッチ（弱い手がかり）: パス1で残ったブロックのみ対象。
 *           ただし「ファイル名に自分以外のブロック名が含まれる」場合は他人の経歴書とみなしスキップ
 *
 * 例: N.U（浦和駅）と D.U（浦和駅）が同一メール、添付が "D.U_浦和駅.xlsx" のとき
 *   - パス1: D.U が名前マッチ → D.U に割当
 *   - パス2: N.U が駅(浦和)で当たるが、ファイル名に他人 "D.U" が含まれるため奪わずスキップ
 *
 * 一方、ファイル名が駅名のみ（例: "浦和.xlsx"）で他人名を含まなければ、駅マッチで正常に割り当てる。
 *
 * @returns Map<blockIdx, attachment>
 */
interface AssignableAttachment { label: string; content?: string }
interface AttachTargetBlock { name: string | null; station: string | null; text?: string }

// ※ シグネチャに波括弧入りの型リテラルを書かないこと。sync_extractors.mjs の
//    関数末尾検出（波括弧対応）が誤認して _extractors.gen.mjs が壊れる
function assignAttachmentsToBlocks<T extends AssignableAttachment>(
  blocks: AttachTargetBlock[],
  attachments: T[],
): Map<number, T> {
  const result = new Map<number, { label: string; content?: string; skillYears?: Record<string, number> }>()
  if (attachments.length === 0 || blocks.length === 0) return result

  const normFiles = attachments.map(att => {
    const filenameMatch = att.label.match(/\(([^)]+)\)/)
    const raw = filenameMatch ? filenameMatch[1] : att.label
    return raw.toLowerCase().replace(/[.\s　]/g, '')
  })
  // 全ブロックの正規化名（パス2で「他人の名前を含むファイル」を除外するため）
  const allNormNames = blocks
    .map(b => (b.name ? b.name.replace(/[.\s　]/g, '').toLowerCase() : ''))
    .filter(n => n.length >= 2)
  const used = new Set<number>()

  // ── パス1: 名前マッチ（ファイル名にブロック名が含まれる） ──
  blocks.forEach((b, blockIdx) => {
    if (!b.name) return
    const normName = b.name.replace(/[.\s　]/g, '').toLowerCase()
    if (normName.length < 2) return
    for (let i = 0; i < attachments.length; i++) {
      if (used.has(i)) continue
      if (normFiles[i].includes(normName)) {
        result.set(blockIdx, attachments[i])
        used.add(i)
        break
      }
    }
  })

  // ── パス1.5: 管理番号マッチ ──
  // キャル等は添付名が「24272職務経歴書.xls」のような管理番号のみで、本文ブロック側に
  // 「①■24272 …」と同じ番号が書かれる。名前・駅のどちらでも当たらない
  // （2026-08-12 実測: D-UNASSIGNED 7件/3日の主因）。
  // 4〜6桁の独立した数字列（前後に数字が続かない）を、ブロック側・ファイル名側の
  // 双方でちょうど1箇所にしか現れない場合に限り照合する。西暦4桁や日付8桁の
  // 偶然一致は、桁数制限と一意性条件で除外される（件名は全ブロック共通に含まれる
  // ため、件名由来の番号は一意にならず自然に無効化される）
  {
    const numsOf = (s: string) => [...s.matchAll(/(?<!\d)\d{4,6}(?!\d)/g)].map((m) => m[0])
    const byNum = (entries: Array<[number, string[]]>) => {
      const map = new Map<string, number[]>()
      for (const [idx, nums] of entries) {
        for (const n of new Set(nums)) map.set(n, [...(map.get(n) ?? []), idx])
      }
      return map
    }
    // 冒頭の一覧（「本日は下記の要員をご紹介いたします ①■5756 ②■24130 ③■31873」）が
    // 1人目のブロックに含まれると、他人の番号まで1人目に出てしまい「1箇所だけ」の条件が
    // 崩れて2人目以降が全滅する（2026-08-29 実測・キャル(株) 12人）。
    // 各ブロックでは「その番号が最も詳しく書かれている1箇所」だけを数える:
    //   ある番号が複数ブロックに現れる場合、その番号の前後の記述量が最も多いブロックを
    //   本人とみなす。一覧行は短く、本人ブロックは長いので分離できる。
    const contextLenOf = (s: string, n: string) => {
      let best = 0
      for (const m of s.matchAll(new RegExp(`(?<!\\d)${n}(?!\\d)`, 'g'))) {
        // その番号を含む行の長さを、その番号の「詳しさ」とみなす
        const start = s.lastIndexOf('\n', m.index ?? 0) + 1
        const endRel = s.indexOf('\n', m.index ?? 0)
        const end = endRel === -1 ? s.length : endRel
        best = Math.max(best, end - start)
      }
      return best
    }
    const blockNumsRaw = byNum(blocks.map((b, i) => [i, numsOf(b.text ?? '')]))
    const blockNums = new Map<string, number[]>()
    for (const [n, idxs] of blockNumsRaw) {
      if (idxs.length <= 1) { blockNums.set(n, idxs); continue }
      // 同じ番号が複数ブロックにある → 最も詳しく書かれているブロックだけを残す
      const scored = idxs.map((i) => ({ i, len: contextLenOf(blocks[i].text ?? '', n) }))
      const max = Math.max(...scored.map((s) => s.len))
      const winners = scored.filter((s) => s.len === max).map((s) => s.i)
      blockNums.set(n, winners)
    }
    const attNums = byNum(attachments.map((att, i) => {
      const filenameMatch = att.label.match(/\(([^)]+)\)/)
      return [i, numsOf(filenameMatch ? filenameMatch[1] : att.label)]
    }))
    for (const [n, bIdxs] of blockNums) {
      const aIdxs = attNums.get(n)
      if (!aIdxs || bIdxs.length !== 1 || aIdxs.length !== 1) continue
      const bi = bIdxs[0], ai = aIdxs[0]
      if (result.has(bi) || used.has(ai)) continue
      result.set(bi, attachments[ai])
      used.add(ai)
    }
  }

  // ── パス2: 駅名マッチ（パス1で未割当のブロックのみ・他人名を含むファイルは除外） ──
  blocks.forEach((b, blockIdx) => {
    if (result.has(blockIdx)) return
    const station = b.station
    if (!station || station.length < 2) return
    const myNorm = b.name ? b.name.replace(/[.\s　]/g, '').toLowerCase() : ''
    const stationLower = station.toLowerCase()
    for (let i = 0; i < attachments.length; i++) {
      if (used.has(i)) continue
      if (!normFiles[i].includes(stationLower)) continue
      // ファイル名に自分以外のブロック名が含まれる → 他人の経歴書なので奪わない
      const belongsToOther = allNormNames.some(n => n !== myNorm && normFiles[i].includes(n))
      if (belongsToOther) {
        continue
      }
      result.set(blockIdx, attachments[i])
      used.add(i)
      break
    }
  })

  // ── パス2.5: ファイル内容にイニシャルが含まれる（ファイル名がランダムな場合の対策） ──
  // ファイル名で判別できなかった場合、Excel/Wordのテキスト内容からイニシャルを探す。
  // 他のブロックのイニシャルも含む場合は曖昧なため除外する。
  blocks.forEach((b, blockIdx) => {
    if (result.has(blockIdx)) return
    if (!b.name) return
    const myNormName = b.name.replace(/[.\s　]/g, '').toLowerCase()
    if (myNormName.length < 2) return
    for (let i = 0; i < attachments.length; i++) {
      if (used.has(i)) continue
      // 空白（\s）は除去しない: 添付内の別セル・別行の値を跨いで連結されると、短いイニシャル
      // （2文字）が偶然一致してしまう事故になるため（例: "JBOSS"+"FrameWork" → "…ossf…"）。
      const content = (attachments[i].content ?? '').toLowerCase().replace(/[.]/g, '')
      if (!content.includes(myNormName)) continue
      // 他のブロックのイニシャルも含まれる → 曖昧なので除外
      const ambiguous = allNormNames.some(n => n !== myNormName && n.length >= 2 && content.includes(n))
      if (ambiguous) continue
      result.set(blockIdx, attachments[i])
      used.add(i)
      break
    }
  })

  // ── パス3: 1対1残余マッチング（未割当ブロック数 == 未使用添付数 == 1 の場合） ──
  // ファイル名に誰の名前も駅名もない「職務経歴書.xlsx」等の汎用名でも
  // 残り1件同士なら安全に割り当てられる（順序依存リスクを最小化）
  const unmatchedBlockIdxs = blocks
    .map((_, i) => i)
    .filter(i => !result.has(i) && blocks[i].name)
  const unusedAttachIdxs = attachments
    .map((_, i) => i)
    .filter(i => !used.has(i))
  if (unmatchedBlockIdxs.length === 1 && unusedAttachIdxs.length === 1) {
    const blockIdx = unmatchedBlockIdxs[0]
    const attIdx = unusedAttachIdxs[0]
    result.set(blockIdx, attachments[attIdx])
    used.add(attIdx)
  }

  return result
}

/**
 * 1メールに複数人材が区切り線（`*****`/`-----` 8文字以上）で並んでいる場合に分割する。
 *
 * メール構造（Phoenixテクノロジーズ等）:
 *   [前置き]
 *   N0774 MT (61才 男性)   ← 各ブロックの直前行が氏名
 *   ********...
 *   【時　期】即日
 *   【単　価】65万
 *   ...
 *   ********...
 *   N0773 OM ...
 *
 * 戻り値: ブロックが2件以上あれば string[] を返す。1件以下なら null。
 */
// 構造化フィールドを含む判定（【氏名】/ ◇◆ ラベル / 名前：ラベルなし形式）
// ■氏名：形式（■●▪▶ 等のビュレット付き）も認識
// 「■MM（石川町）男性・57歳」のように括弧内が駅名で■が付かず「最寄駅：」「希望単金：」等の
// フィールド行が続く形式もあるため、ビュレット文字は必須にせず・「単金」表記も許容する
// ※ splitMultiCandidateBody と detectRoster（名簿判定）で共用するためモジュールスコープに置く
const MULTI_CANDIDATE_FIELD_RE = /【[^】]{1,10}】|[◇◆][^\n：:]{1,15}[：:]|(?:^|\n)[ 　]*[■●▪▶]?[ 　]*(?:名前|氏[ 　]*名)[　 ]*[：:]|[■●▪▶]?[ 　]*(?:最寄(?:り?駅?)|希望単価|希望単金|スキル|業務経験|稼働開始|稼働時期|アピール)/
// 【 氏 名 】（半角スペース区切り形式）・■氏名：形式・■SI（28歳／男性）形式にも対応
// 「■MM（石川町）男性・57歳」（括弧内は駅名、性別・年齢は括弧の外に「・」区切りで続く）にも対応
const MULTI_NAME_FIELD_RE = /【[^】]{0,5}(?:氏名|お名前|名前|姓名|氏　名|氏　　名|名　前|名　　前)[^】]{0,5}】|【氏[^】]{0,3}】|【[ 　]*氏[ 　]*名[ 　]*】|【[ 　]*名[ 　]*前[ 　]*】|^[■●▪▶]?[ 　]*氏[ 　]*名[　 ]*[：:]|^[■●▪▶◇◆]?[ 　]*名[ 　]*前[　 ]*[：:]|^[■●▪▶◆◇][A-Za-zＡ-Ｚａ-ｚ.\-]{1,8}（\d+歳|^[■●▪▶◆◇][A-Za-zＡ-Ｚａ-ｚ]{1,10}[（(][^)）\d]{1,15}[）)][　 ]*(?:男性|女性|男|女)[・･]/m

// 行頭の連番で人を並べる名簿の見出し行（「1．ＢＢＫ（最寄駅：JR総武線・津田沼駅）」）。
//
// 2026-10-20 実害: マクロシステムの「要員4名」メールが1行に潰れ、画面は「氏名未取得」、
// スキルは4人ぶんの合算（Ruby/C++/COBOL/Delphi…）になっていた。何にでも当たる行になる。
// 区切り線が「＜即～＞ーーーー…」と前置き付きのため ^[ー]{8,} に当たらず、
// 人の境目は連番見出しだけだった。
//
// ⚠ 連番は「アピールの箇条書き」にも使われる。本番にあった連番メール4通のうち
//   **3通は1人**（「1. 炎上・遅延案件を確実に完遂させるPM/リカバリー推進力」など）で、
//   素朴に連番で切ると1人が3つに割れる。そこで人の見出しとみなすのは
//   **連番＋短い氏名＋（最寄駅・年齢・性別）** の形だけに限る。
const NUMBERED_PERSON_NAME_SRC = '[0-9０-９]{1,2}[．.][ 　]*([A-Za-zＡ-Ｚａ-ｚ][A-Za-zＡ-Ｚａ-ｚ.\\-]{0,9}|[一-龯ぁ-んァ-ヶー]{2,8})[（(][^）)\\n]{0,40}(?:最寄|駅|歳|才|男性|女性)'
// 1人ぶんのプロフィールの印（splitMultiCandidateBody の「氏名欄が1人目にしか無い名簿」用）
const PROFILE_RATE_RE = /【[^】\n]{0,6}単[ 　]*[価金][^】\n]{0,6}】|(?:^|\n)[ 　]*[■●▪▶◇◆・]?[ 　]*(?:希望)?単[ 　]*[価金][ 　]*[：:]/
const PROFILE_PLACE_RE = /【[^】\n]{0,6}(?:最[ 　]*寄|稼[ 　]*働)[^】\n]{0,6}】|(?:^|\n)[ 　]*[■●▪▶◇◆・]?[ 　]*(?:最寄り?駅?|稼働(?:開始|時期)?)[ 　]*[：:]/
const NUMBERED_PERSON_HEAD_RE = new RegExp(`^[ 　]{0,3}${NUMBERED_PERSON_NAME_SRC}`)
const NUMBERED_PERSON_NAME_RE = new RegExp(`(?:^|[\\n\\r])[ 　]{0,3}${NUMBERED_PERSON_NAME_SRC}`)

function splitMultiCandidateBody(body: string): string[] | null {
  const CANDIDATE_FIELD_RE = MULTI_CANDIDATE_FIELD_RE
  const NAME_FIELD_RE = MULTI_NAME_FIELD_RE
  const lines = body.split(/\r?\n/)

  // 連番見出しでの分割（区切り線が無い形式）。区切り線での分割が効かなかったときだけ使う
  function trySplitNumbered(): string[] | null {
    const heads: number[] = []
    for (let i = 0; i < lines.length; i++) {
      if (NUMBERED_PERSON_HEAD_RE.test(lines[i])) heads.push(i)
    }
    if (heads.length < 2) return null
    // 1,2,3… と連続していること。番号が飛ぶ・1から始まらないものは人の並びとみなさない
    for (let k = 0; k < heads.length; k++) {
      const num = lines[heads[k]].match(/[0-9０-９]{1,2}/)?.[0] ?? ''
      const half = Number(num.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)))
      if (half !== k + 1) return null
    }
    const blocks: string[] = []
    for (let k = 0; k < heads.length; k++) {
      const end = k + 1 < heads.length ? heads[k + 1] : lines.length
      const content = lines.slice(heads[k], end).join('\n').trim()
      // 1つでも人材の項目を持たないブロックがあれば、人の並びではないと判断して分割しない
      if (content.length < 50 || !CANDIDATE_FIELD_RE.test(content)) return null
      blocks.push(content)
    }
    return blocks.length >= 2 ? blocks : null
  }

  function trySplit(delimRe: RegExp): string[] | null {
    const delimIndices: number[] = []
    for (let i = 0; i < lines.length; i++) {
      if (delimRe.test(lines[i])) delimIndices.push(i)
    }
    if (delimIndices.length < 2) return null
    const delimSet = new Set(delimIndices)
    const allParts: string[] = []
    let current: string[] = []
    for (let i = 0; i < lines.length; i++) {
      if (delimSet.has(i)) { allParts.push(current.join('\n')); current = [] }
      else current.push(lines[i])
    }
    if (current.length > 0) allParts.push(current.join('\n'))
    // フッター・法的免責文・「以上になります」ブロックを候補者として処理しない
    const FOOTER_BLOCK_RE = /^(?:以上になります|以上です|よろしくお願いいたします|本メールに記載された|【重要[：:])/
    const blocks: string[] = []
    // allParts[0]（先頭区切り線より前）は通常「挨拶文等の前置きのみ」だが、先頭の候補者の
    // 直前に区切り線を置かず挨拶文にそのまま続けて書くテンプレートでは、allParts[0] 自体に
    // 1人目の候補者情報が紛れ込む（区切り線が2人目以降にしか無いため）。NAME_FIELD_RE の
    // マッチ位置以降を切り出せば、その候補者ブロックだけを回収できる。
    const preamble = allParts[0] ?? ''
    const preambleNameMatch = preamble.match(NAME_FIELD_RE)
    if (preambleNameMatch && preambleNameMatch.index !== undefined) {
      const leadingBlock = preamble.slice(preambleNameMatch.index).trim()
      if (leadingBlock.length >= 50 && CANDIDATE_FIELD_RE.test(leadingBlock)) {
        blocks.push(leadingBlock)
      }
    }
    for (let i = 1; i < allParts.length; i++) {
      const content = allParts[i].trim()
      if (!content || content.length < 50) continue
      if (FOOTER_BLOCK_RE.test(content.slice(0, 100))) continue
      if (!CANDIDATE_FIELD_RE.test(content)) continue
      const prevPart = allParts[i - 1] ?? ''
      const prevLines = prevPart.split(/\r?\n/).map((l: string) => l.trim()).filter(Boolean)
      const nameLine = prevLines[prevLines.length - 1] ?? ''
      const block = (nameLine && prevPart.trim().length < 80 && !CANDIDATE_FIELD_RE.test(prevPart.trim()))
        ? `${nameLine}\n${content}` : content
      blocks.push(block)
    }
    const blocksWithName = blocks.filter(b => NAME_FIELD_RE.test(b))
    if (blocksWithName.length >= 2) return blocks

    // ── 氏名欄が1人目にしか無い名簿（2026-12-02 実害・CielZero）──
    // 「Osa1348 紹介文 / ---- / 【氏名】K【最寄】【単価】… / ---- / Osa0157 紹介文 / ---- /
    //  【最寄】【単価】…（氏名欄なし）」の形。氏名欄のあるブロックが1つなので分割せず、
    // **3人が1人（K）に合体**して登録された。C#・Java は2・3人目のスキルなのに K に付き、
    // 「大阪 C#/Java」の通知ルールで K が通知された（K 本人はインフラPM）。
    // 人の境目は「単価」と「最寄/稼働」の両方を持つブロック。1人の情報が区切り線で
    // 章立てされていても、単価と最寄を2回書くことはまず無い。
    // 直前の区切りが紹介文（項目なし）ならその人の紹介としてブロックの頭に付ける
    // （管理番号「Osa0157」が経歴書のファイル名と突き合わせる手がかりになる）。
    const isProfile = (s: string) => PROFILE_RATE_RE.test(s) && PROFILE_PLACE_RE.test(s)
    const profileBlocks: string[] = []
    // 先頭の区切り線より前に1人目が書かれている形（挨拶文に続けて1人目）。
    // 最初の項目行の行頭から切り出す（挨拶文を人の情報に混ぜない）
    if (isProfile(preamble)) {
      const at = preamble.search(CANDIDATE_FIELD_RE)
      const lineStart = at >= 0 ? preamble.lastIndexOf('\n', at) + 1 : 0
      profileBlocks.push(preamble.slice(lineStart).trim())
    }
    for (let i = 1; i < allParts.length; i++) {
      const content = allParts[i].trim()
      if (!isProfile(content)) continue
      let intro = ''
      const prev = (allParts[i - 1] ?? '').trim()
      if (prev && !CANDIDATE_FIELD_RE.test(prev)) {
        // 前置き（挨拶文込み）なら最後の段落だけ。宛名・挨拶を人の情報に混ぜない
        intro = i === 1 ? (prev.split(/\n[ 　]*\n/).pop() ?? '').trim() : prev
        // 署名・返信の引用ヘッダは紹介文ではない。住所（大阪府…）が人の居住地に化ける
        // （控え実測: 返信スレッドで当社の署名がブロックの頭に付いた・2026-12-02）
        if (intro.length > 800 || /〒|TEL|Tel|E-?Mail|mailto:|https?:\/\/|^From:|^件名[:：]|元のメッセージ/m.test(intro)) intro = ''
      }
      profileBlocks.push(intro ? `${intro}\n${content}` : content)
    }
    return profileBlocks.length >= 2 ? profileBlocks : null
  }

  // Pass 1: = と ー のみ（- を除外して laize 形式の内部 ---- による誤分割を防ぐ）
  // Pass 2: - を含む全パターン（ical 等の --- のみの形式に対応）
  // Pass 1: - を除外（laize 内部の ---- による誤分割防止）。━ U+2501 / ─ U+2500 / ― U+2015 / — U+2014 / ー U+30FC を含む
  //         全角ビュレット ●○■□◆◇ の連続も区切り線として扱う（ai-more 等が候補者間の区切りに使用。
  //         これが無いと「●●●●…」区切りの複数人名簿が1人目だけの単一候補者に潰れる実害があった）
  // Pass 2: - も含む（ical 等の --- のみ形式に対応）
  // Pass 3: 区切り線が無く、行頭の連番だけで人が並ぶ形式（マクロシステム等）
  return trySplit(/^[\*=＊＝━ーー─―—●○■□◆◇]{8,}\s*$/)
      ?? trySplit(/^[\*\-=＊＝━ーー─―—●○■□◆◇]{8,}\s*$/)
      ?? trySplitNumbered()
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  // リクエスト開始時刻（リンク取得の共有時間予算 linkFetchDeadline の基準）
  const _t0 = Date.now()
  let traceRid = ''
  /** 最後に「ここまで進んだ」状態（FATAL 時に記録） */
  let tracePhase = 'none'
  /** DEDUPハッシュのapp_configキー（処理成功時に確定記録、失敗時に削除するためcatch外で保持） */
  let dedupConfigKey = ''

  try {
    traceRid = crypto.randomUUID().slice(0, 8)
    // ゾーンT: エントリ台帳（全ゾーンのステージコード・不変条件違反を記録）
    const ledger = createLedger(traceRid)
    tracePhase = 'parse_raw'
    // form-urlencoded と JSON 両対応
    const contentType = req.headers.get('content-type') ?? ''
    let raw: Record<string, string> = {}

    if (contentType.includes('application/x-www-form-urlencoded')) {
      const text = await req.text()
      const params = new URLSearchParams(text)
      for (const [k, v] of params.entries()) raw[k] = v
    } else if (contentType.includes('multipart/form-data')) {
      const fd = await req.formData()
      for (const [k, v] of fd.entries()) {
        if (typeof v === 'string') {
          raw[k] = v
        } else if (v instanceof Blob) {
          const ab = await v.arrayBuffer()
          const b64 = uint8ToBase64(new Uint8Array(ab))
          const mime = v.type || 'application/octet-stream'
          const fileName = v instanceof File ? v.name : k
          if (!raw['attachment[data]']) {
            raw['attachment[data]'] = b64
            raw['attachment[mimeType]'] = mime
            raw['attachment[name]'] = fileName || k
          }
        }
      }
    } else {
      const j = (await req.json()) as Record<string, unknown>
      for (const [k, v] of Object.entries(j)) {
        raw[k] = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
      }
    }

    mergeUrlSearchParamsIntoRaw(req, raw)

    const rawKeys = Object.keys(raw).sort()
    const pickedMode = pickInboundMode(raw, req)
    let queryHasMode = false
    try {
      const u = new URL(req.url)
      queryHasMode = u.searchParams.has('mode') || u.searchParams.has('data_env')
    } catch { /* ignore */ }
    const inboundDataEnv = resolveInboundDataEnv(pickedMode)
    tracePhase = 'resolved_env_type'

    const type: string = normalizeInboundType(raw.type)
    /** 手動登録など、app_config フラグをバイパスして強制処理する場合は true */
    const forceProcess: boolean = raw.force === 'true'
    /** 再解析時に指定された既存候補者 ID。このブロックに対応するブロックを強制 UPDATE するために使う */
    const targetCandidateId: string | null = raw.target_candidate_id ?? null
    const from: string = parseFrom(raw.from ?? '')
    const subject: string = raw.subject ?? ''

    // 添付ファイルの解決（attachment[data] 形式 → Attachment オブジェクト）
    //
    // ⚠ **スキップ判定より前に置くこと。** ここは `raw` を読むだけの純粋な解釈で副作用が無い。
    //    下の MAILER_DAEMON / OWN_DOMAIN スキップが `attachments` を渡しており、
    //    宣言がスキップより後ろにあった間、両経路が
    //    `Cannot access 'attachments' before initialization` で例外になっていた
    //    （ai_logs に36件。2026-10-03 に夜間健診が検出）。
    //    スキップでも添付の件数は必ず残す決まりなので、渡さない形では直さない。
    let attachments: Attachment[] = []
    if (raw['attachment[data]']) {
      attachments = [{
        data: raw['attachment[data]'],
        mimeType: raw['attachment[mimeType]'] ?? '',
        name: raw['attachment[name]'] ?? undefined,
      }]
    } else if (raw.attachmentsJson) {
      try {
        const parsed = JSON.parse(raw.attachmentsJson) as unknown
        if (Array.isArray(parsed)) attachments = attachmentsFromParsedArray(parsed)
      } catch { /* ignore */ }
    } else if (Array.isArray(raw.attachments)) {
      attachments = attachmentsFromParsedArray(raw.attachments)
    } else if (typeof raw.attachments === 'string' && raw.attachments.trim()) {
      attachments = attachmentsFromJsonArrayString(raw.attachments)
    }

    // ── MAILER-DAEMON: 配信失敗通知は無条件スキップ ──────────────────────
    if (/^mailer-daemon/i.test(from) || /^mailer-daemon/i.test(subject)) {
      return await respondSkipped('MAILER_DAEMON', { rid: traceRid, from, subject, attachments })
    }

    // ── 自社ドメインスキップ: force=true（手動登録・再解析）またはデモ環境はバイパス ──────
    if (!forceProcess && inboundDataEnv === 'prod') {
      const supabaseUrl2 = Deno.env.get('SUPABASE_URL') ?? ''
      const serviceKey2 = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
      const ownDomain = await loadOwnEmailDomain(supabaseUrl2, serviceKey2)
      if (ownDomain) {
        const fromDomain = from.split('@')[1]?.toLowerCase() ?? ''
        if (fromDomain === ownDomain.toLowerCase()) {
          return await respondSkipped('OWN_DOMAIN', { rid: traceRid, from, subject, attachments }, { ownDomain })
        }
      }
    }
    // Outlookがメールを実際に受信した日時（poll-emailから渡される）
    const emailReceivedAt: string | null = typeof raw.email_received_at === 'string' ? raw.email_received_at : null
    const pickedPlain = pickEmailPlainBody(raw)
    let rawBody: string = pickedPlain
    rawBody = unwrapMicrosoftGraphBody(rawBody)
    if (!rawBody.trim() && pickedPlain.trim()) {
      console.warn('[body] unwrap で空のため pickedPlain にフォールバック', { picked_len: pickedPlain.length })
      rawBody = pickedPlain.trim()
    }
    // HTMLタグが含まれている場合は除去してプレーンテキスト化
    // <br> のみのメールや <ul><li> 形式も検出対象に含める
    let body: string = rawBody.includes('<html') || rawBody.includes('<div') || rawBody.includes('<p ')
      || rawBody.includes('<p>') || rawBody.includes('<table') || rawBody.includes('<span') || rawBody.includes('<td')
      || rawBody.includes('<br') || rawBody.includes('<ul') || rawBody.includes('<ol') || rawBody.includes('<li')
      || rawBody.includes('<h1') || rawBody.includes('<h2') || rawBody.includes('<h3')
      ? stripHtml(rawBody)
      : rawBody
    // stripHtml が過剰に空になるケース（構造だけの HTML 等）は解析不能になるため raw にフォールバック
    // ただし rawBody 自体もタグ除去後に空なら HTML 構造のみ（空ボディ等）→ フォールバックしない
    if (!body.trim() && rawBody.trim()) {
      const rawStripped = rawBody.replace(/<[^>]+>/g, '').trim()
      if (rawStripped) {
        console.warn('[body] stripHtml で空のため rawBody にフォールバック', {
          picked_plain_len: pickedPlain.length,
          rawBody_len: rawBody.length,
        })
        body = rawBody.trim()
      }
      // else: rawBodyもタグ除去で空 → 空メールボディのまま（HTML タグ由来の skill_master 誤マッチ防止）
    }

    // 転送・返信メールの引用ヘッダを除去（「取得 Outlook for Mac 差出人:...」等が先頭に追加される）
    // 引用区切り行以降を除去して本文だけを残す
    // 【強区切り】転送/返信ヘッダは位置に関係なく除去
    const STRONG_QUOTE_DELIMITERS = [
      // 日本語転送パターン: 「---------- 転送メッセージ ----------」
      /^[-─━=＝*]{5,}[ 　]*(?:転送|Forwarded|Original)/mi,
      // 差出人ブロック: 「--- 差出人: ---」や Outlook 形式
      /^[-_]{3,}[\s\S]*?差出人[:：]/m,
    ]
    for (const delim of STRONG_QUOTE_DELIMITERS) {
      const m = body.search(delim)
      if (m > 0) { body = body.slice(0, m).trim(); break }
    }
    // 【弱区切り】位置 > 200 のときのみ除去（本文内の区切り線との誤混同を防止）
    const WEAK_QUOTE_DELIMITERS = [
      /^_{3,}\s*$/m,
      /^From:\s+/m,
      /^送信元：/m,
    ]
    for (const delim of WEAK_QUOTE_DELIMITERS) {
      const m = body.search(delim)
      if (m > 200) { body = body.slice(0, m).trim(); break }
    }
    // 自社が送ったメールの引用より下を切る（#187）。こちらの案件文が人材の本文になっていた。
    // 自社ドメインは上のスキップ判定と同じキャッシュから引く（取れなければ何もしない）
    {
      const ownDomainForQuote = await loadOwnEmailDomain(
        Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')
      const before = body.length
      body = cutOwnDomainQuote(body, ownDomainForQuote)
      if (body.length < before) console.log('[quote] 自社メールの引用を除去', { before, after: body.length })
    }

    // 添付の解決は MAILER_DAEMON / OWN_DOMAIN スキップより前へ移した（上を参照）。

    const t0 = Date.now()
    const elapsed = () => `${Date.now() - t0}ms`

    tracePhase = 'step1_body_normalized'

    // ZIP を展開して「普通の添付が複数付いていた」状態に均す。
    // attachments（受信時点の生の配列）は rawAttachmentCount の根拠なので触らない。
    // 以降の添付処理は展開後の workAttachments を使う。
    const zipExpansion = await expandZipAttachments(attachments)
    const workAttachments = zipExpansion.attachments

    const supportedAttachments = workAttachments.filter(a => SUPPORTED_MIME.includes(a.mimeType))

    // ── 添付インベントリ（受信時点の事実を必ず1行残す） ──
    // 「添付が無かった」のか「記録されなかった」のかを後から区別できるようにする。
    // 0件でも必ず記録する。ここを省くと pipeline_trace が undefined になり、
    // 添付ゼロのメールと台帳が動かなかったメールが DB 上で見分けられない（2026-08-16）。
    // 件数は生の添付数のまま（ZIP は1件）。展開結果は別項として続ける。
    ledger.log(null, 'A-ATT-INVENTORY',
      `添付${attachments.length}件(対応${supportedAttachments.length}件) ` +
      attachments.map(a => `${a.name ?? '(名前なし)'}[${a.mimeType}${SUPPORTED_MIME.includes(a.mimeType) ? '' : '/非対応'}]`).join(', ') +
      (zipExpansion.notes.length > 0 ? ` / ZIP展開: ${zipExpansion.notes.join(', ')}` : ''))

    // Word/Excelのテキスト抽出（MIMEタイプ + 拡張子の両方で判定）
    const officeTextContents: { label: string; content: string; skillYears?: Record<string, number>; attachment?: Attachment; jsonRows?: Array<Record<string, string>>; skillSummary?: string; grid?: string[][]; links?: { cell: string; url: string }[]; totalProjectMonths?: number }[] = []
    let excelSkillYears: Record<string, number> = {}
    let wordSkillYearsForDisplay: Record<string, number> = {}  // 表示用のみ・経験年数推定には使わない
    let excelSkillSummary: string | undefined  // Excel スキルシートの「スキルサマリ」セル
    // HF Spaces 品質チェック用: 添付から抽出した生グリッド（Excel優先、なければWord）
    let attachmentParsedGrid: { source: 'excel'; rows: Array<Record<string, string>> } | { source: 'word'; rows: string[][] } | null = null
    // 「添付はあるのにスキル年数が入っていない」を後から切り分けられるようにするための診断メモ。
    // パース自体が例外で失敗したのか、パースは成功したがスキル年数が0件だったのかを区別して記録する。
    // 品質スコア選択（scoreSkillQuality）用に skill_master キャッシュをプリフェッチ。
    // 添付解析より前に _skillNameSet を温めておく（5分TTLキャッシュ・コールドスタート時のみDB1回）。
    // 失敗しても続行＝スコアが件数比較に退化するだけで抽出自体は動く
    try {
      const preClient = createClient(getEnv('SUPABASE_URL'), getEnv('SUPABASE_SERVICE_ROLE_KEY'))
      getSkillNameSet(await getSkillMasterFromDb(preClient))
    } catch (e) {
      console.warn('[skill_master] プリフェッチ失敗（品質スコアは件数退化で続行）:', String(e))
    }

    const excelParseNotes: string[] = []
    // Word/Excel/PDFのいずれの判定にも一致せず完全に無視された添付を記録する診断情報。
    // 従来はこのケースがログにすら残らず、「メールに実際は複数添付があったのに1件しか
    // 処理されなかった」という事故（曖昧な複数人材への誤共有の疑いと誤認しやすい）を
    // 事後的に切り分けられなかったため追加した。
    // ZIP 内で展開できなかったエントリ（未対応形式・サイズ超過・展開失敗）もここに合流させ、
    // 「ZIP は来たが中身を使えなかった」を後から追えるようにする
    const unrecognizedAttachments: string[] = [...zipExpansion.skipped]
    for (const att of workAttachments) {
      const attNameLower = (att.name ?? '').toLowerCase()
      const isWordByMime = WORD_MIME.includes(att.mimeType)
      const isExcelByMime = EXCEL_MIME.includes(att.mimeType)
      const isWordByExt = /\.(doc[xm]?)$/.test(attNameLower) && !isExcelByMime
      const isExcelByExt = /\.(xls[xmb]?|ods|csv)$/.test(attNameLower) && !isWordByMime
      if (isWordByMime || isWordByExt) {
        const { text: rawText, totalProjectMonths: wordMonths, skillYears: wordSkillYears, grid: wordGrid, links: wordAttLinks } = await extractWordText(att.data)
        if (rawText.trim()) {
          const text = cleanseWordText(rawText)
          officeTextContents.push({ label: `Word文書(${att.name ?? 'document'})`, content: text, attachment: att, grid: wordGrid, links: wordAttLinks, totalProjectMonths: wordMonths })
        } else console.warn(`[Word] 抽出結果が空: ${att.name} mimeType=${att.mimeType}`)
        // Word スキル別経験年数は表示用のみ（経験年数推定には使わない）
        if (wordSkillYears && Object.keys(wordSkillYearsForDisplay).length === 0) {
          wordSkillYearsForDisplay = { ...wordSkillYears }
        }
        // Word のプロジェクト期間合計のみ経験年数フォールバックに使用（Excel優先）
        if (wordMonths && Object.keys(excelSkillYears).length === 0) {
          excelSkillYears['_totalProjectMonths'] = wordMonths
        }
        // HF Spaces 用グリッド（Excel が未取得の場合のみ保存）
        if (!attachmentParsedGrid && wordGrid && wordGrid.length > 0) {
          attachmentParsedGrid = { source: 'word', rows: wordGrid }
        }
      } else if (isExcelByMime || isExcelByExt) {
        // 1 回のパースで text と skillYears を同時取得（二重パース防止）
        const { text, skillYears: years, jsonRows: excelJsonRows, skillSummary: excelSS, parseError, grid: excelGrid, links: excelLinks } = await extractExcelAll(att.data)
        if (excelSS && !excelSkillSummary) excelSkillSummary = excelSS
        const attLabel = att.name ?? 'spreadsheet'
        if (text.trim()) officeTextContents.push({
          label: `Excelファイル(${attLabel})`,
          content: text,
          skillYears: Object.keys(years).length > 0 ? years : undefined,
          attachment: att,
          jsonRows: excelJsonRows && excelJsonRows.length > 0 ? excelJsonRows : undefined,
          skillSummary: excelSS,
          grid: excelGrid,
          links: excelLinks,
        })
        else console.warn(`[Excel] 抽出結果が空: ${att.name} mimeType=${att.mimeType}`)
        // _totalProjectMonths / _dateSpanMonths は経験年数推定専用の内部キーで、
        // スキル別年数としては表示されない。「表示用のスキル年数が実質0件」を正しく
        // 判定するため、内部キーを除いた実スキル名の有無で判定する。
        const realSkillYearKeys = Object.keys(years).filter(k => k !== '_totalProjectMonths' && k !== '_dateSpanMonths')
        if (parseError) {
          excelParseNotes.push(`${attLabel}: パース失敗 (${parseError})`)
        } else if (!text.trim()) {
          excelParseNotes.push(`${attLabel}: 抽出結果が空`)
        } else if (realSkillYearKeys.length === 0) {
          excelParseNotes.push(`${attLabel}: パース成功だがスキル年数0件`)
        }
        // 単体候補者パス用: 最初の非空 Excel の skillYears を excelSkillYears に保存
        if (Object.keys(excelSkillYears).length === 0 && Object.keys(years).length > 0) {
          excelSkillYears = years
        }
        // HF Spaces 用 JSON 行（Excel を優先・上書き）
        if (excelJsonRows && excelJsonRows.length > 0) {
          attachmentParsedGrid = { source: 'excel', rows: excelJsonRows }
        }
      } else if (att.mimeType === 'application/pdf' || /\.pdf$/i.test(attNameLower)) {
        // PDF テキスト抽出。attachment を設定しないと複数人材パスの Storage
        // アップロード判定（matchedTextContent.attachment）で弾かれ、PDF経歴書だけ
        // resume_url が設定されない実害があったため、Excel/Word同様に att を保持する
        const pdfText = await extractPdfText(att.data)
        if (pdfText.trim()) {
          officeTextContents.push({ label: `PDF(${att.name ?? 'document.pdf'})`, content: pdfText.slice(0, 8000), attachment: att })
        } else {
          // raw_profile.excelParseNotes に永続化する（console.log だけでは Edge ログ失効後に
          // 「skillYears が空」の原因が PDF 読み取り失敗だと特定できない — monitor_quality [B] の調査用）
          excelParseNotes.push(`PDF(${att.name ?? 'document.pdf'}): テキスト層なし（スキャンPDF等・抽出0文字）`)
          console.log(`[PDF] テキスト層なし（スキャンPDF）: ${att.name ?? 'document.pdf'}`)
        }
      } else if (!SUPPORTED_MIME.includes(att.mimeType)) {
        // Word/Excel/PDFのいずれとも判定されなかった添付（画像等を除く未対応形式）。
        // 従来はここで何もせず黙って無視していたため、メールに実際は複数添付が
        // あったのに一部だけ処理された、という事故を後から検知できなかった。
        const note = `${att.name ?? '(名前なし)'} mimeType=${att.mimeType || '(空)'}`
        unrecognizedAttachments.push(note)
        console.log(`[attachment] 未対応形式のため無視: ${note}`)
      }
    }
    tracePhase = 'step3_office_done'

    // ② 本文が極端に短い（50文字未満）かつ添付なし → 自動返信・通知メール等として即スキップ
    const plainBodyLength = body.trim().length
    if (plainBodyLength > 0 && plainBodyLength < 50 && attachments.length === 0) {
      tracePhase = 'skip_too_short'
      return await respondSkipped('BODY_TOO_SHORT',
        { rid: traceRid, type, from, subject, attachments, body }, { bodyLen: plainBodyLength })
    }

    // ②' 人材メールの証拠が1つも無い → 無関係メールとしてスキップ（2026-10-03 追加）
    //
    // ここが無かったため、国税庁を騙るフィッシング・Amazon 偽装・広告メールが
    // 人材として登録されていた（prod 実測で24件）。判定の根拠と誤爆率は
    // irrelevantMailReason の定義を参照。
    //
    // ⚠ 添付があるときは判定しない（本文が空で経歴書だけ付いたメールが実在する）。
    //
    // app_config `inbound_relevance_check` に `false` を入れると門を開けられる
    // （既定は有効）。誤爆したときにデプロイを待たないための口。
    const relevanceOn = await isRelevanceCheckEnabled(
      Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')
    const irrelevant = relevanceOn
      ? irrelevantMailReason(subject, body, supportedAttachments.length > 0)
      : null
    if (irrelevant) {
      tracePhase = 'skip_irrelevant'
      return await respondSkipped('IRRELEVANT_MAIL',
        { rid: traceRid, type, from, subject, attachments, body }, { why: irrelevant })
    }

    // ② 研修報告・案件紹介メールをスキップ（人材メールボックスの誤登録対策）
    // 複数人材メール（区切り線2本以上）は前置きテキストに案件紹介フレーズを含む場合があるため
    // splitMultiCandidateBody で先に構造を確認し、2人以上いればスキップをバイパスする
    const earlyMultiCheck = type === 'candidate' ? splitMultiCandidateBody(body) : null
    // 1人分でも「人の履歴」が書かれていれば営業メール用の判定に掛けない。
    //
    // 複数人材（区切り線2本以上）はすでにバイパスしていたが、1人のメールは素通りできず、
    // 挨拶とフッターで捨てられていた。実測（2026-09-19・ai_logs の実記録・直近7日）:
    //   COMMERCIAL_SOLICITATION 928件 / PROJECT_SOLICITATION 280件
    //   語ごとの内訳（捨てた数 → うち人の履歴があったもの）
    //     配信停止はこちら 531→360 / 支払いサイト 331→259（SESの標準記載項目）
    //     スキルマッチする案件がございましたら 83→83（100%）
    //     表記の件について、ご紹介いたします 59→57 / ご提案いただければ 17→17（100%）
    //     【案件名】 132→0 ← これは正しく効いているので語は消さない
    // 語を消すと本物の営業メールが通る。**人が書かれていれば掛けない**という順序にする。
    // 判定は poll-email の hasCandidateProfileBody と対。片方だけ直すと段で落ちる。
    const earlyProfileCheck = type === 'candidate' && bodyHasCandidateProfile(body)
    if (type === 'candidate' && !forceProcess && !earlyMultiCheck && !earlyProfileCheck) {
      const TRAINING_KEYWORDS = [
        '研修内容について報告します',
        '【本日の作業進捗】',
        '【研修名】',
        '【週明けの作業予定】',
        '【明日の作業予定】',
      ]
      const PROJECT_SOLICITATION_KEYWORDS = [
        '対応可能な人材がいらっしゃいましたら',
        '案件情報のご紹介でございます',
        '案件情報のご紹介となります',
        '案件のご紹介でございます',
        '案件のご紹介をいたします',
        '案件のご紹介です',
        '要員様のご提案をお願いいたします',
        '厚意顧客の注力案件のご紹介',
        'チョータツ',
        '弊社案件のご紹介',
        'ご紹介の案件',
        'ご提案いただける方',
        'ご提案いただければ',
        '要員をお探し',
        '該当する方がいらっしゃいましたら',
        'ご参画いただける方がいれば',
        'ご検討いただける人材がいれば',
        'ご参画いただける人材',
        '見合う要員様',
        // 案件メールが人材BOXに誤着するパターン（2026-05-29追加）
        'マッチされる方がいらっしゃいましたら',
        'ご支援頂けます技術者様が居られましたら',
        '弊社プロジェクトでの募集情報をお送りいたします',
        '成約時には派遣契約かつ貴社から支援費',
        // 案件募集が人材BOXに届くパターン（2026-05-30追加）
        '下記案件にて要員を募集',
        '下記の案件で要員を募集',
        '案件にて技術者を募集',
        // 注力案件の紹介メールが人材boxに届くパターン
        '注力している案件',
        // 案件リスト・マッチング依頼メール（#68）
        '注力案件リスト',
        'スキルマッチする案件がございましたら',
        '弊社営業.*名の注力',
        // 案件紹介メールが人材BOXに届くパターン（#91）
        '対応可能な要員様がいらっしゃいましたら',
        '下記案件を紹介させていただきたく',
        'ご対応いただける要員がいらっしゃいましたら',
        '案件紹介させていただきたく',
        // 案件探しメール（要員を探している側が送るメール）
        '下記案件にて要員を探しております',
        '見合う方がおりましたらご提案',
        '弊社に於きまして下記の案件がございます',
        '下記の案件がございます。ご対応可能な方',
        '弊社の案件にご対応いただける',
        // 案件紹介一斉配信メール（三鋭システム等が使うパターン・2026-07-05追加）
        '表記の件について、ご紹介いたします',
      ]
      // 営業・広告・メルマガメールのスキップ（研修販売・サービス紹介等）
      const COMMERCIAL_SOLICITATION_KEYWORDS = [
        'メール配信解除',
        '配信停止はこちら',
        '配信解除はこちら',
        'メルマガ登録',
        '受信拒否はこちら',
        'このメールは配信専用',
        '本メールは配信専用アドレス',
        'こちらのメールは送信専用',
        '新人向けインフラ研修',
        '新人エンジニア育成',
        '助成金の活用も可能',
        '定員に達し次第受付を締め切',
        // 自動返信・不在通知
        '不在のため', '自動返信', 'Auto Reply', 'Out of Office', 'Automatic reply',
        // 求人・採用サービス広告
        '求人サービスのご案内', '採用支援サービス', '人材採用にお困りでは',
        '採用コスト削減', '求人掲載のご案内', '転職サービスのご案内',
        // 会計・法務・補助金系DM
        '補助金・助成金', '税務申告のご案内', '法人向けサービスのご案内',
        // IT商材DM
        'DX推進のご支援', 'クラウド移行のご提案', 'セキュリティ診断のご案内',
        // 会社説明会・セミナー招待
        'セミナーのご案内', 'ウェビナーのご案内', '説明会のご案内',
        '無料セミナー', '無料ウェビナー',
        'オンライン開催（Zoom）',
        // 社内業務メール・システム通知（人材メールboxへの誤配信）
        '勤務明細書を提出', '客先向けの勤務表', 'SAP Fieldglass',
        // 案件メールが人材boxに誤配信されるパターン
        '支払いサイト', '【案件名】',
        // 採用動画・パスワード通知等のDM
        '採用動画', 'パスワードのご連絡',
        // 日程調整・アポイントメントメール（ご都合をお知らせください等）
        '日程調整のお願い', 'ご都合のよい日時', 'ご都合をお知らせ',
        '情報交換に伺わせていただ', '情報交換に伺わせてください',
        'ご挨拶に伺わせていただ', '弊社をご紹介させていただ',
        // システム障害・業務連絡メール
        'メールシステムに不具合が発生',
        'メール送受信に影響が生じております',
        // パスワード通知・添付ファイル分離通知
        '添付ファイルダウンロードセンター',
        '添付ファイル分離のお知らせ',
        // フィッシング・詐欺メール
        'メールアカウントは閉鎖予定',
        // 研修・スクール案内メール
        'オフィスの会議室が検証ラボに',
        // 広告・サービス提案メール
        '協業のご相談', '提携のご相談', '運用型広告',
        // 採用サービス・SNS採用営業（LinkedIn等）2026-07-05追加
        'LinkedIn活用', 'Linkedinを活用した', 'スカウト改善',
      ]
      // 件名ベースのスキップキーワード（業務連絡・勤務表・発注書・打合せ等）
      const SUBJECT_SKIP_KEYWORDS = [
        '勤務表', '勤怠表', '作業報告書', '作業報告', '月報', '週報',
        'お打合せ', 'ミーティング', '打ち合わせ',
        '注文書', '発注書', '請求書', '納品書', '契約書送付',
        '新体制', '組織変更', '移転のご案内',
        '定例会', '定例MTG',
        // 業務連絡・通知系（人材メールboxへの誤配信・2026-05-29追加）
        '作業依頼書', 'コラボレーション依頼',
        'failure notice',  // MAILER-DAEMON配信失敗通知
        // 給与・経費・許可証等の業務連絡
        '控除について', '稼働時間について', '請求関連', '許可証',
        // 派遣更新・NDA交渉等の業務往来メール（2026-06-03追加）
        '派遣更新連絡', '情報交換のご相談',
        // 名刺交換・ご挨拶・日程調整等の一般ビジネス往来メール
        '名刺交換', 'ご挨拶にお伺い', 'はじめてご連絡',
        // 退職・異動挨拶メール（2026-07-05追加）
        '退職のご挨拶', '退職挨拶',
      ]
      // 件名が「【スキル名】~XX万｜条件がある方｜XX歳まで」形式の案件条件メールをスキップ
      // rightarm.co.jp 等が人材BOXに案件要件メールを誤送信するパターン（2026-06-03追加）
      const isJobRequirementSubject = /【.{1,20}】[〜~]?\d+万.*(がある方|できる方|歳まで|以上の経験|歳以下)/.test(subject)
      const isTraining = TRAINING_KEYWORDS.some(kw => body.includes(kw))
      const isSolicitation = PROJECT_SOLICITATION_KEYWORDS.some(kw => body.includes(kw))
      const isCommercial = COMMERCIAL_SOLICITATION_KEYWORDS.some(kw => body.includes(kw)) ||
        body.includes('NDAにつきましては') || body.includes('CloudSignでの締結')
      const isSubjectSkip = SUBJECT_SKIP_KEYWORDS.some(kw => subject.includes(kw)) || isJobRequirementSubject
      if (isTraining || isSolicitation || isCommercial || isSubjectSkip) {
        const skipReason = isTraining ? 'TRAINING_REPORT' : isSolicitation ? 'PROJECT_SOLICITATION' : isSubjectSkip ? 'SUBJECT_KEYWORD' : 'COMMERCIAL_SOLICITATION'
        return await respondSkipped(skipReason, { rid: traceRid, type, from, subject, attachments, body })
      }
    }

    if (!body.trim() && attachments.length === 0) {
      tracePhase = 'skip_empty_body_attachments'
      // Make.com は HTTP エラーでシナリオが止まるため、明らかな空メールは 200 でスキップし後続フローを継続させる
      console.warn('[EMPTY_BODY_AND_ATTACHMENTS] 取り込みスキップ（200）', {
        rid: traceRid,
        picked_plain_len: pickedPlain.length,
        rawBody_len: rawBody.length,
        body_final_len: body.length,
        note: 'STEP0 フィールド長の picked_plain_len は stripHtml 前。STEP1 bodyLength は展開・HTML除去後。',
        type,
        inboundDataEnv,
        receivedKeys: rawKeys,
      })
      return await respondSkipped('EMPTY_BODY_AND_ATTACHMENTS',
        { rid: traceRid, type, from, subject, attachments }, {
          message: '本文・添付ともに無いため取り込みをスキップしました（Make の後続処理は続行できます）',
          receivedKeys: rawKeys,
          bodyLengthAfterPick: body.trim().length,
          type,
          inboundDataEnv,
        })
    }

    tracePhase = 'supabase_connect'
    const supabase = createClient(getEnv('SUPABASE_URL'), getEnv('SUPABASE_SERVICE_ROLE_KEY'))

    tracePhase = 'pre_supabase'

    // ③ 重複メール判定（同一メールが複数受信箱に転送された場合の二重処理防止）
    // dedup_salt: poll-email が添付分割する際に添付ファイル名を渡す（分割呼び出し間の衝突を防ぐ）
    const dedupSalt = raw.dedup_salt ?? ''
    tracePhase = 'dedup_check'
    const { isDuplicate, configKey: _dedupConfigKey } = await checkEmailDuplicate(supabase, from, subject, body, dedupSalt)
    dedupConfigKey = _dedupConfigKey
    if (isDuplicate && !forceProcess) {
      return await respondSkipped('DUPLICATE_EMAIL', { rid: traceRid, type, from, subject, attachments })
    }
    // 重複なし → ハッシュをまだ記録しない（処理成功後に記録する）

    // ④ 送信者の1日上限チェック
    //
    // ⚠ 2026-09-16 見直し。**入れた理由がすでに消えていた。**
    //   2026-05-19 に「一斉配信業者によるAIコスト急騰対策（Bedrock費用）」として 50 を設定。
    //   その **翌日 2026-05-20 に inbound-email から AI解析を完全除去**している（139a4f2）。
    //   現在このFunctionのAI呼び出しは0か所（ai_logs も model='no-ai' 平均0ms）。
    //   守るべきコストが無いまま4か月、人材メールを捨て続けていた。
    //
    //   実測（直近7日・2026-09-16）: 上限で打ち切った人材メール 458件
    //     i-standard.jp 332件（5日間・66件/日）… 50件登録した上でさらに66件捨てていた
    //     dearism.co.jp  71件 / free-brain.co.jp 32件 / dream-v.co.jp 15件
    //
    //   今の本当の制約は **Storage**（Free 1GB）。ただし保持7日で自動的に頭打ちになる
    //   （実測: attachments 1,993ファイル 305MB、最古がちょうど7日前＝掃除は効いている）。
    //   上限を 200 にしても 7日窓で +70MB 程度の見込みで、1GB には十分収まる。
    //
    // 値は app_config で変えられる（デプロイ不要）。0 以下にすると無制限。
    const SENDER_DAILY_LIMIT = await getSenderDailyLimit(supabase)
    if (from && type === 'candidate' && !forceProcess && SENDER_DAILY_LIMIT > 0) {
      const todayStart = new Date()
      todayStart.setHours(0, 0, 0, 0)
      const { count: senderCount } = await supabase
        .from('candidates')
        .select('id', { count: 'exact', head: true })
        .eq('data_env', inboundDataEnv)
        .gte('created_at', todayStart.toISOString())
        .filter('raw_profile->>from', 'eq', from)
      if ((senderCount ?? 0) >= SENDER_DAILY_LIMIT) {
        return await respondSkipped('SENDER_DAILY_LIMIT',
          { rid: traceRid, type, from, subject, attachments }, { senderCount, limit: SENDER_DAILY_LIMIT })
      }
    }

    tracePhase = 'drive_links_fetch'
    // ゾーンA+B: Google Drive / Sheets / Docs リンクを統一エントリとして取得・抽出（設計書v4）
    // 旧fetchGoogleLinksのdriveSheetSkillYears無条件上書きは廃止 — skillYearsは
    // 候補者に割り当てられたエントリからのみ採用する（ゾーンE pickSkillYears）
    // リンク取得の共有時間予算: 本文リンク取得（collectGoogle）は開始から1.5秒まで。
    // 名簿行のリンク取得は expandRosterEntries 側で最低予算を別途保証する（下記）。
    // poll-email がメールを直列処理するため、1通あたりの処理時間は短く保つ
    const linkFetchDeadline = _t0 + 1500
    const googleEntries = await collectGoogleEntries(body, ledger, linkFetchDeadline, rawBody !== body ? rawBody : '')
    const rawAllAttachments = [...supportedAttachments]
    tracePhase = 'drive_links_done'

    // PDFはテキスト抽出済み（officeTextContents に追加済み）。allAttachments からは除外（Storage upload は別途実施）
    const allAttachments = rawAllAttachments.filter(a => a.mimeType !== 'application/pdf')

    // Box URL の検出（人材登録時にスプレッドシートへ書き込み・DB保存するため事前に抽出）
    const boxUrls = type === 'candidate' || type === 'human' ? extractBoxUrls(body) : []
    if (boxUrls.length > 0) {
      console.log('[Box] Box URL検出:', boxUrls)
    }

    // ゾーンE設計: resume_url の優先順位を反転（本人割当ファイルのStorage URL > 本文リンク）。
    // 単一人材パスでは後段の resolveResumeUrl がゲート通過エントリから決定する。
    // ここでは複数人材パスのケースC（名前不明ブロック）用フォールバックとして本文リンクのみ保持する。
    // 旧実装の「本文リンクがあれば添付のStorageアップロード自体をスキップ」（F.Kさん実害）は廃止。
    let resumeUrl: string | null = null
    let bodyResumeLink: string | null = null
    if (type === 'candidate' || type === 'human') {
      bodyResumeLink = pickBodyResumeLink(body)
      resumeUrl = bodyResumeLink
    }

    // ゾーンA: メール添付も統一エントリへ正規化（normalizeAttachment 相当）。
    // これで4系統すべてが SourceEntry になり、以降はソース別の分岐を持たない。
    const officeEntries: SourceEntry[] = officeTextContents.map((t) => {
      const entryId = ledger.nextEntryId()
      const kind: SourceEntry['kind'] = t.label.startsWith('Word') ? 'word' : t.label.startsWith('PDF') ? 'pdf' : 'excel'
      ledger.log(entryId, 'B-EXTRACT-OK', `attachment ${t.label} t=${t.content.length}`)
      return {
        entryId,
        label: t.label,
        content: t.content,
        filename: t.attachment?.name ?? t.label,
        kind,
        origin: 'attachment' as const,
        skillYears: t.skillYears,
        attachment: t.attachment,
        jsonRows: t.jsonRows,
        skillSummary: t.skillSummary,
        grid: t.grid,
        links: t.links,
        totalProjectMonths: t.totalProjectMonths,
      }
    })

    // ゾーンC: 名簿判定・行展開（全エントリ・候補者割当より前）。
    // 名簿は行ごとに独立エントリへ展開され、「1エントリ=1人」が下流に保証される。
    // 本文に書かれている人材の氏名を優先対象として渡す: 名簿が15行上限で打ち切られても、
    // 本文で紹介された人の行（+リンク先経歴書）は必ず展開対象に入るようにする
    tracePhase = 'roster_expand'
    const bodyPriorityNames = (earlyMultiCheck ?? [body])
      .map((t) => extractCandidateFieldsRegex(t, '').name ?? extractNameFallback(t))
      .filter((n): n is string => !!n)
    // 名簿リンク取得の予算。従来は collectGoogle の残り時間だけを渡していたため、
    // 本文リンクで使い切ると名簿行の予算が0秒になり、行のリンク先経歴書が一切
    // 取得されない実害があった（2026-08-12 実測: C-ROW-LINK-SKIP「予算(0s)超過」8件/3日）。
    // 名簿展開には最低 ROSTER_LINK_FETCH_BUDGET_MS（2.5秒）を保証する
    const rosterLinkBudget = Math.max(ROSTER_LINK_FETCH_BUDGET_MS, linkFetchDeadline - Date.now())
    const allTextContents: SourceEntry[] = await expandRosterEntries([...googleEntries, ...officeEntries], ledger, rosterLinkBudget, bodyPriorityNames)

    // ── skill_master DB照合（AIなし・全タイプ共通） ────────────────────────
    // 本文と添付を分けて照合し、精度を向上させる。
    //
    // 【本文】subject + body
    //   - 構造が保たれているため厳密な照合（certContext 空なら資格スキップ）
    //
    // 【添付】Drive テキスト / Office / PDF 抽出テキスト
    //   - フォーマットが崩れる場合があるため資格は looseCert=true（certContext 空でも全文fallback）
    //   - 本文で既にマッチしたスキルは重複登録しない
    const masterSkills = await getSkillMasterFromDb(supabase)

    const bodyText = decodeHtmlEntities([subject, body].join('\n'))
    const { matched: bodyMatched } = extractAndRemoveSkills(bodyText, masterSkills, { looseCert: false })

    const attachText = allTextContents.map(t => t.content ?? '').join('\n')
    const bodyMatchedNames = new Set(bodyMatched.map(s => s.name))
    // skill_master 照合の対象テキストは上限で切る。名簿(複数人)では全エントリ結合テキストが
    // 数百KBになり、1660スキル×別名の照合＋マッチごとの全文replaceで数秒かかり546になる実害があった
    // （1-r.co.jp 要員メール）。1人分のスキルは先頭側に集まるため 60KB で足りる。複数人ぶんの詳細は
    // multi-candidate パスの per-block 照合が別途拾う。
    const attachRawMatched = attachText.trim()
      ? extractAndRemoveSkills(attachText.slice(0, 25000), masterSkills, { looseCert: true }).matched
      : []
    // スキルシート形式（A〜E 評価テーブル）を検出し D/E 評価スキルを除外
    const attachRated = filterBySkillRating(attachText, attachRawMatched)
    // 添付は上位40件に絞る（スキルシート一覧等の過剰ヒットを防ぐ。Wordの職務経歴書は40件超もありうる）
    const attachDeduped = attachRated.filter(s => !bodyMatchedNames.has(s.name)).slice(0, 40)
    const attachDedupCount = attachRated.filter(s => bodyMatchedNames.has(s.name)).length

    const dbMatchedSkills = [...bodyMatched, ...attachDeduped]
    // 求人票のセクション見出し・汎用語など、スキルとして不適切な単語を除外する
    const SKILL_NOISE_WORDS = new Set([
      '必須', '歓迎', '尚可', '優遇', '経験', '実務', '業務', '対応', '作業',
      '設計', '開発', '実装', '保守', '運用', '管理', '構築', '調査', '分析',
      '改善', '構成', '制作', '作成', '提案', '支援', '担当', '従事', '参画',
    ])
    const dbSkillNames = dbMatchedSkills.map(s => s.name).filter(n => !SKILL_NOISE_WORDS.has(n))

    // カテゴリ別内訳（品質確認用）
    const byCategory = dbMatchedSkills.reduce((acc, s) => {
      acc[s.category] = (acc[s.category] ?? 0) + 1
      return acc
    }, {} as Record<string, number>)
    const certNames = dbMatchedSkills.filter(s => s.category === 'certifications').map(s => s.name)
    const attachRatingFiltered = attachRawMatched.length - attachRated.length
    console.log(
      `[skill_master] DB照合: body=${bodyMatched.length}件 attach生=${attachRawMatched.length}件(D/E除外${attachRatingFiltered}件→評価後${attachRated.length}件→重複除外${attachDedupCount}件→${attachDeduped.length}件) 合計=${dbMatchedSkills.length}件`,
    )
    // ── 人材メール ────────────────────────────────────────────
    if (type === 'candidate' || type === 'human') {
      // body が空の場合はsubjectを本文代わりに使う（cy-tech等の件名のみメール対策）
      // HTMLエンティティをデコードして保存（&#26684; → 格 等）
      // PostgreSQL JSONB は null byte (\u0000) と lone surrogate を許容しないため除去
      // ここにあったローカル定義はモジュール先頭の sanitizeForPgJson に移した。
      // 旧実装は対になったサロゲートまで消していたので正規表現も直してある。
      // 保存時は INSERT / UPDATE の直前で payload 全体を歩くので、
      // ここは「解析に渡す本文」を揃えるためだけに通す。
      const effectiveBody = sanitizeForPgJson(decodeHtmlEntities(body.trim() ? body : subject))
      // reprocess_no_skill_years.mjs の Strategy B が body 末尾に埋め込む疑似添付テキストを
      // DB保存用本文からは除去する（パース処理には元のテキストをそのまま使う）
      const EMBED_ATTACH_SEP = '\n\n--- 添付テキスト ---\n'
      const stripEmbeddedAttach = (s: string) =>
        s.includes(EMBED_ATTACH_SEP) ? s.slice(0, s.indexOf(EMBED_ATTACH_SEP)) : s

      // ── 複数人材検出（*****や-----の区切り線） ─────────────────────────────
      // earlyMultiCheck は body で事前計算済み（effectiveBody と同一の場合は再利用）
      let multiBlocks = earlyMultiCheck ?? splitMultiCandidateBody(effectiveBody)

      // ゾーンD: 名簿にしか載っていない人材を新規候補者ブロックとして起こす（設計書v4）。
      // 名簿行エントリの氏名が本文ブロックの誰とも一致しない場合、行テキストを候補者ブロックに
      // 昇格させ、本文由来の候補者と同じ検証・dedup処理を通す。
      const rosterRowEntries = allTextContents.filter(e => e.rosterRowName)
      // 名簿行から起こしたブロックの氏名。行テキスト → その行の本人名。
      //
      // ⚠ 名簿行は「誰の行か」が確定しているのに、下の blockMetas が
      // `[件名, ブロック本文]` から氏名を取り直していた。行テキストに氏名ラベルが
      // 無いと本文（＝別人）の氏名に解決され、**1通の名簿24人が全員同じ名前**で
      // 登録された（TES株式会社 IT.xlsx・楊F(ヨウ)×24件・2026-09-05 実害）。
      // 添付ラベルには `IT.xlsx#李A（リ）` と本人名が残っていたので、取り違えではなく
      // 「持っている名前を捨てて推測し直していた」のが原因。確定名を持ち回す。
      const promotedBlockNames = new Map<string, string>()
      if (rosterRowEntries.length > 0) {
        const baseBlocks = multiBlocks && multiBlocks.length >= 2 ? multiBlocks : [effectiveBody]
        const baseNames = baseBlocks.map(b => {
          const t = decodeHtmlEntities([subject, b].join('\n'))
          return extractCandidateFieldsRegex(t, '').name ?? extractNameFallback(t)
        })
        const promoted = promoteUnassignedRosterEntries(rosterRowEntries, baseNames, ledger)
        for (const p of promoted) promotedBlockNames.set(p.rowText, p.name)
        if (promoted.length > 0) {
          if (multiBlocks && multiBlocks.length >= 2) {
            multiBlocks = [...multiBlocks, ...promoted.map(p => p.rowText)]
          } else {
            // 単一人材メール + 名簿: 本文に氏名があれば本文ブロックも残し、名簿行と並べて複数人材として処理
            const bodyHasName = baseNames[0] != null
            const synthesized = [...(bodyHasName ? [effectiveBody] : []), ...promoted.map(p => p.rowText)]
            if (synthesized.length >= 2) multiBlocks = synthesized
          }
        }
      }
      if (multiBlocks && multiBlocks.length >= 2) {
        console.log(`[multi-candidate] ${multiBlocks.length}人検出 from=${from} subject=${subject.slice(0, 80)}`)
        tracePhase = 'multi_candidate'

        // グループメールの署名から送信元会社名を先に抽出（各ブロックのフォールバック用）
        // ブロック分割後は各候補者の断片テキストのみになり署名が含まれないため
        const multiBodyCompanyName: string | null = (() => {
          const sig = body.slice(-2000)
          // ※本体の PRE_RE と同じ「スペース+英単語」続き取りを持つこと（複製ドリフトで
          //   「株式会社UNITE NEO」→「株式会社UNITE」に切り詰められた実害 2026-08-05）
          const PRE_RE = new RegExp(`(?:${CORP_PREFIX_SRC})[　 ]?([^\\s　の\\n（(、。！【】「」]{2,30}(?:[ \\t]+(?!https?:)[A-Za-z][A-Za-z \\t&.]{0,20})?)`, 'g')
          const PRE_HEAD = new RegExp(`^(?:${CORP_PREFIX_SRC})`)
          const afterSalutation = (t: string, i: number, l: number) => /^[\r\n　 ]*(?:様|御中|ご担当|担当者様)/.test(t.slice(i + l, i + l + 40))
          // 署名エリアなので最初の非宛先マッチを使う（後続のカッコ内旧社名説明を拾わないように）
          let m: RegExpExecArray | null
          while ((m = PRE_RE.exec(sig)) !== null) {
            // 直前が社名構成文字なら後株の一部（ＷｅａＬｉｖｅ株式会社等）なのでスキップ
            const prevCh = m.index > 0 ? sig[m.index - 1] : ''
            if (prevCh && /[A-Za-zＡ-Ｚａ-ｚ0-9０-９ァ-ヶーｦ-ﾟ一-龯々]/.test(prevCh)) continue
            if (afterSalutation(sig, m.index, m[0].length)) continue
            const name = sanitizeFromCompany(`${m[0].match(PRE_HEAD)?.[0] ?? ''}${m[1]}`)
            // "から"/"変更" を含む場合は旧社名説明なのでスキップ
            if (name && !/から|変更|になります/.test(name)) return name
          }
          return null
        })()
        if (multiBodyCompanyName) console.log(`[multi-candidate] 送信元会社名: ${multiBodyCompanyName}`)

        // ※ ここでメール全体の添付名を1本の文字列にまとめていたが、誰も読んでいなかった。
        //    保存する attachmentNames は「この人に割り当たった1件」だけで、
        //    メール全体の一覧は allParsedAttachmentLabels が持っている（2026-09-17 削除）。

        type BlockResult = { id: string; name: string; skills: number }
        const results: BlockResult[] = []
        const allBlockBoxUrls: string[] = []
        // 同一メール内のループ内重複防止: このバッチで既に登録/更新した name → 登録情報のマップ。
        // 一斉配信メールは同じイニシャル（K.H が2人 等）が並ぶため、id だけでなく
        // 別人判定に使う属性も持たせる（2026-08-16。詳細は sameMailDistinct のコメント）
        type BatchEntry = {
          id: string
          station: string | null
          prefecture: string | null
          age: number | null
          rate: string | null
        }
        // 同名が3人以上並ぶこともあるため name → 登録済みエントリの配列で持つ
        const batchNameToId = new Map<string, BatchEntry[]>()
        /**
         * この取り込みで既に使った既存行の id。**同じ行を2人に割り当てないための札**。
         * 同一メールに同名が2人いる名簿で、2人目が1人目の行を掴むと後勝ちで1人消える
         * （2026-08-16 フォスターネット: 18名のうち2組が潰れて16件になった）。
         */
        const batchUsedIds = new Set<string>()

        // ── Pre-pass: 全ブロックの名前・駅名を一括抽出 → 添付ファイルとの「全体最適」割当を先に確定 ──
        // 旧版は各ブロックの for-loop 内で個別に findMatchingTextContent を呼んでおり、
        // 同じ駅に住む別人材の Excel が「駅名一致」だけで誤って割り当たる事故が発生していた。
        const blockMetas = multiBlocks.map((block) => {
          const text = decodeHtmlEntities([subject, block].join('\n'))
          const fields = extractCandidateFieldsRegex(text, '')
          // 名簿行由来のブロックは本人名が確定している。推測より確定を優先する
          const promotedName = promotedBlockNames.get(block) ?? null
          return {
            name: promotedName ?? fields.name ?? extractNameFallback(text) ?? null,
            station: fields.nearestStation ?? null,
            // 管理番号マッチ（パス1.5）用。件名も含むが、件名由来の番号は全ブロックに
            // 共通して現れるため一意性条件で自然に無効化される
            text,
          }
        })
        const blockAttachAssignment = assignAttachmentsToBlocks(blockMetas, allTextContents)

        /**
         * **この1通に2人以上いる氏名**。イニシャル氏名なので名簿には普通に同名が並ぶ
         * （実データ: JapanTechnology の日次名簿に `TY` が2人＝滋賀と大阪）。
         *
         * 同名が複数いると分かっている氏名では、重複判定を厳しくする:
         * 件名一致の近道を使わず、駅・県・年齢が食い違う行は掴まない。
         * これを入れるまで、片方が**相手の行を上書き**し（県まで書き換わる）、
         * もう片方が毎回新規登録されていた（demo で再現・2026-10-04）。
         */
        const nameCountInMail = new Map<string, number>()
        for (const m of blockMetas) {
          if (!m.name) continue
          // 比較相手は `blockResolvedName`。同じ正規化で数えないと当たらない
          const k = normalizeFullWidthAZ(m.name)
          nameCountInMail.set(k, (nameCountInMail.get(k) ?? 0) + 1)
        }

        // ゾーンD: 名簿昇格ブロックは由来の行エントリと1:1が確定しているため、曖昧マッチに
        // 頼らず内容一致で確定割当する。名簿行のラベルは全行とも親ファイル名になり（パス1不発）、
        // リンク先本文の英語技術語に他人のイニシャルが偶然含まれてパス2.5も全滅する実害があった
        // （実例: 実名簿E2Eで14ブロック全て未割当 → resume_url全滅）
        {
          const assignedVals = new Set(blockAttachAssignment.values())
          for (let bi = 0; bi < multiBlocks.length; bi++) {
            if (blockAttachAssignment.has(bi)) continue
            const rowEntry = allTextContents.find(t =>
              t.rosterRowName && t.content === multiBlocks[bi] && !assignedVals.has(t))
            if (rowEntry) {
              blockAttachAssignment.set(bi, rowEntry)
              assignedVals.add(rowEntry)
            }
          }
        }

        // ゾーンT: 不変条件チェック（サイレント失敗の検出器）
        {
          const assignedVals = [...blockAttachAssignment.values()]
          if (new Set(assignedVals).size !== assignedVals.length) ledger.violate('INV-D-DUP', '同一エントリが複数ブロックに割当')
          for (const [bIdx, ent] of blockAttachAssignment.entries()) {
            ledger.log((ent as SourceEntry).entryId, 'D-ASSIGNED', `block=${bIdx} ${blockMetas[bIdx]?.name ?? ''}`)
          }
          for (const e of allTextContents) {
            if (!assignedVals.includes(e) && e.attachment?.data && !e.rosterRowName) {
              ledger.log(e.entryId, 'D-UNASSIGNED')
            }
          }
        }

        // ケースB共有URL: 名前はあるが添付が割当てられなかったブロックが「ちょうど1人」の場合のみ、
        // 残り1件の未割当添付を安全に割り当てる（実質1対1の残余マッチング）。
        // 2人以上が未確定の場合、どちらか1人の本物の経歴書を無関係な他人にも見せてしまう事故になるため
        // 共有はせず resume_url は設定しない（誤った経歴書を見せるより無しの方が安全）。
        const assignedEntriesPre = new Set(blockAttachAssignment.values())
        const unmatchedNameBlockCount = blockMetas.filter((m, i) => m.name && !blockAttachAssignment.has(i)).length
        // 残り1件が「他の人の2枚目」なら渡さない（leftoverBelongsToOther の実例を参照）。
        // 未確定ブロック自身の名前は除く＝自分の名前が入ったファイルは当然渡してよい
        const unmatchedIdx = blockMetas.findIndex((m, i) => m.name && !blockAttachAssignment.has(i))
        const otherBlockNames = blockMetas
          .filter((m, i) => i !== unmatchedIdx && m.name)
          .map(m => m.name as string)
        const singleSafeUnassignedEntry = unmatchedNameBlockCount === 1
          ? allTextContents.find(t => !assignedEntriesPre.has(t) && t.attachment?.data
            && !leftoverBelongsToOther(t.filename, otherBlockNames))
          : undefined

        // undefined = まだ計算していない / null = アップロード失敗または対象外 / string = URL
        let caseBSharedResumeUrl: string | null | undefined = undefined

        // ※ 2026-09-17: 「本人ぶんを特定できなかった人にメールの添付一覧を見せる」機能
        //    （rosterAttachments）はここで作っていたが、実体を raw/ に置く前提だった。
        //    raw/ への保存は 2026-09-14 に廃止しており（原本はこのPCが Outlook から回収）、
        //    以来 raw_paths は常に空＝この機能は一度も値を持っていない。
        //    prod 実測でも rosterAttachments を持つ人材は 0件・raw/ のオブジェクトも 0件。
        //    動かない分岐を残すと「効いているつもり」の判断材料になるので消した。

        // 同一添付テキストのスキル照合結果をメモ化（ケースC等で全ブロックが同じ attachText を
        // 照合し、重い extractAndRemoveSkills をブロック数ぶん重複実行して546になるのを防ぐ）
        const attachSkillCache = new Map<string, { name: string; category: string }[]>()
        // multi ループ全体の時間予算。超過後のブロックは重い添付スキル照合を省き本文スキルのみで
        // 登録する（候補者は全員作る＝取りこぼしゼロ、後ろのブロックのスキルが本文由来のみになる劣化）。
        const multiLoopDeadline = Date.now() + 4000

        for (const [blockIdx, block] of multiBlocks.entries()) {
          try {
            // ── Step1: 本文のみから名前・駅名を先行抽出（フィールド抽出側で利用） ──
            const blockNameForMatch = blockMetas[blockIdx].name
            const blockStationForMatch = blockMetas[blockIdx].station

            // ── Step2: 事前計算した添付割当を参照（複数人材限定・2 パス済み） ────────
            // ケースA: 名前または駅名で割り当てられた添付がある → その人の経歴書
            // ケースB: 名前はあるが添付が割当てられない → 未確定なのが自分1人だけの場合に限り
            //   残り1件の未割当添付を渡す（singleSafeUnassignedEntry、resume_url割当と同じ判定基準）。
            //   2人以上が未確定の場合、他人の実データ（スキル年数等）が混入する事故になるため空文字にする。
            // ケースC: 本ブロックの名前が取れていない → フォールバックで全添付共有（従来動作）
            const matchedTextContent = blockAttachAssignment.get(blockIdx) ?? null
            let blockAttachText: string
            let blockAttachLabel: string
            if (matchedTextContent) {
              // ケースA
              blockAttachText = matchedTextContent.content ?? ''
              blockAttachLabel = matchedTextContent.label
            } else if (blockNameForMatch && allTextContents.length > 0) {
              // ケースB: 未確定ブロックが自分1人だけの場合のみ、残り1件の未割当添付を使う
              blockAttachText = singleSafeUnassignedEntry?.content ?? ''
              blockAttachLabel = singleSafeUnassignedEntry?.label ?? ''
            } else {
              // ケースC: このブロックの名前が取れていない。
              //
              // 以前はここで全添付のテキスト（attachText）を渡していたが、名簿メールでは
              // それは「他人全員の経歴書」を1人ぶんとして渡すことに等しく、年齢・最寄駅・
              // スキル・役割のすべてが他人の値で埋まる（2026-08-29 実測、直近4日で8件）。
              //   実害: ai・more の9人名簿で、氏名の取れないブロックが他人の行から
              //         「R.M」を拾い、最寄駅に YT の「銚子駅（JR東日本…）」由来の
              //         「東日本旅客鉄道」、本文に H.H の居住地が入った偽レコードを生成。
              //         「ﾌﾘｶﾞﾅ」という氏名（他人のExcelの見出し行）も同じ経路。
              //
              // 名前が取れないブロックに他人の経歴書を渡して得をすることは無いので、
              // ケースB（添付なし）と同じ扱いにする。自分のブロック本文だけで作る。
              blockAttachText = ''
              blockAttachLabel = ''
            }

            // ── Step3: ブロック固有のスキル照合 ──────────────────────────────────
            // 件名・プリアンブルはいずれも全員共通のため per-block スキル照合から除外する
            // （プリアンブルに最初の候補者の ※C言語(8年1ヶ月) 等が含まれると他全員に誤付与される）
            const blockBodyText = block
            const { matched: blockBodyMatched } = extractAndRemoveSkills(blockBodyText, masterSkills, { looseCert: false })
            const blockBodyMatchedNames = new Set(blockBodyMatched.map(s => s.name))
            // 添付スキル照合: メモ化で同一テキストの再計算を避け、時間予算超過後は省いて本文スキルのみにする
            let blockAttachRaw: { name: string; category: string }[] = []
            if (blockAttachText.trim()) {
              const cached = attachSkillCache.get(blockAttachText)
              if (cached) blockAttachRaw = cached
              else if (Date.now() <= multiLoopDeadline) {
                blockAttachRaw = extractAndRemoveSkills(blockAttachText, masterSkills, { looseCert: true }).matched
                attachSkillCache.set(blockAttachText, blockAttachRaw)
              }
            }
            const blockAttachRatedLocal = filterBySkillRating(blockAttachText, blockAttachRaw)
            const blockAttachDeduped = blockAttachRatedLocal.filter(s => !blockBodyMatchedNames.has(s.name)).slice(0, 10)
            const blockDbMatchedSkills = [...blockBodyMatched, ...blockAttachDeduped]
            const blockSkillNames = blockDbMatchedSkills.map(s => s.name)

            // ── Step4: フィールド抽出（件名＋ブロック本文＋マッチ添付テキスト） ──
            // 名簿（一覧シート）から起こした人には件名を混ぜない。件名はメール本文で紹介された
            // 1人のもので、一覧の他の人とは無関係（2026-12-03 Visionary AI: 件名の
            // 「萩原天神駅（大阪府堺市）/27歳/53万円」が一覧の瀬田駅の人に混ざり、県が大阪府になった）
            const blockIsRosterRow = !!matchedTextContent?.rosterRowName && matchedTextContent.content === block
            const blockRegexBodyText = decodeHtmlEntities([blockIsRosterRow ? '' : subject, block, blockAttachLabel].join('\n'))
            const blockRegexFields = extractCandidateFieldsRegex(blockRegexBodyText, blockAttachText)
            // 最寄駅 DB 照合で都道府県を確定（テキスト誤抽出も上書き）(#90)
            if (blockRegexFields.nearestStation) {
              // 路線名を前置して照合する（桜台=東京/福岡 のような同名駅の判別に要る）
              const stationPref = await lookupStationPrefectureFromDb(
                (blockRegexFields.nearestStationLine ?? '') + blockRegexFields.nearestStation)
              if (stationPref && stationPref !== blockRegexFields.prefecture) {
                blockRegexFields.prefecture = stationPref
              }
            }
            // 役割・業界は件名を見ない（2026-08-29）。
            // 件名は名簿の全員に共通なので、そこに出た役割が兄弟ブロック全員に付く。
            //   実例: 件名「【Miraie塩田】弊社社員のご紹介(サーバ運用,Java,社内SE)」で
            //         6ブロック中5つに「システムエンジニア」が漏れた（実際のSEは1人）。
            //         件名「【弊社直人材】PMO/生保/小売/…」では21人全員にPMOが付いた。
            // スキル年数の抽出では既に同じ理由で件名を除外している（下の skillYears 参照）。
            // ※ ここだけ差し替える。blockRegexBodyText は氏名・年齢・駅・単価の抽出にも
            //    使われており、そちらは件名に依存した動作が既にあるため触らない。
            const blockProseText = decodeHtmlEntities([block, blockAttachLabel].join('\n'))
            const blockProseFields = extractFromProse(blockProseText, blockAttachText)

            // 名前解決の優先順位:
            // 1. blockMetas 事前パス（添付テキストなし・ブロック本文のみ）: 兄弟ブロックの添付が混入しない
            // 2. blockRegexFields（添付テキストあり）: 添付に氏名ラベルがある場合に有効
            // 3. extractNameFallback（イニシャル検索）
            // ※ blockMetas を優先する理由: ケースBで兄弟ブロックの Excel が blockAttachText に混入すると
            //   Phase2a が他人の名前を抽出して上書きする誤りが発生するため（例: M.M ブロックが Y.M と登録される）
            //
            // ⚠ 件名コード（extractCandidateCode(subject)）は**使わない**。
            //   件名は全ブロック共通なので個人を特定できないうえ、名前の取れないブロック
            //   （署名・案内文・末尾のURL案内）に件名の語を付けて人材として登録してしまう。
            //   実害（2026-09-17 実測2件）:
            //     件名「【要員情報】Java、ServiceNow、Vue、G0など」→ 氏名「G0」
            //     もう1件は氏名「EC2」。どちらも スキル・単価・年齢・駅・役割が全部 空。
            //   名前が取れないブロックは下のガードで落ちるのが正しい。
            //   役割・業界・スキル年数でも同じ理由で件名を除外している。
            // フォールバックの探索にも件名を混ぜない（blockRegexBodyText は件名入り）。
            //   実害（2026-12-03 Ciel 3人名簿）: 件名「…/C・C++・Pythonエンジニア」の
            //   「C・C」がイニシャルとして2人の氏名になった
            // 氏名欄が無く、ブロックの先頭行が紹介会社の管理番号（「Osa0157」）だけの名簿は
            // それを氏名の代わりにする（経歴書の氏名欄は「F」「H」の1文字で使えない）
            const blockMgmtNo = block.match(/^[ 　]*([A-Za-z]{2,5}[-_]?\d{3,6})[ 　]*(?:\r?\n|$)/)?.[1] ?? null
            const blockResolvedNameRaw = blockMetas[blockIdx].name
              ?? blockRegexFields.name
              ?? extractNameFallback([blockProseText, blockAttachText].join('\n'))
              ?? blockMgmtNo
              ?? '不明'
            // 氏名の全角英数字は半角へ正規化（「ＳＡ」と「SA」を同一人物として dedup させる。
            // 同一名簿内で同じ人が全角/半角で2ブロックに分かれ重複登録される実害があった: ai-more）
            // 管理番号を氏名の代わりにしたときは cleanDisplayName を通さない。
            // ④が「Osa0157」→「Osa」に削り、同じ会社の Osa 番号の人が全員1人に統合されてしまう
            const usedMgmtNo = blockMgmtNo != null && blockResolvedNameRaw === blockMgmtNo
            const blockResolvedName = usedMgmtNo ? blockMgmtNo : cleanDisplayName(
              blockResolvedNameRaw.replace(/[Ａ-Ｚａ-ｚ０-９]/g, c =>
                String.fromCharCode(c.charCodeAt(0) - 0xFEE0)))
            // 名前が取れないブロックは署名・フッター等とみなしてスキップ
            if (blockResolvedName === '不明' && blockRegexFields.name == null) {
              continue
            }
            // 本文に名前が無いブロック（署名・宣伝等）がケースC（全添付共有フォールバック）で
            // 添付テキストから兄弟ブロックの名前を拾って「同一人物」と誤解決すると、
            // 正しく登録済みの候補者を添付のみ由来の劣化データ（単価・年齢・稼働がnull）で
            // UPDATE 上書きしてしまう（実例: JQIT 2名連名メールのフッター【LAbel】宣伝文が
            // 候補者ブロック判定を通過 → 添付Excelの「氏名：K.F」を拾い、本文由来の
            // 単価52万・年齢28・稼働即日等を全て null で潰した）。
            // 本文由来の名前が無く、解決名が他ブロックの本文名 or 同一バッチ処理済み名と
            // 一致する場合は添付由来の汚染とみなしてスキップする。
            if (blockMetas[blockIdx].name == null && !matchedTextContent) {
              const dupOfSibling = blockMetas.some((m, i) =>
                i !== blockIdx && m.name != null && normalizeFullWidthAZ(m.name) === blockResolvedName)
              if (dupOfSibling || batchNameToId.has(blockResolvedName)) {
                console.log(`[multi-candidate] 名無しブロックが兄弟の名前 "${blockResolvedName}" に解決 → 添付汚染とみなしスキップ`)
                continue
              }
            }
            const blockRemoteAvailable = deriveRemoteAvailable(null, blockProseFields.workStyle)
            // 同じ引数で2回ずつ呼んでいた（ブロック数ぶん無駄に走る）。1回にして使い回す
            const blockWorkStyleNote = extractWorkStyleNote(blockRegexBodyText, blockAttachText)
            const blockEmployment = extractEmploymentType(blockRegexBodyText, blockAttachText)
            const blockBoxUrls = extractBoxUrls(block)
            if (blockBoxUrls.length > 0) allBlockBoxUrls.push(...blockBoxUrls)

            // ── per-block Storage アップロード（候補者名・駅名でファイル名付け） ──
            // matchedTextContent が確定した後に実行することで「誰のExcelか」が確定してからアップロードできる
            // ケースA（マッチあり）: 候補者名_駅名.xlsx で保存 → resume_url に設定
            // ケースB（マッチなし・名前あり）: 未割当Excelを共有URLとしてアップロード（初回のみ）
            // ケースC（名前不明）: 従来通り resumeUrl（Googleドライブ等）を流用
            let blockResumeUrl: string | null = null
            if (matchedTextContent) {
              const origAtt = matchedTextContent.attachment
              if (origAtt?.data) {
                const ext = (origAtt.name ?? 'xlsx').split('.').pop() ?? 'xlsx'
                const safeStation = (blockStationForMatch ?? '').replace(/[^\w\u3040-\u9FFF]/g, '').slice(0, 15)
                const safeCandName = blockResolvedName.replace(/[.\s　]/g, '_')
                // ファイル名の一意部分に内容ハッシュを使う（stableResumeName のコメント参照）。
                // 別内容（同姓同名の別人）は違うハッシュで別パスになり上書き事故を防ぎ、
                // かつ同一内容の再処理では同じパスになり重複ファイルを作らない。
                const uploadName = await stableResumeName(`${safeCandName}_${safeStation}`, origAtt.data, ext)
                blockResumeUrl = await uploadToStorage(uploadName, origAtt.mimeType, origAtt.data)
                if (blockResumeUrl) console.log(`[multi] Storage upload: ${uploadName} → ${blockResumeUrl}`)
              }
              // 名簿行（ファイルの実体が無い）なら、行に書かれた本人の経歴書リンクを使う
              if (!blockResumeUrl && matchedTextContent.rowLinkUrl) blockResumeUrl = matchedTextContent.rowLinkUrl
            } else if (blockNameForMatch) {
              // ケースB: 未確定ブロックが自分1人だけの場合のみ、残り1件の未割当添付を安全に割当。
              // 2人以上が未確定の場合は singleSafeUnassignedEntry が undefined になるため、
              // 誤って他人の経歴書を共有せず resume_url なしのままにする。
              //
              // 追加の安全確認: 送信側が無関係なファイルを誤って多く添付したケース等では
              // 「未割当ブロック1件・未割当添付1件」が偶然一致してしまい、全く他人の経歴書を
              // 誤って共有する事故になりうる（実例: 添付内容にブロック名が一切含まれない）。
              // 残った添付の内容に自分の名前（イニシャル）が含まれない場合は共有せず
              // resume_url なしのままにする（誤った経歴書を見せるより無しの方が安全）。
              if (caseBSharedResumeUrl === undefined) {
                const origAtt = singleSafeUnassignedEntry?.attachment
                // 空白文字（\s）は除去しない: Excelの別セル・別行の値を跨いで連結してしまうと
                // 偶然2文字が一致するだけで安全チェックを素通りする（例: "JBOSS"+"FrameWork" → "…ossf…"
                // に「S・F」の正規化名 "sf" が偶然含まれてしまう）。名前内部の区切り文字（. ・）のみ除去する。
                const entryContent = (singleSafeUnassignedEntry?.content ?? '').toLowerCase().replace(/[.・]/g, '')
                const myNormNameForSafety = blockResolvedName.replace(/[.\s　・]/g, '').toLowerCase()
                const contentMentionsOther = myNormNameForSafety.length >= 2 && !entryContent.includes(myNormNameForSafety)
                if (origAtt?.data && !contentMentionsOther) {
                  const ext = (origAtt.name ?? 'xlsx').split('.').pop() ?? 'xlsx'
                  // 内容ハッシュベースの安定名（再処理での重複複製を防ぐ・stableResumeName のコメント参照）
                  const sharedName = await stableResumeName('shared', origAtt.data, ext)
                  caseBSharedResumeUrl = await uploadToStorage(sharedName, origAtt.mimeType, origAtt.data) ?? null
                  if (caseBSharedResumeUrl) console.log(`[multi] Case B single-safe upload: ${sharedName} → ${caseBSharedResumeUrl}`)
                } else {
                  if (origAtt?.data && contentMentionsOther) {
                    console.log(`[multi] Case B skip: 残り添付の内容に「${blockResolvedName}」が含まれないため共有せず`)
                  }
                  caseBSharedResumeUrl = null
                }
              }
              blockResumeUrl = caseBSharedResumeUrl
            } else {
              // ケースC: 名前不明 → Google Drive URL 等の resumeUrl をフォールバック使用
              blockResumeUrl = resumeUrl
            }

            const blockPayload = {
              data_env: inboundDataEnv,
              name: blockResolvedName,
              email: null as string | null,
              phone: null as string | null,
              skills: blockSkillNames,
              experience_years: (() => {
                let expYears = blockRegexFields.experienceYears
                // Excel skillYears から経験年数を推定
                // 優先順位: max-min日付スパン → _totalProjectMonths合計 → スキル最大月数
                if (matchedTextContent?.skillYears) {
                  const sy = matchedTextContent.skillYears
                  const dateSpanMonths = sy['_dateSpanMonths'] ?? null
                  const totalMonths = sy['_totalProjectMonths'] ?? null
                  const maxSkillMonths = Object.entries(sy)
                    .filter(([k]) => k !== '_totalProjectMonths' && k !== '_dateSpanMonths')
                    .map(([, v]) => v)
                    .reduce((a, b) => Math.max(a, b), 0)
                  const estimatedMonths = dateSpanMonths ?? totalMonths ?? (maxSkillMonths > 0 ? maxSkillMonths : null)
                  if (estimatedMonths && estimatedMonths > 0) {
                    const excelYears = estimatedMonths / 12
                    // Excel の方が大きければ Excel を採用（実プロジェクト期間ベースで正確）。
                    // ただし本文に「経験年数：」等の専用ラベルからの明示的な自己申告値がある場合は、
                    // 候補者本人の意図的な申告を優先し、Excel日付スパン（前職期間等を含み
                    // 過大評価しやすい）で上書きしない
                    if (expYears == null || (!blockRegexFields.experienceYearsIsDedicated && excelYears > expYears)) {
                      expYears = excelYears
                    }
                  }
                }
                // サニティチェック: 年齢が判明している場合、経験年数が「年齢-15」を超える異常値
                // （結合セル崩れ等で日付範囲を誤解析したケース）を検知し、年齢フォールバックに任せる。
                // 1年未満（セル分断で断片的な数値を誤って拾い、Math.round後に0年になるケースを含む）も
                // 同様に信頼できないため対象に含める（例: 0.3年 → 厳密な===0では素通りしてしまう）
                if (expYears != null && (expYears < 1 || (blockRegexFields.age != null && expYears > blockRegexFields.age - 15))) {
                  expYears = null
                }
                // 年齢フォールバック: 経験年数が取れない場合、年齢から22を引いて推定（新卒22歳基準）
                if (expYears == null) {
                  const blockAge = blockRegexFields.age
                  if (blockAge != null && blockAge >= 24 && blockAge <= 70) {
                    expYears = blockAge - 22
                  }
                }
                return toExperienceYears(expYears)
              })(),
              raw_profile: {
                // ── 保存する本文は「この人のブロック」だけにする（2026-09-17） ──
                //
                // 以前はメール全文（storedBodyText）を全ブロックに入れていた。34人のメールなら
                // 34人全員の raw_profile.text が同じ34人ぶんの全文になる。実測で
                // 複数人材ブロック 895人の text 合計が 11MB（単独 2,327人で 6.9MB）。
                //
                // 容量だけの話ではなく、読み手が全員この文字列を「本人の本文」として使う:
                //   ・AI校正（shadow_worker）は trimBodyForLlm(text) の先頭6,000字を
                //     「この人の本文」として Haiku に渡す。全文を入れていると、
                //     34人全員が**1人目の本文**で校正される
                //   ・再解析（reprocess_*）は text を本文として投げ直し、
                //     target_candidate_id を block[0] に強制適用する。全文を入れていると、
                //     27人目を再解析したのに**1人目の内容で上書き**される
                //   ・画面の経歴書リンクは text 内の最初の Google Drive URL を拾う。
                //     全文だと冒頭の「全体営業中一覧」＝他人も載ったシートに繋がる
                //
                // ブロックだけにすれば、どの読み手も本人のテキストを見る。
                // メール全文が要る場合はローカル控え（D:\akinavi-archive\mail）にある。
                text: stripEmbeddedAttach(sanitizeForPgJson(block)).trim(),
                summary: '',
                skillsByCategory: blockDbMatchedSkills.reduce((acc, s) => {
                  if (!acc[s.category]) acc[s.category] = []
                  acc[s.category].push(s.name)
                  return acc
                }, {} as Record<string, string[]>),
                roles: blockProseFields.roles,
                // 役割スコア（先頭=主の根拠。UI・デバッグ用）
                _roleScores: Object.keys(blockProseFields.roleScores).length > 0 ? blockProseFields.roleScores : undefined,
                _roleLevels: Object.keys(blockProseFields.roleLevels).length > 0 ? blockProseFields.roleLevels : undefined,
                _roleEvidence: Object.keys(blockProseFields.roleEvidence).length > 0 ? blockProseFields.roleEvidence : undefined,
                _industryScores: Object.keys(blockProseFields.industryScores).length > 0 ? blockProseFields.industryScores : undefined,
                // 役割が取れなかった人の系統ヒント（表示・集計のみ。採点には未接続）
                roleFamilyHint: inferRoleFamilyHint(
                  blockProseFields.roles,
                  blockDbMatchedSkills.reduce((acc, s) => {
                    if (!acc[s.category]) acc[s.category] = []
                    acc[s.category].push(s.name)
                    return acc
                  }, {} as Record<string, string[]>),
                  `${blockRegexBodyText}\n${blockAttachText}`,
                ),
                industries: blockProseFields.industries,
                nearestStation: blockRegexFields.nearestStation,
                prefecture: blockRegexFields.prefecture,
                availableRegions: null,
                currentWorkLocation: null,
                remoteAvailable: blockRemoteAvailable,
                workStyleNote: blockWorkStyleNote,
                workStyleTag: deriveWorkStyleTag(blockWorkStyleNote),
                from, subject,
                emailReceivedAt,
                attachmentCount: allAttachments.length,
                // 受信時点の生の添付数。抽出の成否に左右されないので「添付があったか」は
                // これだけで判定できる。sourceAttachmentCount はテキスト抽出に成功した
                // Word/Excel/PDF しか数えず、スキャンPDF等の空振りを取りこぼす（2026-08-16）
                rawAttachmentCount: attachments.length,
                // 元メールに実際に含まれていた添付の総数（Excel/Word等のoffice文書も含む）。
                // attachmentCount は画像のみをカウントし xlsx/docx/pdf を含まない。
                sourceAttachmentCount: allAttachments.length + officeTextContents.length + unrecognizedAttachments.length,
                // Word/Excel/PDFのいずれとも判定されず無視された添付（未対応形式）の一覧。
                // 空なら undefined にして raw_profile を肥大化させない。
                unrecognizedAttachments: unrecognizedAttachments.length > 0 ? unrecognizedAttachments : undefined,
                // メール全体で正常にパース出来た添付の全ラベル一覧（候補者ごとの割当結果とは無関係）。
                // attachmentNames は「この候補者に割り当てられたものだけ」しか残らないため、
                // 「メールに実際何個添付があり、それぞれ何というファイル名だったか」を
                // 特定の1候補者レコードからでも確認できるようにするための共通診断情報。
                allParsedAttachmentLabels: officeTextContents.length > 0 ? officeTextContents.map(t => t.label) : undefined,
                // 添付はあるのにスキル年数が0件のケースで、パース失敗なのか本当に0件だったのかを
                // 切り分けるための診断メモ（問題がなければ undefined）
                excelParseNotes: excelParseNotes.length > 0 ? excelParseNotes : undefined,
                // ケースA: マッチした添付のラベルのみ / ケースB・C: []
                // ケースCで全添付を並べていたのをやめる（2026-08-29）。実体を渡していないのに
                // 名前だけ全件並ぶと、画面上も「9人ぶんの経歴書を持つ1人」に見えて誤解を生む。
                // メールに何が添付されていたかは allParsedAttachmentLabels に残る。
                attachmentNames: matchedTextContent ? [matchedTextContent.label] : [],
                driveLinks: googleEntries.map(t => t.label),
                // ゾーンT: この候補者に割り当てられたエントリの台帳＋メール全体サマリー
                pipeline_trace: ledger.serializeTrace(matchedTextContent ? [(matchedTextContent as SourceEntry).entryId] : []),
                availableFrom: blockRegexFields.availableFrom,
                desiredProject: blockRegexFields.desiredProject,
                age: blockRegexFields.age,
                gender: blockRegexFields.gender,
                nationality: blockRegexFields.nationality,
                employmentType: blockEmployment.employmentType,
                commercialFlow: blockEmployment.commercialFlow,
                selfPR: extractSelfPR(block, blockAttachText) ?? null,
                agentComment: extractAgentComment(block, blockAttachText) ?? null,
                // 添付テキスト（再解析時に skillYears を再抽出できるよう保存）
                attachmentText: blockAttachText ? blockAttachText.slice(0, 5000) : undefined,
                multiCandidateBlock: true,
                // 名前後ろ括弧のスキル年数（#79）: 「K.T（Java 5年 / Python 3年）」形式
                // Excel skillYears: マッチした添付 > 再解析時の global excelSkillYears（blockIdx=0） > nameSkillYears
                skillYears: (() => {
                  const excSY = matchedTextContent?.skillYears
                    ?? (blockIdx === 0 && targetCandidateId && Object.keys(excelSkillYears).length > 0 ? excelSkillYears : {})
                  const display = Object.fromEntries(Object.entries(excSY).filter(([k]) => !k.startsWith('_')))
                  const nameYears = blockRegexFields.nameSkillYears ?? {}
                  // 本文・添付の文章パターンから常に抽出してマージ（Excel/nameYearsが空のキーを補完）
                  // ※ blockAttachText はこのブロック（本人）専用に確実にマッチした添付（matchedTextContent）の
                  //   場合のみ含める。ケースB/C（未割当添付の共有プール・全添付フォールバック）では
                  //   他人の経歴書の文章から年数を誤って拾ってしまうため対象外にする
                  // ※ 件名は全ブロック共通のため対象外にする（「【グループ要員】PMO(約6年7ヶ月)/…」の
                  //   ような件名から PMO:72 が名簿展開の兄弟候補者全員に誤付与された実害）
                  const bodyYears = extractSkillYearsFromBodyText(
                    decodeHtmlEntities([block, blockAttachLabel].join('\n'))
                      + (matchedTextContent ? '\n' + blockAttachText : '')
                  )
                  // 叙述型の職務経歴書（主にPDF）は年数が期間見出しにしか無く bodyYears では拾えない。
                  // Excel/Word のスキル表が取れているときは触らない（取得率95%の経路を動かさない）。
                  // 対象テキストは bodyYears と同じく matchedTextContent のときの添付だけに限る
                  // （ケースB/C の共有プールを混ぜると他人の経歴書の期間を拾う）
                  // 名簿が1人だけなら添付は本人のものしかあり得ないので、割当が
                  // 確定していなくても使ってよい（1人メールが名簿パスに入り、添付が
                  // 共有プール扱い＝matchedTextContent が null になる型が実在する）
                  const careerAttachOk = matchedTextContent != null || multiBlocks.length === 1
                  const careerYears = (Object.keys(display).length === 0 && careerAttachOk)
                    ? extractSkillYearsFromCareerBlocks(blockAttachText, masterSkills, new Date().getFullYear() * 12 + (new Date().getMonth() + 1))
                    : {}
                  if (Object.keys(careerYears).length > 0) {
                    console.log(`[skillYears-career] ${Object.keys(careerYears).length}件（叙述型の期間ブロックから復元・名簿ブロック blocks=${multiBlocks.length}）`)
                  }
                  // 優先順位: careerYears < bodyYears < nameYears < Excel（後が上書き）
                  // 保存直前に必ずゴミフィルタを通す（抽出経路がgrid/cells/視覚/本文いずれでも、
                  // 期間表記・日付・見出し語キーがここで最終的に落ちる）
                  // 職歴の長さを超えるスキル年数はありえないので保存直前に丸める
                  const merged = capSkillYearsByCareer(
                    filterSkillYears({ ...careerYears, ...bodyYears, ...nameYears, ...display }),
                    { experienceYears: blockRegexFields.experienceYears, age: blockRegexFields.age },
                  )
                  return Object.keys(merged).filter(k => !k.startsWith('_')).length > 0 ? merged : undefined
                })(),
                // Excel スキルシートの「スキルサマリ」セル（selfPR・agentComment と並列の独自フィールド）
                // ※ ケースB/C（未確定添付）では他人のExcelデータが混入するため matchedTextContent 限定にする
                skillSummary: matchedTextContent?.skillSummary,
                // Excel スキルシートの JSON 化データ（HF Spaces 品質チェック用・同上の理由で matchedTextContent 限定）
                jsonRows: matchedTextContent?.jsonRows,
              },
              duplicate_flag: false,
              created_by: 'make-inbound',
              box_url: blockBoxUrls[0] ?? null,
              box_status: blockBoxUrls.length > 0 ? 'pending' : null,
              // ケースA: matchedTextContent あり → 候補者名でアップロード済みの blockResumeUrl
              // ケースB: 名前あり・マッチなし → null（誰のファイルか不明なのでセットしない）
              // ケースC: 名前不明 → resumeUrl フォールバック（= blockResumeUrl に設定済み）
              resume_url: blockResumeUrl,
              desired_rate: blockRegexFields.desiredRate ?? null,
              // ブロック内に署名がない場合はメール全体の署名から抽出した会社名をフォールバック使用
              from_company: sanitizeFromCompany(blockRegexFields.fromCompany) ?? multiBodyCompanyName,
            }

            // INSERT前に重複チェック（同一人物なら UPDATE してスキップ）
            let blockExistingId: string | null = null
            // ★ 再解析時: 最初のブロック（blockIdx===0）に target_candidate_id を強制適用
            if (targetCandidateId && blockIdx === 0) {
              blockExistingId = targetCandidateId
              console.log(`[reanalyze] block[0] target_candidate_id 強制 UPDATE: ${targetCandidateId}`)
            }
            // ① 同一メール内の既処理ブロックと名前が一致 → そのIDに UPDATE（DB未コミット分も補足）
            // 　 ただし駅・都道府県・年齢・単価が1つでも食い違えば同姓同名の別人として新規登録する
            let blockSameMailDistinct = false
            // この氏名が1通に2人以上いるか。**1人目の処理時点でも分かる**ことが肝
            // （blockSameMailDistinct は2人目以降しか立たないため、1人目が相手の行を掴んでいた）
            const ambiguousName = blockResolvedName != null
              && ((nameCountInMail.get(blockResolvedName) ?? 0) > 1
                || (batchNameToId.get(blockResolvedName)?.length ?? 0) > 0)
            if (!blockExistingId && blockResolvedName && blockResolvedName !== '不明' && batchNameToId.has(blockResolvedName)) {
              const mine = {
                station: blockRegexFields.nearestStation,
                prefecture: blockRegexFields.prefecture,
                age: blockRegexFields.age,
                rate: blockRegexFields.desiredRate,
              }
              const prevs = batchNameToId.get(blockResolvedName)!
              // 食い違わない相手が1人でもいればその人と同一人物。全員と食い違えば別人
              const same = prevs.find(p => sameMailConflicts(mine, p).length === 0)
              if (same) {
                blockExistingId = same.id
              } else {
                blockSameMailDistinct = true
                const why = sameMailConflicts(mine, prevs[prevs.length - 1]).join('・')
                console.log(`[multi-candidate] 同一メール内の同名 "${blockResolvedName}" だが ${why} が不一致 → 同一メール内では別人扱い（DB照会は続ける）`)
                // 1通の中で同名が何人も「別人」になるのは氏名解決の失敗を疑う。
                // 実害: 名簿24人が全員 "楊F(ヨウ)" で登録された（2026-09-05）。
                // 登録は止めない（取りこぼしより残す）が、必ず記録に出して気付けるようにする
                if (prevs.length >= 3) {
                  console.error(`[roster-anomaly] 同一メール内で同名 "${blockResolvedName}" が${prevs.length + 1}人目。氏名解決の失敗の可能性 subject=${subject.slice(0, 60)}`)
                }
              }
            }
            // ② 同エージェント（同一 from）から同名が既に登録済み → UPDATE 判定
            // 　 件名一致 → 同一メール確定。件名違い → 駅・都道府県・年齢・経験年数の2つ以上一致で同一人物
            // 　 ①で別人と判定した場合は飛ばす（件名一致＝同一メールなので、ここで必ず拾い直してしまう）
            // ⚠ **`blockSameMailDistinct` で DB 照会を飛ばしてはいけない**（2026-10-04 修正）。
            //    飛ばしていたため、同一メールに同名が2人いる名簿では2人目が毎日 INSERT され、
            //    同じ人が9行になっていた（JapanTechnology の `TY`・控え実測で24組・余分54行）。
            //    代わりに「この取り込みで既に割り当てた行」を除いて照会する。
            //    件名一致は同一メールの証拠でしかないので、同名の別人がいるときは根拠に使わない。
            if (!blockExistingId && blockResolvedName && blockResolvedName !== '不明') {
              // raw_profile 全体（1件20〜60KB）は取らず、判定に使うキーだけJSON射影で取る（egress削減）
              const sameAgent = await fetchSameNameRows(
                supabase,
                'id, experience_years, subject:raw_profile->>subject, nearestStation:raw_profile->>nearestStation, prefecture:raw_profile->>prefecture, age:raw_profile->age',
                blockResolvedName, inboundDataEnv, blockRegexFields.nearestStation ?? null,
                (q) => q.eq('raw_profile->>from', from),
              )
              const hit = pickSamePersonRow(sameAgent as SamePersonRow[], {
                subject,
                station: blockRegexFields.nearestStation ?? null,
                prefecture: blockRegexFields.prefecture ?? null,
                age: blockRegexFields.age ?? null,
                experienceYears: toExperienceYears(blockRegexFields.experienceYears),
              }, {
                mode: 'attrs',
                usedIds: batchUsedIds,
                allowSameSubject: !ambiguousName,
                vetoConflicts: ambiguousName,
              })
              if (hit) blockExistingId = String(hit.id)
            }
            // ③ DBに同名が存在するか確認（Jaccard類似度による同一人物判定）
            if (!blockExistingId && blockResolvedName && blockResolvedName !== '不明') {
              const similar = await fetchSameNameRows(
                supabase,
                'id, skills, experience_years, nearestStation:raw_profile->>nearestStation, prefecture:raw_profile->>prefecture',
                blockResolvedName, inboundDataEnv, blockRegexFields.nearestStation ?? null,
              )
              const hit = pickSamePersonRow(similar as SamePersonRow[], {
                station: blockRegexFields.nearestStation ?? null,
                prefecture: blockRegexFields.prefecture ?? null,
                age: blockRegexFields.age ?? null,
                experienceYears: toExperienceYears(blockRegexFields.experienceYears),
                skills: blockSkillNames,
              }, { mode: 'jaccard', usedIds: batchUsedIds, vetoConflicts: ambiguousName })
              if (hit) blockExistingId = String(hit.id)
            }

            let blockSavedId: string
            if (blockExistingId) {
              // 既存 raw_profile を取得し、今回 null/undefined の項目は既存値を保持するマージを行う。
              // 後続ブロックや添付分割モードの兄弟呼び出しが持つ劣化データ（本文ブロック無しで
              // 単価・年齢・駅等が取れていない）が、先に確定した正しい値を null で潰すのを防ぐ。
              const { data: existingRow } = await supabase
                .from('candidates').select('raw_profile')
                .eq('id', blockExistingId).maybeSingle()
              const existingRp = (existingRow?.raw_profile ?? {}) as Record<string, unknown>
              const mergedRp = mergeRawProfileOnUpdate(
                existingRp, blockPayload.raw_profile as Record<string, unknown>)
              const blockUpdatePayload: Record<string, unknown> = {
                raw_profile: mergedRp,
                created_at: new Date().toISOString(),
              }
              // skills / experience_years / desired_rate は「今回取れたときだけ」上書き
              //（null・空配列で既存の確定値を上書きしない）
              if (blockSkillNames.length > 0) blockUpdatePayload.skills = blockSkillNames
              if (blockPayload.experience_years != null) blockUpdatePayload.experience_years = blockPayload.experience_years
              if (blockRegexFields.desiredRate) blockUpdatePayload.desired_rate = blockRegexFields.desiredRate
              // resume_url の扱い:
              // - このブロックで添付がマッチした（blockResumeUrl!=null）→ 常に上書き
              // - マッチ無し（null）→ 既存を「保持」する（キーを payload に含めない）。
              //   名簿メールで各人の経歴書が別々の添付になっている場合、poll-email の「添付分割
              //   モード」が添付ごとに inbound を複数回呼ぶ。各呼び出しでは本文の全員ぶんの
              //   ブロックが作られるが添付は1つだけマッチするため、null で常時上書きすると
              //   兄弟呼び出しが先に設定した正しい resume_url を後続呼び出しが null で潰し、
              //   全員 resume_url なしになる実害があった（CyTech/ai・more 名簿メール）。
              //   ※ Issue #121（古い誤った resume_url が残る）は、名簿誤検出・添付マッチ精度の
              //     改善で誤マッチ自体が減っているため、全員分を失う害の方が大きいと判断し保持を優先。
              if (blockResumeUrl) blockUpdatePayload.resume_url = blockResumeUrl
              if (blockPayload.from_company) blockUpdatePayload.from_company = blockPayload.from_company
              const { error: blockUpdateError } = await supabase
                .from('candidates').update(blockUpdatePayload)
                .eq('id', blockExistingId).eq('data_env', inboundDataEnv)
              if (blockUpdateError) {
                console.error(`[multi-candidate] 更新エラー "${blockResolvedName}":`, blockUpdateError.message)
                continue
              }
              blockSavedId = blockExistingId
            } else {
              const { data: blockData, error: blockError } = await supabase
                .from('candidates').insert(blockPayload).select('id').single()
              if (blockError) {
                console.error(`[multi-candidate] 保存エラー "${blockResolvedName}":`, blockError.message)
                continue
              }
              blockSavedId = blockData.id
            }

            // バッチ内重複防止: 処理済み名前と、別人判定に使う属性を記録
            if (blockResolvedName && blockResolvedName !== '不明') {
              const entry: BatchEntry = {
                id: blockSavedId,
                station: blockRegexFields.nearestStation ?? null,
                prefecture: blockRegexFields.prefecture ?? null,
                age: blockRegexFields.age ?? null,
                rate: blockRegexFields.desiredRate ?? null,
              }
              const list = batchNameToId.get(blockResolvedName) ?? []
              const at = list.findIndex(e => e.id === blockSavedId)
              if (at >= 0) list[at] = entry
              else list.push(entry)
              batchNameToId.set(blockResolvedName, list)
            }
            // 氏名が取れなかったブロックの行も札を立てる（名前なしでも行は使い終わっている）
            batchUsedIds.add(String(blockSavedId))

            // candidate_skills INSERT
            const blockSkillsPayload = blockDbMatchedSkills
              .filter(s => s.name?.trim())
              .map(s => ({ candidate_id: blockSavedId, category: s.category, skill: s.name.trim() }))
            if (blockSkillsPayload.length > 0) {
              await supabase.from('candidate_skills').delete().eq('candidate_id', blockSavedId)
              await supabase.from('candidate_skills').insert(blockSkillsPayload)
            }

            // skill_master match_count インクリメント（fire and forget）
            if (blockSkillNames.length > 0) {
              const matchedIds = masterSkills.filter(s => blockSkillNames.includes(s.name)).map(s => s.id)
              if (matchedIds.length > 0) {
                supabase.rpc('increment_skill_match_counts', { skill_ids: matchedIds })
                  .then(() => {}).catch(() => {})
              }
            }

            await supabase.from('ai_logs').insert({
              type: 'candidate',
              model: 'no-ai',
              from_address: from,
              subject,
              ai_result: { multiCandidateBlock: true, _field_sources: { skills: `db:${blockSkillNames.length}` } },
              prompt_length: 0,
              status: 'success',
              duration_ms: 0,
              linked_id: blockSavedId,
              raw_body: block.slice(0, 3000),
            })

            results.push({ id: blockSavedId, name: blockResolvedName, skills: blockSkillNames.length })
            console.log(`[multi-candidate] 登録完了: ${blockResolvedName} skills=${blockSkillNames.length}`)
          } catch (blockErr) {
            console.error(`[multi-candidate] ブロック処理エラー:`, String(blockErr))
          }
        }

        if (allBlockBoxUrls.length > 0) await appendToBoxSpreadsheet(allBlockBoxUrls)

        // agent_companies に会社名・ドメイン・許可番号を upsert（fire and forget）
        //
        // ⚠ 人材を1人も登録できなかったメールでは作らない。
        //   agent_companies は **入口だけあって出口が無い表**で、人材は7日で消えるのに
        //   会社は永久に残る。スパムの送信元が「派遣・紹介会社」として居座る。
        //   実害（2026-09-21 ユーザー指摘）: 画面に「Amazon.com, Inc.」が3社並んでいた。
        //   送信元は mail17.hytjy.com / mail08.hytjy.com / mail03.wxyysb.com という
        //   フィッシングのドメインで、いずれも 1人・経歴書0%・自社0%。
        //   実測: 242社のうち16社がこの型（今いる人材が全員「人ではない」11社＋
        //   有名企業名を騙るもの5社）。
        if (results.length > 0) {
          const emailDomain = from ? from.split('@')[1]?.toLowerCase().trim() : null
          // 送信元会社名を末尾2000字から抽出（候補者名でなくエージェント会社名）(#96)
          const sigAreaMulti = body.slice(-2000).replace(ZERO_WIDTH_RE, '') // 署名のゼロ幅文字（sigArea と同じ理由）
          const preReMulti = new RegExp(`(?:${CORP_PREFIX_SRC})[　 ]?([^\\s　の\\n（(、。！【】「」]{2,30})`, 'g')
          const preHeadMulti = new RegExp(`^(?:${CORP_PREFIX_SRC})`)
          let bestPreMulti: RegExpExecArray | null = null; let mMulti: RegExpExecArray | null
          const afterMulti = (t: string, i: number, l: number) => /^[\r\n　 ]*(?:様|御中|ご担当|担当者様)/.test(t.slice(i + l, i + l + 40))
          while ((mMulti = preReMulti.exec(sigAreaMulti)) !== null) { if (!afterMulti(sigAreaMulti, mMulti.index, mMulti[0].length)) bestPreMulti = mMulti }
          const companyName = bestPreMulti ? sanitizeFromCompany(`${bestPreMulti[0].match(preHeadMulti)?.[0] ?? ''}${bestPreMulti[1]}`) : null
          const { haken, shokai } = extractLicenseNumbers(body)
          if (shouldRegisterAgentCompany(emailDomain, companyName, haken ?? shokai)) {
            const licenseStatus = haken && shokai ? 'both' : haken ? 'haken' : shokai ? 'shokai' : undefined
            const upsertPayload: Record<string, unknown> = { domain: emailDomain, source: 'email' }
            if (companyName) upsertPayload.company_name = companyName
            if (haken) { upsertPayload.haken_number = haken; upsertPayload.verified_at = new Date().toISOString(); upsertPayload.verified_by = 'email' }
            if (shokai) { upsertPayload.shokai_number = shokai; upsertPayload.verified_at = new Date().toISOString(); upsertPayload.verified_by = 'email' }
            if (licenseStatus) upsertPayload.license_status = licenseStatus
            supabase.from('agent_companies').upsert(upsertPayload, { onConflict: 'domain', ignoreDuplicates: false }).then(() => {}).catch(() => {})
          }
        }

        await markEmailProcessed(supabase, dedupConfigKey)
        return new Response(
          JSON.stringify({ ok: true, type: 'multi-candidate', count: results.length, results }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
        )
      }
      // ── 単一人材（通常モード）────────────────────────────────────────────

      // ゾーンD/E: 氏名照合ゲート → skillYears / resume_url を本人割当エントリから決定（設計書v4）。
      // 旧実装は単一人材だと検証なしで全エントリ・本文リンクを無条件に本人へ紐づけていた。
      tracePhase = 'single_gate'
      const singleEarlyText = decodeHtmlEntities([subject, effectiveBody].join('\n'))
      const singleMeta = { name: extractCandidateFieldsRegex(singleEarlyText, '').name ?? extractNameFallback(singleEarlyText) }
      const { assigned: gateAssigned } = gateSingleCandidate(singleMeta, allTextContents, ledger)
      const gatePickedSkillYears = pickSkillYears(gateAssigned, ledger)
      if (Object.keys(gatePickedSkillYears).length > 0) {
        excelSkillYears = gatePickedSkillYears
      } else if (gateAssigned.length < allTextContents.length) {
        // ゲートで除外されたエントリ由来の skillYears を使わない（他人データ汚染の防止）
        excelSkillYears = {}
      }
      // 展開後を渡す。生の ZIP は Office/PDF 判定に掛からず resume_url が付かないため
      resumeUrl = await resolveResumeUrl(gateAssigned, workAttachments, bodyResumeLink, singleMeta.name, ledger)

      const durationMs = 0
      const parseFallback: 'none' | 'body_only_after_attachment_timeout' = 'none'
      type CandAi = {
        name: string
        roles: string[]
        industries: string[]
        experienceYears: number | null; summary: string
        nearestStation: string | null
        prefecture: string | null
        availableRegions: string[] | null
        currentWorkLocation: string | null
        remoteAvailable: boolean
        desiredRate: string | null
        fromCompany: string | null
        age?: number | null
        availableFrom?: string | null
      }
      const analyzed: CandAi = {
        name: '',
        roles: [],
        industries: [],
        experienceYears: null,
        summary: '',
        nearestStation: null,
        prefecture: null,
        availableRegions: null,
        currentWorkLocation: null,
        remoteAvailable: false,
        desiredRate: null,
        fromCompany: null,
      }
      // スキルはDB照合結果のみ使用（AIによるスキル抽出廃止）
      // ただし skillYears のキーに skill_master 登録済みのスキルがあれば追加
      const skillSet = new Set(dbSkillNames)
      const syKeys = Object.keys(excelSkillYears).filter(k => !k.startsWith('_'))
      for (const syKey of syKeys) {
        if (skillSet.has(syKey)) continue
        const syLower = syKey.toLowerCase().replace(/\s+/g, '')
        // skill_master の name or alias に一致するか確認
        const smEntry = masterSkills.find(sm => {
          if (sm.name.toLowerCase().replace(/\s+/g, '') === syLower) return true
          return sm.aliases.some(a => a.toLowerCase().replace(/\s+/g, '') === syLower)
        })
        if (smEntry && !skillSet.has(smEntry.name)) {
          skillSet.add(smEntry.name)
          // カテゴリ別にも追加
          dbMatchedSkills.push(smEntry)
        }
      }
      const skills = [...skillSet]

      // AI結果が空の項目をregex 2段階補完
      const allAttachmentNames = [
        ...allAttachments.map(a => a.name ?? ''),
        ...officeTextContents.map(t => t.label),
      ].filter(Boolean).join('\n')
      // Phase1対象: 件名+本文+ファイル名 / Phase2対象: 添付テキスト
      // HTMLエンティティ（&#31292; → 稼 等）をデコードしてから正規表現抽出に渡す
      const regexBodyText = decodeHtmlEntities([subject, body, allAttachmentNames].join('\n'))
      const regexFields = extractCandidateFieldsRegex(regexBodyText, attachText)

      // name: AI → regex(ラベル抽出) → extractNameFallback(イニシャル) → 件名コード
      const _rawName = (analyzed.name && analyzed.name !== '不明')
        ? analyzed.name
        : (regexFields.name
            ?? extractNameFallback([regexBodyText, attachText].join('\n'))
            ?? extractCandidateCode(subject)
            ?? '不明')
      // 「渋谷駅」のように 駅 サフィックスが付いたまま名前として取れたケースのみ除外
      // 駅名と同じ苗字（渋谷・大宮・藤沢等）は正当な人名のため除外しない
      const _bareRawName = _rawName.replace(/駅$/, '')
      // 氏名ではない付属物（年齢・性別の括弧、名簿の行番号、管理番号、※注記）を最後に落とす。
      // 年齢・性別は regex が切る前の文字列から取り終わっているので、ここで落としても失われない
      const resolvedName = (_rawName !== '不明' && _bareRawName !== _rawName)
        ? '不明'
        : cleanDisplayName(_rawName)

      // AI空項目にregexフォールバックを適用
      const resolvedStation = analyzed.nearestStation || regexFields.nearestStation
      // 都道府県照合用のキー。路線名を前置すると同名駅（桜台=東京/福岡）を判別できる
      const stationLookupKey = resolvedStation
        ? (resolvedStation === regexFields.nearestStation ? (regexFields.nearestStationLine ?? '') : '') + resolvedStation
        : null
      // ハードコードマップにない駅は DB を 1 件だけ問い合わせる
      let resolvedPrefecture = analyzed.prefecture || regexFields.prefecture
        || (stationLookupKey ? await lookupStationPrefectureFromDb(stationLookupKey) : null)
      // 最寄駅 DB 照合で都道府県を上書き（テキスト誤抽出対策。例: 署名欄の大阪 → 富士見台駅 → 東京都）(#90)
      if (resolvedStation) {
        const stationDbPref = await lookupStationPrefectureFromDb(stationLookupKey!)
        if (stationDbPref && stationDbPref !== resolvedPrefecture) {
          console.log(`[STATION_PREF_OVERRIDE] ${resolvedStation}: ${resolvedPrefecture} → ${stationDbPref}`)
          resolvedPrefecture = stationDbPref
        }
      }
      let resolvedExperienceYears = analyzed.experienceYears ?? regexFields.experienceYears
      // skillYearsフォールバック: Excel由来の実プロジェクト期間の方が正確なため、
      // 本文の記述（regex/AI）より大きい場合は常にExcel側を採用する
      // （本文に「〇〇経験N年」という一部内訳しか書かれておらず、Excel添付の実際の
      // プロジェクト履歴の方が長い、というケースが実在するため）
      // 優先順位: max-min日付スパン → _totalProjectMonths合計 → スキル最大月数
      if (Object.keys(excelSkillYears).length > 0) {
        const dateSpanMonths = excelSkillYears['_dateSpanMonths'] ?? null
        const totalProjectMonths = excelSkillYears['_totalProjectMonths'] ?? null
        const skillValues = Object.entries(excelSkillYears)
          .filter(([k]) => k !== '_totalProjectMonths' && k !== '_dateSpanMonths')
          .map(([, v]) => v)
        const maxSkillMonths = skillValues.length > 0 ? Math.max(...skillValues) : 0
        const estimatedMonths = dateSpanMonths ?? totalProjectMonths ?? (maxSkillMonths > 0 ? maxSkillMonths : null)
        if (estimatedMonths && estimatedMonths > 0) {
          const excelYears = estimatedMonths / 12
          // 本文に「経験年数：」等の専用ラベルからの明示的な自己申告値がある場合は、
          // 候補者本人の意図的な申告を優先し、Excel日付スパンで上書きしない
          if (resolvedExperienceYears == null || (!regexFields.experienceYearsIsDedicated && excelYears > resolvedExperienceYears)) {
            resolvedExperienceYears = excelYears
          }
        }
      }
      // サニティチェック: 年齢が判明している場合、経験年数が「年齢-15」を超える異常値
      // （結合セル崩れ等で日付範囲を誤解析し、実年齢よりずっと長い経験年数になってしまうケース）
      // を検知し、一旦クリアして下の年齢フォールバックに任せる。
      // 1年未満（セル分断で断片的な数値を誤って拾い、Math.round後に0年になるケースを含む）も
      // 同様に信頼できないため対象に含める（例: 0.3年 → 厳密な===0では素通りしてしまう）
      {
        const resolvedAgeForSanity = analyzed.age ?? regexFields.age
        if (resolvedExperienceYears != null && (resolvedExperienceYears < 1 || (resolvedAgeForSanity != null && resolvedExperienceYears > resolvedAgeForSanity - 15))) {
          resolvedExperienceYears = null
        }
      }
      // 年齢フォールバック: 経験年数が取れない場合、年齢から22を引いて推定（新卒22歳基準）
      if (resolvedExperienceYears == null) {
        const resolvedAge = analyzed.age ?? regexFields.age
        if (resolvedAge != null && resolvedAge >= 24 && resolvedAge <= 70) {
          const estimated = resolvedAge - 22
          resolvedExperienceYears = estimated
        }
      }
      const resolvedDesiredRate = analyzed.desiredRate || regexFields.desiredRate
      const resolvedAvailableFrom = analyzed.availableFrom || regexFields.availableFrom

      // ── 人が1人も取れていない行は人材ではない ──────────────────────────
      //
      // 氏名が取れず、年齢・性別・単価・最寄駅・経験年数が**1つも無い**なら、
      // それは人材メールではなく迷い込んだメール。登録しても
      // 「氏名未取得 / メールなし / 経験?年」の空行が増えるだけで、営業の邪魔になる。
      //
      // 実害（2026-09-20 ユーザー報告）: JCB を騙るフィッシングメールが人材として登録され、
      // 会社名「株式会社セブン・カードサービス発行」、スキル Windows / F5 BIG-IP / Word、
      // 業界「金融」まで付いていた。本文の規約文から拾ったもので、人は1人もいない。
      // 実測: prod 3,007人中51人がこの形（直近7日＝保持期間内の全部）。
      //
      // なぜ入口で止まらなかったか:
      //   preFilterEmail の判定は unknown → Gemini 分類へ。
      //   ところが classifyEmailsBatch は失敗すると **全件を candidate にして返す**
      //   （しかも ai_logs への記録より前に return するので失敗が見えない）。
      //   分類の直し方は別途だが、**分類が何を言おうと人がいなければ登録しない**の方が堅い。
      //
      // この判定は本物の人材を落とさない。人材メールなら氏名・年齢・単価・最寄駅の
      // どれか1つは必ず取れる（1つも取れないなら、そもそも登録する価値が無い）。
      if (type === 'candidate' && !forceProcess) {
        const nameUsable = resolvedName !== '不明' && resolvedName !== '氏名未取得' && !!resolvedName.trim()
        const hasAnyPersonAttr = (analyzed.age ?? regexFields.age) != null ||
          !!(analyzed.gender ?? regexFields.gender) ||
          !!resolvedDesiredRate ||
          !!resolvedStation ||
          resolvedExperienceYears != null
        if (!nameUsable && !hasAnyPersonAttr) {
          return await respondSkipped('NO_PERSON_FOUND',
            { rid: traceRid, type, from, subject, attachments, body },
            { note: '氏名も年齢・性別・単価・最寄駅・経験年数も取れないため人材ではないと判断' })
        }
      }

      // 文章スキャンフェーズ: roles / industries / workStyle を文章から補完
      const proseFields = extractFromProse(regexBodyText, attachText)
      const resolvedRoles = (analyzed.roles?.length ?? 0) > 0
        ? analyzed.roles!
        : proseFields.roles
      const resolvedIndustries = (analyzed.industries?.length ?? 0) > 0
        ? analyzed.industries!
        : proseFields.industries
      const resolvedRemoteAvailable = deriveRemoteAvailable(analyzed.remoteAvailable, proseFields.workStyle)
      // フルリモート希望: 常駐案件を避けマッチングスコアを下げるために使用
      const resolvedWantsFullRemote = proseFields.workStyle === 'フルリモート'
      // リモート勤務スタイル（表示用文字列）
      const remoteWorkStyleRaw = (() => {
        const t = bodyText + ' ' + attachText
        // 週X日パターンを優先抽出（リモート日数 or 出社日数）
        const weekM = t.match(/週(\d)[〜~～]?(\d?)日[　 ]?(?:程度)?(?:[　 ]?以内)?[^\n]{0,10}(?:リモート|在宅|テレワーク)|(?:リモート|在宅|テレワーク)[^\n]{0,10}週(\d)[〜~～]?(\d?)日/)
        if (weekM) {
          const d1 = weekM[1] || weekM[3]
          return `週${d1}日リモート可`
        }
        // 週X日出社パターン（「大阪週1出社可能」「週2日出社可」「出社頻度：週1回」等）
        const syukkM = t.match(/(?:週(\d)[〜~～]?(\d?)日[　 ]?(?:程度)?(?:の)?出社|出社[　 ]?週(\d)[〜~～]?(\d?)日|出社(?:頻度)?[：:\s　]*週(\d+)[〜~～]?(\d*)回?|週(\d+)[〜~～]?(\d*)回?(?:程度)?(?:[　 ]?以内)?[^\n]{0,5}出社)/)
        if (syukkM) {
          const d1 = syukkM[1] || syukkM[3] || syukkM[5] || syukkM[7]
          if (d1) return `週${d1}日出社可`
        }
        // 月X回出社パターン（「月1〜2回出社」「原則リモート（月1回程度出社）」）
        const tsukkiM = t.match(/月(\d)[〜~～]?(\d?)回?(?:程度)?(?:の)?出社|出社(?:頻度)?[：:\s　]*月(\d+)[〜~～]?(\d*)回?/)
        if (tsukkiM) {
          const d1 = tsukkiM[1] || tsukkiM[3]
          if (d1) return `月${d1}日出社可`
        }
        // 基本リモートパターン（「基本リモート・週1〜2回出社」等）→ 既に上記で拾えなかった場合
        if (/基本リモート|原則リモート|リモートベース|リモートメイン/.test(t)) {
          // 週回数の追加抽出を試みる
          const weekCount = t.match(/週(\d)[〜~～]?(\d?)回/)
          if (weekCount) return `週${weekCount[1]}日出社可`
          return 'リモート希望'
        }
        if (proseFields.workStyle === 'フルリモート') return 'フルリモート希望'
        if (proseFields.workStyle === 'リモート希望') return 'リモート希望'
        if (resolvedRemoteAvailable) return 'リモート可'
        return null
      })()
      // 本文のワークスタイル記載文（生フレーズ）＋ざっくりタグ（常駐可否）
      const workStyleNoteRaw = extractWorkStyleNote(bodyText, attachText)
      const workStyleTagRaw = deriveWorkStyleTag(workStyleNoteRaw)
      // 英語レベル抽出（ビジネス / 日常会話 / null）
      const englishLevelRaw = (() => {
        const t = bodyText + ' ' + attachText
        if (/英語.{0,15}(ビジネス|業務レベル|ネイティブ|英文メール|英語業務)|ビジネス.{0,10}英語|TOEIC[^\d]*[789]\d\d|英検[12]級|英検準1級/.test(t)) return 'business'
        if (/英語.{0,15}(日常会話|会話レベル)|日常会話.{0,10}英語|英会話|TOEIC[^\d]*[56]\d\d/.test(t)) return 'daily'
        return null
      })()
      // 派遣・常駐 OK/NG
      const hakenOkRaw = (() => {
        const t = bodyText + ' ' + attachText
        if (/派遣[^\n]{0,10}(不可|NG|×)|常駐[^\n]{0,10}(不可|NG|×)|業務委託のみ|フルリモート(のみ|必須|限定)/.test(t)) return false
        if (/派遣[^\n]{0,10}(可|OK|希望|対応)|常駐[^\n]{0,10}(可|OK|希望|対応)|SES[^\n]{0,10}(可|OK)|客先常駐[^\n]{0,10}可/.test(t)) return true
        return null
      })()

      // 雇用形態・立場（商流位置＋雇用形態の2次元）
      const employmentInfo = extractEmploymentType(bodyText, attachText)
      const employmentTypeRaw = employmentInfo.employmentType
      const commercialFlowRaw = employmentInfo.commercialFlow

      // ── AI必要性チェック用: フィールドごとの情報源を記録 ──────────────────
      // 'ai'=AI提供, 'regex'=正規表現補完, 'prose'=文章スキャン補完, 'none'=取得不可
      const _fieldSources: Record<string, string> = {
        name: (analyzed.name && analyzed.name !== '不明') ? 'ai'
          : regexFields.name ? 'regex'
          : extractNameFallback([regexBodyText, attachText].join('\n')) ? 'regex_initial'
          : extractCandidateCode(subject) ? 'regex_code'
          : 'none',
        nearestStation: analyzed.nearestStation ? 'ai' : regexFields.nearestStation ? 'regex' : 'none',
        prefecture:     analyzed.prefecture     ? 'ai' : regexFields.prefecture     ? 'regex' : 'none',
        experienceYears: analyzed.experienceYears != null ? 'ai' : regexFields.experienceYears != null ? 'regex' : 'none',
        desiredRate:     analyzed.desiredRate    ? 'ai' : regexFields.desiredRate    ? 'regex' : 'none',
        availableFrom:   analyzed.availableFrom  ? 'ai' : regexFields.availableFrom  ? 'regex' : 'none',
        roles:       (analyzed.roles?.length ?? 0) > 0      ? 'ai' : proseFields.roles.length > 0      ? 'prose' : 'none',
        industries:  (analyzed.industries?.length ?? 0) > 0 ? 'ai' : proseFields.industries.length > 0 ? 'prose' : 'none',
        remoteAvailable: analyzed.remoteAvailable ? 'ai' : proseFields.workStyle ? 'prose' : 'none',
        // summary は AI専用（regex代替不可）
        summary:    analyzed.summary ? 'ai' : 'none',
        // スキルはDB照合のみ（AI不使用）
        skills:     `db:${dbSkillNames.length}`,
      }
      // AI が実際に貢献したフィールド数（summary含む）
      const aiOnlyCount = Object.values(_fieldSources).filter(v => v === 'ai').length
      const regexSavedCount = Object.values(_fieldSources).filter(v => v.startsWith('regex') || v === 'prose').length
      console.log(
        `[ai_necessity] ai=${aiOnlyCount}フィールド regex/prose=${regexSavedCount}フィールド none=${Object.values(_fieldSources).filter(v => v === 'none').length}フィールド`,
        JSON.stringify(_fieldSources),
      )

      // 送信元ドメインで既に確定している社名を先に引く。
      // 推測より優先して from_company に使い、agent_companies も上書きしない。
      const senderDomain = from ? from.split('@')[1]?.toLowerCase().trim() ?? null : null
      const { known: knownAgentCompany } = await resolveAgentCompanyName(
        supabase, senderDomain, sanitizeFromCompany(analyzed.fromCompany ?? regexFields.fromCompany),
      )

      const dbPayload = {
        data_env: inboundDataEnv,
        name: resolvedName,
        email: null as string | null,
        phone: null as string | null,
        skills,
        experience_years: toExperienceYears(resolvedExperienceYears),
        raw_profile: {
          // 疑似添付テキストは attachmentText に別途入るので本文からは落とす。
          // 落とさないと再解析のたびに同じ添付テキストが text に積み増される
          text: stripEmbeddedAttach(effectiveBody),
          summary: analyzed.summary ?? '',
          skillsByCategory: dbMatchedSkills.reduce((acc, s) => {
            if (!acc[s.category]) acc[s.category] = []
            acc[s.category].push(s.name)
            return acc
          }, {} as Record<string, string[]>),
          roles: resolvedRoles,
          // 役割スコア（先頭=主の根拠。UI・デバッグ用）
          _roleScores: Object.keys(proseFields.roleScores).length > 0 ? proseFields.roleScores : undefined,
          _roleLevels: Object.keys(proseFields.roleLevels).length > 0 ? proseFields.roleLevels : undefined,
          _roleEvidence: Object.keys(proseFields.roleEvidence).length > 0 ? proseFields.roleEvidence : undefined,
          _industryScores: Object.keys(proseFields.industryScores).length > 0 ? proseFields.industryScores : undefined,
          // 役割が取れなかった人の系統ヒント（表示・集計のみ。採点には未接続）
          roleFamilyHint: inferRoleFamilyHint(
            resolvedRoles,
            dbMatchedSkills.reduce((acc, s) => {
              if (!acc[s.category]) acc[s.category] = []
              acc[s.category].push(s.name)
              return acc
            }, {} as Record<string, string[]>),
            `${regexBodyText}\n${attachText}`,
          ),
          industries: resolvedIndustries,
          nearestStation: resolvedStation,
          prefecture: resolvedPrefecture,
          availableRegions: analyzed.availableRegions ?? null,
          currentWorkLocation: analyzed.currentWorkLocation ?? null,
          remoteAvailable: resolvedRemoteAvailable,
          wantsFullRemote: resolvedWantsFullRemote || null,
          remoteWorkStyle: remoteWorkStyleRaw,
          workStyleNote: workStyleNoteRaw,
          workStyleTag: workStyleTagRaw,
          hakenOk: hakenOkRaw,
          englishLevel: englishLevelRaw,
          employmentType: employmentTypeRaw,
          commercialFlow: commercialFlowRaw,
          from, subject,
          emailReceivedAt,
          attachmentCount: allAttachments.length,
          // 受信時点の生の添付数（抽出の成否に左右されない。2026-08-16）
          rawAttachmentCount: attachments.length,
          // 元メールに実際に含まれていた添付の総数（画像/PDFに加えExcel/Word等も含む）
          sourceAttachmentCount: allAttachments.length + officeTextContents.length + unrecognizedAttachments.length,
                // Word/Excel/PDFのいずれとも判定されず無視された添付（未対応形式）の一覧。
                // 空なら undefined にして raw_profile を肥大化させない。
                unrecognizedAttachments: unrecognizedAttachments.length > 0 ? unrecognizedAttachments : undefined,
                // メール全体で正常にパース出来た添付の全ラベル一覧（候補者ごとの割当結果とは無関係）。
                // attachmentNames は「この候補者に割り当てられたものだけ」しか残らないため、
                // 「メールに実際何個添付があり、それぞれ何というファイル名だったか」を
                // 特定の1候補者レコードからでも確認できるようにするための共通診断情報。
                allParsedAttachmentLabels: officeTextContents.length > 0 ? officeTextContents.map(t => t.label) : undefined,
          excelParseNotes: excelParseNotes.length > 0 ? excelParseNotes : undefined,
          attachmentNames: [
            ...allAttachments.map(a => a.name ?? a.mimeType),
            ...officeTextContents.map(t => t.label),
          ],
          driveLinks: googleEntries.map(t => t.label),
          // ゾーンT: 本人割当エントリの台帳＋メール全体サマリー（invariantViolationsが空でなければどこかでこけている）
          pipeline_trace: ledger.serializeTrace(gateAssigned.map(e => e.entryId)),
          availableFrom: resolvedAvailableFrom,
          desiredProject: regexFields.desiredProject,
          age: regexFields.age,
          gender: regexFields.gender,
          nationality: regexFields.nationality,
          selfPR: extractSelfPR(body, attachText) ?? null,
          agentComment: extractAgentComment(body, attachText) ?? null,
          geminiParseFallback: parseFallback,
          // Excel/Word 添付テキスト（再解析時に skillYears を再抽出できるよう保存）
          attachmentText: officeTextContents.length > 0
            ? officeTextContents.map(t => t.content).join('\n').slice(0, 5000)
            : undefined,
          // Excel スキルシートの「スキルサマリ」セル（selfPR・agentComment と並列の独自フィールド）
          skillSummary: excelSkillSummary ?? undefined,
          skillYears: (() => {
            // _totalProjectMonths / _dateSpanMonths は経験年数推定用の内部キーなので表示用 skillYears からは除外
            const displayExcel = Object.fromEntries(
              Object.entries(excelSkillYears).filter(([k]) => k !== '_totalProjectMonths' && k !== '_dateSpanMonths')
            )
            // 名前後ろ括弧のスキル年数（#79）: 「K.T（Java 5年 / Python 3年）」形式
            const nameYears = regexFields.nameSkillYears ?? {}
            // skillYears キーを skill_master 名・候補者スキルに正規化
            const normalizeKeys = (sy: Record<string, number>): Record<string, number> => {
              if (Object.keys(sy).length === 0) return sy
              // 改行区切りの複合キーを個別スキルに分離（"Mac\nAWS" → "Mac":months, "AWS":months）
              const expanded: Record<string, number> = {}
              for (const [rawKey, months] of Object.entries(sy)) {
                if (rawKey.includes('\n')) {
                  for (const sub of rawKey.split('\n')) {
                    const s = sub.trim()
                    if (s.length < 2) continue
                    if (/^\([^)]+\)$/.test(s) || /^（[^）]+）$/.test(s)) continue
                    // 分離したスキルは最大値を採用（同じプロジェクトでの重複加算を防止）
                    expanded[s] = Math.max(expanded[s] ?? 0, months)
                  }
                } else {
                  expanded[rawKey] = Math.max(expanded[rawKey] ?? 0, months)
                }
              }
              const norm: Record<string, number> = {}
              const usedSkills = new Set<string>()
              for (const [rawKey, months] of Object.entries(expanded)) {
                const rawLower = rawKey.toLowerCase().replace(/\s+/g, '')
                let matched: string | null = null
                // 1. 候補者スキル名に完全一致（大文字小文字・スペース無視）
                for (const sn of dbSkillNames) {
                  const snLower = sn.toLowerCase().replace(/\s+/g, '')
                  if (snLower === rawLower) { matched = sn; break }
                }
                // 2. 候補者スキル名に部分一致（"SQL"⊂"SQL Server" 等）
                //    短い名前（≤2文字）は誤マッチしやすいため両辺とも3文字以上を要求
                if (!matched && rawLower.length > 2) {
                  for (const sn of dbSkillNames) {
                    if (usedSkills.has(sn)) continue
                    const snLower = sn.toLowerCase().replace(/\s+/g, '')
                    if (snLower.length <= 2) continue // "C" 等の短い名前は部分一致しない
                    if (snLower.includes(rawLower) || rawLower.includes(snLower)) {
                      matched = sn; break
                    }
                  }
                }
                // 3. skill_master alias → name が候補者スキルに含まれるか確認
                if (!matched) {
                  for (const sm of masterSkills) {
                    const smLower = sm.name.toLowerCase().replace(/\s+/g, '')
                    const aliasMatch = smLower === rawLower || sm.aliases.some(a => a.toLowerCase().replace(/\s+/g, '') === rawLower)
                    if (aliasMatch && dbSkillNames.includes(sm.name)) { matched = sm.name; break }
                  }
                }
                const key = matched ?? rawKey
                if (matched) usedSkills.add(matched)
                // MAX採用（加算すると複数ソースで同一スキルが重複カウントされる）
                // 上限: 360ヶ月（30年）— それ以上はデータ異常とみなしてキャップ
                const cappedMonths = Math.min(months, 360)
                norm[key] = Math.max(norm[key] ?? 0, cappedMonths)
              }
              return norm
            }
            // 本文・添付テキストの文章パターンからスキル年数を抽出（常に実行してマージ）
            // Excel/Word/nameYears が空のキーを補完する。重複キーはExcel/Word優先（後が上書き）
            const bodyYears = extractSkillYearsFromBodyText(bodyText + '\n' + attachText)
            // 叙述型の職務経歴書（主にPDF）は年数が期間見出しにしか無く、bodyYears では拾えない。
            // Excel/Word でスキル表が取れているときは触らない（取得率95%の経路にキーを足すと
            // 既存の値が動く。ここは PDF 等で年数がまるごと空になる型だけを救う）。
            const careerYears = (Object.keys(displayExcel).length === 0 && Object.keys(wordSkillYearsForDisplay).length === 0)
              ? extractSkillYearsFromCareerBlocks(attachText, masterSkills, new Date().getFullYear() * 12 + (new Date().getMonth() + 1))
              : {}
            if (Object.keys(careerYears).length > 0) {
              console.log(`[skillYears-career] ${Object.keys(careerYears).length}件（叙述型の期間ブロックから復元）`)
            }
            // 保存直前に必ずゴミフィルタを通す（抽出経路がgrid/cells/視覚/Word/本文いずれでも、
            // 期間表記・日付・見出し語キーがここで最終的に落ちる）
            const finalizeSkillYears = (sy: Record<string, number>): Record<string, number> | undefined => {
              // 職歴の長さを超えるスキル年数はありえないので保存直前に丸める
              const f = capSkillYearsByCareer(filterSkillYears(sy), {
                experienceYears: resolvedExperienceYears,
                age: regexFields.age,
              })
              return Object.keys(f).filter(k => !k.startsWith('_')).length > 0 ? f : undefined
            }
            if (Object.keys(displayExcel).length > 0) return finalizeSkillYears(normalizeKeys({ ...bodyYears, ...nameYears, ...displayExcel }))
            if (Object.keys(wordSkillYearsForDisplay).length > 0) return finalizeSkillYears(normalizeKeys({ ...bodyYears, ...nameYears, ...wordSkillYearsForDisplay }))
            // careerYears は最下位。明示表記（bodyYears）や名簿の年数が有ればそちらを優先する
            if (Object.keys(nameYears).length > 0) return finalizeSkillYears(normalizeKeys({ ...careerYears, ...bodyYears, ...nameYears }))
            if (Object.keys(bodyYears).length > 0 || Object.keys(careerYears).length > 0) {
              return finalizeSkillYears(normalizeKeys({ ...careerYears, ...bodyYears }))
            }
            return undefined
          })(),
          // Excel スキルシートの JSON 化データ（HF Spaces 品質チェック用）
          jsonRows: attachmentParsedGrid?.source === 'excel' ? attachmentParsedGrid.rows : undefined,
        },
        duplicate_flag: false,
        created_by: 'make-inbound',
        box_url: boxUrls[0] ?? null,
        box_status: boxUrls.length > 0 ? 'pending' : null,
        resume_url: resumeUrl,
        desired_rate: resolvedDesiredRate ?? null,
        // 推測した社名より、**そのドメインで既に確定している社名**を優先する。
        // 推測は署名が末尾2000字に入ったかどうかで揺れるため（resolveAgentCompanyName 参照）
        from_company: knownAgentCompany
          ?? sanitizeFromCompany(analyzed.fromCompany ?? regexFields.fromCompany),
      }

      // ── INSERT前の重複チェック（同一人物なら UPDATE して INSERT をスキップ）──
      // 従来: INSERT後にフラグを立てる → 古いレコードが7日でアーカイブされると誰も残らない問題
      // 新方式: INSERT前にチェック → 同一人物なら既存レコードを最新情報で更新 + created_at をリセット
      let existingCandidateId: string | null = null
      // 再解析時: target_candidate_id が指定されていれば、そのIDに強制 UPDATE（デdup スコアに依存しない）
      if (targetCandidateId) {
        existingCandidateId = targetCandidateId
        console.log(`[reanalyze] target_candidate_id 強制 UPDATE: ${targetCandidateId}`)
      }
      if (!existingCandidateId && resolvedName && resolvedName !== '不明') {
        // ステップ①: 同エージェント（同一 from）優先チェック
        // 　件名一致 → 同一メール確定。件名違い → 駅・都道府県・年齢・経験年数の2つ以上一致で同一人物
        // raw_profile 全体（1件20〜60KB）は取らず、判定に使うキーだけJSON射影で取る（egress削減）
        const { data: sameAgentSingle } = await supabase
          .from('candidates')
          .select('id, experience_years, subject:raw_profile->>subject, nearestStation:raw_profile->>nearestStation, prefecture:raw_profile->>prefecture, age:raw_profile->age')
          .eq('data_env', inboundDataEnv)
          .eq('name', resolvedName)
          .eq('duplicate_flag', false)
          .is('merged_into', null)
          .eq('raw_profile->>from', from)
          .gte('created_at', new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString())
          .limit(5)
        // 判定は名簿ブロック側と**同じ関数**を使う（2つ書くと必ず片方だけ直して食い違う）
        const hit = pickSamePersonRow((sameAgentSingle ?? []) as SamePersonRow[], {
          subject,
          station: resolvedStation ?? null,
          prefecture: resolvedPrefecture ?? null,
          age: regexFields.age ?? null,
          experienceYears: toExperienceYears(resolvedExperienceYears),
        }, { mode: 'attrs' })
        if (hit) existingCandidateId = String(hit.id)
      }
      // 別会社から来た同一人物への参照（統合はしない・2026-08-20）
      let sameAsOtherAgency: Record<string, unknown> | null = null
      // ステップ②: 別エージェント含む全候補でJaccard類似度チェック
      //
      // ⚠ 2026-08-20: 入口が `.eq('name', ...)` の**完全一致**だったため、
      // 別会社が同じ人を違う表記で送ってくるケースを取り逃していた
      // （実例: `H,I` と `H.I`、`FR` と `F.R`）。
      // 実測では氏名＋年齢＋駅が一致し会社だけ違うペアが83組・スキル一致度は平均0.68。
      // 正規化名で引く RPC（find_same_person_candidates）に差し替える。
      if (existingCandidateId === null && resolvedName && resolvedName !== '不明') {
        const { data: similar } = await supabase.rpc('find_same_person_candidates', {
          p_name: resolvedName,
          p_data_env: inboundDataEnv,
          // 最寄駅一致の行を先頭に並べてもらう。同名が40件を超えても本人を取り逃さない
          // （prod実測 90日: 同名10件超の氏名が52種・最大35件）
          p_station: resolvedStation ?? null,
        })
        {
          // 判定は名簿ブロック側と同じ `pickSamePersonRow`（jaccard）。
          // RPC はスネークケース（nearest_station）で返すが、関数側で両方を受ける
          const s = pickSamePersonRow((similar ?? []) as SamePersonRow[], {
            station: resolvedStation ?? null,
            prefecture: resolvedPrefecture ?? null,
            experienceYears: toExperienceYears(resolvedExperienceYears),
            skills,
          }, { mode: 'jaccard' }) as any
          if (s) {
            const mySkillSet = new Set(skills.map((sk: string) => sk.toLowerCase()))
            const theirSkills = new Set(((s.skills as string[]) || []).map((sk: string) => sk.toLowerCase()))
            const intersection = [...mySkillSet].filter(sk => theirSkills.has(sk)).length
            const union = new Set([...mySkillSet, ...theirSkills]).size
            {
              // 「別会社かどうか」は送信アドレスだけでは決まらない。同じ会社でも営業担当が
              // 変われば mail_from は変わる（実害: 株式会社Flexibility の担当違いで
              // 同社の同一人物に「別の紹介会社から来た同一人材」バッジが出た・2026-08-21）。
              // 会社名が一致するなら同一エージェント扱いにして1レコードへ統合する。
              // 法人格の有無・全角半角も揃える。空白と小文字化だけでは
              // 「株式会社JapanTechnology」と「JapanTechnology」が別会社になり、
              // 同社の二重登録に「別の紹介会社」バッジが出ていた
              // （src/lib/companyName.ts の normalizeCompany と同じ規則・2026-09-05）
              const myCompany = normalizeAgentCompany(sanitizeFromCompany(analyzed.fromCompany ?? regexFields.fromCompany))
              const theirCompany = normalizeAgentCompany(s.from_company)
              const sameAgent = (s.mail_from ?? null) === from
                || (myCompany !== '' && myCompany === theirCompany)
              if (sameAgent) {
                // 同じ会社から同じ人が再送された → 従来どおり1レコードに統合する
                existingCandidateId = s.id
                console.log(`[dedup] 同一人物と判断 → UPDATE: ${resolvedName} jaccard=${(intersection / union).toFixed(2)} id=${s.id}`)
              } else {
                // ⚠ **別会社から来た同じ人は統合しない**（2026-08-20 ユーザー判断「別で見れる方がいい」）。
                // 同じ人でも会社によって単価が違う（実測: 80万 と 85万）。統合＝UPDATE なので
                // 片方が消え、営業が比較できなくなる。別レコードのまま残し、相手への参照だけ持つ。
                //
                // duplicate_flag は使わない。true にすると fetch_candidates_for_project が
                // `duplicate_flag = false` で絞っているため**マッチングの候補から完全に外れる**。
                sameAsOtherAgency = {
                  candidateId: s.id,
                  company: s.from_company ?? null,
                  mailFrom: s.mail_from ?? null,
                  desiredRate: s.desired_rate ?? null,
                  subject: s.subject ?? null,
                  jaccard: Number((intersection / union).toFixed(2)),
                  at: new Date().toISOString(),
                }
                console.log(`[dedup] 別会社の同一人物 → 統合せず参照を記録: ${resolvedName} jaccard=${(intersection / union).toFixed(2)} 相手=${s.from_company ?? s.mail_from}`)
              }
            }
          }
        }
      }

      let savedCandidateId: string
      if (existingCandidateId) {
        // 既存レコードを最新情報で UPDATE（created_at をリセットして7日カウントを延長）
        const updatePayload: Record<string, unknown> = {
          skills,
          experience_years: toExperienceYears(resolvedExperienceYears),
          raw_profile: dbPayload.raw_profile,
          desired_rate: resolvedDesiredRate ?? null,
          created_at: new Date().toISOString(),
        }
        if (resumeUrl) updatePayload.resume_url = resumeUrl
        if (dbPayload.from_company) updatePayload.from_company = dbPayload.from_company
        // Box の共有リンク。**同じリンクなら状態を戻さない。**
        //
        // 以前は再登録のたびに無条件で 'pending' に戻していた。同じ人材が毎日
        // 再送されてくるため、404 で恒久的に失敗した共有リンクを**毎日引き直して**いた
        // （2026-09-12 実測: AT / TM / FS が9/05〜9/12 に毎日404）。
        // リンクが変わったときだけ「新しい紙が来た」とみなして取り直す。
        if (boxUrls.length > 0) {
          updatePayload.box_url = boxUrls[0]
          const { data: prev } = await supabase
            .from('candidates')
            .select('box_url, box_status')
            .eq('id', existingCandidateId)
            .maybeSingle()
          const urlChanged = (prev?.box_url ?? null) !== boxUrls[0]
          if (urlChanged) {
            // 新しいリンク＝別の紙。試行回数と理由をまっさらにしてやり直す
            updatePayload.box_status = 'pending'
            updatePayload.box_attempts = 0
            updatePayload.box_error = null
            updatePayload.box_tried_at = null
          } else if (prev?.box_status !== 'failed' && prev?.box_status !== 'enriched') {
            // 同じリンクで、まだ決着していないものだけ再開させる
            updatePayload.box_status = 'pending'
          }
        }
        // ⚠ 保存する直前に payload 全体を歩く。項目を列挙して落とす形にしないこと
        //    （raw_profile は項目が増え続けるので、列挙は必ず置いていかれる）
        const { error: updateError } = await supabase
          .from('candidates')
          .update(sanitizeDeepForPgJson(updatePayload))
          .eq('id', existingCandidateId)
          .eq('data_env', inboundDataEnv)
        if (updateError) throw new Error(`候補者更新エラー: ${updateError.message}`)
        savedCandidateId = existingCandidateId
      } else {
        // 新規 INSERT
        // 別会社から来た同一人物なら、統合せず参照だけ持たせる（2026-08-20）。
        // これで「同じ人がA社80万・B社85万」を両方見比べられる。
        const insertPayload = sameAsOtherAgency
          ? {
            ...dbPayload,
            raw_profile: {
              ...(dbPayload.raw_profile as Record<string, unknown>),
              sameAsOtherAgency,
            },
          }
          : dbPayload
        const { data, error } = await supabase.from('candidates')
          // ⚠ 保存する直前に payload 全体を歩く（上の UPDATE と同じ理由）
          .insert(sanitizeDeepForPgJson(insertPayload)).select('id').single()
        if (error) throw new Error(`候補者保存エラー: ${error.message}`)
        savedCandidateId = data.id

        // 相手側にも逆向きの参照を書く（どちらの画面から見ても気づけるようにする）。
        // 失敗しても取り込みは止めない
        if (sameAsOtherAgency) {
          try {
            const otherId = sameAsOtherAgency.candidateId as string
            const { data: other } = await supabase
              .from('candidates')
              .select('raw_profile')
              .eq('id', otherId)
              .maybeSingle()
            if (other?.raw_profile) {
              const rp = { ...(other.raw_profile as Record<string, unknown>) }
              rp.sameAsOtherAgency = {
                candidateId: savedCandidateId,
                company: dbPayload.from_company ?? null,
                mailFrom: from,
                desiredRate: resolvedDesiredRate ?? null,
                subject,
                jaccard: sameAsOtherAgency.jaccard,
                at: new Date().toISOString(),
              }
              await supabase.from('candidates').update({ raw_profile: rp }).eq('id', otherId)
            }
          } catch (e) {
            console.warn('[dedup] 相手側への参照書き込みに失敗:', String(e).slice(0, 150))
          }
        }
      }

      // candidate_skills に一括INSERT（DB照合結果のカテゴリを使用）
      const skillsPayload: { candidate_id: string; category: string; skill: string }[] = []
      for (const matched of dbMatchedSkills) {
        if (matched.name && matched.name.trim()) {
          skillsPayload.push({ candidate_id: savedCandidateId, category: matched.category, skill: matched.name.trim() })
        }
      }
      if (skillsPayload.length > 0) {
        await supabase.from('candidate_skills').delete().eq('candidate_id', savedCandidateId)
        const { error: skillsError } = await supabase.from('candidate_skills').insert(skillsPayload)
        if (skillsError) console.error('[candidate_skills INSERT error]', skillsError)
        else { /* スキル登録完了 */ }
      }

      // skill_master の match_count をインクリメント（fire and forget）
      if (dbSkillNames.length > 0) {
        const matchedIds = masterSkills
          .filter(s => dbSkillNames.includes(s.name))
          .map(s => s.id)
        if (matchedIds.length > 0) {
          supabase.rpc('increment_skill_match_counts', { skill_ids: matchedIds })
            .then(() => {})
            .catch(() => {}) // エラーはメイン処理に影響させない
        }
      }

      const { error: logError } = await supabase.from('ai_logs').insert({
        type: 'candidate',
        model: 'no-ai',
        from_address: from,
        subject,
        ai_result: { ...analyzed, _field_sources: _fieldSources },
        prompt_length: 0,
        status: 'success',
        duration_ms: durationMs,
        linked_id: savedCandidateId,
        raw_body: decodeHtmlEntities(body).slice(0, 3000),
      })
      if (logError) console.error('[ai_logs INSERT error]', logError)

      // Box URLがあればスプレッドシートに書き込む（失敗してもメイン処理は継続）
      if (boxUrls.length > 0) {
        await appendToBoxSpreadsheet(boxUrls)
      }

      // agent_companies に会社名・ドメイン・許可番号を upsert（fire and forget）
      {
        const emailDomain = senderDomain
        const companyName = sanitizeFromCompany(analyzed.fromCompany ?? regexFields.fromCompany)
        const { haken, shokai } = extractLicenseNumbers(body)
        if (shouldRegisterAgentCompany(emailDomain, companyName ?? knownAgentCompany, haken ?? shokai)) {
          const licenseStatus = haken && shokai ? 'both' : haken ? 'haken' : shokai ? 'shokai' : undefined
          const upsertPayload: Record<string, unknown> = {
            domain: emailDomain,
            // ⚠ 既に妥当な社名があるドメインでは **company_name を送らない**。
            //    送ると upsert が推測で上書きし、正しい名前が壊れる
            //    （extrapeach.jp が「Peach株式会社」→「即戦力AIコンサル/PM」になった）
            company_name: knownAgentCompany ? undefined : (companyName ?? undefined),
            source: 'email',
          }
          if (haken) { upsertPayload.haken_number = haken; upsertPayload.verified_at = new Date().toISOString(); upsertPayload.verified_by = 'email' }
          if (shokai) { upsertPayload.shokai_number = shokai; upsertPayload.verified_at = new Date().toISOString(); upsertPayload.verified_by = 'email' }
          if (licenseStatus) upsertPayload.license_status = licenseStatus
          supabase.from('agent_companies').upsert(upsertPayload, { onConflict: 'domain', ignoreDuplicates: false }).then(() => {}).catch(() => {})
        }
      }

      console.log(`[inbound] 人材登録完了: ${resolvedName} id=${savedCandidateId}`)
      await markEmailProcessed(supabase, dedupConfigKey)
      return new Response(
        JSON.stringify({
          ok: true,
          type: 'candidate',
          id: savedCandidateId,
          name: resolvedName,
          geminiParseFallback: parseFallback,
          boxUrls: boxUrls.length > 0 ? boxUrls : undefined,
        }),
        {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        },
      )
    }

    // ── 案件メール ────────────────────────────────────────────
    if (type === 'project') {
      // app_config の inbound_project_enabled が 'true' でない場合はスキップ（デフォルト: 無効）
      const { data: projectEnabledRow } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'inbound_project_enabled')
        .maybeSingle()
      if (projectEnabledRow?.value !== 'true' && !forceProcess) {
        return await respondSkipped('PROJECT_INBOUND_DISABLED',
          { rid: traceRid, type, from, subject, attachments })
      }
      tracePhase = 'project_regex_extract'
      const durationMs = 0

      // ── 人材解析と同様の前処理を適用 ──────────────────────────────────
      // 1. HTMLエンティティデコード（&#31292; → 稼 等、HTML形式メール対策）
      const bodyDecoded = decodeHtmlEntities(body)
      // 2. URL除去（https://.../cc.php 等がPHP/HTTPSに誤マッチするのを防止）
      const bodyNoUrl = stripUrlsForSkillMatching(bodyDecoded)
      // 3. 送信者署名除去（━━━/─── 等の区切り線以降を除去して住所・電話番号の誤マッチを防止）
      const bodyClean = stripSenderSignature(bodyNoUrl)

      const allProjectText = [subject, bodyClean].join('\n')

      // ── セパレータ検出（1メール内では同一文字が使われる傾向） ────────────
      // 最も多く出現するセパレータ文字を先頭で検出し、以降の処理で使い回す
      const SEP_CHARS: Array<[RegExp, string]> = [
        [/[＝=]{4,}/g, '[＝=]{4,}'],
        [/━{4,}/g, '━{4,}'],
        [/─{4,}/g, '─{4,}'],
        [/\*{4,}/g, '\\*{4,}'],
        [/={4,}/g, '={4,}'],
        [/-{4,}/g, '-{4,}'],
      ]
      let dominantSepPat = '[＝=━─*-]{4,}'
      let maxSepCount = 0
      for (const [cRe, pat] of SEP_CHARS) {
        const cnt = (bodyClean.match(cRe) ?? []).length
        if (cnt > maxSepCount) { maxSepCount = cnt; dominantSepPat = pat }
      }
      const SEP_LINE_RE = new RegExp(`^[ \\t\\u3000]*(${dominantSepPat})[ \\t\\u3000]*$`, 'm')

      // ── extractFieldTwoPhase で全フィールドを統一抽出 ──────────────────
      // 候補者解析と同じ関数を使うことで【X　Y】形式・X：形式・次行形式すべてに対応

      // 勤務地: 駅名のみの場合は inferPrefectureFromStation で都道府県を補完
      const workLocationRaw = extractFieldTwoPhase(
        ['場所', '場　所', '勤務地', '作業場所', '就業場所', '常駐先', '勤務先'],
        allProjectText, attachText,
        v => v.length >= 2,
        30,
      ) ?? PREFECTURES.find(p => allProjectText.includes(p)) ?? null
      let workLocation: string | null = workLocationRaw
      if (workLocationRaw && !PREFECTURES.some(p => workLocationRaw.includes(p))) {
        const pref = inferPrefectureFromStation(workLocationRaw)
          ?? await lookupStationPrefectureFromDb(workLocationRaw)
        if (pref) workLocation = `${pref} ${workLocationRaw}`
        else console.log('[station_unmapped]', workLocationRaw)
      }

      // リモート（条件分岐のためキーワード判定を維持）
      let remotePolicy: string | null = null
      const remotePolicyRaw = extractFieldTwoPhase(
        ['リモート', 'テレワーク', 'リモートワーク', '在宅', '出社'],
        allProjectText, attachText, undefined, 30,
      )
      if (remotePolicyRaw) remotePolicy = remotePolicyRaw
      else if (/フルリモート|完全リモート|100[%％]リモート/.test(allProjectText)) remotePolicy = 'フルリモート'
      else if (/リモート可|テレワーク可|在宅可/.test(allProjectText)) remotePolicy = 'リモート可'
      else if (/週[1-5１-５]日.*(?:リモート|在宅)|(?:リモート|在宅).*週[1-5１-５]日/.test(allProjectText)) remotePolicy = allProjectText.match(/週[1-5１-５]日.*(?:リモート|在宅)|(?:リモート|在宅).*週[1-5１-５]日/)?.[0] ?? 'リモート一部可'
      else if (/常駐|フル出社|出社必須/.test(allProjectText)) remotePolicy = '常駐'

      // 契約形態
      const contractRaw = extractFieldTwoPhase(
        ['契約形態', '契約', '就業形態', '雇用形態', '契約種別'],
        allProjectText, attachText, undefined, 30,
      )
      let contractType: string | null = contractRaw ?? null
      if (!contractType) {
        if (/業務委託/.test(allProjectText)) contractType = '業務委託'
        else if (/準委任/.test(allProjectText)) contractType = '準委任'
        else if (/派遣/.test(allProjectText)) contractType = '派遣'
        else if (/請負/.test(allProjectText)) contractType = '請負'
      }

      // クライアント（今まで null 固定だったが extractFieldTwoPhase で取得を試みる）
      const client = extractFieldTwoPhase(
        ['クライアント', 'エンド', 'クライアント名', '発注元', '顧客', 'エンドユーザー', '顧客名'],
        allProjectText, attachText,
        v => v.length >= 2 && !/^[0-9]+$/.test(v),
        50,
      ) ?? null

      // 募集人数
      const headcountRaw = extractFieldTwoPhase(
        ['募集人数', '人数', '募集数', '採用人数', '募集'],
        allProjectText, attachText,
        v => /\d/.test(v),
        10,
      )
      const headcount = headcountRaw
        ? (parseInt(headcountRaw.match(/\d+/)?.[0] ?? '', 10) || null)
        : null

      // 予算: extractFieldTwoPhase で生文字列を取得してからパース
      const budgetRaw = extractFieldTwoPhase(
        ['単価', '単　価', '報酬', '月額', '予算', '報酬単価', '金額', '金　額'],
        allProjectText, attachText, undefined, 50,
      )
      let budgetMin: number | null = null
      let budgetMax: number | null = null
      const parseBudget = (raw: string) => {
        const rangeM = raw.match(/(\d{2,3})\s*[〜~～]\s*(\d{2,3})\s*万/)
        if (rangeM) { budgetMin = parseInt(rangeM[1], 10); budgetMax = parseInt(rangeM[2], 10); return }
        const singleM = raw.match(/(\d{2,3})\s*万/)
        if (singleM) { const v = parseInt(singleM[1], 10); if (v >= 20 && v <= 300) budgetMax = v }
      }
      if (budgetRaw) {
        parseBudget(budgetRaw)
      } else {
        // フォールバック: 全文から数値パターンで探す
        const fallbackRaw = allProjectText.match(/(\d{2,3})\s*[〜~～]\s*(\d{2,3})\s*万/)
          ?? allProjectText.match(/(\d{2,3})\s*万(?:円)?(?:\/月|程度|以内|まで|〜|~|）|$|\s)/)
        if (fallbackRaw) parseBudget(fallbackRaw[0])
      }

      // 開始時期・終了日: extractFieldTwoPhase で生文字列を取得してからパース
      const timingRaw = extractFieldTwoPhase(
        ['時期', '時　期', '開始時期', '参画時期', '稼働時期', '開始', '参画開始', 'スタート'],
        allProjectText, attachText, undefined, 50,
      )
      let startDate: string | null = null
      let endDate: string | null = null
      if (timingRaw) {
        const rawNorm = timingRaw.trim().replace(/[　\s]+/g, '')
        // 「7月～2027年2月」→ startDate=7月, endDate=2027-02
        const rangeM3 = rawNorm.match(/(\d{1,2})月[〜~～※]?[^\d]*(\d{4})[年\/](\d{1,2})/)
        if (rangeM3) {
          const mo = parseInt(rangeM3[1], 10)
          const now = new Date()
          const yr = mo < now.getMonth() + 1 ? now.getFullYear() + 1 : now.getFullYear()
          startDate = `${yr}-${String(mo).padStart(2, '0')}-01`
          endDate = `${rangeM3[2]}-${rangeM3[3].padStart(2, '0')}-01`
        } else {
          const yearMonthM = rawNorm.match(/(\d{4})[年\/\-](\d{1,2})月?/)
          if (yearMonthM) {
            startDate = `${yearMonthM[1]}-${yearMonthM[2].padStart(2, '0')}-01`
          } else {
            const moM = rawNorm.match(/(\d{1,2})月/)
            if (moM) {
              const mo = parseInt(moM[1], 10)
              const now = new Date()
              const yr = mo < now.getMonth() + 1 ? now.getFullYear() + 1 : now.getFullYear()
              startDate = `${yr}-${String(mo).padStart(2, '0')}-01`
            } else if (/即日|即時|ASAP/i.test(rawNorm)) {
              const d2 = new Date()
              startDate = `${d2.getFullYear()}-${String(d2.getMonth()+1).padStart(2,'0')}-01`
            }
          }
        }
      }

      // タイトル（件名から【】を除去して整形。手入力等の汎用件名の場合は本文から抽出）
      let cleanTitle = subject.replace(/【[^】]*】/g, '').replace(/^[★☆●◆◇■□▼▲※・\s]+/, '').trim() || subject
      const GENERIC_SUBJECTS = ['手入力登録', '無題', 'no subject', 'test', 'テスト', '']
      if (GENERIC_SUBJECTS.some(s => cleanTitle.toLowerCase() === s.toLowerCase())) {
        // 検出済みセパレータを使ってタイトルを抽出
        const bodyLines = bodyClean.split(/\r?\n/)
        outer: for (let i = 0; i < bodyLines.length - 1; i++) {
          if (SEP_LINE_RE.test(bodyLines[i])) {
            for (let j = i + 1; j < Math.min(i + 6, bodyLines.length); j++) {
              // 【xxx】 を完全に除去してからタイトル候補を取得
              const cand = bodyLines[j]
                .replace(/【[^】]*】/g, '')
                .replace(/^[★☆●◆◇■□▼▲※・\s]+/, '')
                .replace(/[）\s]+$/, '')
                .trim()
              if (cand.length >= 5 && !SEP_LINE_RE.test(cand) && !/^[（(【]/.test(cand)) {
                cleanTitle = cand.slice(0, 80)
                break outer
              }
            }
          }
        }
        // 区切り線が見つからない場合は本文の最初の非空行をタイトルとして使用
        if (GENERIC_SUBJECTS.some(s => cleanTitle.toLowerCase() === s.toLowerCase())) {
          const firstMeaningfulLine = bodyLines.find(l => {
            const t = l.replace(/【[^】]*】/g, '').replace(/^[★☆●◆◇■□▼▲※・\s]+/, '').trim()
            return t.length >= 5 && !SEP_LINE_RE.test(t)
          })
          if (firstMeaningfulLine) {
            cleanTitle = firstMeaningfulLine
              .replace(/【[^】]*】/g, '')
              .replace(/^[★☆●◆◇■□▼▲※・\s]+/, '')
              .replace(/[）\s]+$/, '')
              .trim()
              .slice(0, 80)
          }
        }
      }

      // ── 案件スキル: 【スキル】セクション内に絞り込み + 工程語除外 ─────────
      // 「基本設計～テストの経験」等の工程記述からスキルが誤マッチするのを防ぐ
      // 【スキル】セクション限定で照合するため、工程名の除外は最小限にする
      // テスト/基本設計/保守開発 等はスキルとして有効なので除外しない
      const PROJECT_PROCESS_NOISE = new Set([
        'システム開発', '機能追加', '改修',
      ])
      let projectRequiredSkills = dbSkillNames.filter(s => !PROJECT_PROCESS_NOISE.has(s))
      let projectNiceToHaveSkills: string[] = []

      // \s は全角スペース(\u3000)にマッチしないため [ \t\u3000]* を使う
      const WS = '[ \\t\\u3000]*'  // 行頭の空白（半角スペース・タブ・全角スペース）
      const NEXT_HEADER_RE = new RegExp(`\\n${WS}【[^】]{1,20}】`)
      // 【スキル】セクション: 次の【...】ヘッダーまで
      const skillSectionM2 = (() => {
        const start = allProjectText.search(/【スキル[^】]*】/)
        if (start < 0) return null
        const afterStart = allProjectText.slice(start)
        const rest = afterStart.slice(afterStart.indexOf('】') + 1)
        const end = rest.search(NEXT_HEADER_RE)
        return { text: end >= 0 ? rest.slice(0, end) : rest }
      })()
      // スキル名 → エイリアスのマップ（aliases チェック用。"Visual Basic .NET" → VB.NET 対応）
      const skillAliasMap = new Map(masterSkills.map(s => [s.name, s.aliases]))
      // スペースなし比較 + エイリアス比較も追加（"Spring Boot" vs "Springboot" / "VB.NET" vs "Visual Basic .NET" 等の表記ゆれ対応）
      const matchesText = (s: string, text: string) => {
        const sl = s.toLowerCase()
        const tl = text.toLowerCase()
        if (tl.includes(sl) || tl.includes(sl.replace(/\s+/g, ''))) return true
        const aliases = skillAliasMap.get(s) ?? []
        return aliases.some(a => a && (tl.includes(a.toLowerCase()) || tl.includes(a.toLowerCase().replace(/\s+/g, ''))))
      }
      const skillFiltered = dbSkillNames.filter(s => !PROJECT_PROCESS_NOISE.has(s))

      /**
       * 共通ヘルパー: niceText から nice-to-have を決定し、
       * required = 本文全体スキル - (nice-to-have で本文required部に出てこないもの)
       * → タイトル・description にあるスキルも required に残る
       */
      const applySkillSections = (niceText: string) => {
        const niceSkills = niceText
          ? skillFiltered.filter(s => matchesText(s, niceText))
          : []
        // niceText にしか出てこないスキルだけ nice-to-have に移動
        // （本文の他の場所にも出てくるなら required に残す）
        const bodyExclNice = niceText ? allProjectText.replace(niceText, '') : allProjectText
        projectNiceToHaveSkills = niceSkills.filter(s => !matchesText(s, bodyExclNice))
        projectRequiredSkills = skillFiltered.filter(s => !projectNiceToHaveSkills.includes(s))
      }

      if (skillSectionM2) {
        const skillText = skillSectionM2.text
        const niceIdx = skillText.search(/[＜<]尚可[＞>]|尚可[：:]/)
        const niceText = niceIdx >= 0 ? skillText.slice(niceIdx) : ''
        applySkillSections(niceText)
      } else {
        // フォールバック: 「スキル：<スキル・条件>」形式（角括弧デリミタ）
        // 例: スキル：<スキル・条件> ～ <人物面> ～ <尚可> 形式のメール
        const angleSkillM = allProjectText.match(
          /(?:スキル[ \t\u3000]*[：:]\s*)?[＜<]スキル[・．]?条件[＞>]([\s\S]*)/
        )
        if (angleSkillM) {
          const sectionText = angleSkillM[1]
          const niceIdx = sectionText.search(/[＜<]尚可[＞>]|尚可[：:]/)
          const niceText = niceIdx >= 0 ? sectionText.slice(niceIdx) : ''
          applySkillSections(niceText)
        }
      }

      // ── description: 優先順で抽出 ─────────────────────────────────────
      let projectDescription = ''
      // 1. 【案件背景・概要】等のセクション
      const descSectionM = bodyClean.match(/【(?:案件背景[・．]?概要?|案件概要|概要|背景|プロジェクト概要)】[ \t\u3000]*\n?([\s\S]{10,400})/)
      if (descSectionM) {
        projectDescription = descSectionM[1].split(NEXT_HEADER_RE)[0].trim().slice(0, 300)
      }
      // 2. 【内　容】/【内容】セクション（日本語標準案件フォーマット）
      if (!projectDescription) {
        const contentStart = bodyClean.search(/【内[ \t\u3000]?容[ \t\u3000]?】/)
        if (contentStart >= 0) {
          const afterMarker = bodyClean.slice(contentStart)
          const markerEnd = afterMarker.indexOf('】') + 1
          const contentRest = afterMarker.slice(markerEnd)
          const nextHeader = contentRest.search(NEXT_HEADER_RE)
          const raw = nextHeader >= 0 ? contentRest.slice(0, nextHeader) : contentRest
          projectDescription = raw
            .replace(/[＜<][^＞>]+[＞>]/g, '')   // ＜体制＞等のサブ見出しを除去
            .replace(/^[ \t\u3000]+/gm, '')
            .trim()
            .slice(0, 300)
        }
      }
      // 2b. 内　容：（コロン形式）フォールバック — 「内　容：本文...」が複数行にわたる場合
      // 次のラベル行（2文字以上 + ：）が来るまで継続して取得
      if (!projectDescription) {
        const colonM = bodyClean.match(/(?:^|\n)内[ \t\u3000]?容[ \t\u3000]?[：:]([\s\S]*?)(?=\n[^\s\u3000].{1,15}[：:]|\n[【＜<]|$)/)
        if (colonM && colonM[1].trim().length >= 10) {
          projectDescription = colonM[1]
            .replace(/^[ \t\u3000]+/gm, '')
            .trim()
            .slice(0, 300)
        }
      }
      // 3. 【備　考】セクション: 【内容】があっても常に追記（マッチング有用情報を落とさない）
      const extractBiko = (): string => {
        const bikoStart = bodyClean.search(/【備[ \t\u3000]?考[ \t\u3000]?】/)
        if (bikoStart >= 0) {
          const afterBiko = bodyClean.slice(bikoStart)
          const markerEnd = afterBiko.indexOf('】') + 1
          const bikoRest = afterBiko.slice(markerEnd)
          const nextH = bikoRest.search(NEXT_HEADER_RE)
          return (nextH >= 0 ? bikoRest.slice(0, nextH) : bikoRest)
            .replace(/^[ \t\u3000]+/gm, '').trim().slice(0, 200)
        }
        const bikoMatch = bodyClean.match(/(?:備[ \t\u3000]?考|プロジェクト概要|案件概要)[：:]\s*([^\n]{10,200})/)
        return bikoMatch ? bikoMatch[1].trim() : ''
      }
      const bikoText = extractBiko()
      if (!projectDescription) {
        projectDescription = bikoText
      } else if (bikoText) {
        projectDescription = `${projectDescription}\n\n【備考】${bikoText}`.slice(0, 500)
      }
      // 4. 区切り線あり・スキルセクション除去後の先頭段落
      if (!projectDescription && /[＝=━─*]{4,}/.test(bodyClean)) {
        const bodyNoSkill = bodyClean.replace(new RegExp(`【スキル[^】]*】[\\s\\S]+?(?=${NEXT_HEADER_RE.source})`, 'm'), '')
        const bodyStripped = bodyNoSkill.replace(/^[＝=━─*]{4,}.*\n?/gm, '').trim()
        const noTitleBody = cleanTitle && bodyStripped.startsWith(cleanTitle.slice(0, 10))
          ? bodyStripped.slice(cleanTitle.length).replace(/^[\s\n]+/, '')
          : bodyStripped
        const candidate = noTitleBody.split(/\n{2,}/)[0].trim().slice(0, 300)
        if (candidate.length >= 20) projectDescription = candidate
      }
      // 区切り線なし・内容セクションなしの場合は空（元メール本文アコーディオンで確認可能）

      // ── 文章スキャン: 業界・役割を本文から補完（人材解析と同じ extractFromProse を流用）
      const proseResult = extractFromProse(bodyClean, attachText)
      const resolvedIndustry = proseResult.industries.length > 0
        ? proseResult.industries.join('・')
        : null
      // roleSummary: PROSE_ROLES から案件に馴染む役割（PL/PM/SE等）のみ採用
      const PROJECT_ROLE_LABELS = new Set(['PM・PMO', 'PL・テックリード', 'SE・設計', 'PG・実装', 'インフラ・SRE', 'データエンジニア', 'スクラムマスター'])
      const resolvedRoleSummary = proseResult.roles.filter(r => PROJECT_ROLE_LABELS.has(r)).join('・') || null

      // ── スキル別の必要経験年数（例: VB.NET 5年/2年, C#.NET 5年） ──────────
      const requiredSkillYears = extractRequiredSkillYears(
        allProjectText,
        projectRequiredSkills,
        masterSkills,
      )
      const result = {
        title: cleanTitle,
        client,
        description: projectDescription,
        requiredSkills: projectRequiredSkills,
        niceToHaveSkills: projectNiceToHaveSkills,
        requiredSkillYears,
        budgetMin,
        budgetMax,
        startDate,
        endDate,
        workLocation,
        remotePolicy,
        contractType,
        headcount,
        workload: null,
        settlementMin: null,
        settlementMax: null,
        roleSummary: resolvedRoleSummary,
        industry: resolvedIndustry,
      }
      tracePhase = 'project_regex_done'

      const projectObjects = normalizeToProjectObjects(result)
      if (projectObjects.length === 0) {
        throw new Error('案件解析結果が空、または形式が不正です（オブジェクトまたは配列を期待）')
      }

      const sharedRawMeta = {
        text: decodeHtmlEntities(body).slice(0, 10000),
        from,
        subject,
        emailReceivedAt,
        attachmentCount: allAttachments.length,
        // 受信時点の生の添付数（抽出の成否に左右されない。2026-08-16）
        rawAttachmentCount: attachments.length,
        // 元メールに実際に含まれていた添付の総数（画像/PDFに加えExcel/Word等も含む）
        sourceAttachmentCount: allAttachments.length + officeTextContents.length + unrecognizedAttachments.length,
                // Word/Excel/PDFのいずれとも判定されず無視された添付（未対応形式）の一覧。
                // 空なら undefined にして raw_profile を肥大化させない。
                unrecognizedAttachments: unrecognizedAttachments.length > 0 ? unrecognizedAttachments : undefined,
                // メール全体で正常にパース出来た添付の全ラベル一覧（候補者ごとの割当結果とは無関係）。
                // attachmentNames は「この候補者に割り当てられたものだけ」しか残らないため、
                // 「メールに実際何個添付があり、それぞれ何というファイル名だったか」を
                // 特定の1候補者レコードからでも確認できるようにするための共通診断情報。
                allParsedAttachmentLabels: officeTextContents.length > 0 ? officeTextContents.map(t => t.label) : undefined,
        excelParseNotes: excelParseNotes.length > 0 ? excelParseNotes : undefined,
        attachmentNames: [
          ...allAttachments.map((a) => a.name ?? a.mimeType),
          ...officeTextContents.map((t) => t.label),
        ],
        driveLinks: googleEntries.map((t) => t.label),
        batchSize: projectObjects.length,
      }

      // 案件ごとにマッチング用の正規化値を解決する。
      // work_location / 本文は表示用の生文字列のまま残し、採点にはこちらを使う
      const projectMatchFields = await Promise.all(projectObjects.map(async (raw) => {
        const ownText = [
          typeof raw.title === 'string' ? raw.title : '',
          typeof raw.description === 'string' ? raw.description : '',
        ].join('\n')
        // 複数案件メールでは他案件の記述を巻き込まないよう自案件のテキストだけを見る
        const scopedText = projectObjects.length > 1 ? ownText : [ownText, allProjectText].join('\n')
        const workPrefecture = await resolveProjectPrefecture(strOrNull(raw.workLocation), scopedText)
        const requiredExperienceYears = extractRequiredExperienceYears(scopedText)
        return { workPrefecture, requiredExperienceYears }
      }))
      console.log(`[project_match_fields] ${projectMatchFields.map((f, i) => `#${i} 県=${f.workPrefecture ?? '—'} 要求年数=${f.requiredExperienceYears ?? '—'}`).join(' / ')}`)

      const insertRows = projectObjects.map((raw, batchIndex) => {
        const requiredSkills = dedupeTrimmedSkills(raw.requiredSkills)
        const niceToHaveSkills = dedupeTrimmedSkills(raw.niceToHaveSkills)
        const description = typeof raw.description === 'string' ? raw.description : ''
        const matchWeights = calcProjectWeightsForEdge({
          title: typeof raw.title === 'string' ? raw.title : null,
          description,
          role_summary: strOrNull(raw.roleSummary),
          required_skills: requiredSkills,
          remote_policy: strOrNull(raw.remotePolicy),
        })
        // 必須スキルの重み（カテゴリ＋年数指定＋記載順）。マッチングの必須スキル配点で使う
        const skillCategory = new Map(masterSkills.map((s) => [s.name.toLowerCase(), s.category]))
        const skillWeights = buildSkillWeights(
          requiredSkills,
          (s) => skillCategory.get(s.toLowerCase()) ?? null,
          (raw as { requiredSkillYears?: Record<string, number[]> }).requiredSkillYears ?? {},
        )
        const headcount = parseOptionalInt(raw.headcount, 1, 500)
        const settlementMin = parseOptionalInt(raw.settlementMin, 0, 744)
        const settlementMax = parseOptionalInt(raw.settlementMax, 0, 744)
        const title = strOrNull(raw.title) ?? '案件'
        const budgetMin = parseOptionalNumber(raw.budgetMin)
        const budgetMax = parseOptionalNumber(raw.budgetMax)

        return {
          data_env: inboundDataEnv,
          title,
          client: strOrNull(raw.client),
          description,
          required_skills: requiredSkills,
          skill_weights: Object.keys(skillWeights).length > 0 ? skillWeights : null,
          budget_min: budgetMin,
          budget_max: budgetMax,
          start_date: parseIsoDateOnly(raw.startDate),
          end_date: parseIsoDateOnly(raw.endDate),
          work_location: strOrNull(raw.workLocation),
          // 勤務地を都道府県まで解決した値（人材側 raw_profile.prefecture と同じ粒度）
          work_prefecture: projectMatchFields[batchIndex]?.workPrefecture ?? null,
          required_experience_years: projectMatchFields[batchIndex]?.requiredExperienceYears ?? null,
          remote_policy: strOrNull(raw.remotePolicy),
          contract_type: strOrNull(raw.contractType),
          headcount,
          workload: strOrNull(raw.workload),
          settlement_min: settlementMin,
          settlement_max: settlementMax,
          role_summary: strOrNull(raw.roleSummary),
          industry: strOrNull(raw.industry),
          raw_data: {
            ...sharedRawMeta,
            batchIndex,
            niceToHaveSkills,
            matchWeights,
            requiredSkillYears: (raw as { requiredSkillYears?: Record<string, number[]> }).requiredSkillYears ?? {},
            aiAnalysis: {
              ...raw,
              requiredSkills,
              niceToHaveSkills,
            },
          },
          created_by: 'make-inbound',
        }
      })

      const { data: insertedRows, error } = await supabase.from('projects').insert(insertRows).select() as { data: Array<{ id: string; title: string }> | null; error: { message: string } | null }

      if (error) throw new Error(`案件保存エラー: ${error.message}`)
      if (!insertedRows?.length) throw new Error('案件保存後に行が返りませんでした')

      const logResults = await Promise.all(
        insertedRows.map((row, i) =>
          supabase.from('ai_logs').insert({
            type: 'project',
            model: 'no-ai',
            from_address: from,
            subject,
            ai_result: { ...projectObjects[i], batchIndex: i, batchSize: projectObjects.length },
            prompt_length: 0,
            status: 'success',
            duration_ms: durationMs,
            linked_id: row.id,
            raw_body: decodeHtmlEntities(body).slice(0, 3000),
          })
        ),
      )
      for (const lr of logResults) {
        if (lr.error) console.error('[ai_logs INSERT error]', lr.error)
      }

      console.log(
        `[inbound] 案件登録完了: ${insertedRows.length}件 — ${insertedRows.map((r) => r.title).join(', ')}`,
      )
      await markEmailProcessed(supabase, dedupConfigKey)
      return new Response(
        JSON.stringify({
          ok: true,
          type: 'project',
          count: insertedRows.length,
          ids: insertedRows.map((r) => r.id),
          titles: insertedRows.map((r) => r.title),
          id: insertedRows[0].id,
          title: insertedRows[0].title,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      )
    }

    return new Response(
      JSON.stringify({
        error: `不明な type: ${type}`,
        code: 'UNKNOWN_TYPE',
        hint: 'type は candidate / human / project のいずれか（省略時は candidate）',
        receivedKeys: rawKeys,
      }),
      {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      },
    )

  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const stack = err instanceof Error ? err.stack : undefined
    console.error('[inbound-email] FATAL', {
      rid: traceRid || '(unset)',
      phase: tracePhase,
      error: message,
      stack: stack ?? '',
    })

    try {
      const supabase = createClient(getEnv('SUPABASE_URL'), getEnv('SUPABASE_SERVICE_ROLE_KEY'))
      // 処理失敗時はDEDUPハッシュを削除して次回再試行できるようにする
      await unmarkEmailProcessed(supabase, dedupConfigKey)
      await supabase.from('ai_logs').insert({
        type: 'unknown',
        model: 'no-ai',
        ai_result: {},
        status: 'error',
        error_message: message,
      })
    } catch { /* ログ保存失敗は握りつぶす */ }

    const soft = isInboundMakeSoftFail()
    const httpStatus = soft ? 200 : 500
    return new Response(
      JSON.stringify({
        ok: false,
        error: message,
        rid: traceRid || null,
        phase: tracePhase,
        makeSoftFail: soft,
      }),
      {
        status: httpStatus,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      },
    )
  }
})