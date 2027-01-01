// ==UserScript==
// @name         Heritage Coin Harvester
// @namespace    jdmstrategy.coins
// @version      1.7.0
// @description  Sweep + Top Up harvester for Heritage sold coin lots -> Supabase
// @match        https://coins.ha.com/c/search/results.zx*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

// v1.7.0 (2027-01-01): SWEEP STOP DATE. Build + Start Sweep now reads the stop-at date: each
//   newest-first slice ends at the first page entirely on or before it, and that slice's
//   oldest-first pass is dropped. Blank date = full history, as before.
// v1.6.5 (2026-12-17): HERITAGE CAP IS 5,000, NOT 10,000. Read live 2026-12-17: Heritage serves
//   at most 100 pages of 50 per search; page 150 of 1878-CC plain MS returns page 100's lots.
//   Every slice between 5,000 and 10,000 was losing everything past 5,000 (35 slices in the
//   dollars queue). Slices now split under 4,750; anything a facet cannot split exactly gets a
//   newest-first pass (100 pages) plus an oldest-first pass for the rest, which reaches all of a
//   slice up to 10,000. A running queue is upgraded in place: slices still ahead get their
//   oldest-first pass next to them; slices already done get it added at the end of the queue.
// v1.6.4 (2026-12-17): HIDDEN-TAB WAIT FIX. The page wait counted down with 60 one-second
//   timers. Chrome slows chained timers in a hidden tab to about one a minute, so a 60s wait
//   took about an hour (seen overnight 2026-12-16/17: ~5 pages an hour). The wait is now one
//   timer for the whole delay, which Chrome does not stretch; the on-screen countdown is
//   display only. Stop during the wait is still honoured.
// v1.6.3 (2026-12-16): Heritage's sort menu ('Most Recent Sales' / 'Oldest Sales') is driven
//   by script; its links carry no sb code, so v1.6.2 could not read the oldest-first code.
//   Read live 2026-12-16: 'Oldest Sales' = sb 4 (1878-P DM page 1 ran Aug 1995 -> Sep 2002).
//   When the menu shows 'Oldest Sales' with no code, sb 4 is used; the rising-date check
//   still stops the run if Heritage ever changes it.
// v1.6.2 (2026-12-16): OLDEST-FIRST PASS, BLOCK STOP, PER-TAB STATE.
//   * A slice over Heritage's 10,000 cap that no facet splits exactly now gets a second
//     pass sorted oldest-first. The newest-first pass stops at 10,000; the oldest-first
//     pass reads only the remaining lots (n - 10,000, plus 2 pages of overlap). Every
//     over-cap slice is under 20,000, so the two passes reach all of it. The oldest-first
//     sort code is read from Heritage's own sort menu, and page dates are checked to be
//     rising; if either fails the run stops instead of guessing.
//   * BLOCK STOP. When Heritage answers with a bot check or 403, the run stops on the
//     same slice and page instead of skipping slice after slice. Resume reloads that page.
//     Any slice that is skipped for another reason is now listed on the panel as a gap.
//   * PER-TAB STATE. Run state is kept per browser tab, so two tabs can sweep different
//     categories at once. Open the second tab fresh (not Duplicate Tab). A tab that
//     already holds a v1.6.1 run picks that run up unchanged.
// v1.6.1 (2026-12-16): PAGE PAUSE. Waits a set number of seconds (panel 'wait', default 60,
//   kept across Reset) before every page and slice change, so harvests run at the agreed slow
//   pace instead of as fast as pages load. A Stop pressed during the wait is honoured.
// v1.6.0 (2026-12-16): silver series + private-key ingest.
//   * Writes go through the ingest-proxy Edge Function with a private harvest key
//     (x-harvest-key), like the currency harvesters. The coin ingest RPC no longer
//     accepts the publishable key, so v1.5.0 could not write at all.
//   * FACET-DRIVEN SLICING replaces the hand-typed DESIG_BY_CAT map. Each year is
//     read live from Heritage's facet feed; a year over Heritage's 10,000-result
//     limit is split by mint mark, then designation, then finish, and a split is
//     only trusted when its parts add up EXACTLY to the year total. Anything a split
//     cannot reach (e.g. Heritage's unmapped 'BM' designation) is counted and shown
//     on the panel as a gap, never dropped silently.
//   * Grader read: Heritage's service box reads 'Green CAC, PCGS' / 'Gold CAC, NGC'
//     on stickered coins; v1.5.0 returned 'unknown' (27,912 rows on file). The CAC
//     part is now set aside and the real grader read, with the title as fallback.
//   * Surface: 'Deep Mirror Prooflike' / DMPL -> DPL (was read as PL).
//   * Strike designation: 5FS/6FS counts, Heritage FL -> FBL, FH, FT.
//   * Denomination: T$1 trade dollars -> $1.
//   * raw capture adds cac (green/gold), details (holder text) and the slice's
//     Heritage mint mark / designation labels, for derivation in the database.
// v1.5.0 (2026-08-18): ENGINE hardening backported from the currency harvester v9.5.0.
//     Extraction (pickDenom, colonial vocab, pickColor, pickStrikeType/Desig, pickSurface,
//     mapService, parseRow) is BYTE-UNCHANGED from 1.4.12 -- a full eval of lots_coins
//     (322,912 rows, 2026-08-18) found the coin extraction correct: year = leftmost
//     title year on 99.99% of rows (the 19 outliers are circa-dated tokens/medals),
//     zero out-of-range grades, 100% service/price/date coverage. Coin titles lead
//     with the date, so the leftmost-year rule that corrupted currency is CORRECT here.
//   * post(): single retry on transient failures only (network / 5xx / 429).
//     'reject:' responses and circuit-breaker trips are NEVER retried.
//   * Posts run through a 4-worker pool per page (POST_WORKERS) instead of one
//     awaited fetch per row: a 50-row page now spends ~1/4 the wall time in RPC.
//   * CIRCUIT BREAKER awareness: if the DB ever refuses inserts at systemic rate
//     (/circuit breaker|ingest_guard/i in the RPC error), the run STOPS with an
//     explicit message instead of grinding through pages collecting errors.
//   * Page size is configurable (pg field on the panel, default 50) with page-1
//     auto-calibration: if Heritage ignores the requested size and serves exactly
//     50, the harvester corrects itself instead of stopping one page early.
//     curPage() now parses any 'N~page' shape, not just '50~'.
//   * Boot self-test (coinSelfTest): 25 pinned extraction checks (denomination
//     tokens, half-cent aliases, colonial vocab, strike type/designation, surface,
//     grader mapping, year pick). A failure paints DO NOT SWEEP on the panel.
//     Same pattern as the currency harvesters' seriesSelfTest.
//   * facetCounts designation slicing (DESIG_BY_CAT) is unchanged -- it is the
//     coin-side equivalent of currency's category slicing and already correct.
// v1.4.12 (2026-08-03): restored a VERSION constant so the panel header and p_raw stamp track the
//     real version. In 1.4.11 both were hardcoded to '1.4.4' despite @version 1.4.11. Keeps 1.4.11's
//     half-cent token aliases (DENOM_ALIAS) and holder-note '--' trimming.
// v1.4.4 (2026-07-29), pairs with RPC v2.1:
//   * Strike TYPE and strike DESIGNATION are now separate fields.
//     pickStrikeType()  -> p_strike_type ('PROOF' | 'SPECIMEN' | 'BUSINESS')
//     pickStrikeDesig() -> p_strike_designation (FB/FBL/FH/FT/5FS ohnly; bare 'FS' on a
//     cent is a Fivaz-Stanton variety number, never Full Steps, so it is never sent).
//     v1.4.3 sent 'PR' as p_strike_designation, which the RPC rejected, so every proof
//     lot 400'd and was silently lost (1,248 in one sweep).
//   * Surface designations are sent canonical (CAM / DCAM / PL) rather than Heritage's
//     CA / DC short codes.
//   * New PR chip: unchecking it skips proof and specimen lots. Heritage exposes no
//     proof facet, so unlike the other chips this filters client-side.
//   * RPC 'reject:' responses now count as rej instead of err.
// v1.4.7 (2026-07-29), pairs with RPC v2.2:
//   * Sends p_ha_category: the numeric Heritage coin_category this page was swept
//     against, taken from CUR_CAT. lots_coins.category holds Heritage's series name,
//     which is not one-to-one with a category id, so reconciliation could not tell
//     Small Cents 3862 from Large Cents 2755 -- both land as denomination '1C'.
// v1.4.6 (2026-07-29):
//   * Denomination is now anchored on Heritage's own denomination token instead of
//     keyword-scanning the whole title. The old scan matched attribution wording:
//     'Eagle Eye Photo Seal' on an Indian cent landed as $10 and 'Flying Eagle' as
//     $20. 2,117 rows in lots_coins carry a gold denomination while their title's
//     own token is a minor coin, 1,276 of them from 'eagle eye' alone.
//   * The keyword scan is kept, but only as a fallback for titles with no token at
//     all -- mainly colonials, whose denominations are words (SHILNG, FARTH, SOU,
//     2PENCE, 9DEN, TOKEN) rather than tokens.
//   * Tokens are stored verbatim, so three cent nickels now land as 3CN rather than
//     being folded into 3CS, and dimes will land as 10C / H10C.
// v1.4.5 (2026-07-29):
//   * DESIG is now per coin_category. Every category exposes a different designation
//     set and the facet counts sum exactly to the category total, so any id missing
//     from the map is silently skipped rather than raising: sweeping dimes on v1.4.4
//     would have dropped all 43,065 Full Bands lots (29% of the category) while the
//     panel reported zero rejects the whole way.
//   * Added FB 2250 (dimes) and 5F 1353 (large cents), each re-verified live against
//     the category sold count before being trusted.
//   * Large Cents caveat: its facets sum to 49,591 against a 49,599 category total,
//     so an 8 lot delta there is Heritage's own arithmetic, not a harvester miss.
//   * Bare '5F' is NOT an accepted p_strike_designation, so expect
//     'reject: strike_designation 5F' if the large cent path ever emits it.

