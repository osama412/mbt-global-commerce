-- MBT Global Commerce: Stage 4
-- Emergency stop (one switch that halts all automated activity) and scheduled-job runs.
-- Never edit this file once applied; add 005_... instead.

BEGIN;

-- ---------------------------------------------------------------- operational switches
-- One row per switch. Only 'emergency_stop' exists: when active, Claude calls, scheduled jobs,
-- AI service runs and approval execution are refused until an owner resumes.
CREATE TABLE ops_flags (
  key         TEXT PRIMARY KEY CHECK (key IN ('emergency_stop')),
  active      BOOLEAN NOT NULL,
  reason      TEXT CHECK (reason IS NULL OR length(reason) <= 500),
  changed_by  TEXT,
  changed_at  TIMESTAMPTZ NOT NULL
);

-- ---------------------------------------------------------------- scheduled jobs
-- Each job runs at most once per slot (for example 'daily:2026-12-14'): the unique key makes
-- a restart or a second server instance skip work that has already started.
CREATE TABLE job_runs (
  id           BIGSERIAL PRIMARY KEY,
  job          TEXT NOT NULL CHECK (length(job) BETWEEN 1 AND 80),
  slot         TEXT NOT NULL CHECK (length(slot) BETWEEN 1 AND 80),
  status       TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'skipped')),
  started_at   TIMESTAMPTZ NOT NULL,
  finished_at  TIMESTAMPTZ,
  detail       TEXT CHECK (detail IS NULL OR length(detail) <= 2000),
  UNIQUE (job, slot),
  CHECK (finished_at IS NULL OR finished_at >= started_at)
);
CREATE INDEX job_runs_started_idx ON job_runs(started_at DESC);

-- Claude calls refused by the emergency stop are recorded too.
ALTER TABLE ai_runs DROP CONSTRAINT ai_runs_status_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_status_check
  CHECK (status IN ('succeeded', 'failed', 'refused', 'offline', 'invalid', 'budget_exceeded', 'stopped'));

COMMIT;
