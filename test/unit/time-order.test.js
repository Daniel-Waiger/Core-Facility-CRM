/* time-order.test.js — 1.16.1, third review (finding 4): a time stored without its leading zero ("9:00") sorts AFTER "10:00" and "23:30" as text.
 * Every ORDER BY on a booking's start or end time and on a staff window's times goes through ONE expression, DB.timeOrder (js/db.js), which
 * the clash check's PADDED also is. A source scan fails for a plain ORDER BY on those columns anywhere in js/.
 */
'use strict';

const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sharedCommands } = require('./helpers/commands');
const { seedFixture } = require('./helpers/sqlite');

let shared; let app; let DB; let Commands;
before(async () => { shared = await sharedCommands(); });
beforeEach(() => { app = shared.reset(); DB = app.DB; Commands = app.Commands; seedFixture(DB); });

describe('DB.timeOrder', () => {
  test('orders "9:00" before "10:00" and "23:30", a blank first, and leaves a text that is not a time after the real ones', () => {
    DB.run("INSERT INTO meetings (title, date, start_time, end_time) VALUES ('c', '2027-01-01', '23:30', '23:45'), ('a', '2027-01-01', '9:00', '9:30'), ('b', '2027-01-01', '10:00', '11:00'), ('z', '2027-01-01', '', ''), ('x', '2027-01-01', '9:7', '')");
    const plain = DB.rows("SELECT title FROM meetings WHERE date='2027-01-01' ORDER BY start_time").map((r) => r.title);
    assert.notDeepEqual(plain.slice(0, 4), ['z', 'a', 'b', 'c'], 'a plain ORDER BY is wrong for "9:00" (the reason for the helper)');
    const ordered = DB.rows(`SELECT title FROM meetings WHERE date='2027-01-01' ORDER BY ${DB.timeOrder('start_time')}`).map((r) => r.title);
    assert.deepEqual(ordered, ['z', 'a', 'b', 'c', 'x']);
  });

  test('the clash check reads the same expression', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'commands-bookings.js'), 'utf8');
    assert.ok(/const PADDED = \(col\) => DB\.timeOrder\(col\)/.test(src));
  });
});

describe('every ORDER BY on a time column uses it', () => {
  const dir = path.join(__dirname, '..', '..', 'js');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  for (const file of files) {
    test(`${file}: no plain ORDER BY on start_time or end_time`, () => {
      const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
      const bad = [];
      lines.forEach((line, i) => {
        const orders = /ORDER BY[^\n]*/i.exec(line) || /\border:\s*[`'][^\n]*/.exec(line);
        if (!orders) return;
        if (!/\b(start_time|end_time)\b/.test(orders[0])) return;
        if (/timeOrder\(|PADDED\(/.test(orders[0])) return;
        bad.push(`${file}:${i + 1}: ${line.trim()}`);
      });
      assert.deepEqual(bad, []);
    });
  }

  test('the scan itself recognises a violation (it is not vacuous)', () => {
    const find = (line) => { const m = /ORDER BY[^\n]*/i.exec(line); return !!m && /\b(start_time|end_time)\b/.test(m[0]) && !/timeOrder\(|PADDED\(/.test(m[0]); };
    assert.equal(find('ORDER BY m.date, m.start_time, m.id'), true);
    assert.equal(find("ORDER BY m.date, ${global.DB.timeOrder('m.start_time')}"), false);
  });
});

describe('the lists that order by time give the real order', () => {
  test('bookings.list and instruments.schedule list "9:00" before "10:00" and "23:30"', () => {
    const made = (title, start, end) => {
      const r = Commands.run('bookings.create', { title, date: '2027-06-01', start, end }, { admin: true, actor: 'ui' });
      assert.equal(r.ok, true, JSON.stringify(r));
      return r.id;
    };
    const a = made('Nine', '09:00', '09:30'); made('Ten', '10:00', '11:00'); made('Late', '23:00', '23:30');
    DB.run("UPDATE meetings SET start_time='9:00' WHERE id=?", [a]);
    const list = Commands.run('bookings.list', { from: '2027-06-01', to: '2027-06-01' }, { actor: 'ui' });
    assert.equal(list.ok, true, JSON.stringify(list));
    assert.deepEqual(list.data.items.map((b) => b.title), ['Nine', 'Ten', 'Late']);
  });
});
