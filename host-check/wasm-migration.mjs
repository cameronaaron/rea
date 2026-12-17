import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const [phase, wasmTools] = process.argv.slice(2);
const root = process.env.HOST_CHECK_ROOT ?? mkdtempSync(join(tmpdir(), "rea-host-check-"));
const xdg = join(root, "config");
const config = join(xdg, "rea", "rea.json");
const module = join(root, "add.wasm");
const env = {
  ...process.env,
  XDG_CONFIG_HOME: xdg,
  REA_WABT_BIN_DIRECTORY: undefined,
  REA_WASM_TOOLS_PATH: undefined,
};
delete env.REA_WABT_BIN_DIRECTORY;
delete env.REA_WASM_TOOLS_PATH;

const rea = (...args) => {
  const run = spawnSync(process.execPath, ["scripts/rea.mjs", ...args], {
    env,
    encoding: "utf8",
    timeout: 300_000,
  });
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    json = undefined;
  }
  console.log(`\n$ rea ${args.join(" ")}  (exit ${run.status})`);
  return { status: run.status, json, stdout: run.stdout, stderr: run.stderr };
};
const show = (label, value) =>
  console.log(`${label}: ${JSON.stringify(value, null, 2)}`);
const check = (checks, name) => checks?.find((c) => c.name === name);

if (phase === "before") {
  mkdirSync(join(xdg, "rea"), { recursive: true });
  const wabt = process.env.WABT_DIRECTORY;
  assert.ok(wabt, "WABT_DIRECTORY names the WABT install this host has");
  writeFileSync(config, `${JSON.stringify({ REA_WABT_BIN_DIRECTORY: wabt })}\n`);
  writeFileSync(
    module,
    Buffer.from(
      "0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b",
      "hex",
    ),
  );
  show("host", { platform: process.platform, arch: process.arch, wabt });
  for (const tool of ["wasm-validate", "wasm-objdump", "wasm2wat"])
    assert.ok(
      existsSync(join(wabt, tool + (process.platform === "win32" ? ".exe" : ""))),
      `WABT ${tool} is installed in ${wabt}`,
    );
  const onPath = spawnSync("wasm-tools", ["--version"], { env });
  assert.ok(onPath.error !== undefined || onPath.status !== 0, "no wasm-tools on PATH yet");

  const get = rea("config", "--get", "REA_WABT_BIN_DIRECTORY", "--json");
  show("config --get", get.json);
  assert.equal(get.json.source, "config");
  assert.match(get.json.retired, /rea config --unset REA_WABT_BIN_DIRECTORY/u);

  const doctor = rea("doctor", "--json");
  const retired = check(doctor.json?.checks, "wasm-tools-retired-wabt-setting");
  show("doctor wasm-tools-retired-wabt-setting", retired);
  assert.ok(retired, "doctor reports the retired setting");

  const inspect = rea("inspect-wasm-artifact", module, "--format", "json");
  show("inspect-wasm-artifact error", {
    code: inspect.json?.code,
    message: inspect.json?.message,
    remediation: inspect.json?.remediation?.action ?? inspect.json?.remediation,
  });
  assert.notEqual(inspect.status, 0, "WABT-only host cannot inspect WASM");
  assert.equal(inspect.json?.code, "capability_unavailable");
  const text = JSON.stringify(inspect.json) + get.json.retired + retired.detail;
  if (process.platform !== "darwin")
    assert.doesNotMatch(text, /brew install|\/opt\/homebrew/u, "no Homebrew step off macOS");
  if (process.platform === "win32") assert.match(text, /wasm-tools\.exe/u);
  if (process.platform === "linux") assert.match(text, /\/usr\/local\/bin/u);
  if (process.platform === "darwin") assert.match(text, /brew install wasm-tools/u);
} else if (phase === "after") {
  if (wasmTools !== undefined) {
    const set = rea("config", "--set", `REA_WASM_TOOLS_PATH=${wasmTools}`, "--json");
    assert.equal(set.status, 0, set.stdout + set.stderr);
  }
  const version = execFileSync(wasmTools ?? "wasm-tools", ["--version"], {
    env,
    encoding: "utf8",
  });
  show("wasm-tools --version", version.trim());

  const doctor = rea("doctor", "--json");
  show(
    "doctor staticProviderSettings.REA_WASM_TOOLS_PATH",
    doctor.json?.staticProviderSettings?.REA_WASM_TOOLS_PATH,
  );
  assert.ok(doctor.json?.staticProviderSettings?.REA_WASM_TOOLS_PATH?.value);

  const inspect = rea("inspect-wasm-artifact", module, "--format", "json");
  assert.equal(inspect.status, 0, inspect.stdout + inspect.stderr);
  const report = inspect.json?.normalized_result ?? inspect.json;
  const serialized = JSON.stringify(inspect.json);
  show("inspect-wasm-artifact", {
    exports: serialized.match(/\(export \\"add\\"[^"]*"/u)?.[0],
    tool_release: serialized.match(/"release":"[^"]+"/u)?.[0],
    status: report?.status,
  });
  assert.match(serialized, /\(export \\"add\\"/u);

  const unset = rea("config", "--unset", "REA_WABT_BIN_DIRECTORY", "--json");
  assert.equal(unset.status, 0, unset.stdout + unset.stderr);
  const after = rea("doctor", "--json");
  assert.equal(check(after.json?.checks, "wasm-tools-retired-wabt-setting"), undefined);
  console.log("\nmigration complete: WABT setting removed, wasm-tools inspects the module");
} else {
  throw new Error("usage: wasm-migration.mjs before|after [wasm-tools path]");
}
