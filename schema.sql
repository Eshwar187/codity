-- Enable UUID generation
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Drop existing tables/types if they exist (for clean rebuilds if needed)
DROP TABLE IF EXISTS dead_letter_queue CASCADE;
DROP TABLE IF EXISTS job_logs CASCADE;
DROP TABLE IF EXISTS job_executions CASCADE;
DROP TABLE IF EXISTS worker_heartbeats CASCADE;
DROP TABLE IF EXISTS workers CASCADE;
DROP TABLE IF EXISTS scheduled_jobs CASCADE;
DROP TABLE IF EXISTS jobs CASCADE;
DROP TABLE IF EXISTS queues CASCADE;
DROP TABLE IF EXISTS retry_policies CASCADE;
DROP TABLE IF EXISTS projects CASCADE;
DROP TABLE IF EXISTS users CASCADE;
DROP TABLE IF EXISTS organizations CASCADE;

-- 1. Organizations (Tenant boundary)
CREATE TABLE organizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Users
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    email VARCHAR(255) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(50) NOT NULL DEFAULT 'Member', -- Owner, Admin, Member, Viewer
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_users_email ON users(email);

-- 3. Projects
CREATE TABLE projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    api_key_hash VARCHAR(255) NOT NULL, -- Hashed API key for worker/service auth
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_projects_org_id ON projects(org_id);

-- 4. Retry Policies
CREATE TABLE retry_policies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    strategy VARCHAR(50) NOT NULL, -- fixed, linear, exponential
    base_delay_ms INTEGER NOT NULL DEFAULT 1000,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    max_delay_ms INTEGER NOT NULL DEFAULT 60000,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Queues
CREATE TABLE queues (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    retry_policy_id UUID REFERENCES retry_policies(id) ON DELETE SET NULL,
    name VARCHAR(255) NOT NULL,
    is_paused BOOLEAN NOT NULL DEFAULT FALSE,
    concurrency_limit INTEGER NOT NULL DEFAULT 5,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(project_id, name)
);
CREATE INDEX idx_queues_project_paused ON queues(project_id, is_paused);

-- 6. Jobs (Core / Hot table)
CREATE TABLE jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    queue_id UUID NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
    status VARCHAR(50) NOT NULL DEFAULT 'queued', -- queued, claimed, running, completed, failed, retrying
    priority INTEGER NOT NULL DEFAULT 0,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    idempotency_key VARCHAR(255),
    run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    claimed_by UUID, -- worker_id
    claimed_at TIMESTAMPTZ,
    attempt_count INTEGER NOT NULL DEFAULT 0, -- denormalized counter
    max_attempts INTEGER NOT NULL DEFAULT 3,
    error_message TEXT,
    batch_id UUID, -- Optional field to group batch submissions
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

-- Unique index for idempotency key scoped to queue
CREATE UNIQUE INDEX idx_jobs_idempotency ON jobs(queue_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Claim-query index (Composite covering index for SELECT FOR UPDATE SKIP LOCKED)
CREATE INDEX idx_jobs_claim_query ON jobs(queue_id, status, priority DESC, run_at ASC);

-- 7. Scheduled Jobs (Cron-based triggers)
CREATE TABLE scheduled_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    queue_id UUID NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    cron_expression VARCHAR(255) NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    next_run_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_scheduled_jobs_scan ON scheduled_jobs(next_run_at, is_active);

-- 8. Workers (Heartbeat table)
CREATE TABLE workers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(255) NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'online', -- online, draining, offline
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    current_load INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_workers_heartbeat ON workers(last_heartbeat_at);

-- 9. Worker Heartbeats
CREATE TABLE worker_heartbeats (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    worker_id UUID NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
    timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    load INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_worker_heartbeats_lookup ON worker_heartbeats(worker_id, timestamp DESC);

-- 10. Job Executions (Attempt audit log)
CREATE TABLE job_executions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    worker_id UUID REFERENCES workers(id) ON DELETE SET NULL,
    attempt_number INTEGER NOT NULL,
    status VARCHAR(50) NOT NULL, -- running, completed, failed
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. Job Logs
CREATE TABLE job_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_execution_id UUID NOT NULL REFERENCES job_executions(id) ON DELETE CASCADE,
    log_level VARCHAR(50) NOT NULL DEFAULT 'info', -- info, warn, error
    message TEXT NOT NULL,
    timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_job_logs_fetch ON job_logs(job_execution_id, timestamp ASC);

-- 12. Dead Letter Queue (Manual requeue store)
CREATE TABLE dead_letter_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    queue_id UUID NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
    payload_snapshot JSONB NOT NULL,
    failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    final_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------
-- TRIGGERS & FUNCTIONS
-- ----------------------------------------------------

-- Trigger function 1: Sync jobs.attempt_count from job_executions
CREATE OR REPLACE FUNCTION sync_job_attempt_count()
RETURNS TRIGGER AS $$
BEGIN
    UPDATE jobs
    SET attempt_count = (
        SELECT COALESCE(MAX(attempt_number), 0)
        FROM job_executions
        WHERE job_id = COALESCE(NEW.job_id, OLD.job_id)
    )
    WHERE id = COALESCE(NEW.job_id, OLD.job_id);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_sync_job_attempt_count
AFTER INSERT OR UPDATE OR DELETE ON job_executions
FOR EACH ROW
EXECUTE FUNCTION sync_job_attempt_count();

-- Trigger function 2: Sync workers.last_heartbeat_at from worker_heartbeats
CREATE OR REPLACE FUNCTION sync_worker_last_heartbeat()
RETURNS TRIGGER AS $$
BEGIN
    UPDATE workers
    SET last_heartbeat_at = NEW.timestamp,
        current_load = NEW.load
    WHERE id = NEW.worker_id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_sync_worker_last_heartbeat
AFTER INSERT ON worker_heartbeats
FOR EACH ROW
EXECUTE FUNCTION sync_worker_last_heartbeat();

-- Notify Function for Real-time Pub/Sub
CREATE OR REPLACE FUNCTION notify_job_update()
RETURNS TRIGGER AS $$
DECLARE
    payload JSON;
BEGIN
    payload = json_build_object(
        'table', TG_TABLE_NAME,
        'action', TG_OP,
        'data', COALESCE(row_to_json(NEW), row_to_json(OLD))
    );
    PERFORM pg_notify('job_updates', payload::text);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply notify triggers on main dashboard tables
CREATE TRIGGER trg_notify_jobs
AFTER INSERT OR UPDATE OR DELETE ON jobs
FOR EACH ROW EXECUTE FUNCTION notify_job_update();

CREATE TRIGGER trg_notify_queues
AFTER INSERT OR UPDATE OR DELETE ON queues
FOR EACH ROW EXECUTE FUNCTION notify_job_update();

CREATE TRIGGER trg_notify_workers
AFTER INSERT OR UPDATE OR DELETE ON workers
FOR EACH ROW EXECUTE FUNCTION notify_job_update();
