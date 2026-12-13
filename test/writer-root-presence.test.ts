import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/memory/platform.ts";
import { isProvenRemovedWriterRoot } from "../src/memory/writer-root-presence.ts";

test("#864 S2: only ENOENT below a readable canonical directory proves a removed writer", () => {
  const root=realPath(mkdtempSync(join(tmpdir(),"amem-removed-writer-")));
  try {
    expect(isProvenRemovedWriterRoot(join(root,"gone","nested"))).toBe(true);
    const target=join(root,"target");mkdirSync(target);
    const link=join(root,"link");symlinkSync(target,link);
    expect(isProvenRemovedWriterRoot(join(link,"gone"))).toBe(false);
    const notDirectory=join(root,"file");writeFileSync(notDirectory,"x");
    expect(isProvenRemovedWriterRoot(join(notDirectory,"child"))).toBe(false);
    const dangling=join(root,"dangling");symlinkSync(join(root,"missing-target"),dangling);
    expect(isProvenRemovedWriterRoot(dangling)).toBe(false);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
