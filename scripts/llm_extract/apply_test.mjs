// llm_extract/apply_test.mjs — 上書きロジックの単体テスト
// 実行: node --test scripts/llm_extract/apply_test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  experienceYearsFromProjects, pickBodyFieldsFor, buildPatch, mergeSkills, techsFromProjects, unionMonths,
  isUsableName, genderMeaning, pickExperienceYears, sanitizeClaimedYears, normEmploymentType, normCommercialFlow, bodySkillYearsToMonths,
  normAiRoles, regexRolesAreWeak, mergeSkillYears,
} from './apply.mjs'

// ── 役割のAI校正（2026-09-16）──────────────────────────────────────────────
test('normAiRoles: 一覧外のラベルは捨てる（role_axis に無いと順位が静かに狂う）', () => {
  assert.deepEqual(normAiRoles('インフラエンジニア', ['運用保守']), ['インフラエンジニア', '運用保守'])
  assert.deepEqual(normAiRoles('クラウドアーキテクト', []), [])       // 一覧に無い
  assert.deepEqual(normAiRoles('SRE', ['DevOpsエンジニア']), ['SRE']) // 副の一覧外だけ落ちる
  assert.deepEqual(normAiRoles(null, ['PMO']), ['PMO'])
  assert.deepEqual(normAiRoles(null, null), [])
  assert.deepEqual(normAiRoles('PMO', ['PMO']), ['PMO'])              // 重複は畳む
})

test('normAiRoles: 副役割は3つまで（主とあわせて4つ）', () => {
  const got = normAiRoles('PMO',
    ['プロジェクトマネージャー', 'プロジェクトリーダー', 'システムエンジニア', 'プログラマー'])
  assert.equal(got.length, 4)
  assert.equal(got[0], 'PMO')
})

test('regexRolesAreWeak: 空 or 弱い印つきのときだけ AI に譲る', () => {
  assert.equal(regexRolesAreWeak({ roles: [] }), true)
  assert.equal(regexRolesAreWeak({}), true)
  assert.equal(regexRolesAreWeak({ roles: ['PMO'] }), false)
  // 主役割に印が付いている＝「職種としては名乗っていない」と regex 自身が判定した
  assert.equal(regexRolesAreWeak(
    { roles: ['運用保守'], _roleEvidence: { 運用保守: '工程' } }), true)
  assert.equal(regexRolesAreWeak(
    { roles: ['ヘルプデスク'], _roleEvidence: { ヘルプデスク: '作業' } }), true)
  // 印が付いているのが副役割なら、主役割は強いので譲らない
  assert.equal(regexRolesAreWeak(
    { roles: ['PMO', '運用保守'], _roleEvidence: { 運用保守: '工程' } }), false)
})

test('buildPatch: regex が空なら AI の役割で埋める / 埋まっていれば触らない', () => {
  const ai = { mainRole: 'クラウドエンジニア', subRoles: ['インフラエンジニア'] }
  const filled = buildPatch({ raw_profile: { roles: [] } }, { bodyFields: ai })
  assert.ok(filled.changes.includes('roles'))
  assert.deepEqual(filled.patch.raw_profile.roles, ['クラウドエンジニア', 'インフラエンジニア'])
  assert.equal(filled.patch.raw_profile._rolesBy, 'ai')

  const kept = buildPatch({ raw_profile: { roles: ['PMO'] } }, { bodyFields: ai })
  assert.ok(!kept.changes.includes('roles'))
})

test('buildPatch: AI で入れ替えたら regex の印とスコアを残さない', () => {
  const r = buildPatch(
    { raw_profile: { roles: ['運用保守'], _roleEvidence: { 運用保守: '工程' }, _roleScores: { 運用保守: 0.5 } } },
    { bodyFields: { mainRole: 'インフラエンジニア', subRoles: [] } })
  assert.deepEqual(r.patch.raw_profile.roles, ['インフラエンジニア'])
  assert.equal(r.patch.raw_profile._roleEvidence, undefined)
  assert.equal(r.patch.raw_profile._roleScores, undefined)
  // 退避してあるので戻せる
  assert.deepEqual(r.patch.raw_profile._regex_backup.roles, ['運用保守'])
})

test('isUsableName: 年齢・駅名を巻き込んだ氏名を弾く', () => {
  assert.equal(isUsableName('M.Y'), true)
  assert.equal(isUsableName('KM29蕨'), false)      // 実データで出た改悪例
  assert.equal(isUsableName(''), false)
  assert.equal(isUsableName(null), false)
  assert.equal(isUsableName('あ'.repeat(30)), false)
})

