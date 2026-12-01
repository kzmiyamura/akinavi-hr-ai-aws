#!/usr/bin/env node
// agent_company_profiles.mjs — 取引先ごとの「どんな人材を出してくるか」を控えから計算し、
// 会社管理（agent_companies.profile / profile_memo / profile_at）に書く（2026-12-01）。
//
//   node scripts/agent_company_profiles.mjs                 # 下見（書かない）。上位10社のメモを表示
//   node scripts/agent_company_profiles.mjs --apply         # 本番に書く（毎晩 selfcheck_daily.cmd から）
//   node scripts/agent_company_profiles.mjs --days 60 --top 20
//
// ⚠ 本番からは**何も読まない**（egress ゼロ）。人材はローカル控えだけから数える。
//    書くのは対象の会社（約140社）への PATCH だけ。人が書く memo 列には触らない。
// ⚠ 控えが見つからない・0人のときは**書かずに終了コード 2**。空の結果で全社のメモを消さない。
// 計算本体は agent_company_profile_lib.mjs（テスト付き）。
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { buildProfiles, profileMemo } from './agent_company_profile_lib.mjs'

const args = process.argv.slice(2)
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt }
const APPLY = args.includes('--apply')
const DAYS = Number(opt('--days', 90))
const TOP = Number(opt('--top', 10))

function findCandidatesDir() {
  for (const d of [process.env.AKINAVI_ARCHIVE_DIR, 'D:\\akinavi-archive', join(homedir(), 'akinavi-archive')]) {
    if (!d) continue
    for (const sub of [join(d, 'db', 'candidates'), join(d, 'candidates')]) if (existsSync(sub)) return sub
  }
  return null
}

const dir = findCandidatesDir()
if (!dir) { console.error('❌ 控え（candidates）が見つからない。node scripts/archive_local.mjs を先に走らせる'); process.exit(2) }
const since = new Date(Date.now() - DAYS * 864e5).toISOString().slice(0, 10)
const byId = new Map()
for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
  if (f.slice(0, 10) < since) continue
  for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
    if (!line) continue
    let r; try { r = JSON.parse(line) } catch { continue }
    if (r.data_env !== 'prod' || r.merged_into) continue
    byId.set(r.id, r)
  }
}
const rows = [...byId.values()]
if (rows.length === 0) { console.error(`❌ 直近${DAYS}日の人材が控えに0人。書かずに終了する`); process.exit(2) }

const profiles = buildProfiles(rows)
console.log(`直近${DAYS}日（${since}〜）${rows.length}人・10人以上の取引先 ${profiles.length}社`)
for (const p of profiles.slice(0, TOP)) console.log(`\n■ ${p.domain}\n${profileMemo(p, DAYS)}`)
if (!APPLY) { console.log('\n（下見。本番に書くには --apply）'); process.exit(0) }

// ── 本番に書く（PostgREST・service key は ~/.akinavi_shadow.env から。表示しない）──
const env = {}
for (const line of readFileSync(join(homedir(), '.akinavi_shadow.env'), 'utf8').split('\n')) {
  const m = line.match(/(?:export\s+)?(\w+)=(.*)/)
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
}
const URL = env.SUPABASE_URL
const KEY = env.SUPABASE_SERVICE_KEY
if (!URL || !KEY) { console.error('❌ ~/.akinavi_shadow.env に SUPABASE_URL / SUPABASE_SERVICE_KEY が無い'); process.exit(2) }
const patch = async (q, body) => {
  const res = await fetch(`${URL}/rest/v1/${q}`, {
    method: 'PATCH',
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`)
}
const at = new Date().toISOString()
let ok = 0
const failed = []
for (let i = 0; i < profiles.length; i += 8) {
  await Promise.all(profiles.slice(i, i + 8).map(async (p) => {
    try {
      await patch(`agent_companies?domain=eq.${encodeURIComponent(p.domain)}`,
        { profile: { ...p, days: DAYS }, profile_memo: profileMemo(p, DAYS), profile_at: at })
      ok++
    } catch (e) { failed.push(`${p.domain}: ${e.message}`) }
  }))
}
// 今回10人に届かなかった会社の古いメモは消す（何か月も前の傾向を今の傾向として出さない）
try {
  await patch(`agent_companies?profile_at=lt.${encodeURIComponent(at)}`, { profile: null, profile_memo: null, profile_at: null })
} catch (e) { failed.push(`古いメモの削除: ${e.message}`) }
console.log(`\n本番に書いた: ${ok}社${failed.length ? ` / 失敗 ${failed.length}件` : ''}`)
for (const f of failed.slice(0, 10)) console.log(`  ✗ ${f}`)
process.exit(failed.length ? 1 : 0)
