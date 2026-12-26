// Turns the results of the checks into a comment for the pull request.
//   node tools/ci/report.mjs <folder with results> [--changed=file with names] [--run=link] [--gate]
// --gate: ends with an error if the agreement with pilots got clearly worse, or if it is bumpy far more often than in real life.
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

/** How many times as often as in real life it may be bumpy at cruise, before a change that makes it bumpier is turned down */
const TOO_OFTEN = { light: 1.5, moderate: 2 };

/** Points an airliner may move away from real life before the comment says so */
const FURTHER = 3;

const tests = load("tests"), score = load("score"), before = load("before"), sabotage = load("sabotage"), airliners = load("airliners"), airlinersBefore = load("airliners-before"), cruise = load("cruise"), cruiseBefore = load("cruise-before"), out = ["<!-- open-turb-check -->"];
const failed = tests ? (Array.isArray(tests.failed) ? tests.failed.length : 0) + (Number(tests.broken) || 0) : 0, worse = score && before && score.ranking < before.ranking - WORSE;
const missed = sabotage && Array.isArray(sabotage.missed) ? sabotage.missed : [];
const tooBumpy = cruise && cruiseBefore && ["light", "moderate"].some((l) => cruise[l] > TOO_OFTEN[l] * cruise.real?.[l] && cruise[l] > cruiseBefore[l]);
const verdict = !tests ? "❌ It did not build" : failed ? `❌ ${failed} ${failed === 1 ? "test" : "tests"} failed` : worse ? "⚠️ The tests pass, but it matches real pilots less well" : tooBumpy ? "⚠️ The tests pass, but it is bumpy far more often than in real life" : missed.length ? "⚠️ The tests pass, but they miss mistakes" : !score ? "⚠️ The tests pass, but the comparison with pilots did not finish" : "✅ All tests pass";
out.push(`## ${verdict}`, "");
if (tests) out.push(`${number(tests.passed)} tests passed, ${failed} failed.`, ...names(tests.failed), "");

if (score || Array.isArray(airliners)) {
  out.push("**What we are aiming for:** turbulence that is rough where real pilots found it rough, smooth where they found it smooth, and about as strong as in a real airliner. The tables show how close Open Turb is.", "");
  if (score && before && Array.isArray(airliners) && Array.isArray(airlinersBefore)) out.push(JSON.stringify([score, airliners, cruise]) === JSON.stringify([before, airlinersBefore, cruiseBefore]) ? "**This change does not alter the turbulence in these comparisons.**" : "**This change alters the turbulence.** Compare the numbers before and after.", "");
}

