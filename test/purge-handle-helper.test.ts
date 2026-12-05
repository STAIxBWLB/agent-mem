import "./home.ts";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { purgeHandleIdentity, parseLinuxHandleHelperOutput, renderPurgeHandleHelper, renderPurgeHandleHelperInstructions, runLinuxHandleHelper, validatePurgeHandleHelper } from "../src/memory/purge-handle-helper.ts";

test("embedded helper validates identities and prints no target details", () => {
  const script = renderPurgeHandleHelper();
  expect(script.startsWith("#!/bin/sh\nset -eu\n")).toBe(true);
  expect(script).toContain("/usr/bin/stat -L -c '%d:%i'");
  expect(script).toContain("/usr/bin/ls -A --");
  expect(script).not.toContain("readlink");
  expect(script).not.toContain("cat ");
  expect(createHash("sha256").update(script).digest("hex")).toMatch(/^[a-f0-9]{64}$/);
  const instructions = renderPurgeHandleHelperInstructions("fixture_user")!;
  expect(instructions.startsWith(script)).toBe(true);
  expect(instructions.slice(script.length)).toStartWith("# Sudoers entry:");
  expect(instructions).toContain("fixture_user ALL=(root) NOPASSWD: /usr/local/libexec/amem-purge-handles");
  expect(renderPurgeHandleHelperInstructions("invalid user")).toBeUndefined();
  const invalid = spawnSync("/bin/sh", ["-c", script, "purge-helper", "bad-id"], {
    encoding: "utf8", timeout: 3000, maxBuffer: 4096,
  });
  expect(invalid.status).toBe(0);
  expect(invalid.stdout).toBe("incomplete\n");
  expect(invalid.stderr).toBe("");
});

test("helper proof output is exact and status-bound", () => {
  expect(parseLinuxHandleHelperOutput("no-match\n", "", 0)).toBe("no-match");
  expect(parseLinuxHandleHelperOutput("match\n", "", 0)).toBe("match");
  expect(parseLinuxHandleHelperOutput("incomplete\n", "", 0)).toBe("incomplete");
  for (const stdout of ["no-match", "no-match\n\n", " no-match\n", "unexpected\n"]) {
    expect(parseLinuxHandleHelperOutput(stdout, "", 0)).toBe("incomplete");
  }
  expect(parseLinuxHandleHelperOutput("no-match\n", " ", 0)).toBe("incomplete");
  expect(parseLinuxHandleHelperOutput("no-match\n", "", 1)).toBe("incomplete");
});

