// Open folder, the last step: show one folder in the PC's file manager.
//
// Only a folder is ever opened. The file manager is not handed a path at all: it is started inside the folder and
// told to show "the folder you are in" (`.`). A place that is not a folder cannot be started in, so nothing is
// shown then, and no file can be opened or run this way, whatever its name is. A folder's name can hold a comma, a
// space or a sign the file manager's own command line would read as more than a name: it never sees the name.
//
// Windows: Explorer, by its full path in the Windows folder. Linux: xdg-open, which every desktop has, by its full
// path on PATH. macOS: open. No shell on any of them.
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { win32 } from 'node:path';
import { childEnv, systemRoot, type Ctx } from '../env.ts';

/** The program that shows a folder, or null when this PC has none. */
export function folderProgram(ctx: Pick<Ctx, 'platform' | 'env' | 'which'>): string | null {
  if (ctx.platform === 'win32') return win32.join(systemRoot(ctx.env), 'explorer.exe');
  if (ctx.platform === 'darwin') return '/usr/bin/open';
  return ctx.which('xdg-open');
}

/** How long the program is watched for a failure. Explorer and most file managers hand the folder to a program
 *  that already runs and end at once. One that is still running after this is the window itself. */
const WATCH_MS = 3000;

export type Starter = (file: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<number | null>;

/** Start a program apart from this window and leave it running. Gives its exit code when it ended within
 *  `WATCH_MS`, null when it still runs, -1 when it could not be started. */
export const startApart: Starter = (file, args, o) => new Promise((resolve) => {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(file, args, { cwd: o.cwd, env: o.env, stdio: 'ignore', detached: true, windowsHide: false, shell: false });
  } catch { resolve(-1); return; }
  const timer = setTimeout(() => resolve(null), WATCH_MS);
  child.once('error', () => { clearTimeout(timer); resolve(-1); });
  child.once('exit', (code) => { clearTimeout(timer); resolve(code ?? -1); });
  child.unref();
});

/** Show `dir` in the file manager. True when the file manager took it. `dir` must be a real folder: a file, a link
 *  or a place that is not there is never handed on. */
export async function showFolder(ctx: Pick<Ctx, 'platform' | 'env' | 'which'>, dir: string, start: Starter = startApart): Promise<boolean> {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
  } catch { return false; }
  const file = folderProgram(ctx);
  if (!file) return false;
  const code = await start(file, ['.'], { cwd: dir, env: childEnv(ctx.env) });
  // Explorer ends with 1 also when it showed the folder, so on Windows only a start that failed counts as a failure.
  return ctx.platform === 'win32' ? code !== -1 : code === null || code === 0;
}
