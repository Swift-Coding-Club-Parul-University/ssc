-- =============================================================================
-- University Hostel (yes/no) column — form shortening update (Dec 2026)
--
-- Adds the hostel column to public.registrations. Safe to run any time:
--   * Existing rows are backfilled with the default 'No'.
--   * The backup trigger uses an explicit column list, so registrations_backup
--     simply keeps mirroring the original columns (no breakage).
--   * api/register.js has a fallback that retries without this column if the
--     migration has not been run yet, so registrations never break either way.
--
-- Run this in the Supabase SQL editor.
-- =============================================================================

ALTER TABLE public.registrations
  ADD COLUMN IF NOT EXISTS hostel text NOT NULL DEFAULT 'No';
