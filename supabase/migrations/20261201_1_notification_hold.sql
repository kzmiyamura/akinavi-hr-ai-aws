-- 通知の前に AI校正を通すための「通知待ち」表（2026-12-01 ユーザー指示
-- 「メール通知する前に強制的にai校正を挟める？」）。
--
-- なぜ表が要るか:
--   常駐ワーカーは1日300人の上限を時刻で均して、新しい人から処理している。
--   本番実測（2026-12-01・直近3日・優先スキル持ち 859人）では校正済みが 216人だけで、
--   経歴書ありの人は 746人中545人が2時間たっても未校正だった。
--   通知側で「校正済みまで待つ」だけにすると、何時間も待つか、結局未校正で送ることになる。
--   通知に当たる人は1日数人（8月以降256人）しかいないので、
--   **この表に入った人だけワーカーが上限・順番を飛ばして先に校正する**。
--
-- 流れ:
--   1. notify-candidates がルールに合った未校正の人をここに入れ、送らずに待つ
--   2. ワーカーが毎サイクル最初にここを見て校正する（印 _llm_checked_at が付く）
--   3. 校正の PATCH で updated_at が進むので、次の通知で校正後の値でルールに照らし直す
--      （外れたら送らない）。待ち時間の上限（app_config.notify_llm_wait_min・既定90分）を
--      過ぎたら「AI校正未完了」と書いて送る＝取りこぼさない
--   4. 判定し終えた行は notify-candidates が消す。人材が消えれば CASCADE で消える
--
-- service_role 専用（anon には見せない。RLS 有効・ポリシー無し）。

CREATE TABLE IF NOT EXISTS notification_hold (
  candidate_id uuid PRIMARY KEY REFERENCES candidates(id) ON DELETE CASCADE,
  held_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE notification_hold ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON notification_hold FROM anon, authenticated;
