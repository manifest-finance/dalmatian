// Writing a snapshot to a reload directory, in the layout the engine's reload poller reads:
//
//   <dir>/<version>/monitors/*.json
//   <dir>/<version>/triggers/*.json
//   <dir>/<version>/triggers/scripts/lookout_notify.py
//   <dir>/<version>/triggers/scripts/eoa_approval.py   only when an eoa_approval monitor compiled
//   <dir>/CURRENT                                      the active version name and a newline
//
// Safety rules:
// - Publishers coordinate through <dir>/.publish.lock, created with O_CREAT|O_EXCL. A second publisher fails
//   instead of interleaving. A lock left by a crashed process must be removed by hand after checking.
// - Under the lock, CURRENT must still name the version the snapshot was compiled against, so a publisher can
//   never roll CURRENT back or skip a version another publisher wrote.
// - The version directory is built in a fresh mkdtemp directory (unpredictable name, created exclusively),
//   every file is created with O_EXCL (an existing file or symlink at that path fails the write instead of
//   being followed), and the finished directory is renamed into place. Only that staging directory, which
//   this call created, is ever removed.
// - CURRENT is replaced by renaming a uniquely named, exclusively created temporary file over it. CURRENT
//   itself must be a regular file; a symlink is refused.
// - If CURRENT cannot be switched after the version directory is in place, that directory (which this call
//   created, under the lock, and CURRENT does not name) is removed so the next publish can reuse the version.
//   When CURRENT cannot be read back to confirm that, nothing is removed and the error names the orphan.
// - A held lock is reported without following it: the holder is read only from a regular file, opened with
//   O_NOFOLLOW.
// - Snapshot file paths are checked against the layout, so nothing can be written outside the version
//   directory.
//
// This module does I/O and is used by the local CLI; the compiler itself stays pure.

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";

import type { Snapshot } from "./types.js";

