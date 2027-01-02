// The file operations on a Stick's folder (brief task 15). helper.ts runs each one in a child process started as
// the Stick's own uid, so the kernel refuses anything that Stick could not reach itself, and the checks below
// refuse symlinks and paths that leave the folder. The child reads one JSON request on stdin and writes one JSON
// reply on stdout. The source is plain JavaScript kept in a string: the helper never loads code from a Stick's
// home, and this runs with `node -e` from the helper's own bundle.
export const FILEOP_CHILD_SOURCE = String.raw`
"use strict";
const fs = require("node:fs");
const path = require("node:path");
// A file read or written as bytes (a filled form, a pack for a tender, an attachment) may be as large as a chat takes.
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_WHOLE_BYTES = 10 * 1024 * 1024;
const most = (req) => (req.whole === true ? MAX_WHOLE_BYTES : MAX_TEXT_BYTES);
const LEAVES = "path leaves the Stick's folder";

function inside(realHome, real) {
  return real === realHome || real.startsWith(realHome + path.sep);
}

function relativeTarget(home, requested) {
  const target = path.resolve(home, requested);
  const back = path.relative(home, target);
  if (back === "" || back.startsWith("..") || path.isAbsolute(back)) throw new Error(LEAVES);
  return target;
}

function deepestExisting(p) {
  let current = p;
  for (;;) {
    try {
      fs.lstatSync(current);
      return current;
    } catch (error) {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

const ops = {
  read(home, req) {
    const target = relativeTarget(home, req.path);
    const info = fs.statSync(target);
    if (!info.isFile()) throw new Error("not a file");
    if (info.size > most(req)) throw new Error("file is too large to read in one go");
    if (!inside(fs.realpathSync(home), fs.realpathSync(target))) throw new Error(LEAVES);
    return { base64: fs.readFileSync(target).toString("base64") };
  },
  write(home, req) {
    const data = Buffer.from(req.base64, "base64");
    if (data.byteLength > most(req)) throw new Error("content is too large");
    const target = relativeTarget(home, req.path);
    const folder = path.dirname(target);
    // Before anything is created: the nearest existing folder must resolve inside the home.
    if (!inside(fs.realpathSync(home), fs.realpathSync(deepestExisting(folder)))) throw new Error(LEAVES);
    fs.mkdirSync(folder, { recursive: true });
    let current = null;
    try {
      current = fs.lstatSync(target);
    } catch (error) {
      current = null;
    }
    if (current && current.isSymbolicLink()) throw new Error("refuses to write through a symlink");
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
    let fd;
    try {
      fd = fs.openSync(target, flags, 0o600);
    } catch (error) {
      throw new Error(error.code === "ELOOP" ? "refuses to write through a symlink" : error.message);
    }
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    return { bytes: data.byteLength };
  },
  list(home, req) {
    const target = req.path ? relativeTarget(home, req.path) : home;
    // A folder that isn't there yet (attachments/ before the first file) is empty, not a failed tool.
    if (!fs.existsSync(target) && inside(fs.realpathSync(home), fs.realpathSync(deepestExisting(target)))) return { entries: [] };
    if (!inside(fs.realpathSync(home), fs.realpathSync(target))) throw new Error(LEAVES);
    const entries = fs.readdirSync(target, { withFileTypes: true });
    return {
      entries: entries.map((entry) => {
        let info = null;
        try {
          info = fs.lstatSync(path.join(target, entry.name));
        } catch (error) {
          info = null;
        }
        return { name: entry.name, dir: entry.isDirectory(), size: info && info.isFile() ? info.size : 0 };
      }),
    };
  },
};

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  let reply;
  try {
    const req = JSON.parse(input);
    const op = ops[req.op];
    if (!op) throw new Error("unknown operation");
    reply = { ok: true, result: op(req.home, req) };
  } catch (error) {
    reply = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  process.stdout.write(JSON.stringify(reply));
});
`;
