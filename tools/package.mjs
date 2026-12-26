// Puts the built files together as a package for the Community folder, the same as Build All In Project in the sim does, without
// the sim.   node tools/package.mjs [folder]     The folder is build/package if left out.
// Only the name of its folder is another one. Never change that again: the sim keeps the settings under it, and people who add a new
// version next to an old one would get twice the turbulence.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, ".."), NAME = "yetty-openturb", FOLDER = "openturb";
const out = join(resolve(process.argv[2] ?? join(root, "build/package")), FOLDER);
const definition = readFileSync(join(root, `PackageDefinitions/${NAME}.xml`), "utf8");
const read = (tag, text = definition) => text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? "";
const version = definition.match(/<AssetPackage Version="([^"]+)"/)[1];

if (existsSync(out)) rmSync(out, { recursive: true });
const groups = [...definition.matchAll(/<AssetGroup Name="[^"]*">[\s\S]*?<\/AssetGroup>/g)].map(([text]) => [read("AssetDir", text), read("OutputDir", text)]);
for (const [from, to] of groups) {
  const source = join(root, from.replaceAll("\\", "/"));
  if (!existsSync(source) || !readdirSync(source).length) throw new Error(`Nothing in ${from}. Build the app and the module first.`);
  mkdirSync(dirname(join(out, to)), { recursive: true });
  cpSync(source, join(out, to.replaceAll("\\", "/")), { recursive: true, preserveTimestamps: true });
}

const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
const content = files.map((file) => {
  const { size, mtimeMs } = statSync(file);
  // Windows time: units of 100 ns since 1601, in whole seconds as the sim writes it. Too large for a number, so it goes in as text below.
  return { path: file.slice(out.length + 1).replaceAll("\\", "/").toLowerCase(), size, date: `${BigInt(Math.floor(mtimeMs / 1000)) * 10000000n + 116444736000000000n}` };
}).sort((a, b) => (a.path < b.path ? -1 : 1));
writeFileSync(join(out, "layout.json"), JSON.stringify({ content }, null, 2).replace(/"date": "(\d+)"/g, '"date": $1'));

const manifest = {
  dependencies: [],
  content_type: read("ContentType"),
  title: read("Title"),
  manufacturer: read("Manufacturer"),
  creator: read("Creator"),
  package_version: version,
  // As written by the sim with SDK 1.8.1
  minimum_game_version: "1.9.37",
  minimum_compatibility_version: "9.35.0.265",
  export_type: "Community",
  builder: "Microsoft Flight Simulator 2024",
  package_order_hint: read("PackageOrderHint"),
  release_notes: { neutral: { LastUpdate: "", OlderHistory: "" } },
  total_package_size: String(content.reduce((sum, file) => sum + file.size, 0)),
};
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`${out}\nOpen Turb ${version}, ${files.length} files`);
