// Collects more pilot reports, with the forecast for each, to find out which signals find rough air best. Runs once a day on GitHub
// (.github/workflows/collect.yml) until it has everything.   node tools/accuracy/collect.mjs --data=folder [--count]
//
// Rules, fixed on 26 December 2026 before any of these reports was seen:
// - One part for each day of the month below, over all 12 months of 2026, from 18:00 to 21:00 UTC. The 10th is in reports.json already.
// - "choose" may be used to choose a formula. "final" is kept back, and only scored once at the end.
// - Of each date up to 8 reports of moderate or worse and 8 of smooth air, drawn at random (always the same draw), at most 2 from one square and hour.
// - At most LIMIT calls to Open-Meteo a day, a third of what it allows for free. Never run this several times side by side to get around that.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PARTS = [[20, "choose"], [15, "final"], [5, "choose"], [25, "final"]], EACH = 8, LIMIT = 3300, HOURS = 3, FROM = 18;
const PRESSURES = [1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150], at = (names, levels) => names.flatMap((name) => levels.map((p) => `${name}_${p}hPa`));
// What the module asks for, and then what it might need to find storms
const KEYS = ["wind_speed_10m", "wind_gusts_10m", "cape", "shortwave_radiation", "boundary_layer_height", ...at(["temperature", "wind_speed", "wind_direction", "geopotential_height"], PRESSURES),
  "precipitation", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high", "lifted_index", "convective_inhibition", ...at(["relative_humidity"], [700, 500, 300, 200]), ...at(["vertical_velocity"], [500, 300])];
const CALLS = KEYS.length / 10; // for one place

const folder = process.argv.find((a) => a.startsWith("--data="))?.slice(7);
if (!folder) throw new Error("Say where to save: --data=folder");
mkdirSync(folder, { recursive: true });
const load = (name, other) => (existsSync(join(folder, name)) ? JSON.parse(readFileSync(join(folder, name), "utf8")) : other), save = (name, data) => writeFileSync(join(folder, name), JSON.stringify(data));
const wait = (ms) => new Promise((done) => setTimeout(done, ms)), today = new Date().toISOString().slice(0, 10), used = load("calls.json", {});

/** The answer, or null if the service allows no more today */
async function get(url) {
  for (let i = 0; ; i++) {
    const answer = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { "User-Agent": "turbulence-accuracy-check" } }).catch((e) => e);
    if (answer.ok) return answer;
    const text = answer.text ? (await answer.text()).slice(0, 300) : "", isMinute = answer.status === 429 && /minute/i.test(text);
    if (answer.status === 429 && (!isMinute || i === 3)) { console.log(`The weather service allows no more today: ${text}`); return null; }
    if ((answer.status >= 400 && answer.status < 429) || i === 3) throw new Error(`${new URL(url).host}: ${answer.status ?? answer.message} ${text}`);
    await wait(isMinute ? 65000 : 20000);
  }
}

/** The same as in record.mjs */
function levelOf(text) {
  if (/BLO|ABV|BELOW|ABOVE|\d{2}|DURC|DURD|DRG/.test(text)) return null; // at another height than the report itself
  const has = (words) => new RegExp(`\\b(${words})\\b`).test(text), found = [];
  if (has("LGT|LT|LIGHT")) found.push(1);
  if (has("MOD|MDT|MODERATE")) found.push(2);
  if (has("SEV|SEVERE|EXTRM|EXTREME")) found.push(3);
  if (found.length) return (found[0] + found.at(-1)) / 2;
  return has("NEG|NEGATIVE|SMOOTH|SMTH|NIL|NONE") ? 0 : null;
}

async function reportsOf(date) {
  const from = Date.parse(`${date}T${FROM}:00Z`) / 1000, time = (hour) => `${date}T${hour}:00Z`;
  const answer = await get(`https://mesonet.agron.iastate.edu/cgi-bin/request/gis/pireps.py?fmt=csv&sts=${time(FROM)}&ets=${time(FROM + HOURS)}`);
  if (!answer) return null;
  const seen = new Set(), list = [];
  for (const row of (await answer.text()).trim().split("\n").slice(1)) {
    const cells = row.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, "").replace(/^"|"$/g, "")), [valid, , aircraft, , , text, , , ft, lat, lon] = cells;
    const level = text && text !== "None" ? levelOf(text) : null, key = [valid, ft, lat, lon].join();
    if (level === null || !(+ft >= 1000 && +ft <= 45000) || !(+lat > 25 && +lat < 49 && +lon > -124.5 && +lon < -67.5) || seen.has(key)) continue;
    seen.add(key);
    const when = Date.UTC(+valid.slice(0, 4), +valid.slice(4, 6) - 1, +valid.slice(6, 8), +valid.slice(8, 10), +valid.slice(10, 12)) / 1000;
    if (when < from + HOURS * 3600) list.push({ time: when, lat: +(+lat).toFixed(3), lon: +(+lon).toFixed(3), ft: +ft, aircraft, level, text: text.trim() });
  }
  const draw = (r) => createHash("sha256").update([r.time, r.ft, r.lat, r.lon].join()).digest("hex"), squares = {}, chosen = [], count = [0, 0];
  for (const r of list.map((r) => [draw(r), r]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, r]) => r)) {
    const kind = r.level >= 2 ? 1 : r.level === 0 ? 0 : -1, square = [Math.floor(r.time / 3600), Math.floor(r.lat * 2), Math.floor(r.lon * 2)].join();
    if (kind < 0 || count[kind] >= EACH || (squares[square] ?? 0) >= 2) continue;
    squares[square] = (squares[square] ?? 0) + 1;
    count[kind]++;
    chosen.push(r);
  }
  console.log(`${date}: ${list.length} clear reports, took ${count[1]} rough and ${count[0]} smooth`);
  return chosen;
}

