// Runs all of test-module.mjs in parts, side by side.   node tools/test-all.mjs [--json=file] [--stop]     --stop: at the first that fails
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const PARTS = 8, file = process.argv.find((a) => a.startsWith("--json="))?.slice(7), stop = process.argv.includes("--stop");
const running = new Set(), result = { passed: 0, failed: [], broken: 0 }, waiting = Array.from({ length: PARTS }, (_, i) => i + 1);
const run = (part) => new Promise((done) => {
  const child = spawn(process.execPath, [join(import.meta.dirname, "test-module.mjs"), `--part=${part}/${PARTS}`], { stdio: ["ignore", "pipe", "pipe"] });
  let text = "", stopped = false;
  running.add(child);
  child.halt = () => { stopped = true; child.kill(); };
  const read = (data) => { text += data; if (stop && /^FAIL/m.test(text)) { waiting.length = 0; running.forEach((c) => c.halt()); } };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  child.on("close", (code) => {
    running.delete(child);
    const failed = [...text.matchAll(/^FAIL (.*)\r?\n? *(.*)/gm)];
    result.passed += (text.match(/^ok /gm) ?? []).length;
    result.failed.push(...failed.map((m) => m[1]));
    failed.forEach((m) => console.log(`FAIL ${m[1]}\n     ${m[2]}`));
    // Ended without a verdict: it crashed
    if (!stopped && code !== 0 && !failed.length) { result.broken++; console.log(`Part ${part} stopped:\n${text.slice(-1500)}`); }
    done();
  });
});
await Promise.all(Array.from({ length: Math.min(PARTS, Math.max(2, availableParallelism())) }, async () => { while (waiting.length) await run(waiting.shift()); }));
if (file) writeFileSync(file, JSON.stringify(result));
console.log(`${result.passed} passed, ${result.failed.length + result.broken} failed`);
process.exitCode = result.failed.length || result.broken || !result.passed ? 1 : 0;
