-- ============================================================================
-- FixIt — Cloud Architecture Option A Additive Schema & State Machine Extension
-- Preserves all existing tables, data, and RLS policies from migrations 0001-0003.
-- Adds support for:
--   1. Website-initiated pre-claim scan sessions (`waiting_for_agent`, nullable device_id)
--   2. Granular scan progress statuses (`collecting`, `uploading`, `processing`)
--   3. Structured Forward Chaining outputs (`risk_level`, `detected_facts`,
--      `recommendations`, `engine_version`, `engine_source`, `schema_version`)
--   4. Two-way single-use claim tokens (Website -> Agent URI & Agent -> Website)
--   5. Pre-claim guest session support bound safely to scan_session_id
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Extend public.guest_device_sessions for pre-claim website scan tracking
-- ----------------------------------------------------------------------------
ALTER TABLE public.guest_device_sessions
    ALTER COLUMN device_id DROP NOT NULL;

ALTER TABLE public.guest_device_sessions
    ADD COLUMN IF NOT EXISTS pending_scan_session_id UUID NULL;

CREATE INDEX IF NOT EXISTS idx_guest_device_sessions_pending_scan
    ON public.guest_device_sessions (pending_scan_session_id)
    WHERE pending_scan_session_id IS NOT NULL AND revoked_at IS NULL;

-- ----------------------------------------------------------------------------
-- 2. Extend public.diagnosis_jobs (scan_sessions) for Option A state machine
-- ----------------------------------------------------------------------------
ALTER TABLE public.diagnosis_jobs
    ALTER COLUMN device_id DROP NOT NULL;

ALTER TABLE public.diagnosis_jobs
    ADD COLUMN IF NOT EXISTS guest_session_id UUID NULL REFERENCES public.guest_device_sessions(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS telemetry_received_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS engine_version TEXT NULL,
    ADD COLUMN IF NOT EXISTS knowledge_base_version TEXT NULL,
    ADD COLUMN IF NOT EXISTS correlation_id TEXT NULL;

-- Replace inline/named status check constraint safely
DO $$
DECLARE
    v_constraint_name TEXT;
BEGIN
    SELECT c.conname
    INTO v_constraint_name
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    JOIN pg_namespace n ON t.relnamespace = n.oid
    WHERE n.nspname = 'public'
      AND t.relname = 'diagnosis_jobs'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%';

    IF v_constraint_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE public.diagnosis_jobs DROP CONSTRAINT %I', v_constraint_name);
    END IF;
END $$;

ALTER TABLE public.diagnosis_jobs
    ADD CONSTRAINT diagnosis_jobs_status_check
    CHECK (
        status IN (
            'pending',
            'waiting_for_agent',
            'claimed',
            'collecting',
            'uploading',
            'processing',
            'running',
            'completed',
            'failed',
            'expired',
            'cancelled'
        )
    );

CREATE INDEX IF NOT EXISTS idx_diagnosis_jobs_guest_created
    ON public.diagnosis_jobs (guest_session_id, created_at DESC)
    WHERE guest_session_id IS NOT NULL;

DROP INDEX IF EXISTS idx_diagnosis_jobs_expires;
CREATE INDEX IF NOT EXISTS idx_diagnosis_jobs_expires
    ON public.diagnosis_jobs (status, expires_at)
    WHERE status IN ('pending', 'waiting_for_agent', 'claimed', 'collecting', 'uploading', 'processing', 'running');

-- Keep authenticated direct insert policy tight (device_id required for direct table insert;
-- pre-claim waiting_for_agent scans go through create-scan Edge Function)
DROP POLICY IF EXISTS diagnosis_jobs_insert_own ON public.diagnosis_jobs;
CREATE POLICY diagnosis_jobs_insert_own ON public.diagnosis_jobs
    FOR INSERT TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND status = 'pending'
        AND device_id IS NOT NULL
        AND result_id IS NULL
        AND claimed_at IS NULL
        AND started_at IS NULL
        AND completed_at IS NULL
        AND error_code IS NULL
        AND error_message IS NULL
        AND EXISTS (
            SELECT 1
            FROM public.devices d
            WHERE d.id = device_id
              AND d.user_id = auth.uid()
              AND d.device_status <> 'revoked'
              AND d.revoked_at IS NULL
        )
    );

-- ----------------------------------------------------------------------------
-- 3. Extend public.diagnoses with risk_level, detected_facts, recommendations & engine metadata
-- ----------------------------------------------------------------------------
ALTER TABLE public.diagnoses
    ADD COLUMN IF NOT EXISTS risk_level TEXT NOT NULL DEFAULT 'rendah',
    ADD COLUMN IF NOT EXISTS detected_facts JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS recommendations JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS engine_version TEXT NULL,
    ADD COLUMN IF NOT EXISTS engine_source TEXT NOT NULL DEFAULT 'local_agent',
    ADD COLUMN IF NOT EXISTS schema_version TEXT NOT NULL DEFAULT '1.0';

ALTER TABLE public.diagnoses
    DROP CONSTRAINT IF EXISTS diagnoses_risk_level_check;

