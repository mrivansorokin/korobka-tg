-- Run this once in Supabase SQL Editor after deploying korobka-bot Edge Function.
-- Replace <PROJECT_REF> and <CRON_SECRET> with your real values.

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'korobka-exact-reminders') THEN
    PERFORM cron.unschedule('korobka-exact-reminders');
  END IF;
END $$;

SELECT cron.schedule(
  'korobka-exact-reminders',
  '*/15 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://<PROJECT_REF>.supabase.co/functions/v1/korobka-bot/cron',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', '<CRON_SECRET>'
    ),
    body := '{}'::jsonb
  );
  $$
);
