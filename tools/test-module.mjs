// Runs the compiled WASM module against a fake sim: a simple aircraft that follows Newton and is damped by
// the air, a fake web service and a fake settings file.  node tools/test-module.mjs [--live]
// --part=2/4 runs the second quarter of the tests, so that four copies can share the work.
// --live checks real weather from Open-Meteo in every region, one request at a time.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const module = new WebAssembly.Module(readFileSync(new URL("../PackageSources/modules/OpenTurb.wasm", import.meta.url)));
const PRESSURES = [1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150];
const HEIGHTS = [110, 760, 1460, 3010, 4200, 5570, 7180, 9160, 10360, 11780, 13600];
const NOW = Date.UTC(2026, 11, 23, 15, 20) / 1000;
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: got ${a}, expected ${b} +/- ${tol}`);

/** Weather for four corners and two hours. wind(level, corner) gives m/s from the west. */
export function weather({ wind = () => 10, lapse = 0.0065, gust = 5, mean = 4, cape = 0, sun = 0, holes = [], elevation = 0 } = {}) {
  return [0, 1, 2, 3].map((corner) => {
    const two = (v) => [v, v], hourly = { time: ["a", "b"] };
    Object.assign(hourly, { wind_speed_10m: two(mean), wind_gusts_10m: two(gust), cape: two(cape), shortwave_radiation: two(sun), boundary_layer_height: two(null) });
    PRESSURES.forEach((p, i) => {
      const gone = holes.includes(p);
      hourly[`geopotential_height_${p}hPa`] = two(gone ? null : HEIGHTS[i]);
      hourly[`temperature_${p}hPa`] = two(gone ? null : 15 - lapse * Math.min(HEIGHTS[i], 11000));
      hourly[`wind_speed_${p}hPa`] = two(gone ? null : wind(i, corner));
      hourly[`wind_direction_${p}hPa`] = two(gone ? null : 270);
    });
    return { elevation, hourly };
  });
}

const places = (url) => { const q = new URL(url).searchParams, lons = q.get("longitude").split(",").map(Number); return q.get("latitude").split(",").map((lat, i) => [+lat, lons[i]]); };

class Sim {
  /** store: what the sim keeps when a motion is written. It is not always the same value. */
  constructor({ file = null, respond, now = NOW, store } = {}) {
    this.vars = { "PLANE LATITUDE": 51.3, "PLANE LONGITUDE": -0.7, "PLANE ALTITUDE": 10000, "PLANE ALT ABOVE GROUND": 9900,
      "AIRSPEED TRUE": 230, "AMBIENT DENSITY": 0.41, "TOTAL WEIGHT": 65000, "WING AREA": 125, "WING SPAN": 35.8, "G FORCE": 1,
      "SIM ON GROUND": 0, "AMBIENT IN CLOUD": 0, "AMBIENT PRECIP RATE": 0, 
      "IS SLEW ACTIVE": 0, "VELOCITY BODY X": 0, "VELOCITY BODY Y": 0, "VELOCITY BODY Z": 754,
      "ROTATION VELOCITY BODY X": 0, "ROTATION VELOCITY BODY Y": 0, "ROTATION VELOCITY BODY Z": 0 };
    this.evars = { "SIMULATION RATE": 1 };
    this.clock = now; this.setSimTime(now);
    this.file = file; this.requests = []; this.replies = []; this.statuses = []; this.names = [];
    this.respond = respond ?? (() => ({ code: 200, body: weather() }));
    this.failSets = false; this.writes = 0; this.trace = [];
    this.store = store ?? ((name, value) => value); this.worst = 0;
    this.start();
  }
  setSimTime(unix) {
    const d = new Date(unix * 1000), y = d.getUTCFullYear();
    Object.assign(this.evars, { "ZULU YEAR": y, "ZULU DAY OF YEAR": Math.floor((unix - Date.UTC(y, 0, 1) / 1000) / 86400) + 1, "ZULU TIME": ((unix % 86400) + 86400) % 86400 });
  }
  get view() { return new DataView(this.x.memory.buffer); }
  text(p, n) { const b = new Uint8Array(this.x.memory.buffer, p); return Buffer.from(b.subarray(0, n ?? b.indexOf(0))).toString(); }
  put(data) { const b = Buffer.from(data), p = this.x.malloc(b.length || 1); new Uint8Array(this.x.memory.buffer).set(b, p); return p; }
  fn(i) { return this.x.__indirect_function_table.get(i); }
  start() {
    const name = (p) => this.names.push(this.text(p)) - 1;
    const io = { file: 5n, error: false, later: [] };
    this.io = io;
    const env = {
      fsVarsGetAVarId: name, fsVarsGetUnitId: name, fsVarsGetEVarId: name,
      fsVarsAVarGet: (id, unit, params, out) => { const v = this.vars[this.names[id]]; if (v === undefined) return 2; this.view.setFloat64(out, v, true); return 0; },
      fsVarsAVarSet: (id, unit, params, value) => { if (this.failSets) return 3; assert.ok(Number.isFinite(value)); const n = this.names[id]; assert.match(n, /VELOCITY BODY/); this.writes++; this.vars[n] = this.store(n, value); return 0; },
      fsVarsEVarGet: (id, unit, out) => { this.view.setFloat64(out, this.evars[this.names[id]], true); return 0; },
      fsCommBusRegister: (n, cb) => { assert.equal(this.text(n), "OPENTURB_COMMAND"); this.command = cb; return 1; },
      fsCommBusUnregisterAll: () => 1,
      fsCommBusCall: (n, buf, size) => {
        const data = JSON.parse(this.text(buf)); assert.equal(this.view.getUint8(buf + size - 1), 0, "null terminated");
        if (this.text(n) === "OPENTURB_STATUS") this.statuses.push(data); else if (this.text(n) === "OPENTURB_RADAR") { this.radar = data; this.radars = (this.radars ?? 0) + 1; } else if (this.text(n) === "OPENTURB_DETAILS") this.details = data; else this.history = data.samples; return 1;
      },
      fsNetworkHttpRequestGet: (url, param, cb) => { this.requests.push(this.text(url)); this.replies.push({ id: BigInt(this.requests.length), cb }); return BigInt(this.requests.length); },
      fsNetworkHttpRequestGetData: () => this.put(this.body), fsNetworkHttpRequestGetDataSize: () => Buffer.byteLength(this.body),
      fsNetworkHttpCancelRequest: () => { this.cancelled = (this.cancelled ?? 0) + 1; return 1; },
      fsIOOpen: (path, flags, cb) => {
        if (this.text(path) === "\\work\\openturb-report.txt") { assert.ok(flags & 16); io.later.push(() => { io.error = !!this.failReport; this.fn(cb)(6n, 0); io.error = false; }); return 6n; }
        assert.equal(this.text(path), "\\work\\openturb.json");
        if (flags & 16) this.file = "";
        io.later.push(() => { io.error = this.file === null; this.fn(cb)(io.file, 0); }); return io.file;
      },
      fsIORead: (f, out, offset, size, cb) => { io.later.push(() => { new Uint8Array(this.x.memory.buffer).set(Buffer.from(this.file), out); this.fn(cb)(f, out, 0, size, 0); }); return 0; },
      fsIOWrite: (f, p, offset, size, cb) => { if (f === 6n) { this.report = this.text(p, size); io.later.push(() => this.fn(cb)(f, p, 0, size, 0)); return 0; } this.file = this.text(p, size); io.later.push(() => this.fn(cb)(f, p, 0, size, 0)); return 0; },
      fsIOClose: () => 0, fsIOHasError: () => (io.error ? 1 : 0), fsIOGetLastError: () => 2, fsIOGetFileSize: () => BigInt(Buffer.byteLength(this.file ?? "")),
      SimConnect_Open: (out) => { this.view.setUint32(out, 1, true); return 0; }, SimConnect_Close: () => 0,
      SimConnect_AddToDataDefinition: () => 0, SimConnect_RequestDataOnSimObject: () => 0,
      SimConnect_SubscribeToSystemEvent: (h, id, n) => { assert.equal(this.text(n), "Pause_EX1"); return 0; },
      SimConnect_CallDispatch: (h, cb) => { this.dispatch = cb; return 0; },
    };
    const wasi = { fd_close: () => 0, fd_seek: () => 0, commit_pages: () => 0, environ_get: () => 0, environ_sizes_get: (a, b) => { this.view.setUint32(a, 0, true); this.view.setUint32(b, 0, true); return 0; },
      clock_time_get: (id, precision, out) => { this.view.setBigUint64(out, BigInt(Math.floor(this.clock)) * 1000000000n, true); return 0; },
      fd_write: (fd, iov, n, out) => { let t = 0; for (let i = 0; i < n; i++) t += this.view.getUint32(iov + i * 8 + 4, true); this.view.setUint32(out, t, true); return 0; } };
    const need = WebAssembly.Module.imports(module);
    const missing = need.filter((i) => !(i.module === "env" ? env : wasi)[i.name]);
    assert.deepEqual(missing, [], "every import is one that the fake sim provides");
    this.x = new WebAssembly.Instance(module, { env, wasi_snapshot_preview1: wasi }).exports;
    this.x.__wasm_call_ctors(); this.x.module_init();
    this.aircraft("Boeing 737-800", "B738");
  }
  aircraft(title, model) {
    const p = this.x.malloc(400), b = new Uint8Array(this.x.memory.buffer, p, 400); b.fill(0);
    // SIMCONNECT_RECV_SIMOBJECT_DATA: size, version, id, request, object, define, flags, entry, out of, count, data
    const v = this.view; [360, 0, 8, 1].forEach((n, i) => v.setUint32(p + i * 4, n, true));
    b.set(Buffer.from(title), 40); b.set(Buffer.from(model), 40 + 256);
    this.fn(this.dispatch)(p, 360, 0);
  }
  opened(...version) { const p = this.x.malloc(400); new Uint8Array(this.x.memory.buffer, p, 400).fill(0); [308, 0, 2].forEach((n, i) => this.view.setUint32(p + i * 4, n, true)); version.forEach((n, i) => this.view.setUint32(p + 12 + 256 + i * 4, n, true)); this.fn(this.dispatch)(p, 308, 0); }
  pause(flag) { const p = this.x.malloc(32); [24, 0, 4, 0, 1, flag].forEach((n, i) => this.view.setUint32(p + i * 4, n, true)); this.fn(this.dispatch)(p, 24, 0); }
  send(cmd) { const b = JSON.stringify(cmd) + "\0"; this.fn(this.command)(this.put(b), b.length, 0); return this.statuses.at(-1); }
  /** Fly for a while. The fake aircraft is damped like a real one, using the same mass and wing. */
  run(seconds, fps = 30, { damped = true } = {}) {
    const dt = 1 / fps;
    for (let i = 0; i < Math.round(seconds * fps); i++) {
      const v = this.vars, before = v["VELOCITY BODY Y"];
      this.x.module_pre_sim_physics_update(dt);
      for (const a of "XYZ") this.worst = Math.max(this.worst, Math.abs(v[`ROTATION VELOCITY BODY ${a}`]));
      const push = (v["VELOCITY BODY Y"] - before) * 0.3048 / dt;
      const aspect = v["WING SPAN"] ** 2 / v["WING AREA"], mach = Math.min(v["AIRSPEED TRUE"] / 310, 0.85), lift = (2 * Math.PI * aspect) / (aspect * Math.sqrt(1 - mach * mach) + 2);
      const follow = (v["AMBIENT DENSITY"] * v["AIRSPEED TRUE"] * lift * v["WING AREA"]) / (2 * v["TOTAL WEIGHT"]);
      if (damped) {
        const drag = v["VELOCITY BODY Y"] * follow;
        v["VELOCITY BODY Y"] -= drag * dt; v["VELOCITY BODY X"] *= 1 - 0.1 * follow * dt; v["VELOCITY BODY Z"] += (754 - v["VELOCITY BODY Z"]) * 0.02 * dt;
        for (const a of "XYZ") v[`ROTATION VELOCITY BODY ${a}`] *= 1 - Math.min(1, 1.5 * dt);
        v["G FORCE"] = 1 - (drag * 0.3048) / 9.80665; // like the real sim, only the air makes g, not a written velocity
      }
      this.hands?.(v, dt); // what the pilot does
      // The sim's own bumps, which the push check has to see through
      if (this.bumps) for (const n of ["VELOCITY BODY X", "VELOCITY BODY Y", ...[..."XYZ"].map((a) => `ROTATION VELOCITY BODY ${a}`)]) v[n] += (Math.random() * 2 - 1) * this.bumps * (n.startsWith("ROT") ? 1 : 15) * dt;
      this.trace.push({ g: push / 9.80665, felt: v["G FORCE"] - 1, vy: v["VELOCITY BODY Y"] * 0.3048, roll: v["ROTATION VELOCITY BODY Z"], pitch: v["ROTATION VELOCITY BODY X"] });
      this.x.module_late_update(dt);
      this.clock += dt;
      this.io.later.splice(0).forEach((f) => f());
      for (const r of this.replies.splice(0)) {
        const answer = this.respond(this.requests.at(-1));
        if (!answer) continue; // never answers
        // Only the places that were asked for. Every place always has the same weather, whichever square it is a corner of.
        if (answer.body?.length === 4 && !answer.placed && typeof answer.body !== "string") answer.body = places(this.requests.at(-1)).map(([lat, lon]) => answer.body[(Math.abs(Math.round(lat * 2)) % 2) * 2 + (Math.abs(Math.round(lon * 2)) % 2)]);
        if (answer.body?.length === 1 && typeof answer.body !== "string") answer.body = answer.body[0]; // as the real service does
        this.body = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? "");
        this.fn(r.cb)(r.id, answer.code, 0);
      }
    }
    return this.statuses.at(-1);
  }
}

const rms = (list) => Math.sqrt(list.reduce((s, x) => s + x * x, 0) / list.length);
const mean = (list) => list.reduce((s, x) => s + x, 0) / list.length;
// Strong jet stream: wind rises quickly between 400 and 250 hPa and changes from north to south.
const jet = (i, corner) => [8, 12, 15, 20, 24, 28, 32, 52, 66, 62, 50][i] + (corner > 1 && i > 5 ? 9 : 0);

const tests = {
  "asks for the right place and time"() {
    const sim = new Sim(); sim.run(1);
    const url = new URL(sim.requests[0]), q = url.searchParams;
    assert.equal(url.origin, "https://api.open-meteo.com");
    assert.equal(q.get("latitude"), "51.00,51.00,51.50,51.50"); assert.equal(q.get("longitude"), "-1.00,-0.50,-1.00,-0.50");
    assert.equal(q.get("start_hour"), "2026-12-23T15:00"); assert.equal(q.get("end_hour"), "2026-12-23T16:00");
    assert.equal(q.get("hourly").split(",").length, 49); assert.equal(sim.requests.length, 1);
  },
  "uses the best source in each region"() {
    for (const [lat, lon, model] of [[51.4, -2.4, "ukmo_uk_deterministic_2km"], [50, 8.5, "icon_d2"], [43, -1, "meteofrance_arome_france"], [38, 24, "icon_eu"],
      [40, -100, "gfs_hrrr"], [55, -110, "gem_hrdps_continental"], [35.5, 139.7, "jma_msm"], [-33.9, 151.2, "icon_global"], [6.6, 3.3, "icon_global"], [-60, -179.9, "icon_global"]]) {
      const sim = new Sim(); Object.assign(sim.vars, { "PLANE LATITUDE": lat, "PLANE LONGITUDE": lon }); sim.run(1.5);
      const q = new URL(sim.requests[0]).searchParams; assert.equal(q.get("models"), model, `${lat}, ${lon}`);
      for (const v of q.get("longitude").split(",")) assert.ok(Math.abs(+v) <= 180, "longitude in range");
      assert.ok(sim.statuses.at(-1).source);
    }
  },
  "follows the sim clock for 24 hours back, otherwise live"() {
    for (const [offset, mode, hour] of [[0, "live", 15], [-12 * 3600, "past", 3], [-23.9 * 3600, "past", 15], [-3 * 86400, "outside", 15], [86400, "outside", 15], [200 * 86400, "outside", 15]]) {
      const sim = new Sim(); sim.setSimTime(NOW + offset); sim.run(1.5);
      const s = sim.statuses.at(-1); assert.equal(s.time, mode, `offset ${offset}`);
      const day = offset === -23.9 * 3600 ? "22" : "23";
      assert.equal(new URL(sim.requests[0]).searchParams.get("start_hour"), `2026-12-${day}T${String(hour).padStart(2, "0")}:00`);
    }
    // Across New Year and a leap year
    const sim = new Sim({ now: Date.UTC(2029, 0, 1, 2) / 1000 }); sim.setSimTime(Date.UTC(2028, 11, 31, 20) / 1000); sim.run(1.5);
    assert.equal(new URL(sim.requests[0]).searchParams.get("start_hour"), "2028-12-31T20:00");
  },
  "falls back when a source has no data, then backs off"() {
    let sim = new Sim({ respond: (url) => ({ code: 200, body: url.includes("ukmo") ? weather({ holes: PRESSURES }) : weather() }) });
    sim.run(8); assert.equal(sim.statuses.at(-1).source, "DWD ICON-D2");
    sim = new Sim({ respond: () => ({ code: 500 }) }); sim.run(120);
    assert.ok(sim.requests.length <= 12, `${sim.requests.length} requests in two minutes`); assert.match(sim.statuses.at(-1).problem, /500/);
    assert.equal(rms(sim.trace.map((t) => t.g)), 0, "no turbulence without data");
    sim = new Sim({ respond: () => ({ code: 429 }) }); sim.run(120); assert.ok(sim.requests.length <= 3, "does not hammer a busy service");
    sim = new Sim({ respond: () => null }); sim.run(40); assert.ok(sim.cancelled >= 1); assert.ok(sim.requests.length >= 2, "gives up waiting and tries the next");
    for (const body of ["not json", "[]", "{}", "[1,2,3,4]", '[{"hourly":{}},{"hourly":{}},{"hourly":{}},{"hourly":{}}]']) { sim = new Sim({ respond: () => ({ code: 200, body }) }); sim.run(3); assert.equal(sim.statuses.at(-1).source, ""); }
  },
  "a missing level or gust field is no problem"() {
    const body = weather({ holes: [150] }); body.forEach((c) => { delete c.hourly.wind_gusts_10m; c.hourly.cape = [null, null]; });
    const s = new Sim({ respond: () => ({ code: 200, body }) }).run(5); assert.ok(s.source); assert.ok(s.edr >= 0);
  },
  "downloads again only when needed"() {
    const sim = new Sim(); sim.run(60); assert.equal(sim.requests.length, 1);
    for (let i = 0; i < 60; i++) { sim.vars["PLANE LONGITUDE"] += 0.2; sim.run(5); }
    assert.ok(sim.requests.length >= 20 && sim.requests.length <= 32, `${sim.requests.length} for 12 degrees`);
    const before = sim.requests.length; sim.clock += 3600; sim.setSimTime(sim.clock); sim.run(6); assert.equal(sim.requests.length, before + 1, "next hour");
  },
  "calm air is calm and a jet stream is not"() {
    const calm = new Sim(); calm.run(60); const c = calm.statuses.at(-1); assert.ok(c.edr < 0.04, `calm ${c.edr}`);
    const sim = new Sim({ respond: () => ({ code: 200, body: weather({ wind: jet }) }) }); sim.vars["PLANE ALTITUDE"] = 9300; sim.run(60);
    const s = sim.statuses.at(-1); assert.ok(s.shear > 0.08 && s.shear < 0.45, `jet ${s.shear}`); assert.equal(s.profile.length, 16);
    assert.ok(Math.max(...s.profile.slice(8, 13)) > s.profile[5] * 1.5, `strongest near the jet: ${s.profile}`);
  },
  "gusty wind is rough near the ground, and fades with height"() {
    const at = (agl, gust) => { const sim = new Sim({ respond: () => ({ code: 200, body: weather({ mean: 8.7, gust, wind: () => 16 }) }) }); Object.assign(sim.vars, { "PLANE ALTITUDE": agl + 30, "PLANE ALT ABOVE GROUND": agl, "AIRSPEED TRUE": 75, "AMBIENT DENSITY": 1.2 }); return sim.run(20).ground; };
    near(at(100, 14.9), 0.17, 0.02, "19017G29KT at 100 m"); assert.ok(at(100, 9) < 0.13, "steady wind is smoother"); assert.ok(at(500, 14.9) < at(100, 14.9) / 2);
  },
  "gusts near the ground are as strong as the standard says"() {
    // MIL-F-8785C: up and down a tenth of the wind near the ground, and more along the ground. That goes by the average wind only, so allow some more on a gusty day.
    for (const [wind, gust, most] of [[15, 25, 1.2], [20, 35, 1.35], [25, 38, 1.2]]) {
      const sim = new Sim({ respond: () => ({ code: 200, body: weather({ mean: wind * 0.5144, gust: gust * 0.5144, wind: () => wind * 0.5144 * 1.8 }) }) }); Object.assign(sim.vars, { "PLANE ALTITUDE": 61, "PLANE ALT ABOVE GROUND": 61, "AIRSPEED TRUE": 72, "AMBIENT DENSITY": 1.2 });
      const edr = sim.run(20).ground, gusts = 1.12 * edr * Math.cbrt(61) / 0.5144, ratio = gusts / (wind / 10); console.log(`    ${wind} kt gusting ${gust}, 200 ft: ${gusts.toFixed(1)} kt up and down, standard ${(wind / 10).toFixed(1)}`); assert.ok(ratio > 0.75 && ratio < most, `${ratio}`); }
  },
  "huge forecast gusts over mountains are not taken at face value"() {
    // 44 NM from Bresso to Sion, 24 Dec 2026: 16 kt gusting 49 at the ground, 35 kt 600 m up, 58 kt at 3,100 m. The ground is at 1,453 m.
    const wind = (i) => [8, 10, 12, 30, 31, 31, 31, 31, 31, 31, 31][i], at = (agl, more = {}) => { const sim = new Sim({ respond: () => ({ code: 200, body: weather({ mean: 8.2, gust: 25.2, elevation: 1453, wind, ...more }) }) }); Object.assign(sim.vars, { "PLANE ALTITUDE": 1453 + agl, "PLANE ALT ABOVE GROUND": agl, "AIRSPEED TRUE": 45, "AMBIENT DENSITY": 1.05 }); return sim.run(20).ground; };
    const [low, high] = [30, 150].map((agl) => at(agl)); console.log(`    EDR ${low.toFixed(2)} at 100 ft and ${high.toFixed(2)} at 500 ft`); assert.ok(low > 0.3 && low < 0.5 && high < 0.3 && high > 0.12);
    assert.ok(at(30, { wind: () => 60 }) > low * 1.8, "a storm above does make it that rough"); assert.ok(at(30, { elevation: null }) > low * 1.8, "no limit if the height of the ground is not given"); assert.ok(at(30, { holes: PRESSURES.slice(0, 4) }) > 0.2, "with levels missing");
  },
  "the sim's own gusts are measured, on or off"() {
    const fly = (on, gusts, more = {}) => { const sim = new Sim(); Object.assign(sim.vars, { "PLANE ALTITUDE": 500, "PLANE ALT ABOVE GROUND": 450, "AIRSPEED TRUE": 72, "AMBIENT DENSITY": 1.2, "AMBIENT WIND X": 8, "AMBIENT WIND Y": 0, "AMBIENT WIND Z": -5, ...more }); if (!on) sim.send({ cmd: "power", on: false });
      let w = 0; sim.hands = (v, dt) => { if (gusts) { w = w * Math.exp(-dt) + Math.sqrt(1 - Math.exp(-2 * dt)) * gusts * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(6.2832 * Math.random()); v["AMBIENT WIND Y"] = w; v["AMBIENT WIND X"] = 8 + w; } }; sim.run(200); sim.send({ cmd: "history" }); sim.send({ cmd: "details" }); sim.own = mean(sim.history.slice(60).map((x) => x[3])); return sim; };
    for (const on of [true, false]) { const sim = fly(on, 1); console.log(`    ${on ? "on" : "off"}: ${sim.details.simWind.join(", ")}; peaks of ${sim.own.toFixed(3)} g`); near(sim.details.simWind[0], 1.94, 0.6, "kt up and down"); assert.ok(sim.details.simWind[1] > 0.7 && sim.details.simWind[2] > 25); assert.ok(sim.own > 0.02 && sim.own < 0.2); if (!on) assert.equal(mean(sim.history.slice(60).map((x) => x[1])), 0); }
    const calm = fly(true, 0); assert.equal(calm.own, 0); assert.deepEqual(calm.details.simWind, [0, 0, 0]); calm.vars["AMBIENT WIND Y"] = 40; calm.run(2); calm.send({ cmd: "history" }); assert.equal(calm.history.at(-1)[3], 0, "a jump to another place is no gust");
    const none = fly(true, 0, { "AMBIENT WIND Y": undefined }); assert.deepEqual(none.details.simWind, []); assert.equal(none.own, 0); Object.assign(calm.vars, { "SIM ON GROUND": 1 }); calm.run(1); calm.send({ cmd: "details" }); assert.deepEqual(calm.details.simWind, []);
  },
  "adds no more than the forecast with the sim's own wind"() {
    // 72 m/s at 170 m (the controls are checked from 500 ft), forecast 20 kt gusting 35 with 36 kt higher up. The sim's wind steady at a share of the forecast, with gusts of its own.
    const body = weather({ mean: 10.3, gust: 18, wind: () => 18.5 }), fly = ({ part = 1, gusts = 0, slow = false, intensity = 1, agl = 170, on = true, blind = false }) => { const sim = new Sim({ respond: () => ({ code: 200, body }) }); Object.assign(sim.vars, { "PLANE ALTITUDE": agl, "PLANE ALT ABOVE GROUND": agl, "AIRSPEED TRUE": 72, "AMBIENT DENSITY": 1.2 }); if (!on) sim.send({ cmd: "power", on: false }); sim.send({ cmd: "intensity", value: intensity });
      const wind = 18.5 * part; let w = 0, k = 0; if (!blind) sim.hands = (v, dt) => { w = w * Math.exp(-dt / 1.7) + Math.sqrt(1 - Math.exp(-2 * dt / 1.7)) * gusts * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(6.2832 * Math.random()); if (!slow || k++ % 30 === 0) v["AMBIENT WIND Y"] = w; v["AMBIENT WIND X"] = wind * 0.6; v["AMBIENT WIND Z"] = -wind * 0.8; }; sim.run(200); sim.send({ cmd: "history" }); const h = sim.history.slice(100), rms = (i) => Math.sqrt(mean(h.map((x) => x[i] ** 2))); return Object.assign(sim, { s: sim.statuses.at(-1), ours: rms(1), own: rms(3) }); };
    const unknown = fly({ blind: true }), same = fly({}), half = fly({ part: 0.5 }), storm = fly({ part: 2 }), none = fly({ part: 0 }); assert.ok(unknown.ours > 0.02, "sends something"); assert.equal(unknown.s.simWindKt, -1); assert.equal(unknown.s.groundShare, 1); assert.equal(unknown.s.gustShare, 1);
    near(same.s.simWindKt, 36, 1, "sim wind"); near(same.s.forecastWindKt, 36, 2, "forecast wind"); near(same.s.ground, unknown.s.ground, 0.01, "same wind, same ground"); near(half.s.ground / unknown.s.ground, 0.5, 0.04, "half the wind"); near(storm.s.ground, unknown.s.ground, 0.001, "never more than forecast"); near(none.s.ground / unknown.s.ground, 0.3, 0.02, "at least some"); near(fly({ part: 0.5, agl: 1500 }).s.groundShare, 1, 0.001, "not judged from high up");
    // The sim's gusts and ours together are as strong as ours alone would have been
    for (const gusts of [0.5, 1, 1.5]) { const x = fly({ gusts }), both = Math.hypot(x.ours, x.own); console.log(`    sim's own ${x.own.toFixed(3)} g, ours ${x.ours.toFixed(3)} g (${Math.round(100 * x.s.gustShare)}%), both ${both.toFixed(3)} g, forecast ${unknown.ours.toFixed(3)} g`); assert.ok(both < Math.max(unknown.ours, x.own) * 1.25, "too much"); assert.ok(both > unknown.ours * 0.75, "too little"); assert.ok(x.ours <= unknown.ours * 1.1); }
    const rough = fly({ gusts: 6 }); assert.ok(rough.s.gustShare < 0.05 && rough.ours < 0.01, "the sim does it all"); assert.ok(fly({ gusts: 1, intensity: 0.5 }).s.gustShare < fly({ gusts: 1, intensity: 1.5 }).s.gustShare, "goes by the chosen intensity");
    assert.equal(fly({ gusts: 3, slow: true }).s.gustShare, 1, "steps are no gusts"); const off = fly({ part: 0.5, on: false }); assert.equal(off.ours, 0); assert.equal(off.s.gustShare, 1);
    rough.send({ cmd: "test", level: "Moderate" }); rough.run(10); assert.equal(rough.statuses.at(-1).gustShare, 1, "a test has its full strength"); assert.ok(rough.statuses.at(-1).sent > 0.02);
  },
  "the radar shows the real shape of the ground"() {
    // A ridge 10 NM ahead, 3,500 m high and 3 NM wide, across the track. Ground of 1,000 m elsewhere, sinking to 300 m behind it.
    const height = (nm) => (nm > 13 ? 300 : 1000) + 2500 * Math.max(0, 1 - Math.abs(nm - 10) / 3), start = () => { const sim = new Sim(); Object.assign(sim.vars, { "PLANE ALTITUDE": 2500, "PLANE ALT ABOVE GROUND": 1500, "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 80 }); return sim; };
    const terrain = (sim, half, rays, more = {}) => { const steps = half ? 33 : 129, m = []; for (let r = 0; r < rays; r++) for (let i = 0; i < steps; i++) m.push(Math.round(height(22 * i / (steps - 1) * Math.cos((half ? -half + 2 * half * r / (rays - 1) : 0) / 57.29578)))); sim.send({ cmd: "terrain", lat: sim.vars["PLANE LATITUDE"], lon: sim.vars["PLANE LONGITUDE"], track: 90, range: 22, half, rays, m, ...more }); };
    const look = (sim, mode, n = 6, more = {}) => { for (let i = 0; i < n; i++) { sim.send({ cmd: "radar", mode, range: 20, ...more }); sim.run(0.5, 20); } return sim.radar; }, state = (sim) => (sim.send({ cmd: "details" }), sim.details.terrain), share = (r) => (r.cells.match(/~/g) ?? []).length / r.cells.length;
    const sim = start(); let r = look(sim, "vertical", 20); assert.deepEqual(r.ground, []); near(r.lat, 51.3, 0.001, "latitude"); assert.equal(state(sim), "none received"); terrain(sim, 0, 1); sim.run(0.3, 20); r = sim.radar; assert.equal(r.ground.length, 97, "shown at once"); assert.equal(state(sim), "in use");
    for (const [i, ft] of r.ground.entries()) if (Math.abs(20 * i / 96 - 13) > 0.4) near(ft, height(20 * i / 96) / 0.3048, 300, `ground at ${(20 * i / 96).toFixed(1)} NM`); assert.ok(r.lowFt < 300 / 0.3048, "down to the valley"); assert.equal(share(look(sim, "vertical")) > 0.05, true);
    // Right above the ridge it is as rough as near any ground, and there is no gap between the air and the ground
    const cell = (step, ft) => r.cells[step * r.across + Math.round((ft - r.lowFt) / (r.highFt - r.lowFt) * (r.across - 1))]; r = sim.radar; assert.ok(!"~!".includes(cell(24, r.ground[49] + 400)), "air just above the ridge"); assert.equal(cell(24, r.ground[49] - 3000), "~");
    // From above: the ridge sticks out of a level slice at 2,500 m, on every bearing, and not out of one that looks up
    r = look(sim, "horizontal"); assert.equal(share(r), 0, "one ray is not enough for the fan"); terrain(sim, 45, 31); sim.run(0.3, 20); r = sim.radar; const flat = share(r); assert.ok(flat > 0.05 && flat < 0.2, `share ${flat}`); assert.equal(r.cells[24 * r.across + 20], "~"); assert.notEqual(r.cells[10 * r.across + 20], "~"); assert.deepEqual(r.ground, []);
    r = look(sim, "horizontal", 4, { tilt: 10 }); assert.equal(share(r), 0); r = look(sim, "horizontal", 4, { tilt: -10 }); assert.ok(share(r) > 0.5, "looks down into the ground"); look(sim, "horizontal", 2, { tilt: 0 });
    // Flies on: the ridge comes closer without new heights. After a turn away, the ground is flat again until they come.
    sim.vars["PLANE LONGITUDE"] += 2 / 60 / Math.cos(51.3 / 57.29578); r = look(sim, "horizontal", 8); assert.equal(r.cells[Math.floor(8 / 20 * 48) * r.across + 20], "~"); sim.vars["GPS GROUND TRUE TRACK"] = 270; r = look(sim, "vertical", 8); assert.deepEqual(r.ground, []);
    // Answers that make no sense change nothing
    for (const [more, why] of [[{ m: Array(129).fill(0) }, "did not match the ground below"], [{ m: Array(129).fill(3900) }, "did not match the ground below"], [{ m: [1, "x"] }, "not understood"], [{ m: [] }, "not understood"], [{ m: Array(129).fill(1e6) }, "not understood"], [{ rays: 0 }, "not understood"], [{ rays: 7 }, "not understood"], [{ range: 0 }, "not understood"], [{ lat: null }, "not understood"], [{ lat: 10 }, "did not match the ground below"], [{ half: 400, rays: 3 }, "not understood"], [{ m: "no" }, "not understood"]]) { const bad = start(); look(bad, "vertical", 4); terrain(bad, 0, 1, more); assert.equal(state(bad), why, JSON.stringify(more).slice(0, 60)); assert.deepEqual(look(bad, "vertical").ground, []); }
  },
  "clouds and thermals"() {
    const run = (cape, cloud, sun = 0, agl = 5000) => { const sim = new Sim({ respond: () => ({ code: 200, body: weather({ cape, sun }) }) }); Object.assign(sim.vars, { "AMBIENT IN CLOUD": cloud, "PLANE ALTITUDE": agl, "PLANE ALT ABOVE GROUND": agl }); return sim.run(10); };
    assert.equal(run(2000, 0).cloud, 0); near(run(0, 1).cloud, 0.06, 0.01, "layer cloud"); assert.ok(run(2000, 1).cloud > 0.3, "storm cloud");
    near(run(0, 0, 600, 600).heat, 0.12, 0.03, "sunny afternoon"); assert.equal(run(0, 0, 600, 4000).heat, 0);
  },
  "moderate test: realistic size, no drift, frame rate does not matter"() {
    // Drift is only meaningful over several minutes: large gusts last for seconds.
    const ride = (fps) => { const sim = new Sim(), all = []; sim.run(1); for (let i = 0; i < 15; i++) { sim.send({ cmd: "test" }); sim.run(2, fps); sim.trace = []; sim.run(17, fps); all.push(...sim.trace); } return all; };
    const felt = {};
    for (const fps of [30, 90, 20]) {
      const t = ride(fps), r = (felt[fps] = rms(t.map((x) => x.felt))), peak = Math.max(...t.map((x) => Math.abs(x.felt))), drift = mean(t.map((x) => x.vy));
      console.log(`    ${fps} fps: rms ${r.toFixed(3)} g, peak in 4 minutes ${peak.toFixed(2)} g, roll ${(rms(t.map((x) => x.roll)) * 57.3).toFixed(2)} deg/s, pitch ${(rms(t.map((x) => x.pitch)) * 57.3).toFixed(2)} deg/s, drift ${drift.toFixed(3)} m/s`);
      assert.ok(r > 0.09 && r < 0.15, `rms ${r}`); assert.ok(peak > 0.3 && peak < 0.9, `peak ${peak}`); assert.ok(Math.abs(drift) < 0.35, `lasting climb ${drift}`);
    }
    near(felt[20] / felt[90], 1, 0.25, "same at 20 and 90 fps");
  },
  "a light aircraft gets a harder ride than an airliner"() {
    const ride = (v) => { const sim = new Sim(); Object.assign(sim.vars, { "PLANE ALTITUDE": 1500, "PLANE ALT ABOVE GROUND": 1400, "AMBIENT DENSITY": 1.06 }, v); sim.run(1); const all = []; for (let i = 0; i < 15; i++) { sim.send({ cmd: "test" }); sim.trace = []; sim.run(19); all.push(...sim.trace); } return rms(all.map((x) => x.felt)); };
    const cessna = ride({ "AIRSPEED TRUE": 57, "TOTAL WEIGHT": 1100, "WING AREA": 16.2, "WING SPAN": 11 }), jumbo = ride({ "AIRSPEED TRUE": 130, "TOTAL WEIGHT": 300000, "WING AREA": 525, "WING SPAN": 64 });
    console.log(`    C172 ${cessna.toFixed(3)} g, 747 ${jumbo.toFixed(3)} g`); assert.ok(cessna > jumbo * 1.3);
  },
  "sends nothing on the ground, paused, off, slewing or above 4x"() {
    const rough = () => { const sim = new Sim({ respond: () => ({ code: 200, body: weather({ wind: jet }) }) }); sim.vars["PLANE ALTITUDE"] = 9300; sim.run(20); assert.ok(rms(sim.trace.map((t) => t.g)) > 0.005, "sending"); return sim; };
    for (const [why, stop] of [["On the ground", (s) => (s.vars["SIM ON GROUND"] = 1)], ["Paused", (s) => s.pause(4)], ["Turned off", (s) => s.send({ cmd: "power", on: false })], ["Waiting for a flight", (s) => (s.vars["IS SLEW ACTIVE"] = 1)], ["Off above 4x time acceleration", (s) => (s.evars["SIMULATION RATE"] = 8)]]) {
      const sim = rough(); stop(sim); sim.run(0.1); sim.trace = []; const s = sim.run(2); assert.equal(s.idle, why); assert.equal(rms(sim.trace.map((t) => t.g)), 0, why);
    }
    const sim = rough(); sim.send({ cmd: "intensity", value: 0 }); sim.trace = []; sim.run(3); assert.equal(rms(sim.trace.map((t) => t.g)), 0, "0%");
  },
  "remembers intensity for each aircraft"() {
    const sim = new Sim(); sim.run(1); assert.equal(sim.statuses.at(-1).intensity, 1);
    sim.send({ cmd: "intensity", value: 0.6 }); sim.aircraft('Odd "name" \\ 1', ""); sim.run(1.1); assert.equal(sim.statuses.at(-1).intensity, 1);
    sim.send({ cmd: "intensity", value: 9 }); sim.send({ cmd: "power", on: false }); sim.run(3); assert.equal(sim.statuses.at(-1).intensity, 2);
    const again = new Sim({ file: sim.file }); again.run(1.5); const s = again.statuses.at(-1); assert.equal(s.intensity, 0.6); assert.equal(s.on, false);
    again.aircraft('Odd "name" \\ 1', ""); again.run(1.1); assert.equal(again.statuses.at(-1).intensity, 2);
    const broken = new Sim({ file: "{oops" }); broken.run(1.5); assert.equal(broken.statuses.at(-1).on, true);
  },
  "the height chart agrees with the headline"() {
    let far = 0;
    for (let k = 0; k < 40; k++) { const sim = new Sim({ respond: () => ({ code: 200, body: weather({ wind: jet }) }) }); Object.assign(sim.vars, { "PLANE ALTITUDE": 9144, "PLANE ALT ABOVE GROUND": 9100, "PLANE LONGITUDE": -0.95 + k * 0.01, "AIRSPEED TRUE": 0 }); const s = sim.run(20); far = Math.max(far, Math.abs(s.profile[10] - s.edr)); }
    console.log(`    largest difference at the aircraft's own height ${far.toFixed(3)}`); assert.ok(far < 0.02);
  },
  "corrects motion that the sim stores in other units or reversed"() {
    const plain = (f) => (n, x) => x * f, rotation = (f) => (n, x) => (n.startsWith("ROT") ? x * f : x);
    for (const [why, store, expect] of [["exact", plain(1), /^roll x1, side x1, up x1, speed x1$/], ["rotation in feet", rotation(3.28084), /^roll x3.281, side x1, up x1, speed x1$/],
      ["all in feet", plain(3.28084), /up x3.281, speed off$/], ["speed in metres", (n, x) => (n.startsWith("ROT") ? x : x * 0.3048), /roll x1, side x0.3048, up x0.3048, speed off$/], ["degrees", rotation(57.29578), /roll x57.3/], ["reversed", rotation(-1), /roll x-1/], ["one axis reversed", (n, x) => (n === "ROTATION VELOCITY BODY Z" ? -x : x), /roll x-1, side x1, up x1, speed x1$/]]) {
      for (const fps of [20, 60, 120]) {
        const sim = new Sim({ store }); Object.assign(sim.vars, { "VELOCITY BODY Y": -20, "ROTATION VELOCITY BODY X": 0.004, "ROTATION VELOCITY BODY Z": -0.01 }); sim.run(1); sim.send({ cmd: "test" });
        sim.run(4, fps); sim.trace = []; const s = sim.run(15, fps);
        assert.match(s.check, expect, `${why} at ${fps} fps`); assert.equal(s.idle, ""); assert.ok(sim.trace.every((t) => Math.abs(t.roll) < 0.15 && Math.abs(t.pitch) < 0.15), `${why}: steady`);
        const g = rms(sim.trace.map((t) => t.felt)); assert.ok(g > 0.05 && g < 0.2, `${why}: still turbulent, ${g}`);
        if (fps === 60) console.log(`    ${why.padEnd(17)} fastest rotation ever ${(sim.worst * 57.3).toFixed(1)} deg/s, ride ${g.toFixed(3)} g`);
      }
    }
  },
  "the check works in bumpy air"() {
    let good = 0;
    for (let i = 0; i < 200; i++) { const sim = new Sim({ store: (n, x) => (n.startsWith("ROT") ? x * 3.28084 : x) }); sim.bumps = 0.5; sim.run(1); sim.send({ cmd: "test" }); const s = sim.run(40, [25, 60][i % 2]); assert.ok(sim.worst < 0.3, `worst ${sim.worst}`); good += /^roll x3.281, side x1, up x1, speed x1$/.test(s.check) && s.idle === ""; }
    console.log(`    right in ${good} of 200 flights`); assert.ok(good >= 196);
  },
  "the pilot keeps control during the push check"() {
    // The same stick movements with and without the add-on, on the way up through 1,000 ft
    for (const fps of [15, 30, 60]) for (const factor of [1, 3.28084]) {
      const fly = (on) => {
        const sim = new Sim({ store: (n, x) => (n.startsWith("ROT") ? x * factor : x) }), path = []; let t = 0, bank = 0, climb = 0, checking = 0;
        Object.assign(sim.vars, { "PLANE ALTITUDE": 330, "PLANE ALT ABOVE GROUND": 300, "SIM ON GROUND": 1 }); sim.send({ cmd: "power", on }); sim.run(3, fps); sim.vars["SIM ON GROUND"] = 0;
        sim.hands = (v, dt) => { t += dt; v["ROTATION VELOCITY BODY Z"] += ([0.05, 0.05, 0, -0.05, -0.05, 0][Math.floor(t % 6)] - v["ROTATION VELOCITY BODY Z"]) * dt / 0.3; v["VELOCITY BODY Y"] += (t % 8 < 4 ? 6 : -6) * dt; v["VELOCITY BODY Z"] += 3 * dt; bank += v["ROTATION VELOCITY BODY Z"] * dt * 57.3; climb += v["VELOCITY BODY Y"] * dt; path.push([bank, climb, v["VELOCITY BODY Z"]]); };
        while (t < 45) { sim.run(0.5, fps, { damped: false }); const s = sim.statuses.at(-1); if (on && s.check.split(",").length === 4 && !s.checking) break; checking = t; }
        return { path, checking, check: sim.statuses.at(-1).check };
      };
      const mine = fly(true), alone = fly(false); assert.match(mine.check, factor === 1 ? /^roll x1, side x1, up x1, speed x1$/ : /^roll x3.281, side x1, up x1, speed x1$/);
      // The last second may already have turbulence in it.
      const far = [0, 1, 2].map((k) => Math.max(...mine.path.slice(0, -fps * 1.5).map((p, i) => Math.abs(p[k] - alone.path[i][k]))));
      console.log(`    ${fps} fps, roll x${factor}: ${mine.checking.toFixed(1)} s, off by at most ${far[0].toFixed(2)} deg of bank, ${far[1].toFixed(2)} ft of height, ${far[2].toFixed(2)} ft/s of speed`);
      assert.ok(far[0] < 1.5 && far[1] < 2 && far[2] < 1.5, `off by ${far}`);
    }
  },
  "a bumpy push check never throws the aircraft"() {
    // The last two kinds are rougher than real air, so there it may keep waiting. It must never be wrong.
    const ALL = "roll x1, side x1, up x1, speed x1";
    let ready = 0, wrong = 0; const jump = { "VELOCITY BODY X": 0, "VELOCITY BODY Y": 0, "VELOCITY BODY Z": 0, "ROTATION VELOCITY BODY Z": 0 };
    for (let i = 0; i < 120; i++) {
      const sim = new Sim(); sim.bumps = [0.5, 1, 2][i % 3]; const store = sim.store; let checking = true;
      sim.store = (n, x) => { if (checking) jump[n] = Math.max(jump[n], Math.abs(x - sim.vars[n])); return store(n, x); };
      sim.hands = (v, dt) => { v["VELOCITY BODY Z"] += (Math.random() * 2 - 1) * sim.bumps * 15 * dt; };
      sim.run(1); for (let k = 0; k < 120 && checking; k++) { sim.run(1, [20, 30, 60][Math.floor(i / 3) % 3]); const s = sim.statuses.at(-1); checking = s.checking || !s.check; }
      const s = sim.statuses.at(-1); ready += i % 3 < 1 && s.check === ALL; wrong += !checking && s.check !== ALL;
    }
    console.log(`    ready in ${ready} of 40 flights, wrong in ${wrong} of 120, largest writes ${Object.values(jump).map((x) => x.toFixed(2)).join(", ")}`);
    assert.ok(jump["VELOCITY BODY X"] < 1 && jump["VELOCITY BODY Y"] < 1 && jump["VELOCITY BODY Z"] < 1 && jump["ROTATION VELOCITY BODY Z"] < 0.25); assert.ok(ready >= 37); assert.ok(wrong <= 3);
  },
  "leaves takeoff alone until 500 ft, and tries a failed check again"() {
    const sim = new Sim({ respond: () => ({ code: 200, body: weather({ mean: 10, gust: 18 }) }) }); Object.assign(sim.vars, { "PLANE ALTITUDE": 2, "PLANE ALT ABOVE GROUND": 2, "SIM ON GROUND": 1, "AIRSPEED TRUE": 70, "AMBIENT DENSITY": 1.2 });
    sim.run(5); sim.vars["SIM ON GROUND"] = 0; for (let agl = 2; agl < 150; agl += 5) { sim.vars["PLANE ALTITUDE"] = sim.vars["PLANE ALT ABOVE GROUND"] = agl; sim.run(1); }
    assert.equal(sim.writes, 0, "nothing below 500 ft"); assert.equal(sim.statuses.at(-1).idle, "Low altitude");
    sim.vars["PLANE ALTITUDE"] = sim.vars["PLANE ALT ABOVE GROUND"] = 200; sim.failSets = true; assert.equal(sim.run(10).idle, "The sim did not accept the pushes");
    sim.failSets = false; assert.equal(sim.run(75).idle, ""); assert.match(sim.statuses.at(-1).check, /up x1/); assert.ok(sim.writes > 0);
  },
  "the first gust does not arrive all at once"() {
    // In rough air when the check ends. A push of 1 ft/s in a frame is about 1 g on the wing of a light aircraft.
    const first = [];
    for (let i = 0; i < 40; i++) {
      const sim = new Sim({ now: NOW + i * 977 }); let most = 0, at = 0; Object.assign(sim.vars, { "AIRSPEED TRUE": 60, "TOTAL WEIGHT": 1300, "WING AREA": 16.2, "WING SPAN": 11, "AMBIENT DENSITY": 1.1 }); const store = sim.store;
      sim.store = (n, x) => { if (!n.startsWith("ROT") && at) most = Math.max(most, Math.abs(x - sim.vars[n])); return store(n, x); };
      sim.run(1); sim.send({ cmd: "test", level: "Severe" }); while (sim.statuses.at(-1).checking || !sim.statuses.at(-1).check) { most = 0; sim.run(1 / 30); if (sim.statuses.at(-1).check.split(",").length === 4) at = 1; if (sim.trace.length > 3000) break; }
      sim.run(0.3); first.push(most);
    }
    console.log(`    largest push in the first moments ${Math.max(...first).toFixed(2)} ft/s`); assert.ok(Math.max(...first) < 1.5);
  },
  "leaves an axis alone if it cannot explain it"() {
    for (const [why, store] of [["odd factor", (n, x) => x * 7], ["ignored", null], ["odd factor, reversed", (n, x) => x * -0.6]]) {
      const sim = new Sim({ store }); if (!store) sim.store = (n) => sim.vars[n];
      sim.run(1); sim.send({ cmd: "test" }); const s = sim.run(30, 60); assert.match(s.check, /^roll off, side off, up off, speed off/, why); assert.equal(s.idle, "The sim did not accept the pushes");
      const n = sim.writes; sim.run(3); assert.equal(sim.writes, n, "no more writes"); assert.ok(n < 1600);
    }
    for (const wind of [2, 5, 23, 30, -60]) {
      const sim = new Sim({ store: (n, x) => (n.startsWith("ROT") ? x : x + wind) }); sim.run(1); sim.send({ cmd: "test" }); const s = sim.run(12, 60);
      assert.match(s.check, /^roll x1, side off, up off, speed off$/, `speed off by ${wind} ft/s`); assert.equal(s.idle, "");
    }
    const refused = new Sim(); refused.failSets = true; refused.run(1); refused.send({ cmd: "test" }); assert.equal(refused.run(3).idle, "The sim did not accept the pushes");
  },
  "stops at once if the sim changes its mind"() {
    const sim = new Sim(); sim.run(1); sim.send({ cmd: "test" }); sim.run(5, 60); assert.equal(sim.statuses.at(-1).idle, "");
    sim.store = (n, x) => x * 3.28084; const n = sim.writes; sim.worst = 0; const s = sim.run(3, 60); assert.equal(s.idle, "Stopped for safety"); assert.match(s.check, /^stopped: /); assert.ok(sim.worst < 1, `worst ${sim.worst}`);
    console.log(`    stopped after ${(sim.writes - n) / 4} frames, fastest rotation ${(sim.worst * 57.3).toFixed(1)} deg/s`);
    const after = sim.writes; sim.send({ cmd: "test" }); sim.run(2); assert.equal(sim.writes, after); assert.match(sim.file, /stopped: /);
    sim.store = (n, x) => x; sim.send({ cmd: "power", on: false }); sim.send({ cmd: "power", on: true }); assert.equal(sim.run(3).idle, "");
  },
  "each band feels like its name"() {
    // An A350 at 5,000 ft in cloud, where the storm energy sets the strength exactly
    const ride = (edr) => {
      const cape = ((edr - 0.06) / 0.005) ** 2 / 2, sim = new Sim({ respond: () => ({ code: 200, body: weather({ cape }) }) });
      Object.assign(sim.vars, { "AMBIENT IN CLOUD": 1, "PLANE ALTITUDE": 1600, "PLANE ALT ABOVE GROUND": 1500, "AMBIENT DENSITY": 1.06, "AIRSPEED TRUE": 150, "TOTAL WEIGHT": 230000, "WING AREA": 443, "WING SPAN": 64.75 });
      sim.run(20, 45); sim.trace = []; const s = sim.run(150, 45); near(s.edr, edr, 0.012, "strength");
      const of = (k) => rms(sim.trace.map((x) => x[k])), r = { name: s.category, felt: of("felt"), roll: of("roll") * 57.3, pitch: of("pitch") * 57.3 };
      console.log(`    EDR ${edr.toFixed(2)} ${r.name.padEnd(8)} ${r.felt.toFixed(3)} g, roll ${r.roll.toFixed(2)}, pitch ${r.pitch.toFixed(2)} deg/s`); return r;
    };
    const [calm, edge, light, rough] = [0.06, 0.09, 0.15, 0.3].map(ride);
    assert.ok(calm.felt < 0.005 && calm.roll < 0.1, "smooth is still"); assert.ok(edge.felt < 0.03 && edge.roll < 0.35, "nearly smooth"); assert.ok(light.felt > 0.04 && light.felt < 0.08, "light"); assert.ok(rough.felt > 0.08 && rough.felt < 0.15, "moderate");
    assert.equal(rough.pitch, 0, "pitching is left to the sim"); assert.ok(rough.roll > 0.4 && rough.roll < 2);
  },
  "makes g through the wing, without stalling it"() {
    // As flown on 23 December 2026, when pushing the A350 directly gave 0.023 g
    const a350 = { "PLANE ALTITUDE": 10315, "PLANE ALT ABOVE GROUND": 10200, "AMBIENT DENSITY": 0.4, "AIRSPEED TRUE": 175, "TOTAL WEIGHT": 250000, "WING AREA": 443, "WING SPAN": 64.75 };
    for (const [value, least] of [[1, 0.05], [2, 0.1]]) {
      const sim = new Sim(); Object.assign(sim.vars, a350); sim.run(1); sim.send({ cmd: "intensity", value }); const all = [];
      for (let i = 0; i < 10; i++) { sim.send({ cmd: "test" }); sim.run(2, 45); sim.trace = []; sim.run(17, 45); all.push(...sim.trace); }
      const felt = rms(all.map((x) => x.felt)), angle = Math.max(...all.map((x) => Math.abs(Math.atan(x.vy / 175)))) * 57.3;
      console.log(`    A350 at ${value * 100}%: ${felt.toFixed(3)} g, largest change of angle on the wing ${angle.toFixed(1)} deg`); assert.ok(felt > least, `${felt} g`); assert.ok(angle < 4.5, `${angle} deg`);
    }
  },
  "light, moderate and severe tests each feel like their name"() {
    for (const [name, v] of [["A350", { "PLANE ALTITUDE": 1600, "PLANE ALT ABOVE GROUND": 1500, "AMBIENT DENSITY": 1.06, "AIRSPEED TRUE": 150, "TOTAL WEIGHT": 230000, "WING AREA": 443, "WING SPAN": 64.75 }], ["A350 high", { "PLANE ALTITUDE": 9230, "AMBIENT DENSITY": 0.46, "AIRSPEED TRUE": 162, "TOTAL WEIGHT": 250000, "WING AREA": 443, "WING SPAN": 64.75 }],
      ["C172", { "PLANE ALTITUDE": 1000, "PLANE ALT ABOVE GROUND": 900, "AMBIENT DENSITY": 1.11, "AIRSPEED TRUE": 57, "TOTAL WEIGHT": 1100, "WING AREA": 16.2, "WING SPAN": 11 }]]) {
      const got = ["Light", "Moderate", "Severe"].map((level) => {
        const sim = new Sim(), all = []; Object.assign(sim.vars, v); sim.run(1);
        for (let i = 0; i < 8; i++) { sim.send({ cmd: "test", level }); const s = sim.run(4, 45); assert.equal(s.testLevel, level); assert.equal(s.category, level); sim.trace = []; sim.run(15, 45); all.push(...sim.trace); }
        assert.notEqual(sim.statuses.at(-1).idle, "Stopped for safety"); const r = { felt: rms(all.map((x) => x.felt)), peak: Math.max(...all.map((x) => Math.abs(x.felt))), roll: rms(all.map((x) => x.roll)) * 57.3, angle: Math.max(...all.map((x) => Math.abs(Math.atan(x.vy / v["AIRSPEED TRUE"])))) * 57.3 };
        console.log(`    ${name.padEnd(10)} ${level.padEnd(8)} ${r.felt.toFixed(3)} g, peak ${r.peak.toFixed(2)} g, roll ${r.roll.toFixed(1)} deg/s, wing angle up to ${r.angle.toFixed(1)} deg`); return r;
      });
      assert.ok(got[1].felt > got[0].felt * 1.4 && got[2].felt > got[1].felt * 1.25, `${name}: each one clearly stronger`); assert.ok(got[2].angle < 6.5 && got[2].peak < 1.6, `${name}: severe has limits`);
    }
  },
  "light air has some quick chop, and nothing jitters"() {
    // Share of the felt bumps that is quicker than 1 Hz and slower than 0.5 Hz, from the spectrum
    const FPS = 45, N = 640, shares = (level) => { const e = [0, 0, 0, 0]; for (let i = 0; i < 6; i++) {
      const sim = new Sim({ now: NOW + i * 977 }); Object.assign(sim.vars, { "PLANE ALTITUDE": 1600, "PLANE ALT ABOVE GROUND": 1500, "AMBIENT DENSITY": 1.06, "AIRSPEED TRUE": 150, "TOTAL WEIGHT": 230000, "WING AREA": 443, "WING SPAN": 64.75 }); sim.run(1); sim.send({ cmd: "test", level }); sim.run(4, FPS); sim.trace = []; sim.run(N / FPS + 0.1, FPS); const g = sim.trace.slice(0, N).map((x) => x.felt), m = mean(g);
      for (let k = 1; k < N / 2; k++) { let a = 0, b = 0; for (let n = 0; n < N; n++) { a += (g[n] - m) * Math.cos((2 * Math.PI * k * n) / N); b += (g[n] - m) * Math.sin((2 * Math.PI * k * n) / N); } const f = (k * FPS) / N; e[f < 0.5 ? 0 : f < 1 ? 1 : f < 3 ? 2 : 3] += a * a + b * b; } } const all = e[0] + e[1] + e[2] + e[3]; return { slow: e[0] / all, quick: (e[2] + e[3]) / all, jitter: e[3] / all }; };
    const [light, moderate, severe] = ["Light", "Moderate", "Severe"].map(shares), show = (k) => [light, moderate, severe].map((s) => `${(s[k] * 100).toFixed(0)}%`).join(", "); console.log(`    light, moderate, severe: slower than 0.5 Hz ${show("slow")}; quicker than 1 Hz ${show("quick")}; than 3 Hz ${show("jitter")}`);
    assert.ok(light.quick > moderate.quick && light.quick < 0.3 && light.jitter < 0.05, "some chop in light"); for (const s of [moderate, severe]) assert.ok(s.quick < 0.2 && s.jitter < 0.05 && s.slow > 0.45, "no jitter in rough air");
  },
  "100% is as strong as real turbulence, for each size of aircraft"() {
    // Average g for EDR 0.15, 0.30 and 0.50 above 500 m, worked out separately (von Karman spectrum, rigid aircraft)
    const real = { "A350 low": [[1600, 150, 1.06, 230000, 443, 64.75], 0.055, 0.11, 0.183], "A350 high": [[10700, 250, 0.36, 250000, 443, 64.75], 0.052, 0.104, 0.173], "737": [[10000, 230, 0.41, 65000, 125, 34.3], 0.056, 0.112, 0.187],
      "Praetor 600": [[10948, 225, 0.37, 17000, 57.5, 21.5], 0.076, 0.152, 0.253], "C182T": [[3249, 60, 0.9, 1300, 16.2, 11], 0.069, 0.139, 0.231] };
    for (const [name, [[alt, tas, density, mass, area, span], ...expected]] of Object.entries(real)) {
      let line = `    ${name.padEnd(12)}`;
      ["Light", "Moderate", "Severe"].forEach((level, i) => {
        const sim = new Sim(), all = []; Object.assign(sim.vars, { "PLANE ALTITUDE": alt, "PLANE ALT ABOVE GROUND": alt - 100, "AMBIENT DENSITY": density, "AIRSPEED TRUE": tas, "TOTAL WEIGHT": mass, "WING AREA": area, "WING SPAN": span }); sim.run(1); let s;
        for (let k = 0; k < 12; k++) { sim.send({ cmd: "test", level }); sim.run(4, 45); sim.trace = []; s = sim.run(17, 45); all.push(...sim.trace.slice(0, 45 * 15).map((x) => x.felt)); }
        assert.equal(s.resultLevel, level); near(s.resultExpected, expected[i], 0.004, `${name} ${level}: what the app expects`); assert.ok(s.resultFelt > 0);
        const felt = rms(all); line += `  ${level} ${felt.toFixed(3)} g, real ${expected[i].toFixed(3)}`; 
        // The limit that keeps gusts from stalling the wing trims the biggest ones for a slow aircraft: by about 15% over 40 flights.
        near(felt / expected[i], 1, name === "C182T" && level !== "Light" ? 0.27 : 0.15, `${name} ${level}`); near(s.resultFelt / s.resultExpected, 1, 0.4, `${name} ${level}: one test`);
      });
      console.log(line);
    }
  },
  "gusts never sit at their limit, and sent matches felt"() {
    for (const [name, v] of [["C182T", { "PLANE ALTITUDE": 3400, "PLANE ALT ABOVE GROUND": 3300, "AMBIENT DENSITY": 0.87, "AIRSPEED TRUE": 72, "TOTAL WEIGHT": 1300, "WING AREA": 16.2, "WING SPAN": 11 }], ["737", {}]]) for (const level of ["Moderate", "Severe"]) {
      const sim = new Sim(), sent = [], felt = []; Object.assign(sim.vars, v); sim.run(1);
      for (let i = 0; i < 6; i++) { sim.send({ cmd: "test", level }); sim.run(4, 45); for (let k = 0; k < 15; k++) { const s = sim.run(1, 45); sent.push(s.sent); felt.push(s.felt); } }
      const top = Math.max(...sent), flat = sent.filter((x) => x > top * 0.985).length / sent.length; assert.ok(flat < 0.06, `${name} ${level}: flat for ${flat}`); near(mean(sent) / mean(felt), 1.15, 0.45, `${name} ${level}: sent against felt`);
    }
  },
  "tells a smoothed g meter from bumps that the sim lost"() {
    for (const smooth of [false, true]) {
      const sim = new Sim(), f = sim.x.module_late_update; let meter = 1; sim.run(1);
      sim.x = { ...sim.x, module_late_update: (dt) => { const g = sim.vars["G FORCE"]; meter += (g - meter) * (1 - Math.exp(-dt / 0.5)); if (smooth) sim.vars["G FORCE"] = meter; f(dt); } };
      sim.send({ cmd: "test", level: "Light" }); sim.run(26, 50); const log = JSON.parse(sim.file).tests.Light, [sent, felt, wing] = ["sent", "felt", "wing"].map((k) => +log.match(new RegExp(`${k} ([\\d.]+) g`))[1]);
      console.log(`    ${smooth ? "smoothed" : "exact   "} meter: sent ${sent}, felt ${felt}, wing ${wing} g`); near(wing / sent, 1, 0.12, "wing"); assert.ok(smooth ? felt < sent * 0.8 : Math.abs(felt / sent - 1) < 0.12, `felt ${felt}`);
    }
  },
  "airspeed swings like real turbulence, and evens out"() {
    // Usual swings: 5 to 15 kt in light, 15 to 25 kt in moderate, more in severe. A swing is taken as low to high, 4 rms.
    for (const [name, v] of [["737", {}], ["C182T", { "PLANE ALTITUDE": 3249, "PLANE ALT ABOVE GROUND": 3091, "AMBIENT DENSITY": 0.9, "AIRSPEED TRUE": 60, "TOTAL WEIGHT": 1300, "WING AREA": 16.2, "WING SPAN": 11 }]]) {
      const got = ["Light", "Moderate", "Severe"].map((level) => {
        const sim = new Sim(), all = []; Object.assign(sim.vars, v); const base = sim.vars["AIRSPEED TRUE"], f = sim.x.module_pre_sim_physics_update, note = () => { sim.vars["AIRSPEED TRUE"] = base + (sim.vars["VELOCITY BODY Z"] - 754) * 0.3048; all.push(sim.vars["AIRSPEED TRUE"] * 1.944); };
        sim.run(1); sim.x = { ...sim.x, module_pre_sim_physics_update: (dt) => { f(dt); note(); } };
        for (let i = 0; i < 20; i++) { sim.send({ cmd: "test", level }); sim.run(19, 30); } sim.run(3); assert.notEqual(sim.statuses.at(-1).idle, "Stopped for safety");
        const swing = 4 * rms(all.map((x) => x - mean(all))), drift = mean(all) - base * 1.944; assert.match(JSON.parse(sim.file).tests[level], /airspeed \d+\.\d kt/); assert.ok(Math.abs(drift) < 1.5, `drift ${drift}`); return { swing, step: Math.max(...all.slice(1).map((x, i) => Math.abs(x - all[i]))), least: Math.min(...all) / (base * 1.944) };
      });
      console.log(`    ${name.padEnd(6)} swings ${got.map((g) => g.swing.toFixed(0)).join(", ")} kt; largest change in one frame ${got[2].step.toFixed(1)} kt; lowest ${(got[2].least * 100).toFixed(0)}% of normal speed`);
      assert.ok(got[0].swing > 5 && got[0].swing < 15 && got[1].swing > 13 && got[1].swing < 27 && got[2].swing > 24 && got[2].swing < 50, name); assert.ok(got[2].step < 4 && got[2].least > 0.8, "gentle enough");
    }
  },
  "sideways and speed gusts are stronger near the ground"() {
    const ride = (agl, axis) => { const sim = new Sim(), all = []; Object.assign(sim.vars, { "AMBIENT DENSITY": 1.2, "AIRSPEED TRUE": 72 }); sim.run(12); Object.assign(sim.vars, { "PLANE ALTITUDE": agl, "PLANE ALT ABOVE GROUND": agl }); for (let i = 0; i < 25; i++) { sim.send({ cmd: "test" }); sim.run(2); for (let k = 0; k < 17 * 30; k++) { sim.run(1 / 30); all.push(sim.vars[`VELOCITY BODY ${axis}`] * 0.3048); } } return rms(all.map((x) => x - mean(all))); };
    const [low, high] = [50, 305].map((agl) => ride(agl, "Z") / ride(agl, "Y")); console.log(`    speed gusts against up and down gusts: ${low.toFixed(2)} at 160 ft, ${high.toFixed(2)} at 1,000 ft`); assert.ok(low > high * 1.2);
  },
  "no roll is far bigger than the usual ones"() {
    // Low in 17 kt gusting 29. In the standard model the largest in 10 minutes is about 4 times the average.
    for (const [name, v] of [["737", { "AIRSPEED TRUE": 80 }], ["C182T", { "AIRSPEED TRUE": 39, "TOTAL WEIGHT": 1300, "WING AREA": 16.2, "WING SPAN": 11 }]]) {
      const ratios = [0, 1, 2, 3, 4, 5].map((i) => { const sim = new Sim({ now: NOW + i * 977, respond: () => ({ code: 200, body: weather({ mean: 8.7, gust: 14.9 }) }) }); Object.assign(sim.vars, { "PLANE ALTITUDE": 400, "PLANE ALT ABOVE GROUND": 300, "AMBIENT DENSITY": 1.2 }, v); sim.run(15); Object.assign(sim.vars, { "PLANE ALTITUDE": 160, "PLANE ALT ABOVE GROUND": 60 }); sim.run(25); sim.trace = []; sim.run(600, 20); const all = sim.trace.map((x) => x.roll); return Math.max(...all.map(Math.abs)) / rms(all); });
      console.log(`    ${name.padEnd(6)} largest roll is ${Math.min(...ratios).toFixed(1)} to ${Math.max(...ratios).toFixed(1)} times the average`); assert.ok(mean(ratios) < 4.1, `${name}: ${mean(ratios)}`);
    }
  },
  "leaves forward speed alone if it is the odd one out"() {
    for (const [why, wrong] of [["in other units", (x) => x * 3.28084], ["reversed", (x) => -x], ["off by the wind", (x) => x + 40], ["odd factor", (x) => x * 1.3]]) {
      const sim = new Sim({ store: (n, x) => (n === "VELOCITY BODY Z" ? wrong(x) : x) }); let writes = 0; const store = sim.store; sim.store = (n, x) => { writes += n === "VELOCITY BODY Z"; return store(n, x); };
      sim.run(1); sim.send({ cmd: "test" }); const s = sim.run(10, 60); assert.match(s.check, /^roll x1, side x1, up x1, speed off$/, why); assert.equal(s.idle, ""); const z = sim.vars["VELOCITY BODY Z"]; assert.ok(Math.abs(z - 754) < 60, `${why}: left at ${z}`); const n = writes; sim.run(3); assert.equal(writes, n, "no more writes");
      console.log(`    ${why.padEnd(16)} given up after ${n} writes, speed ${z.toFixed(0)} of 754 ft/s`);
    }
  },
  "never downloads the same weather twice"() {
    // The free weather service has a daily limit. Fast over the far north and past the change of hour, then up and down over one place.
    const fly = (lat, lon, speed, track, seconds, back = Infinity) => {
      const sim = new Sim({ now: Math.floor(NOW / 3600) * 3600 + 3000 }), R = Math.PI / 180; let here = [lat, lon], way = track;
      Object.assign(sim.vars, { "GROUND VELOCITY": speed, "AIRSPEED TRUE": speed });
      for (let s = 0; s < seconds; s++) {
        if (s && s % back === 0) way = (way + 180) % 360;
        here = [here[0] + speed * Math.cos(way * R) / 6371000 / R, here[1] + speed * Math.sin(way * R) / 6371000 / R / Math.cos(here[0] * R)];
        Object.assign(sim.vars, { "PLANE LATITUDE": here[0], "PLANE LONGITUDE": here[1], "GPS GROUND TRUE TRACK": way }); sim.run(1, 2);
      }
      return sim.requests;
    };
    for (const [name, ...flight] of [["fast in the far north", 70, -20, 290, 300, 1500], ["fast and diagonal", 45, 0, 250, 140, 1500], ["back and forth", 51.3, -0.7, 60, 340, 3000, 900]]) {
      const all = fly(...flight), each = all.flatMap((url) => places(url).map((p) => [p, new URL(url).searchParams.get("start_hour"), new URL(url).searchParams.get("models")].join())), different = new Set(each).size; console.log(`    ${name.padEnd(22)} ${all.length} downloads, ${each.length} places instead of ${all.length * 4}, ${different} different`); assert.equal(each.length, different, name);
    }
  },
  "warns of rough air ahead, and the warning comes true"() {
    // Calm in the west, strong shear from 0 degrees east. Flying east at 230 m/s, about 60 km away.
    const rough = (i) => jet(i, 2) * 1.35, respond = (url) => { const q = new URL(url).searchParams, lons = q.get("longitude").split(",").map(Number), a = weather(), b = weather({ wind: rough }); return { code: 200, placed: true, body: lons.map((lon, i) => (lon >= 0 ? b : a)[i]) }; };
    const start = (more = {}) => { const sim = new Sim({ respond }); Object.assign(sim.vars, { "PLANE LONGITUDE": -0.9, "PLANE ALTITUDE": 8200, "PLANE ALT ABOVE GROUND": 8100, "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 230 }, more); return sim; };
    const fly = (sim, seconds) => { const list = []; for (let i = 0; i < seconds; i++) { sim.vars["PLANE LONGITUDE"] += 230 / 6371000 / Math.cos(51.3 * Math.PI / 180) * 57.29578; list.push(sim.run(1, 20)); } return list; };
    const sim = start(), list = fly(sim, 600), first = list.findIndex((s) => s.ahead && s.aheadMinutes > 0), there = list.findIndex((s) => s.edr >= (list[first]?.ahead === "Severe" ? 0.45 : 0.2));
    assert.ok(first >= 0, "a warning"); const told = list.map((s) => `${s.ahead} ${s.smoothDownFt} ${s.smoothUpFt}`), changes = told.filter((x, i) => i && x !== told[i - 1]).length, jumps = list.filter((s, i) => i && s.ahead && s.aheadMinutes > list[i - 1].aheadMinutes + 1 && list[i - 1].ahead === s.ahead && list[i - 1].aheadMinutes > 0).length; assert.ok(changes < 14 && jumps < 4, `steady: ${changes} changes, ${jumps} jumps`); assert.ok(there > first, "then the turbulence"); const w = list[first], late = (there - first) / 60; console.log(`    ${w.ahead} in ${w.aheadMinutes} min, came after ${late.toFixed(1)} min; smoother at ${w.smoothDownFt} or ${w.smoothUpFt} ft; weather known for ${w.aheadKnown} min; ${sim.requests.length} downloads`);
    near(late, w.aheadMinutes, 1, "minutes");
    for (const ft of [w.smoothDownFt, w.smoothUpFt].filter(Boolean)) { const other = start({ "PLANE ALTITUDE": ft * 0.3048, "PLANE ALT ABOVE GROUND": ft * 0.3048 - 100 }); fly(other, 12); const all = fly(other, there + 60); assert.ok(Math.max(...all.map((s) => s.edr)) < 0.21, `${ft} ft is smoother: ${Math.max(...all.map((s) => s.edr))}`); }
    // Loading ahead costs nothing: the same flight without it needs as many boxes.
    const plain = start({ "GROUND VELOCITY": 0 }); fly(plain, 600); assert.ok(sim.requests.length <= plain.requests.length + 6, `${sim.requests.length} against ${plain.requests.length}`); assert.equal(new Set(sim.requests).size, sim.requests.length, "nothing downloaded twice");
    assert.equal(plain.statuses.at(-1).ahead, "");
  },
  "the route strip agrees with the warning, and comes true"() {
    const respond = () => ({ code: 200, body: weather({ wind: (i, c) => (i <= 6 ? 12 : 72) + (c > 1 ? 4 : 0) }) }), sim = new Sim({ respond }), list = []; let alt = 16000 * 0.3048;
    Object.assign(sim.vars, { "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 230, "AUTOPILOT ALTITUDE LOCK VAR": 33000 * 0.3048 });
    for (let i = 0; i < 700; i++) { const rate = Math.min(10, 33000 * 0.3048 - alt); alt += rate; Object.assign(sim.vars, { "PLANE ALTITUDE": alt, "PLANE ALT ABOVE GROUND": alt - 100, "VERTICAL SPEED": rate }); sim.vars["PLANE LONGITUDE"] += 230 / 6371000 / Math.cos(51.3 * Math.PI / 180) * 57.29578; list.push({ ...sim.run(1, 10), ft: alt / 0.3048 }); }
    assert.deepEqual([list[2].route, list[2].routeFt], [[], []], "nothing until the track is steady");
    const early = list[60]; assert.equal(early.route.length, 61); assert.equal(early.routeFt.length, 6); near(early.routeFt[0], early.ft, 60, "height now"); assert.equal(early.routeFt[5], 33000, "levels off");
    let off = 0, n = 0; for (let t = 60; t < 400; t += 20) for (let k = 0; k <= 27; k += 3) { const later = list[t + k * 10]; if (later) { off += Math.abs(list[t].route[k] - later.edr); n++; } } const wrong = off / n; console.log(`    the strip was off by EDR ${wrong.toFixed(3)} on average, up to 4.5 min ahead`); assert.ok(wrong < 0.03, "comes true");
    let checked = 0; for (const s of list.slice(60)) if (s.ahead && s.aheadMinutes >= 1) { const first = s.route.findIndex((e) => e >= 0.2); if (first > 0) { near(first / 6, s.aheadMinutes, 1.4, "same start as the warning"); checked++; } } assert.ok(checked > 60, `${checked} seconds compared`);
    sim.vars["GPS GROUND TRUE TRACK"] = 140; assert.deepEqual(sim.run(2).route, [], "empty in a turn"); assert.ok(sim.run(12).route.length > 1, "back after it"); sim.send({ cmd: "power", on: false }); assert.deepEqual(sim.run(2).route, [], "empty when off");
  },
  "the radar shows the air that the aircraft then meets"() {
    const respond = () => ({ code: 200, body: weather({ wind: jet }) }), sim = new Sim({ respond }), pictures = [], met = [];
    Object.assign(sim.vars, { "PLANE ALTITUDE": 9300, "PLANE ALT ABOVE GROUND": 9200, "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 230 });
    const cell = (r, step, side) => (r.cells.charCodeAt(step * r.across + side) - 48) / 100;
    for (let i = 0; i < 700; i++) {
      if (i % 3 === 0) sim.send({ cmd: "radar", mode: i % 60 < 30 ? "vertical" : "horizontal", range: 60 });
      sim.vars["PLANE LONGITUDE"] += 230 / 6371000 / Math.cos(51.3 * Math.PI / 180) * 57.29578; const before = sim.radar; met.push(sim.run(1, 30).edr); if (sim.radar !== before) pictures.push([i, sim.radar]);
    }
    const off = { vertical: [], horizontal: [] };
    for (const [i, r] of pictures) { assert.equal(r.cells.length, r.steps * r.across); assert.equal(r.path.length, 25);
      for (let step = 2; step < r.steps; step++) { const later = i + Math.round((step + 0.5) / r.steps * r.range * 1852 / 230) + 3, own = r.mode === "horizontal" ? (r.across - 1) / 2 : (r.altFt - r.lowFt) / (r.highFt - r.lowFt) * (r.across - 1), k = Math.min(r.across - 2, Math.floor(own)), seen = cell(r, step, k) * (1 - own + k) + cell(r, step, k + 1) * (own - k); if (i > 60 && later < met.length && seen >= 0) off[r.mode].push(Math.abs(seen - met[later])); } }
    console.log(`    off by EDR ${mean(off.vertical).toFixed(3)} (vertical) and ${mean(off.horizontal).toFixed(3)} (horizontal) on average, ${pictures.length} pictures`);
    assert.ok(off.vertical.length > 1000 && off.horizontal.length > 1000); assert.ok(mean(off.vertical) < 0.03 && mean(off.horizontal) < 0.03);
    const { cells } = sim.radar; assert.ok(new Set(cells).size > 5, "something to see");
  },
  "the radar downloads nothing extra, except to the sides while it is on screen"() {
    const fly = (mode, { minutes = 20, stop = Infinity } = {}) => { const sim = new Sim(); Object.assign(sim.vars, { "GPS GROUND TRUE TRACK": 60, "GROUND VELOCITY": 240, "PLANE LATITUDE": 40 });
      for (let i = 0; i < minutes * 60; i++) { if (mode && i % 3 === 0 && i < stop) sim.send({ cmd: "radar", mode, range: 60 }); sim.vars["PLANE LATITUDE"] += 240 * 0.5 / 6371000 * 57.29578; sim.vars["PLANE LONGITUDE"] += 240 * 0.866 / 6371000 / Math.cos(sim.vars["PLANE LATITUDE"] * Math.PI / 180) * 57.29578; sim.run(1, 15); }
      sim.places = sim.requests.flatMap((url) => places(url).map((p) => p + new URL(url).searchParams.get("start_hour") + new URL(url).searchParams.get("models"))); assert.equal(new Set(sim.places).size, sim.places.length, "nothing twice"); return sim; };
    const none = fly(""), vertical = fly("vertical"), horizontal = fly("horizontal"), looked = fly("horizontal", { stop: 60 }), n = (x) => x.places.length;
    console.log(`    20 min at 470 kt: ${n(none)} places without, ${n(vertical)} vertical, ${n(horizontal)} horizontal, ${n(looked)} horizontal for the first minute only`);
    assert.equal(n(vertical), n(none)); assert.ok(n(horizontal) < n(none) + 60); assert.ok(n(looked) < n(none) + 30); assert.equal(none.radars, undefined);
    const pictures = looked.radars; looked.run(10); assert.equal(looked.radars, pictures, "stops when nobody looks");
    // Moved to a new place every 42 seconds with the picture open, until the limit is reached
    const move = (mode) => { const sim = new Sim(); Object.assign(sim.vars, { "GROUND VELOCITY": 0 }); for (let k = 0; k < 90; k++) { sim.vars["PLANE LATITUDE"] = -60 + 2 * (k % 60); sim.vars["PLANE LONGITUDE"] = -100 + Math.floor(k / 60) * 50 + (k % 2) * 20; for (let t = 0; t < 14; t++) { if (mode) sim.send({ cmd: "radar", mode, range: 60 }); sim.run(3, 15); } } sim.places = sim.requests.flatMap(places); return sim; };
    const long = move("horizontal"), plain = move(""); console.log(`    90 far places: ${n(long)} places, ${n(plain)} without`); assert.ok(n(long) > n(plain) + 590 && n(long) < n(plain) + 604); assert.equal(long.radar.limited, true); long.send({ cmd: "radar", mode: "vertical", range: 60 }); long.run(3); assert.equal(long.radar.limited, false);
  },
  "a tilted radar shows the air along a climb or descent"() {
    // One layer of strong shear around 27,000 ft, flown through at a steady climb. The slice points along the path.
    const respond = () => ({ code: 200, body: weather({ wind: (i, c) => (i <= 6 ? 12 : 72) + (c > 1 ? 4 : 0) }) });
    for (const [from, rate] of [[20000, 10], [34000, -10]]) {
      const right = Math.atan(rate / 200) * 57.29578, wrong = {}; for (const tilt of [right, 0]) {
        const sim = new Sim({ respond }), seen = [], met = []; let alt = from * 0.3048; Object.assign(sim.vars, { "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 200, "AIRSPEED TRUE": 200 });
        for (let i = 0; i < 330; i++) { alt += rate; Object.assign(sim.vars, { "PLANE ALTITUDE": alt, "PLANE ALT ABOVE GROUND": alt - 100 }); sim.vars["PLANE LONGITUDE"] += 200 / 6371000 / Math.cos(51.3 * Math.PI / 180) * 57.29578; if (i % 2 === 0) sim.send({ cmd: "radar", mode: "horizontal", range: 30, tilt }); const before = sim.radar; met.push(sim.run(1, 20).edr); if (sim.radar !== before) seen.push([i, sim.radar]); }
        const off = []; for (const [i, r] of seen) for (let step = 2; step < r.steps; step++) { const later = i + Math.round((step + 0.5) / r.steps * r.range * 1852 / 200), code = r.cells.charCodeAt(step * r.across + (r.across - 1) / 2); if (i > 40 && later < met.length && code >= 48 && code < 126) off.push(Math.abs((code - 48) / 100 - met[later])); } assert.ok(off.length > 500); wrong[tilt === 0 ? "flat" : "tilted"] = mean(off); }
      console.log(`    ${rate > 0 ? "climb" : "descent"}: off by EDR ${wrong.tilted.toFixed(3)} tilted, ${wrong.flat.toFixed(3)} flat`); assert.ok(wrong.tilted < 0.03 && wrong.flat > 2 * wrong.tilted); }
    const sim = new Sim(); sim.send({ cmd: "radar", tilt: 99 }); sim.run(2); assert.equal(sim.radar.tilt, 10); sim.send({ cmd: "radar", tilt: "x" }); sim.run(2); assert.equal(sim.radar.tilt, 10); sim.send({ cmd: "radar", tilt: -3 }); sim.run(1); sim.send({ cmd: "radar" }); sim.run(2); assert.equal(sim.radar.tilt, -3, "kept for the other tablet");
  },
  "two copies of the tablet show the same radar"() {
    // The cockpit tablet and its pop-out window both ask. Only a button changes the picture, whoever asks next.
    const sim = new Sim(); Object.assign(sim.vars, { "GROUND VELOCITY": 230 }); const both = (n = 6) => { for (let i = 0; i < n; i++) { sim.send({ cmd: "radar" }); sim.run(0.5); } }; both(); assert.deepEqual([sim.radar.mode, sim.radar.range, sim.radar.tilt], ["horizontal", 30, 0]);
    for (const [more, expect] of [[{ mode: "vertical" }, ["vertical", 30, 0]], [{ range: 15 }, ["vertical", 15, 0]], [{ mode: "horizontal" }, ["horizontal", 15, 0]], [{ tilt: -2 }, ["horizontal", 15, -2]], [{ range: 60 }, ["horizontal", 60, -2]], [{ mode: "vertical" }, ["vertical", 60, -2]]]) { sim.send({ cmd: "radar", ...more }); sim.run(0.3, 20); assert.deepEqual([sim.radar.mode, sim.radar.range, sim.radar.tilt], expect); both(12); assert.deepEqual([sim.radar.mode, sim.radar.range, sim.radar.tilt], expect, "stays"); }
    sim.run(10); both(); assert.equal(sim.radar.range, 60, "kept while closed");
  },
  "a press of a radar button shows at once, and new weather soon after"() {
    for (const low of [false, true]) { const sim = new Sim(); Object.assign(sim.vars, { "GROUND VELOCITY": low ? 80 : 230, "GPS GROUND TRUE TRACK": 60 }); if (low) Object.assign(sim.vars, { "PLANE ALTITUDE": 600, "PLANE ALT ABOVE GROUND": 300 }); for (let i = 0; i < 20; i++) { sim.send({ cmd: "radar", mode: "horizontal", range: 30 }); sim.run(2, 20); }
      let slowest = 0; for (const range of [15, 60, 30, 60]) { sim.send({ cmd: "radar", range }); let t = 0; while (sim.radar.range !== range) { sim.run(0.05, 20); t += 0.05; assert.ok(t < 2); } slowest = Math.max(slowest, t); let full = t; while (sim.radar.cells.includes("!")) { sim.run(0.5, 20); full += 0.5; sim.send({ cmd: "radar" }); assert.ok(full < 15, "filled in"); } console.log(`    ${low ? "low" : "high"}, ${range} NM at 20 fps: shown after ${t.toFixed(2)} s, complete after ${full.toFixed(1)} s`); } assert.ok(slowest < 0.4, `${slowest} s`); }
  },
  "the radar is off on the ground and below 500 ft, and downloads nothing there"() {
    const fly = (mode) => { const sim = new Sim(); Object.assign(sim.vars, { "SIM ON GROUND": 1, "PLANE ALTITUDE": 300, "PLANE ALT ABOVE GROUND": 0, "GROUND VELOCITY": 0, "AIRSPEED TRUE": 0, "PLANE HEADING DEGREES TRUE": 270 }); sim.look = (seconds) => { for (let i = 0; i < seconds; i++) { if (mode) sim.send({ cmd: "radar", mode, range: 60 }); sim.run(1, 20); } return sim.statuses.at(-1).radarOff; }; return sim; };
    const to = (sim, ft) => Object.assign(sim.vars, { "SIM ON GROUND": ft ? 0 : 1, "PLANE ALTITUDE": 300 + ft * 0.3048, "PLANE ALT ABOVE GROUND": ft * 0.3048, "GROUND VELOCITY": 80, "AIRSPEED TRUE": 80 });
    const plain = fly(""); plain.look(60); for (const mode of ["vertical", "horizontal"]) { const sim = fly(mode); assert.equal(sim.look(60), "ground"); assert.equal(sim.radars, undefined, "no pictures"); assert.equal(sim.requests.length, plain.requests.length, "no downloads");
      to(sim, 300); assert.equal(sim.look(10), "low"); assert.equal(sim.radars, undefined); to(sim, 480); assert.equal(sim.look(5), "low"); to(sim, 520); assert.equal(sim.look(2), ""); assert.ok(sim.radars > 0, "starts at once"); to(sim, 450); assert.equal(sim.look(3), "", "does not flicker over hills"); to(sim, 380); assert.equal(sim.look(3), "low"); to(sim, 2000); sim.look(40); assert.ok(!sim.radar.cells.includes("!"), "all there"); to(sim, 0); assert.equal(sim.look(2), "ground"); const n = sim.radars; sim.look(5); assert.equal(sim.radars, n, "off after landing"); }
  },
  "the radar knows the ground, the climb and its own height"() {
    const sim = new Sim(); Object.assign(sim.vars, { "PLANE ALTITUDE": 1500, "PLANE ALT ABOVE GROUND": 1200, "GPS GROUND TRUE TRACK": 0, "GROUND VELOCITY": 60, "AUTOPILOT ALTITUDE LOCK VAR": 3000 }); const look = (more) => { sim.send({ cmd: "radar", mode: "vertical", range: 15, ...more }); sim.run(2); return sim.radar; };
    for (let i = 0; i < 60; i++) { sim.vars["PLANE ALTITUDE"] += 5; sim.vars["PLANE ALT ABOVE GROUND"] += 5; sim.run(1, 20); }
    let r = look(); near((r.altFt - r.lowFt) / 10000, 0.25, 0.03, "looks up in a climb"); assert.equal(r.highFt - r.lowFt, 10000);  assert.ok(r.path[24] > r.path[0] && Math.max(...r.path) <= 9850, `climbs to the selected height: ${r.path}`); near(r.path[24], 9843, 5, "levels off"); assert.ok(r.cells.includes("!") || r.cells.includes("0"));
    r = look({ mode: "horizontal", tilt: -10 }); assert.equal(r.mode, "horizontal"); assert.ok(r.cells.endsWith("~~~") && !r.cells.startsWith("~"), "tilted into the ground further on");
    for (const bad of [{ mode: 7 }, { range: "x" }, { range: 1e9 }, { mode: "sideways" }]) look(bad);
    // Low down, most of the picture is above the ground, and without gaps where the weather is known.
    const low = new Sim(); Object.assign(low.vars, { "PLANE ALTITUDE": 600, "PLANE ALT ABOVE GROUND": 300, "GROUND VELOCITY": 50 }); for (let i = 0; i < 40; i++) { low.send({ cmd: "radar", mode: "vertical" }); low.run(1, 20); } r = low.radar; near(r.lowFt, 984 - 500, 5, "only a little of the ground"); assert.equal(r.range, 15, "a slow aircraft sees less far"); near((r.cells.match(/~/g) ?? []).length / r.cells.length, 0.05, 0.03, "share of ground"); assert.ok(!r.cells.includes("!"), "no gaps");
    // An aircraft whose vertical speed reads nonsense: only the real change in height counts.
    const level = new Sim(); Object.assign(level.vars, { "GPS GROUND TRUE TRACK": 0, "GROUND VELOCITY": 200, "VERTICAL SPEED": 91 }); for (let i = 0; i < 40; i++) { level.vars["PLANE LATITUDE"] += 0.0018; level.run(1, 20); } level.send({ cmd: "radar", mode: "vertical" }); level.run(3); assert.equal(new Set(level.radar.path).size, 1); assert.equal(new Set(level.statuses.at(-1).routeFt).size, 1);
  },
  "suggests heights that really are smoother"() {
    // One thin layer of strong shear, around 27,000 ft
    const respond = () => ({ code: 200, body: weather({ wind: (i, c) => (i <= 6 ? 12 : 52) + (c > 1 ? 4 : 0) }) });
    const fly = (ft, seconds) => { const sim = new Sim({ respond }), list = []; Object.assign(sim.vars, { "PLANE ALTITUDE": ft * 0.3048, "PLANE ALT ABOVE GROUND": ft * 0.3048 - 100, "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 230 }); for (let i = 0; i < seconds; i++) { sim.vars["PLANE LONGITUDE"] += 0.0033; list.push(sim.run(1, 20)); } return list; };
    const s = fly(27000, 120).at(-1); assert.ok(s.ahead, "rough here"); assert.equal(s.aheadKnown, 10); assert.ok(s.smoothDownFt || s.smoothUpFt, "somewhere to go"); let line = `    ${s.ahead} at 27,000 ft;`;
    for (const ft of [s.smoothDownFt, s.smoothUpFt].filter(Boolean)) { const most = Math.max(...fly(ft, 600).slice(20).map((x) => x.edr)); line += ` ${ft} ft at most EDR ${most.toFixed(2)};`; assert.ok(most < 0.2, `${ft} ft: ${most}`); } console.log(line);
  },
  "follows a climb or descent"() {
    // One thin layer of strong shear, around 27,000 ft
    const respond = () => ({ code: 200, body: weather({ wind: (i, c) => (i <= 6 ? 12 : 72) + (c > 1 ? 4 : 0) }) });
    const fly = ({ from, climb, to, seconds = 900, bumps = 0 }) => { // feet, m/s
      const sim = new Sim({ respond }), list = []; let alt = from * 0.3048; Object.assign(sim.vars, { "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 230, "AUTOPILOT ALTITUDE LOCK VAR": (to ?? 0) * 0.3048 });
      for (let i = 0; i < seconds; i++) {
        const target = to === undefined ? Infinity : to * 0.3048, rate = climb > 0 ? Math.min(climb, target - alt) : climb < 0 && to !== undefined ? Math.max(climb, target - alt) : climb; alt += rate;
        Object.assign(sim.vars, { "PLANE ALTITUDE": alt, "PLANE ALT ABOVE GROUND": alt - 100, "VERTICAL SPEED": rate + bumps * Math.sin(i * 1.7) }); sim.vars["PLANE LONGITUDE"] += 0.0033; list.push({ ...sim.run(1, 10), ft: alt / 0.3048 });
      } return list; };
    for (const [name, plan] of [["climb", { from: 16000, climb: 10, to: 37000 }], ["climb, nothing selected", { from: 16000, climb: 10, seconds: 600 }], ["descent", { from: 37000, climb: -9, to: 12000 }]]) {
      const list = fly(plan), up = plan.climb > 0, first = list.findIndex((s) => s.ahead && s.aheadMinutes >= 2 && (up ? s.smoothUpFt : s.smoothDownFt)), w = list[first]; assert.ok(w, `${name}: a warning`); assert.equal(w.aheadWay, up ? 1 : -1);
      const there = list.findIndex((s, i) => i > first && s.edr >= 0.2), end = up ? w.smoothUpFt : w.smoothDownFt, after = list.filter((s, i) => i > there && (up ? s.ft > end + 1200 : s.ft < end - 1200)); assert.ok(there > 0 && after.length > 20, `${name}: flown through`);
      console.log(`    ${name}: ${w.ahead} in ${w.aheadMinutes} min near ${w.aheadFt} ft, smoother past ${end} ft; came after ${((there - first) / 60).toFixed(1)} min at ${list[there].ft.toFixed(0)} ft; beyond the end at most EDR ${Math.max(...after.map((s) => s.edr)).toFixed(2)}`);
      near((there - first) / 60, w.aheadMinutes, 1, `${name}: minutes`); near(list[there].ft, w.aheadFt, 1700, `${name}: height`); assert.ok(Math.max(...after.map((s) => s.edr)) < 0.2, `${name}: smooth beyond`);
    }
    assert.ok(fly({ from: 16000, climb: 10, to: 21000, seconds: 300 }).every((s) => !s.ahead), "levels off below it"); assert.ok(fly({ from: 21000, climb: 0, seconds: 120 }).every((s) => !s.ahead), "level below it");
    const into = fly({ from: 16000, climb: 10, to: 27000, seconds: 150 }).at(-1); assert.ok(into.ahead && into.aheadWay === 0 && into.smoothDownFt < 27000 && into.smoothUpFt > 27000, `cruise inside the layer: ${into.ahead} ${into.smoothDownFt} ${into.smoothUpFt}`);
    assert.ok(fly({ from: 21000, climb: 0, bumps: 5, seconds: 200 }).every((s) => !s.ahead), "bumps are not a climb");
    const low = fly({ from: 9000, climb: -8, seconds: 60 }).at(-1); assert.ok(low.aheadKnown < 5, "stops short of the ground");
  },
  "says nothing about the air ahead when it cannot know"() {
    const respond = () => ({ code: 200, body: weather({ wind: (i, c) => jet(i, c) * 1.3 }) }), at = (v) => { const sim = new Sim({ respond }); Object.assign(sim.vars, { "PLANE ALTITUDE": 9000, "PLANE ALT ABOVE GROUND": 8900, "GPS GROUND TRUE TRACK": 0, "GROUND VELOCITY": 230 }, v); return sim; };
    assert.ok(at({}).run(60).aheadKnown >= 5, "normally known"); assert.equal(at({ "PLANE ALT ABOVE GROUND": 500 }).run(60).aheadKnown, 0, "low"); assert.equal(at({ "GROUND VELOCITY": 5 }).run(60).aheadKnown, 0, "slow");
    const turning = at({}); for (let i = 0; i < 90; i++) { turning.vars["GPS GROUND TRUE TRACK"] = (i * 3) % 360; assert.equal(turning.run(1).aheadKnown, 0, "turning"); } assert.ok(turning.requests.length <= 2, "no downloads for places it may never go");
    const off = at({}); off.send({ cmd: "power", on: false }); assert.equal(off.run(30).ahead, ""); assert.equal(off.requests.length, 0);
  },
  "trouble with the weather ahead does not spoil the weather here"() {
    let n = 0; const sim = new Sim({ respond: () => (n++ ? { code: 500 } : { code: 200, body: weather() }) }); Object.assign(sim.vars, { "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 230 }); const s = sim.run(120);
    assert.equal(s.source, "Met Office UK"); assert.equal(s.problem, ""); assert.ok(sim.requests.length <= 4, `${sim.requests.length} requests`);
    // Still waiting for the air ahead when the aircraft needs weather for here
    let first = true; const slow = new Sim({ respond: () => { if (first) { first = false; return { code: 200, body: weather() }; } return slow.hang ? null : { code: 200, body: weather() }; } }); slow.hang = true; Object.assign(slow.vars, { "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 230 }); slow.run(20); slow.hang = false; slow.vars["PLANE LATITUDE"] = 45; slow.vars["PLANE LONGITUDE"] = 5; assert.equal(slow.run(8).region, "Central Europe"); assert.ok(slow.cancelled >= 1);
    // From the ocean to the UK it must not stay with the worldwide source.
    const ocean = new Sim(); Object.assign(ocean.vars, { "PLANE LATITUDE": 52, "PLANE LONGITUDE": -24, "GPS GROUND TRUE TRACK": 90, "GROUND VELOCITY": 230 }); ocean.run(3); assert.equal(ocean.statuses.at(-1).source, "DWD ICON Global"); ocean.run(40); assert.ok(ocean.requests.some((u) => u.includes("icon_eu")), "better source ahead");
  },
  "ignores the g meter when it reads nothing"() { const sim = new Sim(); sim.run(3); const f = sim.x.module_late_update; sim.x = { ...sim.x, module_late_update: (dt) => { sim.vars["G FORCE"] = 0; f(dt); } }; assert.equal(sim.run(3).felt, 0); },
  "says so if the sim stops moving the aircraft"() {
    const sim = new Sim(); sim.run(6); sim.send({ cmd: "test", level: "Light" }); sim.run(3); const real = sim.x; sim.x = { ...real, module_pre_sim_physics_update() {} }; const s = sim.run(5); assert.equal(s.idle, "The sim is not moving the aircraft"); const left = s.test; assert.ok(left > 10);
    sim.x = real; assert.equal(sim.run(1.5).idle, "");
    const refused = new Sim(); refused.run(6); refused.failSets = true; refused.send({ cmd: "test" }); refused.run(24); assert.match(JSON.parse(refused.file).tests.Moderate, /pushed 0 of \d+ frames \(problem: the sim refused the write\)/);
  },
  "works if the height above ground is missing"() { const sim = new Sim(); sim.vars["PLANE ALT ABOVE GROUND"] = 0; sim.run(1); sim.send({ cmd: "test" }); sim.run(5); sim.trace = []; sim.run(10); assert.ok(rms(sim.trace.map((t) => t.felt)) > 0.06); },
  "switching level saves both tests"() {
    const sim = new Sim(); sim.run(1); sim.send({ cmd: "test", level: "Light" }); sim.run(8); assert.equal(sim.send({ cmd: "test", level: "Severe" }).test, 20); sim.run(25); const t = JSON.parse(sim.file).tests; assert.deepEqual(Object.keys(t), ["Light", "Severe"]);
    sim.send({ cmd: "test", level: "Silly" }); assert.equal(sim.statuses.at(-1).test, 0); sim.send({ cmd: "test", level: 5 }); assert.equal(sim.statuses.at(-1).testLevel, "Moderate");
  },
  "a test lasts 20 s after the check"() { const sim = new Sim(); sim.vars["ROTATION VELOCITY BODY Z"] = 0.5; sim.run(1); sim.send({ cmd: "test" }); sim.run(1); sim.vars["ROTATION VELOCITY BODY Z"] = 0.5; const s = sim.run(1); assert.equal(s.test, 20); sim.run(8); assert.ok(sim.statuses.at(-1).test > 10); assert.equal(sim.run(20).test, 0); },
  "leaves nothing behind when it stops"() { const sim = new Sim(); sim.run(1); sim.send({ cmd: "test" }); sim.run(10); sim.send({ cmd: "stoptest" }); sim.send({ cmd: "power", on: false }); sim.run(15); assert.ok(Math.abs(sim.vars["VELOCITY BODY Y"]) < 0.2); },
  "logs what the aircraft did during a test"() {
    const sim = new Sim(); sim.run(1); sim.send({ cmd: "test" }); sim.run(32);
    const log = JSON.parse(sim.file).tests.Moderate; console.log(`    ${log}`); assert.match(log, /^B738 100%, 10000 m, 230 m\/s, \d+ m above ground, pushed \d{3} of \d{3} frames \(problem: none\), rms: sent 0\.\d+ g \(slow 0\.\d+\), felt 0\.\d+ g \(slow 0\.\d+, peak 0\.\d+, usually 0\.\d+\), wing 0\.\d+ g \(slow 0\.\d+\), expected 0\.\d+ g/);
    const again = new Sim({ file: sim.file }); again.run(2); assert.equal(again.statuses.at(-1).idle, ""); again.send({ cmd: "intensity", value: 1.1 }); again.run(2); assert.equal(JSON.parse(again.file).tests.Moderate, log, "kept after a restart");
  },
  "never touches forward speed before side and up have checked out"() {
    for (const good of [true, false]) {
      let speed = 0; const others = new Set(), sim = new Sim({ store: (n, x) => { if (n === "VELOCITY BODY Z") { speed++; assert.ok(others.has("VELOCITY BODY X") && others.has("VELOCITY BODY Y")); } else others.add(n); return n === "VELOCITY BODY Y" && !good ? x * 7 : x; } });
      sim.run(1); sim.send({ cmd: "test" }); const s = sim.run(12); assert.equal(speed > 0, good); assert.match(s.check, good ? /up x1, speed x1$/ : /up off, speed off$/);
    }
  },
  "keeps five minutes of history"() { const sim = new Sim(); sim.run(330); sim.send({ cmd: "history" }); assert.equal(sim.history.length, 300); assert.equal(sim.history[0].length, 4); },
  "tells the Diagnostics page what happened, and saves a report"() {
    const sim = new Sim(); sim.opened(12, 2, 282174, 999); sim.run(14, 40); sim.send({ cmd: "details" }); let d = sim.details; const text = () => sim.details.events.map((e) => e[1]).join(" | ");
    assert.equal(d.sim, "12.2.282174.999"); near(d.fps, 40, 1, "fps"); assert.equal(d.rate, 1); assert.equal(d.report, ""); assert.ok(d.events.every((e) => near(e[0], NOW, 20, "event time") ?? true));
    for (const what of [/Aircraft: B738/, /Weather from Met Office UK/, /Turbulence on/]) assert.match(text(), what); assert.match(text(), /Controls: roll x1, side x1, up x1, speed x1/);
    for (const [p, where] of [["../PackageSources/OpenTurbApp/src/ModuleLink.ts", /APP_VERSION = "([^"]+)"/], ["../PackageSources/OpenTurbApp/package.json", /"version": "([^"]+)"/], ["../PackageDefinitions/yetty-openturb.xml", /AssetPackage Version="([^"]+)"/]]) assert.equal(readFileSync(new URL(p, import.meta.url), "utf8").match(where)[1], d.version, p);
    for (let i = 0; i < 5; i++) { sim.pause(1); sim.run(2); sim.pause(0); sim.run(2); } sim.send({ cmd: "details" }); assert.doesNotMatch(text(), /Paused/); assert.equal(sim.details.events.length, d.events.length, "pausing is not news");
    for (let i = 0; i < 20; i++) { sim.send({ cmd: "power", on: i % 2 === 1 }); sim.run(2); } sim.send({ cmd: "details" }); assert.equal(sim.details.events.length, 12, "keeps the last twelve");
    const settings = sim.file; sim.send({ cmd: "report", text: "Hello\r\n100% %s \u00e9" }); assert.equal(sim.details.report, "saving"); sim.run(0.2); assert.equal(sim.details.report, "saved"); assert.equal(sim.report, "Hello\r\n100% %s \u00e9"); assert.equal(sim.file, settings, "settings untouched");
    sim.send({ cmd: "report", text: "x".repeat(50000) }); sim.run(0.2); assert.equal(sim.report.length, 16000); sim.failReport = true; sim.send({ cmd: "report", text: "y" }); sim.run(0.2); assert.equal(sim.details.report, "failed"); sim.failReport = false; sim.send({ cmd: "report", text: "z" }); sim.run(0.2); assert.equal(sim.report, "z"); sim.send({ cmd: "report" }); sim.run(1);
    const bad = new Sim(); bad.run(14); bad.vars["ROTATION VELOCITY BODY Z"] = 3; bad.run(2); bad.send({ cmd: "details" }); assert.match(bad.details.events.map((e) => e[1]).join(" | "), /Controls: stopped: roll .*Stopped for safety/);
  },
  "survives nonsense commands"() { const sim = new Sim(); for (const c of [{}, { cmd: 5 }, { cmd: "power" }, { cmd: "intensity", value: "x" }, [], "hello"]) sim.send(c); sim.run(1); },
};

if (process.argv.includes("--live")) {
  const now = Date.now() / 1000;
  for (const [place, lat, lon, back] of [["Bath", 51.4, -2.4, 0], ["Frankfurt", 50, 8.5, 0], ["Biarritz", 43.2, -1.5, 0], ["Athens", 38, 24, 12], ["Denver", 39.8, -104.7, 0], ["Calgary", 51.1, -114, 0], ["Tokyo", 35.5, 139.7, 0], ["Sydney", -33.9, 151.2, 20], ["Lagos", 6.6, 3.3, 0], ["Sao Paulo", -23.4, -46.5, 0], ["Pacific", 40, -179.9, 0]]) {
    const sim = new Sim({ now, respond: () => null });
    Object.assign(sim.vars, { "PLANE LATITUDE": lat, "PLANE LONGITUDE": lon }); sim.setSimTime(now - back * 3600); sim.run(0.1);
    const r = await fetch(sim.requests[0], { signal: AbortSignal.timeout(12000) }); const text = await r.text(); assert.equal(r.status, 200, text);
    const live = new Sim({ now, respond: () => ({ code: 200, body: text }) }); Object.assign(live.vars, { "PLANE LATITUDE": lat, "PLANE LONGITUDE": lon }); live.setSimTime(now - back * 3600);
    const s = live.run(5); assert.ok(s.source, `${place}: no source`);
    console.log(`${place.padEnd(10)} ${s.source.padEnd(20)} ${s.time.padEnd(5)} EDR every 3,000 ft: ${s.profile.map((e) => e.toFixed(2).slice(1)).join(" ")}`);
  }
} else {
  let failed = 0;
  const [part, parts] = (process.argv.find((a) => a.startsWith("--part="))?.slice(7) ?? "1/1").split("/").map(Number);
  for (const [name, test] of Object.entries(tests).filter((t, i) => i % parts === part - 1)) {
    try { test(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split("\n").slice(0, 3).join(" ")}`); }
  }
  console.log(failed ? `${failed} failed` : "All passed"); process.exitCode = failed ? 1 : 0;
}
