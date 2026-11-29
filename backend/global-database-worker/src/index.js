import { importPKCS8, SignJWT } from "jose";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const BIGQUERY_SCOPE = "https://www.googleapis.com/auth/bigquery";
let cachedGoogleToken = null;

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors(origin) }
  });
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function decodeField(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(item => decodeField(item?.v));
  if (typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "v")) {
    if (Array.isArray(value.v)) return value.v.map(item => decodeField(item?.v));
    return decodeField(value.v);
  }
  return value;
}

function rowsToObjects(result) {
  const fields = result.schema?.fields || [];
  return (result.rows || []).map(row => {
    const output = {};
    fields.forEach((field, index) => {
      output[field.name] = decodeField(row.f?.[index]?.v);
    });
    return output;
  });
}

async function getGoogleAccessToken(env) {
  if (cachedGoogleToken && cachedGoogleToken.expiresAt > Date.now() + 60000) {
    return cachedGoogleToken.accessToken;
  }

  let account;
  try {
    account = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  } catch {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON secret is missing or is not valid JSON.");
  }
  if (!account.client_email || !account.private_key || !account.token_uri) {
    throw new Error("Service-account JSON must include client_email, private_key and token_uri.");
  }

  const privateKey = await importPKCS8(account.private_key, "RS256");
  const assertion = await new SignJWT({ scope: BIGQUERY_SCOPE })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(account.client_email)
    .setAudience(account.token_uri || GOOGLE_TOKEN_URL)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);

  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion
  });
  const response = await fetch(account.token_uri || GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Google token exchange returned a non-JSON response (HTTP " + response.status + ").");
  }
  if (!response.ok || !data.access_token) {
    // Preserve Google's safe OAuth diagnostic fields, but never include the
    // signed assertion, private key, or complete response body in errors.
    const code = typeof data.error === "string" ? data.error : "unknown_error";
    const description = typeof data.error_description === "string"
      ? data.error_description.slice(0, 300)
      : "No error description was provided.";
    throw new Error("Google token exchange failed (HTTP " + response.status + ", " + code + "): " + description);
  }

  cachedGoogleToken = {
    accessToken: data.access_token,
    expiresAt: Date.now() + Math.max(60, Number(data.expires_in || 3600)) * 1000
  };
  return data.access_token;
}

