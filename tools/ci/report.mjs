// Turns the results of the checks into a comment for the pull request.
//   node tools/ci/report.mjs <folder with results> [--changed=file with names] [--run=link] [--gate]
// --gate: ends with an error if the agreement with pilots got clearly worse.
// The results come from code that a stranger may have written, so only numbers and plain names are taken from them.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const load = (name) => { try { const data = JSON.parse(readFileSync(join(process.argv[2], `${name}.json`), "utf8")); return data && typeof data === "object" ? data : null; } catch { return null; } };
const number = (x, places = 0) => (typeof x === "number" && Number.isFinite(x) ? x.toFixed(places) : "?");
const change = (now, before, places) => { const d = now - before; return Number.isFinite(d) ? (Math.abs(d) < 0.5 * 10 ** -places ? "same" : `${d > 0 ? "+" : ""}${d.toFixed(places)}`) : "?"; };
const names = (list) => (Array.isArray(list) ? list : []).slice(0, 20).map((n) => `- ${String(n).replace(/[^\w ,.'()%/-]/g, "").slice(0, 120)}`);

/** How much the ranking may drop. Before and after use the same reports, so luck plays no part in the difference. */
const WORSE = 0.02;

/** Points an airliner may move away from real life before the comment says so */
const FURTHER = 3;

const tests = load("tests"), score = load("score"), before = load("before"), sabotage = load("sabotage"), out = ["<!-- open-turb-check -->"];
const failed = tests ? (Array.isArray(tests.failed) ? tests.failed.length : 0) + (Number(tests.broken) || 0) : 0, worse = score && before && score.ranking < before.ranking - WORSE;
const missed = sabotage && Array.isArray(sabotage.missed) ? sabotage.missed : [];
const verdict = !tests ? "❌ It did not build" : failed ? `❌ ${failed} failed` : worse ? "⚠️ The tests pass, but it agrees less with pilots" : missed.length ? "⚠️ The tests pass, but they miss mistakes" : !score ? "⚠️ The tests pass, but the comparison with pilots did not finish" : "✅ All tests pass";
out.push(`## ${verdict}`, "");
if (tests) out.push(`**Tests:** ${number(tests.passed)} passed, ${failed} failed.`, ...names(tests.failed), "");

if (score) {
  out.push("**Compared with turbulence that pilots reported**", "", before ? "| | Before | This change | |" : "| | Result |", before ? "|---|---|---|---|" : "|---|---|");
  const row = (name, pick, places, unit = "") => out.push(before ? `| ${name} | ${number(pick(before), places)}${unit} | ${number(pick(score), places)}${unit} | ${change(pick(score), pick(before), places)} |` : `| ${name} | ${number(pick(score), places)}${unit} |`);
  row("Ranks rough above smooth (0.5 is a coin toss, 1 is perfect)", (s) => s.ranking, 3);
  row("At least Light where pilots had moderate or worse", (s) => s.roughFound * 100, 0, "%");
  row("Smooth where pilots had smooth", (s) => s.smoothFound * 100, 0, "%");
  ["Smooth", "Light", "Light to moderate", "Moderate or worse"].forEach((name, i) => row(`Average strength (EDR) where pilots had ${name.toLowerCase()}`, (s) => s.levels?.[i]?.edr, 3));
  out.push("", `From ${number(score.reports)} reports over the United States. With other reports the ranking could have been ${number(score.from, 2)} to ${number(score.to, 2)}. Pilots report by feel, in aircraft of all sizes, so this will never reach 1.`, "");
}
const airliners = load("airliners"), airlinersBefore = load("airliners-before");
if (Array.isArray(airliners)) {
  const share = (list, plane, i) => { const level = Array.isArray(list) ? list.find((p) => p?.name === plane)?.levels?.[i] : null; return level ? (100 * level.peak) / level.real : NaN; };
  const planes = airliners.slice(0, 20).map((p) => p?.name).filter((n) => typeof n === "string" && /^[\w-]{1,20}$/.test(n)), further = [];
  out.push("**How hard it shakes airliners, compared with real flights**", "", "| | Light | Moderate | Severe |", "|---|---|---|---|");
  for (const plane of planes) {
    const now = [0, 1, 2].map((i) => share(airliners, plane, i)), old = [0, 1, 2].map((i) => share(airlinersBefore, plane, i));
    out.push(`| ${plane} | ${now.map((x, i) => (Number.isFinite(old[i]) && Math.round(old[i]) !== Math.round(x) ? `${number(old[i])}% → **${number(x)}%**` : `${number(x)}%`)).join(" | ")} |`);
    if (now.some((x, i) => Math.abs(x - 100) > Math.abs(old[i] - 100) + FURTHER)) further.push(plane);
  }
  out.push("", "The largest bump in a minute at cruise, as a share of an estimate from real airline flights. 100% is the same, less is gentler. It says nothing about when or where it is rough, and real turbulence comes in bursts, which this test leaves out.", "");
  if (further.length) out.push(`⚠️ Further from real life than before: ${further.join(", ")}.`, "");
}
if (sabotage) out.push(`**Do the tests notice mistakes?** ${number(sabotage.caught)} of ${number(sabotage.caught + missed.length)} deliberate mistakes were caught.`, ...names(missed).map((n) => `${n} was missed`), ...(sabotage.outdated?.length ? ["", "Some could not be tried, because the code there has changed. Update `tools/ci/sabotage.mjs`:", ...names(sabotage.outdated)] : []), "");

if (option("changed")) {
  const touched = readFileSync(option("changed"), "utf8").split("\n").filter((file) => /^(tools|\.github)\/|package(-lock)?\.json$/.test(file));
  if (touched.length) out.push(`⚠️ **This also changes the tests or the checks themselves** (${touched.length} ${touched.length === 1 ? "file" : "files"} in \`tools\`, \`.github\` or \`package.json\`), so look at those before you trust the results above.`, "");
}
if (/^https:\/\/github\.com\/[\w./-]+$/.test(option("run") ?? "")) out.push(`[Details, and a build to try in the sim](${option("run")}). How it feels in flight still needs a person.`);
console.log(out.join("\n"));
if (process.argv.includes("--gate") && worse) process.exitCode = 1;
