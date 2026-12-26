// Takes the parts of the MSFS 2024 SDK that Open Turb is built with straight out of Microsoft's own installers: about 275 MB instead
// of all 4 GB. Nothing is installed. Its licence does not allow sharing it, so never put the result in a cache, an artifact or a
// release.   node tools/ci/get-sdk.mjs <new folder>
// OPENTURB_SDK_SOURCE can name another folder or web address with the same zip files, for a test.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";

const SOURCE = process.env.OPENTURB_SDK_SOURCE ?? "https://sdk.flightsimulator.com/msfs2024/files/installers/1.8.1";
const PARTS = [
  { zip: "MSFS2024_SDK_Core_Installer", folders: ["WASM/", "SimConnect SDK/include/"], not: ["WASM/projects/", "WASM/vs/"] },
  { zip: "MSFS2024_SDK_Samples_Installer", folders: ["Samples/DevmodeProjects/EFB/"], not: [] },
];
const out = process.argv[2] && resolve(process.argv[2]);
if (!out || existsSync(out)) throw new Error("Name a folder that does not exist yet.");

/** Reads part of a file here or on the web. Without a start: the last `length` bytes. */
async function part(file, start, length) {
  if (!/^https?:/.test(file)) {
    const from = start ?? statSync(file).size - length, data = Buffer.alloc(length);
    readSync(openSync(file), data, 0, length, from);
    return data;
  }
  for (let i = 0; ; i++) {
    try {
      const answer = await fetch(file, { headers: { Range: start === undefined ? `bytes=-${length}` : `bytes=${start}-${start + length - 1}` }, signal: AbortSignal.timeout(600000) });
      if (answer.status !== 206) throw new Error(`answer ${answer.status} for part of ${file}`);
      const data = Buffer.from(await answer.arrayBuffer());
      if (data.length !== length) throw new Error(`${data.length} of ${length} bytes`);
      return data;
    } catch (e) {
      if (i === 3) throw e;
      console.log(`Trying again: ${e.message}`);
      await new Promise((done) => setTimeout(done, 5000 * (i + 1)));
    }
  }
}

/** The files in a zip, without reading all of it */
async function contents(zip) {
  const end = await part(zip, undefined, 65536), last = end.lastIndexOf("PK\x05\x06");
  if (last < 0) throw new Error(`${zip} is not a zip file`);
  const list = await part(zip, end.readUInt32LE(last + 16), end.readUInt32LE(last + 12)), files = new Map();
  for (let i = 0; i < list.length; ) {
    if (list.readUInt32LE(i) !== 0x02014b50) throw new Error("Could not read the contents of the zip file");
    const nameLength = list.readUInt16LE(i + 28);
    files.set(list.toString("utf8", i + 46, i + 46 + nameLength).split("/").pop(), { method: list.readUInt16LE(i + 10), size: list.readUInt32LE(i + 20), at: list.readUInt32LE(i + 42) });
    i += 46 + nameLength + list.readUInt16LE(i + 30) + list.readUInt16LE(i + 32);
  }
  return files;
}
async function unzip(zip, { method, size, at }) {
  const head = await part(zip, at, 30), data = await part(zip, at + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), size);
  return method === 8 ? inflateRawSync(data) : data;
}

const TABLES = `param($Msi, $Out)
$ErrorActionPreference = 'Stop'
$installer = New-Object -ComObject WindowsInstaller.Installer
$db = $installer.GetType().InvokeMember('OpenDatabase', 'InvokeMethod', $null, $installer, @($Msi, 0))
foreach ($table in 'Media', 'Directory', 'Component', 'File') { $db.GetType().InvokeMember('Export', 'InvokeMethod', $null, $db, @($table, $Out, "$table.idt")) | Out-Null }`;

// Next to the result, because files cannot be moved to another drive, and GitHub has its temporary folder on another one.
mkdirSync(dirname(out), { recursive: true });
const work = mkdtempSync(`${out}-unpacking-`);
try {
  writeFileSync(join(work, "tables.ps1"), TABLES);
  for (const { zip: name, folders, not } of PARTS) {
    const zip = [SOURCE.replace(/\/$/, ""), `${name}_${process.env[`OPENTURB_${name.includes("Core") ? "CORE" : "SAMPLES"}_VERSION`] ?? "1.8.1"}.zip`].join("/");
    const inside = await contents(zip), here = join(work, name);
    mkdirSync(here);
    const msi = [...inside.keys()].find((file) => file.endsWith(".msi"));
    writeFileSync(join(here, "installer.msi"), await unzip(zip, inside.get(msi)));
    execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(work, "tables.ps1"), join(here, "installer.msi"), here], { stdio: "inherit" });

    // The installer says which folder each file belongs in and which cabinet it is packed in, under a name of its own.
    const table = (file) => {
      const [columns, , , ...rows] = readFileSync(join(here, `${file}.idt`), "latin1").split(/\r?\n/).filter(Boolean).map((line) => line.split("\t"));
      return rows.map((row) => Object.fromEntries(columns.map((column, i) => [column, row[i]])));
    };
    const parents = new Map(table("Directory").map((d) => [d.Directory, d])), folderOf = new Map(table("Component").map((c) => [c.Component, c.Directory_]));
    const long = (text) => text.split(":")[0].split("|").pop();
    const path = (id) => { const d = parents.get(id); return d?.Directory_Parent && d.Directory_Parent !== id ? `${path(d.Directory_Parent)}${long(d.DefaultDir)}/` : ""; };
    const media = table("Media").map((m) => [+m.LastSequence, m.Cabinet]).sort((a, b) => a[0] - b[0]), packed = new Map();
    for (const file of table("File")) {
      const to = `${path(folderOf.get(file.Component_))}${long(file.FileName)}`.replace(/^(\.\/)?(MSFS 2024 SDK\/)?/, "");
      if (!folders.some((f) => to.startsWith(f)) || not.some((f) => to.startsWith(f))) continue;
      const cabinet = media.find(([sequence]) => +file.Sequence <= sequence)[1];
      packed.set(cabinet, [...(packed.get(cabinet) ?? []), { from: file.File, to, size: +file.FileSize }]);
    }
    if (!packed.size) throw new Error(`${msi} has none of the folders that are needed`);
    for (const [cabinet, files] of packed) {
      const { size } = inside.get(cabinet), cab = join(here, cabinet), unpacked = join(here, `${cabinet}-files`);
      console.log(`${name}: ${files.length} files from ${cabinet} (${Math.round(size / 1e6)} MB)`);
      writeFileSync(cab, await unzip(zip, inside.get(cabinet)));
      mkdirSync(unpacked);
      // By its full name, because Git Bash has another program called expand.
      execFileSync(join(process.env.SystemRoot ?? "C:/Windows", "System32/expand.exe"), [cab, "-F:*", unpacked], { stdio: "ignore" });
      for (const { from, to, size: expected } of files) {
        const file = join(unpacked, from), target = join(out, to);
        if (statSync(file).size !== expected) throw new Error(`${to} has the wrong size`);
        mkdirSync(dirname(target), { recursive: true });
        renameSync(file, target);
      }
      rmSync(unpacked, { recursive: true });
      rmSync(cab);
    }
  }
  console.log(`Ready: ${out} (${readdirSync(out).join(", ")})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