test('genderMeaning: 表記ゆれを同一視する', () => {
  assert.equal(genderMeaning('男'), genderMeaning('男性'))
  assert.equal(genderMeaning('女'), genderMeaning('女性'))
  assert.notEqual(genderMeaning('男'), genderMeaning('女'))
  assert.equal(genderMeaning(null), null)
})

test('fill方針のフィールドは既存値があれば触らない', () => {
  const cand = { desired_rate: '61～65万円', raw_profile: { nearestStation: '西新宿五丁目駅' } }
  const { patch } = buildPatch(cand, {
    bodyFields: { rate: '65万円', station: '月～都営大江戸線　西新宿五丁目駅' },
    attachment: null,
  })
  assert.equal(patch, null)   // どちらも既存値ありなので更新なし
})

test('employmentType「派遣社員」を壊さない（派遣許可チェックが完全一致依存）', () => {
  const cand = { raw_profile: { employmentType: '派遣社員' } }
  const { patch } = buildPatch(cand, { bodyFields: { employment: '1社先派遣社員' }, attachment: null })
  assert.equal(patch, null)
})

test('fill方針でも既存が空なら入る', () => {
  const cand = { desired_rate: null, raw_profile: {} }
  const { patch, changes } = buildPatch(cand, { bodyFields: { rate: '65万円' }, attachment: null })
  assert.equal(patch.desired_rate, '65万円')
  assert.deepEqual(changes, ['desired_rate'])
})

test('性別は意味が同じなら書き込まない（無駄なDB更新の削減）', () => {
  const cand = { raw_profile: { gender: '男性' } }
  const { patch } = buildPatch(cand, { bodyFields: { gender: '男' }, attachment: null })
  assert.equal(patch, null)
})

test('数字混じりのAI氏名は採用せず regex 名を守る', () => {
  const cand = { name: 'KM', raw_profile: {} }
  const { patch } = buildPatch(cand, { bodyFields: { name: 'KM29蕨' }, attachment: null })
  assert.equal(patch, null)
})

test('unionMonths: 重複期間は二重計上しない', () => {
  assert.equal(unionMonths([[1, 12], [6, 18]]), 18)      // 連続扱い
  assert.equal(unionMonths([[1, 12], [24, 35]]), 24)     // 離れていれば別々に加算
})

test('experienceYearsFromProjects: 暦unionで総年数を出す', () => {
  // 2015/01-2017/12 と 2017/01-2019/12 が重なる → 2015/01-2019/12 = 60ヶ月 = 5年
  assert.equal(experienceYearsFromProjects([
    { start: '2015/01', end: '2017/12' },
    { start: '2017/01', end: '2019/12' },
  ]), 5)
  assert.equal(experienceYearsFromProjects([]), null)
  assert.equal(experienceYearsFromProjects([{ start: 'x', end: 'y' }]), null)
  // 異常値は採用しない（グリッド誤読で1900年台などを拾った場合）
  assert.equal(experienceYearsFromProjects([{ start: '1900/01', end: '2026/01' }]), null)
})

test('pickBodyFieldsFor: 複数人メールで他人の値を掴まない', () => {
  const one = [{ name: 'A.B', age: 30 }]
  assert.equal(pickBodyFieldsFor('まったく別名', one).age, 30)   // 1件なら無条件採用

  const many = [{ name: 'C・Y', age: 40 }, { name: 'S・F', age: 50 }]
  assert.equal(pickBodyFieldsFor('S.F', many).age, 50)          // 区切り記号の揺れを吸収
  assert.equal(pickBodyFieldsFor('無関係', many), null)          // 特定できなければ null
  assert.equal(pickBodyFieldsFor('', many), null)

  // 同名が2件あるときも曖昧なので null（誤紐付け防止）
  assert.equal(pickBodyFieldsFor('K.T', [{ name: 'K.T' }, { name: 'K.T' }]), null)
})

test('buildPatch: AIが値を出せない項目は regex を残す', () => {
  const cand = {
    name: '旧名', experience_years: 3, desired_rate: '60万', from_company: '旧社',
    raw_profile: { age: 40, gender: '男', nearestStation: '東京' },
  }
  const { patch, changes } = buildPatch(cand, {
    bodyFields: { name: '新名', age: null, gender: null, station: null, rate: '70万', company: null },
    attachment: null,
  })
  assert.equal(patch.name, '新名')
  assert.equal(patch.desired_rate, undefined)          // fill方針＋既存値あり → 触らない
  assert.equal(patch.from_company, undefined)          // AIがnull → 触らない
  assert.equal(patch.raw_profile.age, 40)              // regex値が残る
  assert.equal(patch.raw_profile.nearestStation, '東京')
  assert.deepEqual(changes.sort(), ['name'])
})

