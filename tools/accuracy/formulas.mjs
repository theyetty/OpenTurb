// Formulas to try for how strong the turbulence is up high. To try an idea, add a line to FORMULAS and run compare.mjs.
import { corners, PRESSURES } from "./recorded.mjs";

const DEG = Math.PI / 180, G = 9.80665, clamp = (x, a, b) => Math.min(b, Math.max(a, x)), mix = (a, b, t) => a + (b - a) * t, ramp = (x, a, b) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/** Each gives a number that is larger where it should be rougher. Which scale does not matter, compare.mjs works that out. See signals() for what s has. */
export const FORMULAS = {
  "now": (s) => Math.max(0.13 * (s.shear * s.deformation / 1e-7 / 13.2) ** 0.8, s.breaking),
  "deformation": (s) => s.deformation,
  "deformation and hills": (s) => s.deformation * (1 + s.hills),
  "deformation, hills, shear": (s) => s.deformation * (1 + s.hills + 40 * s.shear),
  "now and hills": (s) => Math.cbrt(FORMULAS.now(s) ** 3 + (0.1 * s.hills) ** 3),
  "now and storms": (s) => Math.cbrt(FORMULAS.now(s) ** 3 + (0.15 * s.storm) ** 3),
  "all of them": (s) => s.deformation * (1 + s.hills + 40 * s.shear + 2 * s.storm),
};

/** The strongest wind in the lowest 600 m */
function strongestLow(w10, ground, levels) {
  const over = levels.filter(([z]) => z >= ground), low = over.filter(([z]) => z <= ground + 600), next = over[low.length], [z, speed] = low.at(-1) ?? [ground + 10, w10];
  return Math.max(0, ...low.map(([, wind]) => wind), next ? mix(speed, next[1], clamp((ground + 600 - z) / Math.max(1, next[0] - z), 0, 1)) : 0);
}

/** What the forecast says at a height (m), worked out in the same way as in the module */
export function signals(recorded, { time, lat, lon }, alt) {
  const places = corners(lat, lon).map((place) => recorded.place(time, place)), t = (time % 3600) / 3600, x = (lon * 2) % 1 + (lon < 0 && (lon * 2) % 1 ? 1 : 0), y = (lat * 2) % 1;
  const at = (i, key) => { const [a, b] = places[i].hourly[key] ?? [NaN, NaN]; return mix(a, b, t); };
  const blend = (of) => mix(mix(of(0), of(1), x), mix(of(2), of(3), x), y), here = (key) => blend((i) => at(i, key)), highest = (key) => Math.max(...[0, 1, 2, 3].map((i) => at(i, key)));
  const dy = 0.5 * DEG * 6371000, dx = dy * Math.cos((Math.floor(lat * 2) / 2 + 0.25) * DEG);
  const levels = PRESSURES.map((p) => {
    const wind = (i, turn) => { const [s0, s1] = places[i].hourly[`wind_speed_${p}hPa`], [d0, d1] = places[i].hourly[`wind_direction_${p}hPa`]; return mix(-s0 * turn(d0 * DEG), -s1 * turn(d1 * DEG), t); };
    const u = [0, 1, 2, 3].map((i) => wind(i, Math.sin)), v = [0, 1, 2, 3].map((i) => wind(i, Math.cos)), east = (q) => (q[1] + q[3] - q[0] - q[2]) / (2 * dx), north = (q) => (q[2] + q[3] - q[0] - q[1]) / (2 * dy);
    return { p, heights: [0, 1, 2, 3].map((i) => at(i, `geopotential_height_${p}hPa`)), winds: u.map((_, i) => Math.hypot(u[i], v[i])), z: here(`geopotential_height_${p}hPa`), warm: (here(`temperature_${p}hPa`) + 273.15) * (1000 / p) ** 0.2857, u: blend((i) => u[i]), v: blend((i) => v[i]), deformation: Math.hypot(east(u) - north(v), east(v) + north(u)) };
  });
  const layers = levels.slice(1).map((b, i) => {
    const a = levels[i], dz = b.z - a.z, shear = Math.hypot(b.u - a.u, b.v - a.v) / dz, richardson = Math.max(1e-6, (2 * G / (a.warm + b.warm)) * (b.warm - a.warm) / dz) / Math.max(1e-8, shear * shear);
    return { z: (a.z + b.z) / 2, dz, shear, richardson: Math.min(20, richardson), deformation: (a.deformation + b.deformation) / 2, breaking: 12 * shear * clamp((2 - richardson) / 1.75, 0, 1), wind: Math.hypot(a.u + b.u, a.v + b.v) / 2 };
  }).filter((l) => l.dz >= 50);
  const over = layers.findIndex((l) => l.z > alt), [a, b] = over < 0 ? [layers.at(-1), layers.at(-1)] : over ? [layers[over - 1], layers[over]] : [layers[0], layers[0]], part = a === b ? 0 : (alt - a.z) / (b.z - a.z);
  const between = Object.fromEntries(Object.keys(a).map((key) => [key, mix(a[key], b[key], part)]));

  const elevations = places.map((p) => p.elevation), ground = Math.max(...elevations), agl = Math.max(100, alt - ground), w10 = here("wind_speed_10m"), gust = here("wind_gusts_10m"), sun = here("shortwave_radiation"), mixed = here("boundary_layer_height"), cape = highest("cape");
  const depth = mixed > 0 ? clamp(mixed, 200, 4000) : mix(500, 1500, ramp(sun, 50, 500)), strongest = blend((i) => strongestLow(at(i, "wind_speed_10m"), elevations[i], levels.map((l) => [l.heights[i], l.winds[i]])));
  const friction = Math.max(0.045 * w10, Math.min((gust - w10) / 7.2, 0.4 / Math.log(600) * strongest));
  return {
    ...between, gust, cape, agl,
    /** 0 to 1: high ground with a strong wind over it */
    hills: Math.min(1, (ground - Math.min(...elevations)) / 600) * Math.min(1, gust / 15),
    /** 0 to 1: rain where the air can rise fast. NaN if the rain was not recorded */
    storm: ramp(highest("precipitation"), 0.1, 3) * Math.min(1, Math.sqrt(cape / 1500)),
    // The causes low down, which stay as they are
    low: Math.cbrt((1.25 / 1.52 * friction / Math.cbrt(0.4 * agl) * clamp(1 - agl / Math.max(depth, 600), 0, 1)) ** 3 + (sun > 50 && agl < 1.1 * depth ? 0.4 * G / 290 * 0.13 * sun / 1200 * clamp((1.1 * depth - agl) / (0.2 * depth), 0, 1) ** 3 : 0)),
    /** The cause up high fades out near the ground */
    high: ramp(agl, 300, 1500),
  };
}
