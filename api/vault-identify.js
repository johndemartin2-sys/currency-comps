// api/vault-identify.js
// My Currency Vault camera search: reads a photo of a note, returns what it is,
// the matching catalog rows and the registry sets it fits.
// Signed-in users with the vault_camera entitlement, plus paid and trial members from the comps app; 50 searches a day each.
const { createClient } = require("@supabase/supabase-js");

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const MODEL = process.env.VAULT_VISION_MODEL || "claude-sonnet-5-5";
const DAILY_CAP = 50;
// Temporary no-limit accounts: user id -> when the exception ends (UTC).
const NO_CAP_UNTIL = { "0c16945b-ff3e-40dd-9084-d4c8df6c4519": "2027-01-03T05:00:00Z" }; // through 2 Jan 2027, Eastern

const PROMPT = `You are identifying a United States paper money note (or a graded holder containing one) from a photo.
Return ONLY a JSON object, no other text, with these keys (null when not visible or not sure):
{"type": "e.g. Silver Certificate, Federal Reserve Note, Legal Tender, National Bank Note, Gold Certificate, Fractional, Military Payment Certificate",
 "denomination": "e.g. $1",
 "series": "series exactly as printed, e.g. 1935A or 1934D",
 "friedberg": "Friedberg number if printed on a holder label or certain, e.g. 1611 or 2005-G; never guess. For Fractional currency, work out the exact number from the issue, denomination, design, perforations or straight edges, monogram, signatures and surcharges",
 "district": "Federal Reserve district letter A-L if shown",
 "star": true or false,
 "serial": "full serial number as printed",
 "grader": "PMG, PCGS Banknote, CGA or null if raw",
 "grade": "grade as on the holder label INCLUDING the EPQ or PPQ designation when shown, e.g. 64 EPQ or 65 PPQ. PMG prints EPQ and PCGS prints PPQ; the letters are small and may sit beside, under or after the number or grade words such as Gem Uncirculated or Gem New, so look for them before answering; never add them if they are not on the label; null if the note is raw",
 "raw_grade_estimate": "ONLY when the note is raw (not in a graded holder): your estimated grade range from what is visible, written as a short range such as VF 20-30 or AU 50-55; null if it is in a holder or the photo is too poor to judge",
 "cert": "holder certification number",
 "charter": "national bank charter number if a National",
 "confidence": "high, medium or low",
 "fr_confidence": "how sure you are of the exact Friedberg number: high, medium or low. High only if every feature that separates it from its neighbouring numbers is clearly visible in the photos (or it is printed on the holder label); if a deciding feature is on a side you were not shown, it is not high",
 "notes": "one short line on anything unclear"}`;

// Used when both sides are sent. Each side arrives as the whole note followed by two close-up halves.
const PROMPT_BOTH = `You are identifying and grading ONE United States paper money note (or a graded holder containing one) from photos of its FRONT and its BACK.
Each side is given as a whole view followed by two close-up halves. Use the close-ups for the small details.
Return ONLY a JSON object, no other text, with the keys listed below (null when not visible or not sure).
` + PROMPT.slice(PROMPT.indexOf("{"), PROMPT.lastIndexOf("}")) + `,
 "face_plate": "the small face plate number at the lower right of the FRONT, e.g. H123 or 123; null if you cannot read it",
 "face_plate_size": "micro, macro or unsure. Micro numbers are about 0.6 mm tall, macro about 1 mm. Judge against the lettering next to it",
 "back_plate": "the small back plate number at the lower right of the BACK; null if you cannot read it",
 "back_plate_size": "micro, macro or unsure",
 "mule": "yes ONLY if one plate number is clearly micro and the other clearly macro; no ONLY if both are clearly the same size class; otherwise unsure",
 "seal_shade": "ONLY for green-seal Federal Reserve Notes of the 1928 and 1934 series: light (vivid yellow-green), dark (blue-green) or unsure; null for every other note",
 "back_width": "wide, narrow or unsure, ONLY where a wide and narrow back variety exists for this series; otherwise null",
 "same_note": "true or false: is the back photo the back of the same type and denomination as the front",
 "variety_reason": "one short line on what you saw for the plate numbers and the seal"}
For raw_grade_estimate, judge from both sides: folds, corners, paper, stains, pinholes and edge wear.`;