test('buildPatch: 変更が無ければ DB を触らない（Supabase書き込み削減）', () => {
  const cand = { name: 'A', desired_rate: '60万', raw_profile: { age: 40 } }
  const { patch, changes } = buildPatch(cand, {
    bodyFields: { name: 'A', rate: '60万', age: 40 },
    attachment: null,
  })
  assert.equal(patch, null)
  assert.equal(changes.length, 0)
})

test('buildPatch: regex値を _regex_backup に退避し、再適用でも壊さない', () => {
  const cand = { name: '旧名', experience_years: 3, raw_profile: { skillYears: { Java: 99 } } }
  const first = buildPatch(cand, {
    bodyFields: { name: '新名' },
    attachment: { projects: [{ start: '2020/01', end: '2024/12', techs: ['Java'] }], skill_years: { Java: 60, Python: 24 } },
  })
  assert.equal(first.patch.raw_profile._regex_backup.name, '旧名')
  assert.deepEqual(first.patch.raw_profile._regex_backup.skillYears, { Java: 99 })
  assert.equal(first.patch.raw_profile._regex_backup.experience_years, 3)
  assert.equal(first.patch.experience_years, 5)
  assert.equal(first.patch.raw_profile.skillYears.Java, 99)   // 両方にあれば長い方（2026-12-02 から置き換えでなく足し合わせ）

  // 2回目の上書きでも初回のregex値が保持されること
  const applied = { name: '新名', experience_years: 5, raw_profile: first.patch.raw_profile }
  const second = buildPatch(applied, {
    bodyFields: { name: 'さらに新名' },
    attachment: null,
  })
  assert.equal(second.patch.raw_profile._regex_backup.name, '旧名')
})

test('mergeSkills: skill_master にある未登録スキルだけ追加', () => {
  const master = new Set(['kotlin', 'java', 'rust'])
  assert.deepEqual(mergeSkills(['Java'], ['Kotlin', 'Java', '※項番4', 'Rust'], master), ['Java', 'Kotlin', 'Rust'])
  assert.equal(mergeSkills(['Java'], ['※項番4'], master), null)   // 追加なしなら null
  assert.equal(mergeSkills(['Java'], ['Java'], master), null)      // 重複は追加しない
})

test('techsFromProjects: 案件横断で重複排除', () => {
  assert.deepEqual(
    techsFromProjects([{ techs: ['Java', 'SQL'] }, { techs: ['Java', ' Kotlin '] }]),
    ['Java', 'SQL', 'Kotlin'],
  )
})

// ── 総経験年数: 案件表の計算値と自己PRの申告値の大きい方を採る（2026-08-10 ユーザー判断）──
// 案件表は前職・研修期間が載らず過小評価になる。HANDOFF_EXCEL_VERIFICATION.md の実例で
// IS 6年 vs 12年 / IT 2年 vs 6年 / KK 11年 vs 17年 と、いずれも案件表側が取りこぼしていた
test('sanitizeClaimedYears: 妥当な範囲だけ受け入れる', () => {
  assert.equal(sanitizeClaimedYears(6), 6)
  assert.equal(sanitizeClaimedYears('6年'), 6)      // 表記ゆれ
  assert.equal(sanitizeClaimedYears('業界6年目'), 6)
  assert.equal(sanitizeClaimedYears(0), null)        // 0年は読み違い
  assert.equal(sanitizeClaimedYears(61), null)       // 人の職歴として非現実的
  assert.equal(sanitizeClaimedYears(null), null)
  assert.equal(sanitizeClaimedYears('未記載'), null)
})

test('pickExperienceYears: 大きい方を採り、採用元を返す', () => {
  assert.deepEqual(pickExperienceYears(6, 12), { years: 12, source: 'claimed' })   // IS
  assert.deepEqual(pickExperienceYears(2, 6), { years: 6, source: 'claimed' })     // IT
  assert.deepEqual(pickExperienceYears(11, 17), { years: 17, source: 'claimed' })  // KK
  // 案件表の方が大きければそちら（申告が控えめなケース）
  assert.deepEqual(pickExperienceYears(20, 5), { years: 20, source: 'projects' })
  // 同値なら計算値を採用（根拠が明確な方）
  assert.deepEqual(pickExperienceYears(8, 8), { years: 8, source: 'projects' })
  // 片方しか無い場合
  assert.deepEqual(pickExperienceYears(null, 7), { years: 7, source: 'claimed' })
  assert.deepEqual(pickExperienceYears(9, null), { years: 9, source: 'projects' })
  assert.deepEqual(pickExperienceYears(null, null), { years: null, source: null })
  // 範囲外の申告は無視して計算値を残す
  assert.deepEqual(pickExperienceYears(5, 99), { years: 5, source: 'projects' })
})

