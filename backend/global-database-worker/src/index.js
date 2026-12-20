const DEFAULT_ORIGIN = "https://venkateshwari-p.github.io";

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
function intParam(value, fallback, max) {
  const n = Number(value);
  return value === null || value === "" || !Number.isInteger(n) || n < 0 ? fallback : Math.min(n, max);
}
function slug(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
function uniqueBy(rows, key) {
  const seen = new Set();
  return rows.filter(row => {
    const value = String(row[key] ?? "").trim();
    if (!value || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}
function supabaseConfig(env) {
  const base = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = env.SUPABASE_SECRET_KEY || "";
  if (!base || !key) throw new Error("Supabase configuration missing. Set SUPABASE_URL and SUPABASE_SECRET_KEY in Cloudflare Worker secrets/variables.");
  return { base, key };
}
async function sbRequest(env, table, params = {}, options = {}) {
  const { base, key } = supabaseConfig(env);
  const url = new URL(base + "/rest/v1/" + table);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
  }
  const headers = {
    apikey: key,
    Accept: "application/json",
    "Accept-Profile": "public",
    "Content-Profile": "public"
  };
  if (options.count) headers.Prefer = "count=exact";
  if (options.head) headers.Prefer = "count=exact";
  if (options.range) {
    headers.Range = options.range;
    headers["Range-Unit"] = "items";
  }
  const response = await fetch(url.toString(), {
    method: options.head ? "HEAD" : "GET",
    headers
  });
  if (!response.ok) {
    let detail = "";
    try {
      const body = await response.json();
      detail = body.message || body.details || body.hint || body.code || "";
    } catch {}
    throw new Error("Supabase " + table + " request failed (HTTP " + response.status + ")" + (detail ? ": " + detail : ""));
  }
  const contentRange = response.headers.get("Content-Range") || "";
  const totalText = contentRange.split("/")[1];
  const total = totalText && totalText !== "*" ? Number(totalText) : null;
  if (options.head) return { data: [], total };
  const data = await response.json();
  return { data: Array.isArray(data) ? data : [], total };
}
async function allRows(env, table, select = "*", limit = 1000) {
  const result = await sbRequest(env, table, { select, order: "id.asc" }, { range: "0-" + (limit - 1) });
  return result.data;
}
async function countRows(env, table) {
  const result = await sbRequest(env, table, { select: "id" }, { head: true });
  return result.total ?? 0;
}
function addEq(params, search, key, column = key) {
  const value = (search.get(key) || "").trim();
  if (value) params[column] = "eq." + value;
}
function addTextSearch(params, search, columns) {
  const q = (search.get("q") || "").trim().slice(0, 120);
  if (q) params.or = "(" + columns.map(c => c + ".ilike.*" + q.replace(/[,*()]/g, " ") + "*").join(",") + ")";
}
function rangeFor(url) {
  const limit = intParam(url.searchParams.get("limit"), 50, 100);
  const offset = intParam(url.searchParams.get("offset"), 0, 1000000);
  return { limit, offset, range: offset + "-" + (offset + limit - 1) };
}
async function taxonomyData(env) {
  const rows = await allRows(env, "industries", "*", 5000);
  const sectors = uniqueBy(rows.map(r => ({ sector_id: r.sector_id || slug(r.sector), sector_name: r.sector, sector_description: r.description || "" })), "sector_id");
  const industries = uniqueBy(rows.map(r => ({ industry_id: r.industry_id || slug(r.industry), sector_id: r.sector_id || slug(r.sector), industry_name: r.industry })), "industry_id");
  const subsectors = uniqueBy(rows.filter(r => r.subsector).map(r => ({ subsector_id: r.subsector_id || slug(r.subsector), industry_id: r.industry_id || slug(r.industry), subsector_name: r.subsector })), "subsector_id");
  const divisions = uniqueBy(rows.filter(r => r.division_name || r.division_code).map(r => ({
    division_id: r.division_code || slug(r.division_name),
    division_name: r.division_name || r.division_code,
    division_description: r.description || "",
    status: "ACTIVE"
  })), "division_id");
  return { sectors, industries, subsectors, divisions };
}
async function handleApi(request, env, url) {
  if (url.pathname === "/health") {
    const tables = ["companies", "people", "industries", "sources", "import_batches"];
    const checks = await Promise.all(tables.map(async table => {
      try { return { table, status: "ok", row_count: await countRows(env, table) }; }
      catch (e) { return { table, status: "error", detail: e.message }; }
    }));
    const failed = checks.filter(x => x.status !== "ok");
    return {
      service: "ZORVENA Global Database API",
      status: failed.length ? "degraded" : "ready",
      database: "Supabase",
      mode: "read-only",
      checked_tables: checks.length,
      failed_tables: failed.length,
      checks
    };
  }

  if (url.pathname === "/api/overview") {
    const [companies, people, industries, sources, taxonomy] = await Promise.all([
      countRows(env, "companies"), countRows(env, "people"), countRows(env, "industries"),
      countRows(env, "sources"), taxonomyData(env)
    ]);
    return { data: {
      companies, people, industries,
      subsectors: taxonomy.subsectors.length,
      sectors: taxonomy.sectors.length,
      divisions: taxonomy.divisions.length,
      sources
    }};
  }

  if (url.pathname === "/api/taxonomy") return { data: await taxonomyData(env) };

  if (url.pathname === "/api/schema") {
    const tables = ["companies", "people", "industries", "sources", "import_batches"];
    const counts = await Promise.all(tables.map(async table_name => ({ table_name, row_count: await countRows(env, table_name) })));
    const columns = {
      companies: ["id","company_name","legal_name","registration_number","registration_country","website","domain","country","state_region","city","address","postal_code","business_type","company_type","sector","industry","subsector","sector_id","industry_id","subsector_id","division_summary","products_services","trade_activity","operating_status","public_email","public_phone","linkedin_url","employee_count","employee_range","year_established","company_status","verification_status","verification_notes","source_url","source_checked_at","last_verified_at","created_at","updated_at"],
      people: ["id","company_id","full_name","first_name","last_name","job_title","department","seniority_level","work_email","business_phone","linkedin_url","country","city","contact_location","decision_role","purchasing_responsibility","product_interest","contact_type","decision_maker","outreach_permission_status","verification_status","verification_notes","source_url","source_checked_at","last_verified_at","created_at","updated_at"],
      industries: ["id","sector","industry","subsector","division_code","division_name","description","classification_source","created_at"],
      sources: ["id","company_id","person_id","source_url","source_name","source_type","evidence_description","verification_result","checked_at","fields_supported","retrieved_at","source_published_at","terms_or_licence_url","attribution_required","review_status","reviewer_notes","created_at"],
      import_batches: ["id","batch_name","source_region","imported_companies","imported_people","skipped_duplicates","rejected_records","import_status","notes","created_at","completed_at"]
    };
    const rows = Object.entries(columns).flatMap(([table_name, names]) => names.map((column_name, i) => ({
      table_name, ordinal_position: i + 1, column_name, data_type: "declared", is_nullable: null
    })));
    return { data: { columns: rows, counts, read_only: true } };
  }

  if (url.pathname === "/api/suggestions") {
    const field = (url.searchParams.get("field") || "").trim();
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const map = {
      companyCountry: ["companies","country"], companyType: ["companies","business_type"], companyVerification: ["companies","verification_status"],
      peoplePurchasing: ["people","purchasing_responsibility"], peopleProduct: ["people","product_interest"], peopleCountry: ["people","country"],
      peopleDepartment: ["people","department"], peopleRole: ["people","decision_role"], peopleVerification: ["people","verification_status"],
      peoplePermission: ["people","outreach_permission_status"]
    };
    const selected = map[field];
    if (!selected) return { __status: 400, error: "Unsupported suggestion field." };
    const rows = await allRows(env, selected[0], selected[1], 1000);
    const values = [...new Set(rows.map(r => r[selected[1]]).filter(v => v !== null && v !== undefined && String(v).trim()).map(String))]
      .filter(v => !q || v.toLowerCase().includes(q)).sort((a,b) => a.localeCompare(b)).slice(0,100);
    return { data: values.map(value => ({ value })) };
  }

  if (url.pathname === "/api/companies") {
    const params = { select: "id,company_name,country,state_region,city,website,linkedin_url,sector_id,industry_id,subsector_id,division_summary,business_type,products_services,trade_activity,verification_status,source_url,last_verified_at,employee_range,company_type,legal_name,description" };
    addTextSearch(params, url.searchParams, ["company_name","website"]);
    for (const key of ["country","sector_id","industry_id","subsector_id","business_type","verification_status"]) addEq(params, url.searchParams, key);
    const { limit, offset, range } = rangeFor(url);
    params.order = "company_name.asc";
    const result = await sbRequest(env, "companies", params, { range, count: true });
    const data = result.data.map(r => ({
      ...r, company_id: r.id, official_website: r.website,
      company_name: r.company_name || r.legal_name || "(Unnamed company)"
    }));
    return { data, pagination: { total: result.total ?? data.length, limit, offset } };
  }

  if (url.pathname === "/api/people") {
    const params = { select: "id,company_id,full_name,job_title,department,country,linkedin_url,work_email,business_phone,contact_location,decision_role,purchasing_responsibility,product_interest,verification_status,outreach_permission_status" };
    addTextSearch(params, url.searchParams, ["full_name","job_title"]);
    for (const key of ["company_id","purchasing_responsibility","product_interest","country","department","decision_role","verification_status","outreach_permission_status"]) addEq(params, url.searchParams, key);
    const { limit, offset, range } = rangeFor(url);
    params.order = "full_name.asc";
    const [result, companies] = await Promise.all([
      sbRequest(env, "people", params, { range, count: true }),
      allRows(env, "companies", "id,company_name,legal_name", 5000)
    ]);
    const companyMap = new Map(companies.map(c => [String(c.id), c.company_name || c.legal_name || ""]));
    const data = result.data.map(r => ({
      ...r, person_id: r.id, company_name: companyMap.get(String(r.company_id)) || "",
      linkedin_profile: r.linkedin_url, business_email: r.work_email
    }));
    return { data, pagination: { total: result.total ?? data.length, limit, offset } };
  }

  if (url.pathname === "/api/sources") {
    const [sources, companies, people] = await Promise.all([
      allRows(env, "sources", "*", 100),
      allRows(env, "companies", "id,company_name,legal_name", 5000),
      allRows(env, "people", "id,full_name", 5000)
    ]);
    const companyMap = new Map(companies.map(r => [String(r.id), r.company_name || r.legal_name || ""]));
    const peopleMap = new Map(people.map(r => [String(r.id), r.full_name || ""]));
    const data = sources.map(r => ({
      ...r,
      source_id: r.id,
      entity_type: r.company_id ? "Company" : "Person",
      company_name: r.company_id ? (companyMap.get(String(r.company_id)) || "") : "",
      full_name: r.person_id ? (peopleMap.get(String(r.person_id)) || "") : "",
      source_table: "sources",
      source_url: r.source_url,
      verification_status: r.verification_result
    }));
    return { data, schema: Object.keys(sources[0] || {}).map(column_name => ({ table_name: "sources", column_name })), pagination: { returned: data.length, limit: 100, capped: sources.length >= 100 } };
  }

  if (url.pathname === "/api/import/check-duplicates") {
    if (request.method !== "POST") return { __status: 405, error: "Use POST for duplicate checks." };
    let body;
    try {
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > 65536) return { __status: 413, error: "Request body is too large." };
      body = JSON.parse(raw);
    } catch { return { __status: 400, error: "Request body must be valid JSON." }; }
    const map = { companies: ["companies","id"], people: ["people","id"], sources: ["sources","id"], person_sources: ["sources","id"] };
    const target = map[body?.target];
    if (!target) return { __status: 400, error: "Unsupported import target." };
    if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 500) return { __status: 400, error: "Provide between 1 and 500 record IDs." };
    const ids = [...new Set(body.ids.map(x => typeof x === "string" ? x.trim() : ""))];
    if (ids.some(x => !x || x.length > 128)) return { __status: 400, error: "Every record ID must be a non-empty string." };
    const result = await sbRequest(env, target[0], { select: target[1], [target[1]]: "in.(" + ids.join(",") + ")" });
    const existing = result.data.map(r => String(r[target[1]]));
    return { data: { target: body.target, checked: ids.length, existing_ids: existing, duplicate_count: existing.length, read_only: true } };
  }

  return null;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigin = env.ALLOWED_ORIGIN || DEFAULT_ORIGIN;
    if (origin && origin !== allowedOrigin) return new Response("Origin not allowed", { status: 403 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(allowedOrigin) });
    const url = new URL(request.url);
    const duplicateCheck = url.pathname === "/api/import/check-duplicates";
    if (request.method !== "GET" && !(duplicateCheck && request.method === "POST")) return json({ error: "Method not allowed" }, 405, allowedOrigin);
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!env.ADMIN_API_TOKEN || !constantTimeEqual(token, env.ADMIN_API_TOKEN)) {
      return json({ error: "Unauthorized. Enter the database API access token." }, 401, allowedOrigin);
    }
    try {
      const result = await handleApi(request, env, url);
      if (!result) return json({ error: "Not found", available_endpoints: ["/health","/api/overview","/api/schema","/api/taxonomy","/api/suggestions","/api/companies","/api/people","/api/sources","/api/import/check-duplicates"] }, 404, allowedOrigin);
      const status = result.__status || 200;
      delete result.__status;
      return json(result, status, allowedOrigin);
    } catch (error) {
      return json({ error: "Database request failed", detail: error instanceof Error ? error.message : "Unknown error" }, 502, allowedOrigin);
    }
  }
};
