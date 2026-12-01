import { lstat, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

// Mechanism check only: do not attach evidence retention to timed runs on this basis.
it.skipIf(process.platform !== "win32")(
  "same-volume hard links preserve sealed output after session-directory removal",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "q6-retention-"));
    const workspace = path.join(root, "workspace");
    const evidence = path.join(root, "evidence");
    const names = ["project_meta.json", "entries.jsonl", "extra.jsonl", "warnings.jsonl"];
    try {
      await mkdir(workspace);
      await mkdir(evidence);
      for (const name of names) {
        const original = path.join(workspace, name);
        const retained = path.join(evidence, name);
        await writeFile(original, JSON.stringify({ fixture: name }) + "\n");
        await link(original, retained);
        expect((await lstat(original)).nlink).toBe(2);
      }
      await rm(workspace, { recursive: true });
      await expect(lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
      for (const name of names) {
        const retained = path.join(evidence, name);
        expect((await lstat(retained)).nlink).toBe(1);
        expect(JSON.parse(await readFile(retained, "utf8"))).toEqual({ fixture: name });
      }
    } finally {
      await rm(root, { recursive: true });
    }
  },
);
