// Which formula finds rough air best? Each one is first scaled to be bumpy as often as real life at cruise, so none can win by making
// everything rougher.   node tools/accuracy/compare.mjs [--data=folder] [--final="name of a formula"]
// More reports:         git fetch origin pilot-reports && git worktree add build/reports origin/pilot-reports     and then --data=build/reports
//
// --final scores one formula on the reports that are kept back. Only once, for a formula that is chosen: whoever looks more often, or tries
// several, is choosing by luck again. The random patches of the module are left out here, so build the winner and check it with score.mjs and cruise.mjs.
import { cruise, option, pilotReports } from "./recorded.mjs";
import { FORMULAS, signals } from "./formulas.mjs";

const REAL = { light: 0.140, moderate: 0.0128 }, final = option("final"); // see cruise.mjs
if (final !== undefined && (!FORMULAS[final] || final === "now")) throw new Error(`There is no formula "${final}" to compare with now`);
const names = final === undefined ? Object.keys(FORMULAS) : ["now", final];
const weather = cruise();
if (!weather) throw new Error("There is no weather for cruise yet. Record it first, with cruise.mjs --record.");
const calm = weather.samples.flatMap((sample) => [30000, 35000, 39000].map((ft) => signals(weather.recorded, sample, ft * 0.3048)));
const reports = pilotReports(option("data"), final === undefined ? "choose" : "final").map((r) => ({ level: r.level, ft: r.ft, day: Math.floor(r.time / 86400), s: signals(r.recorded, r, r.ft * 0.3048) }));

/** Turns the number of a formula into EDR, so that cruise is light or worse, and moderate or worse, as often as in real life */
function scale(formula) {
  const list = calm.map(formula).sort((a, b) => a - b), light = list[Math.floor(list.length * (1 - REAL.light))], moderate = list[Math.floor(list.length * (1 - REAL.moderate))];
  if (!(light > 0 && moderate > light)) throw new Error("This formula hardly differs from place to place at cruise");
  const power = Math.log(2) / Math.log(moderate / light);
  return (s) => Math.cbrt(s.low ** 3 + (Math.min(0.5, 0.1 * (Math.max(0, formula(s)) / light) ** power) * s.high) ** 3);
}
const share = (list, fits) => list.filter(fits).length / list.length, isRough = (r) => r.level >= 2, isSmooth = (r) => r.level === 0;
function judge(list, i) {
  const rough = list.filter(isRough).map((r) => r.edr[i]), smooth = list.filter(isSmooth).map((r) => r.edr[i]);
  return { ranking: rough.reduce((sum, a) => sum + share(smooth, (b) => a > b) + share(smooth, (b) => a === b) / 2, 0) / rough.length, found: share(rough, (x) => x >= 0.1), kept: share(smooth, (x) => x < 0.1) };
}

/** A formula that needs weather which only the newer reports have is compared on those alone */
function compare(name) {
  const formula = FORMULAS[name], now = scale(FORMULAS.now), then = scale(formula), list = reports.filter((r) => Number.isFinite(formula(r.s))).map((r) => ({ ...r, edr: [now(r.s), then(r.s)] }));
  if (!list.some(isRough) || !list.some(isSmooth)) return null;
  const [before, after] = [judge(list, 0), judge(list, 1)], days = Object.values(Object.groupBy(list, (r) => r.day));
  // How much of the gain could be luck: again 1000 times with the days drawn at random (always the same draw). Days, because reports of one day are alike.
  let seed = 1;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const gains = Array.from({ length: 1000 }, () => days.flatMap(() => days[Math.floor(random() * days.length)]).filter(isRough)).filter((l) => l.length).map((l) => share(l, (r) => r.edr[1] >= 0.1) - share(l, (r) => r.edr[0] >= 0.1)).sort((a, b) => a - b);
  const from = gains[Math.floor(gains.length * 0.05)], to = gains[Math.floor(gains.length * 0.95)];
  return { name, count: list.length, rough: list.filter(isRough).length, before, after, from, to, verdict: name === "now" ? "" : from > 0 && after.kept >= before.kept ? "BETTER" : to < 0 ? "worse" : from > 0 ? "finds more, but less smooth" : "could be luck" };
}

const pct = (x) => `${Math.round(100 * x)}%`.padStart(4), signed = (x) => `${x < 0 ? "-" : "+"}${Math.abs(Math.round(100 * x))}`;
console.log(`${reports.length} pilot reports of ${new Set(reports.map((r) => r.day)).size} days${final === undefined ? "" : ", kept back until now"}. Every formula is bumpy ${pct(REAL.light).trim()} of the time at cruise.\n`);
console.log(`${"Formula".padEnd(28)}Reports  Rough   Tells apart      Finds rough     Leaves smooth   Gain in finding`);
for (const name of names) {
  const c = compare(name);
  if (!c) { console.log(`${name.padEnd(28)}needs weather that these reports do not have`); continue; }
  console.log(`${name.padEnd(28)}${String(c.count).padStart(7)}${String(c.rough).padStart(7)}   ${c.before.ranking.toFixed(2)} -> ${c.after.ranking.toFixed(2)}   ${pct(c.before.found)} -> ${pct(c.after.found)}   ${pct(c.before.kept)} -> ${pct(c.after.kept)}   ${name === "now" ? "" : `${signed(c.after.found - c.before.found)} (${signed(c.from)} to ${signed(c.to)})  ${c.verdict}`}`);
}
if (final === undefined) console.log(`\nWith ${names.length - 1} tries, one can look better by luck. Choose one, and then score only that one with --final.`);
