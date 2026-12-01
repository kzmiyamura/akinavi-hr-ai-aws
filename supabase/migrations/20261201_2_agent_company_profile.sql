-- 取引先ごとの「どんな人材を出してくるか」（2026-12-01 ユーザー指示
-- 「会社が提案してくる人材とか。解析して会社一覧にメモ持たせれる？」「何の人材が強いとか書いてない」）。
--
-- agent_company_stats ビューは live の人材（7日保持）から数えるので、
-- 得意スキルのような「長く見ないと分からない傾向」は出せない。
-- 控え（ローカル・90日）から scripts/agent_company_profiles.mjs が毎晩計算して書き込む。
--   profile      … 数値一式（人数・年齢・経験・単価・得意/少ないスキル…）
--   profile_memo … 人が読む1段落
--   profile_at   … 計算した時刻。人が書く memo 列とは分けてある（上書きしない）
--
-- 1社あたり数百バイト×約140社。会社管理を開いたときだけ読む。

ALTER TABLE agent_companies
  ADD COLUMN IF NOT EXISTS profile jsonb,
  ADD COLUMN IF NOT EXISTS profile_memo text,
  ADD COLUMN IF NOT EXISTS profile_at timestamptz;