test('buildPatch: 添付が無くても本文の申告値で経験年数を入れる', () => {
  const cand = { name: 'A.B', experience_years: 2, raw_profile: {} }
  const { patch, changes } = buildPatch(cand, {
    bodyFields: { experienceYears: 6 },
    attachment: null,
  })
  assert.equal(patch.experience_years, 6)
  assert.ok(changes.includes('experience_years'))
  assert.equal(patch.raw_profile._experience_source.source, 'claimed')
})

test('buildPatch: 案件表の方が大きければ申告値で下げない', () => {
  const cand = { name: 'A.B', experience_years: null, raw_profile: {} }
  const projects = [
    { start: '2006/01', end: '2025/12', techs: ['Java'] },   // 20年
  ]
  const { patch } = buildPatch(cand, {
    bodyFields: { experienceYears: 3 },
    attachment: { projects },
  })
  assert.equal(patch.experience_years, 20)
  assert.equal(patch.raw_profile._experience_source.source, 'projects')
})

// ── 雇用形態・商流（2026-08-10: Haiku に分けて出させるようにした）──
// 以前は「1社先個人事業主」のように商流と雇用形態が1つの文字列で来ており、
// MatchingPage の employmentType === '派遣社員' 完全一致が効かなくなるため fill 止まりだった
test('normEmploymentType: enum 以外は捨てる', () => {
  assert.equal(normEmploymentType('正社員'), '正社員')
  assert.equal(normEmploymentType('派遣社員'), '派遣社員')
  assert.equal(normEmploymentType('フリーランス'), 'フリーランス')
  assert.equal(normEmploymentType('1社先個人事業主'), null)   // 商流混在は弾く
  assert.equal(normEmploymentType('弊社正社員'), null)        // 寄せるのはモデルの仕事
  assert.equal(normEmploymentType(null), null)
})

test('normCommercialFlow: 自社 と N社先 だけ受け付ける', () => {
  assert.equal(normCommercialFlow('自社'), '自社')
  assert.equal(normCommercialFlow('1社先'), '1社先')
  assert.equal(normCommercialFlow('２社先'), '2社先')          // 全角
  assert.equal(normCommercialFlow('1社先個人事業主'), null)    // 雇用形態混在は弾く
  assert.equal(normCommercialFlow('一社下'), null)             // 寄せるのはモデルの仕事
  assert.equal(normCommercialFlow('10社先'), null)             // 非現実的
  assert.equal(normCommercialFlow(null), null)
})

test('buildPatch: 雇用形態は専用項目を優先し、商流は別項目に入る', () => {
  const cand = { name: 'A.B', raw_profile: {} }
  const { patch } = buildPatch(cand, {
    bodyFields: {
      employment: '1社先個人事業主',      // 生文字列（従来の項目）
      employmentType: 'フリーランス',      // enum（新項目）
      commercialFlow: '1社先',
    },
    attachment: null,
  })
  assert.equal(patch.raw_profile.employmentType, 'フリーランス')
  assert.equal(patch.raw_profile.commercialFlow, '1社先')
})

test('buildPatch: enum 外の雇用形態が来たら生文字列にフォールバック', () => {
  const cand = { name: 'A.B', raw_profile: {} }
  const { patch } = buildPatch(cand, {
    bodyFields: { employment: '弊社正社員', employmentType: 'よくわからない値' },
    attachment: null,
  })
  assert.equal(patch.raw_profile.employmentType, '弊社正社員')
})

// ── 本文のスキル年数（添付が取れなかったときのフォールバック）──
test('bodySkillYearsToMonths: 年を月に直し、異常値を捨てる', () => {
  assert.deepEqual(bodySkillYearsToMonths({ Java: 5, PHP: 3 }), { Java: 60, PHP: 36 })
  assert.deepEqual(bodySkillYearsToMonths({ Java: '10年' }), { Java: 120 })
  assert.deepEqual(bodySkillYearsToMonths({ Java: 0 }), null)      // 0年は捨てる
  assert.deepEqual(bodySkillYearsToMonths({ Java: 50 }), null)     // 40年超は読み違い
  assert.deepEqual(bodySkillYearsToMonths({}), null)
  assert.deepEqual(bodySkillYearsToMonths(null), null)
  assert.deepEqual(bodySkillYearsToMonths('Java 5年'), null)       // 形式違いは受けない
})

