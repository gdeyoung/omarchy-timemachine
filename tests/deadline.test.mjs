#!/usr/bin/env node
// deadline.test.mjs — every one-shot process has a hard deadline (v0.5.4).
//
// Marketplace review (#16029, on a sibling plugin): "recurring probe
// processes have no hard deadline, output cap, or timeout cleanup. A stalled
// local helper leaves that probe permanently running; the refresh guards then
// prevent recovery." The same shape was here: all 14 `Process {}` blocks in
// BarWidget.qml started bare, the bar tick behind `running`, the actions
// behind `busy` / `saveState` / `testRes.state === "running"` — one hung
// helper (a NAS that accepts TCP and never answers, a wedged user manager)
// kept the chip on its last sample, a button on "◌ testing…" or a tab on
// "◌ reading…" until the shell restarted. These tests pin the fix:
//   1. the widget starts no one-shot command without timeout(1) in front,
//   2. a stalled helper is TERM'd at its deadline and KILL'd a second later,
//      together with every descendant it spawned, and never looks like success,
//   3. a healthy command passes through untouched,
//   4. the real read-only commands finish far inside their deadlines, started
//      the way QML starts them under the Quickshell-like environment,
//   5. every wrapped Process notes its exit under the key it was wrapped with,
//      through the two-parameter onExited, and the deadline decode counts the
//      three ways timeout(1) can report a kill — tested as behaviour on the
//      handler itself, not as a regex over the expression,
//   6. the busy flags come down in onExited, so a killed run re-arms every
//      guard, and the tabs show a notice instead of a loading state,
//   7. status() carries the probe block (failures, deadlines, last exit).
// Producer caps: none added — see "the outputs are bounded" below.
// Run: node --test tests/deadline.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIMEOUT = "/usr/bin/timeout";
const script = (name) => path.join(root, name);

// Every *.qml file in the plugin as [relative path, text].
const qmlFiles = readdirSync(root, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".qml") && !f.includes(".git"))
  .sort()
  .map((f) => [f, readFileSync(path.join(root, f), "utf8")]);
const qml = (name) => {
  const hit = qmlFiles.find(([f]) => f === name);
  assert.ok(hit, `${name} not found`);
  return hit[1];
};
const widget = qml("BarWidget.qml");
const popup = qml("DetailPopup.qml");

// Probe.js is a QML JS library (`.pragma library`), not an ES module: evaluate
// it the way the QML engine does — one shared, stateless scope.
const Probe = vm.createContext({});
vm.runInContext(
  readFileSync(path.join(root, "Probe.js"), "utf8").replace(/^\.pragma library\s*$/m, ""),
  Probe, { filename: "Probe.js" });

// Probe.js is evaluated in its own realm, so its arrays carry another
// Array.prototype; copy them into this one before a strict deepEqual.
const argv = (a) => [...a];
const run = (argv_, timeout = 30_000, env = process.env) =>
  spawnSync(argv_[0], argv_.slice(1), { encoding: "utf8", timeout, env });
// The environment Quickshell hands a Process under Omarchy: HOME and a bare PATH.
const qsEnv = { HOME: process.env.HOME, PATH: "/usr/bin:/bin" };

