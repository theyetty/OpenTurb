// Records what score.mjs needs: turbulence that pilots reported over the United States, and the forecast for those places and
// times. Only needed to change the set of reports.   node tools/accuracy/record.mjs
// It uses about a third of the free calls that Open-Meteo allows in a day, and takes about 6 minutes to stay below its limit a minute.
import { writeFileSync } from "node:fs";
import { Sim } from "../fake-sim.mjs";

// Three hours in the afternoon of the 10th of each month: a rule instead of a choice, so that no day was picked for its result.
const DAYS = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}-10`), FROM = 18, HOURS = 3, EACH_DAY = 30;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function get(url) {
  for (let i = 0; ; i++) {
    const answer = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { "User-Agent": "turbulence-accuracy-check" } }).catch((e) => e);
    if (answer.ok) return answer;
    if (i === 3) throw new Error(`${new URL(url).host}: ${answer.status ?? answer.message} ${answer.text ? await answer.text() : ""}`);
    await wait(20000);
  }
}

/** 0 smooth, 1 light, 2 moderate, 3 severe or worse, and halves for "light to moderate". Null if it is not clear. */
export function levelOf(text) {
  if (/BLO|ABV|BELOW|ABOVE|\d{2}|DURC|DURD|DRG/.test(text)) return null; // at another height than the report itself
  const has = (words) => new RegExp(`\\b(${words})\\b`).test(text), found = [];
  if (has("LGT|LT|LIGHT")) found.push(1);
  if (has("MOD|MDT|MODERATE")) found.push(2);
  if (has("SEV|SEVERE|EXTRM|EXTREME")) found.push(3);
  if (found.length) return (found[0] + found.at(-1)) / 2;
  return has("NEG|NEGATIVE|SMOOTH|SMTH|NIL|NONE") ? 0 : null;
}

const reports = [];
for (const day of DAYS) {
  const time = (hour) => `${day}T${String(hour).padStart(2, "0")}:00Z`;
  const rows = (await (await get(`https://mesonet.agron.iastate.edu/cgi-bin/request/gis/pireps.py?fmt=csv&sts=${time(FROM)}&ets=${time(FROM + HOURS)}`)).text()).trim().split("\n").slice(1);
  const groups = new Map(), seen = new Set();
  for (const row of rows) {
    const cells = row.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, "").replace(/^"|"$/g, "")), [valid, , aircraft, , , text, , , ft, lat, lon] = cells;
    const level = text && text !== "None" ? levelOf(text) : null, key = [valid, ft, lat, lon].join();
    if (level === null || !(+ft >= 1000 && +ft <= 45000) || !(+lat > 25 && +lat < 49 && +lon > -124.5 && +lon < -67.5) || seen.has(key)) continue;
    seen.add(key);
    const at = Date.UTC(+valid.slice(0, 4), +valid.slice(4, 6) - 1, +valid.slice(6, 8), +valid.slice(8, 10), +valid.slice(10, 12)) / 1000;
    if (at >= Date.parse(time(FROM + HOURS)) / 1000) continue;
    const square = [Math.floor(at / 3600), Math.floor(lat * 2), Math.floor(lon * 2)].join();
    groups.set(square, [...(groups.get(square) ?? []), { time: at, lat: +(+lat).toFixed(3), lon: +(+lon).toFixed(3), ft: +ft, aircraft, level, text: text.trim() }]);
  }
  // Squares with most reports first, because each square costs four places of weather. At most 4 of each, or one airport fills the day.
  const chosen = [...groups].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).flatMap(([, list]) => list.slice(0, 4)).slice(0, EACH_DAY);
  reports.push(...chosen);
  console.log(`${day}: ${rows.length} reports, ${[...groups.values()].flat().length} with clear turbulence, ${chosen.length} chosen`);
}

// The module says which weather it wants. Ask the archive of past forecasts for the same.
const wanted = new Map();
for (const r of reports) {
  const sim = new Sim({ now: r.time + 60, respond: () => null });
  Object.assign(sim.vars, { "PLANE LATITUDE": r.lat, "PLANE LONGITUDE": r.lon });
  sim.setSimTime(r.time);
  sim.run(0.1);
  const url = new URL(sim.requests[0]), lats = url.searchParams.get("latitude").split(","), lons = url.searchParams.get("longitude").split(",");
  url.host = "historical-forecast-api.open-meteo.com";
  url.searchParams.delete("latitude");
  url.searchParams.delete("longitude");
  if (!wanted.has(url.href)) wanted.set(url.href, new Set());
  lats.forEach((lat, i) => wanted.get(url.href).add(`${lat},${lons[i]}`));
}
const places = [...wanted.values()].reduce((sum, set) => sum + set.size, 0);
console.log(`${reports.length} reports, ${places} places, about ${Math.round(places * 5)} calls`);
if (process.argv.includes("--count")) process.exit();

let keys = null;
const weather = {};
for (const [base, set] of wanted) {
  const list = [...set], url = `${base}&latitude=${list.map((p) => p.split(",")[0])}&longitude=${list.map((p) => p.split(",")[1])}`;
  const answer = await (await get(url)).json();
  [answer].flat().forEach((place, i) => {
    keys ??= Object.keys(place.hourly).filter((k) => k !== "time");
    weather[`${place.hourly.time[0]} ${list[i]}`] = [place.elevation, ...keys.flatMap((k) => place.hourly[k])];
  });
  await wait((list.length * 5 * 60000) / 500);
}
const about = "Pilot reports: US National Weather Service, through the Iowa Environmental Mesonet. Forecasts: NOAA HRRR, through Open-Meteo.com (CC BY 4.0).";
const lines = (o) => Object.entries(o).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n");
writeFileSync(new URL("reports.json", import.meta.url), `{\n  "about": ${JSON.stringify(about)},\n  "reports": [\n${reports.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ],\n  "keys": ${JSON.stringify(keys)},\n  "weather": {\n${lines(weather)}\n  }\n}\n`);
console.log("Saved reports.json");
