// Compares Open Turb with turbulence that pilots reported: it is put where and when each report was made, with the forecast of that hour.
//   node tools/accuracy/score.mjs [--json=file] [--module=OpenTurb.wasm] [--data=folder with the branch pilot-reports [--final]]
// --final uses the reports that are kept back. Only for a formula that is chosen, and only once.
import { writeFileSync } from "node:fs";
import { option, pilotReports } from "./recorded.mjs";
if (option("module")) process.env.OPENTURB_WASM = option("module");
const { fly } = await import("./fly.mjs");

const reports = pilotReports(option("data"), process.argv.includes("--final") ? "final" : "choose");
const average = (list) => list.reduce((sum, x) => sum + x, 0) / list.length;
/** A pilot reports the worst of a stretch of flight, so this looks at 40 km around the place. */
const strength = (report) => Math.max(...fly(report.recorded, report, [0, -20, -10, 10, 20].map((east) => [east, report.ft * 0.3048])));

const LEVELS = [["Smooth", (l) => l === 0], ["Light", (l) => l > 0 && l < 1.5], ["Light to moderate", (l) => l === 1.5], ["Moderate or worse", (l) => l >= 2]];
/** How often a rougher report got a higher strength than a smoother one. 0.5 is a coin toss, 1 is always. Equal counts as half. */
function ranking(list) {
  let right = 0, pairs = 0;
  for (const rough of list) if (rough.level >= 2) for (const smooth of list) if (smooth.level === 0) { pairs++; right += rough.edr > smooth.edr ? 1 : rough.edr === smooth.edr ? 0.5 : 0; }
  return pairs ? right / pairs : NaN;
}

const results = reports.map((report) => ({ ...report, edr: strength(report) }));
// How far the ranking could be off by the luck of which reports there are: again 1000 times with reports drawn at random (always the same draw)
let seed = 1;
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const again = Array.from({ length: 1000 }, () => ranking(results.map(() => results[Math.floor(random() * results.length)]))).filter(Number.isFinite).sort((a, b) => a - b);
const rough = results.filter((r) => r.level >= 2), smooth = results.filter((r) => r.level === 0);
const score = {
  reports: results.length,
  ranking: ranking(results), from: again[Math.floor(again.length * 0.05)], to: again[Math.floor(again.length * 0.95)],
  roughFound: average(rough.map((r) => +(r.edr >= 0.1))), smoothFound: average(smooth.map((r) => +(r.edr < 0.1))),
  levels: LEVELS.map(([name, fits]) => { const list = results.filter((r) => fits(r.level)); return { name, count: list.length, edr: average(list.map((r) => r.edr)) }; }),
};
if (option("json")) writeFileSync(option("json"), JSON.stringify(score, null, 2));
if (process.argv.includes("--list")) results.forEach((r) => console.log(`${r.edr.toFixed(3)} ${r.level} ${r.ft} ft ${r.aircraft} ${new Date(r.time * 1000).toISOString().slice(0, 16)} ${r.lat},${r.lon} ${r.text}`));
console.log(`${score.reports} pilot reports`);
for (const { name, count, edr } of score.levels) console.log(`  ${name.padEnd(18)} ${String(count).padStart(3)} reports, average EDR ${edr.toFixed(3)}`);
console.log(`Ranking: ${score.ranking.toFixed(3)} (${score.from.toFixed(2)} to ${score.to.toFixed(2)}; 0.5 is a coin toss, 1 is perfect)`);
console.log(`At least Light where pilots had moderate or worse: ${Math.round(score.roughFound * 100)}%. Smooth where pilots had smooth: ${Math.round(score.smoothFound * 100)}%`);
