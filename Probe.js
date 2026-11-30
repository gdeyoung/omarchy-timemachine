.pragma library
// Probe.js — how the widget starts a one-shot process. Pure JS so the command shape and
// the deadlines are unit-tested without QML (tests/deadline.test.mjs).
//
// v0.5.4, marketplace review #16029 (on a sibling plugin): the plugin's 14
// Process blocks ran bare, so a stalled helper kept its Process "running"
// forever — the bar tick behind `probeProc.running`, the actions behind
// `busy` / `saveState` / `testRes.state === "running"`, the popup fetches
// behind a `running = true` that no-ops on a live process — and nothing
// recovered until the shell restarted. Every one-shot command now goes
// through timeout(1):
//
//   timeout -k 1 <deadline> /bin/bash <script> [args]
//   timeout -k 1 <deadline> systemctl --user start --no-block <unit>.service
//
// timeout puts itself and the command in one process group; at the deadline
// the whole group gets SIGTERM, a second later SIGKILL — a stalled helper
// takes its children with it (an ssh the NAS never answered, a wedged user
// manager). The run then exits non-zero (124, or 137 after a KILL), its
// output is incomplete (JSON.parse rejects it, so nothing partial is
// applied and the previous sample stays) and `running` clears on process
// death, which re-arms the timer, the popup open or the RETRY pill that
// starts the next run.
//
// Deadlines are per command, whole seconds, at least 5x the runtime measured
// under `env -i HOME=$HOME PATH=/usr/bin:/bin` on the reference machine
// (three runs each; tm-probe.sh 36–40 ms, tm-backups.sh 25–27 ms fast-failing
// with no stamp, tm-snapper.sh 33–58 ms, tm-conf.sh json 19–23 ms, set 6 ms,
// test 4 ms not configured), and never below what a slow-but-recovering run
// needs: the scripts bound their own slow paths (tm-probe.sh: two systemctl
// calls at 3 s each; tm-backups.sh: one ssh at 45 s; tm-common.sh:
// ConnectTimeout=15 per ssh call — the test's designed unreachable path
// measured 15.03 s), and a deadline below those would turn the designed
// answer into a kill. User actions get at least 5 s. Measured values and the
// reasoning per command sit next to each entry.

var TIMEOUT = "/usr/bin/timeout"
var KILL_AFTER_S = 1

// Milliseconds a run may take before it is terminated.
var DEADLINE_MS = {
  probe: 10000,      // tm-probe.sh — EVERY bar tick (refreshSeconds, 5–60 s); 5x of 51 ms is nothing, the two systemctl calls inside carry 3 s each and must get to answer first
  conf: 3000,        // tm-conf.sh json — popup open, after every save/install; two unbounded systemctl --user calls (30 ms warm; a cold user manager is slower)
  backups: 60000,    // tm-backups.sh — popup-open fetch over ssh; the script bounds its own ssh at 45 s and answers "unreachable" with exit 0 — the deadline only catches the script itself wedged
  snapper: 10000,    // tm-snapper.sh — popup-open fetch; up to three snapper calls (58 ms here, "denied"); a wedged D-Bus trips it, the tab then says so and offers RETRY
  set: 5000,         // tm-conf.sh set — one queued settings write (6 ms); user action floor
  test: 75000,       // tm-conf.sh test — ssh reachability probe; ConnectTimeout=15 is the designed slow path (15.03 s measured against a TEST-NET target), 5x of it
  install: 15000,    // tm-conf.sh install — daemon-reload + enable --now (not run here: writes user units); a cold user manager is the slow path
  backup: 5000,      // systemctl --user start --no-block — queues the unit job and returns (3 ms); the oneshot service runs on under systemd
  drill: 300000,     // tm-restore.sh --drill — one ssh + one rsync per sentinel (fast-fails in 4 ms unconfigured); the UI budgets "~30–60s" per run, 5x of its upper bound
  list: 60000,       // tm-restore.sh --list — two ssh calls, ConnectTimeout=15 each (5 ms fast-fail); 2x their combined worst case
  snapCreate: 30000, // snapper -c <config> create — one btrfs snapshot per config, chained root → home (not run here: creates a snapshot); a sync on a busy volume is the slow path
  copy: 5000         // wl-copy — forks its clipboard server into the background and exits at once (wl-copy(1)); the deadline bounds only the copy
}

// [timeout, -k, 1, <seconds>, argv…]. The deadline rounds UP to whole seconds.
function wrap(deadlineMs, argv) {
  var out = [TIMEOUT, "-k", String(KILL_AFTER_S), String(Math.ceil(deadlineMs / 1000))]
  for (var i = 0; i < argv.length; i++) out.push(argv[i])
  return out
}

// A probe script under /bin/bash, its own arguments after the path.
function script(deadlineMs, scriptPath, args) {
  var argv = ["/bin/bash", scriptPath]
  if (args) {
    for (var i = 0; i < args.length; i++) argv.push(args[i])
  }
  return wrap(deadlineMs, argv)
}