ALTER TABLE public.diagnoses
    ADD CONSTRAINT diagnoses_risk_level_check
    CHECK (risk_level IN ('kritis', 'tinggi', 'sedang', 'rendah', 'unknown'));

ALTER TABLE public.diagnoses
    DROP CONSTRAINT IF EXISTS diagnoses_engine_source_check;

ALTER TABLE public.diagnoses
    ADD CONSTRAINT diagnoses_engine_source_check
    CHECK (engine_source IN ('edge_function', 'local_agent', 'web_client'));

CREATE INDEX IF NOT EXISTS idx_diagnoses_risk_level
    ON public.diagnoses (risk_level, diagnosed_at DESC);

-- ----------------------------------------------------------------------------
-- 4. Extend public.device_claim_tokens for two-way claiming (Website <-> Agent)
-- ----------------------------------------------------------------------------
ALTER TABLE public.device_claim_tokens
    ALTER COLUMN device_id DROP NOT NULL;

ALTER TABLE public.device_claim_tokens
    ADD COLUMN IF NOT EXISTS initiated_by TEXT NOT NULL DEFAULT 'agent',
    ADD COLUMN IF NOT EXISTS scan_session_id UUID NULL REFERENCES public.diagnosis_jobs(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS issuer_user_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS guest_session_id UUID NULL REFERENCES public.guest_device_sessions(id) ON DELETE SET NULL;

ALTER TABLE public.device_claim_tokens
    DROP CONSTRAINT IF EXISTS device_claim_tokens_initiated_by_check;

ALTER TABLE public.device_claim_tokens
    ADD CONSTRAINT device_claim_tokens_initiated_by_check
    CHECK (initiated_by IN ('agent', 'website'));

ALTER TABLE public.device_claim_tokens
    DROP CONSTRAINT IF EXISTS device_claim_tokens_target_check;

ALTER TABLE public.device_claim_tokens
    ADD CONSTRAINT device_claim_tokens_target_check
    CHECK (device_id IS NOT NULL OR initiated_by = 'website');

CREATE INDEX IF NOT EXISTS idx_device_claim_tokens_scan_session
    ON public.device_claim_tokens (scan_session_id)
    WHERE scan_session_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 5. Update claim_next_diagnosis_job & expire_stale_jobs_and_devices (Service-Role Only)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_next_diagnosis_job(p_device_id UUID)
RETURNS SETOF public.diagnosis_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_job_id UUID;
BEGIN
    UPDATE public.diagnosis_jobs
    SET status = 'expired',
        completed_at = NOW(),
        error_code = COALESCE(error_code, 'JOB_EXPIRED'),
        error_message = COALESCE(error_message, 'Permintaan diagnosis kedaluwarsa sebelum diambil oleh Agent.'),
        updated_at = NOW()
    WHERE device_id = p_device_id
      AND status IN ('pending', 'waiting_for_agent')
      AND expires_at <= NOW();

    SELECT j.id
    INTO v_job_id
    FROM public.diagnosis_jobs j
    WHERE j.device_id = p_device_id
      AND j.status IN ('pending', 'waiting_for_agent')
      AND j.expires_at > NOW()
    ORDER BY j.requested_at ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1;

    IF v_job_id IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    UPDATE public.diagnosis_jobs
    SET status = 'claimed',
        claimed_at = COALESCE(claimed_at, NOW()),
        updated_at = NOW()
    WHERE id = v_job_id
    RETURNING *;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_next_diagnosis_job(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_diagnosis_job(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.expire_stale_jobs_and_devices()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_count INTEGER := 0;
    v_step INTEGER := 0;
BEGIN
    UPDATE public.diagnosis_jobs
    SET status = 'expired',
        completed_at = NOW(),
        error_code = COALESCE(error_code, 'JOB_EXPIRED'),
        error_message = COALESCE(error_message, 'Permintaan diagnosis melewati batas waktu tunggu Agent.'),
        updated_at = NOW()
    WHERE status IN ('pending', 'waiting_for_agent')
      AND expires_at <= NOW();
    GET DIAGNOSTICS v_step = ROW_COUNT;
    v_count := v_count + v_step;

    UPDATE public.devices
    SET is_online = FALSE,
        device_status = CASE WHEN device_status = 'active' THEN 'offline' ELSE device_status END,
        updated_at = NOW()
    WHERE is_online = TRUE
      AND device_status <> 'revoked'
      AND last_seen_at < NOW() - (GREATEST(heartbeat_timeout_seconds, 30) * INTERVAL '1 second');
    GET DIAGNOSTICS v_step = ROW_COUNT;
    v_count := v_count + v_step;

    RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_stale_jobs_and_devices() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_stale_jobs_and_devices() TO service_role;

-- ----------------------------------------------------------------------------
-- 6. Ensure credential/session/token tables stay locked from anon & authenticated
-- ----------------------------------------------------------------------------
REVOKE ALL ON public.device_credentials FROM anon, authenticated;
REVOKE ALL ON public.device_claim_tokens FROM anon, authenticated;
REVOKE ALL ON public.guest_device_sessions FROM anon, authenticated;
