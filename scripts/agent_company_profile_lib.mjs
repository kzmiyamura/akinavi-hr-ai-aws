// 取引先ごとの「どんな人材を出してくるか」を計算する純関数（2026-12-01）。
// 呼び出し: scripts/agent_company_profiles.mjs（控えを読んで本番の agent_companies に書く）
// テスト:   src/lib/__tests__/agentCompanyProfile.test.ts
//
// 「得意」は**その会社での保有率**と**全社平均に対する倍率**の両方で決める。
// 保有率だけだと Java・SQL のようにどの会社にも多いスキルが全社で並び、何も言っていない
// のと同じになる。倍率だけだと 10人中1人の珍しいスキルが「得意」に化ける。

/** 10人未満は傾向と言えない（1通の名簿で決まってしまう） */
export const MIN_PEOPLE = 10
/** 得意とみなす下限: その会社の人材の25%以上が持ち、全社平均の1.3倍以上 */
export const STRONG_MIN_PCT = 25
export const STRONG_MIN_LIFT = 1.3
/** 少ないとみなす主要言語（全社で15%以上が持つものだけ比べる） */
export const WEAK_CHECK = ['Java', 'C#', 'PHP', 'Python', 'COBOL', 'AWS', 'JavaScript']

/**
 * 技術スキルだけを比べる。工程・手法・事務ツール・資格は「得意」に出さない
 * （試算で「システム移行」「ウォーターフォール」「Excel」が上位に混ざった）。
 */
export const NON_TECH_RE = /設計|要件|テスト|運用|保守|開発|構築|移行|導入|調査|レビュー|手法|マネジメント|監視|障害|対応|キッティング|Tera ?Term|ウォーターフォール|アジャイル|スクラム|PM|PL|PMO|リーダー|管理|調整|サポート|ヘルプ|資格|技術者|英語|試験|Excel|Word|PowerPoint|Teams|Slack|Backlog|Redmine|Jira|Confluence|Git|GitHub|GitLab|SVN|Eclipse|VS ?Code|Visual Studio|IntelliJ|Windows$|^Office|^Mac$/i

/** メールアドレス（"名前 <a@b.jp>" も可）→ 小文字のドメイン */
export function senderDomain(from) {
  const m = String(from ?? '').toLowerCase().match(/@([a-z0-9.-]+\.[a-z]{2,})/)
  return m ? m[1] : null
}

/** 希望単価の文字列 → 万円（範囲は平均）。読めなければ null */
export function rateMan(s) {
  const t = String(s ?? '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  // 「60〜70万」は万が後ろの数字にしか付かないので、範囲は両端を拾う
  const ns = [...t.matchAll(/(\d{2,3})(?:\s*万円?)?\s*[〜~～\-－]\s*(\d{2,3})\s*万|(\d{2,3})\s*万/g)]
    .flatMap((m) => (m[3] ? [+m[3]] : [+m[1], +m[2]]))
    .filter((n) => n >= 20 && n <= 300)
  return ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : null
}

const nums = (a) => a.filter((x) => x != null && !Number.isNaN(Number(x))).map(Number).sort((x, y) => x - y)
const quantile = (a, k) => { const s = nums(a); return s.length ? s[Math.floor((s.length - 1) * k)] : null }
const pct = (n, d) => (d ? Math.round((100 * n) / d) : 0)
const topCounts = (vals, n, total) => Object.entries(
  vals.reduce((m, v) => (v ? ((m[v] = (m[v] || 0) + 1), m) : m), {}),
).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => ({ k, pct: pct(c, total) }))

function skillShare(rows) {
  const m = new Map()
  for (const r of rows) for (const s of new Set(r.skills || [])) if (!NON_TECH_RE.test(s)) m.set(s, (m.get(s) || 0) + 1)
  return m
}

/**
 * 人材行（控えの candidates）→ 会社ごとのプロフィール。
 * 行に要る列: rp_from, skills, rp_age, experience_years, desired_rate, rp_commercialFlow,
 *             rp_employmentType, rp_prefecture, rp_subject, created_at, resume_url/drive_url/box_url, from_company
 */
