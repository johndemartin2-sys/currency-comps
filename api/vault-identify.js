// api/vault-identify.js
// My Currency Vault camera search: reads a photo of a note, returns what it is,
// the matching catalog rows and the registry sets it fits.
// Signed-in users with the vault_camera entitlement only; 50 searches a day each.
const { createClient } = require("@supabase/supabase-js");

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const MODEL = process.env.VAULT_VISION_MODEL || "claude-sonnet-5-5";
const DAILY_CAP = 50;

const PROMPT = `You are identifying a United States paper money note (or a graded holder containing one) from a photo.
Return ONLY a JSON object, no other text, with these keys (null when not visible or not sure):
{"type": "e.g. Silver Certificate, Federal Reserve Note, Legal Tender, National Bank Note, Gold Certificate, Fractional, Military Payment Certificate",
 "denomination": "e.g. $1",
 "series": "series exactly as printed, e.g. 1935A or 1934D",
 "friedberg": "Friedberg number if printed on a holder label or certain, e.g. 1611 or 2005-G; never guess",
 "district": "Federal Reserve district letter A-L if shown",
 "star": true or false,
 "serial": "full serial number as printed",
 "grader": "PMG, PCGS Banknote, CGA or null if raw",
 "grade": "grade as on the holder label, e.g. 64 EPQ; null if the note is raw",
 "raw_grade_estimate": "ONLY when the note is raw (not in a graded holder): your estimated grade range from what is visible, written as a short range such as VF 20-30 or AU 50-55; null if it is in a holder or the photo is too poor to judge",
 "cert": "holder certification number",
 "charter": "national bank charter number if a National",
 "confidence": "high, medium or low",
 "notes": "one short line on anything unclear"}`;

function json(res, code, body) { res.status(code).json(body); }

