/** 取引先プロフィール（scripts/agent_company_profile_lib.mjs）の回帰テスト（2026-12-01） */
import { describe, it, expect } from 'vitest'
// @ts-expect-error — 型定義の無い .mjs（scripts 側の純関数）
import { buildProfiles, profileMemo, senderDomain, rateMan, NON_TECH_RE } from '../../../scripts/agent_company_profile_lib.mjs'

type Row = Record<string, unknown>
const row = (from: string, skills: string[], over: Row = {}): Row => ({
  rp_from: from, skills, rp_age: 30, experience_years: 8, desired_rate: '60万円',
  rp_commercialFlow: '自社', rp_employmentType: '正社員', rp_prefecture: '東京都',
  rp_subject: `件名${Math.random()}`, created_at: '2026-11-20T01:00:00Z', ...over,
})
const many = (n: number, f: (i: number) => Row) => Array.from({ length: n }, (_, i) => f(i))

describe('buildProfiles', () => {
  // 全体: Java を持つ人が多い。ruby社だけ Ruby を持つ
  const rows = [
    ...many(10, () => row('a@ruby.jp', ['Ruby', 'Java', 'AWS'])),
    ...many(40, () => row('b@java.jp', ['Java', 'Spring Boot'])),
    ...many(5, () => row('c@small.jp', ['COBOL'])),
  ]
  const ps = buildProfiles(rows) as Array<Record<string, any>>
  const ruby = ps.find((p) => p.domain === 'ruby.jp')!

  it('10人未満の会社は出さない（傾向と言えない）', () => {
    expect(ps.find((p) => p.domain === 'small.jp')).toBeUndefined()
  })
  it('その会社だけ多いスキルを得意に出す', () => {
    expect(ruby.strong.map((s: { skill: string }) => s.skill)).toContain('Ruby')
  })
  it('どの会社にも多いスキル（Java）は得意に出さない', () => {
    expect(ruby.strong.map((s: { skill: string }) => s.skill)).not.toContain('Java')
  })
  it('人数・単価・自社率を数える', () => {
    expect(ruby.people).toBe(10)
    expect(ruby.rate_median).toBe(60)
    expect(ruby.own_pct).toBe(100)
  })
})

describe('部品', () => {
  it('送信元ドメインは表示名付きでも取れる', () => {
    expect(senderDomain('営業 <ItSales@Visionary-AI.jp>')).toBe('visionary-ai.jp')
    expect(senderDomain('')).toBeNull()
  })
  it('単価は範囲なら平均・全角も読む', () => {
    expect(rateMan('６０〜７０万円')).toBe(65)
    expect(rateMan('応相談')).toBeNull()
  })
  it('工程・管理・手法は技術スキルとして数えない', () => {
    for (const s of ['プロジェクトマネジメント', '障害対応', '監視', '基本設計', 'ウォーターフォール', 'Excel']) {
      expect(NON_TECH_RE.test(s)).toBe(true)
    }
    for (const s of ['Java', 'Ruby on Rails', 'Terraform', 'PowerShell', 'Windows Server']) {
      expect(NON_TECH_RE.test(s)).toBe(false)
    }
  })
  it('メモは取れていない値を書かない', () => {
    const p = buildProfiles(many(10, () => row('a@x.jp', ['Go'], { rp_age: null, desired_rate: null })))[0]
    const memo = profileMemo(p, 90)
    expect(memo).not.toContain('?')
    expect(memo).not.toContain('年齢')
    expect(memo).toContain('直近90日で10人')
  })
})
