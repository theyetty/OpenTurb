// Draws the three images in docs from the last Light, Moderate and Severe tests saved by the module.
//   node tools/make-charts.mjs "Fenix A320" [path to openturb.json]
// Run the three tests in one aircraft first, in level flight at a normal cruise height.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [aircraft = "", file = join(process.env.LOCALAPPDATA, "Packages/Microsoft.Limitless_8wekyb3d8bbwe/LocalState/WASM/MSFS2024/yetty-openturb/work/openturb.json")] = process.argv.slice(2);
const saved = JSON.parse(readFileSync(file, "utf8")).tests;
const tests = ["Light", "Moderate", "Severe"].map((level) => {
  const text = saved[level];
  if (!text) throw new Error(`No ${level} test saved yet`);
  const get = (pattern) => Number(text.match(pattern)[1]);
  return { level, model: text.match(/^(.*?) \d+%/)[1], strength: get(/ (\d+)%/), ft: get(/%, (\d+) m/) / 0.3048, expected: get(/expected ([\d.]+) g/), measured: get(/wing ([\d.]+) g/) };
});
if (new Set(tests.map((t) => t.model)).size > 1) throw new Error("The three tests are from different aircraft");
if (tests.some((t) => t.strength !== 100)) throw new Error("Set the intensity to Realistic (100%) and test again");

const style = `<style>
  * { box-sizing: border-box; margin: 0; }
  body { width: 1600px; height: 900px; padding: 64px 80px; background: #10141c; color: #eef1f6; font-family: "Segoe UI", sans-serif; display: flex; flex-direction: column; }
  h1 { font-size: 52px; font-weight: 600; } h2 { font-size: 27px; font-weight: 400; color: #a9b3c4; margin-top: 10px; }
  .foot { margin-top: auto; font-size: 20px; color: #a9b3c4; line-height: 1.45; }
  .legend { display: flex; margin-top: 30px; font-size: 24px; } .legend span { margin-right: 44px; } .legend i { display: inline-block; width: 20px; height: 20px; border-radius: 4px; margin-right: 12px; vertical-align: -2px; }
  table { border-collapse: collapse; width: 100%; margin-top: 38px; font-size: 25px; } th, td { text-align: left; padding: 15px 20px 15px 0; border-bottom: 1px solid #2c3646; vertical-align: top; }
  th { color: #a9b3c4; font-weight: 400; font-size: 22px; } td:first-child { color: #a9b3c4; width: 23%; } td:nth-child(2) { width: 32%; } td:last-child { font-weight: 600; }
  .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 26px; margin-top: 44px; }
  .card { background: #1a2130; border-radius: 16px; padding: 28px 30px; height: 246px; border-top: 6px solid #3987e5; }
  .card b { display: block; font-size: 31px; font-weight: 600; line-height: 1.2; margin-bottom: 14px; } .card p { font-size: 23px; line-height: 1.4; color: #c9d1de; }
</style>`;

const W = 1440, H = 480, left = 80, base = 420, top = Math.ceil(Math.max(...tests.flatMap((t) => [t.expected, t.measured])) * 22) / 20;
const y = (g) => base - (g / top) * (base - 24), slot = (W - left) / 3, COLORS = ["#3987e5", "#d95926"];
const column = (x, g, color) => `<path d="M${x},${base}V${y(g) + 6}q0,-6 6,-6h84q6,0 6,6V${base}z" fill="${color}"/><text x="${x + 48}" y="${y(g) - 12}" text-anchor="middle" fill="#eef1f6" font-size="26">${g.toFixed(2)} g</text>`;
let chart = "";
for (let g = 0; g <= top + 1e-6; g += 0.05) chart += `<line x1="${left}" x2="${W}" y1="${y(g)}" y2="${y(g)}" stroke="#2c3646"/><text x="0" y="${y(g) + 7}" fill="#a9b3c4" font-size="21">${g.toFixed(2)} g</text>`;
tests.forEach((t, i) => { const mid = left + slot * (i + 0.5); chart += column(mid - 100, t.expected, COLORS[0]) + column(mid + 4, t.measured, COLORS[1]) + `<text x="${mid}" y="${base + 42}" text-anchor="middle" fill="#eef1f6" font-size="27">${t.level}</text>`; });

