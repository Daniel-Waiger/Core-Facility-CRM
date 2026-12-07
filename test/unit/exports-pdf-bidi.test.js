/* exports-pdf-bidi.test.js — the PDF export and a kept pair of direction controls (1.16.1, third review, finding 5).
 *
 * A phone number, a time range or "C++" that sits in right-to-left text is wrapped in a pair of direction controls (LRI ... PDI) so that it reads
 * left to right. The PDF drew "4567 123 54 972+", "12:00 - 10:00" and "++C" because pdfBidiReverse knew nothing of the controls. `_pdfBidiPlan` splits
 * a line into the pieces to draw, in visual order, left to right; these tests pin the plan down. The order in a real PDF is checked on the
 * generated file in test/browser/export-pdf-bidi.spec.js.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./helpers/load-module');

const LRI = '⁦', RLI = '⁧', FSI = '⁨', PDI = '⁩', LRE = '‪', RLE = '‫', PDF = '‬', LRO = '‭', RLO = '‮';
const rev = (t) => t.split('').reverse().join('');
const plan = (line) => loadApp(['consts', 'db', 'ui', 'views', 'reports', 'exports']).Exports._pdfBidiPlan(line).pieces;
const texts = (line) => plan(line).map((p) => p.text);

describe('the plan for a base-right-to-left line with a left-to-right pair', () => {
  test('a phone number: the number is one piece in reading order, between the two words, which change places', () => {
    assert.deepEqual(texts(`שלום ${LRI}+972 54 123 4567${PDI} עולם`), [rev(' עולם'), '+972 54 123 4567', rev('שלום ')]);
  });
  test('a time range at the end of the line', () => {
    assert.deepEqual(texts(`פגישה ${LRI}10:00 - 12:00${PDI}`), ['10:00 - 12:00', rev('פגישה ')]);
  });
  test('"C++" stays "C++"', () => {
    assert.deepEqual(texts(`שפה ${LRI}C++${PDI} טובה`), [rev(' טובה'), 'C++', rev('שפה ')]);
  });
  test('an embedding (LRE ... PDF) and an override (LRO ... PDF) are units too', () => {
    assert.deepEqual(texts(`שלום ${LRE}054 123${PDF} עולם`), [rev(' עולם'), '054 123', rev('שלום ')]);
    assert.deepEqual(texts(`שלום ${LRO}054 123${PDF} עולם`), [rev(' עולם'), '054 123', rev('שלום ')]);
  });
  test('two pairs: every unit keeps its reading order, the pieces are reversed as a whole', () => {
    assert.deepEqual(texts(`אחד ${LRI}1 2${PDI} שתיים ${LRI}3 4${PDI}`), ['3 4', rev(' שתיים '), '1 2', rev('אחד ')]);
  });
  test('the controls are never part of what is drawn', () => {
    for (const p of plan(`שלום ${LRI}x${PDI} ${FSI}y${PDI} עולם`)) assert.doesNotMatch(p.text, /[‪-‮⁦-⁩]/);
  });
  test('a nested pair: the outer pair is the unit, the inner controls are removed from it', () => {
    assert.deepEqual(texts(`שלום ${LRI}a ${RLI}b${PDI} c${PDI} עולם`), [rev(' עולם'), 'a b c', rev('שלום ')]);
  });
  test('a first-strong isolate (FSI) with Latin text is left to right', () => {
    assert.deepEqual(texts(`שלום ${FSI}abc${PDI}`), ['abc', rev('שלום ')]);
  });
  test('a right-to-left pair in a right-to-left line is ordinary text of the line', () => {
    assert.deepEqual(texts(`שלום ${RLI}עולם${PDI}`), [rev('עולם'), rev('שלום ')]);
  });
  test('the content of a pair does not decide the base direction of the line', () => {
    // Latin first inside the unit, Hebrew outside: the line is still right to left.
    assert.deepEqual(texts(`${LRI}abc${PDI} שלום`), [rev(' שלום'), 'abc']);
  });
});

describe('lines that need no split', () => {
  test('a right-to-left line without a pair is the plain whole-string reversal, as before', () => {
    assert.deepEqual(texts('שלום 123 עולם'), [rev('שלום 123 עולם')]);
  });
  test('a base-left-to-right line is returned unchanged, its controls removed', () => {
    assert.deepEqual(texts(`Name ${RLI}שלום${PDI} end`), ['Name שלום end']);
    assert.deepEqual(texts(`Call ${LRI}+972 54${PDI} now`), ['Call +972 54 now']);
  });
  test('text with no Hebrew or Arabic at all is only stripped of its controls', () => {
    assert.deepEqual(texts(`a ${LRI}b${PDI} c`), ['a b c']);
  });
  test('pdfBidiReverse of a line with a pair is the pieces joined (the text a caller would otherwise see)', () => {
    const { Exports } = loadApp(['consts', 'db', 'ui', 'views', 'reports', 'exports']);
    assert.equal(Exports._pdfBidiReverse(`שלום ${LRI}12${PDI}`), '12' + rev('שלום '));
  });
});

describe('unbalanced and mismatched controls are simply removed', () => {
  test('a closer with no opener', () => {
    assert.deepEqual(texts(`שלום ${PDI} עולם`), [rev('שלום  עולם')]);
    assert.deepEqual(texts(`שלום ${PDF} עולם`), [rev('שלום  עולם')]);
  });
  test('an opener that never closes wraps nothing', () => {
    assert.deepEqual(texts(`שלום ${LRI}abc עולם`), [rev('שלום abc עולם')]);
  });
  test('an isolate closed by PDF, an embedding closed by PDI: not a pair', () => {
    assert.deepEqual(texts(`שלום ${LRI}abc${PDF} עולם`), [rev('שלום abc עולם')]);
    assert.deepEqual(texts(`שלום ${LRE}abc${PDI} עולם`), [rev('שלום abc עולם')]);
  });
  test('a pair that wraps nothing', () => {
    assert.deepEqual(texts(`שלום ${LRI}${PDI} עולם`), [rev('שלום  עולם')]);
  });
  test('every control and nothing else is removed from a line of only controls and text', () => {
    const noise = `${LRE}${RLE}${PDF}${LRO}${RLO}${LRI}${RLI}${FSI}${PDI}`;
    for (const p of plan(`א${noise}ב`)) assert.doesNotMatch(p.text, /[‪-‮⁦-⁩]/);
  });
});
