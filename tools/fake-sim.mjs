// A pretend sim to run the compiled WASM module in: a simple aircraft that follows Newton and is damped by the air, a pretend web
// service and a pretend settings file.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

/** Another build of the module can be tried with OPENTURB_WASM. */
const module = new WebAssembly.Module(readFileSync(process.env.OPENTURB_WASM ?? new URL("../PackageSources/modules/OpenTurb.wasm", import.meta.url)));
export const PRESSURES = [1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150];
export const HEIGHTS = [110, 760, 1460, 3010, 4200, 5570, 7180, 9160, 10360, 11780, 13600];
export const NOW = Date.UTC(2026, 11, 23, 15, 20) / 1000;
export const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: got ${a}, expected ${b} +/- ${tol}`);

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

export const places = (url) => { const q = new URL(url).searchParams, lons = q.get("longitude").split(",").map(Number); return q.get("latitude").split(",").map((lat, i) => [+lat, lons[i]]); };

export class Sim {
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
