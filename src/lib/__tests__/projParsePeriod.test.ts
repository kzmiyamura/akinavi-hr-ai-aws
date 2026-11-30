/**
 * 案件ブロック経路（extractSkillYearsVisualProject）の期間読み取り projParsePeriod。
 *
 * 実害（2026-12-01 ユーザー指摘・名簿メールの2人）:
 * 4桁年の日付「2026/10/1」の中の月日 "10/1" を、2桁年の "24/04" 型として拾い
 * 2010年1月 を混ぜていた。開始〜終了の min/max を取るので、案件が16年ぶんに化ける。
 *   「2026/10/1〜現在」        → Teams・Jira・GCP など 203ヶ月（正しくは2ヶ月）
 *   「2022/11/1〜2024/1/1」    → Laravel・MySQL 157ヶ月（正しくは15ヶ月）
 * Excel の日付セルは cellToText で yyyy/M/d になるので、10〜12月の1〜9日で必ず起きる。
 * Edge は UTC で動くので月初がそのまま出る。JST の手元では前日（9/30 等）に
 * ずれるため再現せず、ローカルの検証では見つからなかった。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const SRC = resolve(__dirname, '../../../scripts/_extractors.gen.mjs')

function cutFunction(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`${name} を取り出せませんでした`)
  const open = src.indexOf('{', start)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1) }
  }
  throw new Error(`${name} の終端が見つかりませんでした`)
}

type Parsed = { start: number | null; end: number | null; dur: number | null }
const src = readFileSync(SRC, 'utf8')
const monLine = src.match(/const PROJ_MON\s*=\s*\{[^}]*\}/)?.[0]
if (!monLine) throw new Error('PROJ_MON を取り出せませんでした')
const parse = new Function(`${monLine}\n${cutFunction(src, 'projParsePeriod')}\nreturn projParsePeriod`)() as
  (text: string, nowMonth: number) => Parsed

const ym = (y: number, m: number) => y * 12 + m
const NOW = ym(2026, 12)
const months = (p: Parsed) => (p.start !== null && p.end !== null ? p.end - p.start : null)

describe('projParsePeriod: 4桁年の日付の中の月日を2桁年として拾わない', () => {
  it('2026/10/1 〜 現在 は 2026年10月から（2010年1月を混ぜない）', () => {
    const p = parse('10 2026/10/1 現在 2ヶ月', NOW)
    expect(p.start).toBe(ym(2026, 10))
    expect(months(p)).toBe(2)
  })

  it('2022/11/1 - 2024/1/1 は 2022年11月〜2024年1月', () => {
    const p = parse('6 2022/11/1 - 2024/1/1 1年3ヶ月', NOW)
    expect(p.start).toBe(ym(2022, 11))
    expect(p.end).toBe(ym(2024, 1))
  })

  it('2019/4/1 - 2022/10/1 は 2019年4月〜2022年10月', () => {
    const p = parse('2019/4/1 - 2022/10/1', NOW)
    expect(p.start).toBe(ym(2019, 4))
    expect(p.end).toBe(ym(2022, 10))
  })

  it('和文の 2024年12月1日〜2025年3月 も同じ', () => {
    const p = parse('2024年12月1日〜2025年3月', NOW)
    expect(p.start).toBe(ym(2024, 12))
    expect(p.end).toBe(ym(2025, 3))
  })
})

describe('projParsePeriod: 2桁年の書き方は今までどおり読む', () => {
  it('24/04 〜 25/03', () => {
    const p = parse('24/04〜25/03', NOW)
    expect(p.start).toBe(ym(2024, 4))
    expect(p.end).toBe(ym(2025, 3))
  })

  it('24.4 〜 現在', () => {
    const p = parse('24.4〜現在', NOW)
    expect(p.start).toBe(ym(2024, 4))
    expect(p.end).toBe(NOW)
  })

  it('「(2026/05/18 現在)」の 05/18 は今までどおり月として通さない', () => {
    const p = parse('2020/4〜(2026/05/18 現在)', NOW)
    expect(p.start).toBe(ym(2020, 4))
  })
})