test('buildPatch: 経歴書が取れていれば本文のスキル年数で上書きしない', () => {
  const cand = { name: 'A.B', raw_profile: {} }
  const { patch } = buildPatch(cand, {
    bodyFields: { skillYears: { Java: 99 } },
    attachment: { projects: [{ start: '2020/01', end: '2021/12', techs: ['Java'] }], skill_years: { Java: 24 } },
  })
  assert.deepEqual(patch.raw_profile.skillYears, { Java: 24 })   // 経歴書由来が残る
})

test('buildPatch: 経歴書が無ければ本文のスキル年数を使う', () => {
  const cand = { name: 'A.B', raw_profile: {} }
  const { patch, changes } = buildPatch(cand, {
    bodyFields: { skillYears: { Java: 5 } },
    attachment: null,
  })
  assert.deepEqual(patch.raw_profile.skillYears, { Java: 60 })
  assert.ok(changes.some(c => c.startsWith('skillYears')))
})

// ── スキル年数は置き換えでなく足し合わせ（2026-12-02）──────────────────────
const CANON = new Map([
  ['java', 'Java'], ['mysql', 'MySQL'], ['postgresql', 'PostgreSQL'], ['sqlserver', 'SQL Server'],
  ['linux', 'Linux'], ['windows', 'Windows'], ['windowsserver', 'Windows Server'], ['springboot', 'Spring Boot'],
])

test('mergeSkillYears: 本文にあったスキルを消さない（KN: MySQL/PostgreSQL が消えた）', () => {
  const { out } = mergeSkillYears({ Java: 36, MySQL: 12, PostgreSQL: 5 }, { Java: 44, 'Spring Boot': 38 }, CANON)
  assert.deepEqual(out, { Java: 44, MySQL: 12, PostgreSQL: 5, 'Spring Boot': 38 })
})

test('mergeSkillYears: マスタに無い語（機器名・作業名）は捨てる（Ciel の K）', () => {
  const { out, dropped } = mergeSkillYears({}, { DIGA: 1, 'ミキサー': 1, '監視カメラ': 2, 'タスク': 3, WindowsServer: 1, 'Linux(RHEL8,9)': 1 }, CANON)
  assert.deepEqual(out, { 'Windows Server': 1, Linux: 1 })
  assert.deepEqual(dropped.sort(), ['DIGA', 'タスク', 'ミキサー', '監視カメラ'].sort())
})

test('mergeSkillYears: 表記ゆれは正式名に寄せて長い方', () => {
  const { out } = mergeSkillYears({ 'SQL Server': 21 }, { SQLServer: 6 }, CANON)
  assert.deepEqual(out, { 'SQL Server': 21 })
})

test('buildPatch: 2回目の校正は前回のAI値でなく regex の元の値に足す', () => {
  const cand = { name: 'A.B', raw_profile: { skillYears: { DIGA: 1, Java: 10 }, _regex_backup: { skillYears: { MySQL: 12 } } } }
  const { patch } = buildPatch(cand, { attachment: { projects: [], skill_years: { Java: 24 } } }, { skillCanon: CANON })
  assert.deepEqual(patch.raw_profile.skillYears, { MySQL: 12, Java: 24 })
})

// ── 氏名の妥当性（2026-08-10: 一覧に人名でないものが並んでいた実害）──
test('isUsableName: 本番に入っていた壊れた氏名を弾く', () => {
  // 正常系
  assert.equal(isUsableName('M.Y'), true)
  assert.equal(isUsableName('山田 太郎'), true)
  assert.equal(isUsableName('ＫＭＮ'), true)          // 全角英字は氏名として有効
  // 実際に本番の一覧に出ていたもの
  assert.equal(isUsableName('KM29蕨'), false)         // 年齢・駅名の巻き込み
  assert.equal(isUsableName('昭和３３年５月１３日'), false)  // 全角数字が \d をすり抜けていた
  assert.equal(isUsableName('オープン系'), false)      // スキル分類
  assert.equal(isUsableName('25_62_IY伊'), false)     // 経歴書ファイル名の管理番号
  assert.equal(isUsableName('不明'), false)           // 抽出失敗のフォールバック
  assert.equal(isUsableName('汎用系'), false)
  assert.equal(isUsableName('エンジニア'), false)
  assert.equal(isUsableName('ー'), false)             // 記号のみ
  assert.equal(isUsableName(''), false)
  assert.equal(isUsableName(null), false)
})
