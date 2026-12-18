-- 通知ルールに「働き方」の条件を足す（2026-12-18）
--
-- 出社週3日の案件（次世代SCM 全体PMO）向けの通知に、経歴に「フルリモート希望」と
-- 書いた人（NT・H.T）が入っていた。通知ルールに働き方の条件が無かったため。
-- 値は raw_profile.workStyleTag（リモート希望 / 併用可 / 常駐可）＝人材タブの Wifi 印・
-- 人材マップの絞りと同じ。空配列＝指定なし、中は OR。未取得（約44%）の扱いは include_unknown。
ALTER TABLE notification_rules
  ADD COLUMN IF NOT EXISTS work_styles text[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN notification_rules.work_styles IS
  '働き方（リモート希望/併用可/常駐可）。空=指定なし・中はOR。値は raw_profile.workStyleTag と同じ';

-- 次世代SCM 全体PMO案件（出社週3日）の3本は、リモート希望の人を外す
UPDATE notification_rules
   SET work_styles = ARRAY['併用可', '常駐可'], updated_at = now()
 WHERE id IN ('73d460be-903c-4dfb-868a-d87f4913b101',
              '232f70ab-a3d3-4496-9328-2031ca2f7f89',
              '23ff2aeb-3f4f-46bc-8307-f337660a2c9d');

SELECT label, work_styles FROM notification_rules WHERE data_env = 'prod' ORDER BY created_at DESC;