const withScript = (source, fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), "timemachine-deadline-"));
  const file = path.join(dir, "probe.sh");
  writeFileSync(file, source);
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// Survivors of a stalled run, counted by the stub's own argv[0] (pgrep -f on a
// marker would also match every shell that merely mentions it).
const survivors = (marker) => {
  let left = "";
  for (let i = 0; i < 20; i++) {
    left = spawnSync("/usr/bin/ps", ["-eo", "args"], { encoding: "utf8" }).stdout
      .split("\n").filter((l) => l.startsWith(marker + " ")).join(", ");
    if (left === "") break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return left;
};

// --- the command QML starts ------------------------------------------------------
test("Probe.wrap: timeout(1) with --kill-after goes in front of the argv", () => {
  assert.deepEqual(argv(Probe.wrap(3000, ["systemctl", "--user", "start", "--no-block", "u.service"])),
    [TIMEOUT, "-k", "1", "3", "systemctl", "--user", "start", "--no-block", "u.service"]);
  // whole seconds, rounded up: a 2.5 s deadline must not shorten to 2
  assert.deepEqual(argv(Probe.wrap(2500, ["wl-copy", "--", "/p"])),
    [TIMEOUT, "-k", "1", "3", "wl-copy", "--", "/p"]);
});

test("Probe.script: /bin/bash, the script path, then the probe's own arguments", () => {
  assert.deepEqual(argv(Probe.script(10000, script("tm-probe.sh"), ["26", "72"])),
    [TIMEOUT, "-k", "1", "10", "/bin/bash", script("tm-probe.sh"), "26", "72"]);
  assert.deepEqual(argv(Probe.script(60000, script("tm-backups.sh"))),
    [TIMEOUT, "-k", "1", "60", "/bin/bash", script("tm-backups.sh")]);
});

test("deadlines: whole seconds, at least 2 s; user actions at least 5 s; above what each script bounds itself", () => {
  for (const [which, ms] of Object.entries(Probe.DEADLINE_MS)) {
    assert.ok(Number.isInteger(ms) && ms % 1000 === 0, `${which}: ${ms} is not whole seconds`);
    assert.ok(ms >= 2000, `${which}: ${ms} ms is under the 2 s floor`);
  }
  // User actions (a deadline here only bounds a wedged run; it must never cut
  // a legal one) — the brief's floor for fire-and-forget actions.
  for (const key of ["backup", "drill", "list", "snapCreate", "set", "install", "copy"]) {
    assert.ok(Probe.DEADLINE_MS[key] >= 5000, `${key}: an action wants at least 5 s, got ${Probe.DEADLINE_MS[key]}`);
  }
  // The scripts bound their own slow paths; the deadline sits above each so the
  // designed answer (degraded JSON, "unreachable", DRILL FAIL) wins over a kill.
  const probe = readFileSync(script("tm-probe.sh"), "utf8");
  const systemctlTimeouts = [...probe.matchAll(/timeout=(\d+)\)/g)].map((m) => Number(m[1]));
  assert.ok(systemctlTimeouts.length >= 2, "tm-probe.sh: the systemctl calls carry their own timeouts");
  assert.ok(Probe.DEADLINE_MS.probe > systemctlTimeouts.reduce((a, b) => a + b, 0) * 1000,
    "probe: must outlast tm-probe.sh's own systemctl timeouts added up");
  const backups = readFileSync(script("tm-backups.sh"), "utf8");
  const sshTimeout = Number(backups.match(/timeout=(\d+)\)/)[1]);
  assert.ok(Probe.DEADLINE_MS.backups > sshTimeout * 1000, "backups: must outlast tm-backups.sh's own ssh timeout");
  const common = readFileSync(script("bin/tm-common.sh"), "utf8");
  const connectTimeout = Number(common.match(/ConnectTimeout=(\d+)/)[1]);
  // tm-restore.sh --list makes two ssh calls; tm-conf.sh test one (its measured
  // unreachable path here: 15.03 s — ConnectTimeout — exiting 0 with JSON).
  assert.ok(Probe.DEADLINE_MS.list > 2 * connectTimeout * 1000, "list: must outlast two ssh connect timeouts");
  assert.ok(Probe.DEADLINE_MS.test >= 5 * connectTimeout * 1000, "test: 5x the designed 15 s unreachable path");
  // the drill's own UI budget is "~30–60s" (DetailPopup.qml)
  assert.match(popup, /restore drill running \(~30–60s\)/);
  assert.ok(Probe.DEADLINE_MS.drill >= 5 * 60_000, "drill: 5x the UI's own 60 s upper estimate");
});

// --- the deadline itself ----------------------------------------------------------
test("a stalled helper is terminated at its deadline, with every descendant, and reports failure", () => {
  const marker = `timemachine-deadline-test-${process.pid}`;
  withScript(
    `#!/bin/bash
# a helper that hangs, with a child of its own hanging alongside
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    assert.equal(r.status, 124, `exit ${r.status} signal ${r.signal}: a stalled run must not look like a success`);
    assert.ok(ms >= 900 && ms < 5000, `deadline 1 s + 1 s grace, the run took ${ms} ms`);
    assert.equal(survivors(marker), "", `a descendant of the stalled helper survived: ${survivors(marker)}`);
  });
});

test("a helper that ignores TERM is KILL'd a second later, descendants included — the death the engine reports as code 9", () => {
  const marker = `timemachine-deadline-kill-${process.pid}`;
  withScript(
    `#!/bin/bash
# ignores TERM (so does the child: SIG_IGN survives exec)
trap '' TERM
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    // timeout sends the KILL to its whole process group, itself included, so a
    // direct parent sees it die by SIGKILL — Quickshell's Process reports that
    // as exit code 9 with exit status 1 (QProcess::CrashExit); a shell prints 137.
    assert.ok(r.status === 137 || (r.status === null && r.signal === "SIGKILL"),
      `exit ${r.status} signal ${r.signal}`);
    assert.ok(ms >= 1900 && ms < 6000, `deadline 1 s + 1 s kill grace, the run took ${ms} ms`);
    assert.equal(survivors(marker), "", `a descendant survived the KILL: ${survivors(marker)}`);
  });
});