const VERSION = /^v[1-9][0-9]*$/;
const FILE_PATH = /^(?:monitors|triggers|triggers\/scripts)\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const LOCK_FILE = ".publish.lock";

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Creates `path` exclusively (never through an existing file or symlink) and writes it durably. */
function writeExclusive(path: string, contents: string): void {
  const fd = openSync(path, "wx", 0o644);
  try {
    writeSync(fd, contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Who holds the lock, for the error message. Reads at most 256 bytes, and only from a regular file opened with
 * O_NOFOLLOW (and O_NONBLOCK, so a FIFO planted there cannot hang the publisher); anything else is "unknown".
 * The opened descriptor itself is checked with fstat before reading, so a swap between the lstat and the open
 * cannot redirect the read.
 */
function lockHolder(lock: string, hooks: PublishHooks): string {
  let holder = "";
  try {
    if (lstatSync(lock).isFile()) {
      hooks.beforeLockOpen?.();
      const fd = openSync(lock, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(fd).isFile()) throw new Error("lock is not a regular file");
        const buf = Buffer.alloc(256);
        holder = buf
          .subarray(0, readSync(fd, buf, 0, buf.length, null))
          .toString("utf8")
          .trim();
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    /* unreadable or replaced lock: report it as held by an unknown holder */
  }
  return holder;
}

/** Test seams for the publisher's race and failure paths. */
export interface PublishHooks {
  /** Runs between the lock's lstat and its open, when reporting a held lock. */
  beforeLockOpen?: () => void;
  /** Runs just before CURRENT is switched, after the version directory is in place. */
  beforeCurrentSwap?: (tmp: string) => void;
  /** Runs after an orphaned version is moved into quarantine, before the quarantine is deleted. */
  beforeOrphanDelete?: (quarantine: string) => void;
}

/** The version named by <dir>/CURRENT, or null when nothing has been published. */
export function readCurrentVersion(dir: string): string | null {
  const file = join(dir, "CURRENT");
  const st = lstatOrNull(file);
  if (st === null) return null;
  if (!st.isFile()) throw new Error(`${file} is not a regular file; refusing to read through it`);
  const version = readFileSync(file, "utf8").trim();
  if (!VERSION.test(version)) throw new Error(`${file} names ${JSON.stringify(version)}, not a version v<N>`);
  return version;
}

/**
 * The monitor files of a published version (`monitors/*.json`, keyed by that path), for the compiler to see
 * which function declarations are live (declarations.ts, liveFunctions). Only regular files are read; a symlink
 * or anything else in that directory is skipped, as is a version directory that is not there.
 */
export function readPublishedMonitors(dir: string, version: string): Record<string, string> {
  if (!VERSION.test(version)) throw new Error(`${JSON.stringify(version)} is not a version v<N>`);
  const monitors = join(dir, version, "monitors");
  const st = lstatOrNull(monitors);
  if (st === null || !st.isDirectory()) return {};
  const out: Record<string, string> = {};
  for (const name of readdirSync(monitors).sort()) {
    const path = `monitors/${name}`;
    if (!FILE_PATH.test(path) || !name.endsWith(".json") || !lstatOrNull(join(monitors, name))?.isFile()) continue;
    let fd: number;
    try {
      fd = openSync(join(monitors, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (e) {
      // Replaced by a symlink (ELOOP) or removed since the lstat: not a file this reads.
      if (["ELOOP", "ENOENT"].includes((e as NodeJS.ErrnoException).code ?? "")) continue;
      throw e;
    }
    try {
      if (fstatSync(fd).isFile()) out[path] = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }
  return out;
}

/**
 * After a failed CURRENT switch: removes the version directory this call created, once CURRENT is confirmed not
 * to name it. Returns what happened, for the error message.
 */
function recoverOrphan(root: string, target: string, snapshot: Snapshot, hooks: PublishHooks): string {
  let current: string | null;
  try {
    current = readCurrentVersion(root);
  } catch (e) {
    return `CURRENT cannot be read back (${(e as Error).message}), so ${target} was left in place; check CURRENT, then remove ${target} by hand before publishing ${snapshot.version} again`;
  }
  if (current === snapshot.version) {
    return `CURRENT does name ${snapshot.version}, so the version is live`;
  }
  // Where the orphan is now: the target until the move into quarantine succeeds, then the quarantined copy.
  let orphan = target;
  try {
    const aside = mkdtempSync(join(root, `.orphan-${snapshot.version}-`));
    renameSync(target, join(aside, snapshot.version));
    orphan = join(aside, snapshot.version);
    hooks.beforeOrphanDelete?.(aside);
    rmSync(aside, { recursive: true, force: true });
    return `CURRENT still names ${current ?? "nothing"}; removed the unpublished ${target}`;
  } catch (e) {
    const next =
      orphan === target
        ? `remove it by hand before publishing ${snapshot.version} again`
        : `${snapshot.version} can be published again; remove the quarantined copy by hand`;
    return `CURRENT still names ${current ?? "nothing"}, but the orphaned version at ${orphan} could not be removed (${(e as Error).message}); ${next}`;
  }
}

export function publishSnapshot(dir: string, snapshot: Snapshot, hooks: PublishHooks = {}): string {
  if (!VERSION.test(snapshot.version))
    throw new Error(`snapshot version ${JSON.stringify(snapshot.version)} is invalid`);
  for (const path of Object.keys(snapshot.files)) {
    if (!FILE_PATH.test(path) || path.includes("..")) {
      throw new Error(`snapshot file path ${JSON.stringify(path)} is outside the snapshot layout`);
    }
  }

  mkdirSync(dir, { recursive: true });
  const root = realpathSync(dir);
  if (!lstatSync(root).isDirectory()) throw new Error(`${dir} is not a directory`);

  const lock = join(root, LOCK_FILE);
  let lockFd: number;
  try {
    lockFd = openSync(lock, "wx", 0o644);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const holder = lockHolder(lock, hooks);
    throw new Error(
      `another publisher holds ${lock} (${holder || "unknown holder"}); remove it only if that process has exited`,
    );
  }

  try {
    writeSync(lockFd, `pid ${process.pid} at ${new Date().toISOString()}\n`);

    const current = readCurrentVersion(root);
    if (current !== snapshot.previousVersion) {
      throw new Error(
        `CURRENT is ${current ?? "unset"} but the snapshot was compiled against ${snapshot.previousVersion ?? "nothing"}; recompile`,
      );
    }
    const target = join(root, snapshot.version);
    if (lstatOrNull(target) !== null) {
      throw new Error(`${target} already exists; snapshot versions are never overwritten`);
    }

    const staging = mkdtempSync(join(root, `.staging-${snapshot.version}-`));
    try {
      mkdirSync(join(staging, "monitors"));
      mkdirSync(join(staging, "triggers", "scripts"), { recursive: true });
      for (const [path, contents] of Object.entries(snapshot.files)) {
        const file = join(staging, path);
        mkdirSync(dirname(file), { recursive: true });
        writeExclusive(file, contents);
      }
      chmodSync(staging, 0o755);
      renameSync(staging, target);
    } catch (e) {
      rmSync(staging, { recursive: true, force: true });
      throw e;
    }

    const tmp = join(root, `.CURRENT-${randomUUID()}`);
    try {
      hooks.beforeCurrentSwap?.(tmp);
      writeExclusive(tmp, `${snapshot.version}\n`);
      renameSync(tmp, join(root, "CURRENT"));
    } catch (e) {
      // Cleanup of the temporary file must not stop the orphan recovery, so its failure is only reported.
      let leftover = "";
      try {
        rmSync(tmp, { force: true });
      } catch (cleanup) {
        leftover = `; the temporary file ${tmp} could not be removed (${(cleanup as Error).message})`;
      }
      const recovery = recoverOrphan(root, target, snapshot, hooks);
      throw new Error(`could not switch CURRENT to ${snapshot.version}: ${recovery}${leftover}`, { cause: e });
    }
    return target;
  } finally {
    closeSync(lockFd);
    unlinkSync(lock);
  }
}