async function runQuery(env, sql, parameters = []) {
  const accessToken = await getGoogleAccessToken(env);
  const project = encodeURIComponent(env.PROJECT_ID);
  const endpoint = "https://bigquery.googleapis.com/bigquery/v2/projects/" + project + "/queries";

  const queryParameters = parameters.map(parameter => ({
    name: parameter.name,
    parameterType: { type: parameter.type },
    parameterValue: { value: parameter.value }
  }));

  const headers = {
    "Authorization": "Bearer " + accessToken,
    "Content-Type": "application/json"
  };
  const requestBody = {
    query: sql,
    useLegacySql: false,
    parameterMode: "NAMED",
    queryParameters,
    timeoutMs: 10000,
    maxResults: 1000
  };

  async function readResponse(response) {
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("BigQuery returned an unreadable response (HTTP " + response.status + ").");
    }
    if (!response.ok) {
      const reason = data.error?.errors?.[0]?.reason || "";
      const message = data.error?.message || "BigQuery query failed.";
      throw new Error(reason + (reason ? ": " : "") + message);
    }
    if (data.errorResult?.message) {
      throw new Error(data.errorResult.message);
    }
    return data;
  }

  let data = await readResponse(await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(requestBody)
  }));

  // jobs.query can return jobComplete=false after its timeout. The job has
  // still been created; poll getQueryResults instead of incorrectly treating
  // a normal asynchronous completion as a failed database connection.
  const jobId = data.jobReference?.jobId;
  if (!data.jobComplete && jobId) {
    const location = data.location || data.jobReference?.location;
    const resultsUrl = "https://bigquery.googleapis.com/bigquery/v2/projects/" +
      project + "/queries/" + encodeURIComponent(jobId);
    for (let attempt = 0; attempt < 3 && !data.jobComplete; attempt++) {
      const pollUrl = new URL(resultsUrl);
      pollUrl.searchParams.set("timeoutMs", "5000");
      pollUrl.searchParams.set("maxResults", "1000");
      if (location) pollUrl.searchParams.set("location", location);
      data = await readResponse(await fetch(pollUrl.toString(), { headers }));
    }
  }

  if (!data.jobComplete) {
    throw new Error("BigQuery query is still running after polling. Retry the request; the query job was created successfully.");
  }

  // jobs.query and jobs.getQueryResults return only the first page. Follow
  // pageToken so callers receive the complete result set, with a hard cap to
  // prevent unexpectedly large responses from exhausting Worker memory.
  const pages = [data];
  const maxPages = 10;
  const location = data.location || data.jobReference?.location;
  const resultsUrl = jobId
    ? "https://bigquery.googleapis.com/bigquery/v2/projects/" + project +
      "/queries/" + encodeURIComponent(jobId)
    : null;
  while (pages[pages.length - 1].pageToken) {
    if (!resultsUrl || pages.length >= maxPages) {
      throw new Error("BigQuery returned more than " + (maxPages * 1000) +
        " result rows. Narrow the query or request a smaller page.");
    }
    const pollUrl = new URL(resultsUrl);
    pollUrl.searchParams.set("pageToken", pages[pages.length - 1].pageToken);
    pollUrl.searchParams.set("maxResults", "1000");
    pollUrl.searchParams.set("timeoutMs", "5000");
    if (location) pollUrl.searchParams.set("location", location);
    const nextPage = await readResponse(await fetch(pollUrl.toString(), { headers }));
    if (!nextPage.jobComplete) {
      throw new Error("BigQuery result pagination returned an incomplete page. Retry the request.");
    }
    pages.push(nextPage);
  }
  return pages.flatMap(rowsToObjects);
}
function intParam(value, fallback, max) {
  if (value === null || value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) return fallback;
  return Math.min(number, max);
}

function addExactFilter(params, where, searchParams, key, column) {
  const value = (searchParams.get(key) || "").trim();
  if (value) {
    // Directory filters should not fail only because a user entered different capitalization.
    where.push("LOWER(TRIM(" + column + ")) = LOWER(TRIM(@" + key + "))");
    params.push({ name: key, type: "STRING", value });
  }
}

function table(env, name) {
  return "`" + env.PROJECT_ID + "." + env.DATASET_ID + "." + name + "`";
}

