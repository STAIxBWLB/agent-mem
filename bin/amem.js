#!/usr/bin/env -S bun --smol
// Plain JavaScript: refuse Node before it can load TypeScript or bun:sqlite.
// A 1.5.0 prerelease (1.5.0-canary.1) orders below 1.5.0; build metadata (1.5.0+abc) does not.
const version = /^(\d+)\.(\d+)\.(\d+)(-)?/.exec(process.versions.bun ?? "");
if (!version || Number(version[1]) < 1 || (Number(version[1]) === 1 && (Number(version[2]) < 5 || (Number(version[2]) === 5 && Number(version[3]) === 0 && version[4] === "-")))) {
  console.error("amem: Bun >=1.5.0 is required. Install Bun: https://bun.sh");
  process.exit(1);
}
const args = process.argv.slice(2);
if (args[0] === "hook") {
  // This narrow intake must stay fail-open even if loading the optional hook implementation fails.
  try {
    const absoluteStart = performance.timeOrigin + performance.now() - process.uptime() * 1000;
    // Replace this bootstrap before importing stores/policy. One PID, stdin and process group survive;
    // there is no third resident Bun process and the original invocation still owns the wall budget.
    if (!process.execArgv.includes("--smol")) {
      process.execve(process.execPath, [process.execPath, "--smol", ...process.execArgv, import.meta.path, ...args],
        { ...process.env, AMEM_HOOK_BOOT_AT: String(absoluteStart) });
    }
    // Exec-only clock handoff: untrusted inherited values can only shorten via Math.min below.
    // Clear it before any hook/store code or child launch; it cannot select a longer deadline.
    const inheritedStart = Number(process.env.AMEM_HOOK_BOOT_AT);
    delete process.env.AMEM_HOOK_BOOT_AT;
    const now = performance.timeOrigin + performance.now();
    const started = (Number.isFinite(inheritedStart) && inheritedStart > 0 && inheritedStart <= now ? Math.min(absoluteStart, inheritedStart) : absoluteStart) - performance.timeOrigin;
    // One replacement before stdin. A failed exec leaves the same unconsumed pipe for JIT.
    try {
      const { resolveHookRuntime } = await import("../src/hook-runtime.ts");
      const image = resolveHookRuntime();
      if (image) {
        try {
          process.execve(image, [image, ...args], { ...process.env, AMEM_HOOK_BOOT_AT: String(started + performance.timeOrigin) });
        } catch {
          // Bun queues an experimental-API warning even on ENOEXEC. Keep this hook silent
          // without swallowing other warnings or changing the caller's warning handlers.
          for (const listener of process.listeners("warning")) if (listener.name === "onWarning") {
            const forward = warning => {
              if (warning.name !== "ExperimentalWarning" || !warning.message.startsWith("process.execve ")) listener.call(process, warning);
            };
            process.off("warning", listener).on("warning", forward);
            process.nextTick(() => process.off("warning", forward).on("warning", listener));
          }
        }
      }
    } catch { /* No native child ran. Keep the original clock and arguments. */ }
    const { hookMain } = await import("../src/hooks.ts");
    const output = await hookMain(args.slice(1), started);
    if (output) console.log(output);
  } catch { /* Context-only hooks never deny a native action. */ }
} else {
  const { main } = await import("../src/cli.ts");
  await main(args);
}
