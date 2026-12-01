-- notify-candidates を毎時 → 15分おきにする（2026-12-01 ユーザー承認）。
--
-- 理由: 通知の前に AI校正を待つようにした（notification_hold）。待たせた人は
-- ワーカーが5分サイクルで先に校正するが、通知が毎時だと校正が済んでも最大1時間届かない。
-- 15分おきなら遅れは15〜30分程度で済む。
-- 負荷: 1回の取得は必要な列だけ（5分おきで1.97MB/日だった実測値より小さい）。
--
-- ⚠ ジョブ名 notify-candidates-hourly は変えない（名前で参照しているスクリプト・文書がある）。
--    鍵を書かずに済むよう、cron.alter_job で間隔だけ変える。
-- 実行: npx supabase db query --linked --yes -f scripts/sql/notify_cron_15min.sql
-- 戻す: schedule を '0 * * * *' にして同じように流す

SELECT cron.alter_job(
  (SELECT jobid FROM cron.job WHERE jobname = 'notify-candidates-hourly'),
  schedule := '*/15 * * * *'
);

SELECT jobname, schedule, active::text AS active
FROM cron.job WHERE jobname = 'notify-candidates-hourly';
