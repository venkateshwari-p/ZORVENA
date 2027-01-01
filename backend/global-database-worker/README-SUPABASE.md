# ZAROMAVIN Global Database — Supabase Worker

This Worker replaces the BigQuery-backed Global Database API with the Supabase REST Data API. The existing dashboard URL and Worker URL stay unchanged.

## Files changed

- `src/index.js` — Supabase-backed API implementation.
- `package.json` — removes the BigQuery JWT dependency.
- `wrangler.toml` — removes BigQuery project/dataset settings.
- `../../global-database/index.html` — dashboard wording changed from BigQuery to Supabase.

## Required Cloudflare Worker settings

Set these on the existing Worker, `zorvena-global-database-api`:

| Name | Type | Value |
|---|---|---|
| `ALLOWED_ORIGIN` | Variable | `https://venkateshwari-p.github.io` |
| `SUPABASE_URL` | Variable or Secret | Your Supabase project URL |
| `SUPABASE_SECRET_KEY` | Secret | Supabase secret API key |
| `ADMIN_API_TOKEN` | Secret | Existing dashboard admin token |

Never put either secret in GitHub, the dashboard HTML, or a browser request other than the separate dashboard admin token. The Supabase secret key stays server-side in Cloudflare and is sent to Supabase only in the `apikey` header.

## Deploy

From this directory, install dependencies and deploy:

```bash
npm install
npx wrangler deploy
```

Alternatively, deploy the updated Worker from the Cloudflare dashboard using the repository's Worker source. Keep the old Google service-account secret until all Supabase checks pass.

## API endpoints

All endpoints require `Authorization: Bearer <ADMIN_API_TOKEN>`, except the CORS preflight.

- `GET /health`
- `GET /api/overview`
- `GET /api/schema`
- `GET /api/taxonomy`
- `GET /api/suggestions?field=companyCountry&q=...`
- `GET /api/companies?limit=50&offset=0`
- `GET /api/people?limit=50&offset=0`
- `GET /api/sources`
- `POST /api/import/check-duplicates`

The duplicate-check endpoint is read-only. This Worker does not insert, update, or delete records.

## Smoke tests

After deployment, run these from a trusted terminal. Set the admin token in a local environment variable; do not paste it into chat or commit it.

```bash
curl -H "Authorization: Bearer $ADMIN_API_TOKEN" https://zorvena-global-database-api.sridharanpv123.workers.dev/health
curl -H "Authorization: Bearer $ADMIN_API_TOKEN" https://zorvena-global-database-api.sridharanpv123.workers.dev/api/overview
curl -H "Authorization: Bearer $ADMIN_API_TOKEN" https://zorvena-global-database-api.sridharanpv123.workers.dev/api/taxonomy
curl -H "Authorization: Bearer $ADMIN_API_TOKEN" https://zorvena-global-database-api.sridharanpv123.workers.dev/api/companies?limit=5
curl -H "Authorization: Bearer $ADMIN_API_TOKEN" https://zorvena-global-database-api.sridharanpv123.workers.dev/api/people?limit=5
curl -H "Authorization: Bearer $ADMIN_API_TOKEN" https://zorvena-global-database-api.sridharanpv123.workers.dev/api/sources
```

Expected health response: `status: "ready"` and five table checks with `status: "ok"`.

## Important data-migration boundary

This code reads the Supabase tables `companies`, `people`, `industries`, `sources`, and `import_batches`. It does not copy records from BigQuery. Before counting any old BigQuery records as migrated, export/inspect the original BigQuery schemas, map every field and evidence record, import into Supabase, and reconcile source and destination counts. The taxonomy endpoint derives sector/industry/subsector/division lists from the `industries` table.

The Supabase secret API key bypasses Row Level Security. Protect it as a production credential. Do not remove the old Google credentials until the Supabase Worker and dashboard are verified and any required BigQuery data migration is complete.
