-- ZORVENA Global Database: additive Supabase compatibility migration
-- Run in Supabase SQL Editor for project zorvena-global-db.
-- This migration preserves existing rows and existing tables. It does not import,
-- delete, truncate, or overwrite data. It adds fields needed by the current
-- Global Database dashboard/API and retains the existing verification values.

begin;

-- Company fields required by the legacy directory and the expanded global schema.
alter table public.companies
  add column if not exists registration_number text,
  add column if not exists registration_country text,
  add column if not exists company_type text,
  add column if not exists year_established integer,
  add column if not exists employee_range text,
  add column if not exists products_services text,
  add column if not exists trade_activity text,
  add column if not exists sector_id text,
  add column if not exists industry_id text,
  add column if not exists subsector_id text,
  add column if not exists division_summary text,
  add column if not exists operating_status text,
  add column if not exists last_verified_at timestamptz;

-- Person fields used by the directory filters and evidence-based contact workflow.
alter table public.people
  add column if not exists decision_role text,
  add column if not exists purchasing_responsibility text,
  add column if not exists product_interest text,
  add column if not exists contact_location text,
  add column if not exists outreach_permission_status text,
  add column if not exists last_verified_at timestamptz;

-- Evidence history extensions. Existing source rows and foreign keys are retained.
alter table public.sources
  add column if not exists fields_supported text[],
  add column if not exists retrieved_at timestamptz,
  add column if not exists source_published_at timestamptz,
  add column if not exists terms_or_licence_url text,
  add column if not exists attribution_required boolean,
  add column if not exists review_status text,
  add column if not exists reviewer_notes text;

-- Permit the full review lifecycle while retaining the existing lower-case values.
alter table public.companies
  drop constraint if exists companies_verification_status_check;
alter table public.companies
  add constraint companies_verification_status_check
  check (verification_status in ('pending','verified','rejected','partially_verified','needs_review','unverified'));

alter table public.people
  drop constraint if exists people_verification_status_check;
alter table public.people
  add constraint people_verification_status_check
  check (verification_status in ('pending','verified','rejected','partially_verified','needs_review','unverified'));

alter table public.sources
  drop constraint if exists sources_verification_result_check;
alter table public.sources
  add constraint sources_verification_result_check
  check (verification_result in ('pending','verified','rejected','partially_verified','needs_review','unverified'));

alter table public.sources
  drop constraint if exists sources_review_status_check;
alter table public.sources
  add constraint sources_review_status_check
  check (review_status is null or review_status in ('pending','approved','rejected','licence_review_required'));

-- Useful, non-destructive indexes for the directory filters.
create index if not exists companies_country_idx on public.companies(country);
create index if not exists companies_sector_idx on public.companies(sector);
create index if not exists companies_industry_idx on public.companies(industry);
create index if not exists people_company_id_idx on public.people(company_id);
create index if not exists people_country_idx on public.people(country);
create index if not exists sources_company_id_idx on public.sources(company_id);
create index if not exists sources_person_id_idx on public.sources(person_id);

commit;

-- Verification query: expected to return the updated columns and current row counts.
select
  (select count(*) from public.companies) as total_companies,
  (select count(*) from public.people) as total_people,
  (select count(*) from public.industries) as total_industries,
  (select count(*) from public.sources) as total_sources;