const iso = (hour) => new Date(hour * 3600000).toISOString().slice(0, 16);
/** The four corners of the square of a report, as the module asks for them */
const corners = ({ lat, lon }) => [0, 0.5].flatMap((up) => [0, 0.5].map((right) => `${(Math.floor(lat * 2) / 2 + up).toFixed(2)},${(Math.floor(lon * 2) / 2 + right).toFixed(2)}`));
const address = (hour, places) => `https://historical-forecast-api.open-meteo.com/v1/forecast?${new URLSearchParams({ latitude: places.map((p) => p.split(",")[0]).join(), longitude: places.map((p) => p.split(",")[1]).join(), hourly: KEYS.join(), models: "gfs_hrrr", wind_speed_unit: "ms", timezone: "GMT", start_hour: iso(hour), end_hour: iso(hour + 1) })}`;

writeFileSync(join(folder, "README.md"), `# Pilot reports for Open Turb

Collected by \`tools/accuracy/collect.mjs\`, where the rules are too. Parts marked "final" are kept back: do not use them to choose a formula.

Pilot reports: US National Weather Service, through the Iowa Environmental Mesonet. Forecasts: NOAA HRRR, through [Open-Meteo.com](https://open-meteo.com) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
`);
const part = PARTS.findIndex(([day]) => !load(`part-${day}.json`, null)?.complete);
if (part < 0) {
  console.log("Everything is collected. The workflow collect.yml can go.");
  process.exit();
}
const [day, use] = PARTS[part], file = `part-${day}.json`, data = load(file, { use, complete: false, reports: [], keys: KEYS, weather: {} });
if (!data.reports?.length) {
  data.reports = [];
  for (let month = 1; month <= 12; month++) {
    const chosen = await reportsOf(`2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
    if (!chosen) process.exit();
    data.reports.push(...chosen);
    await wait(1500);
  }
}
if (data.keys && data.keys.join() !== KEYS.join()) throw new Error(`${file} has other weather than this script asks for`);
data.keys = KEYS;
save(file, data);

const wanted = new Map();
for (const r of data.reports) for (const place of corners(r)) {
  const hour = Math.floor(r.time / 3600);
  if (!data.weather[`${iso(hour)} ${place}`]) wanted.set(hour, (wanted.get(hour) ?? new Set()).add(place));
}
const total = [...wanted.values()].reduce((sum, places) => sum + places.size, 0);
console.log(`Part ${part + 1} of ${PARTS.length} (day ${day}, ${use}): ${data.reports.length} reports, ${total} places to get, about ${Math.round(total * CALLS)} calls. Used today: ${Math.round(used[today] ?? 0)} of ${LIMIT}`);
if (process.argv.includes("--count")) process.exit();
let isDone = true;
for (const [hour, set] of wanted) for (let all = [...set]; all.length && isDone; ) {
  const places = all.splice(0, 40);
  if ((used[today] ?? 0) + places.length * CALLS > LIMIT) { isDone = false; break; }
  used[today] = (used[today] ?? 0) + places.length * CALLS;
  save("calls.json", used);
  const answer = await get(address(hour, places));
  if (!answer) { isDone = false; break; }
  const list = [await answer.json()].flat();
  if (list.length !== places.length) throw new Error(`Asked for ${places.length} places and got ${list.length}`);
  list.forEach((place, i) => { data.weather[`${iso(hour)} ${places[i]}`] = [place.elevation, ...KEYS.flatMap((key) => place.hourly[key])]; });
  save(file, data);
  await wait((places.length * CALLS * 60000) / 450); // Open-Meteo allows 600 a minute
}
if (isDone) save(file, { ...data, complete: true });
console.log(isDone ? `Part ${part + 1} is complete.` : "The rest follows on another day.", `Used today: ${Math.round(used[today])} of ${LIMIT}`);
