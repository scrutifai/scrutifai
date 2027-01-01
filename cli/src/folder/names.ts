// The names of the files and folders Open folder makes on the PC (folder/copy.ts). Every name comes from the server,
// which holds what agents saved, so each one is cleaned before it becomes a file or a folder.
//
// `cleanName` is the rule of the desktop app's downloads (desktop/src/downloads.js `safeName`), kept equal by a test
// (test/folder-names.test.ts): only the last part of a name, no sign Windows cannot keep, no sign that is not printed,
// no sign that turns the reading direction of a name around, no dot or space at the end, not a device's name, and at
// most 180 signs. A cleaned name is one plain file name on Windows, Linux and macOS: never a path, never `.` or `..`.

const MAX_NAME = 180;
const MAX_ENDING = 20;
export const NO_NAME = 'download';

const NOT_IN_A_NAME = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"|?*]/g;
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

/** The name a file or a folder is kept under. `empty`: the name when nothing is left of it. */
export function cleanName(name: unknown, empty: string = NO_NAME): string {
  let n = typeof name === 'string' ? name : '';
  n = (n.split(/[\\/]/).pop() ?? '').replace(NOT_IN_A_NAME, '_').trim().replace(/[. ]+$/, '');
  if (!n) return empty;
  if (DEVICE.test(n)) n = `_${n}`;
  if (n.length > MAX_NAME) {
    const dot = n.lastIndexOf('.');
    const ending = dot > 0 && n.length - dot <= MAX_ENDING ? n.slice(dot) : '';
    n = n.slice(0, MAX_NAME - ending.length).replace(/[. ]+$/, '') + ending;
  }
  return n;
}

/** `name` with a number, as a download whose name is taken gets one: "report (2).pdf". `folder`: a folder's name has
 *  no ending, so the number goes at its end ("Team v1.2 (2)"). */
export function numbered(name: string, n: number, folder = false): string {
  if (n <= 1) return name;
  const dot = folder ? -1 : name.lastIndexOf('.');
  const [stem, ending] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  return `${stem} (${n})${ending}`;
}

/** How two names are compared on a PC that takes Report.pdf and report.pdf for one file (Windows, macOS). */
export function nameKey(path: string): string {
  return path.normalize('NFC').toLowerCase();
}