(function () {
'use strict';
const VERSION = '1.7.0';

const SB_URL  = 'https://wqizwluccqqfkedpgvve.supabase.co';
// Paste the coin harvester's private harvest key here after installing.
// Never commit a real key: the repo copy keeps the placeholder.
const HARVEST_KEY = 'PASTE_HARVEST_KEY_HERE';
const RPC_URL = SB_URL + '/functions/v1/ingest-proxy/ingest_heritage_coin_lot';
const LS_BASE = 'chq14';
// v1.6.2: one run per tab. sessionStorage survives reloads in the same tab but is not
// shared between tabs. A tab with no id adopts an unclaimed v1.6.1 run, if one exists.
const TAB_ID = (function(){
  try {
    let t = sessionStorage.getItem('chq14_tab');
    if (!t){
      t = Date.now().toString(36) + Math.random().toString(36).slice(2,6);
      sessionStorage.setItem('chq14_tab', t);
      const old = localStorage.getItem(LS_BASE);
      if (old && !localStorage.getItem(LS_BASE + ':claimed')){
        localStorage.setItem(LS_BASE + ':' + t, old);
        localStorage.setItem(LS_BASE + ':claimed', t);
      }
    }
    return t;
  } catch(e){ return 'x'; }
})();
const LS_KEY = LS_BASE + ':' + TAB_ID;

// ROW_PAUSE must stay 0: Chrome clamps setTimeout to 1000ms in hidden tabs,
// which stretched a 50 row page from 6s to 50s. See sleep() below.
const PER_PAGE_DEFAULT = 50, ROW_PAUSE = 0, ROW_WAIT = 20000, POLL_MS = 250;
function pageSize(){ return (st && st.ps) || PER_PAGE_DEFAULT; }

// Heritage coin_designation ids, read live from the facet feed 2026-12-16. The ids are
// global (the same id in every category). Slicing no longer depends on this list --
// it reads the feed -- this map only turns a slice's id back into a code.
const DESIG_IDS = { BN:'1682', RB:'3595', RD:'3596', '5F':'1353', '6F':'1370', FS:'2363',
                    FB:'2250', FH:'2262', FL:'2302', PL:'3416', DM:'2089', CA:'1776',
                    DC:'2053', ND:'3172' };
const BY_CODE = {}; Object.keys(DESIG_IDS).forEach(function(k){ BY_CODE[DESIG_IDS[k]] = k; });
// Heritage's facet codes -> the standard's vocabulary.
const DESIG_STD = { FL:'FBL', DM:'DPL', CA:'CAM', DC:'DCAM' };
const CUR_CAT = (function(){
  try { return new URL(location.href).searchParams.get('coin_category') || ''; }
  catch (e) { return ''; }
})();
// Heritage serves at most 10,000 results per query; stay under it with room to spare.
const SLICE_CAP = 4750;
const HERITAGE_CAP = 5000;    // Heritage serves 100 pages x 50 per query (read live 2026-12-17)
const OVERLAP_PAGES = 2;      // extra oldest-first pages read past the halfway point
// Seconds to wait before each page or slice change (agreed slow pace). Kept in its own key
// so Reset does not clear it.
const DL_KEY = 'chq14_dl', DELAY_DEFAULT = 60;
function delaySec(){
  const v = parseInt((el('chq14-dl') || {}).value, 10);
  if (v >= 0) return v;
  const s = parseInt(localStorage.getItem(DL_KEY), 10);
  return s >= 0 ? s : DELAY_DEFAULT;
}
function pauseThen(go){
  const n = delaySec();
  const end = Date.now() + n * 1000;
  // Display only: may tick slowly in a hidden tab, which no longer matters.
  const show = setInterval(function(){
    const m = el('chq14-msg');
    if (m) m.textContent = (st.msg || '') + '  [next in ' + Math.max(0, Math.ceil((end - Date.now())/1000)) + 's]';
  }, 1000);
  // One timer for the whole wait: not subject to Chrome's chained-timer throttling.
  setTimeout(function(){
    clearInterval(show);
    if (!st.running) return paint();
    go();
  }, n * 1000);
}
// Facets tried, in order, to split a year that is over the cap.
const SPLIT_FIELDS = ['mint_mark', 'coin_designation', 'coin_finish'];

// MessageChannel is NOT subject to background tab timer clamping
const sleep = ms => new Promise(function(r){
  if (!ms){ const c = new MessageChannel(); c.port1.onmessage = function(){ r(); }; c.port2.postMessage(0); return; }
  setTimeout(r, ms);
});
const el = id => document.getElementById(id);

function FRESH(){ return { mode:'idle', running:false, i:0, slices:[], cutoff:'', expect:0,
  total:null, ps:PER_PAGE_DEFAULT, msg:'', errs:[], gaps:[], cap5k:true, sbOld:null, blocked:false, prevNewest:null,
  stats:{pages:0,seen:0,new:0,upd:0,rej:0,skip:0,err:0} }; }

let st = load();
function load(){ try { const raw = JSON.parse(localStorage.getItem(LS_KEY));
                       let o = Object.assign(FRESH(), raw);
                       if (!o.errs) o.errs = [];
                       o = upgradeSlices(o);
                       if (raw && !raw.cap5k) o = upgrade5k(o);
                       return o; }
                catch(e){ return FRESH(); } }
// v1.6.5: re-plan a queue built for a 10,000 cap. No Heritage requests.
function upgrade5k(o){
  o.cap5k = true;
  if (!o.slices || !o.slices.length) return o;
  const out = [], tail = [];
  o.slices.forEach(function(s, k){
    const done = k < o.i;
    if (s.asc){
      const need = Math.max(0, (s.n || 0) - HERITAGE_CAP);
      if (done && need > (s.need || 0)) tail.push(Object.assign({}, s, { need:need, label:s.label + ' REDO' }));
      out.push(Object.assign({}, s, { need: done ? s.need : need }));
      return;
    }
    if (s.capPages || !(s.n > HERITAGE_CAP)){ out.push(s); return; }
    const base = s.label;
    const nw = Object.assign({}, s, { label:base + ' NEWEST', capPages:true });
    const old = { f:s.f, n:s.n, label:base + ' OLDEST', mm:s.mm || null, asc:true, need:s.n - HERITAGE_CAP };
    out.push(nw);
    if (done) tail.push(old); else out.push(old);
  });
  // inserted passes all sit at or after o.i, so the resume point does not move
  o.slices = out.concat(tail);
  o.gaps = (o.gaps || []).filter(function(g){ return !/past both passes/.test(g.why || ''); });
  o.slices.forEach(function(s){
    if (s.capPages && s.n > 2 * HERITAGE_CAP)
      o.gaps.push({ label:s.label.replace(/ NEWEST$/, ''), n:s.n - 2 * HERITAGE_CAP, why:'over 10,000, past both passes' });
  });
  return o;
}
// v1.6.2: a v1.6.1 queue marks over-cap slices 'X OVER CAP'. Turn each into the
// newest-first + oldest-first pair in place (no Heritage requests) and drop its gap line.
function upgradeSlices(o){
  if (!o.slices || !o.slices.some(function(s){ return / OVER CAP$/.test(s.label || ''); })) return o;
  const out = []; let shift = 0;
  o.slices.forEach(function(s, k){
    if (/ OVER CAP$/.test(s.label || '') && s.n){
      const base = s.label.replace(/ OVER CAP$/, '');
      const pair = overCap(s.f, s.n, base).slices;
      out.push(pair[0], pair[1]);
      if (k < o.i) shift++;
    } else out.push(s);
  });
  o.i += shift; o.slices = out;
  o.gaps = (o.gaps || []).filter(function(g){ return g.why !== 'over cap, no exact split'; });
  return o;
}
function save(){ try { localStorage.setItem(LS_KEY, JSON.stringify(st)); } catch(e){} }
function logErr(m){
  st.errs.unshift(m.slice(0,180));
  if (st.errs.length > 5) st.errs.length = 5;
}

/* ---------- URL ---------- */
function P(n){ return new URL(location.href).searchParams.get(n) || ''; }
function curPage(){ const m = /^(\d+)~(\d+)$/.exec(P('page')); return m ? parseInt(m[2],10) : 1; }
function withPage(n){ const u = new URL(location.href); u.searchParams.set('page', pageSize()+'~'+n); return u.toString(); }
// A slice is { f: { us_coin_year, mint_mark?, coin_designation?, coin_finish? },
//               n: Heritage's count, label: text }.
function sliceUrl(f, page, asc){
  const u = new URL(location.href);
  if (asc && st.sbOld) u.searchParams.set('sb', st.sbOld); else u.searchParams.set('sb','5');
  ['us_coin_year'].concat(SPLIT_FIELDS).forEach(function(k){
    if (f && f[k] != null && f[k] !== '') u.searchParams.set(k, f[k]); else u.searchParams.delete(k);
  });
  u.searchParams.set('layout','list');
  u.searchParams.set('page', pageSize()+'~'+page);
  return u.toString();
}
function curDesig(){ return BY_CODE[P('coin_designation')] || null; }
function sliceLabel(){
  const s = st && st.slices && st.slices[st.i];
  return s && s.label ? s.label : ((P('us_coin_year')||'?') + ' ' + (curDesig()||'ALL'));
}
function category(){
  const t = (document.title || '').split(',').slice(1).join(',').trim();
  if (t) return t;
  const a = document.querySelector('.selected-facet, .facet-selected');
  return a ? a.textContent.trim() : '';
}

/* ---------- field pickers ---------- */
// Denomination. Heritage writes the denomination as its own token in the lot title,
// after the date and after any variety text:
//   1859 1C MS64 PCGS          1909-S VDB 1C MS65 RD
//   1793 1/2 C AU50            1918-D 10C MS64 Full Bands
// Take the FIRST token that is a denomination and stop at the grade, so descriptive
// wording can never win. Anything with no token falls back to the keyword scan.
const DENOM_TOKEN = /^(?:1C|2C|3CS|3CN|5C|H10C|10C|20C|25C|50C|1\/2C|G\$1|\$1|\$2\.50|\$3|\$4|\$5|\$10|\$20|\$25|\$50)$/;
// Heritage also writes half cents as H1C and half-cent patterns as E1/2C, and it
// glues holder notes onto the token with a double dash ('1/2 C--Scratched--ANACS').
// Both are normalised to the canonical token before the main test runs.
const DENOM_ALIAS = { 'H1C':'1/2C', 'E1/2C':'1/2C', 'T$1':'$1' };
// Colonial / early-American face values sit in the same slot Heritage uses for
// the federal tokens above, but with their own vocabulary. Normalised to match
// the SHILLING / 2P / 3P / 6P convention already in lots_coins.denomination.
const COLONIAL_TOKEN = {
  '1/2P':'1/2P', 'FARTH':'1/4P', 'PENNY':'1P',
  'SHILNG':'SHILLING', 'SHILLING':'SHILLING',
  '2PENCE':'2P', '3PENCE':'3P', '4PENCE':'4P', '6PENCE':'6P',
  'SOU':'SOU', 'SOL':'SOL', 'LIARD':'LIARD',
  '1/24RL':'1/24RL', '1/2RL':'1/2RL'
};
// Two-token halves, e.g. '1740-P 1/2 SOU M ...' -> 1/2SOU (mirrors the 1/2 C rule).
const COLONIAL_HALF = { 'P':'1/2P', 'SOU':'1/2SOU', 'SOL':'1/2SOL', 'RL':'1/2RL' };
function colonialToken(tk, nx){
  if (COLONIAL_TOKEN[tk]) return COLONIAL_TOKEN[tk];
  if (tk === '1/2' && COLONIAL_HALF[nx]) return COLONIAL_HALF[nx];
  if (/^(?:6|9|12|15|24|30)DEN$/.test(tk)) return tk;
  if (/^(?:5|20)SOL$/.test(tk)) return tk;
  if (/^\d{1,2}$/.test(tk) && /^DENIERS?$/.test(nx)) return tk + 'DEN';
  if (/^\d{1,2}$/.test(tk) && /^SOLS?$/.test(nx)) return tk + 'SOL';
  return null;
}
// Letter+number grades (MS64, G4, F12) and holder/adjectival grade words. Tested
// after DENOM_TOKEN so the gold dollar token G$1 is never read as grade 'G'.
const GRADE_TOKEN = /^(?:(?:MS|PR|PF|SP|SMS|AU|XF|EF|VF|VG|AG|FR|PO|G|F)-?\d|(?:Good|Fine|Very|Extremely|About|Choice|Gem|Genuine|Proof|Unc|BU|NGC|PCGS|ANACS|Details)$)/i;
function pickDenom(t){
  const toks = String(t || '').replace(/[<>]/g, ' ').trim().split(/\s+/);
  for (let i = 0; i < toks.length && i < 12; i++){
    const tk = toks[i].split('--')[0].replace(/[.,;:]+$/, '');
    // Heritage half-cent and pattern spellings resolve straight to the canonical token
    if (DENOM_ALIAS[tk.toUpperCase()]) return DENOM_ALIAS[tk.toUpperCase()];
    if (DENOM_TOKEN.test(tk)) return tk;
    // half cents are written as two tokens: '1793 1/2 C AU50'
    if (tk === '1/2' && (toks[i+1] || '').split('--')[0].replace(/[.,;:]+$/, '') === 'C') return '1/2C';
    // colonial face values occupy the same post-date slot; keep the window tight
    if (i < 3){
      const nx = (toks[i+1] || '').split('--')[0].replace(/[.,;:]+$/, '').toUpperCase();
      const cd = colonialToken(tk.toUpperCase(), nx);
      if (cd) return cd;
    }
    if (GRADE_TOKEN.test(tk)) break;
  }
  return null;
}
function isColonial(cat){ return /colonial/i.test(String(cat || '')); }
// Keyword fallback for colonials only, and only over the head of the title
// (everything before the grade), so description prose can never win.
function colonialDenom(title, cat){
  if (!isColonial(cat)) return null;
  const ut = String(title || '').toUpperCase();
  const m = /^([\s\S]*?)\s(?:MS|PR|PF|SP|SMS|AU|XF|EF|VF|VG|AG|FR|PO|G|F)-?\d/.exec(ut);
  const hd = m ? m[1] : ut.trim().split(/\s+/).slice(0, 10).join(' ');
  if (/HALF SOU|1\/2 ?SOU/.test(hd)) return '1/2SOU';
  if (/HALF SOL|1\/2 ?SOL/.test(hd)) return '1/2SOL';
  if (/\bSOUS?\b/.test(hd)) return 'SOU';
  if (/HALF ?PENNY|HALFPENNY/.test(hd)) return '1/2P';
  if (/\bPENNY\b/.test(hd)) return '1P';
  if (/\bFARTHING\b/.test(hd)) return '1/4P';
  if (/\bSHILLING\b/.test(hd)) return 'SHILLING';
  if (/\bTWO ?PENCE\b/.test(hd)) return '2P';
  if (/\bTHREE ?PENCE\b/.test(hd)) return '3P';
  if (/\bSIX ?PENCE\b/.test(hd)) return '6P';
  if (/1\/24 (?:PART )?REAL/.test(hd)) return '1/24RL';
  const dn = /\b(\d{1,2}) DENIERS?\b/.exec(hd);
  if (dn) return dn[1] + 'DEN';
  if (/\bLIARD\b/.test(hd)) return 'LIARD';
  return null;
}
function isCopper(cat){
  if (/flying eagle/i.test(cat)) return false;
  return /(cent|two cent|half cent)/i.test(cat);
}
function pickColor(cat, title, d){
  if (!isCopper(cat)) return null;
  if (/\b(steel|zinc[- ]?coated)\b/i.test(title)) return null;
  if (d === 'RD' || d === 'RB' || d === 'BN') return d;
  if (/\bred\s+and\s+brown\b/i.test(title)) return 'RB';
  if (/\bred\b/i.test(title)) return 'RD';
  if (/\bbrown\b/i.test(title)) return 'BN';
  return null;
}

// Strike TYPE = method of manufacture. Mirrors RPC v2.1 derivation exactly:
// certified grade wins, category is the fallback. Title text is deliberately NOT
// used ("...from the proof set" on an MS coin would mislabel it).
function pickStrikeType(cat, title, g){
  if (/^\s*(PR|PF)/i.test(g || '')) return 'PROOF';
  if (/^\s*SP/i.test(g || ''))      return 'SPECIMEN';
  if (/^proof/i.test(cat || ''))    return 'PROOF';
  if (/\bsms\b/i.test(cat || ''))   return 'SPECIMEN';
  return 'BUSINESS';
}

// Strike DESIGNATION = full-strike award. RPC vocab is FS/FB/FBL/FH/FT/5FS, but bare
// 'FS' on a cent is a Fivaz-Stanton variety number, so it is never emitted here.
// Heritage spells the strike designation out in the lot title ("Full Bands"),
// never as the FB/FBL/FH/FT/5FS abbreviation the RPC expects, so v1.4.8 and
// earlier sent NULL for every one of them -- a dimes sweep would have filed all
// 43,065 Full Bands lots under ND. Match both spellings, but only over the head
// of the title (up to and including the grading service) so description prose
// such as "lacks full bands" can never win.
function desigHead(t){
  const s = String(t || '');
  const m = /^([\s\S]*?\b(?:PCGS|NGC|CACG|ANACS|ICG|SEGS)\b)/.exec(s);
  return m ? m[1] : s.trim().split(/\s+/).slice(0, 12).join(' ');
}
function pickStrikeDesig(title, d){
  const hd = desigHead(title);
  const m = /\b([56]FS|FBL|FB|FH|FT)\b/.exec(hd);
  if (m) return m[1];
  const fs = /\b([56])\s*(?:full\s+steps|FS)\b/i.exec(hd);
  if (fs) return fs[1] + 'FS';
  if (/\bfull\s+bell\s+lines\b/i.test(hd))       return 'FBL';
  if (/\bfull\s+(?:split\s+)?bands\b/i.test(hd)) return 'FB';
  if (/\bfull\s+head\b/i.test(hd))               return 'FH';
  if (/\bfull\s+torch\b/i.test(hd))              return 'FT';
  if (/\bfull\s+steps\b/i.test(hd))              return '5FS';
  // Fall back to the slice's own Heritage designation when the title is silent.
  if (d === 'FL') return 'FBL';
  if (d === 'FB' || d === 'FH') return d;
  if (d === '5F') return '5FS';
  if (d === '6F') return '6FS';
  return null;
}

// Canonical surface vocabulary (CAM / DCAM / PL), not Heritage's CA / DC codes.
function pickSurface(title, d){
  if (d === 'CA') return 'CAM';
  if (d === 'DC') return 'DCAM';
  if (d === 'DM') return 'DPL';
  if (d === 'PL') return 'PL';
  const hd = desigHead(title);
  if (/\bdeep\s+mirror\s+proof-?like\b|\bDMPL\b|\bDPL\b/i.test(hd)) return 'DPL';
  if (/\b(ultra|deep)\s*cameo\b|\bDCAM\b/i.test(hd)) return 'DCAM';
  if (/\bcameo\b|\bCAM\b/i.test(hd)) return 'CAM';
  if (/\bproof-?like\b|\bPL\b/i.test(hd)) return 'PL';
  return null;
}

// CAC sticker: Heritage puts it in the service box ('Green CAC, PCGS') and the title.
function pickCac(service, title){
  const t = (service || '') + ' ' + desigHead(title);
  if (/\bgold\s+CAC\b/i.test(t)) return 'gold';
  if (/\bCAC\b/.test(t)) return 'green';
  return null;
}
// Details holder: the holder text gives a problem instead of a straight grade.
// Kept word for word; the database decides the flag.
function pickDetails(service, title){
  const svc = String(service || '');
  const m = /--\s*([^-][^]*?)\s*--/.exec(String(title || ''));
  const det = /genuine|details|\bNCS\b/i.test(svc) || /\bdetails\b|\bgenuine\b/i.test(desigHead(title));
  return det ? (m ? m[1] : (svc || 'details')) : null;
}

function toISO(s){
  s = (s || '').replace(/\s+/g,' ').trim(); if (!s) return null;
  const d = new Date(s); if (isNaN(d)) return null;
  const p = n => String(n).padStart(2,'0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate());
}

/* ---------- row parser ---------- */
function parseRow(li){
  const a = li.querySelector('a.item-title');
  if (!a) return { reject:'no title' };
  const href = a.href || '';
  const b = a.querySelector('b');
  const title = (b ? b.textContent : a.textContent).replace(/\s+/g,' ').trim();
  const idm = /\/a\/(\d+)-(\d+)/.exec(href);
  if (!idm) return { reject:'no lot id' };
  const pEl = li.querySelector('div.item-value span.bot-price-data') || li.querySelector('.bot-price-data');
  const pTxt = pEl ? pEl.textContent.trim() : '';
  if (!pEl || /sign/i.test(pTxt) || !/\d/.test(pTxt)) return { reject:'no price' };
  const price = Number(pTxt.replace(/[^0-9.]/g,''));
  if (!(price > 0)) return { reject:'no price' };
  let service = '', grade = '';
  li.querySelectorAll('.data-block').forEach(function(bl){
    const k = ((bl.querySelector('span.title') || {}).textContent || '');
    const v = ((bl.querySelector('strong')     || {}).textContent || '').trim();
    if (/service/i.test(k)) service = v;
    if (/grade/i.test(k))   grade   = v;
  });
  const dEl = li.querySelector('strong.time-remaining');
  const sold_on = toISO(dEl ? dEl.textContent : '');
  if (!sold_on) return { reject:'no date' };
  const gm = /(\d{1,3})/.exec(grade);
  const cat = category();
  const d   = curDesig();
  const pcgsEl = li.querySelector('span.pcgs');
  const sl = (st && st.slices && st.slices[st.i]) || null;
  const dm = /(1\/2 C|1C|2C|3CS|3CN|5C|10C|20C|25C|50C|\$1|\$2 1\/2|\$3|\$4|\$5|\$10|\$20|\$50)\b/.exec(title);
  const ym = /\b(1[6-9]\d{2}|20\d{2})\b/.exec(title);
  const vm = /\b(FS-\d{3,4}[A-Za-z]?)\b/.exec(title);
  const img = li.querySelector('img.thumbnail');
  // Anchored token wins; dm is the old keyword scan, now only a fallback.
  var denomTok = pickDenom(title);
  return { sold_on: sold_on, title: title, payload: {
    p_source_lot_id: idm[1] + '-' + idm[2],
    p_lot_url: href,
    p_title: title,
    p_sold_on: sold_on,
    p_price_realized: price,
    p_category: cat,
    p_ha_category: CUR_CAT || null,
    p_denomination: denomTok || colonialDenom(title, cat) || (dm ? dm[0] : null),
    p_denomination_raw: denomTok || colonialDenom(title, cat) || (dm ? dm[0] : null),
    p_grading_company: mapService(service, title),
    p_grade_raw: grade || null,
    p_grade_numeric: gm ? parseInt(gm[1],10) : null,
    p_has_cac: /\bCAC\b/.test(title),
    p_has_plus: /\+/.test(grade) || /\d\+/.test(title),
    p_pcgs_number: pcgsEl ? ((/(\d{3,7})/.exec(pcgsEl.textContent) || [])[1] || null) : null,
    p_designation: d,
    p_variety: vm ? vm[1] : null,
    p_die_state: null,
    p_rarity: null,
    p_auction_event_id: idm[1],
    p_raw: { src:'ha', title: title, url: href, service: service, grade: grade,
             sold: pTxt, desig: d, page: curPage(), cat: cat, v: VERSION,
             cac: pickCac(service, title), details: pickDetails(service, title),
             ha_mm: sl && sl.mm ? sl.mm : null, ha_desig: d },
    p_series_year: ym ? parseInt(ym[1],10) : null,
    p_thumbnail_url: img ? img.src : null,
    p_color: pickColor(cat, title, d),
    p_strike_type: pickStrikeType(cat, title, grade),
    p_strike_designation: pickStrikeDesig(title, d),
    p_surface_designation: pickSurface(title, d)
  }};
}

/* ---------- RPC ---------- */
async function postOnce(payload){
  const r = await fetch(RPC_URL, { method:'POST',
    headers:{ 'Content-Type':'application/json', 'x-harvest-key':HARVEST_KEY },
    body: JSON.stringify(payload) });
  const t = await r.text();
  if (!r.ok){ const e = new Error(r.status + ' ' + t.slice(0,180)); e.status = r.status; throw e; }
  return t.replace(/^"|"$/g, '');
}
// v1.5.0 (from currency v9.3.0): single retry on transient failures only
// (network, 5xx, 429). 4xx rejects and breaker trips are NEVER retried.
async function post(payload){
  try { return await postOnce(payload); }
  catch(e){
    const transient = !e.status || e.status >= 500 || e.status === 429;
    const breaker = /circuit breaker|ingest_guard/i.test(String(e.message || e));
    if (!transient || breaker) throw e;
    await sleep(400);
    return await postOnce(payload);
  }
}

/* ---------- grader mapping (prefix based, matches Heritage facet labels) ---------- */
function mapService(s, title){
  // 'Green CAC, PCGS' / 'Gold CAC, NGC': set the sticker aside, read the holder.
  const parts = String(s || '').split(',').map(function(x){ return x.trim(); })
                 .filter(function(x){ return x && !/^(green|gold)?\s*CAC$/i.test(x); });
  const t = parts.join(', ').toUpperCase();
  if (!t){
    if (/CAC/i.test(String(s || ''))){
      // Sticker only: the holder is in the title head.
      const m = /\b(PCGS|NGC|ANACS|ICG|CACG|SEGS)\b/.exec(desigHead(title));
      return m ? (m[1] === 'NCS' ? 'NGC' : m[1]) : 'unknown';
    }
    return 'raw';
  }
  if (t.indexOf('CACG')  === 0) return 'CACG';
  if (t.indexOf('PCGS')  === 0) return 'PCGS';   // PCGS, PCGS Genuine
  if (t.indexOf('NGC')   === 0) return 'NGC';    // NGC, NGC Details
  if (t.indexOf('NCS')   === 0) return 'NGC';    // NGC Conservation Services
  if (t.indexOf('ANACS') === 0) return 'ANACS';  // ANACS, ANACS Details
  if (t.indexOf('ICG')   === 0) return 'ICG';
  if (t.indexOf('SEGS')  === 0) return 'SEGS';
  if (t.indexOf('PCI')   === 0) return 'PCI';
  if (t.indexOf('PMG')   === 0) return 'PMG';
  if (t.indexOf('CGA')   === 0) return 'CGA';
  if (t.indexOf('CGC')   === 0) return 'CGC';
  if (t.indexOf('IPG')   === 0) return 'IPG';
  if (/UNCERTIFIED|^RAW|^NONE/.test(t)) return 'raw';
  return 'unknown';                              // Green CAC sticker, anything new
}

/* ---------- wait for rows instead of a fixed delay ---------- */
function waitForRows(){
  return new Promise(function(res){
    const t0 = Date.now();
    (function poll(){
      if (document.querySelectorAll('li.item-block').length) return res(true);
      if (Date.now() - t0 > ROW_WAIT) return res(false);
      setTimeout(poll, POLL_MS);
    })();
  });
}

/* ---------- one page ---------- */
const POST_WORKERS = 4;   // v1.5.0 (from currency v9.3.0): pooled posts per page
async function processPage(dry){
  const rows = Array.prototype.slice.call(document.querySelectorAll('li.item-block'));
  const r = { seen:0, ins:0, upd:0, rej:0, skip:0, err:0, noPrice:0,
              newest:null, oldest:null, first:null, last:null, breaker:false };
  // PR chip: Heritage exposes no proof facet, so proofs are filtered client-side.
  const wantPR = !el('chq14-d-PR') || el('chq14-d-PR').checked;
  // phase 1: parse every row (sequential, cheap)
  const queue = [];
  for (let i = 0; i < rows.length; i++){
    r.seen++;
    const p = parseRow(rows[i]);
    if (p.reject){
      r.rej++;
      if (p.reject === 'no price') r.noPrice++;
      else logErr('REJ ' + p.reject + ' :: ' + (p.title || '').slice(0,70));
      continue;
    }
    if (p.sold_on){
      if (!r.newest || p.sold_on > r.newest) r.newest = p.sold_on;
      if (!r.oldest || p.sold_on < r.oldest) r.oldest = p.sold_on;
      if (!r.first) r.first = p.sold_on;
      r.last = p.sold_on;
    }
    if (!wantPR && p.payload.p_strike_type !== 'BUSINESS'){ r.skip++; continue; }
    if (dry){ r.skip++; continue; }
    queue.push(p.payload);
  }
  if (dry || !queue.length) return r;
  // phase 2: pooled posts. ingest_heritage_coin_lot returns 'ins:'/'upd:',
  // so the top-up whole-page stop stays exact.
  let cursor = 0;
  async function worker(){
    while (true){
      if (r.breaker) return;
      const i = cursor++;
      if (i >= queue.length) return;
      try {
        const out = await post(queue[i]);
        if (/^upd/.test(out)) r.upd++; else r.ins++;
      } catch(e){
        const msg = String(e.message || e);
        if (/circuit breaker|ingest_guard/i.test(msg)){
          // systemic refusal: the DB is protecting itself. STOP the run;
          // do not grind through more pages collecting errors.
          r.breaker = true;
          logErr('BREAKER ' + msg);
          return;
        }
        const isReject = /reject:/.test(msg);
        if (isReject) r.rej++; else r.err++;
        logErr((isReject ? 'REJ ' : 'ERR ') + msg + ' :: lot ' + queue[i].p_source_lot_id +
               ' svc ' + queue[i].p_grading_company + ' gr ' + queue[i].p_grade_raw);
      }
      await sleep(ROW_PAUSE);
    }
  }
  const ws = [];
  for (let w = 0; w < Math.min(POST_WORKERS, queue.length); w++) ws.push(worker());
  await Promise.all(ws);
  return r;
}

function tally(r){
  const s = st.stats;
  s.pages++; s.seen += r.seen; s.new += r.ins; s.upd += r.upd;
  s.rej += r.rej; s.skip += r.skip; s.err += r.err;
}

/* ---------- oldest-first sort ---------- */
// Heritage's sort menu: read the option whose text says oldest / earliest / ascending
// for date. Returns the sb code, or null if the page shows no such option.
const SB_OLDEST_KNOWN = '4';   // 'Oldest Sales', read live 2026-12-16
const OLDEST_RX = /(oldest|earliest)|(date|sold|ending|end date|sale).{0,20}(asc|ascending|old.{0,4}new|low.{0,4}high)/i;
function sbFromText(txt, val){
  if (!OLDEST_RX.test(String(txt || ''))) return null;
  const m = /(?:[?&]|^)sb=(\d+)/.exec(String(val || '')) || /^(\d+)$/.exec(String(val || '').trim());
  return m ? m[1] : null;
}
function findOldestSort(doc){
  doc = doc || document;
  const opts = Array.prototype.slice.call(doc.querySelectorAll('select option'));
  for (const o of opts){ const c = sbFromText(o.textContent, o.value); if (c && c !== '5') return c; }
  const links = Array.prototype.slice.call(doc.querySelectorAll('a[href*="sb="]'));
  for (const a of links){ const c = sbFromText(a.textContent, a.getAttribute('href')); if (c && c !== '5') return c; }
  const named = Array.prototype.slice.call(doc.querySelectorAll('a, li'))
    .some(function(e){ return /^\s*Oldest Sales\s*$/i.test(e.textContent || ''); });
  return named ? SB_OLDEST_KNOWN : null;
}
// Bot check or block page in place of results.
const BLOCK_RX = /(access denied|pardon our interruption|verify you are (a )?human|unusual traffic|captcha|are you a robot|request blocked|403 forbidden)/i;
function looksBlocked(doc){
  doc = doc || document;
  const t = ((doc.title || '') + ' ' + ((doc.body && doc.body.innerText) || '').slice(0, 3000));
  if (BLOCK_RX.test(t)) return true;
  // Results page chrome missing entirely (only our panel on the page).
  return !doc.querySelector('li.item-block, .search-results, #search-results, .facet, header, nav');
}
async function statusOf(url){
  try { const x = await fetch(url, { credentials:'include', method:'GET' }); return x.status; }
  catch(e){ return 0; }
}

/* ---------- run control ---------- */
function finish(msg){
  st.running = false; st.expect = 0;
  st.msg = 'RUN COMPLETE (' + msg + ')';
  save(); paint();
}

function nextSlice(reason, skipped){
  const was = st.slices[st.i];
  if (skipped && was) st.gaps.push({ label:was.label, n:(was.n || 0), why:'skipped: ' + reason });
  st.i++;
  if (st.i >= st.slices.length) return finish('sweep finished all ' + st.slices.length + ' slices');
  const s = st.slices[st.i];
  st.expect = 1; st.total = (s.n == null ? null : s.n); st.prevNewest = null;
  if (s.asc && !st.sbOld){
    st.sbOld = findOldestSort();
    if (!st.sbOld){
      st.running = false;
      st.msg = 'STOPPED: cannot find Heritage oldest-first sort for ' + s.label + '. Tell Claude.';
      save(); return paint();
    }
  }
  st.msg = 'slice ' + (st.i+1) + '/' + st.slices.length + ' -> ' + s.label + '  (' + reason + ')';
  save();
  pauseThen(function(){ location.href = sliceUrl(s.f, 1, s.asc); });
}
function curSlice(){ return st.mode === 'sweep' ? st.slices[st.i] : null; }

async function tick(){
  if (!st.running) return;
  const got = await waitForRows();
  const page = curPage();
  if (st.expect && page < st.expect){
    return st.mode === 'sweep'
      ? nextSlice('page did not advance (' + page + ' < ' + st.expect + ')')
      : finish('page did not advance (' + page + ' < ' + st.expect + ')');
  }
  if (st.total == null) await getTotal();
  st.msg = 'working page ' + page + ' ... ' + sliceLabel(); paint();
  // v1.5.0 page-size calibration: configured >50 but Heritage served exactly 50 on page 1
  if (page === 1 && st.ps > 50){
    const rowsNow = document.querySelectorAll('li.item-block').length;
    if (rowsNow === 50){
      st.msg = 'Heritage ignored page size ' + st.ps + ' - auto-corrected to 50';
      st.ps = 50; save(); paint();
    }
  }
  const r = await processPage(false);
  tally(r); save(); paint();
  if (r.breaker)
    return finish('CIRCUIT BREAKER tripped - the DB is refusing inserts at systemic rate. Investigate before resuming.');
  if (r.seen && r.noPrice === r.seen)
    return finish('prices hidden - sign in to Heritage again');
  if (!r.seen){
    if (!got){
      const code = await statusOf(location.href);
      if (code === 403 || code === 429 || looksBlocked()){
        st.running = false; st.blocked = true;
        st.msg = 'BLOCKED by Heritage (' + (code || 'check page') + ') on ' + sliceLabel() + ' page ' + page +
                 '. Clear the check in this tab, then press Resume.';
        save(); return paint();
      }
      return st.mode === 'sweep'
        ? nextSlice('rows never rendered on page ' + page, true)
        : finish('rows never rendered on page ' + page);
    }
    return st.mode === 'sweep'
      ? nextSlice('empty slice ' + sliceLabel())
      : finish('no rows on page ' + page);
  }
  st.blocked = false;
  const cs = curSlice();
  if (cs && cs.asc){
    // Oldest-first must give rising dates: within the page, and from page to page.
    const bad = (r.first && r.last && r.first > r.last) || (st.prevNewest && r.oldest && r.oldest < st.prevNewest);
    if (bad){
      st.running = false;
      st.msg = 'STOPPED: ' + cs.label + ' page ' + page + ' is not oldest-first (sort ' + st.sbOld + '). Tell Claude.';
      save(); return paint();
    }
    st.prevNewest = r.newest;
    const need = Math.ceil((cs.need || 0) / pageSize()) + OVERLAP_PAGES;
    if (page >= need) return nextSlice('oldest-first pass complete (' + page + ' pages)');
  }
  // v1.7.0: a sweep with a stop date leaves a newest-first slice once a whole page is that old,
  // and drops the oldest-first pass queued for the same slice.
  if (st.mode === 'sweep' && st.cutoff && cs && !cs.asc && r.newest && r.newest <= st.cutoff){
    const nx = st.slices[st.i+1];
    if (nx && nx.asc && JSON.stringify(nx.f) === JSON.stringify(cs.f)) st.slices.splice(st.i+1, 1);
    return nextSlice('reached cutoff ' + st.cutoff);
  }
  if (cs && cs.capPages && page >= Math.floor(HERITAGE_CAP / pageSize()))
    return nextSlice('newest-first pass reached Heritage 10,000 cap');
  if (st.mode === 'topup'){
    if (r.upd === r.seen) return finish('whole page already harvested');
    if (st.cutoff && r.newest && r.newest <= st.cutoff) return finish('reached cutoff ' + st.cutoff);
  }
  if (r.seen < pageSize())
    return st.mode === 'sweep' ? nextSlice('slice complete') : finish('last page');
  if (st.total && page >= Math.ceil(st.total / pageSize()))
    return st.mode === 'sweep' ? nextSlice('slice complete') : finish('last page');
  st.expect = page + 1; save();
  pauseThen(function(){ location.href = withPage(page + 1); });
}

/* ---------- facets ---------- */
// Heritage's facet feed for the current category plus filter object f.
function facetUrl(f){
  const u = new URL('https://coins.ha.com/c/webservices/search/guided-navigation-archive.zx');
  ['archive_state','sold_status','coin_category','coin_category_child','coin_category_grandchild',
   'dept','service'].forEach(function(k){
    const v = P(k); if (v) u.searchParams.set(k, v);
  });
  ['us_coin_year'].concat(SPLIT_FIELDS).forEach(function(k){
    if (f && f[k] != null && f[k] !== '') u.searchParams.set(k, f[k]);
  });
  u.searchParams.set('layout','list');
  u.searchParams.set('mode','archive');
  u.searchParams.set('si','2');
  return u.toString();
}
async function facetJson(f){
  return await fetch(facetUrl(f), { credentials:'include' }).then(function(x){ return x.json(); });
}
// Exact result count for the filters: the selected category's own count.
function totalOf(j){
  const fs = j.facets || [];
  for (const field of ['coin_category_grandchild','coin_category_child','coin_category']){
    const want = P(field);
    if (!want) continue;
    const fc = fs.filter(function(x){ return x.field === field; })[0];
    const it = fc && (fc.data || []).filter(function(d){ return String(d.value) === String(want); })[0];
    if (it) return it.count;
  }
  return null;
}
// Mapped parts of one facet (unmapped values have no id and cannot be selected).
function partsOf(j, field){
  const fc = (j.facets || []).filter(function(x){ return x.field === field; })[0];
  return ((fc && fc.data) || []).filter(function(d){ return !d.unmapped && /^\d+$/.test(String(d.value)); })
    .map(function(d){ return { id:String(d.value), label:String(d.label), n:d.count }; });
}
// Split filter f (total n) into slices under SLICE_CAP. A facet is used only when its
// parts add up exactly to n. Returns { slices, gaps } where gaps lists what no exact
// split could reach.
// v1.6.2: an over-cap slice becomes two passes. Newest-first reads Heritage's first
// 10,000; oldest-first reads the rest. Only lots past 20,000 stay a gap.
function overCap(f, n, label){
  const mm = f._mm || null;
  const rest = n - HERITAGE_CAP;
  const out = { slices:[ { f:f, n:n, label:label + ' NEWEST', mm:mm, capPages:true },
                         { f:f, n:n, label:label + ' OLDEST', mm:mm, asc:true, need:rest } ],
                gaps:[] };
  if (rest > HERITAGE_CAP) out.gaps.push({ label:label, n:rest - HERITAGE_CAP, why:'over 10,000, past both passes' });
  return out;
}
async function splitSlice(f, n, label, depth, j){
  if (n <= SLICE_CAP) return { slices:[{ f:f, n:n, label:label, mm:f._mm || null }], gaps:[] };
  if (!j) j = await facetJson(f);
  let best = null;
  for (const field of SPLIT_FIELDS){
    if (f[field]) continue;
    const ps = partsOf(j, field);
    if (!ps.length) continue;
    const sum = ps.reduce(function(a,p){ return a + p.n; }, 0);
    if (sum === n){ best = { field:field, ps:ps, exact:true }; break; }
    if (sum < n && (!best || sum > best.sum)) best = { field:field, ps:ps, sum:sum, exact:false };
  }
  if (!best || depth >= 3) return overCap(f, n, label);
  const out = { slices:[], gaps:[] };
  if (!best.exact) out.gaps.push({ label:label, n:n - best.sum,
                                   why:'no exact split; ' + best.field + ' leaves these unreachable' });
  for (const p of best.ps){
    if (!p.n) continue;
    const g = Object.assign({}, f); g[best.field] = p.id;
    if (best.field === 'mint_mark') g._mm = p.label;
    const sub = await splitSlice(g, p.n, label + ' ' + p.label, depth + 1, null);
    out.slices = out.slices.concat(sub.slices); out.gaps = out.gaps.concat(sub.gaps);
  }
  return out;
}

async function getTotal(){
  try {
    const f = {}; ['us_coin_year'].concat(SPLIT_FIELDS).forEach(function(k){ if (P(k)) f[k] = P(k); });
    st.total = totalOf(await facetJson(f));
  } catch(e){ st.total = null; }
  save(); paint();
}

/* ---------- start modes ---------- */
async function buildSweep(){
  const y1 = parseInt(el('chq14-y1').value, 10), y2 = parseInt(el('chq14-y2').value, 10);
  if (!y1 || !y2){ st.msg = 'need both years'; return paint(); }
  const lo = Math.min(y1,y2), hi = Math.max(y1,y2);
  const cut = el('chq14-cut').value.trim();
  if (cut && !/^\d{4}-\d{2}-\d{2}$/.test(cut)){ st.msg = 'cutoff must be YYYY-MM-DD'; return paint(); }
  st.msg = 'building queue, reading Heritage counts ' + lo + '-' + hi + ' ...'; paint();
  let slices = [], gaps = [];
  for (let y = lo; y <= hi; y++){
    let j = null, n = null;
    try { j = await facetJson({ us_coin_year:y }); n = totalOf(j); } catch(e){ j = null; }
    if (n === 0) continue;
    if (n == null){ gaps.push({ label:String(y), n:0, why:'count unreadable' });
                    slices.push({ f:{ us_coin_year:y }, n:null, label:String(y) }); continue; }
    const r = await splitSlice({ us_coin_year:y }, n, String(y), 0, j);
    slices = slices.concat(r.slices); gaps = gaps.concat(r.gaps);
    st.msg = 'building queue ... ' + y + '  (' + slices.length + ' slices)'; paint();
  }
  if (!slices.length){ st.msg = 'no non-empty slices in that range'; return paint(); }
  const lots = slices.reduce(function(a,s){ return a + (s.n || 0); }, 0);
  const lost = gaps.reduce(function(a,g){ return a + (g.n || 0); }, 0);
  const ps = parseInt((el('chq14-ps')||{}).value,10) || PER_PAGE_DEFAULT;
  st = Object.assign(FRESH(), { mode:'sweep', running:true, cutoff:cut, i:0, slices:slices, gaps:gaps, expect:1, ps:ps,
        total: slices[0].n || null,
        msg:'sweep armed: ' + slices.length + ' slices - ~' + lots + ' lots - ~' +
            Math.ceil(lots/ps) + ' pages' + (lost ? ' - GAP ' + lost + ' lots unreachable, see panel' : ' - no gaps') +
            (cut ? ' - each slice stops at ' + cut : '') });
  save(); paint();
  location.href = sliceUrl(slices[0].f, 1);
}

function startTopUp(){
  const cut = el('chq14-cut').value.trim();
  if (cut && !/^\d{4}-\d{2}-\d{2}$/.test(cut)){ st.msg = 'cutoff must be YYYY-MM-DD'; return paint(); }
  const ps = parseInt((el('chq14-ps')||{}).value,10) || PER_PAGE_DEFAULT;
  const u = new URL(location.href);
  if (u.searchParams.get('sb') !== '5'){
    u.searchParams.set('sb','5'); u.searchParams.set('page', ps+'~1');
    st = Object.assign(FRESH(), { mode:'topup', running:true, cutoff:cut, expect:1, ps:ps,
          msg:'top up: forcing newest-first' });
    save(); return (location.href = u.toString());
  }
  st = Object.assign(FRESH(), { mode:'topup', running:true, cutoff:cut, expect:curPage(), ps:ps,
        msg:'top up started' + (cut ? ' - stop at ' + cut : ' - stop on a known page') });
  save(); paint(); tick();
}

async function onePage(dry){
  st.msg = dry ? 'dry run ...' : 'single page ...'; paint();
  await waitForRows();
  if (st.total == null) await getTotal();
  const r = await processPage(dry);
  tally(r); st.msg = (dry ? 'DRY RUN' : 'PAGE') + ' page ' + curPage() +
    ' - seen ' + r.seen + ' - new ' + r.ins + ' - upd ' + r.upd + ' - rej ' + r.rej +
    ' - err ' + r.err + (r.newest ? ' - newest ' + r.newest + ' oldest ' + r.oldest : '');
  save(); paint();
}

/* ---------- panel ---------- */
function paint(){
  if (!el('chq14-panel')) return;
  const s = st.stats;
  el('chq14-slice').textContent = 'cat ' + (P('coin_category')||'-') + '/' + (P('coin_category_child')||'-') +
    '  year ' + (P('us_coin_year')||'ALL') + '  mm ' + (P('mint_mark')||'-') +
    '  desig ' + (curDesig()||'-') + '  color ' + (pickColor(category(), '', curDesig())||'-') +
    '  PR ' + ((!el('chq14-d-PR') || el('chq14-d-PR').checked) ? 'on' : 'off');
  el('chq14-mode').textContent = 'mode ' + st.mode + ' ' + (st.running ? 'RUNNING' : 'idle') +
    '  page ' + curPage() + '/' + (st.total ? Math.ceil(st.total/pageSize()) : '?') +
    '  sold ' + (st.total == null ? '?' : st.total) +
    '  rows ' + document.querySelectorAll('li.item-block').length +
    (st.mode === 'sweep' && st.slices.length ? '  slice ' + (st.i+1) + '/' + st.slices.length : '');
  el('chq14-msg').textContent = st.msg || '';
  el('chq14-stats').textContent = 'pages ' + s.pages + ' - seen ' + s.seen + ' - new ' + s.new +
    ' - upd ' + s.upd + ' - rej ' + s.rej + ' - skip ' + s.skip + ' - err ' + s.err;
  el('chq14-errs').textContent = (st.errs && st.errs.length) ? st.errs.join('\n') : '';
  const gp = (st.gaps || []).filter(function(g){ return g.n; });
  el('chq14-gaps').textContent = gp.length
    ? 'GAPS (' + gp.reduce(function(a,g){ return a + g.n; }, 0) + ' lots): ' +
      gp.slice(0,4).map(function(g){ return g.label + ' ' + g.n + ' (' + g.why + ')'; }).join('; ')
    : '';
}

function buildPanel(){
  if (el('chq14-panel')) return;
  const css = document.createElement('style');
  css.textContent = '#chq14-panel{position:fixed;right:10px;bottom:10px;z-index:2147483647;' +
    'background:#14161a;color:#e6e6e6;font:12px/1.45 Menlo,Consolas,monospace;padding:10px 12px;' +
    'border:1px solid #3a3f47;border-radius:8px;width:330px;box-shadow:0 6px 20px rgba(0,0,0,.5)}' +
    '#chq14-panel .hd{color:#fff;font-weight:700;margin-bottom:4px}' +
    '#chq14-panel .ln{color:#8ec7ff}' +
    '#chq14-msg{margin:6px 0;padding:4px 6px;background:#0b0d10;border-radius:4px;color:#ffd479;min-height:16px;word-break:break-word}' +
    '#chq14-panel .row{margin:5px 0}' +
    '#chq14-panel input{background:#0b0d10;color:#e6e6e6;border:1px solid #3a3f47;border-radius:3px;padding:1px 4px}' +
    '#chq14-panel button{background:#22262c;color:#e6e6e6;border:1px solid #4a505a;border-radius:4px;' +
    'padding:3px 7px;margin:2px 3px 2px 0;cursor:pointer}' +
    '#chq14-panel button:hover{background:#2e343c}' +
    '#chq14-panel label{margin-right:6px;white-space:nowrap}' +
    '#chq14-panel .sep{color:#4a505a;margin-right:6px}' +
    '#chq14-stats{color:#8ee08e;margin-top:6px}' +
    '#chq14-gaps{color:#ffb36b;margin-top:4px;word-break:break-word}' +
    '#chq14-errs{color:#ff8f8f;margin-top:4px;white-space:pre-wrap;word-break:break-word;max-height:96px;overflow:auto}';
  document.head.appendChild(css);

  const p = document.createElement('div');
  p.id = 'chq14-panel';
  p.innerHTML =
    '<div class="hd">Coin Harvester v' + VERSION + '</div>' +
    '<div class="ln" id="chq14-slice"></div>' +
    '<div class="ln" id="chq14-mode"></div>' +
    '<div id="chq14-msg"></div>' +
    '<div class="row">SWEEP years <input id="chq14-y1" size="4"> to <input id="chq14-y2" size="4">' +
    ' pg <input id="chq14-ps" size="3" value="' + PER_PAGE_DEFAULT + '" title="Rows per page. 50 is verified; try 72 or 100 - if Heritage ignores it the harvester auto-corrects on page 1">' +
    ' wait <input id="chq14-dl" size="3" title="Seconds to wait before each page (slow pace)">s</div>' +
    '<div class="row" id="chq14-desigs"></div>' +
    '<div id="chq14-gaps"></div>' +
    '<div class="row"><button id="chq14-build">Build + Start Sweep</button></div>' +
    '<div class="row">STOP AT (top up + sweep) <input id="chq14-cut" size="10" placeholder="YYYY-MM-DD"></div>' +
    '<div class="row"><button id="chq14-topup">Start Top Up</button></div>' +
    '<div class="row"><button id="chq14-dry">Dry Run</button><button id="chq14-page">Page</button>' +
    '<button id="chq14-resume">Resume</button><button id="chq14-stop">Stop</button>' +
    '<button id="chq14-reset">Reset</button></div>' +
    '<div id="chq14-stats"></div>' +
    '<div id="chq14-errs"></div>';
  document.body.appendChild(p);

  // The Heritage facet chips build sweep slices; the PR chip is a client-side
  // strike-type filter (Heritage has no proof designation facet).
  el('chq14-desigs').innerHTML =
    '<label title="Include proof and specimen lots (client-side filter, not a Heritage facet)">' +
    '<input type="checkbox" id="chq14-d-PR" checked>PR</label>';

  el('chq14-dl').value = String(delaySec());
  el('chq14-dl').onchange = function(){ const v = parseInt(el('chq14-dl').value, 10);
    if (v >= 0) localStorage.setItem(DL_KEY, String(v)); };
  el('chq14-y1').value = P('us_coin_year') || '';
  el('chq14-y2').value = P('us_coin_year') || '';
  el('chq14-build').onclick  = buildSweep;
  el('chq14-topup').onclick  = startTopUp;
  el('chq14-dry').onclick    = function(){ onePage(true); };
  el('chq14-page').onclick   = function(){ onePage(false); };
  el('chq14-resume').onclick = function(){
    st.running = true; st.msg = 'resumed';
    const cs = curSlice();
    if (st.blocked && cs){ st.blocked = false; save();
      return (location.href = sliceUrl(cs.f, st.expect || 1, cs.asc)); }
    save(); paint(); tick(); };
  el('chq14-stop').onclick   = function(){ st.running = false; st.msg = 'stopped by user'; save(); paint(); };
  el('chq14-reset').onclick  = function(){ localStorage.removeItem(LS_KEY); st = FRESH();
                                           st.msg = 'state cleared'; paint(); };
  el('chq14-d-PR').onchange  = paint;
}

/* ---------- boot self-test ---------- */
// v1.6.0 adds 22 silver-series, CAC and details checks (47 in all). v1.6.2 adds 7 (54); v1.6.3 adds 1 (55); v1.6.5 adds 3 (58).
// v1.5.0: pins the extraction behavior that the 2026-08-18 lots_coins eval
// verified correct (322,912 rows, 99.99% year agreement, 0 bad grades).
// If a future edit changes any of these answers, the panel says DO NOT SWEEP.
function coinSelfTest(tag){
  let fails = 0;
  function chk(what, got, want){
    if (got !== want){ fails++;
      console.error('[' + tag + ' SELFTEST FAIL] ' + what + ' => got ' + got + ' want ' + want); }
  }
  // denomination: anchored token, aliases, two-token halves, colonial vocab
  chk('denom 1859 1C',        pickDenom('1859 1C MS64 PCGS'), '1C');
  chk('denom 1909-S VDB',     pickDenom('1909-S VDB 1C MS65 RD PCGS'), '1C');
  chk('denom half cent',      pickDenom('1793 1/2 C AU50 PCGS'), '1/2C');
  chk('denom H1C alias',      pickDenom('1794 H1C Cohen 1a VG8 NGC'), '1/2C');
  chk('denom holder note',    pickDenom('1852 1/2 C--Scratched--ANACS'), '1/2C');
  chk('denom dime FB',        pickDenom('1918-D 10C MS64 Full Bands PCGS'), '10C');
  chk('denom gold dollar',    pickDenom('1854 G$1 AU58 NGC'), 'G$1');
  chk('denom eagle eye trap', pickDenom('1877 1C MS65 RD PCGS. Eagle Eye Photo Seal.'), '1C');
  chk('denom colonial farth', pickDenom('1723 FARTH Hibernia VF25 PCGS'), '1/4P');
  chk('denom colonial 1/2sou',pickDenom('1740-P 1/2 SOU M VF30 PCGS'), '1/2SOU');
  chk('denom shilling null',  pickDenom('1652 Oak Tree Shilling. Noe-5. Fine 15.'), null);
  chk('denom shilling fb',    colonialDenom('1652 Oak Tree Shilling. Noe-5. Fine 15.', 'Colonials'), 'SHILLING');
  // strike designation: spelled-out forms in the title head only
  chk('desig full bands',     pickStrikeDesig('1918-D 10C MS64 Full Bands PCGS'), 'FB');
  chk('desig FBL',            pickStrikeDesig('1953-S 50C MS65 Full Bell Lines NGC'), 'FBL');
  chk('desig full steps',     pickStrikeDesig('1939 5C MS67 Full Steps PCGS'), '5FS');
  chk('desig prose trap',     pickStrikeDesig('1918-D 10C MS64 PCGS. Lacks full bands.'), null);
  chk('desig FS variety',     pickStrikeDesig('1918-S 5C FS-101 MS64 PCGS'), null);
  // surface, strike type, grader mapping, year
  chk('surface DCAM',         pickSurface('1963 50C PR68 Deep Cameo PCGS', null), 'DCAM');
  chk('surface CA facet',     pickSurface('anything', 'CA'), 'CAM');
  chk('type grade wins',      pickStrikeType('Small Cents', '', 'PR64'), 'PROOF');
  chk('type business',        pickStrikeType('Small Cents', '', 'MS64'), 'BUSINESS');
  chk('svc PCGS Genuine',     mapService('PCGS Genuine'), 'PCGS');
  chk('svc NCS -> NGC',       mapService('NCS'), 'NGC');
  chk('svc uncertified',      mapService('Uncertified'), 'raw');
  const ym = /\b(1[6-9]\d{2}|20\d{2})\b/.exec('1909-S VDB 1C MS65 RD PCGS');
  chk('year leftmost',        ym && ym[1], '1909');
  // v1.6.0: silver series, CAC service box, details
  chk('denom morgan',         pickDenom('1888-S $1 MS64 Deep Mirror Prooflike PCGS. VAM-2. (PCGS# 97187)'), '$1');
  chk('denom trade dollar',   pickDenom('1875-S T$1 MS63 PCGS'), '$1');
  chk('denom half dollar',    pickDenom('1794 50C O-101a, T-7, R.3, Fine 12 NGC.'), '50C');
  chk('denom quarter',        pickDenom('1916 25C Standing Liberty MS64 Full Head PCGS'), '25C');
  chk('denom half dime',      pickDenom('1795 H10C V-4, LM-8, R.3, AU55 PCGS'), 'H10C');
  chk('surface DMPL words',   pickSurface('1888-S $1 MS64 Deep Mirror Prooflike PCGS. VAM-2.', null), 'DPL');
  chk('surface DMPL abbr',    pickSurface('1881-S $1 MS65 DMPL NGC', null), 'DPL');
  chk('surface PL',           pickSurface('1880-S $1 MS65 Prooflike PCGS', null), 'PL');
  chk('surface DM facet',     pickSurface('anything', 'DM'), 'DPL');
  chk('desig full head',      pickStrikeDesig('1916 25C Standing Liberty MS64 Full Head PCGS'), 'FH');
  chk('desig 6FS',            pickStrikeDesig('1950-D 5C MS66 6FS PCGS'), '6FS');
  chk('desig 5 full steps',   pickStrikeDesig('1939 5C MS67 5 Full Steps NGC'), '5FS');
  chk('desig FL facet',       pickStrikeDesig('1953-S 50C MS65 PCGS', 'FL'), 'FBL');
  chk('svc green CAC PCGS',   mapService('Green CAC, PCGS', '1824/4 50C O-110a MS64+ PCGS. CAC.'), 'PCGS');
  chk('svc gold CAC NGC',     mapService('Gold CAC, NGC', '1853 1/2 C MS63 Brown NGC. Gold CAC.'), 'NGC');
  chk('svc CAC only title',   mapService('Green CAC', '1948 1C MS66+ Red PCGS. CAC.'), 'PCGS');
  chk('svc empty raw',        mapService('', '1858 1C VF20'), 'raw');
  chk('cac gold',             pickCac('Gold CAC, NGC', ''), 'gold');
  chk('cac green',            pickCac('Green CAC, PCGS', ''), 'green');
  chk('cac none',             pickCac('PCGS', '1888-S $1 MS64 PCGS'), null);
  chk('details comment',      pickDetails('PCGS Genuine', '1858 1C Small Letters -- Cleaning -- PCGS Genuine. AU Details.'), 'Cleaning');
  chk('details none',         pickDetails('PCGS', '1888-S $1 MS64 PCGS'), null);
  // v1.6.2: oldest-first sort, over-cap passes, queue upgrade
  chk('sb oldest option',     sbFromText('Sold Date: Oldest', '/c/search/results.zx?sb=7&x=1'), '7');
  chk('sb date ascending',    sbFromText('Date Ascending', '12'), '12');
  chk('sb Oldest Sales menu', findOldestSort(new DOMParser().parseFromString('<div class="sort-selector"><ul><li><a href="#">Most Recent Sales</a></li><li><a href="#">Oldest Sales</a></li></ul></div>','text/html')), '4');
  chk('sb newest ignored',    sbFromText('Sold Date: Newest', '?sb=5'), null);
  const oc = overCap({ us_coin_year:1878 }, 17034, '1878 P');
  chk('overcap two passes',   oc.slices.length + ':' + !!oc.slices[1].asc + ':' + oc.slices[1].need, '2:true:12034');
  chk('overcap gap >10k',     oc.gaps[0].n, 7034);
  chk('overcap no gap <10k',  overCap({}, 8601, 'x').gaps.length, 0);
  chk('overcap gap 23000',     overCap({}, 23000, 'x').gaps[0].n, 13000);
  const u5 = upgrade5k({ i:2, slices:[{label:'a',n:8000,f:{}},{label:'b',n:300,f:{}},{label:'c',n:6000,f:{}},
                                      {label:'d NEWEST',n:12000,f:{},capPages:true},{label:'d OLDEST',n:12000,f:{},asc:true,need:2000}], gaps:[] });
  chk('5k upgrade',           u5.slices.map(function(s){ return s.label + (s.asc ? ':' + s.need : ''); }).join('|'),
                              'a NEWEST|b|c NEWEST|c OLDEST:1000|d NEWEST|d OLDEST:7000|a OLDEST:3000');
  chk('5k upgrade i + gap',   u5.i + ':' + u5.gaps.length + ':' + u5.gaps[0].n, '2:1:2000');
  const up = upgradeSlices({ i:3, slices:[{label:'a',n:1},{label:'b OVER CAP',n:12000,f:{}},{label:'c',n:1},{label:'d',n:1}],
                             gaps:[{label:'b',n:2000,why:'over cap, no exact split'},{label:'z',n:5,why:'other'}] });
  chk('upgrade slices',       up.slices.length + ':' + up.i + ':' + up.slices[1].label + ':' + up.gaps.length, '5:4:b NEWEST:1');
  if (fails) console.error('[' + tag + '] COIN SELF-TEST: ' + fails + ' FAILED');
  else console.log('[' + tag + '] coin self-test ok (58 checks)');
  return fails;
}

/* ---------- boot ---------- */
function boot(){
  buildPanel(); paint();
  const tf = coinSelfTest('chq15');
  if (tf){ st.msg = 'COIN SELF-TEST FAILED (' + tf + ') - see console. Do not sweep.'; paint(); }
  if (HARVEST_KEY.indexOf('PASTE_') === 0){ st.msg = 'HARVEST_KEY not set - paste the coin harvest key'; paint(); }
  if (st.running){ waitForRows().then(function(){ paint(); tick(); }); }
  else { waitForRows().then(paint); setTimeout(paint, 1200); setTimeout(paint, 3000); }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
})();
