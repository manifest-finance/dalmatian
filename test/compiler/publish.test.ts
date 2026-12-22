import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  compile,
  LOCK_FILE,
  publishSnapshot,
  readCurrentVersion,
  readPublishedMonitors,
  type Snapshot,
} from "../../src/compiler/index.js";
import { monitor, team } from "./helpers.js";

function snapshot(previousVersion: string | null = null): Snapshot {
  return compile([team("acme", [monitor()])], "ethereum_mainnet", { previousVersion }).snapshot;
}

describe("publishSnapshot", () => {
  let base: string;
  let dir: string;
  let outside: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "lookout-publish-"));
    dir = join(base, "rules");
    outside = join(base, "outside");
    mkdirSync(dir);
    mkdirSync(outside);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("publishes v1 then v2 and leaves no staging or temporary files behind", () => {
    publishSnapshot(dir, snapshot());
    publishSnapshot(dir, snapshot("v1"));
    assert.equal(readCurrentVersion(dir), "v2");
    assert.deepEqual(readdirSync(dir).sort(), ["CURRENT", "v1", "v2"]);
    assert.ok(existsSync(join(dir, "v2/triggers/scripts/lookout_notify.py")));
  });

  it("refuses when CURRENT has moved since the snapshot was compiled", () => {
    publishSnapshot(dir, snapshot());
    publishSnapshot(dir, snapshot("v1"));
    assert.throws(() => publishSnapshot(dir, snapshot("v1")), /CURRENT is v2 but the snapshot was compiled against v1/);
    assert.throws(
      () => publishSnapshot(dir, snapshot()),
      /CURRENT is v2 but the snapshot was compiled against nothing/,
    );
    assert.equal(readCurrentVersion(dir), "v2");
  });

  it("refuses while another publisher holds the lock, and leaves its lock alone", () => {
    writeFileSync(join(dir, LOCK_FILE), "pid 1\n");
    assert.throws(() => publishSnapshot(dir, snapshot()), /another publisher holds .*pid 1/);
    assert.equal(readFileSync(join(dir, LOCK_FILE), "utf8"), "pid 1\n");
    assert.equal(readCurrentVersion(dir), null);
  });

  it("reports a symlinked lock as held without reading or touching its target", () => {
    const secret = join(outside, "secret");
    writeFileSync(secret, "do not read me\n");
    symlinkSync(secret, join(dir, LOCK_FILE));
    assert.throws(
      () => publishSnapshot(dir, snapshot()),
      (e: Error) =>
        /another publisher holds .*\(unknown holder\)/.test(e.message) && !e.message.includes("do not read"),
    );
    assert.ok(lstatSync(join(dir, LOCK_FILE)).isSymbolicLink());
    assert.equal(readFileSync(secret, "utf8"), "do not read me\n");
    assert.equal(readCurrentVersion(dir), null);
  });

  it("removes the version directory when CURRENT cannot be switched, so the version can be published again", () => {
    publishSnapshot(dir, snapshot());
    const next = snapshot("v1");
    assert.throws(
      () =>
        publishSnapshot(dir, next, {
          beforeCurrentSwap: () => {
            throw new Error("disk full");
          },
        }),
      (e: Error) =>
        /could not switch CURRENT to v2: CURRENT still names v1; removed the unpublished .*v2$/.test(e.message) &&
        (e.cause as Error).message === "disk full",
    );
    assert.equal(readCurrentVersion(dir), "v1");
    assert.deepEqual(readdirSync(dir).sort(), ["CURRENT", "v1"]);

    publishSnapshot(dir, next);
    assert.equal(readCurrentVersion(dir), "v2");
    assert.deepEqual(readdirSync(dir).sort(), ["CURRENT", "v1", "v2"]);
  });

  it("still recovers the orphan when the temporary file cannot be cleaned up", () => {
    publishSnapshot(dir, snapshot());
    let tmp = "";
    assert.throws(
      () =>
        publishSnapshot(dir, snapshot("v1"), {
          // A non-empty directory at the temporary name makes the write fail and the cleanup throw.
          beforeCurrentSwap: (t) => {
            tmp = t;
            mkdirSync(join(t, "inner"), { recursive: true });
          },
        }),
      (e: Error) =>
        /CURRENT still names v1; removed the unpublished .*v2; the temporary file .*\.CURRENT-.* could not be removed/.test(
          e.message,
        ),
    );
    assert.ok(!existsSync(join(dir, "v2")));
    assert.equal(readCurrentVersion(dir), "v1");
    rmSync(tmp, { recursive: true });
    publishSnapshot(dir, snapshot("v1"));
    assert.equal(readCurrentVersion(dir), "v2");
  });

  it("reports the quarantine path when the moved orphan cannot be deleted", () => {
    publishSnapshot(dir, snapshot());
    let quarantine = "";
    try {
      assert.throws(
        () =>
          publishSnapshot(dir, snapshot("v1"), {
            beforeCurrentSwap: () => {
              throw new Error("disk full");
            },
            beforeOrphanDelete: (q) => {
              quarantine = q;
              chmodSync(q, 0o500); // its entry for v2 can no longer be removed
            },
          }),
        (e: Error) =>
          e.message.includes(`the orphaned version at ${join(quarantine, "v2")} could not be removed`) &&
          /v2 can be published again; remove the quarantined copy by hand/.test(e.message),
      );
      assert.ok(lstatSync(join(quarantine, "v2")).isDirectory());
      assert.ok(!existsSync(join(dir, "v2")));
    } finally {
      if (quarantine) chmodSync(quarantine, 0o700);
    }
  });

  it("names the orphaned version and leaves it when CURRENT cannot be read back", () => {
    publishSnapshot(dir, snapshot());
    const current = join(dir, "CURRENT");
    assert.throws(
      () =>
        publishSnapshot(dir, snapshot("v1"), {
          // Replace CURRENT with a directory, so the real rename over it fails and it cannot be read back.
          beforeCurrentSwap: () => {
            rmSync(current);
            mkdirSync(current);
          },
        }),
      /could not switch CURRENT to v2: CURRENT cannot be read back .*so .*v2 was left in place; .*remove .*v2 by hand/,
    );
    assert.ok(lstatSync(join(dir, "v2")).isDirectory());
    assert.ok(!readdirSync(dir).some((f) => f.startsWith(".CURRENT-") || f.startsWith(".orphan-")));
    assert.ok(!existsSync(join(dir, LOCK_FILE)));
  });

  it("checks the opened lock descriptor, so a swap after the lstat cannot redirect the read", () => {
    const lock = join(dir, LOCK_FILE);
    const fifo = join(outside, "fifo");
    execFileSync("mkfifo", [fifo]);
    // A writer that keeps data in the FIFO: without the fstat check, the publisher would read it as the holder.
    const writer = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    try {
      writeSync(writer, "planted by the swap\n");
      writeFileSync(lock, "pid 1\n");
      assert.throws(
        () =>
          publishSnapshot(dir, snapshot(), {
            beforeLockOpen: () => {
              rmSync(lock);
              renameSync(fifo, lock);
            },
          }),
        (e: Error) => /another publisher holds .*\(unknown holder\)/.test(e.message) && !e.message.includes("planted"),
      );
    } finally {
      closeSync(writer);
    }
  });

  it("never overwrites an existing version directory", () => {
    mkdirSync(join(dir, "v1"));
    writeFileSync(join(dir, "v1/keep"), "x");
    assert.throws(() => publishSnapshot(dir, snapshot()), /already exists/);
    assert.deepEqual(readdirSync(join(dir, "v1")), ["keep"]);
    assert.ok(!existsSync(join(dir, LOCK_FILE)), "lock released after failure");
  });

  it("does not follow a version-directory symlink planted at the target", () => {
    symlinkSync(outside, join(dir, "v1"));
    assert.throws(() => publishSnapshot(dir, snapshot()), /already exists/);
    assert.deepEqual(readdirSync(outside), []);
  });

  it("refuses a CURRENT that is a symlink instead of reading or writing through it", () => {
    const target = join(outside, "victim");
    writeFileSync(target, "v1\n");
    symlinkSync(target, join(dir, "CURRENT"));
    assert.throws(() => publishSnapshot(dir, snapshot("v1")), /not a regular file/);
    assert.equal(readFileSync(target, "utf8"), "v1\n");
  });

  it("does not write through symlinks at the old predictable temporary names", () => {
    const victim = join(outside, "victim");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, join(dir, "CURRENT.tmp"));
    symlinkSync(outside, join(dir, "v1.tmp"));
    publishSnapshot(dir, snapshot());
    assert.equal(readFileSync(victim, "utf8"), "untouched");
    assert.deepEqual(readdirSync(outside), ["victim"]);
    assert.ok(lstatSync(join(dir, "CURRENT.tmp")).isSymbolicLink(), "unrelated paths are left alone");
    assert.equal(readCurrentVersion(dir), "v1");
  });

  it("rejects snapshot file paths outside the layout", () => {
    for (const path of ["../escape.json", "monitors/../../x.json", "/etc/x", "monitors/a/b.json", "other/x.json"]) {
      const s = snapshot();
      s.files = { ...s.files, [path]: "{}" };
      assert.throws(() => publishSnapshot(dir, s), /outside the snapshot layout/, path);
    }
    assert.deepEqual(readdirSync(dir), []);
  });

  it("reads back a published version's monitor files, and only regular files", () => {
    const s = snapshot();
    publishSnapshot(dir, s);
    const monitors = Object.fromEntries(Object.entries(s.files).filter(([p]) => p.startsWith("monitors/")));
    assert.deepEqual(readPublishedMonitors(dir, "v1"), monitors);
    writeFileSync(join(outside, "secret.json"), "{}");
    symlinkSync(join(outside, "secret.json"), join(dir, "v1/monitors/planted.json"));
    assert.deepEqual(readPublishedMonitors(dir, "v1"), monitors);
    assert.deepEqual(readPublishedMonitors(dir, "v9"), {});
    assert.throws(() => readPublishedMonitors(dir, "../x"), /not a version/);
  });
});
