// Strict library consumer. The host has only the public package and the options for its normal sync.
import {
  syncMemory, SyncProgress, type MemoryStore, type SyncOptions,
  type SyncProgressOptions, type SyncProgressSink, type SyncProgressSnapshot,
} from "@staix/agent-mem";

export async function observePlacement(store: MemoryStore, options: SyncOptions, onWait?: () => void) {
  const waits: { start: SyncProgressSnapshot; end: SyncProgressSnapshot; ms: number }[] = [];
  let start: SyncProgressSnapshot | undefined;
  const sink: SyncProgressSink = (snapshot: SyncProgressSnapshot) => {
    if (snapshot.state === "running" && snapshot.lockWait) {
      if (!start) {
        start = snapshot;
        onWait?.();
      }
    } else if (start) {
      // A busy or cancelled terminal snapshot can retain the wait flag.
      waits.push({ start, end: snapshot, ms: snapshot.elapsedMs - start.elapsedMs });
      start = undefined;
    }
  };
  const reporter: SyncProgressOptions = { sink };
  const progress = new SyncProgress(reporter);
  const result = await syncMemory(store, { ...options, progress });
  return { result, waits, pending: start, last: progress.snapshot() };
}