// Seal shade by base number, only where a published listing was checked (Greysheet, 14 Dec 2026).
const SHADE_BY_BASE = { 1955: "light", 1956: "dark", 2004: "light", 2005: "dark" };

// A Friedberg number from the photo is used only if the catalog row agrees with the note that was read.
// The number of a raw note is recalled by the model, so it must be confirmed; a holder label number only has to not contradict.
function frAgrees(r, id, onHolder) {
  const den = (v) => String(v || "").replace(/[\s,]/g, "").toLowerCase();
  const yr = (v) => (String(v || "").toUpperCase().match(/\d{4}[A-Z]?(?![A-Z0-9])/) || [""])[0];
  if (id.denomination) {
    if (r.denomination ? den(r.denomination) !== den(id.denomination) : !onHolder) return false;
  }
  if (yr(id.series) && yr(r.series_designation) && yr(id.series) !== yr(r.series_designation)) return false;
  const fam = (v) => { const t = String(v || "").toLowerCase();
    // Emergency issues read as their parent type, so they are not held to a type.
    if (/world war|emergency|hawaii|africa/.test(t)) return null;
    return /national/.test(t) ? "national" : /federal reserve bank/.test(t) ? "frbn" : /federal reserve|^frn\b|fed res/.test(t) ? "frn"
      : /silver/.test(t) ? "silver" : /legal|united states note/.test(t) ? "legal" : /gold cert/.test(t) ? "gold" : null; };
  const a = fam(id.type), b = fam(r.type);
  return !(a && b && a !== b);
}

