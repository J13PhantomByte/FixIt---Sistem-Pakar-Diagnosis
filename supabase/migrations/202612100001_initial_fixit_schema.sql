-- ============================================================================
-- FixIt — Full Supabase PostgreSQL Schema & Row Level Security (RLS) Migration
-- Authoritative cloud database for Supabase Auth profiles, paired devices,
-- pairing codes, synced local-agent diagnoses, and manual web diagnoses.
-- Note: Forward Chaining rule evaluation runs exclusively locally in Python/TS.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Helper function for updated_at timestamps
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 1. User Profiles (1:1 with auth.users; replaces custom password tables)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    display_name TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_profiles_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_updated_at
    BEFORE UPDATE ON public.profiles
    FOR EACH ROW
    EXECUTE FUNCTION public.set_updated_at();

-- Automatically provision profile row when a user signs up via Supabase Auth
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_display_name TEXT;
BEGIN
    v_display_name := NULLIF(TRIM(COALESCE(NEW.raw_user_meta_data ->> 'display_name', '')), '');
    IF v_display_name IS NULL THEN
        v_display_name := NULLIF(TRIM(split_part(COALESCE(NEW.email, ''), '@', 1)), '');
    END IF;
    IF v_display_name IS NULL THEN
        v_display_name := 'Pengguna FixIt';
    END IF;

    INSERT INTO public.profiles (id, display_name, avatar_url)
    VALUES (
        NEW.id,
        LEFT(v_display_name, 100),
        NULLIF(TRIM(COALESCE(NEW.raw_user_meta_data ->> 'avatar_url', '')), '')
    )
    ON CONFLICT (id) DO NOTHING;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_new_user();

-- ----------------------------------------------------------------------------
-- 2. Paired Devices (Windows .exe Diagnostic Agent)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    device_name TEXT NOT NULL,
    operating_system TEXT NOT NULL DEFAULT 'Windows',
    os_family TEXT NOT NULL DEFAULT 'windows',
    os_version TEXT NOT NULL DEFAULT '',
    architecture TEXT NOT NULL DEFAULT 'AMD64',
    hostname TEXT NOT NULL DEFAULT 'unknown-host',
    agent_version TEXT NOT NULL DEFAULT '1.1.0',
    device_status TEXT NOT NULL DEFAULT 'active' CHECK (device_status IN ('active', 'revoked')),
    device_token_hash TEXT UNIQUE,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_sync_at TIMESTAMPTZ NULL,
    revoked_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_devices_updated_at ON public.devices;
CREATE TRIGGER trg_devices_updated_at
    BEFORE UPDATE ON public.devices
    FOR EACH ROW
    EXECUTE FUNCTION public.set_updated_at();

