// Tests the tests: puts one deliberate mistake at a time into a copy of the module, and checks that the tests notice.
//   node tools/ci/sabotage.mjs [--json=file]
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const MISTAKES = [
  ["gusts twice as strong", "const double strength = gust * burst * ride.real / ride.made;", "const double strength = 2 * gust * burst * ride.real / ride.made;"],
  ["ground turbulence not fading with height", "const double fade = Clamp(1 - height / std::max(depth, 600.0), 0, 1);", "const double fade = 1;"],
  ["wind shear ignored", "return Clamp(std::max(ellrod, breaking), 0, 0.5);", "return 0;"],
  ["the sim's own gusts not subtracted", "gust *= g_gustShare;", ""],
  ["pushing on the ground", 'if (g_aircraft.onGround) return "On the ground";', ""],
  ["the radar looking the wrong way", "(r.track + (vertical ? 0 : across01 * RADAR_ANGLE)) * DEG", "(r.track + 30 + (vertical ? 0 : across01 * RADAR_ANGLE)) * DEG"],
];

const root = resolve(import.meta.dirname, "../.."), copy = mkdtempSync(join(tmpdir(), "openturb-sabotage-")), file = process.argv.find((a) => a.startsWith("--json="))?.slice(7);
const result = { caught: 0, missed: [], outdated: [] };
try {
  for (const part of ["module", "tools", "PackageDefinitions", "PackageSources/OpenTurbApp/src", "PackageSources/OpenTurbApp/package.json", "PackageSources/OpenTurbApp/package-lock.json"]) cpSync(join(root, part), join(copy, part), { recursive: true });
  const code = join(copy, "module/OpenTurb.cpp"), good = readFileSync(code, "utf8");
  const build = () => execFileSync(process.env.BASH_PATH ?? "bash", ["tools/build-module.sh"], { cwd: copy, stdio: ["ignore", "ignore", "inherit"] });
  const env = { ...process.env, NODE_PATH: join(root, "PackageSources/OpenTurbApp/node_modules") };
  const failure = () => (spawnSync(process.execPath, ["tools/test-all.mjs", "--stop"], { cwd: copy, env, encoding: "utf8" }).stdout.match(/^(?:FAIL|Part) (.*)/m) ?? [])[1];
  build();
  const already = failure();
  if (already) throw new Error(`The tests fail without a mistake too, so this would prove nothing: ${already}`);
  for (const [name, right, wrong] of MISTAKES) {
    if (good.split(right).length !== 2) {
      result.outdated.push(name);
      console.log(`????   ${name}: that line has changed, so update sabotage.mjs`);
      continue;
    }
    writeFileSync(code, good.replace(right, () => wrong));
    build();
    const noticed = failure();
    if (noticed) result.caught++;
    else result.missed.push(name);
    console.log(noticed ? `caught ${name}, by "${noticed}"` : `MISSED ${name}`);
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
if (file) writeFileSync(file, JSON.stringify(result));
process.exitCode = result.missed.length ? 1 : 0;
