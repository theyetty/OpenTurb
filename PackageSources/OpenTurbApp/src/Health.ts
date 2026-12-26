import { APP_VERSION, ModuleDetails, ModuleStatus } from "./ModuleLink";

export interface Preset {
  name: string;
  value: number;
}

/** 1 is what real turbulence of this strength would do to this aircraft */
export const PRESETS: Preset[] = [
  { name: "Gentle", value: 0.5 },
  { name: "Realistic", value: 1 },
  { name: "Extreme", value: 1.5 },
];

/** The preset that an intensity belongs to, or "None" */
export function presetName(value: number): string {
  if (value < 0.05) return "None";
  return value < 0.85 ? "Gentle" : value < 1.15 ? "Realistic" : "Extreme";
}

export type State = "good" | "wait" | "bad";

export interface Row {
  title: string;
  state: State;
  text: string;
}

/** The sim's wind next to the forecast, and what Open Turb leaves out because of it */
export function windText(s: ModuleStatus | null): string {
  if (!s || !(s.simWindKt >= 0) || !(s.forecastWindKt >= 0)) return "Compared once you are flying";
  const parts = [`Sim ${s.simWindKt} kt, forecast ${s.forecastWindKt} kt`];
  if (!s.idle) parts.push(s.gustShare < 0.995 ? `adding ${Math.round(s.gustShare * 100)}% of the gusts` : "adding all the gusts");
  return parts.join(", ");
}

/** What works and what does not. The main page counts the bad ones, the Diagnostics page lists them all. */
export function health(s: ModuleStatus | null, d: ModuleDetails | null, silent: boolean): Row[] {
  if (silent || !s) {
    return [{ title: "Module", state: silent ? "bad" : "wait", text: silent ? "No reply. Unpause the sim, or restart it" : "Connecting..." }];
  }
  const rows: Row[] = [
    d && d.version !== APP_VERSION
      ? { title: "Module", state: "bad", text: `Version ${d.version}, but this app is ${APP_VERSION}. Restart the sim` }
      : { title: "Module", state: "good", text: d ? `Connected, version ${d.version}` : "Connected" },
  ];

  if (s.source) {
    rows.push({ title: "Weather", state: "good", text: `${s.source} (${s.km} km), ${s.time === "past" ? "past 24 hours" : "live"}` });
  } else if (s.problem) {
    rows.push({ title: "Weather", state: "bad", text: s.problem });
  } else {
    rows.push({ title: "Weather", state: "wait", text: s.loading ? "Downloading..." : s.on ? "Nothing yet" : "Not needed while off" });
  }

  // Without speed gusts it still feels right, so that alone is not a problem.
  const off = s.check.split(", ").filter((axis) => / off$/.test(axis)).map((axis) => axis.replace(/ off$/, ""));
  if (s.checking) {
    rows.push({ title: "Controls", state: "wait", text: "Checking. Fly straight and level" });
  } else if (/^stopped/.test(s.check)) {
    rows.push({ title: "Controls", state: "bad", text: "Stopped for safety. Turn Open Turb off and on" });
  } else if (off.length) {
    rows.push({ title: "Controls", state: off.join() === "speed" ? "good" : "bad", text: `Not working in this aircraft: ${off.join(", ")}` });
  } else {
    rows.push({ title: "Controls", state: s.check ? "good" : "wait", text: s.check ? "All working" : "Checked once you are flying" });
  }

  rows.push({
    title: "Turbulence",
    state: s.idle || s.checking ? "wait" : "good",
    text: s.idle || (s.checking ? "Waiting for the check" : `On, ${presetName(s.intensity).toLowerCase()} (${Math.round(s.intensity * 100)}%)`),
  });
  rows.push({ title: "Wind", state: s.simWindKt >= 0 ? "good" : "wait", text: windText(s) });
  rows.push({ title: "Aircraft", state: s.aircraft ? "good" : "wait", text: s.aircraft || "None yet" });
  if (d) {
    rows.push({ title: "Sim", state: "good", text: [d.sim && `Version ${d.sim}`, `${d.fps} fps`, d.rate !== 1 && `${d.rate}x speed`].filter(Boolean).join(", ") });
  }
  return rows;
}

export function clock(unix: number): string {
  return new Date(unix * 1000).toISOString().slice(11, 19);
}

/** Everything needed to find a fault, as text. Leaves out the position. */
export function report(s: ModuleStatus | null, d: ModuleDetails | null, silent: boolean, terrain: string): string {
  const lines = ["Open Turb report", `${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC, app ${APP_VERSION}`, ""];
  health(s, d, silent).forEach((row) => lines.push(`${row.title}: ${row.text}${row.state === "bad" ? "  <-- PROBLEM" : ""}`));
  if (s) {
    lines.push(
      "",
      `Aircraft model: ${s.airframe || "-"}`,
      `Height: ${s.altFt} ft`,
      `Region: ${s.region || "-"}, time: ${s.time}, weather for ${new Date(s.weatherTime * 1000).toISOString().slice(0, 16)}`,
      `Strength: ${s.category}, EDR ${s.edr} (shear ${s.shear}, ground ${s.ground}, heat ${s.heat}, cloud ${s.cloud})`,
      `Now: sent ${s.sent} g, felt ${s.felt} g, the sim's own gusts ${s.simGust} g`,
      `Because of the sim's wind: ${Math.round(s.groundShare * 100)}% of the rough air near the ground, ${Math.round(s.gustShare * 100)}% of the gusts`,
      `Ahead: ${s.ahead ? `${s.ahead} in ${s.aheadMinutes} min` : "nothing"}, known for ${s.aheadKnown} min`,
      `Controls check: ${s.check || "-"}`
    );
  }
  if (d) {
    const [up, level, changes] = d.simWind;
    lines.push(
      `The sim's own gusts, last minute: ${d.simWind.length ? `${up} kt up and down, ${level} kt along the ground, changing ${changes} times a second` : "not flying"}`,
      `Ground ahead: ${d.terrain}, tablet: ${terrain}`
    );
    lines.push("", "Last tests");
    Object.keys(d.tests).forEach((level) => lines.push(`${level}: ${d.tests[level]}`));
    lines.push("", "Recent events (UTC)");
    d.events.forEach(([time, text]) => lines.push(`${clock(time)}  ${text}`));
  }
  return lines.join("\r\n") + "\r\n";
}
