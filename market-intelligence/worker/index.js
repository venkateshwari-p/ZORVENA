const ALLOWED_ORIGIN = "https://venkateshwari-p.github.io";
const AGMARKNET_SOURCE_URL = "https://www.data.gov.in/resource/current-daily-price-various-commodities-various-markets-mandi";
const AGMARKNET_API_URL = "https://api.data.gov.in/resource/9ef84268-d588-465a-a308-a864a43d0070";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Cache-Control": "no-store",
      "Vary": "Origin"
    }
  });
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalizeArrivalDate(value) {
  const input = String(value || "").trim();
  let year, month, day;
  // data.gov.in AGMARKNET commonly returns dates as DD/MM/YYYY.
  // Also accept DD-MM-YYYY and ISO YYYY-MM-DD.
  let match = input.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
  if (match) {
    day = Number(match[1]); month = Number(match[2]); year = Number(match[3]);
  } else {
    match = input.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    year = Number(match[1]); month = Number(match[2]); day = Number(match[3]);
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

function cleanText(value, max = 200) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}

function normalizedField(record, ...names) {
  const wanted = new Set(names.map(name => String(name).toLowerCase().replace(/[^a-z0-9]/g, "")));
  for (const [key, value] of Object.entries(record || {})) {
    if (wanted.has(String(key).toLowerCase().replace(/[^a-z0-9]/g, ""))) return value;
  }
  return null;
}

function istDateString(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

function shiftDate(dateString, days) {
  const date = new Date(dateString + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function rollingWindows(today = istDateString()) {
  return { today, d1Start: shiftDate(today, -13), d2Start: shiftDate(today, -33) };
}

function numericPrice(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function commodityKey(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

function makeNaturalKey(record) {
  return [
    record.observed_on, record.state, record.district, record.market,
    record.commodity, record.variety || "", record.grade || ""
  ].join("|").toLowerCase();
}

async function importAgmarknet(request, env) {
  if (!env.IMPORT_TOKEN) {
    return json({ error: "Import is not configured. Add the IMPORT_TOKEN secret to this Worker first." }, 503);
  }

  const authorization = request.headers.get("Authorization") || "";
  if (authorization !== "Bearer " + env.IMPORT_TOKEN) {
    return json({ error: "Unauthorized" }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Request body must be valid JSON" }, 400);
  }

  if (!Array.isArray(body.records) || body.records.length < 1 || body.records.length > 50) {
    return json({ error: "Send between 1 and 50 records per batch" }, 400);
  }

  // CSV imports send one stable ID across all sequential chunks. Scheduled API
  // collection continues to use collection_runs and does not need this ID.
  const importBatchId = cleanText(body.import_id, 100);
  const importType = body.import_type === "csv" ? "csv" : "api";
  const sourceFile = cleanText(body.source_file, 255);
  if (importBatchId && !/^[A-Za-z0-9_-]{8,100}$/.test(importBatchId)) {
    return json({ error: "import_id must be 8-100 safe characters" }, 400);
  }
  if (importBatchId) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO import_batches (batch_id, source_key, import_type, source_file, started_at, status) VALUES (?, 'india_agmarknet_ogd', ?, ?, ?, 'running')"
    ).bind(importBatchId, importType, sourceFile, new Date().toISOString()).run();
  }

  const d1Statements = [];
  const d2Statements = [];
  const validRecords = [];
  const errors = [];
  const windows = rollingWindows();

  for (let index = 0; index < body.records.length; index++) {
    const input = body.records[index] || {};
    const record = {
      state: cleanText(normalizedField(input, "state")),
      district: cleanText(normalizedField(input, "district")),
      market: cleanText(normalizedField(input, "market")),
      commodity: cleanText(normalizedField(input, "commodity")),
      variety: cleanText(normalizedField(input, "variety")),
      grade: cleanText(normalizedField(input, "grade")),
      observed_on: normalizeArrivalDate(normalizedField(input, "arrival_date", "arrivaldate")),
      min_price: numericPrice(normalizedField(input, "min_price", "minprice")),
      max_price: numericPrice(normalizedField(input, "max_price", "maxprice")),
      modal_price: numericPrice(normalizedField(input, "modal_price", "modalprice"))
    };

    const problems = [];
    if (!record.state) problems.push("state missing");
    if (!record.district) problems.push("district missing");
    if (!record.market) problems.push("market missing");
    if (!record.commodity) problems.push("commodity missing");
    if (!record.observed_on) problems.push("arrival date invalid");
    if (record.min_price === null) problems.push("minimum price invalid");
    if (record.max_price === null) problems.push("maximum price invalid");
    if (record.modal_price === null) problems.push("modal price invalid");
    if (record.min_price !== null && record.max_price !== null && record.min_price > record.max_price) {
      problems.push("minimum price exceeds maximum price");
    }
    if (problems.length) {
      errors.push({ record: index + 1, problems: problems });
      continue;
    }

    const key = commodityKey(record.commodity);
    if (!key) {
      errors.push({ record: index + 1, problems: ["commodity name could not be normalized"] });
      continue;
    }
    const archiveRecord = record.observed_on < windows.d1Start;
    if (record.observed_on < windows.d2Start) {
      errors.push({ record: index + 1, problems: ["date is older than the 34-day rolling retention window"] });
      continue;
    }
    if (archiveRecord && !env.zorvena_market_archive) {
      errors.push({ record: index + 1, problems: ["D2 archive binding is not configured; older observation was not imported"] });
      continue;
    }

    const naturalKey = makeNaturalKey(record);
    const dedupeKey = naturalKey + "|" + record.min_price + "|" + record.max_price + "|" + record.modal_price;
    const rawPayload = JSON.stringify(input);

    const targetDb = archiveRecord ? env.zorvena_market_archive : env.DB;
    if (!archiveRecord) {
      d1Statements.push(env.DB.prepare(
        "INSERT OR IGNORE INTO commodities (commodity_key, canonical_name, category) VALUES (?, ?, 'produce')"
      ).bind(key, record.commodity));
    }
    const priceInsert = targetDb.prepare(
      "INSERT OR IGNORE INTO price_observations (dedupe_key, source_key, source_record_id, observed_on, country_code, admin1, admin2, market_name, commodity_key, commodity_name_raw, variety, grade, price_type, min_price, max_price, modal_price, average_price, currency_code, unit_name, unit_quantity, source_url, quality_note, raw_payload) VALUES (?, 'india_agmarknet_ogd', ?, ?, 'IN', ?, ?, ?, ?, ?, ?, ?, 'wholesale', ?, ?, ?, NULL, 'INR', 'quintal', 1, ?, ?, ?)"
    ).bind(
      dedupeKey,
      naturalKey,
      record.observed_on,
      record.state,
      record.district,
      record.market,
      key,
      record.commodity,
      record.variety,
      record.grade,
      record.min_price,
      record.max_price,
      record.modal_price,
      AGMARKNET_SOURCE_URL,
      "AGMARKNET standard DMI price unit is Rs./quintal. Check commodity-specific/local unit conversions before comparing.",
      rawPayload
    );
    if (archiveRecord) d2Statements.push(priceInsert);
    else d1Statements.push(priceInsert);

    validRecords.push(record);
  }

  if (!d1Statements.length && !d2Statements.length) {
    if (importBatchId) {
      const final = body.final_batch === true;
      await env.DB.prepare(
        "UPDATE import_batches SET records_received = records_received + ?, records_skipped = records_skipped + ?, validation_errors = validation_errors + ?, finished_at = CASE WHEN ? THEN ? ELSE finished_at END, status = CASE WHEN ? THEN 'partial' ELSE status END, error_summary = ? WHERE batch_id = ?"
      ).bind(body.records.length, body.records.length, errors.length, final ? 1 : 0, new Date().toISOString(), final ? 1 : 0, "No valid records in one or more chunks", importBatchId).run();
    }
    return json({ error: "No valid records in this batch", received: body.records.length, inserted: 0, skipped: body.records.length, validation_errors: errors }, 422);
  }

  try {
    let inserted = 0;
    if (d1Statements.length) {
      const results = await env.DB.batch(d1Statements);
      for (let index = 1; index < results.length; index += 2) {
        if (results[index]?.meta?.changes > 0) inserted += results[index].meta.changes;
      }
    }
    if (d2Statements.length) {
      const results = await env.zorvena_market_archive.batch(d2Statements);
      for (const result of results) {
        if (result?.meta?.changes > 0) inserted += result.meta.changes;
      }
    }
    const skipped = validRecords.length - inserted + errors.length;
    if (importBatchId) {
      const final = body.final_batch === true;
      const batchStatus = final ? (errors.length ? "partial" : "success") : "running";
      await env.DB.prepare(
        "UPDATE import_batches SET records_received = records_received + ?, records_valid = records_valid + ?, records_inserted = records_inserted + ?, records_skipped = records_skipped + ?, validation_errors = validation_errors + ?, finished_at = CASE WHEN ? THEN ? ELSE finished_at END, status = CASE WHEN ? THEN CASE WHEN validation_errors + ? > 0 THEN 'partial' ELSE 'success' END ELSE 'running' END, error_summary = CASE WHEN ? > 0 THEN ? ELSE error_summary END WHERE batch_id = ?"
      ).bind(body.records.length, validRecords.length, inserted, skipped, errors.length, final ? 1 : 0, new Date().toISOString(), final ? 1 : 0, errors.length, errors.length, errors.length + " row(s) failed validation in this chunk", importBatchId).run();
    }
    return json({
      source: "india_agmarknet_ogd",
      received: body.records.length,
      valid: validRecords.length,
      inserted: inserted,
      skipped: skipped,
      validation_errors: errors,
      note: "Imported observations retain the original AGMARKNET arrival date and source attribution. Exact duplicate records are skipped."
    });
  } catch (error) {
    if (importBatchId) {
      await env.DB.prepare(
        "UPDATE import_batches SET status = 'failed', finished_at = ?, error_summary = ? WHERE batch_id = ?"
      ).bind(new Date().toISOString(), String(error?.message || error).slice(0, 1000), importBatchId).run().catch(() => {});
    }
    return json({
      error: "Database import failed",
      detail: error instanceof Error ? error.message : "Unknown database error"
    }, 500);
  }
}


async function collectAgmarknetDaily(env) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  if (!env.DATA_GOV_IN_API_KEY) throw new Error("DATA_GOV_IN_API_KEY secret is missing");

  const windows = rollingWindows();
  const startedAt = new Date().toISOString();
  const runInsert = await env.DB.prepare(
    "INSERT INTO collection_runs (source_key, started_at, status) VALUES ('india_agmarknet_ogd', ?, 'running')"
  ).bind(startedAt).run();
  const runId = runInsert.meta?.last_row_id;

  let recordsSeen = 0;
  let recordsInserted = 0;
  let recordsSkipped = 0;
  let validationErrorCount = 0;
  let totalAvailable = null;
  let offset = 0;
  const pageSize = 100;
  const maxPages = 100;
  let pagesFetched = 0;

  try {
    for (let page = 0; page < maxPages; page++) {
      const apiUrl = new URL(AGMARKNET_API_URL);
      apiUrl.searchParams.set("api-key", env.DATA_GOV_IN_API_KEY);
      apiUrl.searchParams.set("format", "json");
      apiUrl.searchParams.set("limit", String(pageSize));
      apiUrl.searchParams.set("offset", String(offset));
      apiUrl.searchParams.set("sort[Arrival_Date]", "desc");

      const response = await fetch(apiUrl.toString(), {
        headers: { "Accept": "application/json" }
      });
      if (!response.ok) throw new Error("data.gov.in returned HTTP " + response.status);
      const payload = await response.json();
      if (payload.status && payload.status !== "ok") {
        throw new Error("data.gov.in API status: " + String(payload.status));
      }
      if (!Array.isArray(payload.records)) {
        throw new Error("data.gov.in response did not contain a records array");
      }

      if (totalAvailable === null) {
        totalAvailable = Number(payload.total);
        if (!Number.isFinite(totalAvailable) || totalAvailable < 0) {
          throw new Error("data.gov.in returned an invalid total record count");
        }
      }

      const records = payload.records;
      pagesFetched++;
      recordsSeen += records.length;
      const currentWindowRecords = records.filter(record => {
        const arrival = normalizeArrivalDate(normalizedField(record, "arrival_date", "arrivaldate"));
        return arrival && arrival >= windows.d1Start && arrival <= windows.today;
      });
      for (let start = 0; start < currentWindowRecords.length; start += 50) {
        const batch = currentWindowRecords.slice(start, start + 50);
        const internalImportEnv = Object.create(env);
        internalImportEnv.IMPORT_TOKEN = env.IMPORT_TOKEN || "scheduled-internal-import";
        const importRequest = new Request("https://internal.invalid/admin/import/agmarknet", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": "Bearer " + internalImportEnv.IMPORT_TOKEN
          },
          body: JSON.stringify({ records: batch })
        });
        const imported = await importAgmarknet(importRequest, internalImportEnv);
        const result = await imported.json();
        if (!imported.ok) {
          throw new Error(result.detail || result.error || "D1 import batch failed");
        }
        recordsInserted += Number(result.inserted || 0);
        recordsSkipped += Number(result.skipped || 0);
        validationErrorCount += (result.validation_errors || []).length;
      }

      offset += records.length;
      if (records.length === 0 || offset >= totalAvailable || records.length < pageSize) break;
    }

    const capped = totalAvailable !== null && offset < totalAvailable;
    const fetchedAllReportedRecords = totalAvailable !== null && recordsSeen === totalAvailable && !capped;
    const status = fetchedAllReportedRecords && validationErrorCount === 0 ? "success" : "partial";
    const finishedAt = new Date().toISOString();
    const summary = capped
      ? "Safety page limit reached; more records remain. " + validationErrorCount + " validation errors."
      : !fetchedAllReportedRecords
        ? "API reported " + totalAvailable + " records, but " + recordsSeen + " were fetched. Collection is provisional."
        : validationErrorCount > 0
          ? validationErrorCount + " records failed validation."
          : null;

    await env.DB.prepare(
      "UPDATE collection_runs SET finished_at = ?, status = ?, records_seen = ?, records_inserted = ?, records_skipped = ?, error_summary = ? WHERE id = ?"
    ).bind(finishedAt, status, recordsSeen, recordsInserted, recordsSkipped, summary, runId).run();

    await env.DB.prepare(
      "UPDATE data_sources SET last_checked_at = ? WHERE source_key = 'india_agmarknet_ogd'"
    ).bind(finishedAt).run();

    return { status, run_id: runId, pages_fetched: pagesFetched, total_available: totalAvailable, records_seen: recordsSeen, records_inserted: recordsInserted, records_skipped: recordsSkipped, validation_errors: validationErrorCount, reported_total_matched: fetchedAllReportedRecords };
  } catch (error) {
    const finishedAt = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE collection_runs SET finished_at = ?, status = 'failed', records_seen = ?, records_inserted = ?, records_skipped = ?, error_summary = ? WHERE id = ?"
    ).bind(finishedAt, recordsSeen, recordsInserted, recordsSkipped, String(error?.message || error).slice(0, 1000), runId).run();
    throw error;
  }
}



async function runRollingArchive(env, deleteFromD1 = false) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  if (!env.zorvena_market_archive) throw new Error("D2 archive binding zorvena_market_archive is missing");
  const windows = rollingWindows();
  const startedAt = new Date().toISOString();
  const run = await env.DB.prepare(
    "INSERT INTO archive_runs (started_at, status, d1_window_start, d2_window_start) VALUES (?, 'running', ?, ?)"
  ).bind(startedAt, windows.d1Start, windows.d2Start).run();
  const runId = run.meta?.last_row_id;
  let copied = 0;
  let deletedD1 = 0;
  let expired = 0;
  const requiredArchiveColumns = ["dedupe_key","source_key","observed_on","country_code","admin1","admin2","locality","market_name","commodity_key","commodity_name_raw","variety","grade","price_type","min_price","max_price","modal_price","average_price","currency_code","unit_name","unit_quantity","source_url"];
  const sourceColumns = ["dedupe_key","source_key","source_record_id","observed_on","collected_at","country_code","admin1","admin2","locality","market_name","commodity_key","commodity_name_raw","variety","grade","price_type","min_price","max_price","modal_price","average_price","currency_code","unit_name","unit_quantity","source_url","quality_note","raw_payload"];
  try {
    const archiveInfo = await env.zorvena_market_archive.prepare("PRAGMA table_info(price_observations)").all();
    const availableArchiveColumns = new Set((archiveInfo.results || []).map(column => column.name));
    const missingArchiveColumns = requiredArchiveColumns.filter(column => !availableArchiveColumns.has(column));
    if (missingArchiveColumns.length) throw new Error("D2 archive schema is missing required columns: " + missingArchiveColumns.join(", ") + ". Apply the D2 archive schema migration first.");
    const columns = sourceColumns.filter(column => availableArchiveColumns.has(column));
    const insertSql = "INSERT OR IGNORE INTO price_observations (" + columns.join(", ") + ") VALUES (" + columns.map(() => "?").join(", ") + ")";
    while (true) {
      const source = await env.DB.prepare(
        "SELECT id, " + columns.join(", ") + " FROM price_observations WHERE observed_on < ? AND (? = 1 OR observed_on >= ?) ORDER BY observed_on ASC, id ASC LIMIT 50"
      ).bind(windows.d1Start, deleteFromD1 ? 1 : 0, windows.d2Start).all();
      const rows = source.results || [];
      if (!rows.length) break;
      await env.zorvena_market_archive.batch(rows.map(row =>
        env.zorvena_market_archive.prepare(insertSql).bind(...columns.map(column => row[column]))
      ));
      const keys = rows.map(row => row.dedupe_key);
      const verified = await env.zorvena_market_archive.prepare(
        "SELECT COUNT(*) AS total FROM price_observations WHERE dedupe_key IN (" + keys.map(() => "?").join(", ") + ")"
      ).bind(...keys).first();
      if (Number(verified?.total || 0) !== keys.length) {
        throw new Error("D2 verification failed; corresponding D1 rows were retained.");
      }
      copied += rows.length;
      if (deleteFromD1) {
        const ids = rows.map(row => row.id);
        await env.DB.prepare(
          "DELETE FROM price_observations WHERE id IN (" + ids.map(() => "?").join(", ") + ")"
        ).bind(...ids).run();
        deletedD1 += rows.length;
      }
    }
    if (deleteFromD1) while (true) {
      const result = await env.zorvena_market_archive.prepare(
        "DELETE FROM price_observations WHERE id IN (SELECT id FROM price_observations WHERE observed_on < ? OR observed_on >= ? ORDER BY observed_on ASC, id ASC LIMIT 500)"
      ).bind(windows.d2Start, windows.d1Start).run();
      const changes = Number(result.meta?.changes || 0);
      expired += changes;
      if (changes < 500) break;
    }
    await env.DB.prepare(
      "UPDATE archive_runs SET finished_at = ?, status = 'success', records_copied = ?, records_deleted_d1 = ?, records_expired_d2 = ? WHERE id = ?"
    ).bind(new Date().toISOString(), copied, deletedD1, expired, runId).run();
    const d1Count = await env.DB.prepare("SELECT COUNT(*) AS total FROM price_observations").first();
    const d2Count = await env.zorvena_market_archive.prepare("SELECT COUNT(*) AS total FROM price_observations").first();
    return { status: "success", run_id: runId, mode: deleteFromD1 ? "weekly_archive_and_d1_cleanup" : "daily_archive_copy", d1_window_start: windows.d1Start, d2_window_start: windows.d2Start, records_copied_to_d2: copied, records_deleted_from_d1: deletedD1, records_expired_from_d2: expired, d1_records_remaining: Number(d1Count?.total || 0), d2_records_remaining: Number(d2Count?.total || 0) };
  } catch (error) {
    await env.DB.prepare(
      "UPDATE archive_runs SET finished_at = ?, status = 'failed', records_copied = ?, records_deleted_d1 = ?, records_expired_d2 = ?, error_summary = ? WHERE id = ?"
    ).bind(new Date().toISOString(), copied, deletedD1, expired, String(error?.message || error).slice(0, 1000), runId).run().catch(() => {});
    throw error;
  }
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        const collection = await collectAgmarknetDaily(env);
        console.log("ZAROMAVIN daily AGMARKNET collection:", JSON.stringify(collection));
      } catch (error) {
        console.error("ZAROMAVIN daily AGMARKNET collection failed:", error);
      }
      const indiaDay = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "short" }).format(new Date());
      const sundayCleanup = indiaDay === "Sun";
      try {
        const archive = await runRollingArchive(env, sundayCleanup);
        console.log("ZAROMAVIN " + (sundayCleanup ? "weekly D1 cleanup" : "daily D2 archive copy") + ":", JSON.stringify(archive));
      } catch (error) {
        console.error("ZAROMAVIN archive run failed; any unverified D1 rows were retained:", error);
      }
    })());
  },

  async fetch(request, env) {
    const requestOrigin = request.headers.get("Origin") || "";
    if (requestOrigin && requestOrigin !== ALLOWED_ORIGIN) {
      return new Response("Origin not allowed", { status: 403 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
          "Vary": "Origin"
        }
      });
    }

    if (!env.DB) return json({ error: "D1 binding DB is missing" }, 500);

    const url = new URL(request.url);

    if (request.method === "POST") {
      if (url.pathname === "/admin/import/agmarknet") {
        return await importAgmarknet(request, env);
      }
      return json({ error: "POST route not found" }, 404);
    }

    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);

    try {
      if (url.pathname === "/" || url.pathname === "/health") {
        const result = await env.DB.prepare(
          "SELECT COUNT(*) AS table_count FROM sqlite_master WHERE type = 'table' AND name IN ('data_sources','commodities','markets','price_observations','collection_runs','import_batches','archive_runs')"
        ).first();
        const prices = await env.DB.prepare("SELECT COUNT(*) AS total FROM price_observations").first();
        let archiveCount = null;
        let archiveSchemaReady = false;
        if (env.zorvena_market_archive) {
          try {
            const archive = await env.zorvena_market_archive.prepare("SELECT COUNT(*) AS total FROM price_observations").first();
            archiveCount = Number(archive?.total || 0);
            archiveSchemaReady = true;
          } catch (archiveError) {
            archiveSchemaReady = false;
          }
        }
        const windows = rollingWindows();
        return json({
          service: "ZAROMAVIN Market Intelligence API",
          status: result?.table_count === 7 && archiveSchemaReady ? "ready" : "database_incomplete",
          database_tables_verified: result?.table_count ?? 0,
          required_d1_tables: 7,
          price_observations: Number(prices?.total || 0),
          d1_window_start: windows.d1Start,
          d2_window_start: windows.d2Start,
          d2_archive_bound: Boolean(env.zorvena_market_archive),
          d2_archive_schema_ready: archiveSchemaReady,
          d2_price_observations: archiveCount,
          retention: { d1_days: 14, d2_days: 20, archive_schedule: "Sunday after daily collection", timezone: "Asia/Kolkata" },
          note: "D1 is the 14-day live store. D2 is the rolling 20-day archive. Weekly D1 deletion occurs only after D2 copy verification."
        });
      }


      if (url.pathname === "/api/archive/overview") {
        if (!env.zorvena_market_archive) return json({ error: "Historical archive binding is not configured" }, 503);
        const [count, dates, commodities] = await Promise.all([
          env.zorvena_market_archive.prepare("SELECT COUNT(*) AS total FROM price_observations").first(),
          env.zorvena_market_archive.prepare("SELECT MIN(observed_on) AS oldest, MAX(observed_on) AS newest FROM price_observations").first(),
          env.zorvena_market_archive.prepare("SELECT COUNT(DISTINCT commodity_key) AS total FROM price_observations").first()
        ]);
        const windows = rollingWindows();
        return json({
          service: "ZAROMAVIN Historical Market Intelligence",
          database: "zorvena-market-archive",
          access_mode: "read-only",
          retention_days: 20,
          archive_window_start: windows.d2Start,
          price_observations: Number(count?.total || 0),
          commodities: Number(commodities?.total || 0),
          oldest_observation: dates?.oldest || null,
          newest_observation: dates?.newest || null,
          note: "Live counts from the rolling 20-day archive database."
        });
      }

      if (url.pathname === "/api/archive/prices") {
        if (!env.zorvena_market_archive) {
          return json({ error: "Historical archive binding is not configured" }, 503);
        }
        const archiveFilters = ["observed_on >= ?", "observed_on <= ?"];
        const archiveValues = [];
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (!from || !validDate(from) || !to || !validDate(to)) {
          return json({ error: "Both from and to dates are required in YYYY-MM-DD format." }, 400);
        }
        if (from > to) return json({ error: "from cannot be later than to" }, 400);
        const spanDays = (Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000;
        if (spanDays > 30) {
          return json({ error: "Choose a maximum date range of 31 calendar days per request to protect the free archive database." }, 400);
        }
        archiveValues.push(from, to);
        const archiveExactFilters = [
          ["state", "admin1"],
          ["district", "admin2"],
          ["commodity", "commodity_key"],
          ["market", "market_name"]
        ];
        for (const [parameter, column] of archiveExactFilters) {
          const value = url.searchParams.get(parameter);
          if (value) {
            archiveFilters.push(column + " = ?");
            archiveValues.push(value.slice(0, 160));
          }
        }
        const rawLimit = Number(url.searchParams.get("limit") || 50);
        const rawOffset = Number(url.searchParams.get("offset") || 0);
        if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100 ||
            !Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > 50000) {
          return json({ error: "limit must be 1-100 and offset must be 0-50000" }, 400);
        }
        const rows = await env.zorvena_market_archive.prepare(
          "SELECT observed_on, country_code, admin1, admin2, locality, market_name, commodity_key, commodity_name_raw, variety, grade, price_type, min_price, max_price, modal_price, average_price, currency_code, unit_name, unit_quantity, source_key, source_url FROM price_observations WHERE " +
          archiveFilters.join(" AND ") +
          " ORDER BY observed_on DESC, commodity_name_raw ASC LIMIT ? OFFSET ?"
        ).bind(...archiveValues, rawLimit + 1, rawOffset).all();
        const resultRows = rows.results || [];
        const hasMore = resultRows.length > rawLimit;
        if (hasMore) resultRows.pop();
        return json({
          data: resultRows,
          pagination: { limit: rawLimit, offset: rawOffset, has_more: hasMore },
          filters: { from, to },
          access_mode: "read-only"
        });
      }

      if (url.pathname === "/api/archive/runs") {
        const result = await env.DB.prepare(
          "SELECT id, started_at, finished_at, status, d1_window_start, d2_window_start, records_copied, records_deleted_d1, records_expired_d2, error_summary FROM archive_runs ORDER BY started_at DESC LIMIT 20"
        ).all();
        return json({ data: result.results || [], count: result.results?.length || 0 });
      }

      if (url.pathname === "/api/imports") {
        const result = await env.DB.prepare(
          "SELECT batch_id, source_key, import_type, source_file, started_at, finished_at, status, records_received, records_valid, records_inserted, records_skipped, validation_errors, error_summary FROM import_batches ORDER BY started_at DESC LIMIT 25"
        ).all();
        return json({ data: result.results || [], count: result.results?.length || 0 });
      }

      if (url.pathname === "/api/sources") {
        const result = await env.DB.prepare(
          "SELECT source_key, name, base_url, country_code, price_types, expected_frequency, enabled, last_checked_at FROM data_sources ORDER BY name"
        ).all();
        return json({ data: result.results || [], count: result.results?.length || 0 });
      }

      if (url.pathname === "/api/commodities") {
        const result = await env.DB.prepare(
          "SELECT commodity_key, canonical_name, category FROM commodities ORDER BY canonical_name"
        ).all();
        return json({ data: result.results || [], count: result.results?.length || 0 });
      }

      if (url.pathname === "/api/prices") {
        const filters = [];
        const values = [];
        const exactFilters = [
          ["country", "country_code"],
          ["state", "admin1"],
          ["district", "admin2"],
          ["commodity", "commodity_key"],
          ["type", "price_type"],
          ["market", "market_name"]
        ];

        for (const [parameter, column] of exactFilters) {
          const value = url.searchParams.get(parameter);
          if (value) {
            filters.push(column + " = ?");
            values.push(value);
          }
        }

        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (from) {
          if (!validDate(from)) return json({ error: "from must use YYYY-MM-DD" }, 400);
          filters.push("observed_on >= ?");
          values.push(from);
        }
        if (to) {
          if (!validDate(to)) return json({ error: "to must use YYYY-MM-DD" }, 400);
          filters.push("observed_on <= ?");
          values.push(to);
        }
        if (from && to && from > to) return json({ error: "from cannot be later than to" }, 400);

        const where = filters.length ? " WHERE " + filters.join(" AND ") : "";
        const rawLimit = Number(url.searchParams.get("limit") || 50);
        const rawOffset = Number(url.searchParams.get("offset") || 0);
        if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100 ||
            !Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > 1000000) {
          return json({ error: "limit must be 1-100 and offset must be 0-1000000" }, 400);
        }

        const count = await env.DB.prepare(
          "SELECT COUNT(*) AS total FROM price_observations" + where
        ).bind(...values).first();

        const rows = await env.DB.prepare(
          "SELECT observed_on, country_code, admin1, admin2, locality, market_name, commodity_key, commodity_name_raw, variety, grade, price_type, min_price, max_price, modal_price, average_price, currency_code, unit_name, unit_quantity, source_key, source_url, collected_at, quality_note FROM price_observations" +
          where + " ORDER BY observed_on DESC, commodity_name_raw ASC LIMIT ? OFFSET ?"
        ).bind(...values, rawLimit, rawOffset).all();

        return json({
          data: rows.results || [],
          pagination: {
            total: count?.total || 0,
            limit: rawLimit,
            offset: rawOffset
          }
        });
      }

      return json({
        error: "Not found",
        available_endpoints: ["/health", "/api/sources", "/api/commodities", "/api/prices", "/api/imports", "/api/archive/overview", "/api/archive/prices", "/api/archive/runs", "POST /admin/import/agmarknet"]
      }, 404);
    } catch (error) {
      return json({
        error: "Database request failed",
        detail: error instanceof Error ? error.message : "Unknown error"
      }, 500);
    }
  }
};
