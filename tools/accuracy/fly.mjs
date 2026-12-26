// Puts the module in recorded weather.
import { places, Sim } from "../fake-sim.mjs";

/** What the module makes of it (EDR) at each of these spots: [km to the east, height in m] */
export function fly(recorded, { time, lat, lon }, spots) {
  let ground = -Infinity;
  const respond = (url) => ({ code: 200, placed: true, body: JSON.stringify(places(url).map(([a, b]) => {
    const place = recorded.place(time, `${a.toFixed(2)},${b.toFixed(2)}`);
    ground = Math.max(ground, place.elevation);
    return place;
  })) });
  const sim = new Sim({ now: time + 60, respond }), go = (alt) => Object.assign(sim.vars, { "PLANE ALTITUDE": alt, "AIRSPEED TRUE": alt > 7000 ? 230 : 130, "AMBIENT DENSITY": 1.225 * Math.exp(-alt / 9500) });
  go(spots[0][1]);
  Object.assign(sim.vars, { "PLANE LATITUDE": lat, "PLANE LONGITUDE": lon, "PLANE ALT ABOVE GROUND": spots[0][1] });
  sim.setSimTime(time);
  sim.run(1, 10);
  const from = Math.floor(lon * 2) / 2, km = 1 / (111.2 * Math.cos(lat * Math.PI / 180));
  return spots.map(([east, alt], i) => {
    go(alt);
    // The height of the ground is that of the highest corner, so never below it
    sim.vars["PLANE ALT ABOVE GROUND"] = Math.max(100, alt - ground);
    // Within the square that has weather
    sim.vars["PLANE LONGITUDE"] = Math.min(from + 0.499, Math.max(from + 0.001, lon + east * km));
    const status = sim.run(i ? 5 : 15, 10);
    if (!status.source || sim.requests.length > 1) throw new Error("The module did not take the weather");
    return status.edr;
  });
}
