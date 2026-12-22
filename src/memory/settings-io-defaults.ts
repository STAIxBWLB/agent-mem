/** Separate the shipped defaults from the operations that load the registry. */
export const IMPORT_FIXED = { maxDirectories: 512, maxEntriesPerDirectory: 512, candidateTextChars: 3000, titleChars: 200 } as const;
export const EXTERNAL_IMPORT_LIMITS = { ...IMPORT_FIXED, maxFiles: 256, maxDepth: 16, maxFileBytes: 1024 * 1024, maxCandidatesPerRun: 100 } as const;

export const INGEST_FIXED = {
  maxBytes: 16 * 1024 * 1024, defaultBytes: 4 * 1024 * 1024, maxFiles: 128, defaultFiles: 32,
  maxCursorBytes: 128 * 1024, maxRecord: 256 * 1024, maxDiscovery: 4096, anchorBytes: 1024,
} as const;
export const INGEST_LIMITS = { maxFiles: INGEST_FIXED.maxFiles, maxRecords: 4096, maxDepth: 8 } as const;
export const SESSION_SNAPSHOT_ROWS = 1000;
export const MAX_CAPTURE_DATABASE_BYTES = 512 * 1024 * 1024;
export const CAPTURE_EXPORT_LIMITS = { maxRows: SESSION_SNAPSHOT_ROWS, maxOutputBytes: 4 * 1024 * 1024 } as const;
