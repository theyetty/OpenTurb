// Compares how hard Open Turb shakes well-known airliners with real flights: the largest g in a minute, at cruise.
//   node tools/accuracy/airliners.mjs [--json=file] [--module=OpenTurb.wasm]
//
// Real life comes from two sources together:
// - How much g a gust gives each type: AAA AMDAR Software Technical Specification v3.0 D2 (WMO, 2011), page 7.
// - Which gusts belong to which EDR: 39 months of airline flights, Kim et al. (2017), as printed in https://doi.org/10.5194/amt-13-1373-2020
//   (equations 7 and 8). The Boeings in it were 747s and 777s, so the 737 is less certain.
// The sizes and weights are public figures for the real aircraft, not those of any add-on.
import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const AIRBUS = [0.003, 0.0324, 0.0516], BOEING = [0.0031, 0.0286, 0.0114];
// tonnes, square meters, meters, Mach, feet; reference mass in tonnes and c1 to c5 from the table
const AIRCRAFT = [
  { name: "A320-200", mass: 64, area: 122.6, span: 34.1, mach: 0.78, ft: 35000, table: [55, 35.9, 771, 27, 0.44, 40.7], flights: AIRBUS },
  { name: "A321-200", mass: 76, area: 122.6, span: 34.1, mach: 0.78, ft: 33000, table: [60, 34.8, 716, 28, 0.41, 39.3], flights: AIRBUS },
  { name: "A330-300", mass: 190, area: 361.6, span: 60.3, mach: 0.82, ft: 37000, table: [170, 5.89, 1010, 54, 0.44, 13.6], flights: AIRBUS },
  { name: "737-800", mass: 65, area: 124.6, span: 34.3, mach: 0.785, ft: 35000, table: [50, 42.2, 350, 18, 0.57, 41.9], flights: BOEING },
  { name: "747-400", mass: 300, area: 525, span: 64.4, mach: 0.85, ft: 35000, table: [250, -7.78, 3260, 120, 0.62, 10.2], flights: BOEING },
  { name: "777-200", mass: 220, area: 427.8, span: 60.9, mach: 0.84, ft: 37000, table: [170, 12.6, 198, 21, 0.72, 13.0], flights: BOEING },
  { name: "777-300ER", mass: 270, area: 436.8, span: 64.8, mach: 0.84, ft: 35000, table: [210, 13.1, 147, 19, 0.65, 12.9], flights: BOEING },
];
const LEVELS = ["Light", "Moderate", "Severe"], MINUTES = 12, FPS = 30;

/** Standard atmosphere. Speeds in m/s, but calibrated in knots. */
function air({ ft, mach }) {
  const h = ft * 0.3048, kelvin = Math.max(216.65, 288.15 - 0.0065 * h);
  const pressure = h < 11000 ? 101325 * (1 - 2.25577e-5 * h) ** 5.25588 : 22632 * Math.exp(-(h - 11000) / 6341.6);
  const impact = pressure * ((1 + 0.2 * mach ** 2) ** 3.5 - 1);
  return { h, density: pressure / (287.05 * kelvin), speed: mach * Math.sqrt(1.4 * 287.05 * kelvin), calibrated: (340.294 * Math.sqrt(5 * ((impact / 101325 + 1) ** (1 / 3.5) - 1))) / 0.514444 };
}

function realPeak({ mass, ft, table: [reference, c1, c2, c3, c4, c5], flights: [a, b, c] }, calibrated, edr) {
  const typical = c1 + c2 / (c3 + ft / 1000), factor = typical + c4 * (typical - c5) * (mass / reference - 1);
  const gust = (Math.sqrt(b * b + 4 * a * (edr - c)) - b) / (2 * a); // m/s
  return (gust * calibrated) / (factor * mass);
}

async function measure(aircraft) {
  const { Sim } = await import("../fake-sim.mjs"), { h, density, speed, calibrated } = air(aircraft);
  return LEVELS.map((level) => {
    const sim = new Sim(), felt = [];
    Object.assign(sim.vars, { "PLANE ALTITUDE": h, "PLANE ALT ABOVE GROUND": h, "AMBIENT DENSITY": density, "AIRSPEED TRUE": speed, "TOTAL WEIGHT": aircraft.mass * 1000, "WING AREA": aircraft.area, "WING SPAN": aircraft.span });
    sim.run(1);
    let edr = 0;
    for (let i = 0; i < MINUTES * 4; i++) {
      sim.send({ cmd: "test", level });
      sim.run(2, FPS);
      sim.trace = [];
      edr = sim.run(15, FPS).edr;
      felt.push(...sim.trace.map((t) => Math.abs(t.felt)));
      sim.run(4, FPS);
    }
    if (!(edr > 0.1)) throw new Error(`The ${level} test did not run`);
    const minute = 60 * FPS;
    let peak = 0;
    for (let i = 0; i < MINUTES; i++) peak += Math.max(...felt.slice(i * minute, (i + 1) * minute)) / MINUTES;
    return { peak, real: realPeak(aircraft, calibrated, edr) };
  });
}

if (!isMainThread) parentPort.postMessage(await measure(AIRCRAFT[workerData]));
else {
  const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (option("module")) process.env.OPENTURB_WASM = option("module");
  const results = [], waiting = AIRCRAFT.map((_, i) => i);
  const run = (i) => new Promise((done, failed) => new Worker(new URL(import.meta.url), { workerData: i }).once("message", (levels) => done((results[i] = { name: AIRCRAFT[i].name, levels }))).once("error", failed));
  await Promise.all(Array.from({ length: Math.min(waiting.length, availableParallelism()) }, async () => { while (waiting.length) await run(waiting.shift()); }));
  if (option("json")) writeFileSync(option("json"), JSON.stringify(results, null, 2));
  console.log(`Largest g in a minute, and how much that is of real life\n${"".padEnd(11)}${LEVELS.map((l) => l.padEnd(24)).join("")}`);
  for (const { name, levels } of results) console.log(name.padEnd(11) + levels.map(({ peak, real }) => `${peak.toFixed(2)} of ${real.toFixed(2)} g, ${Math.round((100 * peak) / real)}%`.padEnd(24)).join(""));
}
