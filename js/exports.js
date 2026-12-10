/* exports.js — robust XLSX, DOCX, and multi-page PDF generation */
(function (global) {
  'use strict';
  const DB = global.DB;
  const UI = global.UI;
  // An identifier written to a file (an email, a mobile number, a Work ID, an ORCID iD, an Other ID, a project code, a grant number, a DOI, a web address) goes
  // without the hidden characters an older record may still hold (a direction mark inside an address makes it one no mail program accepts, and a
  // number read in another order). The stored value is never changed.
  const idv = (v) => UI.withoutHidden(v);

  // The one place every export path resolves a grant row to display text — wraps DB.grantLabel
  // (the shared name/number-toggle logic app.js and views.js also read) with the "(Retired)"
  // suffix and this file's own fallback string, so no export path re-derives the name-vs-number
  // choice on its own. `row` is any record carrying grant_id/grant_name/grant_number/grant_is_retired
  // from a LEFT JOIN grants — every query below joins those columns rather than storing a
  // denormalized grant name, since the name/number toggle would make a frozen string wrong later.
  function grantLabelFor(row) {
    if (!row || !row.grant_id) return '—';
    // grant_id is a soft link (no FK), so a joined row can come back empty; an orphaned id must
    // still render the fallback rather than a blank cell.
    const label = DB.grantLabel({ name: row.grant_name, number: idv(row.grant_number) });
    return label ? UI.retiredName(label, row.grant_is_retired) : '—';
  }

  function loadProject(id) {
    const p = DB.row(`
      SELECT p.*, pe.name as pi_name, pe.email as pi_email, pe.organization as pi_org,
             g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired
      FROM projects p
      LEFT JOIN people pe ON pe.id = p.pi_id
      LEFT JOIN grants g ON g.id = p.grant_id
      WHERE p.id=?`, [id]);
    if (!p) return null;

    const ppl = DB.rows(`
      SELECT pp.role, pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END AS name,
             pe.type, pe.organization, pe.department, pe.email, pe.is_staff, pe.rate
      FROM project_people pp
      JOIN people pe ON pe.id = pp.person_id
      WHERE pp.project_id=?
      ORDER BY pe.name`, [id]);

    const inst = DB.rows(`
      SELECT i.name || CASE WHEN i.is_retired THEN ' (Retired)' ELSE '' END AS name,
             i.kind, i.status, i.cost, i.cost_unit
      FROM project_instruments pi
      JOIN instruments i ON i.id = pi.instrument_id
      WHERE pi.project_id=?
      ORDER BY i.name`, [id]);

    const ms = DB.rows(`
      SELECT m.*,
             (SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM milestone_owners mo JOIN people pe ON pe.id = mo.person_id WHERE mo.milestone_id = m.id) as owners,
             (SELECT GROUP_CONCAT(i.name || CASE WHEN i.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM milestone_instruments mi JOIN instruments i ON i.id = mi.instrument_id WHERE mi.milestone_id = m.id) as instruments
      FROM milestones m
      WHERE m.project_id=?
      ORDER BY m.due_date IS NULL, m.due_date ASC, m.id ASC`, [id]);

    const kv = DB.rows('SELECT * FROM kv WHERE project_id=? ORDER BY id ASC', [id]);
    const mtgs = DB.rows(`
      SELECT m.*, g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired
      FROM meetings m
      LEFT JOIN grants g ON g.id = m.grant_id
      WHERE m.project_id=?
      ORDER BY m.date DESC, m.id DESC`, [id]);
    // Standalone service entries (roadmap 2.3) — no denormalized name columns, joined fresh here
    // same as mtgs' grant join above.
    const entries = DB.rows(`
      SELECT se.*, g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired,
             pe.name as person_name, pe.is_retired as person_retired,
             i.name as instrument_name, i.is_retired as instrument_retired
      FROM service_entries se
      LEFT JOIN grants g ON g.id = se.grant_id
      LEFT JOIN people pe ON pe.id = se.person_id
      LEFT JOIN instruments i ON i.id = se.instrument_id
      WHERE se.project_id=?
      ORDER BY se.date DESC, se.id DESC`, [id]);
    const files = DB.rows('SELECT * FROM files WHERE project_id=? ORDER BY created_at DESC', [id]);
    // Research outputs (roadmap 3.3) — no denormalized columns, same as kv above.
    // eff_date is exported as the row's Date: the same effective date the ordering (and any
    // date-range reasoning) uses, so an undated output can't sort as recent while displaying '—'.
    // Computed in JS via DB.outputEffectiveDate (LOCAL calendar day fallback), never SQL
    // date(created_at), which is the UTC day — see that helper's comment.
    const outputs = DB.rows(`SELECT po.*, f.name AS file_name FROM project_outputs po LEFT JOIN files f ON f.id = po.file_id WHERE po.project_id=?`, [id])
      .map((o) => Object.assign(o, { eff_date: DB.outputEffectiveDate(o) }))
      .sort((a, b) => (a.eff_date !== b.eff_date ? (a.eff_date < b.eff_date ? 1 : -1) : b.id - a.id));
    const prog = DB.projectProgress(id);

    return { p, ppl, inst, ms, kv, mtgs, entries, files, outputs, prog };
  }

  function blobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  /* ---------------- Rich-text (meeting notes) → export formats ----------------
     Meeting notes are stored as a small HTML subset (see UI.sanitizeHtml). Excel/CSV get plain
     text; Word and PDF preserve bold / italic / underline / bullet lists / font size. */
  function noteDoc(html) {
    return new DOMParser().parseFromString(UI.sanitizeHtml(html || ''), 'text/html').body;
  }
  const BLOCK_TAGS = { P: 1, DIV: 1, UL: 1, OL: 1, LI: 1 };
  // A cancelled booking still appears in every report — it is part of the record — flagged with
  // whether its charge still counts toward the project's costs.
  function bookingStatusSuffix(m) {
    if (!m.is_cancelled) return '';
    return m.billing_retained ? '  [CANCELLED — charge kept]' : '  [CANCELLED — charge waived]';
  }
  // The one money rule, shared by the DOCX and PDF paths below (and identical to XLSX's `counts`
  // everywhere it appears): a row's charge still counts unless it was BOTH cancelled AND waived.
  // R4: DOCX/PDF used to print the raw stored total_cost unconditionally, so a waived-cancelled
  // booking/entry showed its full original price here while the XLSX export (and the app's own
  // Project Costs view) already showed 0 for the same row — this closes that drift.
  function moneyCounts(row) { return !(row.is_cancelled && !row.billing_retained); }
  // Issue #72: a service entry's billed hours (staff time in hours, any part of an hour billed as a whole hour), so that
  // the hours its saved charge was worked out from (billed hours x rate; the Total column is what counts toward costs, so a
  // cancelled-and-waived row shows 0 there); blank for an entry not billed by that rule. In DOCX and PDF the same figures
  // follow the quantity as " (worked 0.4 h · billed 1 h)", the wording of the screens (UI.serviceHoursText).
  function billedHoursCell(e) { return e.billed_hours == null ? '' : e.billed_hours; }
  function hoursSuffix(e) {
    const text = UI.serviceHoursText(e.qty, e.billed_hours, e.exact_hours);
    return text ? ' (' + text + ')' : '';
  }
  // Issue #71: a booking's category discount (a free consult) as it was saved with the booking.
  // The amount is the line charges given free, before overhead and tax. A booking saved before
  // the category discount existed holds NULL and has none.
  function categoryDiscountOf(m) { return Number(m.category_discount_amt) || 0; }
  // The DOCX/PDF cost line. It always ends "Total <amount>" (tests read the total from there); the
  // category discount is named in it only when the booking has one, so every other line reads as
  // it always did. A free consult totals 0 and still gets its line, showing what it was worth.
  function costLine(m) {
    const cat = categoryDiscountOf(m);
    const catPart = cat ? `, Category Discount -${UI.fmtMoney(cat)} (${round2(m.category_discount_pct)}%)` : '';
    return `Cost: Subtotal ${UI.fmtMoney(m.subtotal || 0)}${catPart}, Before Tax ${UI.fmtMoney(m.total_before_tax || 0)}, Total ${UI.fmtMoney(moneyCounts(m) ? m.total_cost : 0)}`;
  }
  function htmlToPlainText(html) {
    let s = '';
    (function walk(node) {
      node.childNodes.forEach((c) => {
        if (c.nodeType === 3) { s += c.nodeValue.replace(/\s+/g, ' '); return; }
        if (c.nodeType !== 1) return;
        if (c.tagName === 'BR') { s += '\n'; return; }
        const block = BLOCK_TAGS[c.tagName];
        if (block && s && !s.endsWith('\n')) s += '\n';
        if (c.tagName === 'LI') s += '• ';
        walk(c);
        if (block && !s.endsWith('\n')) s += '\n';
      });
    })(noteDoc(html));
    return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // Walk inline content into styled runs: [{text, bold, italic, underline, sizeEm}]
  function inlineRuns(node, style, out) {
    const s = Object.assign({}, style);
    if (node.nodeType === 1) {
      const tag = node.tagName;
      if (tag === 'B' || tag === 'STRONG') s.bold = true;
      if (tag === 'I' || tag === 'EM') s.italic = true;
      if (tag === 'U') s.underline = true;
      const fs = (node.getAttribute('style') || '').match(/font-size:\s*([0-9.]+)(em|px)/i);
      if (fs) s.sizeEm = fs[2].toLowerCase() === 'em' ? parseFloat(fs[1]) : parseFloat(fs[1]) / 13;
      if (tag === 'BR') { out.push({ br: true }); return; }
    }
    if (node.nodeType === 3) {
      if (node.nodeValue) out.push({ text: node.nodeValue.replace(/\s+/g, ' '), style: s });
      return;
    }
    node.childNodes.forEach((c) => inlineRuns(c, s, out));
  }

  function htmlToDocxParagraphs(html, docx) {
    const { Paragraph, TextRun } = docx;
    const body = noteDoc(html);
    const paras = [];
    function runsFor(node) {
      const raw = [];
      inlineRuns(node, {}, raw);
      return raw.filter((r) => r.text != null && r.text !== '').map((r) => new TextRun({
        text: r.text,
        bold: !!r.style.bold,
        italics: !!r.style.italic,
        underline: r.style.underline ? {} : undefined,
        size: r.style.sizeEm ? Math.round(r.style.sizeEm * 22) : undefined
      }));
    }
    function block(node, opts) {
      const children = runsFor(node);
      if (children.length) paras.push(new Paragraph(Object.assign({ children }, opts)));
    }
    body.childNodes.forEach((n) => {
      if (n.nodeType === 3 && n.nodeValue.trim()) { paras.push(new Paragraph({ children: [new TextRun(n.nodeValue.trim())] })); return; }
      if (n.nodeType !== 1) return;
      if (n.tagName === 'UL' || n.tagName === 'OL') {
        n.querySelectorAll('li').forEach((li) => block(li, { bullet: { level: 0 } }));
      } else {
        block(n, {});
      }
    });
    if (!paras.length) {
      const t = htmlToPlainText(html);
      if (t) paras.push(new Paragraph({ children: [new TextRun(t)] }));
    }
    return paras;
  }

  /* ---------------- PDF font: Latin + Hebrew + Cyrillic + Greek in one file ----------------
     jsPDF's built-in "helvetica" is metrics for the WinAnsi encoding only — a Hebrew, Cyrillic or
     Greek character (a HUJI PI or lab name, say) renders as a blank box or garbled glyph, the same
     root cause as the '→'/'✓' fix elsewhere in this file. Open Sans Regular covers Latin, the full
     Hebrew block, Cyrillic and Greek in one ~144KB TTF — one embed, not a per-script font switch —
     shipped at libs/fonts/OpenSans-Regular.ttf under the SIL Open Font License 1.1 (see
     libs/fonts/OpenSans-OFL.txt). It does not cover Arabic; PDF_RTL_RE below still recognizes the
     Arabic block for the bidi reversal (a trivial addition — see PDF_RTL_RE) but an Arabic string
     drawn with this font still shows the wrong glyphs, same as before.

     Only the Regular weight is shipped, so a bold/italic run that contains a non-Latin1 character
     is drawn at normal weight in the fallback font rather than not at all — a readable name matters
     more than a bold one this file can't draw for an unsupported script anyway.

     Loaded lazily: fetched only when a PDF is actually exported (never on app load), and cached in
     memory for the rest of the session so a second export doesn't re-fetch it. A failed fetch
     (offline before the first PDF export) falls back to Helvetica for every string and surfaces a
     toast rather than throwing — the export still completes, just without non-Latin glyphs. */
  const PDF_FONT_FILE_NAME = 'OpenSans-Regular.ttf';
  const PDF_FONT_URL = 'libs/fonts/' + PDF_FONT_FILE_NAME;
  const PDF_FONT_NAME = 'OpenSansMulti';
  let pdfFontB64Promise = null;

  function loadPdfFontBase64() {
    if (!pdfFontB64Promise) {
      pdfFontB64Promise = global.fetch(PDF_FONT_URL)
        .then((res) => {
          if (!res || !res.ok) throw new Error('HTTP ' + (res && res.status));
          return res.arrayBuffer();
        })
        .then((buf) => {
          // btoa needs a binary string; built in chunks so ~150KB of bytes doesn't blow the call
          // stack through String.fromCharCode.apply's argument limit.
          const bytes = new Uint8Array(buf);
          let binary = '';
          const CHUNK = 0x8000;
          for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
          }
          return global.btoa(binary);
        })
        .catch((err) => {
          pdfFontB64Promise = null; // don't cache a failure — a later export (maybe back online) retries
          throw err;
        });
    }
    return pdfFontB64Promise;
  }

  // Registers the font on ONE jsPDF document instance — addFileToVFS/addFont are per-document in
  // jsPDF, so this runs once per exportPdf() call, not once per session.
  function registerPdfFontOnDoc(pdf, b64) {
    pdf.addFileToVFS(PDF_FONT_FILE_NAME, b64);
    pdf.addFont(PDF_FONT_FILE_NAME, PDF_FONT_NAME, 'normal');
  }

  // Resolves the font (fetching/caching it the first time), registers it on this document, and
  // flags success/failure on the document itself (pdf.__pdfMultiFont) — read by pdfText/
  // pdfSplitTextToSize below — rather than in module state, so two exports in flight can never
  // stomp on each other's "is it loaded yet" flag. Never rejects: a failure still lets the export
  // proceed (Helvetica-only) after one toast.
  function preparePdfFont(pdf) {
    return loadPdfFontBase64().then((b64) => {
      registerPdfFontOnDoc(pdf, b64);
      pdf.__pdfMultiFont = true;
    }).catch(() => {
      pdf.__pdfMultiFont = false;
      UI.toast('Could not load the PDF’s Hebrew/Cyrillic/Greek font (offline?) — non-Latin names may not display correctly in this export.', 'error');
    });
  }

  // Hebrew + Arabic (+ their presentation-form blocks) — anything jsPDF's built-in Helvetica
  // (WinAnsi) cannot draw AND that reads right-to-left, so it also needs the run reversal below.
  const PDF_RTL_RE = /[\u0591-\u07FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
  // Everything outside Latin-1 (which Helvetica/WinAnsi covers) — Cyrillic and Greek included —
  // triggers the fallback font even when it doesn't also need bidi reversal.
  function pdfNeedsCustomFont(s) {
    for (let i = 0; i < s.length; i++) { if (s.charCodeAt(i) > 0x00ff) return true; }
    return false;
  }

  // Minimal bidi run-reversal — NOT a full Unicode Bidi Algorithm implementation, just enough for
  // the strings this app actually draws (a name, a title, a label, and English sentences that
  // embed one): jsPDF always draws a string strictly left-to-right character-by-character, so a
  // Hebrew/Arabic run typed in logical (reading) order comes out backwards unless reordered into
  // visual order first — but the correct reordering depends on which script the STRING as a whole
  // reads as, same as the real Unicode Bidi Algorithm's own base-direction rule (its first-strong-
  // character heuristic, simplified here to one scan):
  //
  //  - A string that opens with a Latin letter is an LTR sentence with an RTL run embedded in it —
  //    "Principal Investigator: <a Hebrew name>   |   Funding: —" is exactly this shape. Only the
  //    embedded run itself needs reversing (in place); the English labels and their order must not
  //    move, or the labels themselves come out scrambled (confirmed by rendering this exact case:
  //    reversing the WHOLE line moved "Principal Investigator:" to the end of it).
  //  - A string that opens with an RTL letter (a lab name given entirely in Hebrew, say) reads as
  //    an RTL paragraph: the whole string reverses, including which of two Hebrew words ends up
  //    drawn further left — reversing only the embedded run's own characters would leave the WORDS
  //    in reading order instead of visual order. Any embedded digit/Latin run (a number, a Western
  //    name) still needs its own internal order restored after that whole-string reversal.
  //
  // A single interior space is allowed inside an RTL run (so "שרה כהן", a first+last name, reverses
  // as one two-word unit) without extending the run across a genuinely non-RTL boundary.
  const PDF_RTL_RUN_RE = /[\u0591-\u07FF](?:[\u0591-\u07FF ]*[\u0591-\u07FF])?/g;
  // Item 6 (second review) \u2014 investigated further than the reported bug: pdfBidiReverse used to
  // follow the whole-string reversal with `reversed.replace(PDF_LTR_RUN_RE, run =>
  // run.split('').reverse().join(''))`, manually un-reversing each embedded LTR/digit run back into
  // reading order. That regex had a real bug (a boundary space got swept into the run and glued the
  // run to the neighbouring RTL word), but fixing the regex alone does not fix the actual PDF: the
  // bundled jsPDF's own __bidiEngine__ ALSO detects an embedded LTR/digit run inside a string that
  // contains RTL characters and restores ITS reading order on its own \u2014 independent of, and without
  // knowledge of, whatever this function already did to the string. Handing jsPDF a string whose
  // embedded run was already manually un-reversed made jsPDF un-reverse it a SECOND time, so the
  // digits/Latin text drawn on the actual page came out backwards again regardless of the regex.
  // Verified empirically on glyph x-origins in a real generated PDF (PyMuPDF get_texttrace, per
  // docs/cma-lessons.md's "a rendered image is not evidence for bidi"), across digits, multi-word
  // Latin phrases, money ("$1,234.56"), and an email address: jsPDF's own engine restores every one
  // of these correctly, and MORE completely than the old regex's fixed character class ever could
  // (multi-word phrases in particular \u2014 the regex only ever allowed a single interior space). A
  // pure-RTL string with no embedded LTR run (checked the same way) is NOT touched further by jsPDF,
  // matching this function's existing "leaves it in logical order" behavior for that case. So the
  // correct fix removes the manual run un-reversal entirely for a base-RTL line: jsPDF's own engine
  // already does this job, correctly, given the plain whole-string reversal below.
  // Item 7 (second review): this only recognized plain ASCII Latin (/[A-Za-z]/) as a strong LTR
  // character. A line whose first strong character is Latin-1/Latin Extended (an accented name —
  // "Rene", "Muller"), Greek or Cyrillic fell through to the RTL branch below on nothing but a
  // later Hebrew/Arabic character, and the WHOLE line got reversed wholesale — scrambling the very
  // Latin/Greek/Cyrillic name that should have stayed in reading order at the front of the line.
  // Widened to cover exactly the scripts this app's own bundled font (preparePdfFont, above) can
  // draw and that read left-to-right: Latin (ASCII + Latin-1 Supplement + Latin Extended-A/B,
  // plus Latin Extended Additional), Greek, and Cyrillic (plus Cyrillic Supplement).
  // C4-followups #4: the Latin-1 Supplement range À-ʯ this used to span whole is not ALL letters —
  // × (U+00D7, multiplication sign) and ÷ (U+00F7, division sign) sit inside it but are ordinary
  // neutral punctuation, not strong LTR characters. Counting them as strong LTR made a line that is
  // otherwise all Hebrew/Arabic (e.g. "× שלום עולם") misclassify as base-LTR on nothing but a math
  // symbol, so pdfBaseIsRtl() never reversed it and the whole line drew in logical (backwards)
  // order. The range is split around exactly those two code points (À–Ö, Ø–ö, ø–ʯ) so every
  // accented Latin letter between them — Ø, ß, à, é, ñ, ö and the rest — still counts as strong
  // LTR, and the verdict comes from the FIRST real letter instead.
  const PDF_STRONG_LTR_RE = /[A-Za-zÀ-ÖØ-öø-ʯͰ-ϿЀ-ӿԀ-ԯḀ-ỿ]/;
  function pdfBaseIsRtl(s) {
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (PDF_STRONG_LTR_RE.test(c)) return false;
      if (PDF_RTL_RE.test(c)) return true;
    }
    return false; // no strong (directional) character found — digits/punctuation only
  }
  // The bundled jsPDF ships its own bidi engine, and it handles a MIXED line (an English label
  // with a Hebrew name in it) correctly on its own — but it leaves a line that is predominantly
  // right-to-left in logical order, which draws backwards. So this helper only touches lines whose
  // base direction is RTL; for a base-LTR line it must be a no-op, or the two reorderings cancel
  // each other and the name comes out scrambled. Verified on glyph x-origins in the content
  // stream, not on a rendered image (a viewer re-applies bidi and would hide the error).
  //
  // C4-followups #3: a plain character-by-character reversal flips the ORDER of a pair of mirrored
  // brackets but not which glyph each position draws — so "(דנה)" (open, name, close) reverses to
  // "(", then the name, then ")" in REVERSE character order, i.e. the glyph sequence ")…(", which
  // draws as a close-paren on the left and an open-paren on the right: backwards-looking brackets
  // around a now-correctly-ordered name. A real bidi renderer mirrors paired characters (U+0028
  // "(" draws as ")" and vice versa) precisely to counteract this. jsPDF's own engine does this for
  // an embedded LTR run it re-reverses, but never sees these brackets at all when they sit in an
  // otherwise-RTL string with no embedded LTR run for it to touch — which is exactly this function's
  // job. Map each paired bracket to its mirror once the reversal has already put it in visual order.
  const PDF_BIDI_MIRROR_MAP = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<' };
  // A plain whole-string character reversal is ALL a base-RTL line needs here — see the item 6
  // comment above PDF_RTL_RUN_RE for why an additional manual pass to "restore" an embedded LTR/
  // digit run's reading order is not just unnecessary but actively wrong: jsPDF's own engine
  // already restores that run's reading order on its own once it sees RTL characters in the string,
  // so doing it here too un-reverses it a second time and the run is drawn backwards on the page.
  function pdfBidiReverse(s) {
    return pdfBidiPlan(s).pieces.map((p) => p.text).join('');
  }
  const pdfReverseLogical = (t) => t.split('').reverse().map((c) => PDF_BIDI_MIRROR_MAP[c] || c).join('');

  /* Direction controls inside a line (1.16.1, third review). A kept pair of them wraps a phone number, a time range or "C++" so that it reads
     left to right inside right-to-left text: LRI/LRE ... PDI/PDF, and RLI/RLE inside left-to-right text. The jsPDF engine knows nothing of them, and
     the plain whole-string reversal above turns the wrapped text into "4567 123 54 972+", "12:00 - 10:00" and "++C". So the line is split first:
       - the controls themselves are never drawn (they have no glyph, and an unbalanced one is simply removed);
       - the content of a PAIR is one unit of its own direction. In a base-RTL line a left-to-right unit is drawn on its own, in reading order
         (so jsPDF has nothing of it to reorder), and the units and the text between them change places as whole pieces, the way a real bidi
         renderer places an isolate; the text between them takes the plain reversal above, as before;
       - a base-LTR line needs no reordering of its own (jsPDF reorders a mixed line), so its controls are just removed.
     `pdfBidiPlan` returns the pieces in VISUAL order, left to right, each with the text to hand to jsPDF; a line with nothing to split is ONE piece,
     exactly what pdfBidiReverse always returned. As with the rest of this section, the order is to be checked on glyph positions in a real PDF. */
  const PDF_OPEN = { '\u2066': 'ltr', '\u202A': 'ltr', '\u202D': 'ltr', '\u2067': 'rtl', '\u202B': 'rtl', '\u202E': 'rtl', '\u2068': 'auto' };
  const PDF_CLOSE_ISOLATE = '\u2069'; const PDF_CLOSE_EMBED = '\u202C';
  const PDF_ALL_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;
  const PDF_ISOLATES = /[\u2066-\u2068]/;
  function pdfSplitUnits(s) {
    const tokens = []; let text = ''; const stack = []; let start = -1;
    const flush = () => { if (text) tokens.push({ kind: 'text', text }); text = ''; };
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (PDF_OPEN[c]) {
        if (!stack.length) { start = i; flush(); }
        stack.push(c);
      } else if (c === PDF_CLOSE_ISOLATE || c === PDF_CLOSE_EMBED) {
        const top = stack[stack.length - 1];
        const matches = top && (c === PDF_CLOSE_ISOLATE ? PDF_ISOLATES.test(top) : !PDF_ISOLATES.test(top));
        if (!matches) continue; // an unbalanced or mismatched closer is removed
        stack.pop();
        if (!stack.length) {
          const opener = s[start];
          const content = s.slice(start + 1, i).replace(PDF_ALL_CONTROLS, '');
          if (content) tokens.push({ kind: 'unit', dir: PDF_OPEN[opener], text: content });
        }
      } else if (!stack.length) text += c;
    }
    // An opener that never closed wraps nothing: it is removed and what follows it is plain text.
    if (stack.length) text += s.slice(start + 1).replace(PDF_ALL_CONTROLS, '');
    flush();
    return tokens;
  }
  function pdfBidiPlan(s) {
    s = String(s == null ? '' : s);
    const tokens = pdfSplitUnits(s);
    const plain = tokens.map((t) => t.text).join('');
    const single = (t) => ({ pieces: [{ text: t }] });
    if (!PDF_RTL_RE.test(plain)) return single(plain);
    const topText = tokens.filter((t) => t.kind === 'text').map((t) => t.text).join('');
    if (!pdfBaseIsRtl(topText)) return single(plain);
    const hasUnits = tokens.some((t) => t.kind === 'unit');
    if (!hasUnits) return single(pdfReverseLogical(plain));
    const strongIsLtr = (t) => { for (const c of t) { if (PDF_STRONG_LTR_RE.test(c)) return true; if (PDF_RTL_RE.test(c)) return false; } return true; };
    const pieces = tokens.map((t) => {
      const ltr = t.kind === 'unit' && (t.dir === 'ltr' || (t.dir === 'auto' && strongIsLtr(t.text)));
      if (ltr) return { text: t.text, unit: true };
      return { text: PDF_RTL_RE.test(t.text) ? pdfReverseLogical(t.text) : t.text };
    });
    return { pieces: pieces.reverse() };
  }

  // Runs fn() with the doc's font temporarily switched to the multi-script font when `text` needs
  // it (see pdfNeedsCustomFont) and the font actually loaded, restoring the caller's exact
  // font+style afterward — so a heading's bold Helvetica, say, is never left clobbered for whatever
  // text() call comes next. No-ops when the font isn't needed or isn't loaded.
  function withPdfFont(pdf, text, fn) {
    const str = String(text == null ? '' : text);
    if (!pdf.__pdfMultiFont || !pdfNeedsCustomFont(str)) return fn();
    const prev = pdf.getFont();
    pdf.setFont(PDF_FONT_NAME, 'normal');
    const result = fn();
    pdf.setFont(prev.fontName, prev.fontStyle);
    return result;
  }

  // The one helper every text-drawing call in the PDF path goes through: reverses RTL runs into
  // visual order, and switches to the multi-script font for the call when the text needs it.
  function pdfText(pdf, text, x, y, opts) {
    const str = String(text == null ? '' : text);
    const plan = pdfBidiPlan(str);
    if (plan.pieces.length === 1) {
      const display = plan.pieces[0].text;
      return withPdfFont(pdf, str, () => pdf.text(display, x, y, opts));
    }
    // A base-RTL line with units of its own direction: each piece is drawn where it belongs, left to right, from the line's own width.
    return withPdfFont(pdf, str, () => {
      const widths = plan.pieces.map((p) => pdf.getTextWidth(p.text));
      const total = widths.reduce((a, b) => a + b, 0);
      const align = opts && opts.align;
      let at = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
      const rest = Object.assign({}, opts); delete rest.align;
      plan.pieces.forEach((p, i) => { if (p.text) pdf.text(p.text, at, y, rest); at += widths[i]; });
    });
  }

  // Same idea for splitTextToSize, which measures wrap width with whatever font is currently set —
  // switch to the multi-script font first when the text needs it so line breaks land in the same
  // place they would if the font were set permanently. Bidi reversal is applied per returned line
  // by the caller (via pdfText), not here, since reversing before wrapping would wrap on the wrong
  // (visual, not logical) character boundaries.
  function pdfSplitTextToSize(pdf, text, maxWidth) {
    const str = String(text == null ? '' : text);
    return withPdfFont(pdf, str, () => pdf.splitTextToSize(str, maxWidth));
  }

  // Render note HTML into a jsPDF doc. `cur` = { get y / set y, checkPage } so page-break
  // bookkeeping stays in sync with the caller's cursor. Returns the final y.
  function htmlToPdf(pdf, html, x, width, cur) {
    const body = noteDoc(html);
    const baseSize = 9;
    const checkPage = cur.checkPage;
    function emitBlock(node, indent, bullet) {
      const runs = [];
      inlineRuns(node, {}, runs);
      let line = '';
      let lineStyle = null;
      const startX = x + indent;
      const avail = width - indent;
      const flush = () => {
        if (line === '') return;
        checkPage(6);
        setStyle(lineStyle || {});
        pdfText(pdf, (bullet ? '• ' : '') + line, startX, cur.y);
        cur.y += 4.6;
        line = '';
      };
      const setStyle = (st) => {
        const fs = st.sizeEm ? Math.max(7, Math.round(baseSize * st.sizeEm)) : baseSize;
        pdf.setFontSize(fs);
        pdf.setFont('helvetica', st.bold && st.italic ? 'bolditalic' : st.bold ? 'bold' : st.italic ? 'italic' : 'normal');
      };
      runs.forEach((r) => {
        if (r.br) { flush(); return; }
        if (!r.text) return;
        lineStyle = r.style;
        r.text.split(/(\s+)/).forEach((word) => {
          if (!word) return;
          setStyle(r.style);
          const test = line + word;
          const testWidth = withPdfFont(pdf, test, () => pdf.getTextWidth((bullet ? '• ' : '') + test));
          if (testWidth > avail && line !== '') {
            flush();
            bullet = false;               // wrapped continuation lines are not re-bulleted
            line = word.replace(/^\s+/, '');
          } else {
            line = test;
          }
        });
      });
      flush();
      pdf.setFontSize(baseSize);
      pdf.setFont('helvetica', 'normal');
    }
    body.childNodes.forEach((n) => {
      if (n.nodeType === 3 && n.nodeValue.trim()) { emitBlock(n, 0, false); return; }
      if (n.nodeType !== 1) return;
      if (n.tagName === 'UL' || n.tagName === 'OL') {
        n.querySelectorAll('li').forEach((li) => emitBlock(li, 4, true));
      } else {
        emitBlock(n, 0, false);
      }
    });
    return cur.y;
  }

  /* ---------------- XLSX Export ---------------- */
  function exportXlsx(id) {
    const d = loadProject(id);
    if (!d) { UI.toast('Project not found', 'error'); return; }
    const XLSX = global.XLSX;
    if (!XLSX) { UI.toast('XLSX library not loaded', 'error'); return; }

    const wb = XLSX.utils.book_new();

    // Sheet 1: Project Overview & Metadata
    const summary = [
      ['CORE FACILITY PROJECT REPORT', ''],
      ['', ''],
      ['Project Title', d.p.title],
      ['Project Code', idv(d.p.code)],
      ['Status', d.p.status],
      ['Priority', d.p.priority || 'Medium'],
      ['Principal Investigator', d.p.pi_name || '—'],
      ['PI Email', idv(d.p.pi_email) || '—'],
      ['Funding Source', d.p.funding || '—'],
      ['Grant', grantLabelFor(d.p)],
      ['Modality / Technique', d.p.modality || '—'],
      ['Sample Type', d.p.sample || '—'],
      ['Flags / Risk', d.p.flags || '—'],
      ['Tags', d.p.tags || '—'],
      ['Start Date', d.p.start_date || '—'],
      ['End Date', d.p.end_date || '—'],
      ['Progress %', d.prog.pct + '%'],
      ['Milestones Completed', `${d.prog.done} of ${d.prog.total}`],
      ['Created At', d.p.created_at],
      ['Updated At', d.p.updated_at],
      ['Notes', d.p.notes || '—'],
      ['', ''],
      ['CUSTOM METADATA FIELDS', ''],
    ];

    if (d.kv.length) {
      d.kv.forEach((k) => summary.push([k.key, k.value]));
    } else {
      summary.push(['(No custom fields)', '']);
    }

    const ws1 = XLSX.utils.aoa_to_sheet(summary);
    ws1['!cols'] = [{ wch: 25 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(wb, ws1, 'Overview');

    // Sheet 2: Milestones
    const msRows = [['Milestone Name', 'Status', 'Due Date', 'Assigned Owners', 'Instruments', 'Notes']];
    d.ms.forEach((m) => {
      msRows.push([
        m.name,
        m.status,
        m.due_date || '—',
        m.owners || '—',
        m.instruments || '—',
        m.note || ''
      ]);
    });
    const ws2 = XLSX.utils.aoa_to_sheet(msRows);
    ws2['!cols'] = [{ wch: 30 }, { wch: 15 }, { wch: 15 }, { wch: 25 }, { wch: 25 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, ws2, 'Milestones');

    // Sheet 3: Team
    const teamRows = [['Member Name', 'Role in Project', 'Position / Type', 'Lab / Group / Company', 'Department', 'Email', 'Facility Staff', `Rate/hr (${DB.getConfig('currency', '$')})`]];
    d.ppl.forEach((pe) => {
      teamRows.push([pe.name, pe.role || '—', pe.type || '—', pe.organization || '—', pe.department || '—', idv(pe.email) || '—', pe.is_staff ? 'Yes' : 'No', pe.is_staff ? (pe.rate || 0) : '—']);
    });
    const ws3 = XLSX.utils.aoa_to_sheet(teamRows);
    ws3['!cols'] = [{ wch: 25 }, { wch: 25 }, { wch: 20 }, { wch: 30 }, { wch: 22 }, { wch: 30 }, { wch: 10 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, ws3, 'Team');

    // Sheet 4: Instruments
    // Cost stays a bare number (not fmtMoney) so spreadsheet users can sum/sort the column; the
    // configured currency symbol goes on the header instead, same as Rate/hr above.
    const instRows = [['Instrument Name', 'Kind / Modality', 'Status', `Cost (${DB.getConfig('currency', '$')})`, 'Unit']];
    d.inst.forEach((i) => {
      instRows.push([i.name, i.kind || '—', i.status || '—', i.cost || 0, UI.unitLabel(i.cost_unit || 'time')]);
    });
    const ws4 = XLSX.utils.aoa_to_sheet(instRows);
    ws4['!cols'] = [{ wch: 30 }, { wch: 25 }, { wch: 15 }, { wch: 10 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, ws4, 'Instruments');

    // Sheet 5: Meetings
    // One tier-name lookup built up front rather than a SELECT per booking row (see
    // DB.buildTierLabelMap) — a per-project export is usually small, but there's no reason to pay
    // even that per row when the same one-time query answers every row.
    const tierMap = DB.buildTierLabelMap();
    const mtRows = [['Meeting Title', 'Grant', 'Tier', 'Category', 'Tags', 'Status', 'Date', 'Start', 'End', 'Attendees', 'Notes', 'Action Items', 'Subtotal', 'Before Tax', 'Total Cost', 'Category Disc %', 'Category Discount (before Overhead and Tax)']];
    d.mtgs.forEach((m) => {
      // A cancelled booking stays in the report — it is part of the record — with its status and
      // whether its charge still counts, so a total can be reconciled against the rows.
      const status = m.is_cancelled ? (m.billing_retained ? 'Cancelled (charged)' : 'Cancelled (waived)') : 'Booked';
      const counts = !(m.is_cancelled && !m.billing_retained);
      mtRows.push([m.title, grantLabelFor(m), DB.tierLabel(m.tier_id, tierMap), m.category || '—', m.tags || '—', status, m.date || '—', m.start_time || '—', m.end_time || '—', m.attendees || '—', htmlToPlainText(m.note), m.actions || '', m.subtotal || 0, m.total_before_tax || 0, counts ? (m.total_cost || 0) : 0,
        m.category_discount_pct == null ? '' : round2(m.category_discount_pct), categoryDiscountOf(m)]);
    });
    const ws5 = XLSX.utils.aoa_to_sheet(mtRows);
    ws5['!cols'] = [{ wch: 25 }, { wch: 20 }, { wch: 16 }, { wch: 16 }, { wch: 20 }, { wch: 20 }, { wch: 12 }, { wch: 8 }, { wch: 8 }, { wch: 30 }, { wch: 40 }, { wch: 40 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 22 }];
    XLSX.utils.book_append_sheet(wb, ws5, 'Meetings');

    // Sheet 5b: Service Entries (roadmap 2.3) — standalone billable work outside any booking.
    const seRows = [['Description', 'Staff', 'Instrument', 'Grant', 'Status', 'Date', 'Qty', 'Unit', 'Billed Hours', 'Rate', 'Total Cost']];
    d.entries.forEach((e) => {
      const status = e.is_cancelled ? (e.billing_retained ? 'Cancelled (charged)' : 'Cancelled (waived)') : 'Active';
      const counts = !(e.is_cancelled && !e.billing_retained);
      seRows.push([
        e.description,
        e.person_name ? UI.retiredName(e.person_name, e.person_retired) : '—',
        e.instrument_name ? UI.retiredName(e.instrument_name, e.instrument_retired) : '—',
        grantLabelFor(e), status, e.date || '—', e.qty || 0, e.unit || '—', billedHoursCell(e), e.rate || 0,
        counts ? (e.total_cost || 0) : 0
      ]);
    });
    const ws5b = XLSX.utils.aoa_to_sheet(seRows);
    ws5b['!cols'] = [{ wch: 30 }, { wch: 22 }, { wch: 22 }, { wch: 20 }, { wch: 18 }, { wch: 12 }, { wch: 8 }, { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, ws5b, 'Service Entries');

    // Sheet 6: Files
    const fRows = [['File Name', 'Kind', 'Path / Link', 'Logged At']];
    d.files.forEach((f) => {
      fRows.push([f.name, f.kind, f.path || '—', f.created_at]);
    });
    const ws6 = XLSX.utils.aoa_to_sheet(fRows);
    ws6['!cols'] = [{ wch: 30 }, { wch: 15 }, { wch: 40 }, { wch: 20 }];
    XLSX.utils.book_append_sheet(wb, ws6, 'Files');

    // Sheet 7: Research Outputs (roadmap 3.3) — the funnel's exit stage. The Date column is the
    // EFFECTIVE date (explicit date, else the record-creation day) — the same value the ordering
    // uses — with a * marking the fallback so a backfilled row is distinguishable.
    const outRows = [['Type', 'Title', 'Authors', 'Reference', 'DOI', 'URL', 'Acknowledges Facility', 'Attached File', 'Date (* = logged date, none set)', 'Note']];
    d.outputs.forEach((o) => {
      outRows.push([o.type, o.title, o.authors || '—', o.reference || '—', idv(o.doi) || '—', idv(o.url) || '—', o.acknowledges_facility ? 'Yes' : 'No', o.file_name || '—', o.date ? o.date : (o.eff_date + ' *'), o.note || '']);
    });
    const ws7 = XLSX.utils.aoa_to_sheet(outRows);
    ws7['!cols'] = [{ wch: 16 }, { wch: 40 }, { wch: 24 }, { wch: 40 }, { wch: 20 }, { wch: 30 }, { wch: 18 }, { wch: 24 }, { wch: 30 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, ws7, 'Research Outputs');

    // Final sheet: Notes, in the style of the facility-wide export's Notes sheet (one column of plain explanation),
    // appended LAST so no data sheet above changes its position. Issue #71 review (ruling D-i): the Meetings sheet keeps
    // its figures as priced, and this says how they relate to Project Costs and the Reports screen.
    const projNotes = [
      ['PROJECT REPORT — NOTES'],
      [''],
      ['Cancelled bookings and service entries'],
      ['The Status column marks a cancellation as either "Cancelled (charged)" (the charge was retained) or "Cancelled (waived)" (the charge was dropped). A waived row\'s Total Cost (on the Meetings and Service Entries sheets) is 0, while its other figures (Subtotal and Before Tax on Meetings; Qty, Rate and Billed Hours on Service Entries) are what it was priced at: Total Cost shows what was actually billed, not what it would have cost had it gone ahead.'],
      [''],
      ['Category discount (Meetings sheet, Category Disc % and Category Discount columns)'],
      ['The category discount a booking was priced with (a free consult is 100%); the amount is the value of the line charges given free, before overhead and tax. It covers the booking\'s staff time, and its instruments only where Admin Mode approved that for the booking (otherwise instruments are charged in full). Like Subtotal and Before Tax, these two columns are what the booking was priced at and are NOT zeroed for a "Cancelled (waived)" row, while the "given free" figure on the project\'s Project Costs card and the Reports screen\'s Given Free count a waived row as 0. So to reconcile this column\'s sum with those figures, leave out the rows whose Status is "Cancelled (waived)". A blank Category Disc % means the booking was saved before the category discount existed (it had none).']
    ];
    const wsProjNotes = XLSX.utils.aoa_to_sheet(projNotes);
    wsProjNotes['!cols'] = [{ wch: 100 }];
    XLSX.utils.book_append_sheet(wb, wsProjNotes, 'Notes');

    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    blobDownload(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `${idv(d.p.code)}_${d.p.title.replace(/[^a-z0-9_-]/gi, '_')}.xlsx`);
    UI.toast('Exported XLSX report');
  }

  /* ---------------- DOCX Export ---------------- */
  function exportDocx(id) {
    const d = loadProject(id);
    if (!d) { UI.toast('Project not found', 'error'); return; }
    const docx = global.docx;
    if (!docx) { UI.toast('DOCX library not loaded', 'error'); return; }

    const { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType, BorderStyle } = docx;
    const tierMap = DB.buildTierLabelMap(); // one query instead of one per meeting below

    const children = [
      new Paragraph({ text: d.p.title, heading: HeadingLevel.TITLE }),
      new Paragraph({ text: `Project Code: ${idv(d.p.code)}  •  Core Facility Report`, heading: HeadingLevel.SUBTITLE }),
      new Paragraph({ text: `Status: ${d.p.status}   |   Priority: ${d.p.priority || 'Medium'}   |   Progress: ${d.prog.pct}% (${d.prog.done}/${d.prog.total} milestones)` }),
      new Paragraph({ text: `Principal Investigator: ${d.p.pi_name || '—'}   |   Funding: ${d.p.funding || '—'}   |   Modality: ${d.p.modality || '—'}` }),
      new Paragraph({ text: `Sample: ${d.p.sample || '—'}   |   Timeline: ${UI.fmtDate(d.p.start_date)} → ${UI.fmtDate(d.p.end_date)}` }),
      new Paragraph({ text: `Grant: ${grantLabelFor(d.p)}` }),
    ];

    if (d.p.notes) {
      children.push(new Paragraph({ text: 'Project Notes', heading: HeadingLevel.HEADING_2 }));
      children.push(new Paragraph({ text: d.p.notes }));
    }

    if (d.kv.length) {
      children.push(new Paragraph({ text: 'Custom Metadata', heading: HeadingLevel.HEADING_2 }));
      d.kv.forEach((k) => {
        children.push(new Paragraph({ text: `• ${k.key}: ${k.value}` }));
      });
    }

    // Milestones
    children.push(new Paragraph({ text: 'Milestones & Deliverables', heading: HeadingLevel.HEADING_2 }));
    if (d.ms.length) {
      d.ms.forEach((m) => {
        children.push(new Paragraph({
          children: [
            new TextRun({ text: `[${m.status.toUpperCase()}] `, bold: true }),
            new TextRun({ text: `${m.name} `, bold: true }),
            new TextRun({ text: `(Due: ${UI.fmtDate(m.due_date)}) ` }),
            new TextRun({ text: m.owners ? `Owners: ${m.owners} ` : '', italics: true }),
            new TextRun({ text: m.instruments ? `Instruments: ${m.instruments} ` : '', italics: true }),
            new TextRun({ text: m.note ? `— ${m.note}` : '' }),
          ]
        }));
      });
    } else {
      children.push(new Paragraph({ text: 'No milestones recorded.' }));
    }

    // Team
    children.push(new Paragraph({ text: 'Team & Collaborators', heading: HeadingLevel.HEADING_2 }));
    if (d.ppl.length) {
      d.ppl.forEach((pe) => {
        const orgStr = [pe.organization, pe.department].filter(Boolean).join(' • ');
        children.push(new Paragraph({ text: `• ${pe.name} (${pe.type}${orgStr ? ' • ' + orgStr : ''}) ${pe.role ? '— Role: ' + pe.role : ''} ${idv(pe.email) ? '<' + idv(pe.email) + '>' : ''}${pe.is_staff ? ' — Facility Staff, ' + (pe.rate || 0) + '/hr' : ''}` }));
      });
    } else {
      children.push(new Paragraph({ text: 'No team members assigned.' }));
    }

    // Instruments
    children.push(new Paragraph({ text: 'Assigned Instruments', heading: HeadingLevel.HEADING_2 }));
    if (d.inst.length) {
      d.inst.forEach((i) => {
        children.push(new Paragraph({ text: `• ${i.name} (${i.kind || 'Facility Instrument'}) — Status: ${i.status} — Cost: ${UI.fmtMoney(i.cost || 0)} ${UI.unitLabel(i.cost_unit || 'time')}` }));
      });
    } else {
      children.push(new Paragraph({ text: 'No instruments assigned.' }));
    }

    // Meetings
    children.push(new Paragraph({ text: 'Meetings & Discussions', heading: HeadingLevel.HEADING_2 }));
    if (d.mtgs.length) {
      d.mtgs.forEach((m) => {
        const timeStr = m.start_time ? ` ${m.start_time}${m.end_time ? '–' + m.end_time : ''}` : '';
        const catStr = m.category ? ` [${m.category}]` : '';
        children.push(new Paragraph({ text: `${UI.fmtDate(m.date)}${timeStr}: ${m.title}${catStr}${bookingStatusSuffix(m)}`, heading: HeadingLevel.HEADING_3 }));
        if (m.grant_id) children.push(new Paragraph({ text: `Grant: ${grantLabelFor(m)}`, italics: true }));
        if (m.attendees) children.push(new Paragraph({ text: `Attendees: ${m.attendees}`, italics: true }));
        if (m.tags) children.push(new Paragraph({ text: 'Tags: ' + m.tags, italics: true }));
        if (m.note) htmlToDocxParagraphs(m.note, docx).forEach((p) => children.push(p));
        if (m.actions) children.push(new Paragraph({ text: `Actions: ${m.actions}`, bold: true }));
        if (m.total_cost || categoryDiscountOf(m)) {
          if (m.tier_id) children.push(new Paragraph({ text: `Tier: ${DB.tierLabel(m.tier_id, tierMap)}`, italics: true }));
          children.push(new Paragraph({ text: costLine(m), bold: true }));
        }
      });
    } else {
      children.push(new Paragraph({ text: 'No meetings logged.' }));
    }

    // Service Entries (roadmap 2.3)
    children.push(new Paragraph({ text: 'Service Entries', heading: HeadingLevel.HEADING_2 }));
    if (d.entries.length) {
      d.entries.forEach((e) => {
        children.push(new Paragraph({ text: `${UI.fmtDate(e.date)}: ${e.description}${bookingStatusSuffix(e)}`, heading: HeadingLevel.HEADING_3 }));
        if (e.person_name) children.push(new Paragraph({ text: `Staff: ${UI.retiredName(e.person_name, e.person_retired)}`, italics: true }));
        if (e.instrument_name) children.push(new Paragraph({ text: `Instrument: ${UI.retiredName(e.instrument_name, e.instrument_retired)}`, italics: true }));
        if (e.grant_id) children.push(new Paragraph({ text: `Grant: ${grantLabelFor(e)}`, italics: true }));
        children.push(new Paragraph({ text: `Qty: ${e.qty || 0} ${e.unit || ''}${hoursSuffix(e)}   |   Rate: ${UI.fmtMoney(e.rate || 0)}   |   Total: ${UI.fmtMoney(moneyCounts(e) ? (e.total_cost || 0) : 0)}`, bold: true }));
      });
    } else {
      children.push(new Paragraph({ text: 'No service entries recorded.' }));
    }

    // Research Outputs (roadmap 3.3)
    children.push(new Paragraph({ text: 'Research Outputs', heading: HeadingLevel.HEADING_2 }));
    if (d.outputs.length) {
      d.outputs.forEach((o) => {
        children.push(new Paragraph({
          children: [
            new TextRun({ text: `[${o.type.toUpperCase()}] `, bold: true }),
            new TextRun({ text: `${o.title} `, bold: true }),
            new TextRun({ text: o.date ? `(${UI.fmtDate(o.date)}) `
              : (o.eff_date ? `(${UI.fmtDate(o.eff_date)}, logged) ` : '') }),
            new TextRun({ text: o.reference ? `${o.reference} ` : '', italics: true }),
            new TextRun({ text: o.note ? `— ${o.note}` : '' }),
            new TextRun({ text: o.authors ? `  Authors: ${o.authors}` : '', italics: true, break: 1 }),
            new TextRun({ text: idv(o.doi) ? `  DOI: ${idv(o.doi)}` : '', italics: true }),
            new TextRun({ text: idv(o.url) ? `  URL: ${idv(o.url)}` : '', italics: true }),
            new TextRun({ text: `  Acknowledges facility: ${o.acknowledges_facility ? 'Yes' : 'No'}`, italics: true }),
            new TextRun({ text: o.file_name ? `  File: ${o.file_name}` : '', italics: true }),
          ]
        }));
      });
    } else {
      children.push(new Paragraph({ text: 'No research outputs recorded.' }));
    }

    const doc = new Document({
      sections: [{
        properties: {},
        children: children
      }]
    });

    Packer.toBlob(doc).then((blob) => {
      blobDownload(blob, `${idv(d.p.code)}_${d.p.title.replace(/[^a-z0-9_-]/gi, '_')}.docx`);
      UI.toast('Exported DOCX report');
    });
  }

  /* ---------------- Multi-Page PDF Export ---------------- */
  // The font is fetched lazily (only when a PDF is actually exported), so building the document
  // waits on that one async step; nothing else here needs to be async, and the dispatcher in
  // app.js does not await this call (fire-and-forget, same as every other export action).
  function exportPdf(id) {
    const d = loadProject(id);
    if (!d) { UI.toast('Project not found', 'error'); return; }
    const jsPDF = (global.jspdf && global.jspdf.jsPDF) || global.jsPDF;
    if (!jsPDF) { UI.toast('jsPDF library not loaded', 'error'); return; }

    const pdf = new jsPDF({ unit: 'mm', format: 'a4' });
    return preparePdfFont(pdf).then(() => buildPdfBody(pdf, d));
  }

  function buildPdfBody(pdf, d) {
    const tierMap = DB.buildTierLabelMap(); // one query instead of one per meeting below
    const pageHeight = 280;
    const margin = 14;
    let y = 20;

    function checkPage(need = 10) {
      if (y + need > pageHeight) {
        pdf.addPage();
        y = 20;
        // Header on extra pages
        pdf.setFontSize(8);
        pdf.setTextColor(140, 150, 165);
        pdfText(pdf, `Core Facility Tracker • ${idv(d.p.code)} • ${d.p.title}`, margin, 10);
        pdf.line(margin, 12, 210 - margin, 12);
        pdf.setTextColor(20, 20, 20);
      }
    }

    function addHeading(text) {
      checkPage(14);
      y += 4;
      pdf.setFontSize(12);
      pdf.setFont('helvetica', 'bold');
      pdf.setTextColor(79, 70, 229); // Primary indigo
      pdfText(pdf, text, margin, y);
      y += 2;
      pdf.setDrawColor(226, 232, 240);
      pdf.line(margin, y, 210 - margin, y);
      y += 6;
      pdf.setFont('helvetica', 'normal');
      pdf.setTextColor(20, 20, 20);
    }

    // Title
    pdf.setFontSize(18);
    pdf.setFont('helvetica', 'bold');
    pdfText(pdf, d.p.title, margin, y);
    y += 7;

    pdf.setFontSize(10);
    pdf.setFont('helvetica', 'normal');
    pdf.setTextColor(100, 116, 139);
    pdfText(pdf, `Core Facility Project Report • Code: ${idv(d.p.code)} • Created: ${UI.fmtDate(d.p.created_at)}`, margin, y);
    y += 8;

    // Summary Box
    pdf.setFillColor(248, 250, 252);
    pdf.setDrawColor(226, 232, 240);
    pdf.roundedRect(margin, y, 210 - (margin * 2), 32, 2, 2, 'FD');
    y += 6;
    pdf.setFontSize(9);
    pdf.setTextColor(20, 20, 20);
    pdfText(pdf, `Status: ${d.p.status}   |   Priority: ${d.p.priority || 'Medium'}   |   Progress: ${d.prog.pct}% (${d.prog.done}/${d.prog.total} milestones done)`, margin + 4, y);
    y += 6;
    pdfText(pdf, `Principal Investigator: ${d.p.pi_name || '—'}   |   Funding: ${d.p.funding || '—'}   |   Modality: ${d.p.modality || '—'}`, margin + 4, y);
    y += 6;
    // R6: '→' (U+2192) is outside WinAnsi, the only encoding jsPDF's built-in Helvetica supports —
    // it silently renders as a blank/garbled glyph, unlike the DOCX path just above (a real
    // Word/LibreOffice font renders it fine, so that one keeps the arrow). ASCII "to" instead.
    pdfText(pdf, `Sample: ${d.p.sample || '—'}   |   Timeline: ${UI.fmtDate(d.p.start_date)} to ${UI.fmtDate(d.p.end_date)}`, margin + 4, y);
    y += 6;
    pdfText(pdf, `Grant: ${grantLabelFor(d.p)}`, margin + 4, y);
    y += 12;

    if (d.p.notes) {
      addHeading('Project Notes');
      pdf.setFontSize(9);
      const splitNotes = pdfSplitTextToSize(pdf, d.p.notes, 210 - (margin * 2));
      for (const line of splitNotes) {
        checkPage(5);
        pdfText(pdf, line, margin, y);
        y += 5;
      }
    }

    // Milestones
    addHeading('Milestones & Deliverables');
    if (d.ms.length) {
      pdf.setFontSize(9);
      d.ms.forEach((m) => {
        checkPage(12);
        // Derive from the shared UI.msStatusLabel map (not a hand-rolled ternary) so a
        // facility-added status shows its own label here instead of silently reading "PENDING".
        // R6: '✓' (U+2713) is also outside WinAnsi and unrenderable here (see the '→' fix above)
        // — dropped rather than replaced with an ASCII stand-in, since UI.msStatusLabel already
        // spells out "DONE" right after it, so the checkmark was pure decoration, not information.
        const statusPrefix = `[${UI.msStatusLabel(m.status).toUpperCase()}]`;
        pdf.setFont('helvetica', 'bold');
        pdfText(pdf, `${statusPrefix} ${m.name}`, margin, y);
        pdf.setFont('helvetica', 'normal');
        pdfText(pdf, `Due: ${UI.fmtDate(m.due_date)}`, 160, y);
        y += 5;
        if (m.owners || m.instruments || m.note) {
          const detail = [
            m.owners ? `Owners: ${m.owners}` : '',
            m.instruments ? `Instruments: ${m.instruments}` : '',
            m.note ? `Note: ${m.note}` : ''
          ].filter(Boolean).join(' • ');
          pdf.setFontSize(8);
          pdf.setTextColor(100, 116, 139);
          pdfText(pdf, detail, margin + 4, y);
          pdf.setTextColor(20, 20, 20);
          pdf.setFontSize(9);
          y += 5;
        }
      });
    } else {
      pdf.setFontSize(9);
      pdfText(pdf, 'No milestones recorded.', margin, y);
      y += 6;
    }

    // Team
    addHeading('Team & Collaborators');
    if (d.ppl.length) {
      pdf.setFontSize(9);
      d.ppl.forEach((pe) => {
        checkPage(6);
        const orgStr = [pe.organization, pe.department].filter(Boolean).join(' • ');
        pdfText(pdf, `• ${pe.name} (${pe.type}${orgStr ? ' • ' + orgStr : ''}) ${pe.role ? '— Role: ' + pe.role : ''} ${idv(pe.email) ? '<' + idv(pe.email) + '>' : ''}${pe.is_staff ? ' — Facility Staff, ' + (pe.rate || 0) + '/hr' : ''}`, margin, y);
        y += 5;
      });
    } else {
      pdf.setFontSize(9);
      pdfText(pdf, 'No team members assigned.', margin, y);
      y += 6;
    }

    // Instruments
    addHeading('Assigned Instruments');
    if (d.inst.length) {
      pdf.setFontSize(9);
      d.inst.forEach((i) => {
        checkPage(6);
        pdfText(pdf, `• ${i.name} (${i.kind || 'Facility Instrument'}) — Status: ${i.status} — Cost: ${UI.fmtMoney(i.cost || 0)} ${UI.unitLabel(i.cost_unit || 'time')}`, margin, y);
        y += 5;
      });
    } else {
      pdf.setFontSize(9);
      pdfText(pdf, 'No instruments assigned.', margin, y);
      y += 6;
    }

    // Meetings
    if (d.mtgs.length) {
      addHeading('Meetings & Notes');
      pdf.setFontSize(9);
      d.mtgs.forEach((m) => {
        checkPage(14);
        pdf.setFont('helvetica', 'bold');
        const timeStr = m.start_time ? ` ${m.start_time}${m.end_time ? '–' + m.end_time : ''}` : '';
        const catStr = m.category ? ` [${m.category}]` : '';
        pdfText(pdf, `${UI.fmtDate(m.date)}${timeStr}: ${m.title}${catStr}${bookingStatusSuffix(m)}`, margin, y);
        pdf.setFont('helvetica', 'normal');
        y += 5;
        if (m.grant_id) {
          pdf.setFontSize(8);
          pdf.setTextColor(100, 116, 139);
          pdfText(pdf, `Grant: ${grantLabelFor(m)}`, margin + 4, y);
          pdf.setTextColor(20, 20, 20);
          pdf.setFontSize(9);
          y += 4;
        }
        if (m.attendees) {
          pdf.setFontSize(8);
          pdf.setTextColor(100, 116, 139);
          pdfText(pdf, `Attendees: ${m.attendees}`, margin + 4, y);
          pdf.setTextColor(20, 20, 20);
          pdf.setFontSize(9);
          y += 4;
        }
        if (m.tags) {
          pdf.setFontSize(8);
          pdf.setTextColor(100, 116, 139);
          pdfText(pdf, `Tags: ${m.tags}`, margin + 4, y);
          pdf.setTextColor(20, 20, 20);
          pdf.setFontSize(9);
          y += 4;
        }
        if (m.note) {
          htmlToPdf(pdf, m.note, margin + 4, 210 - margin * 2 - 4, {
            get y() { return y; }, set y(v) { y = v; }, checkPage
          });
          pdf.setFontSize(9);
        }
        if (m.actions) {
          checkPage(6);
          pdf.setFont('helvetica', 'bold');
          pdfText(pdf, `Actions: ${m.actions}`, margin + 4, y);
          pdf.setFont('helvetica', 'normal');
          y += 5;
        }
        if (m.total_cost || categoryDiscountOf(m)) {
          if (m.tier_id) {
            checkPage(5);
            pdf.setFontSize(8);
            pdf.setTextColor(100, 116, 139);
            pdfText(pdf, `Tier: ${DB.tierLabel(m.tier_id, tierMap)}`, margin + 4, y);
            pdf.setTextColor(20, 20, 20);
            pdf.setFontSize(9);
            y += 4;
          }
          checkPage(6);
          pdf.setFont('helvetica', 'bold');
          pdfText(pdf, costLine(m), margin + 4, y);
          pdf.setFont('helvetica', 'normal');
          y += 5;
        }
        y += 2;
      });
    }

    // Service Entries (roadmap 2.3)
    if (d.entries.length) {
      addHeading('Service Entries');
      pdf.setFontSize(9);
      d.entries.forEach((e) => {
        checkPage(14);
        pdf.setFont('helvetica', 'bold');
        pdfText(pdf, `${UI.fmtDate(e.date)}: ${e.description}${bookingStatusSuffix(e)}`, margin, y);
        pdf.setFont('helvetica', 'normal');
        y += 5;
        const bits = [];
        if (e.person_name) bits.push(`Staff: ${UI.retiredName(e.person_name, e.person_retired)}`);
        if (e.instrument_name) bits.push(`Instrument: ${UI.retiredName(e.instrument_name, e.instrument_retired)}`);
        if (e.grant_id) bits.push(`Grant: ${grantLabelFor(e)}`);
        if (bits.length) {
          pdf.setFontSize(8);
          pdf.setTextColor(100, 116, 139);
          pdfText(pdf, bits.join('   |   '), margin + 4, y);
          pdf.setTextColor(20, 20, 20);
          pdf.setFontSize(9);
          y += 4;
        }
        checkPage(6);
        pdf.setFont('helvetica', 'bold');
        pdfText(pdf, `Qty: ${e.qty || 0} ${e.unit || ''}${hoursSuffix(e)}   |   Rate: ${UI.fmtMoney(e.rate || 0)}   |   Total: ${UI.fmtMoney(moneyCounts(e) ? (e.total_cost || 0) : 0)}`, margin + 4, y);
        pdf.setFont('helvetica', 'normal');
        y += 5;
        y += 2;
      });
    }

    // Research Outputs (roadmap 3.3)
    if (d.outputs.length) {
      addHeading('Research Outputs');
      pdf.setFontSize(9);
      d.outputs.forEach((o) => {
        checkPage(12);
        pdf.setFont('helvetica', 'bold');
        // Matches the XLSX sheets' effective-date convention; spelled out as
        // ', logged' because prose has no header legend to carry a '*'.
        const when = o.date ? ' (' + UI.fmtDate(o.date) + ')'
          : (o.eff_date ? ' (' + UI.fmtDate(o.eff_date) + ', logged)' : '');
        pdfText(pdf, `[${o.type.toUpperCase()}] ${o.title}${when}`, margin, y);
        pdf.setFont('helvetica', 'normal');
        y += 5;
        if (o.reference || o.note) {
          const detail = [o.reference, o.note].filter(Boolean).join(' — ');
          pdf.setFontSize(8);
          pdf.setTextColor(100, 116, 139);
          pdfText(pdf, detail, margin + 4, y);
          pdf.setTextColor(20, 20, 20);
          pdf.setFontSize(9);
          y += 5;
        }
        const obits = [];
        if (o.authors) obits.push(`Authors: ${o.authors}`);
        if (idv(o.doi)) obits.push(`DOI: ${idv(o.doi)}`);
        if (idv(o.url)) obits.push(`URL: ${idv(o.url)}`);
        obits.push(`Acknowledges facility: ${o.acknowledges_facility ? 'Yes' : 'No'}`);
        if (o.file_name) obits.push(`File: ${o.file_name}`);
        // A long author list, DOI/URL or filename must wrap inside the A4 text width (the same
        // pdfSplitTextToSize the Project Notes block uses), one page check per resulting line.
        pdf.setFontSize(8);
        pdf.setTextColor(100, 116, 139);
        for (const line of pdfSplitTextToSize(pdf, obits.join('   |   '), 210 - (margin * 2) - 4)) {
          checkPage(5);
          pdfText(pdf, line, margin + 4, y);
          y += 4;
        }
        pdf.setTextColor(20, 20, 20);
        pdf.setFontSize(9);
        y += 1;
      });
    }

    // Custom Metadata
    if (d.kv.length) {
      addHeading('Custom Metadata Fields');
      pdf.setFontSize(9);
      d.kv.forEach((k) => {
        checkPage(6);
        pdfText(pdf, `• ${k.key}: ${k.value}`, margin, y);
        y += 5;
      });
    }

    // Add page numbers
    const totalPages = pdf.internal.getNumberOfPages();
    for (let i = 1; i <= totalPages; i++) {
      pdf.setPage(i);
      pdf.setFontSize(8);
      pdf.setTextColor(140, 150, 165);
      pdfText(pdf, `Page ${i} of ${totalPages}`, 210 / 2, 290, { align: 'center' });
    }

    pdf.save(`${idv(d.p.code)}_${d.p.title.replace(/[^a-z0-9_-]/gi, '_')}.pdf`);
    UI.toast('Exported formatted PDF report');
  }

  /* ---------------- Facility-wide XLSX Export (all projects) ----------------
     buildAllXlsxBlob() does the actual workbook construction and returns the Blob; exportAllXlsx()
     is the user-initiated entry point (build + prompt-download). The silent periodic auto-backup
     (app.js's performBackupDownload) calls buildAllXlsxBlob() directly so it never fires an
     unprompted browser download. */
  function buildAllXlsxBlob() {
    const XLSX = global.XLSX;
    if (!XLSX) return null;

    const projects = DB.rows(`
      SELECT p.*, pe.name as pi_name, pe.email as pi_email,
             g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired
      FROM projects p
      LEFT JOIN people pe ON pe.id = p.pi_id
      LEFT JOIN grants g ON g.id = p.grant_id
      ORDER BY p.updated_at DESC`);

    if (!projects.length) return null;

    const wb = XLSX.utils.book_new();

    // Sheet 1: Projects overview (one row per project)
    const projRows = [[
      'Code', 'Title', 'Status', 'Priority', 'PI', 'PI Email', 'Funding', 'Grant', 'Modality',
      'Sample', 'Flags', 'Tags', 'Start Date', 'End Date', 'Progress %', 'Milestones', 'Created', 'Updated'
    ]];
    projects.forEach((p) => {
      const prog = DB.projectProgress(p.id);
      projRows.push([
        idv(p.code), p.title, p.status, p.priority || 'Medium', p.pi_name || '—', idv(p.pi_email) || '—',
        p.funding || '—', grantLabelFor(p), p.modality || '—', p.sample || '—', p.flags || '—', p.tags || '—',
        p.start_date || '—', p.end_date || '—', prog.pct + '%', `${prog.done} of ${prog.total}`,
        p.created_at, p.updated_at
      ]);
    });
    const wsP = XLSX.utils.aoa_to_sheet(projRows);
    wsP['!cols'] = [{ wch: 14 }, { wch: 40 }, { wch: 12 }, { wch: 10 }, { wch: 22 }, { wch: 26 }, { wch: 14 }, { wch: 20 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 24 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 14 }, { wch: 20 }, { wch: 20 }];
    XLSX.utils.book_append_sheet(wb, wsP, 'Projects');

    // Sheet 2: All milestones (across every project)
    const msRows = [['Project Code', 'Project', 'Milestone', 'Status', 'Due Date', 'Owners', 'Instruments', 'Notes']];
    DB.rows(`
      SELECT m.*, p.code as project_code, p.title as project_title,
             (SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM milestone_owners mo JOIN people pe ON pe.id = mo.person_id WHERE mo.milestone_id = m.id) as owners,
             (SELECT GROUP_CONCAT(i.name || CASE WHEN i.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM milestone_instruments mi JOIN instruments i ON i.id = mi.instrument_id WHERE mi.milestone_id = m.id) as instruments
      FROM milestones m JOIN projects p ON p.id = m.project_id
      ORDER BY p.code ASC, m.due_date IS NULL, m.due_date ASC, m.id ASC`).forEach((m) => {
      msRows.push([idv(m.project_code), m.project_title, m.name, m.status, m.due_date || '—', m.owners || '—', m.instruments || '—', m.note || '']);
    });
    const wsM = XLSX.utils.aoa_to_sheet(msRows);
    wsM['!cols'] = [{ wch: 14 }, { wch: 30 }, { wch: 30 }, { wch: 14 }, { wch: 14 }, { wch: 24 }, { wch: 24 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, wsM, 'Milestones');

    // Sheet 3: People
    // The five identifiers (email, mobile, work ID, ORCID iD, other ID) are what tell two people with
    // the same name apart, so the full registry carries all of them. (A project report's team list
    // keeps its one contact column, the email: it is made to be shared, and a work ID is internal.)
    const peopleRows = [['Name', 'Status', 'Type', 'Lab / Group / Company', 'Department', 'Email', 'Mobile', 'Work ID', 'ORCID iD', 'Other ID', 'Notes', 'Facility Staff', `Rate/hr (${DB.getConfig('currency', '$')})`]];
    DB.rows('SELECT name, type, organization, department, email, mobile, work_id, orcid, other_id, note, is_staff, rate, is_retired FROM people ORDER BY is_retired, name').forEach((pe) => {
      peopleRows.push([pe.name, pe.is_retired ? 'Retired' : 'Active', pe.type || '—', pe.organization || '—', pe.department || '—', idv(pe.email) || '—', idv(pe.mobile) || '—', idv(pe.work_id) || '—', idv(pe.orcid) || '—', idv(pe.other_id) || '—', pe.note || '', pe.is_staff ? 'Yes' : 'No', pe.is_staff ? (pe.rate || 0) : '—']);
    });
    const wsPe = XLSX.utils.aoa_to_sheet(peopleRows);
    wsPe['!cols'] = [{ wch: 25 }, { wch: 10 }, { wch: 14 }, { wch: 30 }, { wch: 22 }, { wch: 30 }, { wch: 16 }, { wch: 16 }, { wch: 22 }, { wch: 16 }, { wch: 40 }, { wch: 10 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, wsPe, 'People');

    // Sheet 4: Instruments
    // Cost stays a bare number (not fmtMoney) so spreadsheet users can sum/sort the column; the
    // configured currency symbol goes on the header instead, same as Rate/hr above.
    const instRows = [['Name', 'In Service', 'Kind / Modality', 'Status', 'Location', 'Notes', 'Supervisor(s)', `Cost (${DB.getConfig('currency', '$')})`, 'Unit']];
    DB.rows(`
      SELECT i.name, i.kind, i.status, i.location, i.note, i.cost, i.cost_unit, i.is_retired,
             (SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ')
                FROM instrument_staff ist JOIN people pe ON pe.id = ist.person_id
                WHERE ist.instrument_id = i.id) as supervisors
      FROM instruments i ORDER BY i.is_retired, i.name`).forEach((i) => {
      instRows.push([i.name, i.is_retired ? 'Retired' : 'Active', i.kind || '—', i.status || '—', i.location || '—', i.note || '', i.supervisors || '—', i.cost || 0, UI.unitLabel(i.cost_unit || 'time')]);
    });
    const wsI = XLSX.utils.aoa_to_sheet(instRows);
    wsI['!cols'] = [{ wch: 30 }, { wch: 11 }, { wch: 22 }, { wch: 14 }, { wch: 18 }, { wch: 40 }, { wch: 24 }, { wch: 10 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, wsI, 'Instruments');

    // Sheet 5: All meetings/bookings (project-less "facility-wide" bookings included)
    const mtRows = [['Project Code', 'Project', 'Meeting', 'Grant', 'Category', 'Tags', 'Status', 'Date', 'Start', 'End', 'Attendees', 'Link', 'Notes', 'Action Items']];
    DB.rows(`
      SELECT mt.*, p.code as project_code, p.title as project_title,
             g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired
      FROM meetings mt
      LEFT JOIN projects p ON p.id = mt.project_id
      LEFT JOIN grants g ON g.id = mt.grant_id
      ORDER BY mt.date DESC, mt.id DESC`).forEach((m) => {
      mtRows.push([idv(m.project_code) || '—', m.project_title || 'Facility-wide', m.title, grantLabelFor(m), m.category || '—', m.tags || '—',
        m.is_cancelled ? (m.billing_retained ? 'Cancelled (charged)' : 'Cancelled (waived)') : 'Booked',
        m.date || '—', m.start_time || '—', m.end_time || '—', m.attendees || '—', m.link || '—', htmlToPlainText(m.note), m.actions || '']);
    });
    const wsMt = XLSX.utils.aoa_to_sheet(mtRows);
    wsMt['!cols'] = [{ wch: 14 }, { wch: 30 }, { wch: 26 }, { wch: 20 }, { wch: 16 }, { wch: 20 }, { wch: 14 }, { wch: 8 }, { wch: 8 }, { wch: 30 }, { wch: 30 }, { wch: 40 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, wsMt, 'Meetings'); // !cols is intentionally shorter than the header row — SheetJS just applies its default width past the end

    // Sheet 6: Bookings & Costs — the invoice-oriented view: what was booked, who worked it,
    // and the stored cost snapshot for each booking (discount → overhead → tax, as computed by
    // computeBookingBOM in app.js at the time the booking was saved).
    //
    // R7: this sheet used to have no way to check the Subtotal -> Before Tax -> Total Cost
    // arithmetic for a given row — the two percentages that bridge those columns weren't exported
    // anywhere. Adding "Overhead %" and "Effective Tax %" closes that without touching the meaning
    // of any existing column (Subtotal/Before Tax/Total Cost are exactly what they always were):
    //   - Overhead % is the tier percent SNAPSHOTTED onto the booking at save time
    //     (meetings.tier_overhead_pct) — the actual number applied, not today's tier setting. It
    //     reads blank for a booking priced via the legacy Internal+External fallback (no tier
    //     assigned), because that resolved percent was never itself snapshotted onto the row — see
    //     resolveOverheadForOrg in db.js — so it cannot be reconstructed after the fact; this gap is
    //     disclosed via the Notes-equivalent comment inline below rather than guessed at.
    //   - Effective Tax % is DERIVED from the two already-stored totals (total_cost / before_tax),
    //     not read from today's Settings tax rate — so it stays correct even if the facility's tax
    //     rate has since changed. It reads blank when Before Tax is 0 (nothing to divide by) or the
    //     booking's charge was waived (counts=false below) — a waived Total Cost is deliberately 0
    //     by policy, not a tax outcome, so a percentage there would be meaningless.
    // R8/verifier gap: on a waived-cancelled row, Subtotal/Before Tax are the unchanged
    // priced-at-booking-time snapshot (same rule the per-project Meetings sheet's Subtotal/Before
    // Tax columns already follow — see the R4 test) while the final money column zeroes to what
    // the facility actually bills. Left labelled "Total Cost" that reads as a broken row (146.67 →
    // 164.12 → 0, tax blank); naming it "Charged Total" instead — no different value, no
    // Subtotal/Before Tax change — makes plain that this column, unlike the two before it, answers
    // "what got billed", so a 0 next to an untouched Subtotal is expected, not an arithmetic gap.
    const bcRows = [['Project Code', 'Project', 'Booking', 'Tags', 'Grant', 'Tier', 'Status', 'Date', 'Start', 'End', 'Instruments', 'Facility Staff', 'Subtotal', 'Group Disc %', 'Manual Disc %', 'Category Disc %', 'Category Discount', 'Overhead %', 'Before Tax', 'Effective Tax %', 'Charged Total']];
    // One tier-name lookup for the whole sheet (see DB.buildTierLabelMap) instead of a SELECT per
    // booking row — this sheet is every booking the facility has ever logged, so at scale that was
    // the single largest source of repeated queries in this export.
    const bcTierMap = DB.buildTierLabelMap();
    DB.rows(`
      SELECT mt.*, p.code as project_code, p.title as project_title,
             g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired,
             (SELECT GROUP_CONCAT(i.name || CASE WHEN i.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM meeting_instruments mi JOIN instruments i ON i.id = mi.instrument_id WHERE mi.meeting_id = mt.id) as instruments,
             (SELECT GROUP_CONCAT(pe.name || CASE WHEN pe.is_retired THEN ' (Retired)' ELSE '' END, ', ') FROM meeting_staff ms JOIN people pe ON pe.id = ms.person_id WHERE ms.meeting_id = mt.id) as staff
      FROM meetings mt
      LEFT JOIN projects p ON p.id = mt.project_id
      LEFT JOIN grants g ON g.id = mt.grant_id
      ORDER BY mt.date DESC, mt.id DESC`).forEach((m) => {
      // A waived cancellation contributes 0 to the Charged Total column so the column sums to what
      // the facility actually bills; the Status column says why.
      const counts = !(m.is_cancelled && !m.billing_retained);
      const beforeTax = m.total_before_tax || 0;
      const overheadPct = m.tier_overhead_pct == null ? '' : round2(m.tier_overhead_pct);
      const effectiveTaxPct = (counts && beforeTax > 0) ? round2((((m.total_cost || 0) / beforeTax) - 1) * 100) : '';
      bcRows.push([
        idv(m.project_code) || '—', m.project_title || 'Facility-wide', m.title, m.tags || '—', grantLabelFor(m), DB.tierLabel(m.tier_id, bcTierMap),
        m.is_cancelled ? (m.billing_retained ? 'Cancelled (charged)' : 'Cancelled (waived)') : 'Booked',
        m.date || '—', m.start_time || '—', m.end_time || '—',
        m.instruments || '—', m.staff || '—', m.subtotal || 0, m.group_discount_pct || 0, m.discount_pct || 0,
        // Issue #71: the category discount the booking was saved with (blank % for a booking saved
        // before it existed) and its amount, the value of facility time given free.
        m.category_discount_pct == null ? '' : round2(m.category_discount_pct), categoryDiscountOf(m),
        overheadPct, beforeTax, effectiveTaxPct, counts ? (m.total_cost || 0) : 0
      ]);
    });
    const wsBc = XLSX.utils.aoa_to_sheet(bcRows);
    wsBc['!cols'] = [{ wch: 14 }, { wch: 30 }, { wch: 26 }, { wch: 20 }, { wch: 20 }, { wch: 16 }, { wch: 20 }, { wch: 14 }, { wch: 8 }, { wch: 8 }, { wch: 30 }, { wch: 30 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, wsBc, 'Bookings & Costs');

    // Sheet 7: Service Entries (roadmap 2.3) — standalone billable work outside any booking,
    // across every project plus facility-wide (project-less) entries, same shape as the Meetings
    // sheet above.
    const seRows = [['Project Code', 'Project', 'Description', 'Staff', 'Instrument', 'Grant', 'Status', 'Date', 'Qty', 'Unit', 'Billed Hours', 'Rate', 'Total Cost']];
    DB.rows(`
      SELECT se.*, p.code as project_code, p.title as project_title,
             pe.name as person_name, pe.is_retired as person_retired,
             i.name as instrument_name, i.is_retired as instrument_retired,
             g.name as grant_name, g.number as grant_number, g.is_retired as grant_is_retired
      FROM service_entries se
      LEFT JOIN projects p ON p.id = se.project_id
      LEFT JOIN people pe ON pe.id = se.person_id
      LEFT JOIN instruments i ON i.id = se.instrument_id
      LEFT JOIN grants g ON g.id = se.grant_id
      ORDER BY se.date DESC, se.id DESC`).forEach((e) => {
      const counts = !(e.is_cancelled && !e.billing_retained);
      seRows.push([
        idv(e.project_code) || '—', e.project_title || 'Facility-wide', e.description,
        e.person_name ? UI.retiredName(e.person_name, e.person_retired) : '—',
        e.instrument_name ? UI.retiredName(e.instrument_name, e.instrument_retired) : '—',
        grantLabelFor(e),
        e.is_cancelled ? (e.billing_retained ? 'Cancelled (charged)' : 'Cancelled (waived)') : 'Active',
        e.date || '—', e.qty || 0, e.unit || '—', billedHoursCell(e), e.rate || 0, counts ? (e.total_cost || 0) : 0
      ]);
    });
    const wsSe = XLSX.utils.aoa_to_sheet(seRows);
    wsSe['!cols'] = [{ wch: 14 }, { wch: 30 }, { wch: 30 }, { wch: 22 }, { wch: 22 }, { wch: 20 }, { wch: 18 }, { wch: 12 }, { wch: 8 }, { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, wsSe, 'Service Entries');

    // Sheet 8: Research Outputs (roadmap 3.3) — across every project, same "Project Code /
    // Project" leading columns as the Meetings/Service Entries sheets above.
    // Date column = the effective date the ordering uses (explicit date, else creation day),
    // * marking the fallback — same convention as the per-project outputs sheet.
    const outRows = [['Project Code', 'Project', 'Type', 'Title', 'Authors', 'Reference', 'DOI', 'URL', 'Acknowledges Facility', 'Attached File', 'Date (* = logged date, none set)', 'Note']];
    // Effective date + ordering computed in JS via DB.outputEffectiveDate (LOCAL calendar day
    // fallback), never SQL date(created_at), which is the UTC day — see that helper.
    DB.rows(`
      SELECT po.*, p.code as project_code, p.title as project_title, f.name AS file_name
      FROM project_outputs po
      JOIN projects p ON p.id = po.project_id
      LEFT JOIN files f ON f.id = po.file_id`)
      .map((o) => Object.assign(o, { eff_date: DB.outputEffectiveDate(o) }))
      .sort((a, b) => (a.eff_date !== b.eff_date ? (a.eff_date < b.eff_date ? 1 : -1) : b.id - a.id))
      .forEach((o) => {
        outRows.push([idv(o.project_code) || '—', o.project_title || '—', o.type, o.title, o.authors || '—', o.reference || '—', idv(o.doi) || '—', idv(o.url) || '—', o.acknowledges_facility ? 'Yes' : 'No', o.file_name || '—', o.date ? o.date : (o.eff_date + ' *'), o.note || '']);
      });
    const wsOut = XLSX.utils.aoa_to_sheet(outRows);
    wsOut['!cols'] = [{ wch: 14 }, { wch: 30 }, { wch: 16 }, { wch: 40 }, { wch: 24 }, { wch: 30 }, { wch: 20 }, { wch: 30 }, { wch: 18 }, { wch: 24 }, { wch: 30 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, wsOut, 'Research Outputs');

    // Final sheet: Notes — mirrors the Reports & Utilization export's own Notes sheet (a plain,
    // one-column explanation) so the figures above can be read without this code open alongside
    // them. Appended LAST rather than first: every sheet above is read positionally by row-builder
    // logic other packages may be editing concurrently, and appending here can never shift an
    // existing sheet's index or column layout.
    const allNotes = [
      ['FACILITY-WIDE EXPORT — NOTES'],
      [''],
      ['Legacy pricing ("Bookings & Costs" Overhead % column is blank)'],
      ['A booking priced before any pricing tier existed, or never assigned one (Tier column shows "—"), was actually charged the facility-wide legacy overhead percentage in effect at the time, not a tier\'s own rate — that resolved percentage was never itself stored on the booking, so it cannot be reconstructed after the fact. Overhead % is left blank for that row rather than showing a misleading 0%.'],
      [''],
      ['Cancelled bookings and service entries'],
      ['The Status column marks a cancellation as either "Cancelled (charged)" (the charge was retained) or "Cancelled (waived)" (the charge was dropped). A waived row\'s final money column (Charged Total on Bookings & Costs, Total Cost on Service Entries) is zeroed even though its stored Subtotal/Before Tax figures are not — so the columns can look inconsistent for that row on purpose: the money columns show what was actually billed, not what the booking would have cost if it had run.'],
      [''],
      ['Category discount ("Bookings & Costs" Category Disc % and Category Discount columns)'],
      ['The category discount a booking was priced with (a free consult is 100%), before overhead and tax. It covers the booking\'s staff time, and its instruments only where Admin Mode approved that for the booking (otherwise instruments are charged in full). Like Subtotal and Before Tax, these two columns are what the booking was priced at and are NOT zeroed for a "Cancelled (waived)" row, while the Reports screen\'s Given Free and a project\'s Project Costs count a waived row as 0. So to reconcile this column\'s sum with those figures, leave out the rows whose Status is "Cancelled (waived)". A blank Category Disc % means the booking was saved before the category discount existed (it had none).'],
      [''],
      ['"(Retired)" suffix'],
      ['A retired person or instrument, or a discontinued instrument shown elsewhere as "Retired", is never deleted or renamed — deleting it would erase real history (who attended, which instrument ran a session). This export marks it with a trailing "(Retired)" wherever its name appears, so historical rows stay attributed correctly without pretending the person or instrument is still active.']
    ];
    const wsAllNotes = XLSX.utils.aoa_to_sheet(allNotes);
    wsAllNotes['!cols'] = [{ wch: 100 }];
    XLSX.utils.book_append_sheet(wb, wsAllNotes, 'Notes');

    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    return { blob: new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), count: projects.length };
  }

  function exportAllXlsx() {
    if (!global.XLSX) { UI.toast('XLSX library not loaded', 'error'); return; }
    const built = buildAllXlsxBlob();
    if (!built) { UI.toast('No projects to export', 'error'); return; }
    // UI.ymd for the same reason every other date in this app uses it: toISOString() re-describes
    // the instant in UTC, so at a UTC+ offset a file exported just after midnight would be
    // labelled with the previous day. See CLAUDE.md, "Dates are local calendar days".
    blobDownload(built.blob, `Facility-Projects-Overview-${UI.ymd(new Date())}.xlsx`);
    UI.toast(`Exported ${built.count} project${built.count === 1 ? '' : 's'} to XLSX`);
  }

  /* ---------------- Reports & Utilization XLSX Export ---------------- */
  /* Every row here comes from js/reports.js's own compute* functions — the exact same
     aggregation the Reports screen renders from — so this file can never disagree with what the
     screen shows for the same date range. See js/reports.js's file header for the full
     cancellation-rule writeup; the short version is repeated in the Notes sheet below so an
     exported file is self-explanatory without the app open next to it. */
  function exportReportsXlsx(from, to) {
    const XLSX = global.XLSX;
    if (!XLSX) { UI.toast('XLSX library not loaded', 'error'); return; }
    const Reports = global.Reports;
    if (!Reports) { UI.toast('Reports module not loaded', 'error'); return; }

    // One facts bundle shared across every compute* call below (same pattern as Reports.render())
    // — each of these used to run its own loadMeetingsInRange/loadInstrumentLines/etc query even
    // though every card is reading the exact same (from,to); this way each runs at most once, and
    // computeStewardshipRows reuses the instrument/consult rows computed on the lines just above it.
    const facts = Reports.makeFacts(from, to);
    const instr = Reports.computeInstrumentRows(from, to, facts);
    const staff = Reports.computeStaffRows(from, to, facts);
    const matrix = Reports.computeStaffInstrumentMatrix(from, to, facts);
    const proj = Reports.computeProjectRows(from, to, facts);
    const stewardship = Reports.computeStewardshipRows(from, to, facts);
    const consult = Reports.computeConsultRows(from, to, facts);
    const svc = Reports.computeServiceEntryRows(from, to, facts);
    const breadth = Reports.computeBreadthRows(from, to, facts);
    const mix = Reports.computeActivityMixRows(from, to, facts);
    const tagRows = Reports.computeBookingTagRows(from, to, facts);
    const funnel = Reports.computeFunnelRows(from, to, facts);
    const labConsultsOn = Reports.getLabConsultsEnabled(); // mirror the on-screen opt-in toggle exactly

    const wb = XLSX.utils.book_new();
    const rangeLabel = `${from || 'earliest'} to ${to || 'latest'}`;

    // Sheet 1: Notes — the date range and both cancellation rules, spelled out, so the numbers
    // in every other sheet can be reconciled without needing this code open alongside it.
    const notes = [
      ['FACILITY REPORTS & UTILIZATION EXPORT'],
      [''],
      ['Date range', rangeLabel],
      ['Exported', new Date().toLocaleString()],
      [''],
      ['Occupancy rule (Bookings / Hours / Sessions columns)'],
      ['A cancelled booking releases its slot — the instrument or staff time was never actually spent — so cancelled bookings are excluded entirely from these columns, regardless of whether the cancellation charge was retained.'],
      [''],
      ['Money rule (Revenue / Total Cost columns)'],
      ["A booking's charge still counts unless it was BOTH cancelled AND the charge was waived. So a cancelled-but-charged booking still contributes revenue even though it contributes zero occupied hours — the facility got paid for a slot nobody used."],
      [''],
      ['Gross Value and Given Free (Projects & Groups sheet)'],
      ["Gross Value is the bookings' line charges before any discount, overhead or tax (the stored subtotal; a service entry's is its total). Given Free is the category discount the bookings were saved with (a free consult's value: staff time, and instruments only where Admin Mode approved it), also before overhead and tax. Total Cost is after discounts, overhead and tax, so Gross Value minus Given Free is not Total Cost. Both follow the money rule above: a waived cancellation counts 0."],
      [''],
      ['"Line Charges" columns (Instrument Utilisation / Facility Staff Time sheets)'],
      ['Line Charges is the sum of each booking\'s raw instrument- or staff-time line, BEFORE that booking\'s group/manual discount, category discount (a free consult\'s staff time is here at its full value), overhead, or tax is applied (those are computed once per whole booking, not per line). It will not match a project\'s Total Cost on the Projects & Groups sheet, which is after all of them — the two numbers are answering different questions ("what did this line cost before anything was applied to it" vs. "what did the facility actually bill for the booking").'],
      [''],
      ['Staff x Instrument attribution'],
      ['Instrument hours need no split (two instruments running in parallel were each genuinely occupied for the full time). A staff member’s time on a multi-instrument booking is ambiguous, so Sessions is an unsplit count of bookings (answers "which instruments do I spend my time on"), while Attributed Hours divides that booking’s staff hours evenly across every instrument on it, so the column sums back to the person’s true raw-hours total. A booking with no instrument line at all (a pure consult/sync) still has real staff hours, so those are grouped under a "No Instrument" row rather than dropped from this sheet.'],
      [''],
      ['Instrument stewardship scorecard'],
      ['Grouped by supervising staff (Instruments -> supervisor mapping); an instrument with more than one supervisor is repeated under each of them — a grouping for review, not a partition of ownership, and never summed into a per-person score. "New Users" counts people whose first-ever non-cancelled booking on that instrument (checked across its whole history, not just the exported range) falls inside the exported dates. "Trained Users" counts people holding a training record on that instrument that is valid on the last day of the exported range (no expiry, or an expiry on or after that day; today when the range has no end) — a headcount as of that date, not a trend. Omitted on purpose (needs downtime records this app does not track yet): downtime share.'],
      [''],
      ['Breadth'],
      ['Distinct labs/people and new-lab counts exclude cancelled bookings entirely; a booking with no lab/group on file is omitted from lab counts. "New Labs" counts labs whose first-ever non-cancelled booking (checked across the facility’s whole history, not just the exported range) falls inside the exported dates.'],
      [''],
      ['Activity Mix'],
      ['Hours booked per meetings.category per month, excluding cancelled bookings; a booking with no category on file is grouped under "(uncategorized)". Categories are read from the data, not a fixed list. Standalone service entries are not included — they are logged in units/quantity, not hours.'],
      [''],
      ['Booking Tags'],
      ['Bookings and booked hours per tag, excluding cancelled bookings. A booking carrying several tags is counted once under each of them, so the Bookings column can exceed the number of distinct bookings in the range.'],
      [''],
      ['Per-Lab Consults'],
      [labConsultsOn
        ? 'Per-lab consult attribution was ON (opt-in) at export time — see the "Per-Lab Consults" sheet.'
        : 'Per-lab consult attribution is OFF by default (opt-in, not a standing report column) — the "Per-Lab Consults" sheet is omitted from this export. Enable the checkbox on the Breadth card and re-export to include it.'],
      [''],
      ['Funnel: Consult to Output'],
      ['Stages count different kinds of things (consult/output are events, milestones are edits, the rest are projects) — read the counts as facility activity over the period, not one population literally narrowing. Consult volume includes facility-wide (project-less) consults, which cannot feed any later stage. "Milestones Progressing" counts any milestone edited in the period (updated_at moves on any edit), not a status change specifically. "Completed" is count-only via status=\'Completed\' or archived, dated by end_date (or archive date) as a labeled proxy when set; with neither date available a completed project is excluded from a bounded range' + (funnel.completedNoDateCount ? ` (${funnel.completedNoDateCount} such project${funnel.completedNoDateCount === 1 ? '' : 's'} excluded from this export\'s range).` : ' (none excluded in this export\'s range).')],
      ['Both time-in-stage medians (created->first booking, first booking->first output) exclude negative day-deltas — the later event predating the earlier one, real for backfilled/imported data — from the median itself, but every excluded project is counted here: '
        + `${funnel.medians.createdToActive.excludedNegative} project${funnel.medians.createdToActive.excludedNegative === 1 ? '' : 's'} excluded: first booking predates the project record. `
        + `${funnel.medians.activeToOutput.excludedNegative} project${funnel.medians.activeToOutput.excludedNegative === 1 ? '' : 's'} excluded: first output predates the first booking.`],
      [''],
      ['Retired people and instruments are shown with a "(Retired)" suffix rather than removed, per this app’s history-preservation rule. Archived projects are included too, under their ordinary name — nothing marks a project as archived here.']
    ];
    const wsNotes = XLSX.utils.aoa_to_sheet(notes);
    wsNotes['!cols'] = [{ wch: 100 }];
    XLSX.utils.book_append_sheet(wb, wsNotes, 'Notes');

    // Sheet 2: Instrument utilization
    const instrRows = [['Instrument', 'Bookings', 'Booked Hours', 'Line Charges', 'Share of Total Hours %']];
    instr.rows.forEach((r) => {
      instrRows.push([UI.retiredName(r.name, r.retired), r.bookings, round2(r.hours), round2(r.revenue), round2(r.sharePct)]);
    });
    const wsInstr = XLSX.utils.aoa_to_sheet(instrRows);
    wsInstr['!cols'] = [{ wch: 26 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 18 }];
    // Sheet NAME, i.e. data — deliberately kept as the British spelling. docs/manual/reports.html
    // quotes this exact string to the user, so "fixing" the spelling here would desync the manual
    // (see CLAUDE.md: user-visible strings that are also data must not be recapitalized/respelled
    // without grepping every place they're compared or quoted).
    XLSX.utils.book_append_sheet(wb, wsInstr, 'Instrument Utilisation');

    // Sheet 3: Facility staff time
    const staffRows = [['Staff Member', 'Sessions', 'Raw Hours', 'Billed Hours', 'Line Charges']];
    staff.rows.forEach((r) => {
      staffRows.push([UI.retiredName(r.name, r.retired), r.sessions, round2(r.rawHours), round2(r.billHours), round2(r.revenue)]);
    });
    const wsStaff = XLSX.utils.aoa_to_sheet(staffRows);
    wsStaff['!cols'] = [{ wch: 26 }, { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 14 }];
    XLSX.utils.book_append_sheet(wb, wsStaff, 'Facility Staff Time');

    // Sheet 4: Staff x instrument matrix — one row per non-empty (staff, instrument) pair rather
    // than a wide grid, so the sheet reads cleanly regardless of how many instruments there are.
    const matrixRows = [['Staff Member', 'Instrument', 'Sessions', 'Attributed Hours']];
    const staffById = new Map(matrix.staffList.map((s) => [s.id, s]));
    const instById = new Map(matrix.instrumentList.map((i) => [i.id, i]));
    matrix.cells.forEach((cell) => {
      const s = staffById.get(cell.personId), i = instById.get(cell.instrumentId);
      matrixRows.push([UI.retiredName(s.name, s.retired), UI.retiredName(i.name, i.retired), cell.sessions, round2(cell.attributedHours)]);
    });
    const wsMatrix = XLSX.utils.aoa_to_sheet(matrixRows);
    wsMatrix['!cols'] = [{ wch: 26 }, { wch: 26 }, { wch: 10 }, { wch: 16 }];
    XLSX.utils.book_append_sheet(wb, wsMatrix, 'Staff x Instrument');

    // Sheet 5: Projects & groups
    // Gross Value and Given Free (issue #71) come from the same computeProjectRows as the screen.
    const pgRows = [['Scope', 'Name', 'Bookings', 'Hours', 'Total Cost', 'Gross Value (before Overhead and Tax)', 'Given Free (before Overhead and Tax)']];
    proj.projects.forEach((r) => pgRows.push(['Project', r.label, r.bookings, round2(r.hours), round2(r.cost), round2(r.gross), round2(r.givenFree)]));
    proj.groups.forEach((r) => pgRows.push(['Lab / Group', r.label, r.bookings, round2(r.hours), round2(r.cost), round2(r.gross), round2(r.givenFree)]));
    const wsPg = XLSX.utils.aoa_to_sheet(pgRows);
    wsPg['!cols'] = [{ wch: 12 }, { wch: 30 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 18 }];
    XLSX.utils.book_append_sheet(wb, wsPg, 'Projects & Groups');

    // Sheet 6: Instrument stewardship scorecard — flat row per supervisor x instrument, same
    // pattern as the Staff x Instrument sheet above (a wide grid would grow unboundedly with
    // supervisor count). Fed from the exact same Reports.computeStewardshipRows the screen
    // renders from. A shared instrument repeats under every supervisor it's linked to — see the
    // Notes sheet for why that's intentional.
    const stewardRows = [['Supervisor', 'Instrument', 'Bookings', 'Hours', 'Line Charges', 'Distinct Users', 'Trained Users', 'New Users', 'Projects Served', 'Facility-Wide Sessions', 'Consults']];
    stewardship.groups.forEach((g) => {
      const supLabel = g.supervisor ? UI.retiredName(g.supervisor.name, g.supervisor.retired) : 'Unassigned';
      g.rows.forEach((r) => {
        stewardRows.push([supLabel, UI.retiredName(r.name, r.retired), r.bookings, round2(r.hours), round2(r.revenue), r.distinctUsers, r.trainedUsers, r.newUsers, r.projectsServed, r.facilityWideSessions, r.consultCount]);
      });
    });
    const wsSteward = XLSX.utils.aoa_to_sheet(stewardRows);
    wsSteward['!cols'] = [{ wch: 22 }, { wch: 26 }, { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 16 }, { wch: 20 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, wsSteward, 'Stewardship');

    // Sheet 7: Consults — bookings tagged Category = "consult", counted per instrument and per
    // calendar-month period. Fed from the exact same Reports.computeConsultRows the screen
    // renders from, so this sheet can never disagree with what's on screen.
    const consultRows = [['Breakdown', 'Instrument / Month', 'Consults']];
    consultRows.push(['Total', 'All', consult.totalConsults]);
    consult.instrumentRows.forEach((r) => consultRows.push(['By Instrument', UI.retiredName(r.name, r.retired), r.count]));
    consult.periodRows.forEach((r) => consultRows.push(['By Period', r.period, r.count]));
    const wsConsult = XLSX.utils.aoa_to_sheet(consultRows);
    wsConsult['!cols'] = [{ wch: 14 }, { wch: 26 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, wsConsult, 'Consults');

    // Sheet 8: Service Entries — standalone billable work outside any booking, fed from the exact
    // same Reports.computeServiceEntryRows the screen renders from.
    const svcRows = [['Description', 'Project', 'Staff', 'Instrument', 'Grant', 'Status', 'Date', 'Qty', 'Unit', 'Billed Hours', 'Rate', 'Total Cost']];
    svc.rows.forEach((r) => {
      const status = r.is_cancelled ? (r.billing_retained ? 'Cancelled (charged)' : 'Cancelled (waived)') : 'Active';
      svcRows.push([
        r.description, r.project_id == null ? 'Facility-wide' : (idv(r.project_code) ? idv(r.project_code) + ' — ' + r.project_title : r.project_title),
        r.person_name ? UI.retiredName(r.person_name, r.person_retired) : '—',
        r.instrument_name ? UI.retiredName(r.instrument_name, r.instrument_retired) : '—',
        grantLabelFor(r), status, r.date || '—', r.qty || 0, r.unit || '—', billedHoursCell(r), r.rate || 0, round2(r.countedCost)
      ]);
    });
    const wsSvc = XLSX.utils.aoa_to_sheet(svcRows);
    wsSvc['!cols'] = [{ wch: 30 }, { wch: 30 }, { wch: 22 }, { wch: 22 }, { wch: 20 }, { wch: 18 }, { wch: 12 }, { wch: 8 }, { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, wsSvc, 'Service Entries');

    // Sheet 9: Breadth — distinct labs/people per period and per instrument, plus new-labs-onboarded
    // per period. Fed from the exact same Reports.computeBreadthRows the screen renders from.
    const breadthRows = [['Breakdown', 'Period / Instrument', 'Distinct Labs', 'Distinct People', 'New Labs']];
    breadth.periodRows.forEach((r) => breadthRows.push(['By Period', r.period, r.distinctLabs, r.distinctPeople, r.newLabs]));
    breadth.instrumentRows.forEach((r) => breadthRows.push(['By Instrument', UI.retiredName(r.name, r.retired), r.distinctLabs, r.distinctPeople, '']));
    const wsBreadth = XLSX.utils.aoa_to_sheet(breadthRows);
    wsBreadth['!cols'] = [{ wch: 14 }, { wch: 26 }, { wch: 14 }, { wch: 16 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, wsBreadth, 'Breadth');

    // Sheet 10: Activity Mix — period x category hours matrix, fed from the exact same
    // Reports.computeActivityMixRows the screen renders from. Wide (one column per category value
    // actually present in the data) rather than the tall shape used elsewhere in this file, because
    // this sheet is meant to feed a stacked chart (roadmap 3.5) directly.
    const mixHeader = ['Month', ...mix.categories];
    const mixRows = [mixHeader];
    mix.rows.forEach((r) => mixRows.push([r.period, ...mix.categories.map((c) => round2(r.hours[c]))]));
    const wsMix = XLSX.utils.aoa_to_sheet(mixRows);
    wsMix['!cols'] = [{ wch: 10 }, ...mix.categories.map(() => ({ wch: 16 }))];
    XLSX.utils.book_append_sheet(wb, wsMix, 'Activity Mix');

    // Sheet 10b: Booking Tags — fed from the exact same Reports.computeBookingTagRows the
    // Booking Tags card renders from; see the Notes-sheet entry above for the counting rule.
    const tagSheetRows = [['Tag', 'Bookings', 'Booked Hours']];
    tagRows.rows.forEach((r) => tagSheetRows.push([r.tag, r.bookings, round2(r.hours)]));
    const wsTags = XLSX.utils.aoa_to_sheet(tagSheetRows);
    wsTags['!cols'] = [{ wch: 24 }, { wch: 12 }, { wch: 14 }];
    XLSX.utils.book_append_sheet(wb, wsTags, 'Booking Tags');

    // Sheet 11 (opt-in only): Per-Lab Consults — mirrors the Breadth card's opt-in checkbox exactly;
    // the sheet is omitted entirely when the toggle is off, same as the on-screen table.
    if (labConsultsOn) {
      const labConsultRows = [['Lab / Group', 'Consults']];
      breadth.consultLabRows.forEach((r) => labConsultRows.push([r.lab, r.count]));
      const wsLabConsult = XLSX.utils.aoa_to_sheet(labConsultRows);
      wsLabConsult['!cols'] = [{ wch: 30 }, { wch: 12 }];
      XLSX.utils.book_append_sheet(wb, wsLabConsult, 'Per-Lab Consults');
    }

    // Sheet 12: Funnel: Consult to Output — fed from the exact same Reports.computeFunnelRows
    // the screen renders from. Both medians and their disclosed negative-delta exclusion counts
    // are repeated here (not just in the Notes sheet) so the sheet is self-explanatory on its own.
    const funnelRows = [['Stage', 'Count', 'Conversion From Previous %']];
    funnel.stages.forEach((s) => funnelRows.push([s.label, s.count, s.conversionPct == null ? '' : round2(s.conversionPct)]));
    funnelRows.push(['', '', '']);
    funnelRows.push(['Median: created -> first booking (days)', funnel.medians.createdToActive.days == null ? '' : round2(funnel.medians.createdToActive.days), `n=${funnel.medians.createdToActive.sampleSize}, excluded (negative delta)=${funnel.medians.createdToActive.excludedNegative}`]);
    funnelRows.push(['Median: first booking -> first output (days)', funnel.medians.activeToOutput.days == null ? '' : round2(funnel.medians.activeToOutput.days), `n=${funnel.medians.activeToOutput.sampleSize}, excluded (negative delta)=${funnel.medians.activeToOutput.excludedNegative}`]);
    const wsFunnel = XLSX.utils.aoa_to_sheet(funnelRows);
    wsFunnel['!cols'] = [{ wch: 36 }, { wch: 12 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(wb, wsFunnel, 'Funnel');

    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    blobDownload(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Facility-Reports-${(from || 'earliest')}_to_${(to || 'latest')}.xlsx`);
    UI.toast('Exported Reports & Utilization to XLSX');
  }
  // Two-decimal rounding for exported hour/money figures — avoids floating-point noise (e.g.
  // 1.9999999999998) showing up in a spreadsheet cell.
  function round2(n) { return Math.round((n || 0) * 100) / 100; }

  /* Activity certificate (#47): a single person's training + booking + project history as one
     workbook — the thing a lab head or auditor asks for as proof of what someone is cleared for
     and what they actually did. `asOf` (the last day of the exported range, or today when the
     range has no end) is the one reference date passed to DB.trainingStatusOn for every training
     row, matching the same "as of a date, not a live trend" rule the Stewardship sheet's
     Trained Users column above now documents — never toISOString().slice, per CLAUDE.md. */
  function exportActivityCertificate(personId, from, to) {
    const p = DB.row('SELECT * FROM people WHERE id=?', [Number(personId)]);
    if (!p) { UI.toast('Person not found', 'error'); return; }
    const XLSX = global.XLSX;
    if (!XLSX) { UI.toast('XLSX library not loaded', 'error'); return; }

    const asOf = to || UI.today();

    const wb = XLSX.utils.book_new();

    // Sheet 1: Details
    const details = [
      ['ACTIVITY CERTIFICATE', ''],
      ['Full Name', p.name],
      ['Position / Role', p.type],
      ['Lab / Group / Company', p.organization || '—'],
      ['Department', p.department || '—'],
      ['Campus', p.campus || '—'],
      ['Email', idv(p.email) || '—'],
      ['Mobile', idv(p.mobile) || '—'],
      ['Work ID', idv(p.work_id) || '—'],
      ['ORCID iD', idv(p.orcid) || '—'],
      ['Other ID', idv(p.other_id) || '—'],
      ['Facility Staff', p.is_staff ? 'Yes' : 'No'],
      ['Record Status', p.is_retired ? 'Retired' : 'Active'],
      ['Range From', from || 'Earliest'],
      ['Range To', to || 'Latest'],
      ['Exported', new Date().toLocaleString()],
    ];
    const wsDetails = XLSX.utils.aoa_to_sheet(details);
    wsDetails['!cols'] = [{ wch: 22 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, wsDetails, 'Details');

    // Sheet 2: Training — every sign-off this person holds, evaluated as of `asOf` (never "now"
    // live, so a certificate exported for a past range reads the same way years later).
    const training = DB.listPersonTraining(p.id);
    const trainingRows = [['Instrument', 'Level', 'Trained On', 'Trainer', 'Expires On', 'Status', 'Note']];
    training.forEach((t) => {
      trainingRows.push([
        UI.retiredName(t.instrument_name || '—', t.instrument_retired),
        t.level,
        t.trained_on || '—',
        t.trainer_name ? UI.retiredName(t.trainer_name, t.trainer_retired) : '—',
        t.expires_on || 'No expiry',
        (() => {
          const status = DB.trainingStatusOn(t, asOf);
          return status === 'valid' ? 'Valid' : status === 'pending' ? 'Not Yet Valid' : 'Expired';
        })(),
        t.note || ''
      ]);
    });
    const wsTraining = XLSX.utils.aoa_to_sheet(trainingRows);
    wsTraining['!cols'] = [{ wch: 26 }, { wch: 12 }, { wch: 14 }, { wch: 22 }, { wch: 14 }, { wch: 10 }, { wch: 30 }];
    XLSX.utils.book_append_sheet(wb, wsTraining, 'Training');

    // Sheet 3: Bookings — every meeting this person attended (meeting_people) or ran as facility
    // staff (meeting_staff); a person in both roles on one booking still gets one row. Real joins,
    // never the denormalized meetings.attendees display string — CLAUDE.md), within the range.
    const fromVal = from || '', toVal = to || '';
    const bookings = DB.rows(
      `SELECT m.date, m.start_time, m.end_time, m.title, m.category, m.tags, m.is_cancelled, m.billing_retained,
              pr.title AS project_title,
              (SELECT GROUP_CONCAT(i.name || CASE WHEN i.is_retired THEN ' (Retired)' ELSE '' END, ', ')
                 FROM meeting_instruments mi JOIN instruments i ON i.id = mi.instrument_id
                 WHERE mi.meeting_id = m.id) AS instruments
       FROM meetings m
       LEFT JOIN projects pr ON pr.id = m.project_id
       WHERE (EXISTS (SELECT 1 FROM meeting_people mp WHERE mp.meeting_id = m.id AND mp.person_id = ?)
           OR EXISTS (SELECT 1 FROM meeting_staff ms WHERE ms.meeting_id = m.id AND ms.person_id = ?))
         AND (? = '' OR m.date >= ?) AND (? = '' OR m.date <= ?)
       ORDER BY m.date, ${global.DB.timeOrder('m.start_time')}`,
      [p.id, p.id, fromVal, fromVal, toVal, toVal]
    );
    const bookingRows = [['Date', 'Start', 'End', 'Title', 'Project', 'Instruments', 'Category', 'Tags', 'Status']];
    bookings.forEach((b) => {
      bookingRows.push([
        b.date, b.start_time, b.end_time, b.title,
        b.project_title || 'Facility-wide',
        b.instruments || '—',
        b.category || '—',
        b.tags || '—',
        b.is_cancelled ? (b.billing_retained ? 'Cancelled (charge retained)' : 'Cancelled') : 'Held'
      ]);
    });
    const wsBookings = XLSX.utils.aoa_to_sheet(bookingRows);
    wsBookings['!cols'] = [{ wch: 12 }, { wch: 8 }, { wch: 8 }, { wch: 26 }, { wch: 22 }, { wch: 26 }, { wch: 14 }, { wch: 20 }, { wch: 22 }];
    XLSX.utils.book_append_sheet(wb, wsBookings, 'Bookings');

    // Sheet 4: Projects — same PI-or-team query as Views.personDetail, so this sheet can never
    // disagree with what the person's own detail screen shows.
    const projects = DB.rows(
      `SELECT p.id, p.code, p.title, p.status, p.is_archived,
              CASE WHEN p.pi_id=? THEN 'PI' ELSE COALESCE(pp.role,'') END AS role
       FROM projects p
       LEFT JOIN project_people pp ON pp.project_id=p.id AND pp.person_id=?
       WHERE p.pi_id=? OR pp.person_id IS NOT NULL
       ORDER BY p.is_archived, p.title`,
      [p.id, p.id, p.id]
    );
    const projectRows = [['Code', 'Title', 'Role', 'Status', 'Archived']];
    projects.forEach((r) => {
      projectRows.push([idv(r.code), r.title, r.role || '—', r.status, r.is_archived ? 'Yes' : 'No']);
    });
    const wsProjects = XLSX.utils.aoa_to_sheet(projectRows);
    wsProjects['!cols'] = [{ wch: 12 }, { wch: 30 }, { wch: 12 }, { wch: 14 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, wsProjects, 'Projects');

    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    blobDownload(
      new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      `Activity-Certificate-${p.name.replace(/[^A-Za-z0-9]+/g, '_')}-${from || 'earliest'}_to_${to || 'latest'}.xlsx`
    );
    UI.toast('Exported activity certificate to XLSX');
  }

  /* Custom report generator (roadmap 3.6). spec = { entity, columns: ['key',...], from, to } —
     built by app.js from the Custom Report modal's current selection; from/to are always the
     explicit range the modal is showing (mirrors the screen's Reports.getRange() at open time —
     see js/app.js's rep-custom case), never module state. Single-sheet workbook (plus the
     standing Notes sheet every export in this file carries) built from the EXACT SAME
     Reports.computeCustomRows the modal's own preview table renders from, via the same
     aoa_to_sheet pattern as every other sheet above, so the exported numbers can never disagree
     with what the user previewed before exporting. */
  function exportCustomXlsx(spec) {
    const XLSX = global.XLSX;
    if (!XLSX) { UI.toast('XLSX library not loaded', 'error'); return; }
    const Reports = global.Reports;
    if (!Reports) { UI.toast('Reports module not loaded', 'error'); return; }

    const from = spec.from || '', to = spec.to || '';
    const result = Reports.computeCustomRows(spec, from, to, Reports.makeFacts(from, to));
    if (!result.columns.length) { UI.toast('Select at least one column', 'error'); return; }

    const wb = XLSX.utils.book_new();
    const rangeLabel = `${from || 'earliest'} to ${to || 'latest'}`;

    // Notes sheet: date range + both standing cancellation rules (identical wording to the
    // Reports & Utilization export above) + this dataset's own duplication note, if it has one —
    // the same note the modal shows as a preview footnote, never only shown in one of the two.
    const notes = [
      ['CUSTOM REPORT — ' + Reports.getCustomReportLabel(spec.entity)],
      [''],
      ['Date range', rangeLabel],
      ['Exported', new Date().toLocaleString()],
      [''],
      ['Occupancy rule (Hours / Sessions / Bookings columns)'],
      ['A cancelled booking releases its slot — the instrument or staff time was never actually spent — so cancelled bookings contribute zero to these columns, regardless of whether the cancellation charge was retained.'],
      [''],
      ['Money rule (Revenue / Cost / Total columns)'],
      ["A booking's or entry's charge still counts unless it was BOTH cancelled AND the charge was waived — a cancelled-but-charged row still contributes money even though it contributes zero occupied hours."],
      ['']
    ];
    const dsNotes = result.notes;
    if (dsNotes.length) {
      notes.push(['Dataset note (this entity repeats an entity across rows)']);
      dsNotes.forEach((n) => notes.push([n]));
      notes.push(['']);
    }
    notes.push(['Retired people and instruments are shown with a "(Retired)" suffix rather than removed, per this app’s history-preservation rule. Archived projects are included too, under their ordinary name — nothing marks a project as archived here.']);
    const wsNotes = XLSX.utils.aoa_to_sheet(notes);
    wsNotes['!cols'] = [{ wch: 100 }];
    XLSX.utils.book_append_sheet(wb, wsNotes, 'Notes');

    // Data sheet: header from the selected columns' labels, cells via the exact same
    // Reports.formatCustomCellXlsx the modal's own export button triggers — no second formatting
    // path to drift from the preview.
    const header = result.columns.map((c) => c.label);
    const dataRows = [header];
    result.rows.forEach((r) => {
      dataRows.push(result.columns.map((c) => Reports.formatCustomCellXlsx(c, r[c.key])));
    });
    const ws = XLSX.utils.aoa_to_sheet(dataRows);
    ws['!cols'] = result.columns.map(() => ({ wch: 20 }));
    XLSX.utils.book_append_sheet(wb, ws, 'Custom Report');

    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    blobDownload(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Custom-Report-${spec.entity}-${(from || 'earliest')}_to_${(to || 'latest')}.xlsx`);
    UI.toast('Exported custom report to XLSX');
  }

  global.Exports = {
    exportXlsx, exportDocx, exportPdf, exportAllXlsx, buildAllXlsxBlob, exportReportsXlsx, exportCustomXlsx,
    exportActivityCertificate,
    // Exposed for test/unit/exports.test.js only (the RTL bidi helper and the lazy font loader) —
    // no other file in the app reads these directly.
    _pdfBidiReverse: pdfBidiReverse, _pdfBidiPlan: pdfBidiPlan, _pdfText: pdfText, _preparePdfFont: preparePdfFont,
  };

})(window);
