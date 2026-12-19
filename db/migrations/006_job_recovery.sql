-- MBT Global Commerce: scheduled-job recovery
-- Counts attempts per job slot, so a job interrupted by a restart (or one that failed) can be
-- retried a bounded number of times, and only by one server at a time.
-- Additive only: existing rows get attempts = 1. Never edit this file once applied; add 007_... instead.

BEGIN;

ALTER TABLE job_runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 1 AND 10);

-- Finding runs left 'running' by a restart.
CREATE INDEX job_runs_running_idx ON job_runs(job, started_at) WHERE status = 'running';

COMMIT;
