// Is it bumpy as often as in real life? Puts Open Turb at cruise at places and times drawn by lot, and counts.
//   node tools/accuracy/cruise.mjs [--json=file] [--module=OpenTurb.wasm]
//   node tools/accuracy/cruise.mjs --record [--count]     Records the weather again. Only needed to change the places. Takes about 3 minutes.
import { writeFileSync } from "node:fs";
import { corners, cruise, iso, KEYS, option } from "./recorded.mjs";
if (option("module")) process.env.OPENTURB_WASM = option("module");

/** Share of flight between 20,000 and 45,000 ft with at least this EDR. From airliners that measure it: a log-normal curve with mean -2.953
 *  and deviation 0.602 (Sharman and Pearson 2017, as given in https://doi.org/10.5194/amt-13-1373-2020). */
const REAL = { light: 0.140, moderate: 0.0128 };

if (process.argv.includes("--record")) await record();
else {
  const data = cruise();
  if (!data) throw new Error("There is no weather for cruise yet. Record it first, with --record.");
  const { fly } = await import("./fly.mjs");
  const spots = [30000, 35000, 39000].flatMap((ft) => [-10, 10].map((east) => [east, ft * 0.3048]));
  const edr = data.samples.map((sample) => fly(data.recorded, sample, spots)), all = edr.flat(), share = (list, limit) => list.filter((x) => x >= limit).length / list.length;
  // How far it could be off by the luck of the draw: again 1000 times with the squares drawn at random (always the same draw)
  const squares = Object.values(Object.groupBy(edr.map((list, i) => ({ list, square: data.samples[i].square })), (x) => x.square)).map((group) => group.flatMap((x) => x.list));
  let seed = 1;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const again = Array.from({ length: 1000 }, () => squares.flatMap(() => squares[Math.floor(random() * squares.length)])), range = (limit) => { const list = again.map((l) => share(l, limit)).sort((a, b) => a - b); return [list[50], list[949]]; };
  const score = { places: all.length, light: share(all, 0.1), moderate: share(all, 0.2), severe: share(all, 0.45), lightRange: range(0.1), moderateRange: range(0.2), real: REAL };
  if (option("json")) writeFileSync(option("json"), JSON.stringify(score, null, 2));
  const pct = (x, n = 1) => `${(100 * x).toFixed(n)}%`;
  console.log(`${all.length} places at cruise. Light or worse ${pct(score.light)} (${score.lightRange.map((x) => pct(x, 0)).join(" to ")}), in real life about ${pct(REAL.light, 0)}`);
  console.log(`Moderate or worse ${pct(score.moderate)} (${score.moderateRange.map((x) => pct(x)).join(" to ")}), in real life about ${pct(REAL.moderate)}. Severe ${pct(score.severe, 2)}`);
}

/** A rule instead of a choice: in the first week of each month of 2026, 4 squares over the United States drawn by lot, every 17 hours. */
async function record() {
  let seed = 20261226;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647), wait = (ms) => new Promise((done) => setTimeout(done, ms)), half = (from, to) => Math.floor((from + random() * (to - from)) * 2) / 2;
  const samples = [], weather = {}, months = Array.from({ length: 12 }, (_, m) => ({ start: Date.UTC(2026, m, 1) / 1000, squares: Array.from({ length: 4 }, () => [half(26, 48.5), half(-122, -69)]) }));
  const calls = (48 * 4 * KEYS.length) / 10;
  console.log(`48 squares, 4 places and a week each, ${KEYS.length} variables: about ${Math.round(calls)} calls to Open-Meteo`);
  if (process.argv.includes("--count")) return;
  for (const [m, { start, squares }] of months.entries()) {
    const list = squares.map(([lat, lon]) => corners(lat, lon)), all = list.flat(), day = (n) => new Date((start + n * 86400) * 1000).toISOString().slice(0, 10);
    const url = `https://historical-forecast-api.open-meteo.com/v1/forecast?${new URLSearchParams({ latitude: all.map((p) => p.split(",")[0]).join(), longitude: all.map((p) => p.split(",")[1]).join(), hourly: KEYS.join(), models: "gfs_hrrr", wind_speed_unit: "ms", timezone: "GMT", start_date: day(0), end_date: day(6) })}`;
    const answer = await fetch(url, { signal: AbortSignal.timeout(120000), headers: { "User-Agent": "turbulence-accuracy-check" } });
    if (!answer.ok) throw new Error(`Open-Meteo: ${answer.status} ${(await answer.text()).slice(0, 300)}`);
    const got = await answer.json();
    if (got.length !== all.length) throw new Error(`Asked for ${all.length} places and got ${got.length}`);
    squares.forEach(([lat, lon], s) => {
      for (let hour = 0; hour < 7 * 24; hour += 17) {
        const time = start + hour * 3600, values = got.slice(s * 4, s * 4 + 4).map(({ elevation, hourly }) => [elevation, ...KEYS.map((key) => hourly[key][hourly.time.indexOf(iso(time))])]);
        // An hour without wind up high is of no use
        if (values.some((v) => v[1 + KEYS.indexOf("wind_speed_250hPa")] == null)) continue;
        samples.push({ square: `${m + 1}-${s + 1}`, time, lat: lat + 0.25, lon: lon + 0.25 });
        values.forEach((v, i) => { weather[`${iso(time)} ${list[s][i]}`] = v; });
      }
    });
    console.log(`Month ${m + 1}: ${samples.length} samples so far`);
    await wait((calls / 12 * 60000) / 450); // Open-Meteo allows 600 a minute
  }
  const lines = (o) => Object.entries(o).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n");
  writeFileSync(new URL("cruise.json", import.meta.url), `{\n  "about": "Forecasts: NOAA HRRR, through Open-Meteo.com (CC BY 4.0).",\n  "samples": [\n${samples.map((s) => `    ${JSON.stringify(s)}`).join(",\n")}\n  ],\n  "keys": ${JSON.stringify(KEYS)},\n  "weather": {\n${lines(weather)}\n  }\n}\n`);
  console.log(`Saved ${samples.length} samples`);
}