export function buildProfiles(rows, { minPeople = MIN_PEOPLE } = {}) {
  const allShare = skillShare(rows)
  const byDom = new Map()
  for (const r of rows) {
    const d = senderDomain(r.rp_from)
    if (!d) continue
    if (!byDom.has(d)) byDom.set(d, [])
    byDom.get(d).push(r)
  }
  const out = []
  for (const [domain, rs] of byDom) {
    if (rs.length < minPeople) continue
    const share = skillShare(rs)
    const strong = [...share.entries()]
      .map(([skill, n]) => ({ skill, pct: pct(n, rs.length), lift: (n / rs.length) / ((allShare.get(skill) || 1) / rows.length) }))
      .filter((x) => x.pct >= STRONG_MIN_PCT && x.lift >= STRONG_MIN_LIFT)
      .sort((a, b) => b.lift * b.pct - a.lift * a.pct)
      .slice(0, 5)
      .map((x) => ({ ...x, lift: Math.round(x.lift * 10) / 10 }))
    const weak = WEAK_CHECK
      .map((skill) => ({ skill, pct: pct(share.get(skill) || 0, rs.length), base: pct(allShare.get(skill) || 0, rows.length) }))
      .filter((x) => x.base >= 15 && x.pct <= x.base / 2)
    // 1通に3人以上載っていたら名簿型（件名＋受信時刻の分で束ねる）
    const mails = new Map()
    for (const r of rs) {
      const k = `${r.rp_subject ?? ''}|${String(r.created_at ?? '').slice(0, 16)}`
      mails.set(k, (mails.get(k) || 0) + 1)
    }
    const rosterPeople = [...mails.values()].filter((n) => n >= 3).reduce((a, b) => a + b, 0)
    const rates = rs.map((r) => rateMan(r.desired_rate))
    out.push({
      domain,
      people: rs.length,
      first: rs.map((r) => String(r.created_at)).sort()[0].slice(0, 10),
      last: rs.map((r) => String(r.created_at)).sort().at(-1).slice(0, 10),
      age_median: quantile(rs.map((r) => r.rp_age), 0.5),
      exp_median: quantile(rs.map((r) => r.experience_years), 0.5),
      rate_median: quantile(rates, 0.5),
      rate_p25: quantile(rates, 0.25),
      rate_p75: quantile(rates, 0.75),
      own_pct: pct(rs.filter((r) => r.rp_commercialFlow === '自社').length, rs.length),
      employment: topCounts(rs.map((r) => r.rp_employmentType), 2, rs.length),
      prefectures: topCounts(rs.map((r) => r.rp_prefecture), 3, rs.length),
      resume_pct: pct(rs.filter((r) => r.resume_url || r.drive_url || r.box_url).length, rs.length),
      roster_pct: pct(rosterPeople, rs.length),
      strong,
      weak,
    })
  }
  return out.sort((a, b) => b.people - a.people)
}

/** 人が読む1段落。取れていない値は書かない（「?歳」を出さない） */
export function profileMemo(p, days) {
  const r = (x) => Math.round(x)
  const parts = []
  parts.push(`直近${days}日で${p.people}人。`)
  if (p.strong.length) parts.push(`得意: ${p.strong.map((s) => `${s.skill}（${s.pct}%・平均の${s.lift}倍）`).join('、')}。`)
  else parts.push('目立って多いスキルは無い（全社平均に近い）。')
  if (p.weak.length) parts.push(`少ない: ${p.weak.map((w) => `${w.skill}（${w.pct}%・平均${w.base}%）`).join('、')}。`)
  const who = []
  if (p.age_median != null) who.push(`年齢${r(p.age_median)}歳`)
  if (p.exp_median != null) who.push(`経験${r(p.exp_median)}年`)
  if (p.rate_median != null) who.push(`単価${r(p.rate_median)}万（${r(p.rate_p25)}〜${r(p.rate_p75)}万）`)
  if (who.length) parts.push(`中央値は${who.join('・')}。`)
  const emp = p.employment.map((e) => `${e.k}${e.pct}%`).join('・')
  parts.push(`自社${p.own_pct}%${emp ? `（${emp}）` : ''}。`)
  if (p.prefectures.length) parts.push(`地域: ${p.prefectures.map((x) => `${x.k}${x.pct}%`).join('・')}。`)
  parts.push(`経歴書あり${p.resume_pct}%。${p.roster_pct >= 50 ? '名簿型（1通に複数人）が中心。' : ''}`)
  return parts.join('')
}
