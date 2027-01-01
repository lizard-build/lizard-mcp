import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// plugins/lizard is what the Claude and Cursor directories install. Both read only that
// folder, so it carries its own copy of the skill: this keeps the copy and the two
// manifests in step.

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const json = (path: string) => JSON.parse(read(path));

describe("plugins/lizard", () => {
  it("ships the same skill as skills/core", () => {
    expect(read("plugins/lizard/skills/lizard-core/SKILL.md")).toBe(read("skills/core/SKILL.md"));
  });
  it("has one name, version and description for Claude and Cursor", () => {
    const claude = json("plugins/lizard/.claude-plugin/plugin.json");
    const cursor = json("plugins/lizard/.cursor-plugin/plugin.json");
    for (const key of ["name", "displayName", "version", "description"]) expect(cursor[key], key).toBe(claude[key]);
    for (const file of [".claude-plugin/marketplace.json", ".cursor-plugin/marketplace.json"]) {
      const [entry] = json(file).plugins;
      expect(entry.name, file).toBe(claude.name);
      expect(entry.description, file).toBe(claude.description);
    }
  });
  it("connects both to the hosted server", () => {
    const servers = { mcpServers: { lizard: { type: "http", url: "https://lizard.build/mcp" } } };
    expect(json("plugins/lizard/.mcp.json")).toEqual(servers);
    expect(json("plugins/lizard/mcp.json")).toEqual(servers);
  });
  // Claude's directory refuses a new plugin that has an image besides its icon, or a text that names one.
  it("has no image but the icon, and no text names one", () => {
    const image = /\.(png|jpe?g|gif|webp|svg|ico)\b/i;
    const files = readdirSync(new URL("../../plugins/lizard", import.meta.url), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `${entry.parentPath}/${entry.name}`);
    expect(files.filter((file) => image.test(file)).map((file) => file.split("plugins/lizard/")[1])).toEqual([".claude-plugin/icon.png"]);
    for (const file of files) if (!image.test(file)) expect(readFileSync(file, "utf8"), file).not.toMatch(image);
  });
});
