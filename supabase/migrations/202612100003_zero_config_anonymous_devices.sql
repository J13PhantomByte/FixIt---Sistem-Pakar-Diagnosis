-- ============================================================================
-- FixIt — Zero-Config Anonymous Devices, Short-Lived Claim Tokens & Guest Sessions
-- Additive migration preserving all prior schemas and RLS invariants.
-- Allows unauthenticated local Agent registration, automatic browser claiming,
-- isolated browser-scoped guest sessions, and optional account linking.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Allow anonymous (unclaimed / guest-claimed) devices, jobs, and diagnoses
--    Note: PostgreSQL RLS policies use `auth.uid() = user_id`, which safely
--    evaluates to NULL (false) whenever user_id IS NULL.
-- ----------------------------------------------------------------------------
ALTER TABLE public.devices
    ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.diagnoses
    ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.diagnosis_jobs
    ALTER COLUMN user_id DROP NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. Extend public.devices with persistent UUID, claim status & latest telemetry
-- ----------------------------------------------------------------------------
ALTER TABLE public.devices
    ADD COLUMN IF NOT EXISTS device_uuid UUID NULL,
    ADD COLUMN IF NOT EXISTS claim_status TEXT NOT NULL DEFAULT 'unclaimed',
    ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS latest_telemetry JSONB NULL,
    ADD COLUMN IF NOT EXISTS latest_telemetry_at TIMESTAMPTZ NULL;

ALTER TABLE public.devices
    DROP CONSTRAINT IF EXISTS devices_claim_status_check;

ALTER TABLE public.devices
    ADD CONSTRAINT devices_claim_status_check
    CHECK (claim_status IN ('unclaimed', 'guest_claimed', 'account_linked'));

-- Backfill existing authenticated-user devices accurately
UPDATE public.devices
SET claim_status = 'account_linked',
    claimed_at = COALESCE(claimed_at, paired_at, created_at)
WHERE user_id IS NOT NULL
  AND claim_status = 'unclaimed';

-- Prevent duplicate active device registrations for the same persistent UUID
-- while allowing a revoked device UUID to be re-registered cleanly as a fresh record
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_active_device_uuid
    ON public.devices (device_uuid)
    WHERE device_uuid IS NOT NULL AND device_status <> 'revoked';

-- ----------------------------------------------------------------------------
-- 3. Track credential rotation timestamps on public.device_credentials
-- ----------------------------------------------------------------------------
ALTER TABLE public.device_credentials
    ADD COLUMN IF NOT EXISTS rotated_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ NULL;

-- ----------------------------------------------------------------------------
-- 4. Short-lived, single-use browser claim tokens (hashed, server-only)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.device_claim_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ NULL,
    claimed_mode TEXT NULL CHECK (claimed_mode IN ('guest_claimed', 'account_linked')),
    claimed_by_user_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_device_claim_tokens_device
    ON public.device_claim_tokens (device_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_device_claim_tokens_expires
    ON public.device_claim_tokens (expires_at)
    WHERE used_at IS NULL;

REVOKE ALL ON public.device_claim_tokens FROM anon, authenticated;
ALTER TABLE public.device_claim_tokens ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 5. Browser-scoped anonymous guest sessions (hashed, strictly single-device)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guest_device_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    session_token_hash TEXT NOT NULL UNIQUE,
    realtime_topic TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
    revoked_at TIMESTAMPTZ NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_guest_device_sessions_device
    ON public.guest_device_sessions (device_id, created_at DESC)
    WHERE revoked_at IS NULL;

REVOKE ALL ON public.guest_device_sessions FROM anon, authenticated;
ALTER TABLE public.guest_device_sessions ENABLE ROW LEVEL SECURITY;