CREATE INDEX IF NOT EXISTS idx_devices_user_created
    ON public.devices (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_devices_token_hash
    ON public.devices (device_token_hash)
    WHERE device_token_hash IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. Single-Use Device Pairing Codes (hashed, short-lived)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.device_pairings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    device_id UUID NULL REFERENCES public.devices(id) ON DELETE SET NULL,
    device_label TEXT NULL,
    pairing_code_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_device_pairings_user_expires
    ON public.device_pairings (user_id, expires_at DESC);

-- ----------------------------------------------------------------------------
-- 4. Diagnoses Header Records
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.diagnoses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    device_id UUID NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    idempotency_key TEXT NULL,
    category_id TEXT NULL,
    source_type TEXT NOT NULL DEFAULT 'local_agent'
        CHECK (source_type IN ('local_agent', 'manual', 'telemetry')),
    diagnosis_status TEXT NOT NULL,
    diagnosis_summary TEXT NOT NULL,
    confidence_score NUMERIC(5, 1) NOT NULL DEFAULT 0.0,
    top_conclusion TEXT NULL,
    agent_version TEXT NULL,
    knowledge_base_version TEXT NULL,
    collected_facts JSONB NOT NULL DEFAULT '[]'::jsonb,
    evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
    unsupported_sensors JSONB NOT NULL DEFAULT '[]'::jsonb,
    telemetry_snapshot JSONB NULL,
    inference_trace JSONB NOT NULL DEFAULT '[]'::jsonb,
    diagnosed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    synced_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_diagnoses_device_idempotency
    ON public.diagnoses (device_id, idempotency_key)
    WHERE device_id IS NOT NULL AND idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_diagnoses_user_diagnosed
    ON public.diagnoses (user_id, diagnosed_at DESC);

CREATE INDEX IF NOT EXISTS idx_diagnoses_device_diagnosed
    ON public.diagnoses (device_id, diagnosed_at DESC)
    WHERE device_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 5. Diagnosis Symptoms & Telemetry Facts
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.diagnosis_symptoms (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    diagnosis_id UUID NOT NULL REFERENCES public.diagnoses(id) ON DELETE CASCADE,
    symptom_code TEXT NOT NULL,
    symptom_name TEXT NOT NULL,
    description TEXT NULL,
    detected_value TEXT NULL,
    is_unknown BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_diagnosis_symptoms_diag
    ON public.diagnosis_symptoms (diagnosis_id);

-- ----------------------------------------------------------------------------
-- 6. Diagnosis Rule Results & Solutions (Ranked Forward Chaining Output)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.diagnosis_results (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    diagnosis_id UUID NOT NULL REFERENCES public.diagnoses(id) ON DELETE CASCADE,
    rule_code TEXT NOT NULL,
    title TEXT NOT NULL,
    category_id TEXT NOT NULL,
    category_name TEXT NOT NULL,
    suspected_cause TEXT NOT NULL,
    recommendation TEXT NOT NULL,
    solutions JSONB NOT NULL DEFAULT '[]'::jsonb,
    priority TEXT NOT NULL DEFAULT 'sedang',
    match_type TEXT NOT NULL,
    match_label TEXT NOT NULL,
    match_percentage NUMERIC(5, 1) NOT NULL,
    matched_count INTEGER NOT NULL,
    total_conditions INTEGER NOT NULL,
    matched_symptoms JSONB NOT NULL DEFAULT '[]'::jsonb,
    missing_symptoms JSONB NOT NULL DEFAULT '[]'::jsonb,
    reason TEXT NOT NULL,
    derived_fact TEXT NOT NULL,
    rank_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_diagnosis_results_diag_rank
    ON public.diagnosis_results (diagnosis_id, rank_order ASC);

-- ----------------------------------------------------------------------------
-- 7. Column-Level Credential Protection & Row Level Security (RLS)
-- ----------------------------------------------------------------------------
REVOKE ALL ON public.profiles FROM anon;
REVOKE ALL ON public.devices FROM anon;
REVOKE ALL ON public.device_pairings FROM anon;
REVOKE ALL ON public.diagnoses FROM anon;
REVOKE ALL ON public.diagnosis_symptoms FROM anon;
REVOKE ALL ON public.diagnosis_results FROM anon;

REVOKE SELECT (device_token_hash) ON public.devices FROM anon, authenticated;
REVOKE SELECT (pairing_code_hash) ON public.device_pairings FROM anon, authenticated;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.device_pairings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.diagnoses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.diagnosis_symptoms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.diagnosis_results ENABLE ROW LEVEL SECURITY;

-- Profiles: users read and update only their own profile
DROP POLICY IF EXISTS profiles_select_own ON public.profiles;
CREATE POLICY profiles_select_own ON public.profiles
    FOR SELECT TO authenticated
    USING (auth.uid() = id);

DROP POLICY IF EXISTS profiles_insert_own ON public.profiles;
CREATE POLICY profiles_insert_own ON public.profiles
    FOR INSERT TO authenticated
    WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS profiles_update_own ON public.profiles;
CREATE POLICY profiles_update_own ON public.profiles
    FOR UPDATE TO authenticated
    USING (auth.uid() = id)
    WITH CHECK (auth.uid() = id);

-- Devices: users can read only their own devices (pairing/status/revocation handled via Edge Functions)
DROP POLICY IF EXISTS devices_select_own ON public.devices;
CREATE POLICY devices_select_own ON public.devices
    FOR SELECT TO authenticated
    USING (auth.uid() = user_id);

-- Device pairings: users can read only their own pairing status metadata
DROP POLICY IF EXISTS device_pairings_select_own ON public.device_pairings;
CREATE POLICY device_pairings_select_own ON public.device_pairings
    FOR SELECT TO authenticated
    USING (auth.uid() = user_id);

-- Diagnoses: users can read and delete only their own diagnoses;
-- authenticated web clients may insert manual diagnoses owned by themselves.
DROP POLICY IF EXISTS diagnoses_select_own ON public.diagnoses;
CREATE POLICY diagnoses_select_own ON public.diagnoses
    FOR SELECT TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS diagnoses_insert_manual_own ON public.diagnoses;
CREATE POLICY diagnoses_insert_manual_own ON public.diagnoses
    FOR INSERT TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND source_type IN ('manual', 'telemetry')
        AND (
            device_id IS NULL
            OR EXISTS (
                SELECT 1 FROM public.devices d
                WHERE d.id = device_id AND d.user_id = auth.uid()
            )
        )
    );

DROP POLICY IF EXISTS diagnoses_delete_own ON public.diagnoses;
CREATE POLICY diagnoses_delete_own ON public.diagnoses
    FOR DELETE TO authenticated
    USING (auth.uid() = user_id);

-- Diagnosis symptoms: strictly tied to parent diagnosis ownership
DROP POLICY IF EXISTS diagnosis_symptoms_select_own ON public.diagnosis_symptoms;
CREATE POLICY diagnosis_symptoms_select_own ON public.diagnosis_symptoms
    FOR SELECT TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.diagnoses d
            WHERE d.id = diagnosis_id AND d.user_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS diagnosis_symptoms_insert_own ON public.diagnosis_symptoms;
CREATE POLICY diagnosis_symptoms_insert_own ON public.diagnosis_symptoms
    FOR INSERT TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.diagnoses d
            WHERE d.id = diagnosis_id AND d.user_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS diagnosis_symptoms_delete_own ON public.diagnosis_symptoms;
CREATE POLICY diagnosis_symptoms_delete_own ON public.diagnosis_symptoms
    FOR DELETE TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.diagnoses d
            WHERE d.id = diagnosis_id AND d.user_id = auth.uid()
        )
    );

-- Diagnosis results: strictly tied to parent diagnosis ownership
DROP POLICY IF EXISTS diagnosis_results_select_own ON public.diagnosis_results;
CREATE POLICY diagnosis_results_select_own ON public.diagnosis_results
    FOR SELECT TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.diagnoses d
            WHERE d.id = diagnosis_id AND d.user_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS diagnosis_results_insert_own ON public.diagnosis_results;
CREATE POLICY diagnosis_results_insert_own ON public.diagnosis_results
    FOR INSERT TO authenticated
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.diagnoses d
            WHERE d.id = diagnosis_id AND d.user_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS diagnosis_results_delete_own ON public.diagnosis_results;
CREATE POLICY diagnosis_results_delete_own ON public.diagnosis_results
    FOR DELETE TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.diagnoses d
            WHERE d.id = diagnosis_id AND d.user_id = auth.uid()
        )
    );

-- ----------------------------------------------------------------------------
-- 8. Realtime Publication (idempotent)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pg_publication.pubname = 'supabase_realtime') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'diagnoses'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.diagnoses;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'devices'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.devices;
        END IF;
    END IF;
END $$;
