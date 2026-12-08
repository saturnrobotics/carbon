-- Synthetic predecessors for the scheduler integration fixture only. The actual
-- receipt/schedule tables and constraints are loaded from Carbon migrations.
CREATE TABLE IF NOT EXISTS public.employee (
  id text NOT NULL REFERENCES public."user"(id),
  "companyId" text NOT NULL REFERENCES public.company(id),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (id, "companyId")
);
ALTER TABLE public."userToCompany" ADD COLUMN IF NOT EXISTS role text;
CREATE TABLE IF NOT EXISTS public."purchaseOrder" (id text PRIMARY KEY);

-- Page-level permissions (upstream 20261110050000_permission.sql and
-- 20261111050000_page-permissions.sql), reduced to what the actor recheck in
-- packages/jobs/src/procurement-schedule/execute.ts reads. The real
-- util.access_level also covers API keys, the Admin system type and module
-- inheritance rules; this stub answers only person and employee-type grants.
ALTER TABLE public.employee ADD COLUMN IF NOT EXISTS "employeeTypeId" text;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_type
    WHERE typname = 'permissionLevel' AND typnamespace = 'public'::regnamespace
  ) THEN
    CREATE TYPE public."permissionLevel" AS ENUM
      ('None', 'View', 'Create', 'Edit', 'Full');
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS public.permission (
  id text NOT NULL DEFAULT gen_random_uuid()::text,
  "companyId" text NOT NULL REFERENCES public.company(id),
  "employeeTypeId" text,
  "userId" text REFERENCES public."user"(id),
  module text NOT NULL,
  page text,
  level public."permissionLevel" NOT NULL,
  "createdBy" text NOT NULL,
  PRIMARY KEY (id, "companyId")
);
CREATE SCHEMA IF NOT EXISTS util;
CREATE OR REPLACE FUNCTION util.access_level(
  p_user text, p_api_key text, p_company text, p_page text
) RETURNS public."permissionLevel"
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(max(grant_row.level), 'None'::public."permissionLevel")
  FROM public.permission AS grant_row
  LEFT JOIN public.employee AS employee
    ON employee.id = p_user AND employee."companyId" = p_company
  WHERE grant_row."companyId" = p_company
    AND (
      grant_row.page = p_page
      OR (
        grant_row.page IS NULL
        AND lower(grant_row.module) = split_part(p_page, '.', 1)
      )
    )
    AND (
      grant_row."userId" = p_user
      OR grant_row."employeeTypeId" = employee."employeeTypeId"
    )
$$;

-- These default-deny stubs only let the source migrations declare their policies.
-- This fixture proves scheduler/actor-recheck behavior, not ERP browser policy.
CREATE OR REPLACE FUNCTION public.has_role(text, text) RETURNS boolean
LANGUAGE sql AS $$ SELECT false $$;
CREATE OR REPLACE FUNCTION public.has_company_permission(text, text) RETURNS boolean
LANGUAGE sql AS $$ SELECT false $$;
CREATE OR REPLACE FUNCTION public.get_companies_with_employee_permission(text)
RETURNS text[] LANGUAGE sql AS $$ SELECT ARRAY[]::text[] $$;

-- A trusted jobs worker needs canonical-table access. Keep it separate from the
-- portal migrator and restricted read/ingest roles used by the RLS proofs.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='portal_test_scheduler') THEN
    CREATE ROLE portal_test_scheduler LOGIN NOINHERIT NOSUPERUSER BYPASSRLS
      PASSWORD 'synthetic-test-only';
  END IF;
END $$;
