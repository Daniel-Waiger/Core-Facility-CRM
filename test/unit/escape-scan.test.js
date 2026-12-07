/* escape-scan.test.js — stored text is never put into an HTML attribute without esc() (1.16.1, third review, finding 2).
 *
 * The browser spec stored-text-hostile.spec.js is the proof. This is the cheap scan that stays in front of it: it reads the files that build HTML and
 * flags an attribute written as name="${expression}" where the expression reads a property that holds a stored value (a time, a date, a status, a
 * category, a number column, a name) and is not wrapped in esc(). The first hole of this kind was the Calendar chip's title, which carried the stored start
 * time as it stood.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sharedCommands } = require('./helpers/commands');

const FILES = ['views.js', 'app.js', 'reports.js', 'ui.js', 'bridge.js'];
// Properties of a row that hold stored text (or a stored number, which a column can hold as text). A primary key `.id` is an integer and is not listed.
const STORED = /\.(start_time|end_time|start|end|date|due_date|start_date|end_date|trained_on|expires_on|created_at|status|category|priority|tags|kind|unit|level|role|organization|org|qty|rate|cost|doi|url|path|link|file_id|project_id|person_id|instrument_id|grant_id|trainer_id|overhead_pct|min_duration_mins|max_duration_mins|min_gap_mins|min_notice_hours|revenue|bookings|hours|name|title|note|code|number|email|mobile|work_id|orcid|other_id|description|reference|authors|location|tier|currency)\b/;
const SAFE_START = /^\s*(esc\(|UI\.esc\(|global\.UI\.esc\(|Number\()/;
const LITERAL_TERNARY = /\?\s*(['"`])[^'"`]*\1\s*:\s*(['"`])[^'"`]*\2\s*$/;

/* The interpolations that sit INSIDE a quoted attribute value, on one line: name="${expr}", name="text ${expr} text", name='${expr}'. */
function attributeInterpolations(text) {
  const out = [];
  text.split('\n').forEach((line, i) => {
    let quote = null;
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (c === '$' && line[j + 1] === '{') {
        let depth = 1; let k = j + 2;
        while (k < line.length && depth > 0) { if (line[k] === '{') depth += 1; else if (line[k] === '}') depth -= 1; k += 1; }
        if (quote) out.push({ line: i + 1, expr: line.slice(j + 2, k - 1) });
        j = k - 1;
      } else if (quote && c === quote) quote = null;
      else if (!quote && (c === '"' || c === "'") && line[j - 1] === '=') quote = c;
    }
  });
  return out;
}
function unescaped({ expr }) {
  if (SAFE_START.test(expr)) return false;
  if (LITERAL_TERNARY.test(expr) && !/\|\|/.test(expr)) return false;      // a class or a state picked between two literals
  // A ternary's condition is not output, only its branches are.
  const q = expr.indexOf('?');
  const output = q > 0 && /[=&|<>!]|^[\w.]+\s*\?/.test(expr.slice(0, q)) ? expr.slice(q + 1) : expr;
  return STORED.test(output.replace(/\b(esc|String)\([^()]*\)/g, '').replace(/\bids\.\w+/g, ''));
}

describe('no stored value goes into an attribute without esc()', () => {
  for (const file of FILES) {
    test(`js/${file}`, () => {
      const text = fs.readFileSync(path.join(__dirname, '..', '..', 'js', file), 'utf8');
      const bad = attributeInterpolations(text).filter(unescaped).map((x) => `js/${file}:${x.line}: ${x.expr}`);
      assert.deepEqual(bad, []);
    });
  }

  test('the scan flags the Calendar chip\'s old title and accepts the escaped one', () => {
    const old = '<div title="${e.start_time ? e.start_time + (e.end_time ? \'–\' + e.end_time : \'\') + \' \' : \'\'}${esc(e.name)}">';
    assert.equal(attributeInterpolations(old).filter(unescaped).length, 1);
    assert.equal(attributeInterpolations('<input value="${esc(p.rate || 0)}" data-id="${m.id}" class="${m.is_cancelled ? \'row-retired\' : \'\'}">').filter(unescaped).length, 0);
    assert.equal(attributeInterpolations('<input value="${p.rate || 0}">').filter(unescaped).length, 1);
    assert.equal(attributeInterpolations('<td data-id="${m.project_id}">').filter(unescaped).length, 1);
  });
});

describe('a money figure carries no markup from the stored currency symbol', () => {
  test('UI.fmtMoney drops markup characters from a hostile symbol and cuts it at eight characters', async () => {
    const shared = await sharedCommands();
    const { DB, UI } = shared.reset();
    DB.setConfig('currency', '<b>"\'&`$');
    assert.equal(UI.fmtMoney(5), 'b$5.00');
    DB.setConfig('currency', '<img src=x onerror=window.__pwned=1>');
    assert.doesNotMatch(UI.fmtMoney(5), /[<>"'&`]/);
    assert.ok(UI.fmtMoney(5).length <= 8 + 4);
    DB.setConfig('currency', '\u20AC');
    assert.equal(UI.fmtMoney(1234.5), '\u20AC1,234.50');
  });
});
