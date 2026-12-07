/* time-order-keys.test.js — 1.16.1, third review (finding 3), the second half of time-order.test.js.
 *
 * The scan in time-order.test.js looked at one line and was satisfied by ONE `timeOrder(` anywhere on it, so a plain `m.end_time DESC` beside it
 * passed, and a clause that went on to the next line was not read at all. This scan reads every ORDER BY CLAUSE (it continues while a line ends
 * with a comma), splits it into its sort keys at the commas that are not inside brackets, and requires each key that names a time column to be the
 * helper's expression. A second scan covers sorting in JavaScript, which an ORDER BY scan never sees: the Calendar's month cell sorted its chips by
 * the TEXT of the start time ("10:00", "23:30", "8:30", "9:00").
 */
'use strict';

const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sharedCommands } = require('./helpers/commands');

let app;
before(async () => { app = (await sharedCommands()).reset(); });

const SRC_DIR = path.join(__dirname, '..', '..', 'js');

function orderByClauses(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /ORDER BY(.*)$/i.exec(lines[i]);
    if (!m) continue;
    let clause = m[1];
    let j = i;
    while (/,\s*$/.test(clause) && j + 1 < lines.length) { j += 1; clause += ' ' + lines[j].trim(); }
    out.push({ line: i + 1, clause });
  }
  return out;
}
// The sort keys of a clause: split at the commas outside brackets and braces; stop at the end of the statement.
function sortKeys(clause) {
  const keys = []; let depth = 0; let cur = '';
  for (const ch of clause.replace(/\bLIMIT\b.*$/i, '').replace(/`.*$/, '')) {
    if (ch === '(' || ch === '{') depth += 1;
    if (ch === ')' || ch === '}') depth -= 1;
    if (depth < 0) break;
    if (ch === ',' && depth === 0) { keys.push(cur); cur = ''; } else cur += ch;
  }
  keys.push(cur);
  return keys.map((k) => k.trim()).filter(Boolean);
}
const badKeys = (clause) => sortKeys(clause).filter((k) => /\b(start_time|end_time)\b/.test(k) && !/timeOrder\(|PADDED\(/.test(k));

describe('every sort KEY of an ORDER BY clause that names a time column is the helper', () => {
  for (const file of fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.js'))) {
    test(`${file}: each key`, () => {
      const bad = [];
      for (const { line, clause } of orderByClauses(fs.readFileSync(path.join(SRC_DIR, file), 'utf8'))) for (const k of badKeys(clause)) bad.push(`${file}:${line}: ${k}`);
      assert.deepEqual(bad, []);
    });
  }
  test('the scan catches a plain key beside a good one, and a clause that goes on to the next line', () => {
    assert.deepEqual(badKeys(" m.date, ${DB.timeOrder('m.start_time')}, m.end_time DESC"), ['m.end_time DESC']);
    assert.deepEqual(badKeys(" m.date DESC, ${DB.timeOrder('m.start_time')}"), []);
    const two = orderByClauses('SELECT 1 ORDER BY m.date,\n   m.start_time, m.id');
    assert.equal(two.length, 1);
    assert.deepEqual(badKeys(two[0].clause), ['m.start_time']);
  });
});

describe('no sort in JavaScript compares the text of a booking time', () => {
  // A callback of .sort( that reads a time field and neither converts it (timeToMinutes, timeOrderKey) nor goes through the helper.
  function timeSorts(text) {
    const found = [];
    let at = -1;
    while ((at = text.indexOf('.sort(', at + 1)) >= 0) {
      let depth = 0; let end = at + 5;
      for (; end < text.length; end++) {
        if (text[end] === '(') depth += 1;
        if (text[end] === ')') { depth -= 1; if (depth === 0) break; }
      }
      const body = text.slice(at, end + 1);
      if (/start_time|end_time|\.start\b|\.end\b|startTime|endTime/.test(body) && !/timeToMinutes|timeOrderKey|timeOrder\(|calTimeToPx|Minutes/.test(body)) {
        found.push(text.slice(0, at).split('\n').length + ': ' + body.replace(/\s+/g, ' ').slice(0, 120));
      }
    }
    return found;
  }
  for (const file of fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.js'))) {
    test(`${file}: no .sort( on start_time / end_time as text`, () => {
      assert.deepEqual(timeSorts(fs.readFileSync(path.join(SRC_DIR, file), 'utf8')), []);
    });
  }
  test('the scan catches the Calendar\'s old month-cell sort', () => {
    const old = "byDay[day].sort((a, b) => { const at = a.start_time || '', bt = b.start_time || ''; return at < bt ? -1 : at > bt ? 1 : 0; });";
    assert.equal(timeSorts(old).length, 1);
    assert.equal(timeSorts('byDay[day].sort((a, b) => UI.timeOrderKey(a.start_time) - UI.timeOrderKey(b.start_time));').length, 0);
  });
  test('UI.timeOrderKey orders 8:30, 9:00, 10:00, 23:30 as times, a blank and a non-time last', () => {
    const { UI } = app;
    const sorted = ['10:00', '', '9:7', '23:30', '8:30', '9:00'].sort((a, b) => UI.timeOrderKey(a) - UI.timeOrderKey(b) || 0);
    assert.deepEqual(sorted.slice(0, 4), ['8:30', '9:00', '10:00', '23:30']);
    assert.equal(UI.timeShown('9:00'), '09:00');
    assert.equal(UI.timeShown('9:7'), '');
  });
});
