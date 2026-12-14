/* sync-docs.test.js — the manual chapter "Device Sync" says what the app says.
 *
 * A manual that quotes a label, a status line or a message that was later reworded is worse than none, so the
 * chapter's quotations are checked against the source they come from: the indicator labels and the dialogs in
 * js/app.js, the card's status lines and Google Client ID rule in js/views.js, the sentences of the engine in
 * js/sync.js, of the folder connection in js/sync-folder.js and of the Google Drive connection in js/sync-gdrive.js. It also keeps the manual's contents, the
 * README, the release notes page, the glossary and the rough edges in step with the chapter, keeps the chapter
 * free of the words CLAUDE.md bans from prose for facility managers, and holds it to what is not yet known
 * (the first version has not been tried with a real Google account). Reads files as text; needs nothing installed.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { REPO } = require('./helpers/load-module');

const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const app = read('js/app.js');
const views = read('js/views.js');
const engine = read('js/sync.js');
const gdrive = read('js/sync-gdrive.js');
const folder = read('js/sync-folder.js');
const chapter = read('docs/manual/device-sync.html');
const manualJs = read('docs/manual/manual.js');

// The text of a page as a person reads it: tags out, entities decoded, one space between words, one kind of apostrophe.
const decode = (html) => html.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&rsquo;/g, '’').replace(/&amp;/g, '&');
const plain = (s) => s.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
const textOf = (html) => plain(decode(html.replace(/<[^>]+>/g, ' ')));
const chapterText = textOf(chapter);
const says = (sentence) => chapterText.includes(plain(sentence));

// A function's source, from its name to the closing brace at the same indent.
function functionBody(src, header) {
  const start = src.indexOf(header);
  assert.ok(start >= 0, 'no ' + header);
  const indent = /^( *)/.exec(src.slice(src.lastIndexOf('\n', start) + 1))[1];
  const end = src.indexOf('\n' + indent + '}', start);
  assert.ok(end > start, 'no end of ' + header);
  return src.slice(start, end);
}
// Every single-quoted text in a source that reads as a sentence (a space in it, a capital at its start, no template placeholder).
function sentencesIn(src) {
  const out = [];
  for (const m of src.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)) {
    const text = m[1].replace(/\\'/g, "'").replace(/\\u2019/g, '’');
    if (text.length > 12 && text.includes(' ') && /^\s*[A-Z]/.test(text) && !text.includes('${')) out.push(text.trim());
  }
  return out;
}
const objectLiteral = (src, header) => {
  const i = src.indexOf(header);
  assert.ok(i >= 0, 'no ' + header);
  const open = src.indexOf('{', i);
  let depth = 0;
  for (let k = open; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}' && --depth === 0) return new Function('return ' + src.slice(open, k + 1))();
  }
  throw new Error('no end of ' + header);
};

describe('the chapter quotes what the indicator and the card say', () => {
  test('every indicator label is quoted, and the fallback for the states with no label of their own', () => {
    const labels = objectLiteral(app, 'const SYNC_LABELS =');
    assert.ok(Object.keys(labels).length >= 5);
    for (const [state, label] of Object.entries(labels)) assert.ok(chapterText.includes(label), 'the chapter never says "' + label + '" (' + state + ')');
    const fallback = /SYNC_LABELS\[s\.state\] \|\| '([^']+)'/.exec(app);
    assert.ok(fallback, 'the indicator has a fallback label');
    assert.ok(chapterText.includes(fallback[1]), 'the chapter never says "' + fallback[1] + '"');
    for (const word of ['Sending', 'Receiving']) {
      assert.ok(app.includes(word) || views.includes(word), word);
      assert.ok(chapterText.includes(word), word);
    }
  });

  test('every status line of the card is quoted, and every state has one', () => {
    const body = functionBody(views, 'function syncStateText(s)');
    const lines = sentencesIn(body);
    assert.ok(lines.length >= 8, 'found only ' + lines.length + ' status sentences');
    for (const line of lines) assert.ok(says(line), 'the chapter does not quote the status line: ' + line);
    // The two lines built from a name and a version.
    assert.ok(body.includes('uses a newer version of the app'));
    assert.ok(chapterText.includes('uses a newer version of the app'));
    assert.ok(chapterText.includes('Reload to update this one and keep syncing.'));
    // The sign-in again is worded once: the provider's own label where it is known, and the connection's own message says the same.
    assert.ok(body.includes("'Signed out of ' + syncStorageName(s) + '. Reconnect to keep syncing; nothing is lost meanwhile.'"));
    assert.ok(says('Signed out of Google Drive. Reconnect to keep syncing; nothing is lost meanwhile.'));
    assert.equal(objectLiteral(gdrive, 'const SAYS =')['signed-out'], 'Signed out of Google Drive. Reconnect to keep syncing; nothing is lost meanwhile.');
    assert.ok(app.includes("'Signed out of ' + Views.syncStorageName(s) + '. Click to reconnect.'"));
    assert.ok(app.includes("UI.toast('Reconnected to ' + Views.syncStorageName(Sync.status()) + '.')"));
    assert.ok(says('Reconnected to Google Drive.'));
    assert.ok(says('Changes from another device are ready. They are applied as soon as what you are doing now is finished.'));
    assert.ok(body.includes('applied as soon as what you are doing now is finished.'));
    for (const state of ['synced', 'syncing', 'offline', 'needs-sign-in', 'update-ready', 'conflict', 'needs-app-update', 'needs-rejoin', 'error']) {
      assert.ok(body.includes("'" + state + "'"), 'syncStateText has no case for ' + state);
    }
  });

  test('the progress line, its estimate and its words are quoted', () => {
    for (const text of ['Working out how long this will take', 'A few seconds left', 'Receiving from the cloud storage', 'Sending to the cloud storage']) {
      assert.ok(views.includes(text), 'the card has no "' + text + '"');
      assert.ok(chapterText.includes(text), 'the chapter never says "' + text + '"');
    }
    for (const text of ['Updating with changes from another device', 'Updated with changes from']) {
      assert.ok(app.includes(text), 'the app has no "' + text + '"');
      assert.ok(chapterText.includes(text), 'the chapter never says "' + text + '"');
    }
    // The numbers the chapter gives for the estimate are the ones the code uses.
    assert.match(engine, /ESTIMATE_AFTER_S = 2;/);
    assert.match(engine, /ESTIMATE_MAX_S = 6 \* 3600;/);
    assert.match(chapterText, /first 2 seconds/);
    assert.match(chapterText, /more than 6 hours/);
    assert.match(engine, /SEND_DELAY_MS = 3000;/);
    assert.match(chapterText, /About 3 seconds after you save/);
    assert.match(app, /SYNC_BOOT_WAIT_MS = 3000;/);
    assert.match(chapterText, /up to 3 seconds/);
    assert.match(engine, /KEEP_COPIES = 20;/);
    assert.match(chapterText, /newest 20 copies/);
    assert.match(engine, /CONFIRM_DELAY_MS = 10000;/);
    assert.match(chapterText, /10 seconds later/);
  });

  test('the controls of the card, the dialogs and the Google Client ID box carry the labels the chapter uses', () => {
    const card = functionBody(views, 'function deviceSyncCard()');
    const field = functionBody(views, 'function googleClientIdField()');
    for (const label of ['Device Sync', 'Set Up Device Sync', 'Sync Now', 'Change Passphrase', 'Reset Cloud Copy', 'Turn Off Device Sync', 'Reconnect', 'Resolve', 'Reload', 'Join Again', 'Cloud Storage', 'Account', 'This Device', 'Last Synced', 'Not signed in yet', 'Not yet']) {
      assert.ok(card.includes(label), 'the card has no "' + label + '"');
      assert.ok(chapterText.includes(label), 'the chapter never says "' + label + '"');
    }
    for (const label of ['Google Client ID', 'Save']) {
      assert.ok(field.includes(label), label);
      assert.ok(chapterText.includes(label), label);
    }
    for (const label of ['Join Device Sync', 'This Device’s Name', 'Repeat Passphrase', 'Current Passphrase', 'New Passphrase', 'Reset the Cloud Copy?', 'Turn Off Device Sync?', 'Choose Which Data to Keep', 'Show']) {
      assert.ok(app.includes(label), 'the app has no "' + label + '"');
      assert.ok(chapterText.includes(plain(label)), 'the chapter never says "' + label + '"');
    }
    const note = 'Setting up, joining, changing the passphrase, resetting the cloud copy and choosing which data to keep need Admin Mode. Sync Now, Reconnect and turning sync off never do.';
    assert.ok(views.includes(note), 'the card says it');
    assert.ok(textOf(read('docs/manual/settings-admin.html')).includes(note), 'the Settings chapter quotes it');
  });

  test('the Google Client ID rule and the two reasons Set Up is held back are quoted', () => {
    const problems = sentencesIn(functionBody(views, 'function googleClientIdProblem(text)'));
    assert.ok(problems.length >= 4);
    for (const line of problems.concat(['Type the Google Client ID.'])) assert.ok(says(line), 'the chapter does not quote: ' + line);
    for (const line of sentencesIn(functionBody(views, 'function googleSetupBlocked()'))) assert.ok(says(line), 'the chapter does not quote: ' + line);
    assert.ok(says('Google Client ID saved. Set Up Device Sync can now sign in to Google.'));
    assert.ok(app.includes('Google Client ID saved. Set Up Device Sync can now sign in to Google.'));
    assert.ok(/\.apps\.googleusercontent\.com/.test(chapterText));
    assert.ok(views.includes('docs/manual/device-sync.html'), 'the card links to the chapter');
  });
});

describe('the chapter quotes what the folder connection says (the owner\'s default way)', () => {
  test('the choice on the card: its two labels, their help, the Android line and the reason a browser cannot use a folder', () => {
    const words = objectLiteral(views, 'const SYNC_CHOICE_WORDS =');
    assert.deepEqual(Object.keys(words), ['folder', 'gdrive']);
    for (const w of Object.values(words)) {
      assert.ok(chapterText.includes(w.label), 'the chapter never says "' + w.label + '"');
      assert.ok(says(w.help), 'the chapter does not quote: ' + w.help);
    }
    const android = /const SYNC_ANDROID_FOLDER_HELP = '([^']+)';/.exec(views)[1];
    assert.ok(says(android), 'the chapter does not quote the Android line');
    assert.match(chapterText, /has not been confirmed on a real tablet/, 'the chapter says honestly that the Drive folder on Android is not confirmed');
    for (const label of ['Connection', 'Folder', 'Not connected yet']) {
      assert.ok(functionBody(views, 'function deviceSyncCard()').includes(label), label);
      assert.ok(chapterText.includes(label), label);
    }
    assert.ok(chapterText.includes(objectLiteral(folder, 'const SAYS =').unsupported));
    assert.match(folder, /const LABEL = 'A Folder on This Device';/);
    assert.ok(chapterText.includes('A Folder on This Device'));
  });

  test('every sentence of the folder connection, its words for the engine and the screen\'s folder sentences are quoted', () => {
    const folderSays = objectLiteral(folder, 'const SAYS =');
    assert.ok(Object.keys(folderSays).length >= 15);
    for (const [code, sentence] of Object.entries(folderSays)) assert.ok(says(sentence), 'the chapter does not quote the folder\'s "' + code + '": ' + sentence);
    const words = objectLiteral(folder, 'const WORDS =');
    for (const [code, sentence] of Object.entries(words)) if (typeof sentence === 'string') assert.ok(says(sentence), 'the chapter does not quote the folder\'s "' + code + '": ' + sentence);
    for (const piece of ['This device syncs through the folder', 'but the folder chosen now', 'is a different one. Nothing was changed. Click Reconnect and choose the folder',
      'The folder chosen now', 'is not the one this device syncs through. Nothing was changed. Click Reconnect and choose the folder this device was set up with.']) {
      assert.ok(folder.includes(piece), 'the folder connection no longer says: ' + piece);
      assert.ok(says(piece), 'the chapter does not quote: ' + piece);
    }
    const permission = /const SYNC_FOLDER_PERMISSION = '([^']+)';/.exec(views)[1];
    assert.equal(permission, folderSays.permission, 'the card and the connection say the same');
    for (const sentence of [
      /const SYNC_NO_COPY_FOLDER_SAYS = '([^']+)';/.exec(app)[1],
      /const SYNC_FOLDER_EMPTY_SAYS = '([^']+)';/.exec(app)[1],
      'If that is not the folder your devices are to share, click Cancel and choose again.',
      'The sync folder needs your permission again. Click to reconnect.',
    ]) {
      assert.ok(app.includes(sentence), 'the app no longer says: ' + sentence);
      assert.ok(says(sentence), 'the chapter does not quote: ' + sentence);
    }
    assert.ok(app.includes('The folder chosen is <strong>') && says('The folder chosen is'));
    // "Reconnected to " + the connection's own words for itself.
    assert.match(folder, /const NOUN = 'the sync folder';/);
    assert.ok(says('Reconnected to the sync folder.'));
    assert.ok(app.includes("'Waiting for Files'") && chapterText.includes('Waiting for Files'));
  });

  test('the numbers the chapter gives for the folder are the numbers the code uses', () => {
    assert.match(folder, /const SETTLE_MS = 10 \* 60 \* 1000;/);
    assert.match(chapterText, /stayed exactly the same for 10 minutes/);
    assert.match(engine, /const SETTLE_LOOK_MS = 60 \* 1000;/);
    assert.match(chapterText, /at least once a minute/);
    // Changed deliberately (review 3): no file names the folder any more, so the chapter promises no marker file.
    assert.ok(!chapterText.includes('cft-folder.json'), 'the chapter must not promise a marker file');
    for (const n of ['snap-', 'key-', 'file-', '.crswap', '(1)']) assert.ok(chapterText.includes(n), n);
  });
});

describe('the chapter quotes the questions, the buttons and the confirmations', () => {
  test('every reason the app can give for asking is quoted', () => {
    const reasons = objectLiteral(app, 'const SYNC_REASONS =');
    assert.deepEqual(Object.keys(reasons).sort(), ['base-missing', 'both-changed', 'fork', 'rolled-back', 'unreadable', 'unrelated', 'would-empty']);
    for (const [code, sentence] of Object.entries(reasons)) assert.ok(says(sentence), 'the chapter does not quote the reason "' + code + '": ' + sentence);
    assert.ok(app.includes('Nothing is changed until you choose.'));
    assert.ok(says('Nothing is changed until you choose.'));
  });

  test('the two conflict buttons, the others they become, and what the dialog explains are quoted', () => {
    for (const label of ['Keep This Device’s Data', 'Use the Other Device’s Data', 'Use the Data of']) {
      assert.ok(app.includes(label), 'the app has no "' + label + '"');
      assert.ok(chapterText.includes(plain(label)), 'the chapter never says "' + label + '"');
    }
    for (const sentence of [
      'Keeping this device’s data sends it to the cloud storage, and the other devices take it at their next check: their own changes since they last matched are replaced.',
      'Using another device’s data replaces this device’s data; a backup file of this device’s data is downloaded first.',
      'This device holds nothing that the newest copies lack (its data is an older state of one of them), so there is nothing of its own to keep. Choose which copy to use.',
      'This copy was made by a newer version of the app. Reload this device to update it first.',
      'This copy cannot be opened on this device.',
      'There is no other copy to use.',
      'This device’s data is kept and sent to the other devices.',
      'This device’s data is kept. It is sent to the other devices as soon as the cloud storage can be reached again.',
      'This device’s data is kept. It is sent to the other devices after you reconnect.',
      'This device now holds the data of',
      'This device and another device both changed the data. Turn on Admin Mode to choose which to keep.',
      'The backup of this device’s data could not be saved, so nothing was changed:',
    ]) {
      assert.ok(app.includes(sentence), 'the app no longer says: ' + sentence);
      assert.ok(says(sentence), 'the chapter does not quote: ' + sentence);
    }
    assert.match(app, /performBackupDownload\('pre-sync'\)/);
    assert.match(app, /kind === 'pre-sync' \? 'pre-sync-backup'/);
    assert.ok(chapterText.includes('core-facility-pre-sync-backup-'), 'the chapter names the backup file');
    // The backup is not claimed to be saved: the dialog after it, its buttons and what Cancel says (review 2, item 5).
    for (const text of [
      'Before Replacing This Device’s Data', 'Download Again', 'Replace This Device’s Data',
      'was sent to this browser’s downloads. The app cannot tell whether the browser saved it: check that the file is in your downloads folder before you go on.',
      'was saved to the backup folder',
      'Nothing was replaced. This device keeps its data, and the choice is still open.',
      'Nothing was replaced: this device’s data changed after the backup was taken. Look at both sides again and choose again.',
      'Nothing was replaced: this device could not save its own changes first. Try again in a moment.',
      'Replacing this device’s data…',
      'This is taking much longer than it should. The app reloads now to show what is stored on this device.',
    ]) {
      assert.ok(app.includes(text) || app.includes(text.replace('…', '\\u2026').replace(/’/g, '\\u2019')), 'the app no longer says: ' + text);
      assert.ok(says(text), 'the chapter does not quote: ' + text);
    }
    assert.ok(!/Safety copy of this device/.test(app), 'no toast claims the backup was saved');
    for (const label of ['Projects', 'People', 'Instruments', 'Bookings', 'Milestones', 'Newest Booking', 'Other Device 1']) {
      assert.ok(app.includes(label) || app.includes('Other Device ${'), label);
      assert.ok(chapterText.includes(label), 'the chapter never says "' + label + '"');
    }
  });

  test('Clear All Data and Restore Backup say what Device Sync does, in the app\'s own words', () => {
    const clear = sentencesIn(functionBody(app, 'function syncClearSentence()')).concat(sentencesIn(functionBody(app, 'function syncReachSentence()')));
    assert.equal(clear.length, 2, 'the two sentences');
    for (const sentence of clear) assert.ok(says(sentence), 'the chapter does not quote: ' + sentence);
    assert.match(app, /syncClearSentence\(\), \{ danger: true, confirmText: 'Delete Everything' \}/);
    assert.match(app, /syncReachSentence\(\)\.trim\(\)/);
    // Both sit in the dialogs of the two whole-database actions, and Start Fresh has the first.
    assert.ok(chapterText.includes('Start Fresh'));
    assert.ok(chapterText.includes('Restore Facility Backup'));
    assert.ok(chapterText.includes('Clear All Data'));
  });

  test('the passphrase dialogs, the reset, the turn off and the toasts are quoted', () => {
    for (const sentence of [
      'The passphrase cannot be recovered: without it nobody, not even this app, can open the copy in the cloud storage. If it is forgotten, sync has to be set up again from one device. Each device keeps its own data whatever happens to the cloud copy.',
      'Your cloud storage holds no synced copy yet, so this device starts one with its data. Then click Set Up Device Sync on each other device and type the same passphrase: the app opens the Join dialog by itself.',
      'Your cloud storage already holds a synced copy. Type the passphrase that was chosen when sync was set up. If this device already holds data of its own, you are asked which data to keep.',
      'A few unrelated words are easy to remember and hard to guess.',
      'Every device that already syncs carries on without typing it again. A device that joins later needs the new passphrase; the old one stops working.',
      'Changing the passphrase does not lock out someone who knew the old one and kept an old copy of the cloud folder: the data stays scrambled with the same keys. Reset Cloud Copy does lock them out.',
      'This deletes every synced copy and attached file in the cloud storage and starts again from this device’s data, under a new passphrase. Every other device stops syncing until it joins again with the new passphrase. The data on each device is not touched. This cannot be undone.',
      'This device stops syncing. The data on this device stays as it is, and so does the copy in the cloud storage, which the other devices keep syncing with. To sync this device again later, join with the passphrase.',
      'The cloud copy was started again from this device’s data. Join again on each other device with the new passphrase.',
      'Device sync is set up on this device.',
      'This device has joined device sync.',
      'The passphrase is changed.',
      'Device sync is turned off on this device.',
      'Could not reconnect. Try again.',
      'Could not reach the cloud storage.',
      'Device sync could not be turned off.',
      'Device sync could not do that.',
      'Type the passphrase.',
      'Type the current passphrase.',
      'The two passphrases are not the same.',
      'Name this device, so the other devices can tell where a change came from.',
      'There is nothing to decide right now.',
      'That copy is not one of the choices any more. Look at the choices again.',
      'Nothing was cleared: device sync could not be turned off on this device first.',
      'Changes from another device could not be stored on this device, so nothing was changed here. Sync tries again later.',
      'This tab is read-only because the database is open in another tab. Device sync runs in that tab.',
      'Device sync is not available here.',
      'Another Device Sync action is still running (a sign-in window may be open). Wait for it to finish, then try again.',
      'Device sync is turned off as soon as the action under way has ended. If a sign-in window is still open, close it.',
      'This cloud storage holds no synced copy, so there is nothing to join. First check that you signed in with the same account as before: if not, click Reconnect and choose that account. To start the synced copy again from this device’s data, use Reset Cloud Copy.',
    ]) {
      assert.ok(app.includes(sentence), 'the app no longer says: ' + sentence);
      assert.ok(says(sentence), 'the chapter does not quote: ' + sentence);
    }
  });

  test('every sentence the engine and the Google Drive connection can answer with is quoted, and the new passphrase length is stated', () => {
    const engineSays = objectLiteral(engine, 'const SAYS =');
    const driveSays = objectLiteral(gdrive, 'const SAYS =');
    assert.ok(Object.keys(engineSays).length >= 19 && Object.keys(driveSays).length >= 20);
    for (const [code, sentence] of Object.entries(engineSays)) assert.ok(says(sentence), 'the chapter does not quote the engine\'s "' + code + '": ' + sentence);
    for (const [code, sentence] of Object.entries(driveSays)) assert.ok(says(sentence), 'the chapter does not quote Google Drive\'s "' + code + '": ' + sentence);
    for (const sentence of [
      'The cloud copy was reset from another device. Join it again on this device with the new passphrase.',
      'The key file in the cloud folder cannot be read.',
      'This is not a sync key file this app can read.',
      'The passphrase is not right.',
      'Type a passphrase.',
      'The newest copy is no longer in the cloud folder.',
      'The received copy could not be stored and was put back.',
      'Update the app on this device to keep syncing: the newest copy was written by a newer version.',
      'This browser cannot read compressed sync data. Update the browser.',
      'The app is still saving. Try again in a moment.',
      'This cloud folder cannot be reset again from the app. Empty the folder in the cloud storage itself, then set up sync.',
    ]) {
      assert.ok(engine.includes(sentence) || app.includes(sentence), 'the code no longer says: ' + sentence);
      assert.ok(says(sentence), 'the chapter does not quote: ' + sentence);
    }
    // The sentence about a sign-in to another account is built around the two account names: its words are quoted.
    for (const words of ['This device syncs through', 'but the sign-in was to another account', 'Nothing was changed. Click Reconnect and sign in as',
      'The sign-in was to another account', 'than the one this device syncs through. Nothing was changed. Click Reconnect and sign in with the account this device was set up with.']) {
      assert.ok(engine.includes(words), 'the engine no longer says: ' + words);
      assert.ok(says(words), 'the chapter does not quote: ' + words);
    }
    // Neither does the database's own refusal when another whole-database operation is still running.
    const busy = 'Another change to the whole database (a restore, a clear, or changes from another device) is still running on this device. Wait a moment and try again; if it does not finish, reload the app.';
    assert.ok(read('js/db.js').includes(busy));
    assert.ok(says(busy));
    const min = /const MIN_PASSPHRASE = (\d+);/.exec(engine)[1];
    assert.equal(min, '12');
    assert.ok(engineSays['weak-passphrase'].includes('at least ' + min + ' characters'));
    assert.ok(chapterText.includes('at least ' + min + ' characters'), 'the chapter states the length');
    assert.match(app, /const syncMin = \(\) => \(global\.Sync && Sync\.MIN_PASSPHRASE_LENGTH\) \|\| 12;/);
    assert.match(engine, /MIN_PASSPHRASE_LENGTH: MIN_PASSPHRASE/);
    assert.match(chapterText, /When you join, the app does not measure the length/);
  });

  test('the numbers the chapter gives for Google are the numbers the code uses', () => {
    assert.match(gdrive, /MULTIPART_MAX = 5000000;/);
    assert.match(chapterText, /over 5 MB/);
    assert.match(gdrive, /signInTimeoutMs: 2 \* 60 \* 1000/);
    assert.match(chapterText, /in 2 minutes/);
    assert.ok(gdrive.includes('drive.appdata'));
    assert.ok(chapterText.includes('drive.appdata'));
    assert.ok(chapterText.includes('Authorized JavaScript origins'));
    assert.ok(chapterText.includes('https://your-name.github.io'));
    assert.ok(chapterText.includes('Web application'));
    assert.ok(chapterText.includes('Google Drive API'));
  });
});

describe('the chapter is as honest as the plan: nothing untried is told as fact', () => {
  test('it says that the first version has not been tried with a real Google account, and keeps the reader exporting backups', () => {
    assert.match(chapterText, /nobody has tried it with a real Google account/);
    assert.match(chapterText, /Keep exporting backups/);
    assert.match(chapterText, /How long does a Google sign-in really last\?/);
    assert.match(chapterText, /about one hour/);
    assert.match(chapterText, /has not been tried/);
    assert.match(chapterText, /Whether Google asks for a review of the app before people outside your organization may use it has not been checked\./);
    assert.match(read('README.md'), /has not yet been tried with a real Google account/);
    assert.match(read('docs/index.html'), /has not yet been tried with a real Google account/);
    assert.match(read('docs/manual/rough-edges.html'), /Nobody has tried this first version with a real Google account yet/);
    assert.match(read('CHANGELOG.md'), /not yet tried with a real Google account/);
  });

  test('it says what is not for it: several people at once, and what Google can still see', () => {
    assert.match(chapterText, /not\s+for several people who change data at the same time/);
    assert.match(chapterText, /Google can see how many files there are, how big they are and when they change/);
    assert.match(chapterText, /check the rules of your institution about where personal data may be stored/);
    assert.match(chapterText, /Nobody can recover it/);
    assert.match(chapterText, /does not appear in the Google Drive screen/);
  });

  test('it lists what is not synced', () => {
    const section = chapterText.slice(chapterText.indexOf('What is not synced'));
    for (const phrase of ['Admin Mode', 'The theme', 'The assistant connection and its pairing code', 'silent backup folder', 'The Google Client ID']) assert.ok(section.includes(phrase), phrase);
  });

  test('it has no claim that the plan marks as unknown', () => {
    for (const claim of [/Google Drive is tested/i, /works with every Google account/i, /has been tried with a real Google account/i, /Google silently renews/i, /never asks you to reconnect/i]) {
      assert.ok(!claim.test(chapterText), 'the chapter says: ' + claim);
    }
  });
});

describe('the chapter reads as prose for facility managers', () => {
  // The names Google's own screens use are the reader's only way to find the control; they are quoted exactly and are not ours to reword.
  const googleNames = ['Google Drive API', 'OAuth consent screen', 'OAuth client ID', 'Authorized JavaScript origins', 'Authorized redirect URIs'];
  const proseOnly = googleNames.reduce((t, name) => t.split(name).join(' '), chapterText);

  test('none of the words CLAUDE.md bans from prose appears', () => {
    for (const word of ['CRUD', 'schema', 'join table', 'denormalized', 'boolean', 'modal', 'foreign key', 'token', 'API', 'OAuth', 'endpoint', 'adapter', 'hash', 'sync engine']) {
      assert.ok(!new RegExp('\\b' + word + '\\b', 'i').test(proseOnly), 'banned word: ' + word);
    }
  });

  test('the Google names that are quoted are the ones Google\'s screens use, and are the only exceptions', () => {
    const rest = chapterText;
    for (const name of googleNames) assert.ok(rest.includes(name), name);
    assert.ok(!/OAuth/.test(proseOnly));
  });

  test('the chapter is built like the others: a number, an objectives block, a check-yourself block and the pager', () => {
    assert.match(chapter, /<body data-chapter="device-sync\.html">/);
    assert.match(chapter, /<p class="ch-kicker">Chapter 15<\/p>/);
    assert.ok(chapter.includes('class="learn-box"'));
    assert.ok(chapter.includes('id="what-youll-learn"'));
    assert.ok(chapter.includes('id="check-yourself"'));
    assert.ok(chapter.includes('<nav class="pager" id="pager">'));
    assert.ok(chapter.includes('<script src="manual.js?v='));
  });

  test('every section the plan asks for is there, in order, each with its id', () => {
    // Changed with the folder connection (deliberately): the two ways come first, then the folder on a PC and on a tablet, then the
    // Google Drive way for advanced use (with the Client ID), then the set-up that both share.
    const ids = ['what-it-does', 'choose-way', 'know-first', 'where-data-goes', 'before-you-start', 'folder-pc', 'folder-tablet', 'google-direct', 'client-id', 'set-up', 'join', 'passphrase', 'everyday', 'indicator', 'waiting-for-files', 'progress', 'reconnect', 'update-waits', 'which-data-to-keep', 'attached-files', 'other-actions', 'clear-restore', 'change-passphrase', 'reset-cloud', 'turn-off', 'not-synced', 'problems', 'problems-folder', 'forgot-passphrase', 'remove-access', 'limits', 'check-yourself'];
    let at = -1;
    for (const id of ids) {
      const i = chapter.indexOf('id="' + id + '"');
      assert.ok(i > at, id + ' is missing or out of order');
      at = i;
    }
  });

  test('every link inside the manual and every anchor goes somewhere, in this chapter and in the pages that link to it', () => {
    const pages = ['docs/manual/device-sync.html', 'docs/manual/glossary-faq.html', 'docs/manual/rough-edges.html', 'docs/manual/settings-admin.html', 'docs/manual/backups-exports.html', 'docs/manual/big-ideas.html', 'docs/manual/getting-started.html', 'docs/manual/projects.html', 'docs/manual/index.html'];
    let toChapter = 0;
    for (const page of pages) {
      const html = read(page);
      const hrefs = [...html.matchAll(/href="([^"#?]+)(?:\?[^"#]*)?(#[^"]*)?"/g)].map((m) => [m[1], m[2]]).filter(([h]) => !/^https?:|^mailto:/.test(h));
      for (const [href, hash] of hrefs) {
        if (href.endsWith('.css')) continue;
        const target = path.join(REPO, 'docs', 'manual', href);
        assert.ok(fs.existsSync(target), page + ': ' + href + ' does not exist');
        if (href === 'device-sync.html') toChapter++;
        if (hash && target.endsWith('.html')) assert.ok(fs.readFileSync(target, 'utf8').includes('id="' + hash.slice(1) + '"'), page + ': ' + href + hash + ' has no such anchor');
      }
      for (const id of [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1])) assert.ok(html.includes('id="' + id + '"'), page + ': #' + id);
    }
    assert.ok(toChapter >= 10, 'the other pages link to the chapter');
    for (const rel of ['README.md', 'docs/index.html']) {
      const text = read(rel);
      for (const m of text.matchAll(/(?:\.\.\/|\/docs\/|^|["(])((?:docs\/)?manual\/device-sync\.html)(#[A-Za-z0-9_-]+)?/g)) {
        if (m[2]) assert.ok(chapter.includes('id="' + m[2].slice(1) + '"'), rel + ': device-sync.html' + m[2]);
      }
    }
    assert.ok(fs.existsSync(path.join(REPO, 'docs', 'manual', 'device-sync.html')));
  });
});

describe('the manual, the README and the release notes point to the chapter', () => {
  const chapters = [...manualJs.matchAll(/\{ num: (\d+), file: '([^']+)'/g)].map((m) => ({ num: Number(m[1]), file: m[2] }));

  test('the contents list it right after the backups chapter, and the pages after it are numbered on', () => {
    const i = chapters.findIndex((c) => c.file === 'device-sync.html');
    assert.ok(i > 0, 'the contents do not list the chapter');
    assert.equal(chapters[i - 1].file, 'backups-exports.html');
    assert.equal(chapters[i].num, 15);
    assert.match(manualJs, /file: 'device-sync\.html', title: 'Device Sync'/);
    for (const c of chapters.slice(i + 1)) assert.match(read('docs/manual/' + c.file), new RegExp('<p class="ch-kicker">Chapter ' + c.num + '\\b'), c.file);
    const pages = fs.readdirSync(path.join(REPO, 'docs', 'manual')).filter((f) => f.endsWith('.html') && f !== 'index.html');
    assert.equal(chapters.length, pages.length);
    assert.match(manualJs, new RegExp('all ' + (pages.length + 1) + ' manual pages'));
  });

  test('the hub, the glossary, the FAQ, the Settings chapter and the rough edges say it', () => {
    assert.match(read('docs/manual/index.html'), /href="device-sync\.html#set-up"/);
    const glossary = read('docs/manual/glossary-faq.html');
    for (const id of ['t-device-sync', 't-passphrase', 't-google-client-id']) assert.ok(glossary.includes('id="' + id + '"'), id);
    assert.ok(textOf(glossary).includes('How do I see the same data on my PC and my tablet?'));
    assert.match(glossary, /device-sync\.html#set-up/);
    assert.ok(read('docs/manual/rough-edges.html').includes('id="device-sync-limits"'));
    assert.ok(read('docs/manual/settings-admin.html').includes('id="device-sync"'));
  });

  test('the README has a Device Sync entry in its features and its own section, and the release notes have one card', () => {
    const readme = read('README.md');
    assert.match(readme, /^## Device Sync$/m);
    assert.match(readme, /^- \*\*Optional: Device Sync/m);
    assert.match(readme, /docs\/manual\/device-sync\.html#set-up/);
    assert.match(readme, /Clear All Data does not reach the other devices/);
    const index = read('docs/index.html');
    assert.equal((index.match(/<h3>[^<]*1\.17\.0<\/h3>/g) || []).length, 1, 'exactly one Highlights card for 1.17.0');
    assert.match(index, /manual\/device-sync\.html/);
    assert.ok(!/In detail[\s\S]{0,40}device-sync/i.test(index), 'no In detail block');
    assert.ok(!/screenshots\/[^"]*sync/i.test(index), 'no screenshot for Device Sync');
  });

  test('no page still says that a backup file is the only way to move data between devices', () => {
    const pages = ['README.md'].concat(fs.readdirSync(path.join(REPO, 'docs', 'manual')).filter((f) => f.endsWith('.html')).map((f) => 'docs/manual/' + f));
    for (const page of pages) {
      const text = textOf(read(page));
      assert.ok(!/the only way to move (your )?data/i.test(text), page + ' still says "the only way to move data"');
      assert.ok(!/there is no sync\b/i.test(text), page + ' still says "there is no sync"');
      assert.ok(!/no accounts, no cloud/i.test(text), page + ' still says "no accounts, no cloud"');
      assert.ok(!/no automatic background sync happening anywhere/i.test(text), page + ' still says there is no automatic sync');
    }
  });
});