test("a healthy command passes through untouched: same output, exit 0, stdin still reaches it", () => {
  withScript(`#!/bin/bash\necho '{"ok":1}'\n`, (file) => {
    const r = run(Probe.script(3000, file));
    assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}`);
    assert.equal(r.stdout, `{"ok":1}\n`);
    assert.equal(r.stderr, "");
  });
  // the clipboard pattern: QML writes <base64 of the text>+"\n" to stdin, the
  // shell decodes it — the data must still arrive through timeout(1)
  withScript(`#!/bin/bash\nIFS= read -r b64; printf '%s' "$b64" | base64 -d\n`, (file) => {
    const r = spawnSync(TIMEOUT, ["-k", "1", "5", "/bin/bash", file],
      { encoding: "utf8", input: Buffer.from("hello").toString("base64") + "\n" });
    assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}`);
    assert.equal(r.stdout, "hello");   // read -r strips the "\n" terminator QML appends
  });
});

// --- the real commands, started the way QML starts them --------------------------
test("every real read-only command finishes well inside its deadline, under the Quickshell-like env", async (t) => {
  // key, how QML builds it. Read-only commands only: backup (systemctl start),
  // drill/list (ssh to the backup host), snapCreate (btrfs snapshot), set,
  // install, copy (clipboard) are sized by reasoning and pinned above.
  const plan = [
    ["probe", () => Probe.script(Probe.DEADLINE_MS.probe, script("tm-probe.sh"), ["26", "72"])],
    ["backups", () => Probe.script(Probe.DEADLINE_MS.backups, script("tm-backups.sh"))],
    ["snapper", () => Probe.script(Probe.DEADLINE_MS.snapper, script("tm-snapper.sh"))],
    ["conf", () => Probe.script(Probe.DEADLINE_MS.conf, script("bin/tm-conf.sh"), ["json"])],
    // fast-fail here (no ~/.config/timemachine.conf): "not configured" — the
    // NAS-bound paths were measured against a TEST-NET target (15.03 s) instead.
    ["test", () => Probe.script(Probe.DEADLINE_MS.test, script("bin/tm-conf.sh"), ["test"])],
  ];
  for (const [name, build] of plan) {
    await t.test(name, (t) => {
      const deadlineMs = Probe.DEADLINE_MS[name];
      assert.ok(Number.isInteger(deadlineMs) && deadlineMs > 0, `${name}: no deadline`);
      const bare = run(argv(build()).slice(4), 30_000, qsEnv);
      // A machine that cannot answer the command at all is skipped, with the reason.
      if (bare.error || bare.status !== 0) {
        const why = bare.error ? bare.error.code : `exit ${bare.status}: ${String(bare.stderr || bare.stdout || "").trim().slice(0, 120)}`;
        t.skip(`${name}: not runnable here (${why})`);
        return;
      }
      const t0 = Date.now();
      const r = run(argv(build()), 30_000, qsEnv);
      const ms = Date.now() - t0;
      assert.equal(r.status, 0, `${name}: exit ${r.status} signal ${r.signal}: ${r.stderr}`);
      assert.doesNotThrow(() => JSON.parse(r.stdout.trim().split("\n").pop()), `${name}: one JSON line`);
      assert.ok(ms * 5 < deadlineMs, `${name}: ${ms} ms against a ${deadlineMs} ms deadline (want >= 5x headroom)`);
    });
  }
});

// --- the QML side -----------------------------------------------------------------
// The argv a `Probe.wrap(Probe.DEADLINE_MS.<key>, ` / `Probe.script(Probe.DEADLINE_MS.<key>, `
// site names, and the key every `root.noteProbeExit("<key>", …)` records.
const wrapKeys = (text) => new Set([
  ...[...text.matchAll(/Probe\.(?:wrap|script)\(Probe\.DEADLINE_MS\.(\w+), /g)].map((m) => m[1]),
]);
const noteKeys = (text) => new Set([
  ...[...text.matchAll(/\bnoteProbeExit\("(\w+)", /g)].map((m) => m[1]),
]);
// `  Process {` … `  }` blocks of BarWidget.qml, as { id, body }.
const processBlocks = (text) => [...text.matchAll(/\n {2}Process \{\n([\s\S]*?)\n {2}\}/g)]
  .map((m) => ({ id: (m[1].match(/^\s*id: (\w+)/m) || [])[1], body: m[1] }));

test("BarWidget.qml starts no one-shot command without the wrapper, and says why for the one it leaves bare", () => {
  const owners = qmlFiles.filter(([, text]) => /\bProcess \{/.test(text)).map(([f]) => f);
  assert.deepEqual(owners, ["BarWidget.qml"], "the files that own a Process block");
  // plain `import`, the form every stock plugin uses; Qt 6.12 rejects `.import`
  assert.match(widget, /^import "Probe\.js" as Probe$/m);
  const bare = [];
  let unwrapped = 0;
  widget.split("\n").forEach((line, i) => {
    if (!/command(?::| =) \[/.test(line)) return;
    if (/\/\/ unwrapped:/.test(line)) { unwrapped++; return; }
    if (/command(?::| =) Probe\.(?:wrap|script)\(/.test(line)) return;
    bare.push(`BarWidget.qml:${i + 1}: ${line.trim()}`);
  });
  assert.deepEqual(bare, [], "build every Process command through Probe.js; bare:\n  " + bare.join("\n  "));
  // Exactly one Process is meant to stay bare: xdg-open runs the file manager
  // as a child and waits for it (search_desktop_file → `env nautilus …`, no
  // exec, no &), so it lives as long as the window — a deadline would close
  // the user's file manager. Its static command and the openPath() assignment.
  assert.equal(unwrapped, 2, "expected exactly two // unwrapped: command lines (both openProc)");
  assert.match(widget, /command: \["xdg-open", "\/"\]\s*\/\/ unwrapped: /);
  assert.match(widget, /openProc\.command = \[ ?"xdg-open", p ?\].*\/\/ unwrapped: /);
  const open = processBlocks(widget).find((b) => b.id === "openProc");
  assert.ok(open, "openProc block not found");
  assert.match(open.body, /\/\/ unwrapped: xdg-open runs the file manager/);
  assert.doesNotMatch(open.body, /onExited/, "openProc owns no busy flag; its exit needs no bookkeeping");
});

test("every wrapped Process notes its exit under the key it was wrapped with, through the two-parameter onExited", () => {
  const wrapped = wrapKeys(widget);
  for (const key of wrapped) assert.ok(key in Probe.DEADLINE_MS, `wrapped under "${key}", which has no deadline`);
  assert.deepEqual([...noteKeys(widget)].sort(), [...wrapped].sort(),
    "the keys noted on exit do not match the keys wrapped");
  // one deadline covers the root → home pair
  assert.equal((widget.match(/Probe\.DEADLINE_MS\.snapCreate, /g) || []).length, 2);
  for (const b of processBlocks(widget)) {
    if (b.id === "openProc") continue;
    assert.match(b.body, /command: Probe\.(?:wrap|script)\(/, `${b.id}: not wrapped`);
    // formal parameters: the implicit exitCode injection is deprecated, and a
    // bare `onExited: root.x()` cannot see the status a deadline decode needs
    assert.match(b.body, /onExited: function \((\w+), (\w+)\) \{/, `${b.id}: onExited must be function (code, status)`);
    assert.match(b.body, /root\.noteProbeExit\("/, `${b.id}: its exit is not noted`);
  }
  assert.doesNotMatch(widget, /onExited:\s*\{/, "onExited must declare its parameters");
  // every deadline key is used by some Process (a dead entry is a sizing typo)
  assert.deepEqual([...wrapped].sort(), Object.keys(Probe.DEADLINE_MS).sort());
});

test("the busy flags come down in onExited, so a killed run re-arms every guard", () => {
  const body = (id) => {
    const b = processBlocks(widget).find((x) => x.id === id);
    assert.ok(b, `Process block ${id} not found`);
    return b.body;
  };
  // Flags set before the run, cleared on every exit path (a deadline kill included).
  for (const id of ["backupProc", "drillProc", "listProc"]) {
    assert.match(body(id), /root\.busy = ""/, `${id}: busy stays set on a deadline`);
  }
  assert.match(body("setProc"), /root\.saveState = "failed"/);          // + setQueue cleared
  assert.match(body("setProc"), /root\.setQueue = \[\]/);
  assert.match(body("installProc"), /root\.installState = exitCode === 0 \? "done" : ""/);
  // testRes "running" is what disables the TEST button; a deadline must answer it
  assert.match(body("testProc"), /root\.testRes = \{ state: "fail", detail:/);
  assert.match(body("testProc"), /noteProbeExit\("test", exitCode, exitStatus\)/);
  // `running` clears on process death, so the next tick / popup open / RETRY
  // (each a `running = true`) starts the probe again — the refresh guard.
  assert.match(widget, /function refresh\(\) \{\n\s*probeProc\.running = true/);
  assert.match(widget, /onTriggered: root\.refresh\(\)/);
  // the snapshot chain goes on whatever the exit was, then refetches the tab
  assert.match(body("snapCreateRootProc"), /noteProbeExit\("snapCreate", exitCode, exitStatus\); snapCreateHomeProc\.running = true/);
  assert.match(body("snapCreateHomeProc"), /noteProbeExit\("snapCreate", exitCode, exitStatus\); snapperProc\.running = true/);
});

// The handler seam, run as behaviour: noteProbeExit is lifted out of the QML
// (its type annotations stripped the way the engine strips them) and executed
// against a recording `root` with the real Probe.js in scope.
const noteProbeExit = () => {
  const m = widget.match(/function noteProbeExit\(which: string, code: int, status: int\): string \{\n([\s\S]*?)\n {2}\}/);
  assert.ok(m, "noteProbeExit(which, code, status) not found");
  const src = `(${m[0].replace(/\b(\w+): (?:string|int|bool|real|var)\b/g, "$1").replace(/\): string \{/, ") {")})`;
  const ctx = vm.createContext({ Probe, root: {
    probeExits: {}, probeLast: "none", probeFailures: 0, probeDeadlines: 0 } });
  return { fn: vm.runInContext(src, ctx, { filename: "noteProbeExit.js" }), root: ctx.root };
};

test("noteProbeExit counts the three ways timeout(1) reports a kill as a deadline, and nothing else", () => {
  // 124: TERM took at the deadline. 137: the shell's view of the KILL.
  // 9 + status 1 (CrashExit — Quickshell passes QProcess::ExitStatus through as
  // an int; it has no QML name): timeout SIGKILLed its own group because TERM
  // was ignored, and the engine reports that as a signal-9 crash.
  const { fn, root: r } = noteProbeExit();
  assert.equal(fn("probe", 0, 0), "", "a clean run notes nothing");
  assert.equal(r.probeFailures, 0); assert.equal(r.probeDeadlines, 0);
  assert.equal(r.probeExits.probe, 0); assert.equal(r.probeLast, "probe:0");
  assert.equal(fn("probe", 124, 0), "hit its 10 s limit");
  assert.equal(fn("probe", 137, 0), "hit its 10 s limit");
  assert.equal(fn("probe", 9, 1), "hit its 10 s limit");
  assert.equal(r.probeDeadlines, 3, "124, 137 and 9/CrashExit are the three deadline signatures");
  assert.equal(r.probeFailures, 3, "a deadline is also a failure");
  // the plugin's own `running = false` guard kill arrives as (15, CrashExit) — a
  // failure, not a deadline; so is any other non-zero exit
  assert.match(fn("backups", 15, 1), /^exited 15$/);
  assert.match(fn("set", 2, 0), /^exited 2$/);
  assert.equal(r.probeFailures, 5); assert.equal(r.probeDeadlines, 3);
  // the limit named is the one the key was wrapped with
  assert.equal(fn("test", 124, 0), "hit its 75 s limit");
  assert.equal(fn("drill", 124, 0), "hit its 300 s limit");
  assert.equal(r.probeExits.drill, 124); assert.equal(r.probeLast, "drill:124");
  // a clean exit after a deadline clears the note (the tab notice hides)
  assert.equal(fn("probe", 0, 0), "");
});

test("status() carries the probe block: failures, deadlines, last exit, per-process exit codes", () => {
  const status = widget.match(/function status\(\): string \{\n([\s\S]*?)\n {4}\}/);
  assert.ok(status, "status() not found");
  assert.match(status[1], /" probeStats=" \+ JSON\.stringify\(root\.probeStatus\(\)\)/);
  const block = widget.match(/function probeStatus\(\) \{\n([\s\S]*?)\n {2}\}/);
  assert.ok(block, "probeStatus() not found");
  assert.match(block[1], /failures: root\.probeFailures/);
  assert.match(block[1], /deadlines: root\.probeDeadlines/);
  assert.match(block[1], /last: root\.probeLast/);
  assert.match(block[1], /exits: root\.probeExits/);
  // probeStatus() run as behaviour against the recorded exits of noteProbeExit
  const src = `(${block[0]})`;
  const { fn, root: r } = noteProbeExit();
  for (const [w, c, s] of [["probe", 124, 0], ["probe", 0, 0], ["set", 2, 0], ["backups", 9, 1]]) fn(w, c, s);
  const ctx = vm.createContext({ Probe, root: r });
  const out = vm.runInContext(`${src}()`, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(out)),
    { failures: 3, deadlines: 2, last: "backups:9", exits: { probe: 0, set: 2, backups: 9 } });
  // the existing engine token stays
  assert.match(status[1], /" probe=" \+ \(root\.probe && root\.probe\.engine/);
});

test("a run that died is a notice, never a loading state", () => {
  // Status tab: the probe keeps the previous sample; the verdict line says the
  // read died and that the next tick retries — in warn color — until a clean
  // run clears it. (Routed through the existing verdict Text: no new item, so
  // the lint carries no new warnings.)
  assert.match(widget, /property string probeNotice: ""/);
  assert.match(widget, /root\.probeNotice = note === "" \? "" : "status read " \+ note \+ " — retrying on the next tick"/);
  assert.match(popup, /if \(w\.probeNotice !== ""\) return w\.probeNotice/);
  assert.match(popup, /text: popup\.verdictLine\(\)\n\s+font\.family: Style\.font\.family\n\s+font\.pixelSize: Style\.font\.bodySmall\n\s+color: popup\.w\.probeNotice !== "" \? popup\.warn : popup\.muted/);
  // Backups tab (existing): error + RETRY, fed by the handler's note
  assert.match(widget, /detail: note \|\| \("fetch exit " \+ exitCode\), rows: \[\] \}/);
  assert.match(popup, /popup\.snap\.status === "unreachable" \|\| popup\.snap\.status === "error"/);
  // Snapshots tab: status "error" used to render nothing at all — the denied
  // row now covers it (notice + RETRY), so a killed fetch is never a blank
  const row = popup.slice(popup.indexOf('visible: popup.snapper.status === "denied" || popup.snapper.status === "error"'));
  assert.match(row.slice(0, 900), /"local snapshot listing failed" \+ \(popup\.snapper\.detail \? " — " \+ popup\.snapper\.detail : ""\)/);
  assert.match(row.slice(0, 900), /onActivated: host\.fetchSnapper\(\)/);
  assert.match(widget, /catch \(e\) \{\n\s+snapper = \{ status: "error", detail: "unparsable fetch" \}/);
});

test("backup start is fire-and-forget: systemctl queues the oneshot job and returns", () => {
  // The unit is Type=oneshot (tm-conf.sh): a blocking `systemctl start` would
  // hold `busy` for the whole backup (TimeoutStartSec=6h) — either a useless
  // deadline or a "deadline" counted on every normal start. --no-block returns
  // once the job is queued; the service runs on under systemd either way.
  assert.match(widget, /Probe\.wrap\(Probe\.DEADLINE_MS\.backup, \["systemctl", "--user", "start", "--no-block",/);
  assert.match(readFileSync(script("bin/tm-conf.sh"), "utf8"), /Type=oneshot/);
});

test("the outputs are bounded (no cap added): history 28, output tail 14, listings by retention", () => {
  assert.match(readFileSync(script("tm-probe.sh"), "utf8"), /lines\[-28:\]/);        // chart history
  assert.match(widget, /lines\.slice\(-14\)\.join\("\\n"\)/);                        // drill/list/install output tail
  // tm-backups.sh rows = the backup dirs retention keeps (14 daily / 8 weekly /
  // 12 monthly by default, newest-of-day); tm-snapper.sh rows = snapper's own
  // TIMELINE_LIMIT_* per config; tm-conf.sh json is a fixed field set.
  assert.match(readFileSync(script("bin/tm-conf.sh"), "utf8"), /TM_RETENTION_DAILY/);
});
