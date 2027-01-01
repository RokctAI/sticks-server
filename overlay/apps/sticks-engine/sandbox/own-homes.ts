// Each Stick's files in the Stick's own folder (found 2027-01-01, on Ray's "Errors check why tools are failing").
//
// Sticks of one space are given one shared ("team") computer, whose home is `team-<hash>` with a folder `bots/<stick id>`
// for each. But everything here is built for one folder a Stick, under a uid of its own, and the engine's own tools (the
// bid pack, the B-BBEE form, email attachments, documents) read and write there. So the file tools looked in one place and
// those tools in another, and no command ran at all. Since then src/helper-computer.ts sends both to the Stick's own
// folder. This moves what was written in the shared home before that, once, when the helper starts: nothing is deleted,
// and where both places have a file of one name, the one in the Stick's own folder stays and the other is left where it is.
import { lstat, mkdir, readdir, rename, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { stickHome } from "./policy.js";

const isFolder = async (path: string): Promise<boolean> => (await lstat(path).catch(() => undefined))?.isDirectory() === true;
const exists = async (path: string): Promise<boolean> => (await lstat(path).catch(() => undefined)) !== undefined;

/** Moves what `to` doesn't have yet. Links are moved as they are and never followed. Returns how many things moved. */
async function moveInto(from: string, to: string): Promise<number> {
  let moved = 0;
  for (const name of await readdir(from)) {
    const [old, own] = [join(from, name), join(to, name)];
    if (!(await exists(own))) {
      await rename(old, own);
      moved += 1;
    } else if ((await isFolder(old)) && (await isFolder(own))) moved += await moveInto(old, own);
  }
  await rmdir(from).catch(() => undefined); // only when nothing is left in it
  return moved;
}

/** `own` gives a folder tree to the Stick it belongs to. Safe to repeat: a second run finds nothing. */
export async function bringHomesApart(root: string, own: (home: string, stickId: string) => Promise<void>): Promise<number> {
  let moved = 0;
  for (const shared of await readdir(root).catch(() => [] as string[])) {
    const bots = join(root, shared, "bots");
    if (!shared.startsWith("team-") || !(await isFolder(join(root, shared))) || !(await isFolder(bots))) continue;
    for (const stickId of await readdir(bots)) {
      try {
        const home = stickHome(root, stickId);
        if (!(await isFolder(join(bots, stickId)))) continue;
        await mkdir(home, { recursive: true, mode: 0o700 });
        if (!(await isFolder(home))) continue;
        moved += await moveInto(join(bots, stickId), home);
        await own(home, stickId);
      } catch (error) {
        console.error(JSON.stringify({ msg: "a Stick's files could not be moved to its own folder", stick: stickId, error: String(error) }));
      }
    }
  }
  return moved;
}