async function handleApi(request, env, url) {
  if (url.pathname === "/health") {
    // Verify access to the actual tables used by the dashboard. SELECT 1 alone
    // only proves that BigQuery accepts a trivial query; it does not verify
    // dataset/table permissions or that the required tables exist.
    const requiredTables = [
      "global_companies",
      "global_people",
      "company_sources",
      "person_sources",
      "agri_sectors",
      "agri_industries",
      "agri_subsectors",
      "company_divisions"
    ];
    // Run independent table checks concurrently so one slow table does not
    // make the entire health endpoint wait through eight sequential query jobs.
    const checks = await Promise.all(requiredTables.map(async name => {
      try {
        const rows = await runQuery(env, "SELECT COUNT(*) AS row_count FROM " + table(env, name));
        return { table: name, status: "ok", row_count: Number(rows[0]?.row_count || 0) };
      } catch (error) {
        return {
          table: name,
          status: "error",
          detail: error instanceof Error ? error.message : "Unknown BigQuery error"
        };
      }
    }));
    const failed = checks.filter(check => check.status !== "ok");
    return {
      service: "ZORVENA Global Database API",
      status: failed.length ? "degraded" : "ready",
      database: env.DATASET_ID,
      mode: "read-only",
      checked_tables: checks.length,
      failed_tables: failed.length,
      checks
    };
  }

  if (url.pathname === "/api/import/check-duplicates") {
    if (request.method !== "POST") return { __status: 405, error: "Use POST for duplicate checks." };
    let body;
    try {
      const rawBody = await request.text();
      if (new TextEncoder().encode(rawBody).byteLength > 65536) {
        return { __status: 413, error: "Request body is too large." };
      }
      body = JSON.parse(rawBody);
    } catch {
      return { __status: 400, error: "Request body must be valid JSON." };
    }
    const targets = {
      companies: { table: "global_companies", id: "company_id" },
      people: { table: "global_people", id: "person_id" },
      sources: { table: "company_sources", id: "company_source_id" },
      person_sources: { table: "person_sources", id: "person_source_id" }
    };
    const target = targets[body?.target];
    if (!target) return { __status: 400, error: "Unsupported import target." };
    if (!Array.isArray(body?.ids) || body.ids.length < 1 || body.ids.length > 500) return { __status: 400, error: "Provide between 1 and 500 record IDs per check." };
    const ids = [...new Set(body.ids.map(value => typeof value === "string" ? value.trim() : ""))];
    if (ids.some(value => !value || value.length > 128)) return { __status: 400, error: "Every record ID must be a non-empty string of at most 128 characters." };
    const params = ids.map((value, index) => ({ name: "id" + index, type: "STRING", value }));
    const inList = params.map(parameter => "@" + parameter.name).join(", ");
    const sql = "SELECT " + target.id + " AS record_id FROM " + table(env, target.table) + " WHERE " + target.id + " IN (" + inList + ")";
    const rows = await runQuery(env, sql, params);
    return { data: { target: body.target, checked: ids.length, existing_ids: rows.map(row => String(row.record_id)), duplicate_count: rows.length, read_only: true } };
  }

  if (url.pathname === "/api/schema") {
    const sql = `SELECT table_name, ordinal_position, column_name, data_type, is_nullable
      FROM ${table(env, "INFORMATION_SCHEMA.COLUMNS")}
      WHERE table_name IN ('global_companies','global_people','company_sources','person_sources')
      ORDER BY table_name, ordinal_position`;
    const [columns, counts] = await Promise.all([
      runQuery(env, sql),
      runQuery(env, `SELECT 'global_companies' AS table_name, COUNT(*) AS row_count FROM ${table(env, "global_companies")}
        UNION ALL SELECT 'global_people', COUNT(*) FROM ${table(env, "global_people")}
        UNION ALL SELECT 'company_sources', COUNT(*) FROM ${table(env, "company_sources")}
        UNION ALL SELECT 'person_sources', COUNT(*) FROM ${table(env, "person_sources")}
        ORDER BY table_name`)
    ]);
    return { data: { columns, counts, read_only: true } };
  }

  if (url.pathname === "/api/overview") {
    const sql = `SELECT
      (SELECT COUNT(*) FROM ${table(env, "global_companies")}) AS companies,
      (SELECT COUNT(*) FROM ${table(env, "global_people")}) AS people,
      (SELECT COUNT(*) FROM ${table(env, "agri_sectors")}) AS sectors,
      (SELECT COUNT(*) FROM ${table(env, "agri_industries")}) AS industries,
      (SELECT COUNT(*) FROM ${table(env, "agri_subsectors")}) AS subsectors,
      (SELECT COUNT(*) FROM ${table(env, "company_divisions")}) AS divisions`;
    const rows = await runQuery(env, sql);
    return { data: rows[0] || {} };
  }

  if (url.pathname === "/api/taxonomy") {
    const [sectors, industries, subsectors, divisions] = await Promise.all([
      runQuery(env, `SELECT sector_id, sector_name, sector_description FROM ${table(env, "agri_sectors")} ORDER BY sector_id`),
      runQuery(env, `SELECT industry_id, sector_id, industry_name FROM ${table(env, "agri_industries")} ORDER BY industry_id`),
      runQuery(env, `SELECT subsector_id, industry_id, subsector_name FROM ${table(env, "agri_subsectors")} ORDER BY subsector_id`),
      runQuery(env, `SELECT division_id, division_name, division_description, status FROM ${table(env, "company_divisions")} ORDER BY division_id`)
    ]);
    return { data: { sectors, industries, subsectors, divisions } };
  }

  if (url.pathname === "/api/suggestions") {
    const field = (url.searchParams.get("field") || "").trim();
    const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
    const fields = {
      companyCountry: ["global_companies", "country"],
      companyType: ["global_companies", "business_type"],
      companyVerification: ["global_companies", "verification_status"],
      peoplePurchasing: ["global_people", "purchasing_responsibility"],
      peopleProduct: ["global_people", "product_interest"],
      peopleCountry: ["global_people", "country"],
      peopleDepartment: ["global_people", "department"],
      peopleRole: ["global_people", "decision_role"],
      peopleVerification: ["global_people", "verification_status"],
      peoplePermission: ["global_people", "outreach_permission_status"]
    };
    const selected = fields[field];
    if (!selected) throw new Error("Unsupported suggestion field.");
    const [tableName, column] = selected;
    const params = [];
    const where = " WHERE `" + column + "` IS NOT NULL AND TRIM(CAST(`" + column + "` AS STRING)) != ''";
    let searchWhere = "";
    if (q) {
      searchWhere = " AND LOWER(CAST(`" + column + "` AS STRING)) LIKE CONCAT('%', LOWER(@q), '%')";
      params.push({ name: "q", type: "STRING", value: q });
    }
    const sql = `SELECT DISTINCT CAST(${column} AS STRING) AS value
      FROM ${table(env, tableName)}${where}${searchWhere}
      ORDER BY value LIMIT 100`;
    return { data: await runQuery(env, sql, params) };
  }

  if (url.pathname === "/api/companies") {
    const params = [];
    const where = [];
    const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
    if (q) {
      where.push("(LOWER(company_name) LIKE CONCAT('%', LOWER(@q), '%') OR LOWER(official_website) LIKE CONCAT('%', LOWER(@q), '%'))");
      params.push({ name: "q", type: "STRING", value: q });
    }
    addExactFilter(params, where, url.searchParams, "country", "country");
    addExactFilter(params, where, url.searchParams, "sector_id", "sector_id");
    addExactFilter(params, where, url.searchParams, "industry_id", "industry_id");
    addExactFilter(params, where, url.searchParams, "subsector_id", "subsector_id");
    addExactFilter(params, where, url.searchParams, "business_type", "business_type");
    addExactFilter(params, where, url.searchParams, "verification_status", "verification_status");

    const limit = intParam(url.searchParams.get("limit"), 50, 100);
    const offset = intParam(url.searchParams.get("offset"), 0, 1000000);
    const whereSql = where.length ? " WHERE " + where.join(" AND ") : "";
    const sql = `SELECT company_id, company_name, country, state_region, city, official_website,
      linkedin_url, sector_id, industry_id, subsector_id, division_summary, business_type,
      products_services, trade_activity, verification_status, source_url, last_verified_at
      FROM ${table(env, "global_companies")}${whereSql}
      ORDER BY company_name, company_id LIMIT ${limit} OFFSET ${offset}`;
    const countSql = `SELECT COUNT(*) AS total FROM ${table(env, "global_companies")}${whereSql}`;
    const [data, count] = await Promise.all([runQuery(env, sql, params), runQuery(env, countSql, params)]);
    return { data, pagination: { total: Number(count[0]?.total || 0), limit, offset } };
  }

  if (url.pathname === "/api/sources") {
    const schemaSql = `SELECT table_name, column_name
      FROM \`${env.PROJECT_ID}.${env.DATASET_ID}.INFORMATION_SCHEMA.COLUMNS\`
      WHERE table_name IN ("company_sources", "person_sources")
      ORDER BY table_name, ordinal_position`;
    const [schema, companySources, personSources] = await Promise.all([
      runQuery(env, schemaSql),
      runQuery(env, `SELECT * FROM ${table(env, "company_sources")} LIMIT 100`),
      runQuery(env, `SELECT * FROM ${table(env, "person_sources")} LIMIT 100`)
    ]);
    const data = [
      ...companySources.map(row => ({ ...row, source_table: "company_sources", entity_type: "Company" })),
      ...personSources.map(row => ({ ...row, source_table: "person_sources", entity_type: "Person" }))
    ];
    return {
      data,
      schema,
      pagination: { returned: data.length, limit: 100, capped: data.length === 100 }
    };
  }

  if (url.pathname === "/api/people") {
    const params = [];
    const where = [];
    const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
    if (q) {
      where.push("(LOWER(full_name) LIKE CONCAT('%', LOWER(@q), '%') OR LOWER(job_title) LIKE CONCAT('%', LOWER(@q), '%'))");
      params.push({ name: "q", type: "STRING", value: q });
    }
    addExactFilter(params, where, url.searchParams, "company_id", "company_id");
    addExactFilter(params, where, url.searchParams, "purchasing_responsibility", "purchasing_responsibility");
    addExactFilter(params, where, url.searchParams, "product_interest", "product_interest");
    addExactFilter(params, where, url.searchParams, "country", "country");
    addExactFilter(params, where, url.searchParams, "department", "department");
    addExactFilter(params, where, url.searchParams, "decision_role", "decision_role");
    addExactFilter(params, where, url.searchParams, "verification_status", "verification_status");
    addExactFilter(params, where, url.searchParams, "outreach_permission_status", "outreach_permission_status");

    const limit = intParam(url.searchParams.get("limit"), 50, 100);
    const offset = intParam(url.searchParams.get("offset"), 0, 1000000);
    const whereSql = where.length ? " WHERE " + where.join(" AND ") : "";
    const sql = `SELECT p.person_id, p.company_id, c.company_name, p.full_name, p.job_title, p.department, p.country,
      p.linkedin_profile, p.business_email, p.business_phone, p.contact_location, p.decision_role,
      p.purchasing_responsibility, p.product_interest, p.verification_status, p.outreach_permission_status
      FROM ${table(env, "global_people")} p
      LEFT JOIN ${table(env, "global_companies")} c ON p.company_id = c.company_id${whereSql.replace(/(?<!@)\b(company_id|country|department|decision_role|verification_status|outreach_permission_status|purchasing_responsibility|product_interest)\b/g, "p.$1")}
      ORDER BY p.full_name, p.person_id LIMIT ${limit} OFFSET ${offset}`;
    const countSql = `SELECT COUNT(*) AS total FROM ${table(env, "global_people")}${whereSql}`;
    const [data, count] = await Promise.all([runQuery(env, sql, params), runQuery(env, countSql, params)]);
    return { data, pagination: { total: Number(count[0]?.total || 0), limit, offset } };
  }

  return null;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigin = env.ALLOWED_ORIGIN || "https://venkateshwari-p.github.io";

    if (origin && origin !== allowedOrigin) {
      return new Response("Origin not allowed", { status: 403 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(allowedOrigin) });
    }

    const url = new URL(request.url);
    const isDuplicateCheck = url.pathname === "/api/import/check-duplicates";
    if (request.method !== "GET" && !(isDuplicateCheck && request.method === "POST")) return json({ error: "Method not allowed" }, 405, allowedOrigin);
    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (isDuplicateCheck && contentLength > 65536) return json({ error: "Request body is too large." }, 413, allowedOrigin);

    const authorization = request.headers.get("Authorization") || "";
    const suppliedToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!env.ADMIN_API_TOKEN || !constantTimeEqual(suppliedToken, env.ADMIN_API_TOKEN)) {
      return json({ error: "Unauthorized. Enter the database API access token." }, 401, allowedOrigin);
    }

    try {
      const result = await handleApi(request, env, url);
      if (!result) return json({ error: "Not found", available_endpoints: ["/health", "/api/overview", "/api/schema", "/api/taxonomy", "/api/suggestions", "/api/companies", "/api/people", "/api/sources", "/api/import/check-duplicates"] }, 404, allowedOrigin);
      const status = result.__status || 200;
      if (result.__status) delete result.__status;
      return json(result, status, allowedOrigin);
    } catch (error) {
      return json({
        error: "Database request failed",
        detail: error instanceof Error ? error.message : "Unknown error"
      }, 502, allowedOrigin);
    }
  }
};
