export {};
// Private AOT entry. A second cold executable can take longer to start on macOS than the
// entire work budget. The worker uses the parent's image but still has its own process group.
const [role, ...args] = process.argv.slice(2);
if (role === "--capture-worker") {
  const { runWorker } = await import("./session-brief-worker.ts");
  await runWorker();
} else if (role === "hook") {
  try {
    const own = performance.now() - process.uptime() * 1000;
    const boot = Number(process.env.AMEM_HOOK_BOOT_AT);
    delete process.env.AMEM_HOOK_BOOT_AT;
    const started = Number.isFinite(boot) && boot > 0 ? Math.min(own, boot - performance.timeOrigin) : own;
    const { hookMain } = await import("./hooks.ts");
    const output = await hookMain(args, started);
    if (output) console.log(output);
  } catch { /* Hooks never make a host decision. */ }
}
