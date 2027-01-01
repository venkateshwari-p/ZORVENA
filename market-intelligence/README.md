# ZAROMAVIN Market Intelligence

A free-tier-first price intelligence module for vegetable markets. It stores dated observations instead of overwriting the latest price, so historical trends can be calculated.

## Product strategy: hybrid data provider

ZAROMAVIN will combine two clearly distinguished kinds of data:

1. **External-source observations** — data imported from government and authorized third-party sources, with the original source, source URL, observation date, collection time, license/attribution and reporting frequency.
2. **Original ZAROMAVIN observations** — market quotations submitted by ZAROMAVIN staff, authorized partners or verified market contributors. These must retain reporter/source identity, submission time, evidence where available, and a review status. Do not label a report verified until a review has actually occurred.

The public API will normalize both kinds of data into a consistent response while preserving their provenance. Wholesale, retail, producer and international prices remain separate types.

## Coverage strategy

- Start with India wholesale observations from AGMARKNET / the Open Government Data Platform.
- Add retail and international series only when a source publishes usable data with clear dates, geography, units, and reuse terms.
- Do not label monthly or weekly observations as daily or live.
- Never fill missing observations with estimates or generated values.
- The initial AGMARKNET CSV fields are State, District, Market, Commodity, Variety, Grade, Arrival_Date, Min Price, Max Price and Modal Price.
- AGMARKNET's NIC manual identifies the DMI standard price unit as Rs./Quintal; retain this unit and a quality note because local commodity settings may use conversion formulas.

## Planned free-tier architecture

- Public dashboard: GitHub Pages, in the existing ZAROMAVIN repository.
- API and scheduled collection: Cloudflare Workers.
- Historical database: Cloudflare D1.
- Source adapters: one adapter per data provider, with source-specific attribution and refresh frequency.
- CSV import: browser-side file parsing, authenticated small batches to the Worker, and D1 inserts. The CSV file is not committed to GitHub.
- Original reports: a separate authenticated submission and review workflow; do not mix unreviewed reports with external-source observations.

Cloudflare free-tier limits apply and can change. Current official documentation lists 100,000 Workers requests per day and a 10 ms CPU time limit per Free invocation. D1 Free currently allows 500 MB per database and 5 GB total account storage. Design imports in small batches and monitor daily usage. See:
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/d1/platform/limits/
- https://developers.cloudflare.com/workers/configuration/cron-triggers/

## Data quality rules

1. Every observation keeps its source, source URL, collection time, and original observation date.
2. Keep wholesale, retail, producer, and international prices separate.
3. Keep minimum, maximum, modal, and average prices in separate fields.
4. Preserve original currency and unit. Do not compare unlike units without a documented conversion.
5. Preserve commodity variety and grade when the source provides them.
6. Missing data stays missing. A source's reporting frequency is displayed to users.
7. Exact duplicate source records are skipped; observations are not silently overwritten.
8. External-source records and original ZAROMAVIN reports must remain distinguishable.

## Initial source candidates

- India Open Government Data / AGMARKNET: daily mandi wholesale minimum, maximum, and modal prices. The CSV download has been obtained by the project owner; the first sample records were inspected.
- CEDA Agmarknet API: candidate for programmatic access, but do not use for a commercial ZAROMAVIN service until its terms explicitly permit it.
- FAO FPMA: candidate for international domestic wholesale/retail price series, often weekly or monthly depending on series.

Before enabling an automated adapter, verify endpoint access, terms of use, attribution requirements, response fields, and refresh frequency. A public webpage is not automatically an unrestricted API.

## Rolling D1 + D2 retention policy

- **D1 live database** (`zorvena-market-db`) receives the newest AGMARKNET observations every day and keeps the current 14 calendar dates.
- **D2 archive database** (`zorvena-market-archive`) keeps the 20 calendar dates immediately before D1.
- The existing daily Worker cron runs at 17:30 UTC (23:00 India time). Every day after collection, the Worker copies observations older than 14 days and still inside the 20-day archive window into D2. This keeps D2 updated day by day.
- Every Sunday, the Worker also transfers any remaining older D1 rows, verifies each batch in D2 by its unique `dedupe_key`, and only then deletes that batch from D1. If D2 is unavailable or verification fails, the corresponding D1 batch remains.
- After the Sunday D1 cleanup succeeds, D2 removes observations older than its rolling 20-day archive window. Data older than the combined 34-day retention window expires.
- `archive_runs` records daily copy, weekly D1 deletion, expiry totals and errors. `/api/archive/overview` reports live D2 counts; `/api/archive/runs` reports transfer history.
- D1 and D2 migrations are separate and must be applied to their respective existing databases. Export a separate SQL backup before applying migrations or enabling the first weekly expiry.
- CSV imports are logged in `import_batches`. Do not assume the two-database retention workflow is active until both migrations have been applied and the Worker deployment has succeeded.

### Retention date calculation

For an India-local run date of January 30:
- D1 keeps January 17–30 (14 calendar dates).
- D2 keeps December 28–January 16 (20 calendar dates).
- Dates before December 28 are outside the combined rolling retention period and are expired from D2 after the D1-to-D2 copy/verification phase succeeds.

## Current status

- Cloudflare Worker and D1 binding are configured by the project owner.
- Health, sources, commodities and prices endpoints were tested by the project owner.
- Three source records are registered and remain disabled for scheduled collection.
- The AGMARKNET CSV schema and three sample rows were inspected.
- The browser-based secure batch importer is committed to the site; its date parser accepts common text and Excel date formats. The latest Pages deployment needs a successful run before this update is live.
- No market price observations have been imported yet.
- No scheduled collector or original-report workflow is active.
- Do not claim that live or historical data is available until records are actually imported and verified.
