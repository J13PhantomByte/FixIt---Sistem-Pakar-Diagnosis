-- ============================================================================
-- FixIt — Cloud Job Queue, Separated Device Credentials & Heartbeat Migration
-- Additive migration preserving 202612100001_initial_fixit_schema.sql safely.
-- Enables pure HTTPS cloud orchestration between Website <-> Supabase <-> Agent.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Extend public.devices with heartbeat & metadata fields
-- ----------------------------------------------------------------------------
ALTER TABLE public.devices
    ADD COLUMN IF NOT EXISTS processor_name TEXT NULL,
    ADD COLUMN IF NOT EXISTS paired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS is_online BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS heartbeat_timeout_seconds INTEGER NOT NULL DEFAULT 60;

ALTER TABLE public.devices
    DROP CONSTRAINT IF EXISTS devices_device_status_check;

ALTER TABLE public.devices
    ADD CONSTRAINT devices_device_status_check
    CHECK (device_status IN ('active', 'offline', 'revoked'));

UPDATE public.devices
SET paired_at = COALESCE(paired_at, created_at)
WHERE paired_at IS DISTINCT FROM created_at AND paired_at > created_at;

-- ----------------------------------------------------------------------------
-- 2. Dedicated public.device_credentials table (no anon/authenticated access)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.device_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    credential_hash TEXT NOT NULL UNIQUE,
    credential_version INTEGER NOT NULL DEFAULT 1,
    expires_at TIMESTAMPTZ NULL,
    revoked_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_device_credentials_device_active
    ON public.device_credentials (device_id, created_at DESC)
    WHERE revoked_at IS NULL;

-- Backfill existing device_token_hash credentials seamlessly without invalidating active agents
INSERT INTO public.device_credentials (device_id, credential_hash, credential_version, revoked_at, created_at)
SELECT
    d.id,
    d.device_token_hash,
    1,
    d.revoked_at,
    d.created_at
FROM public.devices d
WHERE d.device_token_hash IS NOT NULL
  AND LENGTH(TRIM(d.device_token_hash)) > 0
ON CONFLICT (credential_hash) DO NOTHING;

REVOKE ALL ON public.device_credentials FROM anon, authenticated;
ALTER TABLE public.device_credentials ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 3. Cloud Diagnosis Jobs Queue (Website requests -> Agent polls & executes)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.diagnosis_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    category_id TEXT NULL,
    requested_symptoms JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'claimed', 'running', 'completed', 'failed', 'expired', 'cancelled')),
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    claimed_at TIMESTAMPTZ NULL,
    started_at TIMESTAMPTZ NULL,
    completed_at TIMESTAMPTZ NULL,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '10 minutes'),
    result_id UUID NULL REFERENCES public.diagnoses(id) ON DELETE SET NULL,
    error_code TEXT NULL,
    error_message TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_diagnosis_jobs_updated_at ON public.diagnosis_jobs;
CREATE TRIGGER trg_diagnosis_jobs_updated_at
    BEFORE UPDATE ON public.diagnosis_jobs
    FOR EACH ROW
    EXECUTE FUNCTION public.set_updated_at();

CREATE INDEX IF NOT EXISTS idx_diagnosis_jobs_device_pending
    ON public.diagnosis_jobs (device_id, status, requested_at ASC);

CREATE INDEX IF NOT EXISTS idx_diagnosis_jobs_user_created
    ON public.diagnosis_jobs (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_diagnosis_jobs_expires
    ON public.diagnosis_jobs (status, expires_at)
    WHERE status IN ('pending', 'claimed');

REVOKE ALL ON public.diagnosis_jobs FROM anon;
ALTER TABLE public.diagnosis_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS diagnosis_jobs_select_own ON public.diagnosis_jobs;
CREATE POLICY diagnosis_jobs_select_own ON public.diagnosis_jobs
    FOR SELECT TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS diagnosis_jobs_insert_own ON public.diagnosis_jobs;
CREATE POLICY diagnosis_jobs_insert_own ON public.diagnosis_jobs
    FOR INSERT TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND status = 'pending'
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
-- 4. Link public.diagnoses -> job_id & tighten web client direct insert RLS
-- ----------------------------------------------------------------------------
ALTER TABLE public.diagnoses
    ADD COLUMN IF NOT EXISTS job_id UUID NULL REFERENCES public.diagnosis_jobs(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_diagnoses_job_id
    ON public.diagnoses (job_id)
    WHERE job_id IS NOT NULL;

-- Website browser clients may only directly insert manual web-only diagnoses (device_id IS NULL, job_id IS NULL).
-- All local_agent & job-linked diagnoses must pass through authenticated Edge Functions using device_credentials.
DROP POLICY IF EXISTS diagnoses_insert_manual_own ON public.diagnoses;
CREATE POLICY diagnoses_insert_manual_own ON public.diagnoses
    FOR INSERT TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND source_type = 'manual'
        AND device_id IS NULL
        AND job_id IS NULL
    );

-- ----------------------------------------------------------------------------
-- 5. Atomic Job Claiming & Stale Expiration Helper Functions (Service-Role Only)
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
    -- Expire stale unclaimed pending jobs for this device
    UPDATE public.diagnosis_jobs
    SET status = 'expired',
        completed_at = NOW(),
        error_code = COALESCE(error_code, 'JOB_EXPIRED'),
        error_message = COALESCE(error_message, 'Permintaan diagnosis kedaluwarsa sebelum diambil oleh Agent.'),
        updated_at = NOW()
    WHERE device_id = p_device_id
      AND status = 'pending'
      AND expires_at <= NOW();

    -- Atomically claim the oldest valid pending job without race conditions
    SELECT j.id
    INTO v_job_id
    FROM public.diagnosis_jobs j
    WHERE j.device_id = p_device_id
      AND j.status = 'pending'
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
        claimed_at = NOW(),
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
    WHERE status = 'pending'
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
-- 6. Add diagnosis_jobs to Realtime Publication (idempotent)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pg_publication.pubname = 'supabase_realtime') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'diagnosis_jobs'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.diagnosis_jobs;
        END IF;
    END IF;
END $$;