const heights = tests.map((t) => Math.round(t.ft / 100) * 100), feet = Math.max(...heights).toLocaleString("en-US");
const FEATURES = [
  ["Rough air from real forecasts", "Wind shear near jet streams, gusty wind over the ground, thermals and storm clouds."],
  ["Made for your aircraft", "Uses its weight, wing and speed, so a Cessna gets a rougher ride than an airliner."],
  ["More than up and down", "Sideways gusts, rolling and airspeed changes, with rough patches and calmer spells."],
  ["See it coming", "The next 10 minutes on your track, with smoother heights to try. It follows your climb too."],
  ["Know what you are flying in", "Live graphs, what is causing it, and which weather service it comes from."],
  ["You choose how rough", "Gentle, Realistic or Extreme, remembered for each aircraft."],
];
const pages = {
  "features": `<h1>More turbulence for MSFS 2024, from real weather</h1><h2>What Open Turb adds to the sim's own weather, free and inside the EFB</h2>
    <div class="cards">${FEATURES.map(([title, text]) => `<div class="card"><b>${title}</b><p>${text}</p></div>`).join("")}</div>
    <div class="foot">Works with live weather and the past 24 hours. Strength is estimated from forecasts. Weather data by Open-Meteo.com (CC BY 4.0). For simulation only.</div>`,
  "strength-check": `<h1>How close is Open Turb to real turbulence?</h1><h2>Average shake in ${aircraft || tests[0].model}, flown in MSFS 2024 at 100% intensity</h2>
    <div class="legend"><span><i style="background:${COLORS[0]}"></i>What real turbulence should give (calculated)</span><span><i style="background:${COLORS[1]}"></i>What the aircraft did in the sim (measured)</span></div>
    <svg width="${W}" height="${H}" style="margin-top:26px">${chart}</svg>
    <div class="foot">One 20-second test at each level, at about ${feet} ft. Averages are root mean square. "Calculated" uses the von Karman turbulence model with this aircraft's weight, wing and speed.<br>"Measured" comes from the aircraft's change in vertical speed, and includes any turbulence from the sim itself.</div>`,
  "what-it-adds": `<h1>What Open Turb adds to MSFS 2024</h1><h2>It works on top of the sim's own turbulence and weather, and replaces neither</h2>
    <table><tr><th></th><th>MSFS 2024 on its own</th><th>With Open Turb</th></tr>
    <tr><td>Strength</td><td>Low, Medium or Realistic</td><td>0 to 200%, remembered for each aircraft</td></tr>
    <tr><td>How strength is set</td><td>We found no published explanation</td><td>Calculated for your aircraft from a standard turbulence model</td></tr>
    <tr><td>Weather data</td><td>Its own live weather</td><td>Forecasts from national weather services, chosen by region</td></tr>
    <tr><td>Rough air ahead</td><td>&ndash;</td><td>Next 10 minutes, with smoother heights</td></tr>
    <tr><td>See what you are getting</td><td>&ndash;</td><td>Live graphs, the cause and the weather source</td></tr>
    <tr><td>Try it on demand</td><td>&ndash;</td><td>Light, Moderate and Severe tests</td></tr>
    <tr><td>Custom weather, consoles</td><td>Yes</td><td>No: PC, with live weather or the past 24 hours</td></tr></table>
    <div class="foot">&ndash; means not offered as a turbulence feature, as far as we know. Weather data by Open-Meteo.com (CC BY 4.0). For simulation only.</div>`,
};

const browser = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find(existsSync);
const work = mkdtempSync(join(tmpdir(), "openturb-charts-"));
mkdirSync(resolve(import.meta.dirname, "../docs"), { recursive: true });
for (const [name, body] of Object.entries(pages)) {
  const html = join(work, `${name}.html`), png = resolve(import.meta.dirname, "../docs", `${name}.png`);
  writeFileSync(html, `<!doctype html><meta charset="utf-8">${style}<body>${body}`);
  execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", `--user-data-dir=${join(work, "profile")}`, "--hide-scrollbars", "--window-size=1600,900", `--screenshot=${png}`, html], { stdio: "ignore", timeout: 40000 });
  console.log(png);
}
console.log(tests.map((t) => `${t.level}: calculated ${t.expected}, measured ${t.measured} (${Math.round((100 * t.measured) / t.expected)}%), ${Math.round(t.ft)} ft`).join("\n"));
