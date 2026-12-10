-- Skema PostgreSQL Lengkap FixIt (Siap untuk Supabase SQL Editor)
-- Mencakup riwayat diagnosis manual/publik serta tabel sinkronisasi cloud multi-perangkat dengan RLS.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Riwayat diagnosis manual / sesi web publik (kompatibel dengan fitur existing)
CREATE TABLE IF NOT EXISTS public.diagnosis_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    category_id TEXT NULL,
    source_type TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL,
    selected_symptoms JSONB NOT NULL DEFAULT '[]'::jsonb,
    unknown_symptoms JSONB NOT NULL DEFAULT '[]'::jsonb,
    matched_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
    inference_trace JSONB NOT NULL DEFAULT '[]'::jsonb,
    evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
    unsupported_sensors JSONB NOT NULL DEFAULT '[]'::jsonb,
    telemetry_snapshot JSONB NULL,
    summary_message TEXT NOT NULL,
    top_conclusion TEXT NULL,
    highest_match_pct NUMERIC(5, 1) NOT NULL DEFAULT 0.0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_diagnosis_history_created_at
    ON public.diagnosis_history (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_diagnosis_history_category_id
    ON public.diagnosis_history (category_id);

-- 2. Akun pengguna & sesi API
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.user_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Perangkat terpasang (Local Diagnostic Agent)
CREATE TABLE IF NOT EXISTS public.devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    device_name TEXT NOT NULL,
    os_family TEXT NOT NULL DEFAULT 'windows',
    os_name TEXT NOT NULL,
    os_version TEXT NOT NULL DEFAULT '',
    architecture TEXT NOT NULL DEFAULT 'AMD64',
    hostname TEXT NOT NULL DEFAULT 'unknown-host',
    agent_version TEXT NOT NULL DEFAULT '1.1.0',
    device_token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active',
    paired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_sync_at TIMESTAMPTZ NULL,
    revoked_at TIMESTAMPTZ NULL
);

CREATE TABLE IF NOT EXISTS public.device_pairing_codes (
    code_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    device_label TEXT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Diagnosis tersinkronisasi dari Agent lokal (tanpa menjalankan ulang Forward Chaining di cloud)
CREATE TABLE IF NOT EXISTS public.diagnoses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    category_id TEXT NULL,
    source_type TEXT NOT NULL DEFAULT 'local_agent',
    status TEXT NOT NULL,
    agent_version TEXT NULL,
    knowledge_base_version TEXT NULL,
    collected_facts JSONB NOT NULL DEFAULT '[]'::jsonb,
    evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
    unsupported_sensors JSONB NOT NULL DEFAULT '[]'::jsonb,
    telemetry_snapshot JSONB NULL,
    inference_trace JSONB NOT NULL DEFAULT '[]'::jsonb,
    summary_message TEXT NOT NULL,
    top_conclusion TEXT NULL,
    highest_match_pct NUMERIC(5, 1) NOT NULL DEFAULT 0.0,
    diagnosed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_diagnoses_device_idempotency UNIQUE (device_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.diagnosis_symptoms (
    id BIGSERIAL PRIMARY KEY,
    diagnosis_id UUID NOT NULL REFERENCES public.diagnoses(id) ON DELETE CASCADE,
    symptom_id TEXT NOT NULL,
    label TEXT NOT NULL,
    description TEXT NULL,
    is_unknown BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS public.diagnosis_results (
    id BIGSERIAL PRIMARY KEY,
    diagnosis_id UUID NOT NULL REFERENCES public.diagnoses(id) ON DELETE CASCADE,
    rule_id TEXT NOT NULL,
    title TEXT NOT NULL,
    category_id TEXT NOT NULL,
    category_name TEXT NOT NULL,
    severity TEXT NOT NULL,
    match_type TEXT NOT NULL,
    match_label TEXT NOT NULL,
    match_percentage NUMERIC(5, 1) NOT NULL,
    matched_count INTEGER NOT NULL,
    total_conditions INTEGER NOT NULL,
    matched_symptoms JSONB NOT NULL DEFAULT '[]'::jsonb,
    missing_symptoms JSONB NOT NULL DEFAULT '[]'::jsonb,
    conclusion TEXT NOT NULL,
    reason TEXT NOT NULL,
    solutions JSONB NOT NULL DEFAULT '[]'::jsonb,
    derived_fact TEXT NOT NULL,
    rank_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON public.user_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_devices_user_id ON public.devices (user_id, paired_at DESC);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_user_id ON public.device_pairing_codes (user_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_diagnoses_user_time ON public.diagnoses (user_id, diagnosed_at DESC);
CREATE INDEX IF NOT EXISTS idx_diagnoses_device_time ON public.diagnoses (device_id, diagnosed_at DESC);
CREATE INDEX IF NOT EXISTS idx_diagnosis_symptoms_diag ON public.diagnosis_symptoms (diagnosis_id);
CREATE INDEX IF NOT EXISTS idx_diagnosis_results_diag ON public.diagnosis_results (diagnosis_id, rank_order ASC);

-- Row Level Security (RLS)
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.device_pairing_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.diagnoses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.diagnosis_symptoms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.diagnosis_results ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS users_select_own ON public.users;
CREATE POLICY users_select_own ON public.users
    FOR SELECT USING (auth.uid() = id);

DROP POLICY IF EXISTS devices_owner_all ON public.devices;
CREATE POLICY devices_owner_all ON public.devices
    FOR ALL USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS pairing_codes_owner_all ON public.device_pairing_codes;
CREATE POLICY pairing_codes_owner_all ON public.device_pairing_codes
    FOR ALL USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS diagnoses_owner_select ON public.diagnoses;
CREATE POLICY diagnoses_owner_select ON public.diagnoses
    FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS diagnoses_owner_insert ON public.diagnoses;
CREATE POLICY diagnoses_owner_insert ON public.diagnoses
    FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS diagnosis_symptoms_owner_select ON public.diagnosis_symptoms;
CREATE POLICY diagnosis_symptoms_owner_select ON public.diagnosis_symptoms
    FOR SELECT USING (
        EXISTS (
            SELECT 1 FROM public.diagnoses d
            WHERE d.id = diagnosis_id AND d.user_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS diagnosis_results_owner_select ON public.diagnosis_results;
CREATE POLICY diagnosis_results_owner_select ON public.diagnosis_results
    FOR SELECT USING (
        EXISTS (
            SELECT 1 FROM public.diagnoses d
            WHERE d.id = diagnosis_id AND d.user_id = auth.uid()
        )
    );

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pg_publication.pubname = 'supabase_realtime') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'diagnoses'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.diagnoses;
        END IF;
    END IF;
END $$;
