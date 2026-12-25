export const CAPTURE_BRIEF = "brief-capture.json", CAPTURE_BRIEF_V2 = "brief-capture-v2.json";
export const BRIEF_CACHE_BYTES = 32 * 1024;

export function isLegacyCaptureTemp(name: string): boolean {
  return /^brief-capture(?:-v2)?\.json\.[1-9]\d*\.[0-9a-f]{16}\.tmp$/.test(name);
}
