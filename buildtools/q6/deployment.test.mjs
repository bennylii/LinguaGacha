import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { stage_app, staged_entries } from "./electron.mjs";

it("uses the same deployment file selection for accounting and staging", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "q6-staging-"));
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  try {
    await mkdir(path.join(source, "resources", "empty"), { recursive: true });
    await mkdir(path.join(source, "locales"));
    await mkdir(path.join(source, "userdata"));
    await mkdir(target);
    const files = ["app.exe", "version.txt", "host.dll", "locales/en.pak", "resources/app.asar"];
    for (const name of [...files, "ignored.md", "userdata/config.json"]) {
      await writeFile(path.join(source, name), name);
    }
    const selected = [];
    for await (const { relative, directory } of staged_entries(source)) {
      if (!directory) selected.push(relative.replaceAll("\\", "/"));
    }
    expect(selected.sort()).toEqual(files.toSorted());
    const staged = await stage_app(source, target);
    expect((await readdir(staged)).sort()).toEqual([
      "app.exe",
      "host.dll",
      "locales",
      "resources",
      "version.txt",
    ]);
    expect(await readdir(path.join(staged, "resources", "empty"))).toEqual([]);
    for (const name of files) expect(await readFile(path.join(staged, name), "utf8")).toBe(name);
  } finally {
    await rm(root, { recursive: true });
  }
});