if (score) {
  out.push("### Is it rough in the right places?", "", `Open Turb was put at the place, height and time of ${number(score.reports)} reports from real pilots over the United States. Higher is better.`, "");
  out.push(before ? "| | Before | Now | |" : "| | Result |", before ? "|---|---|---|---|" : "|---|---|");
  const row = (name, pick) => {
    const now = 100 * pick(score), old = before ? 100 * pick(before) : NaN, moved = Math.round(now) - Math.round(old);
    out.push(before ? `| ${name} | ${number(old)}% | ${number(now)}% | ${Number.isFinite(moved) ? (moved ? `${moved > 0 ? "better" : "worse"} by ${Math.abs(moved)}` : "same") : "?"} |` : `| ${name} | ${number(now)}% |`);
  };
  row("**Tells rough from smooth:** of one rough and one smooth report, how often the rough one gets more turbulence. Guessing would give 50%", (s) => s.ranking);
  row("**Finds the rough air:** how often it is bumpy where pilots reported moderate or worse", (s) => s.roughFound);
  row("**Leaves smooth air alone:** how often it is smooth where pilots reported smooth", (s) => s.smoothFound);
  out.push("", "Nothing can reach 100% here: pilots judge by feel, in aircraft of all sizes, and a forecast is never exact.", "");
}
if (cruise?.real) {
  out.push("### Is it bumpy as often as in real life?", "", `Finding rough air is easy if it is bumpy everywhere, so this counts how often it is bumpy at cruise, at ${number(cruise.places)} places drawn by lot. **It should be close to real life**, not as high as possible.`, "");
  out.push(cruiseBefore ? "| | Real life | Before | Now |" : "| | Real life | Open Turb |", cruiseBefore ? "|---|---|---|---|" : "|---|---|---|");
  for (const [name, level] of [["Light or worse", "light"], ["Moderate or worse", "moderate"]]) out.push(`| ${name} | ${[cruise.real[level], ...(cruiseBefore ? [cruiseBefore[level]] : []), cruise[level]].map((x) => `${number(100 * x, 1)}%`).join(" | ")} |`);
  out.push("", ...(tooBumpy ? [`⚠️ This change makes it bumpy far more often than in real life. The check fails above ${number(100 * TOO_OFTEN.light * cruise.real.light)}% for light or worse, and ${number(100 * TOO_OFTEN.moderate * cruise.real.moderate, 1)}% for moderate or worse.`, ""] : []));
}
if (Array.isArray(airliners)) {
  const share = (list, plane, i) => { const level = Array.isArray(list) ? list.find((p) => p?.name === plane)?.levels?.[i] : null; return level ? (100 * level.peak) / level.real : NaN; };
  const planes = airliners.slice(0, 20).map((p) => p?.name).filter((n) => typeof n === "string" && /^[\w-]{1,20}$/.test(n)), further = [];
  out.push("### Is it as strong as in a real airliner?", "", "The largest bump in a minute of cruise, compared with an estimate from real airline flights. **100% is as strong as real life**, less is gentler, more is harsher.", "", "| | Light turbulence | Moderate | Severe |", "|---|---|---|---|");
  for (const plane of planes) {
    const now = [0, 1, 2].map((i) => share(airliners, plane, i)), old = [0, 1, 2].map((i) => share(airlinersBefore, plane, i));
    out.push(`| ${plane} | ${now.map((x, i) => (Number.isFinite(old[i]) && Math.round(old[i]) !== Math.round(x) ? `${number(old[i])}% → **${number(x)}%**` : `${number(x)}%`)).join(" | ")} |`);
    if (now.some((x, i) => Math.abs(x - 100) > Math.abs(old[i] - 100) + FURTHER)) further.push(plane);
  }
  out.push("", "These are steady tests. Real turbulence comes in bursts, which explains part of the difference.", "");
  if (further.length) out.push(`⚠️ Further from real life than before: ${further.join(", ")}.`, "");
}
if (sabotage) out.push("### Can these tests be trusted?", "", `We put ${number(sabotage.caught + missed.length)} mistakes into the code on purpose, and the tests caught ${number(sabotage.caught)}.`, ...names(missed).map((n) => `${n} was missed`), ...(sabotage.outdated?.length ? ["", "Some could not be tried, because the code there has changed. Update `tools/ci/sabotage.mjs`:", ...names(sabotage.outdated)] : []), "");
if (score) {
  out.push("<details><summary>Numbers for developers</summary>", "", "EDR is the usual measure of how strong turbulence is: from about 0.1 is light, 0.2 moderate and 0.45 severe.", "", before ? "| | Before | Now | |" : "| | Result |", before ? "|---|---|---|---|" : "|---|---|");
  const row = (name, pick) => out.push(before ? `| ${name} | ${number(pick(before), 3)} | ${number(pick(score), 3)} | ${change(pick(score), pick(before), 3)} |` : `| ${name} | ${number(pick(score), 3)} |`);
  row("Tells rough from smooth (area under the ROC curve)", (s) => s.ranking);
  ["smooth", "light", "light to moderate", "moderate or worse"].forEach((name, i) => row(`Average EDR where pilots reported ${name}`, (s) => s.levels?.[i]?.edr));
  out.push("", `With other reports the first number could have been ${number(score.from, 2)} to ${number(score.to, 2)}. The check fails if it drops by more than ${WORSE}.`, "", "</details>", "");
}

if (option("changed")) {
  const touched = readFileSync(option("changed"), "utf8").split("\n").filter((file) => /^(tools|\.github)\/|package(-lock)?\.json$/.test(file));
  if (touched.length) out.push(`⚠️ **This also changes the tests or the checks themselves** (${touched.length} ${touched.length === 1 ? "file" : "files"} in \`tools\`, \`.github\` or \`package.json\`), so look at those before you trust the results above.`, "");
}
if (/^https:\/\/github\.com\/[\w./-]+$/.test(option("run") ?? "")) out.push(`[Details, and a build to try in the sim](${option("run")}). How it feels in flight still needs a person.`);
console.log(out.join("\n"));
if (process.argv.includes("--gate") && (worse || tooBumpy)) process.exitCode = 1;
