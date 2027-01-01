// The names Open folder gives the files and folders it makes (src/folder/names.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { cleanName, nameKey, numbered } from '../src/folder/names.ts';

const NAMES = [
  'report.pdf', 'Screenshot from 2026-12-31 10:22:33?.png', '../../evil.txt', '..\\..\\evil.txt', 'a/b/c.txt', '..', '.', '', '   ',
  'con', 'CON.txt', 'nul', 'com1.log', 'LPT¹', 'aux.tar.gz', 'console.txt', 'name.', 'name ', 'name. . .', ' lead ',
  'invoice\u202Efdp.exe', 'a\u2066b\u2069c', 'tab\there', 'bell\u0007', 'x<y>z|w"q*', 'C:\\Windows\\System32\\cmd.exe', '/etc/passwd',
  'تقرير نهائي.docx', 'L1·W1', '.gitignore', '...hidden', `${'a'.repeat(300)}.blend`, `${'a'.repeat(300)}`, `${'a'.repeat(170)}.${'b'.repeat(40)}`,
  'Team, v1.2 (final)', 'x'.repeat(180), 'x'.repeat(181), 7, null, undefined, {},
];

test('a cleaned name is one plain file name: never a path, never a device, never a turned-around name', () => {
  for (const raw of NAMES) {
    const n = cleanName(raw);
    assert.ok(n.length > 0 && n.length <= 180, String(raw));
    assert.ok(!/[\\/<>:"|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(n), `${String(raw)} -> ${n}`);
    assert.ok(n !== '.' && n !== '..' && !/[. ]$/.test(n), `${String(raw)} -> ${n}`);
    assert.ok(!/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(n), `${String(raw)} -> ${n}`);
    assert.equal(cleanName(n), n, 'cleaning a clean name changes nothing');
  }
  assert.equal(cleanName('../../evil.txt'), 'evil.txt');
  assert.equal(cleanName('C:\\Windows\\System32\\cmd.exe'), 'cmd.exe');
  assert.equal(cleanName('Screenshot from 2026-12-31 10:22:33?.png'), 'Screenshot from 2026-12-31 10_22_33_.png');
  assert.equal(cleanName('invoice\u202Efdp.exe'), 'invoice_fdp.exe');
  assert.equal(cleanName('con'), '_con');
  assert.equal(cleanName('..'), 'download');
  assert.equal(cleanName('', 'Team'), 'Team');
  assert.equal(cleanName('...', ''), '');
  assert.equal(cleanName('تقرير نهائي.docx'), 'تقرير نهائي.docx');
  assert.equal(cleanName(`${'a'.repeat(300)}.blend`), `${'a'.repeat(174)}.blend`);
});

test('the rule is the desktop app\'s own rule for a downloaded file', () => {
  const file = fileURLToPath(new URL('../../desktop/src/downloads.js', import.meta.url));
  assert.ok(existsSync(file), 'desktop/src/downloads.js is in this repository');
  const { safeName } = createRequire(import.meta.url)(file) as { safeName: (name: unknown) => string };
  for (const raw of NAMES) assert.equal(cleanName(raw), safeName(raw), String(raw));
});

test('a name that is taken gets a number before its ending, a folder at its end', () => {
  assert.equal(numbered('report.pdf', 1), 'report.pdf');
  assert.equal(numbered('report.pdf', 2), 'report (2).pdf');
  assert.equal(numbered('archive.tar.gz', 3), 'archive.tar (3).gz');
  assert.equal(numbered('README', 2), 'README (2)');
  assert.equal(numbered('.gitignore', 2), '.gitignore (2)');
  assert.equal(numbered('Team v1.2', 2, true), 'Team v1.2 (2)');
  assert.equal(cleanName(numbered('report.pdf', 999)), 'report (999).pdf');
});

test('names that Windows takes for one file have one key', () => {
  assert.equal(nameKey('Lead/Report.PDF'), nameKey('lead/report.pdf'));
  assert.equal(nameKey('caf\u00e9.txt'), nameKey('cafe\u0301.txt'));
  assert.notEqual(nameKey('a.txt'), nameKey('b.txt'));
});