// Which Federal Reserve district a catalog row is for: its district field, else the letter after the number.
function rowDistrict(r) {
  const d = String(r.district || "").trim().toUpperCase();
  if (/^[A-L]$/.test(d)) return d;
  const dl = String(r.districts_letters || "").trim().toUpperCase();
  if (/^[A-L]$/.test(dl)) return dl;
  const m = String(r.fr_number || "").toUpperCase().match(/^\d+-?([A-L])/);
  return m ? m[1] : null;
}
// Plain = the base number or a district of it ("1955", "1955-A", "2056A", "2056-D*"). Anything longer is a variety.
function isPlain(r) { return /^[A-Z]{0,3}-?\d+-?[A-L]?\*?$/i.test(String(r.fr_number || "").trim()) || !/^\d/.test(String(r.fr_number || "").trim()); }
function varietyLabel(r) {
  // The A/B codes are not a fixed shade code in the source census, so the seal shade is read from the row's own type text.
  const fr = String(r.fr_number || "").toUpperCase(), t = String(r.type || "").toUpperCase();
  const m = fr.match(/^\d+-?[A-L]([A-Z]+)\*?$/), code = m ? m[1] : "";
  const out = [];
  if (/\bLGS\b/.test(t) || code === "LGS") out.push("light green seal");
  else if (/\bDGS\b/.test(t) || code === "DGS") out.push("dark green seal");
  if (/MULE/.test(t) || /^[AB]?M$/.test(code)) out.push("mule");
  const named = { W: "wide", N: "narrow", WI: "wide I", WII: "wide II", S: "specimen" }[code];
  if (named) out.push(named);
  return out.join(", ");
}

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return json(res, 405, { error: "Method not allowed" }); }
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return json(res, 401, { error: "Please sign in." });
    const { data: u, error: ue } = await supabase.auth.getUser(token);
    if (ue || !u || !u.user) return json(res, 401, { error: "Please sign in again." });
    const uid = u.user.id;

    const { data: ent } = await supabase.from("user_entitlements").select("id")
      .eq("user_id", uid).eq("product", "vault_camera").eq("status", "active").limit(1);
    if (!ent || !ent.length) return json(res, 403, { error: "Camera search is not on for this account yet." });

    const start = new Date(); start.setUTCHours(0, 0, 0, 0);
    const { count } = await supabase.from("vault_log").select("id", { count: "exact", head: true })
      .eq("user_id", uid).eq("event", "camera_search").gte("created_at", start.toISOString());
    if ((count || 0) >= DAILY_CAP) return json(res, 429, { error: "That's today's " + DAILY_CAP + " camera searches. More tomorrow." });

    const { image, media_type, context } = req.body || {};
    if (!image || typeof image !== "string") return json(res, 400, { error: "No photo received." });
    if (image.length > 2800000) return json(res, 413, { error: "Photo too large." });
    if (!process.env.ANTHROPIC_API_KEY) return json(res, 503, { error: "Camera search is not set up yet." });

    // Ask for the answer as a structured form, so the reply is always readable. One retry if it comes back empty.
    const KEYS = ["type","denomination","series","friedberg","district","star","serial","grader","grade","raw_grade_estimate","cert","charter","confidence","notes"];
    const ask = async () => {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: MODEL, max_tokens: 1024,
          messages: [{ role: "user", content: [
            { type: "image", source: { type: "base64", media_type: media_type || "image/jpeg", data: image } },
            { type: "text", text: PROMPT },
          ] }],
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { console.error("anthropic", r.status, j && j.error); return { ok: false, status: r.status, why: "api_" + r.status, msg: String((j && j.error && j.error.message) || "").slice(0, 200) }; }
      const text = (j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
      let got = null;
      try { got = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch (e) { got = null; }
      if (got && typeof got !== "object") got = null;
      const shape = { stop: j.stop_reason || null, len: text.length, brace: text.indexOf("{") >= 0, closed: text.lastIndexOf("}") > text.indexOf("{"), blocks: (j.content || []).map((c) => c.type).join(",") };
      const filled = got && KEYS.some((k) => got[k] != null && got[k] !== "" && k !== "star" && k !== "notes" && k !== "confidence");
      return { ok: true, id: got || {}, filled: !!filled, why: got ? (filled ? null : "nothing_read") : "unreadable_reply", shape };
    };
    let res1 = await ask(), tries = 1; const first = res1;
    if (!res1.ok || !res1.filled) { tries = 2; const res2 = await ask(); if (res2.ok && (res2.filled || !res1.ok)) res1 = res2; }
    if (!res1.ok) {
      await supabase.from("vault_log").insert({ user_id: uid, event: "camera_failed", detail: { where: context || null, failed: res1.why, tries, msg: res1.msg || null } });
      return json(res, 502, { error: "Could not read the photo right now. Try again." });
    }
    const id = res1.id;
    if (!res1.filled) {
      await supabase.from("vault_log").insert({ user_id: uid, event: "camera_failed", detail: { where: context || null, failed: res1.why, tries, confidence: id.confidence || null, shape: res1.shape || null } });
      return json(res, 422, { error: "Could not make out the note in that photo. Fill the frame with the note, avoid glare, and try again." });
    }

    // Catalog match: Friedberg number first, then denomination + series + type.
    const cols = "row_id,fr_number,denomination,series_designation,series_year,type,district,districts_letters";
    let rows = [];
    if (id.friedberg) {
      const { data: canon } = await supabase.rpc("fr_canon", { p_raw: String(id.friedberg) });
      if (canon) {
        const { data } = await supabase.from("catalog_master").select(cols).eq("fr_join_key", canon).neq("status", "invalid").limit(10);
        rows = data || [];
      }
    }
    if (!rows.length && id.denomination && id.series) {
      const { data } = await supabase.from("catalog_master").select(cols).neq("status", "invalid")
        .eq("denomination", String(id.denomination).replace(/\s/g, "")).eq("series_designation", String(id.series).replace(/^series\s+/i, "").trim()).limit(200);
      rows = data || [];
      const t = String(id.type || "").toLowerCase();
      const fam = /federal reserve bank/.test(t) ? /^federal reserve bank/i : /federal reserve/.test(t) ? /^(frn|federal reserve notes)/i
        : /silver/.test(t) ? /^silver/i : /legal|united states note/.test(t) ? /^legal/i : /gold/.test(t) ? /gold cert/i
        : /national/.test(t) ? /^national/i : /fraction/.test(t) ? /^fraction/i : /military/.test(t) ? /^military/i : null;
      if (fam) { const f = rows.filter((r) => fam.test(r.type || "")); if (f.length) rows = f; }
      if (id.district && rows.length > 1) {
        const d = String(id.district).trim().toUpperCase().slice(0, 1);
        const byDist = rows.filter((r) => rowDistrict(r) === d);
        if (byDist.length) rows = byDist;
      }
    }
    // Plain rows (the note itself, or its district) come first; variety rows are optional extras.
    rows.forEach((r) => { r.variety = !isPlain(r); r.variety_label = r.variety ? varietyLabel(r) : ""; });
    rows.sort((a, b) => (a.variety - b.variety) || String(a.fr_number).localeCompare(String(b.fr_number), undefined, { numeric: true }));
    rows = rows.slice(0, 40);
    const primary = rows.filter((r) => !r.variety);
    const setRows = primary.length ? primary : rows;

    // Registry sets that accept those notes (with the star flag).
    let sets = [];
    if (setRows.length) {
      const { data: acc } = await supabase.from("vault_slot_accepts").select("slot_id,star")
        .in("catalog_row_id", setRows.map((r) => r.row_id)).eq("star", !!id.star).limit(2000);
      const slotIds = [...new Set((acc || []).map((a) => a.slot_id))];
      if (slotIds.length) {
        const { data: sl } = await supabase.from("vault_slots").select("set_id").in("id", slotIds.slice(0, 1000));
        const setIds = [...new Set((sl || []).map((s) => s.set_id))];
        if (setIds.length) {
          const { data: st } = await supabase.from("vault_sets").select("id,name,category,kind").in("id", setIds);
          sets = st || [];
        }
      }
    }

    await supabase.from("vault_log").insert({
      user_id: uid, event: "camera_search",
      detail: { where: context || null, friedberg: id.friedberg || null, series: id.series || null, denomination: id.denomination || null,
        confidence: id.confidence || null, grade_estimate: !!id.raw_grade_estimate, tries, first_try: tries > 1 ? { why: first.why, msg: first.msg || null, shape: first.shape || null } : null, catalog_matches: rows.length, sets: sets.length },
    });

    return json(res, 200, { id, matches: rows, sets, left: DAILY_CAP - (count || 0) - 1 });
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: "Something went wrong reading the photo." });
  }
};