// The catalog files fractionals by issue ("First Issue"), while a photo read says
// "First Issue (Postage Currency), Washington". Only the issue is used to match.
function fractionalIssue(series) {
  const s = String(series || "").toLowerCase();
  const names = ["First", "Second", "Third", "Fourth", "Fifth"];
  const i = names.findIndex((n, k) => new RegExp("\\b(" + n.toLowerCase() + "|" + ["1st", "2nd", "3rd", "4th", "5th"][k] + ")\\s+issue\\b").test(s));
  if (i >= 0) return names[i] + " Issue";
  return /postage currency/.test(s) ? "First Issue" : null;
}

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
    // Photo search beta: paid and trial members may use it from the comps app.
    let allowed = !!(ent && ent.length);
    if (!allowed && String((req.body && req.body.context) || "").startsWith("comps")) {
      const asUser = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
        global: { headers: { Authorization: "Bearer " + token } },
      });
      const { data: paid } = await asUser.rpc("is_paid_member");
      allowed = paid === true;
    }
    if (!allowed) return json(res, 403, { error: "Camera search is not on for this account yet." });

    const start = new Date(); start.setUTCHours(0, 0, 0, 0);
    const { count } = await supabase.from("vault_log").select("id", { count: "exact", head: true })
      .eq("user_id", uid).eq("event", "camera_search").gte("created_at", start.toISOString());
    const uncapped = Date.now() < Date.parse(NO_CAP_UNTIL[uid] || 0);
    if (!uncapped && (count || 0) >= DAILY_CAP) return json(res, 429, { error: "That's today's " + DAILY_CAP + " camera searches. More tomorrow." });

    const { image, images, media_type, context } = req.body || {};
    // New pages send both sides as a list of parts; an older open page sends one front photo.
    const parts = (Array.isArray(images) ? images : image ? [{ side: "front", part: "whole", data: image }] : [])
      .filter((x) => x && typeof x.data === "string" && x.data.length).slice(0, 8)
      .map((x) => ({ side: x.side === "back" ? "back" : "front", part: String(x.part || "whole").replace(/[^a-z ]/gi, "").slice(0, 20), data: x.data }));
    if (!parts.length) return json(res, 400, { error: "No photo received." });
    if (parts.some((x) => x.data.length > 2800000) || parts.reduce((n, x) => n + x.data.length, 0) > 4300000) return json(res, 413, { error: "Photos too large." });
    const hasBack = parts.some((x) => x.side === "back");
    const content = [];
    parts.forEach((x) => { content.push({ type: "text", text: x.side.toUpperCase() + " - " + (x.part === "whole" ? "whole note" : "close-up, " + x.part) });
      content.push({ type: "image", source: { type: "base64", media_type: media_type || "image/jpeg", data: x.data } }); });
    content.push({ type: "text", text: hasBack ? PROMPT_BOTH : PROMPT });
    if (!process.env.ANTHROPIC_API_KEY) return json(res, 503, { error: "Camera search is not set up yet." });

    // Ask for the answer as a structured form, so the reply is always readable. One retry if it comes back empty.
    const KEYS = ["type","denomination","series","friedberg","district","star","serial","grader","grade","raw_grade_estimate","cert","charter","confidence","fr_confidence","notes"];
    const pick3 = (v, a) => { const t = String(v == null ? "" : v).trim().toLowerCase(); return a.indexOf(t) >= 0 ? t : null; };
    const ask = async () => {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: MODEL, max_tokens: 1500,
          messages: [{ role: "user", content }],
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
      // Kept for the failure log only: the model's own note and the start of its reply, so an empty read can be explained later.
      const said = { note: got && got.notes ? String(got.notes).slice(0, 300) : null, reply: text.slice(0, 600) };
      return { ok: true, id: got || {}, filled: !!filled, why: got ? (filled ? null : "nothing_read") : "unreadable_reply", shape, said };
    };
    let res1 = await ask(), tries = 1; const first = res1;
    if (!res1.ok || !res1.filled) { tries = 2; const res2 = await ask(); if (res2.ok && (res2.filled || !res1.ok)) res1 = res2; }
    if (!res1.ok) {
      await supabase.from("vault_log").insert({ user_id: uid, event: "camera_failed", detail: { where: context || null, failed: res1.why, tries, msg: res1.msg || null } });
      return json(res, 502, { error: "Could not read the photo right now. Try again." });
    }
    const id = res1.id;
    // Fractionals: the Fr. number is used only when the read is highly confident of it.
    const fractional = /fraction|postage currency/i.test(String(id.type || "") + " " + String(id.series || ""));
    if (fractional && String(id.fr_confidence || "").toLowerCase() !== "high") id.friedberg = null;
    // "10 cents" is written 10¢ in the catalog and in the search boxes.
    const cents = String(id.denomination || "").match(/^\s*(\d+)\s*(cents?|c|¢)\s*$/i);
    if (cents) id.denomination = cents[1] + "¢";
    const variety = { both_sides: hasBack, mule: hasBack ? (pick3(id.mule, ["yes", "no"]) || "unsure") : "unsure", seal_shade: pick3(id.seal_shade, ["light", "dark"]),
      back_width: pick3(id.back_width, ["wide", "narrow"]), face_plate: id.face_plate ? String(id.face_plate).slice(0, 12) : null, back_plate: id.back_plate ? String(id.back_plate).slice(0, 12) : null,
      face_plate_size: pick3(id.face_plate_size, ["micro", "macro"]), back_plate_size: pick3(id.back_plate_size, ["micro", "macro"]),
      same_note: !(id.same_note === false || String(id.same_note).toLowerCase() === "false"), reason: id.variety_reason ? String(id.variety_reason).slice(0, 200) : null };
    if (!res1.filled) {
      await supabase.from("vault_log").insert({ user_id: uid, event: "camera_failed", detail: { where: context || null, failed: res1.why, tries, confidence: id.confidence || null, shape: res1.shape || null,
        model_note: (res1.said && res1.said.note) || null, reply_start: (res1.said && res1.said.reply) || null } });
      return json(res, 422, { error: "Could not make out the note in that photo. Fill the frame with the note, avoid glare, and try again." });
    }

    // Catalog match: Friedberg number first, then denomination + series + type.
    const cols = "row_id,fr_number,denomination,series_designation,series_year,type,district,districts_letters,size_category";
    let rows = [], frDropped = null;
    if (id.friedberg) {
      const { data: canon } = await supabase.rpc("fr_canon", { p_raw: String(id.friedberg) });
      if (canon) {
        const { data } = await supabase.from("catalog_master").select(cols).eq("fr_join_key", canon).neq("status", "invalid").limit(10);
        rows = data || [];
      }
      const onHolder = !!id.grader, found = rows.length;
      rows = rows.filter((r) => frAgrees(r, id, onHolder));
      // Wrong note, or a raw note's number the catalog cannot confirm: drop it and match on what was read.
      if (!rows.length && (found || !onHolder)) { frDropped = String(id.friedberg); id.friedberg = null; }
    }
    if (!rows.length && id.denomination && id.series) {
      const { data } = await supabase.from("catalog_master").select(cols).neq("status", "invalid")
        .eq("denomination", String(id.denomination).replace(/\s/g, ""))
        .eq("series_designation", (fractional && fractionalIssue(id.series)) || String(id.series).replace(/^series\s+/i, "").trim()).limit(200);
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
    // A range row such as 1955A-L is not one note, so it is never offered.
    rows = rows.filter((r) => !/[A-L]-[A-L]\*?$/i.test(String(r.fr_number || "").trim()));
    // Plain rows (the note itself, or its district) come first; variety rows are optional extras.
    rows.forEach((r) => { r.variety = !isPlain(r); r.variety_label = r.variety ? varietyLabel(r) : ""; r.suggested = false;
      const shade = !r.variety ? SHADE_BY_BASE[parseInt(r.fr_number, 10)] : null; if (shade) { r.shade = shade; r.variety_label = shade + " green seal"; } });
    // What the two photos showed decides which rows lead. A clear "not a mule" drops the mule rows.
    const has = (r, re) => r.variety_label.split(", ").some((x) => re.test(x));
    if (variety.mule === "no") rows = rows.filter((r) => !has(r, /^mule$/));
    const wantW = variety.back_width === "wide" ? /^wide/ : variety.back_width === "narrow" ? /^narrow$/ : null;
    const lead = (r) => r.variety && ((variety.mule === "yes" && has(r, /^mule$/)) || (wantW && has(r, wantW)));
    if (rows.some(lead)) rows.forEach((r) => { if (lead(r)) { r.variety = false; r.suggested = true; } else if (!r.variety) { r.variety = true; r.variety_label = r.variety_label || "regular issue"; } });
    else if (variety.seal_shade) rows.forEach((r) => { if (!r.variety && r.shade === variety.seal_shade) r.suggested = true; });
    rows.sort((a, b) => (b.suggested - a.suggested) || (a.variety - b.variety) || String(a.fr_number).localeCompare(String(b.fr_number), undefined, { numeric: true }));
    rows = rows.slice(0, 40);
    const primary = rows.filter((r) => !r.variety);
    if (frDropped && primary.length === 1) id.friedberg = primary[0].fr_number;
    const setRows = primary.length ? primary : rows;

    // Registry sets that accept those notes (with the star flag).
    let sets = [];
    if (setRows.length) {
      // A charter slot counts only when the photo read that same charter.
      const charter = String(id.charter || "").replace(/\D/g, "").replace(/^0+/, "");
      const { data: acc } = await supabase.from("vault_slot_accepts").select("slot_id,star,vault_slots!inner(charter)")
        .in("catalog_row_id", setRows.map((r) => r.row_id)).eq("star", !!id.star)
        .or(charter ? `charter.is.null,charter.eq.${charter}` : "charter.is.null", { referencedTable: "vault_slots" }).limit(2000);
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
      detail: { where: context || null, friedberg: id.friedberg || null, fr_dropped: frDropped, series: id.series || null, denomination: id.denomination || null,
        confidence: id.confidence || null, grade_estimate: !!id.raw_grade_estimate, tries, photos: parts.length,
        variety: hasBack ? { mule: variety.mule, seal: variety.seal_shade, width: variety.back_width, face_plate: variety.face_plate, face_size: variety.face_plate_size, back_plate: variety.back_plate, back_size: variety.back_plate_size, same_note: variety.same_note } : null, first_try: tries > 1 ? { why: first.why, msg: first.msg || null, shape: first.shape || null } : null, catalog_matches: rows.length, sets: sets.length },
    });

    return json(res, 200, { id, variety, matches: rows, sets, left: uncapped ? null : DAILY_CAP - (count || 0) - 1 });
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: "Something went wrong reading the photo." });
  }
};