test.skipIf(process.platform !== "linux")("embedded helper reports a readable predecessor descriptor without exposing its name", () => {
  const dir = mkdtempSync(join(tmpdir(), "amem-purge-helper-match-"));
  const file = join(dir, "private-fixture-name");
  try {
    writeFileSync(file, "fixture", { mode: 0o600 });
    const identity = purgeHandleIdentity(lstatSync(file, { bigint: true }));
    const fd = openSync(file, "r");
    try {
      const found = spawnSync("/bin/sh", ["-c", renderPurgeHandleHelper(), "purge-helper", identity], {
        encoding: "utf8", timeout: 5000, maxBuffer: 4096,
      });
      expect(found.status).toBe(0);
      expect(found.stdout).toBe("match\n");
      expect(found.stderr).toBe("");
    } finally { closeSync(fd); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("helper rechecks vanished descriptors and skips a process that exits mid-scan", () => {
  const dir = mkdtempSync(join(tmpdir(), "amem-purge-helper-vanish-"));
  try {
    const target = join(dir, "fixture");
    writeFileSync(target, "fixture");
    for (const pid of ["100", "200"]) {
      mkdirSync(join(dir, pid, "fd"), { recursive: true });
      symlinkSync(target, join(dir, pid, "fd", "0"));
    }
    symlinkSync(target, join(dir, "100", "fd", "1"));
    mkdirSync(join(dir, "300", "fd"), { recursive: true });
    for (let fd = 0; fd < 2048; fd++) symlinkSync(target, join(dir, "300", "fd", String(fd)));
    const script = renderPurgeHandleHelper()
      .replace("for proc in /proc/[0-9]*", 'for proc in "$PURGE_TEST_PROC"/[0-9]*')
      .replace("    complete=1", `    if [ "$attempt" -eq 1 ]; then
      case "$proc" in
        */100) /usr/bin/unlink "$proc/fd/0" ;;
        */200) /usr/bin/unlink "$proc/fd/0"; /usr/bin/rmdir "$proc/fd" "$proc" ;;
      esac
    fi
    printf '%s\\n' "$#" >> "$PURGE_TEST_PROC/batches"
    complete=1`);
    const result = spawnSync("/bin/sh", ["-c", script, "purge-helper", "0:0"], {
      env: { PURGE_TEST_PROC: dir }, encoding: "utf8", timeout: 5000, maxBuffer: 4096,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("no-match\n");
    expect(result.stderr).toBe("");
    expect(readFileSync(join(dir, "batches"), "utf8").trim().split("\n")).toEqual(["2", "1", "1", "2048"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("bigint stat identity matches the helper's GNU stat format", () => {
  const dir = mkdtempSync(join(tmpdir(), "amem-purge-helper-id-"));
  const file = join(dir, "fixture");
  try {
    writeFileSync(file, "fixture", { mode: 0o600 });
    const native = lstatSync(file, { bigint: true });
    const helperFormat = spawnSync("/usr/bin/stat", ["-L", "-c", "%d:%i", "--", file], { encoding: "utf8" });
    expect(helperFormat.status).toBe(0);
    expect(helperFormat.stderr).toBe("");
    expect(purgeHandleIdentity(native)).toBe(helperFormat.stdout.trim());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux" || !process.env.CI || process.env.GITHUB_ACTIONS !== "true")("sudo verifies a temporary root-owned helper and refuses tampered installs", () => {
  const sudo = "/usr/bin/sudo", available = spawnSync(sudo, ["-n", "true"], { stdio: "ignore", timeout: 3000 });
  if (available.status !== 0) return;

  const temp = mkdtempSync(join(tmpdir(), "amem-purge-helper-install-"));
  const source = join(temp, "helper.sh"), target = join(temp, "target.db");
  let installedDir: string | undefined;
  let installed: string | undefined;
  const administrate = (...args: string[]) =>
    spawnSync(sudo, ["-n", ...args], { encoding: "utf8", timeout: 5000, maxBuffer: 4096 });
  try {
    const made = administrate("/usr/bin/mktemp", "-d", "-p", "/usr/local", "amem-purge-handles-test.XXXXXXXX");
    expect(made.status).toBe(0);
    const directory = made.stdout.trim();
    expect(directory).toMatch(/^\/usr\/local\/amem-purge-handles-test\.[A-Za-z0-9]+$/);
    installedDir = directory;
    installed = join(directory, "amem-purge-handles");
    expect(administrate("/usr/bin/chmod", "0755", directory).status).toBe(0);
    const install = (mode = "0755") => administrate("/usr/bin/install", "-o", "root", "-g", "0", "-m", mode, source, installed!);
    writeFileSync(source, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    expect(install().status).toBe(0);
    expect(validatePurgeHandleHelper(installed)).toBe(false);
    writeFileSync(source, renderPurgeHandleHelper(), { mode: 0o600 });
    expect(install("0775").status).toBe(0);
    expect(validatePurgeHandleHelper(installed)).toBe(false);
    expect(install().status).toBe(0);
    expect(validatePurgeHandleHelper(installed)).toBe(true);

    writeFileSync(target, "target", { mode: 0o600 });
    const ids = new Set([purgeHandleIdentity(lstatSync(target, { bigint: true }))]);
    expect(runLinuxHandleHelper(ids, { helperPath: installed })).toBe("no-match");
    const fd = openSync(target, "r");
    try { expect(runLinuxHandleHelper(ids, { helperPath: installed })).toBe("match"); }
    finally { closeSync(fd); }
  } finally {
    if (installed) administrate("/usr/bin/unlink", installed);
    if (installedDir) expect(administrate("/usr/bin/rmdir", installedDir).status).toBe(0);
    rmSync(temp, { recursive: true, force: true });
  }
}, 60_000);

test("helper refuses an untrusted path", () => {
  const dir = mkdtempSync(join(tmpdir(), "amem-purge-helper-invalid-"));
  try {
    const local = join(dir, "script");
    writeFileSync(local, renderPurgeHandleHelper(), { mode: 0o755 });
    expect(validatePurgeHandleHelper(local)).toBe(false);
    expect(runLinuxHandleHelper(new Set(["1:2"]), { helperPath: local })).toBe("incomplete");
    expect(runLinuxHandleHelper(new Set(["invalid"]), { helperPath: local })).toBe("incomplete");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
