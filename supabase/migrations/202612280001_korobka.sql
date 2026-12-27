-- Korobka 2.0 schema for Supabase Postgres
-- Safe to run multiple times (idempotent).

CREATE TABLE IF NOT EXISTS public.korobka_users (
  chat_id BIGINT PRIMARY KEY,
  tz_offset_min INTEGER NOT NULL DEFAULT 180,
  morning_mode TEXT NOT NULL DEFAULT 'habit' CHECK (morning_mode IN ('habit', 'gentle', 'urgent_only')),
  morning_done_date TEXT,
  morning_skip_date TEXT,
  morning_last_ping_date TEXT,
  morning_last_ping_slot TEXT,
  streak_days INTEGER NOT NULL DEFAULT 0,
  streak_last_date TEXT,
  urgent_ping_date TEXT,
  urgent_ping_slots TEXT NOT NULL DEFAULT '',
  ai_key TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.korobka_tasks (
  chat_id BIGINT NOT NULL REFERENCES public.korobka_users(chat_id) ON DELETE CASCADE,
  id BIGINT NOT NULL,
  title TEXT NOT NULL,
  bucket TEXT NOT NULL DEFAULT 'inbox',
  due_date TEXT,
  is_done BOOLEAN NOT NULL DEFAULT FALSE,
  is_priority BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL,
  done_at TEXT,
  category TEXT,
  assignee TEXT,
  start_time TEXT,
  duration_min INTEGER NOT NULL DEFAULT 60,
  reward TEXT,
  trash_reason TEXT,
  reminded_time_key TEXT,
  snoozed_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chat_id, id)
);

CREATE INDEX IF NOT EXISTS idx_korobka_tasks_lookup
  ON public.korobka_tasks (chat_id, bucket, is_done);

CREATE INDEX IF NOT EXISTS idx_korobka_tasks_snooze
  ON public.korobka_tasks (snoozed_until)
  WHERE snoozed_until IS NOT NULL AND is_done = FALSE;

ALTER TABLE public.korobka_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.korobka_tasks ENABLE ROW LEVEL SECURITY;
-- No anon/public policies: only service_role inside the Edge Function reads/writes.

-- =========================================================================
-- Optional exact-minute cron template (run separately via SQL editor once
-- Edge Function is deployed and secrets are set; see supabase/setup_cron.sql)
-- =========================================================================
-- CREATE EXTENSION IF NOT EXISTS pg_cron;
-- CREATE EXTENSION IF NOT EXISTS pg_net;
-- SELECT cron.schedule(
--   'korobka-exact-reminders',
--   '*/15 * * * *',
--   $$
--   SELECT net.http_post(
--     url := 'https://<PROJECT_REF>.supabase.co/functions/v1/korobka-bot/cron',
--     headers := jsonb_build_object(
--       'Content-Type', 'application/json',
--       'x-cron-secret', '<CRON_SECRET>'
--     ),
--     body := '{}'::jsonb
--   );
--   $$
-- );
