/* commands-field-names.test.js — 1.16.1, third review (finding 13): the field name a command passes to h.line / h.clean is the property
 * it is reading in that same statement.
 *
 * The older scan (commands-hidden-characters-people.test.js, C4) only checked that a second argument exists, so
 * `h.line(input.title, 'name')` would have passed and a flag would have named the wrong field. This one reads each call with two arguments and
 * requires its literal to name a property the first argument reads (`input.title`, `v.email`, `np.email` for 'newPi.email', `pick('title', ...)`).
 * A first argument that reads no property (a variable, a list element) is left to the C4 scan.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', '..', 'js');
const files = fs.readdirSync(dir).filter((f) => /^commands-.*\.js$/.test(f));

// The calls `h.line(`, `h.clean(` and the local aliases `clean(` / `line(` with their first and second argument text.
function calls(src) {
  const out = [];
  const re = /(?:\bh\.line|\bh\.clean|(?<![\w.])clean|(?<![\w.])line)\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const open = m.index + m[0].length - 1;
    let depth = 0; let i = open; let quote = null; const commas = [];
    for (; i < src.length; i++) {
      const c = src[i];
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
      if (c === '\'' || c === '"' || c === '`') quote = c;
      else if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) break; } else if (c === ',' && depth === 1) commas.push(i);
    }
    if (!commas.length) continue;
    out.push({
      word: m[0], at: m.index,
      first: src.slice(open + 1, commas[0]).trim(),
      second: src.slice(commas[0] + 1, commas[1] || i).trim()
    });
    re.lastIndex = i;
  }
  return out;
}

// The properties a first argument reads: `x.prop` (the last of a chain counts, and so does each name in it) and `pick('prop', ...)`.
const readProps = (first) => {
  const names = new Set();
  for (const m of first.matchAll(/\.([A-Za-z_]\w*)/g)) names.add(m[1]);
  for (const m of first.matchAll(/\b(?:pick|sent)\([^,]*?,?\s*'([A-Za-z_]\w*)'/g)) names.add(m[1]);
  const pick = /^pick\('([A-Za-z_]\w*)'/.exec(first);
  if (pick) names.add(pick[1]);
  return names;
};
// 'newPi.email' -> email, "tags[${i}]" -> tags
const literalOf = (second) => {
  const m = /^(['`])((?:[^\\]|\\.)*?)\1$/.exec(second);
  if (!m) return null;
  return m[2].replace(/\[\$\{[^}]*\}\]/g, '').split('.').pop();
};

describe('every h.line / h.clean names the property it reads', () => {
  for (const file of files) {
    test(`${file}`, () => {
      const src = fs.readFileSync(path.join(dir, file), 'utf8');
      const bad = [];
      calls(src).forEach((c) => {
        const props = readProps(c.first);
        if (!props.size) return;
        const lit = literalOf(c.second);
        if (lit === null) return;                                     // a variable: the C4 scan covers it
        if (!props.has(lit)) bad.push(`${file}: ${c.word}${c.first}, ${c.second}) reads ${[...props].join('/')} but names "${lit}"`);
      });
      assert.deepEqual(bad, []);
    });
  }

  test('the scan reads the calls it is meant to (it is not vacuous), and it would catch a wrong name', () => {
    let total = 0;
    files.forEach((f) => { total += calls(fs.readFileSync(path.join(dir, f), 'utf8')).filter((c) => readProps(c.first).size && literalOf(c.second) !== null).length; });
    assert.ok(total >= 60, `${total} calls checked`);
    const wrong = calls("const t = h.line(input.title, 'name');")[0];
    assert.equal(readProps(wrong.first).has(literalOf(wrong.second)), false);
    const right = calls("const t = h.line(np.email, 'newPi.email');")[0];
    assert.equal(readProps(right.first).has(literalOf(right.second)), true);
    const picked = calls("const t = h.line(pick('actions', s && (s.actions || ''), ''), 'actions');")[0];
    assert.equal(readProps(picked.first).has(literalOf(picked.second)), true);
  });
});
