-- Skema PostgreSQL (Siap untuk Migrasi ke Supabase)
-- Jalankan skrip ini pada SQL Editor Supabase saat mengaktifkan penyimpanan cloud.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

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
