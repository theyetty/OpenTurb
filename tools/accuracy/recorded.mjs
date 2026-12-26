// The recorded weather and pilot reports that the comparisons with real life use. Does not need the module.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const PRESSURES = [1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150];
const at = (names, levels) => names.flatMap((name) => levels.map((p) => `${name}_${p}hPa`));
/** What the module asks for, and then what it might need to find storms. The same as in collect.mjs. */
export const KEYS = ["wind_speed_10m", "wind_gusts_10m", "cape", "shortwave_radiation", "boundary_layer_height", ...at(["temperature", "wind_speed", "wind_direction", "geopotential_height"], PRESSURES),
  "precipitation", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high", "lifted_index", "convective_inhibition", ...at(["relative_humidity"], [700, 500, 300, 200]), ...at(["vertical_velocity"], [500, 300])];

export const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
export const iso = (time) => new Date(Math.floor(time / 3600) * 3600000).toISOString().slice(0, 16);
export const CORNERS = [[0, 0], [0, 0.5], [0.5, 0], [0.5, 0.5]];
/** The four corners of the half-degree square around a place: south-west, south-east, north-west, north-east */
export const corners = (lat, lon) => CORNERS.map(([up, right]) => `${(Math.floor(lat * 2) / 2 + up).toFixed(2)},${(Math.floor(lon * 2) / 2 + right).toFixed(2)}`);

/** Recorded weather: elevation, and then for each key one value, or two for this hour and the next */
export class Recorded {
  constructor({ keys, weather }) { this.keys = keys; this.weather = weather; }
  has(time, lat, lon) { return corners(lat, lon).every((place) => this.weather[`${iso(time)} ${place}`]); }
  /** The answer that the weather service would give */
  place(time, place) {
    const values = this.weather[`${iso(time)} ${place}`];
    if (!values) throw new Error(`No weather for ${iso(time)} ${place}. Record it again.`);
    const hours = (values.length - 1) / this.keys.length;
    return { elevation: values[0], hourly: { time: ["", ""], ...Object.fromEntries(this.keys.map((key, i) => [key, [values[1 + i * hours], values[i * hours + hours]]])) } };
  }
}

/** Pilot reports, each with its weather. From the folder with the branch pilot-reports only the parts for this use: "choose" or "final". */
export function pilotReports(folder, use = "choose") {
  const files = folder ? readdirSync(folder).filter((name) => /^part-\d+\.json$/.test(name)).map((name) => JSON.parse(readFileSync(join(folder, name), "utf8"))) : [];
  const parts = files.filter((part) => part.use === use);
  if (use === "final" && (parts.length < 2 || !parts.every((part) => part.complete))) throw new Error("The final reports are not all there yet, and they may only be used once.");
  if (use === "choose") parts.push(JSON.parse(readFileSync(new URL("reports.json", import.meta.url), "utf8")));
  return parts.flatMap((part) => { const recorded = new Recorded(part); return part.reports.filter((r) => recorded.has(r.time, r.lat, r.lon)).map((r) => ({ ...r, recorded })); });
}

/** Weather at cruise at places and times drawn by lot, or null if it is not recorded */
export function cruise() {
  const file = new URL("cruise.json", import.meta.url);
  if (!existsSync(file)) return null;
  const data = JSON.parse(readFileSync(file, "utf8"));
  return { samples: data.samples, recorded: new Recorded(data) };
}
