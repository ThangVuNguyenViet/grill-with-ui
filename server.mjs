#!/usr/bin/env node
// grill-with-ui server. Plain Node, no dependencies, no build step.
//
//   new      --topic T [--intent I] [--doc P]         create a session folder under GRILL_HOME, print {session,key,project,id,doc,intent}
//   serve    --session DIR [--port N] [--host ADDR | --lan] [--open | --open-command P] [--detach] [--claim]
//                                                   --claim: this agent takes the session from the one on record (orca.json)
//                                                   serve the page; append each Send to events.jsonl AND print the same
//                                                   line to stdout (this process is the agent's Monitor command).
//                                                   Without --port it retries the port it used last time, then falls
//                                                   back to an ephemeral one, so an open tab survives a restart.
//                                                   Loopback is the default: --lan listens on all interfaces and
//                                                   prints a LAN URL next to the localhost one; --host ADDR is the
//                                                   escape hatch. --open attempts to open the live page in a browser
//                                                   (best effort, never fails setup); --open-command P runs P with
//                                                   the URL as its argument instead of the OS opener.
//                                                   For --detach startup and reuse, see SKILL.md (Wait mode).
//                                                   A session with on-send.json ({"argv": [...]}) has its own handler
//                                                   (the software-factory dispatcher): every saved Send runs that argv,
//                                                   one run at a time, and the page shows Saved / Handled, not "listening".
//   sessions [--all]                                list this project's sessions (newest first; --all adds finished ones)
//   pending  --session DIR                          print every Send past agent.handled (replay on resume)
//   forward  --session DIR [--seq N]                send Send N to the agent's Orca chat (orca.json), else to GOD;
//                                                   forwarded.json says where
//   waiter   --session DIR                          the session's listener that outlives the agent's turn: serve keeps one
//                                                   running (detached) for a page with an agent on record; each Send no
//                                                   `wait` printed it forwards, which wakes the agent's chat
//   wait     --session DIR [--after N] [--timeout S] block until a Send newer than seq N lands, print it, exit 0
//                                                   (exit 3 on timeout) — for agents without a Monitor tool
//   url      --session DIR [--timeout S] [--all]    print the running server's url (from server.json);
//                                                   --all also prints the LAN URL when the server exposes one
//   patch    --session DIR [--file P]               apply a JSON patch (stdin, or the file P) to state.json: merge,
//                                                   validate, write atomically, print one short summary line
//
// Session and global file inventory: README.md (Files).
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import tty from "node:tty";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const HOME = process.env.GRILL_HOME || path.join(os.homedir(), ".grill-with-ui");
// ui.json is global, not per session: the theme must survive a new grill on a new port.
const THEMES = ["system", "light", "dark"];
const uiFile = path.join(HOME, "ui.json");
const readTheme = () => {
  try { const t = JSON.parse(fs.readFileSync(uiFile, "utf8")).theme; return THEMES.includes(t) ? t : "system"; } catch { return "system"; }
};

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const k = a.slice(2), v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) o[k] = true; else { o[k] = v; i++; }
  }
  return o;
}
const print = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const die = (msg, code = 2) => { process.stderr.write(`grill: ${msg}\n`); process.exit(code); };
// Atomic: a temp file in the same folder, then rename, so a reader never sees half a file.
function writeJson(file, obj) {
  const text = JSON.stringify(obj, null, 2) + "\n";
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return Buffer.byteLength(text);
}
function mustSession(o) {
  if (!o.session || o.session === true) die("--session <dir> is required");
  const dir = path.resolve(o.session);
  if (!fs.existsSync(dir)) die(`no such session folder: ${dir}`);
  return dir;
}

// ---- session key: git common root (all worktrees share it), cwd outside git ----
function projectRoot(cwd) {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return fs.realpathSync(path.dirname(common));
  } catch { return fs.realpathSync(cwd); }
}
const keyOf = (root) => root.replace(/^[\\/]+/, "").replace(/[\\/:]+/g, "-");
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// The agent that starts a grill runs in an Orca terminal; remember it so the page's "Open in Orca"
// button can switch to that terminal (Orca has no deep link to one). Kept in its own file so
// `patch` never overwrites it. A serve started by the same agent refreshes it.
// A serve never takes the session from another agent on record (9 Dec 2026: a worker fixing grill-with-ui ran serve on the #1179
// session, became its agent and received seven of the owner's old Sends meant for the design worker); a resumed agent in a new
// terminal passes --claim.
function recordAgentTerminal(session, env = process.env, { claim = true } = {}) {
  const terminal = env.ORCA_TERMINAL_HANDLE;
  if (!terminal) return;
  const was = readAgentTerminal(session);
  if (!claim && was && was.terminal !== terminal) return;
  // agentSession: the chat's own Orca session id, an address `orchestration send` delivers to (and wakes) directly, with no worker-list
  // lookup; that lookup reads only the newest 100 workers, so an older grill worker was never found and its Sends went to GOD (9 Dec 2026).
  writeJson(path.join(session, "orca.json"), { terminal, ...(env.ORCA_AGENT_SESSION_ID ? { agentSession: env.ORCA_AGENT_SESSION_ID } : {}), environment: env.ORCA_ENVIRONMENT || "", cwd: process.cwd() });
}
// Where `orchestration send` reaches the session's agent: its chat session, else its terminal handle (Orca takes a chat worker's
// structworker_ handle as --to too).
const agentAddress = (a) => (a && a.agentSession ? `orca_session_id:${a.agentSession}` : a && a.terminal) || null;
function readAgentTerminal(session) {
  try { const j = JSON.parse(fs.readFileSync(path.join(session, "orca.json"), "utf8")); return j && j.terminal ? j : null; } catch { return null; }
}
// The Orca worker whose terminal handle made the session (a chat worker's is structworker_...), from the worker lists, or null.
function workerOf(a, orca, env) {
  try {
    const t = execFileSync(orca, ["orchestration", "worker-list", "--limit", "100", "--json", ...env], { encoding: "utf8", timeout: 15000 });
    const runs = [null];
    try { const all = JSON.parse(execFileSync(orca, ["orchestration", "run-list", "--json", ...env], { encoding: "utf8", timeout: 15000 }).split("\n{")[0]); for (const r of (all.result && all.result.runs) || []) runs.push(r.runId || r.id); } catch { /* no run list */ }
    for (const run of runs) {
      const txt = run ? execFileSync(orca, ["orchestration", "worker-list", "--run", run, "--limit", "100", "--json", ...env], { encoding: "utf8", timeout: 15000 }) : t;
      const j = JSON.parse(txt.split("\n{")[0]);
      const w = ((j.result && j.result.workers) || []).find((x) => x.terminal === a.terminal);
      if (w) return w;
    }
  } catch { /* no worker list */ }
  return null;
}
// Where a chat worker works: the worktree its worker record names, else the folder the session was made in.
function worktreesOf(a, orca, env) {
  const w = workerOf(a, orca, env), out = [];
  if (w && w.workspace) { const p = String(w.workspace).split("::")[1]; out.push(p ? `path:${p}` : w.workspace); }
  if (a.cwd) out.push(`path:${a.cwd}`);
  return out;
}
// No running `wait` took a Send (owner, 8 Dec 2026: every Send reaches someone). The waiter (or, with no agent on record, serve) sends
// it to the session's agent as an Orca handoff, which wakes its chat, else to GOD (GRILL_FALLBACK_TO), and forwarded.json says where it
// went. The Send stays unhandled in events.jsonl: the woken agent takes it with `pending`, as on any resume.
function cmdForward(o) {
  const r = forwardSend(mustSession(o), Number(o.seq) || 0);
  if (!r) die("the Send reached neither the agent nor GOD");
  print(r);
}
function forwardSend(session, seqIn) {
  const seq = seqIn || lastSeq(path.join(session, "events.jsonl"));
  const a = readAgentTerminal(session), st = readState(session) || {};
  const orca = process.env.ORCA_CLI_COMMAND || "orca";
  const env = a && a.environment ? ["--environment", a.environment] : [];
  const from = process.env.ORCA_TERMINAL_HANDLE ? [] : ["--from", "bot:GOD"];      // a server no agent started speaks as GOD, as the dispatcher does
  const body = `The owner pressed Send on the grill page "${st.topic || session}" and no running wait took it. Take it with:\n\nnode ${path.join(HERE, "server.mjs")} pending --session ${session}\n\nthen answer on the page as usual.\n`;
  const send = (to, extra) => { try { execFileSync(orca, ["orchestration", "send", "--to", to, "--type", "handoff", "--subject", `Owner Send ${seq} on: ${st.topic || "a grill page"}`.slice(0, 140), "--body", body, ...extra], { stdio: "ignore", timeout: 20000 }); return true; } catch { return false; } };
  const addr = agentAddress(a);
  const to = addr && send(addr, [...env, ...from]) ? "worker" : send(process.env.GRILL_FALLBACK_TO || "bot:GOD", from) ? "GOD" : null;
  if (!to) return null;
  writeJson(path.join(session, "forwarded.json"), { seq, to, at: new Date().toISOString(), ...(to === "worker" ? { address: addr } : {}) });
  return { type: "forwarded", seq, to, ...(to === "worker" ? { address: addr } : {}) };
}
// `orca terminal switch` picks the tab; `open -a Orca` raises the window.
function openAgentInOrca(session) {
  const a = readAgentTerminal(session);
  if (!a) return { ok: false, error: "This session has no Orca terminal on record." };
  const orca = process.env.ORCA_CLI_COMMAND || "orca";
  const env = a.environment ? ["--environment", a.environment] : [];
  // A headless Orca server (brother-vm) answers a switch with "superseded" or "navigation was skipped" and exit 0: that is not opened.
  const run = (args) => { try { const out = execFileSync(orca, [...args, ...env], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 }); return !/superseded|navigation was skipped/i.test(out); } catch { return false; } };
  // A terminal agent is switched to directly. A chat worker (structworker_...) is not a terminal (owner, 5 Dec 2026: the button did
  // nothing), so open the worktree it works in: its chat tab is there.
  let opened = run(["terminal", "switch", "--terminal", a.terminal]);
  if (!opened) {
    for (const wt of worktreesOf(a, orca, env)) { if (run(["worktree", "activate", "--worktree", wt])) { opened = true; break; } }
  }
  if (!opened) return { ok: false, error: "Orca could not open the agent's chat or terminal." };
  if (process.platform === "darwin") { try { execFileSync("open", ["-a", "Orca"], { stdio: "ignore", timeout: 10000 }); } catch { /* the tab is switched; raising the window is best effort */ } }
  return { ok: true };
}

function cmdNew(o) {
  const project = projectRoot(process.cwd());
  const key = keyOf(project);
  const dir = path.join(HOME, "sessions", key);
  fs.mkdirSync(dir, { recursive: true });
  const id = stamp();
  let session = path.join(dir, id);
  for (let n = 2; fs.existsSync(session); n++) session = path.join(dir, `${id}-${n}`);
  fs.mkdirSync(session);
  const now = new Date().toISOString();
  writeJson(path.join(session, "state.json"), {
    topic: typeof o.topic === "string" ? o.topic : "",
    intent: typeof o.intent === "string" ? o.intent : "",
    doc: typeof o.doc === "string" ? o.doc : "",
    project, created: now, agent: { status: "working", since: now }, terms: [], questions: [],
  });
  fs.writeFileSync(path.join(session, "events.jsonl"), "");
  recordAgentTerminal(session);
  print({ session, key, project, id: path.basename(session), doc: typeof o.doc === "string" ? o.doc : "", intent: typeof o.intent === "string" ? o.intent : "" });
}

// ---- events.jsonl helpers ----
function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push({ line, ev: JSON.parse(line) }); } catch { /* partial or corrupt line: skip */ }
  }
  return out;
}
const lastSeq = (file) => readEvents(file).reduce((m, { ev }) => Math.max(m, Number(ev.seq) || 0), 0);
function readState(session) {
  try { return JSON.parse(fs.readFileSync(path.join(session, "state.json"), "utf8")); } catch { return null; }
}
const isOpen = (q) => q.status === "open" || q.status === "reopened";

// ---- sessions (for resume) ----
function cmdSessions(o) {
  const dir = path.join(HOME, "sessions", keyOf(projectRoot(process.cwd())));
  if (!fs.existsSync(dir)) return;
  const rows = [];
  for (const id of fs.readdirSync(dir)) {
    const session = path.join(dir, id);
    const st = readState(session);
    if (!st) continue;
    const qs = Array.isArray(st.questions) ? st.questions : [];
    rows.push({
      session, id, topic: st.topic || "", intent: st.intent || "", doc: st.doc || "", created: st.created || "", finished: st.finished || null,
      open: qs.filter(isOpen).length, answered: qs.filter((q) => q.status === "answered").length,
      handled: Number(st.agent && st.agent.handled) || 0, lastSeq: lastSeq(path.join(session, "events.jsonl")),
    });
  }
  rows.sort((a, b) => (b.created < a.created ? -1 : b.created > a.created ? 1 : b.id.localeCompare(a.id)));
  for (const r of rows) if (o.all || !r.finished) print(r);
}

// ---- pending (replay on resume) ----
function cmdPending(o) {
  const session = mustSession(o);
  const st = readState(session);
  const handled = Number(st && st.agent && st.agent.handled) || 0;
  for (const { line, ev } of readEvents(path.join(session, "events.jsonl"))) {
    if ((Number(ev.seq) || 0) > handled) process.stdout.write(line + "\n");
  }
}

// ---- listener: is an agent listening for sends? ----
// The page says "listening" only while a process that delivers a Send runs (owner, 9 Dec 2026: the banner must be true): the
// session's waiter (waiter.json, see cmdWaiter), the agent's own `wait` (listener.json), a `serve` whose output a Monitor reads
// (stdoutIsRead), or the session's handler. A heartbeat counts only while its pid is alive and it is under LISTENER_FRESH_MS old.
// A patch is no longer a sign: an agent that patched and ended its turn hears nothing (most grill pages said "listening" then).
const LISTENER_FRESH_MS = 10_000;
const HEARTBEAT_MS = 2000;
const readJsonFile = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
// A live heartbeat file: {pid, at} with the pid running and the beat fresh, else null.
function liveBeat(file) {
  const b = readJsonFile(file);
  const t = b && Date.parse(b.at);
  return b && Number.isFinite(t) && b.pid && alive(b.pid) && Date.now() - t <= LISTENER_FRESH_MS ? { ...b, t } : null;
}
// Does anything read what this process prints? Under a Monitor stdout is a pipe the harness
// reads. Detached (stdout is serve.log), sent to /dev/null or NUL, or left on a terminal, nobody
// is. If stdout cannot be inspected, assume a pipe: a false "nobody listening" is the worse error.
function stdoutIsRead() {
  if (tty.isatty(1)) return false;
  try { const s = fs.fstatSync(1); return !(s.isFile() || s.isCharacterDevice()); } catch { return true; }
}
// A session's own handler (on-send.json, written by the program that owns the session, such as the software-factory
// dispatcher): every saved Send runs its argv. No listener process and no heartbeat: the handler is the server's own
// child, one run at a time; a Send that lands during a run starts one more run when it ends (the handler reads every
// Send past agent.handled, so one run covers any number). A crashed run loses nothing: the Send is in events.jsonl,
// and the owner's own backstop (the dispatcher's tick) handles it.
function hookOf(session) {
  try {
    const argv = JSON.parse(fs.readFileSync(path.join(session, "on-send.json"), "utf8")).argv;
    return Array.isArray(argv) && argv.length && argv.every((a) => typeof a === "string" && a) ? argv : null;
  } catch { return null; }
}
function makeHookRunner(session) {
  let running = false, again = false;
  const run = () => {
    const argv = hookOf(session);
    if (!argv) return false;
    if (running) { again = true; return true; }
    running = true; again = false;
    const done = () => { running = false; if (again) run(); };
    let child;
    // stdout stays the ready-plus-sends protocol: the handler's output goes to this server's stderr (serve.log when detached)
    try { child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", 2, 2], env: { ...process.env, GRILL_SESSION: session } }); }
    catch (e) { process.stderr.write(`grill: on-send handler did not start: ${e.message}\n`); running = false; return false; }
    child.on("error", (e) => { process.stderr.write(`grill: on-send handler did not start: ${e.message}\n`); done(); });
    child.on("exit", done);
    return true;
  };
  return run;
}
function listenerOf(session, selfListening) {
  if (hookOf(session)) return { listening: true, via: "handler", at: new Date().toISOString(), session };
  if (selfListening) return { listening: true, via: "serve", at: new Date().toISOString(), session };
  const w = liveBeat(path.join(session, "listener.json"));
  if (w) return { listening: true, via: "wait", at: new Date(w.t).toISOString(), session };
  const k = liveBeat(path.join(session, "waiter.json"));
  if (k) return { listening: true, via: "waiter", at: new Date(k.t).toISOString(), session };
  return { listening: false, via: null, at: null, session };
}

// ---- waiter: the session's own listener, outliving the agent's turn ----
// An agent's `wait` lives only as long as its turn: a chat worker that ends its turn (they all do: never poll) leaves its page with
// no listener, and a Send then went to GOD to route by hand (9 Dec 2026: of the open grill pages only one had a `wait`). The waiter is
// a detached process that serve starts for every open session with an agent on record (orca.json) and no handler: it beats
// waiter.json, and each Send no running `wait` delivered (listener.json's `delivered`) it sends to the agent's Orca chat, which wakes
// it (forwardSend). It stops when the session finishes or its server is gone (the next serve starts a new one); one per session.
const WAITER_GRACE_MS = 1500;   // a running `wait` prints a Send within 250 ms and records it as delivered
const waiterWanted = (session) => !hookOf(session) && !!agentAddress(readAgentTerminal(session)) && !(readState(session) || {}).finished;
function ensureWaiter(session) {
  if (!waiterWanted(session)) return null;
  const b = readJsonFile(path.join(session, "waiter.json"));
  if (b && b.pid && alive(b.pid)) return b.pid;
  try {
    const child = spawn(process.execPath, [SELF, "waiter", "--session", session], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return child.pid;
  } catch { return null; }
}
function cmdWaiter(o) {
  const session = mustSession(o);
  const file = path.join(session, "waiter.json");
  const other = readJsonFile(file);
  if (other && other.pid && other.pid !== process.pid && alive(other.pid)) { print({ type: "waiter", already: true, pid: other.pid }); return; }
  const events = path.join(session, "events.jsonl");
  const serverPid = () => (readJsonFile(path.join(session, "server.json")) || {}).pid;
  const handled = () => Number(((readState(session) || {}).agent || {}).handled) || 0;
  const delivered = () => Number((readJsonFile(path.join(session, "listener.json")) || {}).delivered) || 0;
  // Sends up to here were taken or sent on already: the agent handled them, or a forward recorded them.
  let done = Math.max(handled(), Number((readJsonFile(path.join(session, "forwarded.json")) || {}).seq) || 0);
  let seenAt = 0, beat = 0;
  const stop = () => { try { if ((readJsonFile(file) || {}).pid === process.pid) fs.rmSync(file, { force: true }); } catch { /* gone */ } process.exit(0); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop); process.on("SIGHUP", stop);
  const tick = () => {
    if (Date.now() - beat >= HEARTBEAT_MS) {
      beat = Date.now();
      if (!waiterWanted(session)) return stop();
      const sp = serverPid();
      if (!sp || !alive(sp)) return stop();
      const mine = readJsonFile(file);
      if (mine && mine.pid && mine.pid !== process.pid && alive(mine.pid)) return process.exit(0);   // lost a start race: one waiter
      try { writeJson(file, { via: "waiter", pid: process.pid, at: new Date().toISOString(), to: agentAddress(readAgentTerminal(session)) }); } catch { /* next beat */ }
    }
    const last = lastSeq(events);
    const taken = Math.max(done, handled(), delivered());
    if (last > taken) {
      if (!seenAt) seenAt = Date.now();
      else if (Date.now() - seenAt >= WAITER_GRACE_MS) {
        const r = forwardSend(session, last);
        process.stderr.write(`grill waiter: Send ${last} ${r ? `sent to ${r.to}` : "reached neither the agent nor GOD"}\n`);
        done = last; seenAt = 0;
      }
    } else seenAt = 0;
    setTimeout(tick, 250);
  };
  tick();
}

// ---- serve ----
// A printed URL is a promise the server keeps: the LAN URL is printed only
// when the server actually listens beyond loopback (--lan or an --host that
// binds all interfaces). The default stays loopback-only.
function lanIPv4All() {
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a && a.family === "IPv4" && !a.internal) out.push(a.address);
    }
  }
  return out;
}
// Prefer the Wi-Fi-style private ranges over VPN/carrier addresses: on a machine
// with Tailscale the first non-internal IPv4 can be 100.x, not the LAN one.
function isRFC1918(ip) {
  if (ip.startsWith("10.")) return true;
  if (ip.startsWith("192.168.")) return true;
  const m = ip.match(/^172\.(\d+)\./);
  if (m) { const n = Number(m[1]); return n >= 16 && n <= 31; }
  return false;
}
function lanIPv4() {
  const all = lanIPv4All();
  return all.find(isRFC1918) || all[0] || null;
}
// Loopback in the forms Node reports it: 127.0.0.1, ::1, and IPv4-mapped ::ffff:127.0.0.1.
function isLoopbackAddr(addr) {
  if (!addr) return true;
  if (addr === "::1") return true;
  const v4 = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return v4 === "127.0.0.1";
}
function isLoopbackHost(h) {
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1";
}
function defaultOpener(url) {
  // On the Mac, chrome-open (software-factory libexec, linked into ~/.local/bin) reuses the Chrome tab already on this port, so a
  // restarted server or a second --open never gives the owner a second tab (owner, 6 Dec 2026).
  if (process.platform === "darwin") {
    const one = path.join(os.homedir(), ".local", "bin", "chrome-open");
    return fs.existsSync(one) ? [one, url] : ["open", "-g", url];
  }
  if (process.platform === "win32") return ["cmd", "/c", "start", "", url];
  if (process.platform === "linux" || process.platform === "freebsd" || process.platform === "openbsd") return ["xdg-open", url];
  return null;
}
// Best effort by contract: diagnostics go to stderr, stdout keeps the
// ready-plus-sends protocol untouched, and a failed launch never fails setup.
// Exactly one stderr line, once the outcome is known: a missing opener (ENOENT)
// and one that exits non-zero (xdg-open on a headless box) both say "open it by
// hand" — the URL the agent prints is then the way in.
function openPage(url, command) {
  const argv = command ? [command, url] : defaultOpener(url);
  if (!argv) { process.stderr.write(`grill: no browser opener on this platform; open ${url} by hand\n`); return; }
  let reported = false;
  const report = (ok) => {
    if (reported) return;
    reported = true;
    process.stderr.write(ok ? `grill: opened ${url} in the browser\n` : `grill: could not open ${url} automatically; open it by hand\n`);
  };
  let child;
  try {
    child = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore" });
  } catch {
    report(false);
    return;
  }
  child.on("error", () => report(false));
  child.on("exit", (code) => report(code === 0));
  child.unref();
}
// ---- review mode ----
const REVIEW_TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".webm": "video/webm", ".mp4": "video/mp4", ".txt": "text/plain" };
// A click on a diff hunk, and a node click a graph inside the review posts to the review page, reach the grill page as
// {grillAnchor: "..."}: the page turns it into the "comment on" anchor of the next thread message.
const REVIEW_BRIDGE = `<script>(function(){var up=function(a){parent.postMessage({grillAnchor:a},"*")};
window.addEventListener("message",function(e){var d=e.data;if(d&&d.ndNode&&e.source!==window)up("graph "+(Number(d.ndGraph)+1)+" node "+d.ndNode)});
document.addEventListener("click",function(e){var h=e.target.closest&&e.target.closest(".nd-hunk-head,.nd-hunk");if(!h)return;
var head=h.classList.contains("nd-hunk")?h.previousElementSibling:h;if(head)up("hunk "+head.textContent.trim().slice(0,120))},true)})()</script>`;
// the review page's own background fills the frame, so a short page never ends in a strip of another colour (owner, 5 Dec 2026)
const REVIEW_FILL = '<style data-grill-fill>html,body{min-height:100%}html{background:inherit}body{box-sizing:border-box;padding:18px 24px}</style>';
const injectReviewBridge = (html) => {
  const filled = html.includes("</head>") ? html.replace("</head>", REVIEW_FILL + "</head>") : REVIEW_FILL + html;
  return filled.includes("</body>") ? filled.replace("</body>", REVIEW_BRIDGE + "</body>") : filled + REVIEW_BRIDGE;
};

function cmdServe(o) {
  const session = mustSession(o);
  const explicitHost = o.host !== undefined ? (o.host !== true ? String(o.host) : "") : null;
  if (o.lan && explicitHost !== null) die("use --lan or --host <addr>, not both");
  const openCommand = o["open-command"] !== undefined && o["open-command"] !== true ? String(o["open-command"]) : null;
  if (o["open-command"] === true) die("--open-command needs a program path");
  if (o.open && openCommand) die("use --open or --open-command <program>, not both");
  let host = "127.0.0.1";
  let needLanUrl = false;
  if (o.lan) {
    if (!lanIPv4()) die("--lan needs a LAN IPv4 interface and none was found");
    host = "0.0.0.0";
    needLanUrl = true;
  } else if (explicitHost !== null) {
    if (!explicitHost) die("--host needs an address");
    host = explicitHost;
  }
  // Flags are checked here, before detaching, so a bad combination fails in the foreground. The
  // detached child gets every other flag (--lan, --host, --open ...) and does the opening itself,
  // once it listens.
  if (o.detach) return serveDetached(session);
  const anyInterface = host === "0.0.0.0" || host === "::";
  // LAN exposure needs a per-serve secret: 128 bits minted fresh on every serve.
  // It travels in the printed LAN URL (?t=...) and is required on every request
  // whose socket is not loopback. Loopback keeps today's behavior untouched.
  const exposed = needLanUrl || anyInterface || !isLoopbackHost(host);
  const lanToken = exposed ? crypto.randomBytes(16).toString("hex") : null;
  const tokenOk = (got) => {
    if (!lanToken || typeof got !== "string" || !got) return false;
    const a = Buffer.from(got), b = Buffer.from(lanToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  recordAgentTerminal(session, process.env, { claim: !!o.claim });
  const events = path.join(session, "events.jsonl");
  const stateFile = path.join(session, "state.json");
  const serverFile = path.join(session, "server.json");
  const selfListening = stdoutIsRead();
  const runHook = makeHookRunner(session);
  const page = path.join(HERE, "page.html");
  let seq = lastSeq(events);
  let lastGoodState = null;
  let selfHosts = [];
  let selfOrigins = [];

  const send = (res, code, body, type, headers = {}) => { res.writeHead(code, { "content-type": type, "cache-control": "no-store", ...headers }); res.end(body); };
  const json = (res, code, obj, headers) => send(res, code, JSON.stringify(obj), "application/json", headers);
  // A Send is a few KB even with long thread messages; 1 MB is generous and keeps a runaway
  // or hostile client from growing this process without bound. Rejects with TOO_LARGE.
  const MAX_BODY = 1024 * 1024;
  const TOO_LARGE = Symbol("too large");
  const readBody = (req) => new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"]) > MAX_BODY) return reject(TOO_LARGE);
    const chunks = []; let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > MAX_BODY) { req.removeAllListeners("data"); reject(TOO_LARGE); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
  // Closing the socket while the client is still writing makes the kernel reset the connection
  // and the client never sees the 413. So the rest is read and dropped (never kept), and a
  // client still sending 2 s later is cut off.
  const tooLarge = (req, res) => {
    req.resume();
    setTimeout(() => { if (!req.complete) req.socket.destroy(); }, 2000).unref();
    json(res, 413, { error: "request body too large (limit 1 MB)" });
  };
  // DNS rebinding: a web page whose hostname the attacker re-points at 127.0.0.1 becomes
  // "same-origin" with this server in the browser's eyes and could read /state, /events and
  // /visual. Its requests still carry the attacker's hostname in Host, so answer only requests
  // addressed to this server's own loopback names. A mode that listens beyond loopback adds
  // its own host:port to selfHosts (and so to selfOrigins). In LAN mode a non-loopback socket
  // that presents a valid token may use any Host (the page opened as http://<name>.local:<port>/?t=…):
  // the token is the authentication there, and a rebinding page cannot know it. A loopback
  // socket gets no such pass: a foreign Host on loopback is refused whatever the query says.
  const hostAllowed = (req, u) => selfHosts.includes(String(req.headers.host || "").toLowerCase())
    || (!!lanToken && !isLoopbackAddr(req.socket.remoteAddress) && tokenOk(u.searchParams.get("t")));
  // Browsers set Origin on every POST, same-origin or not; reject a mismatch so another tab (or
  // the sandboxed visual iframe, whose Origin is "null") can't forge a request. No Origin at all —
  // curl, wait mode, this project's own tests — is still allowed. http://localhost:<port> is this
  // same server, so that spelling passes too. In LAN mode a valid token is the authentication, so
  // it skips the allowlist (the page may be opened as http://<name>.local:<port>/?t=…), except for
  // the opaque "null" origin: the visual iframe's src carries the token too.
  const originOk = (req, u) => {
    const o = req.headers.origin;
    if (o === undefined || selfOrigins.includes(o)) return true;
    return o !== "null" && tokenOk(u.searchParams.get("t"));
  };

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const { pathname } = u;
    if (!hostAllowed(req, u)) return json(res, 403, { error: "unrecognized Host header" });
    // Without the token a LAN neighbor could curl a send into the agent's
    // monitor (no-Origin requests are allowed on loopback, where only local
    // processes can reach the port). Gate every non-loopback socket, all paths.
    if (lanToken && !isLoopbackAddr(req.socket.remoteAddress)) {
      if (!tokenOk(u.searchParams.get("t"))) return json(res, 403, { error: "missing or invalid LAN token" });
    }
    if (req.method === "GET" && pathname === "/") {
      const html = fs.readFileSync(page, "utf8").replace("__GRILL_THEME__", readTheme()).replace("/*__GRILL_CSS__*/", fs.readFileSync(path.join(HERE, "grill.css"), "utf8"));
      return send(res, 200, html, "text/html; charset=utf-8");
    }
    if (req.method === "GET" && pathname === "/state") {
      // `patch` swaps state.json in atomically, but a hand-written file can be caught mid-write:
      // then serve the last parse that worked.
      try { const raw = fs.readFileSync(stateFile, "utf8"); JSON.parse(raw); lastGoodState = raw; } catch { /* keep lastGoodState */ }
      if (lastGoodState === null) return json(res, 404, { error: "no state" });
      let out = lastGoodState;
      const agentRec = readAgentTerminal(session);
      // opener: what the Mac's opener needs (software-factory libexec/orca-opener, sf#831), never `agent`, the agent's status (86d9543 overwrote
      // it, so a page started in Orca lost handled and since); only the Mac's Orca can move the owner's view,
      // so a page served on brother-vm or my-pc asks the Mac, naming its own host so the opener finds the right environment.
      const extra = { ...(agentRec ? { canOpenAgent: true, opener: { terminal: agentRec.terminal, cwd: agentRec.cwd || "", host: os.hostname(), environment: agentRec.environment || "" } } : {}),
        ...(hookOf(session) ? { handler: true } : {}) };
      if (Object.keys(extra).length) { try { out = JSON.stringify({ ...JSON.parse(lastGoodState), ...extra }); } catch { /* keep as is */ } }
      return send(res, 200, out, "application/json");
    }
    if (req.method === "GET" && pathname === "/listener") return json(res, 200, listenerOf(session, selfListening));
    if (req.method === "GET" && pathname === "/events") return send(res, 200, fs.existsSync(events) ? fs.readFileSync(events) : "", "application/x-ndjson");
    if (req.method === "GET" && pathname === "/today") {
      // How the app or system works today (screens and flow map, or the workflow/dataflow graph): context, written by the agent.
      const today = path.join(session, "today.html");
      if (!fs.existsSync(today)) return json(res, 404, { error: "no today view" });
      return send(res, 200, fs.readFileSync(today), "text/html; charset=utf-8", { "content-security-policy": "sandbox allow-scripts" });
    }
    if (req.method === "GET" && pathname === "/visual") {
      const visual = path.join(session, "visual.html"); // written only by the agent; shown by the page in a sandboxed iframe
      if (!fs.existsSync(visual)) return json(res, 404, { error: "no visual" });
      // The iframe's sandbox attribute only applies inside the page; this header sandboxes the
      // visual wherever it is opened (a new tab, a bookmark), so its scripts never get this
      // server's origin and with it /state, /events or a same-origin /send.
      return send(res, 200, fs.readFileSync(visual), "text/html; charset=utf-8", { "content-security-policy": "sandbox allow-scripts" });
    }
    if (req.method === "GET" && (pathname === "/review" || pathname.startsWith("/review/"))) {
      // Review mode: the page body is a built review artifact (index.html and its assets) in <session>/review/.
      // It keeps its own layout; the page frames it and supplies the decision, the thread and the look.
      const dir = path.join(session, "review");
      const rel = decodeURIComponent(pathname.slice("/review".length)).replace(/^\/+/, "") || "index.html";
      const file = path.resolve(dir, rel);
      let real = null;
      try { real = fs.realpathSync(file); } catch { /* missing */ }
      let rootReal = dir; try { rootReal = fs.realpathSync(dir); } catch { /* no review folder */ }
      if (!real || (real !== rootReal && !real.startsWith(rootReal + path.sep)) || !fs.statSync(real).isFile()) return json(res, 404, { error: "no such review file" });
      const type = REVIEW_TYPES[path.extname(real).toLowerCase()] || "application/octet-stream";
      let body = fs.readFileSync(real);
      if (path.basename(real) === "index.html" && path.dirname(real) === rootReal) body = injectReviewBridge(body.toString("utf8"));
      // The page frames this in a sandbox; the header sandboxes it wherever else it is opened, so its scripts never get this server's origin.
      return send(res, 200, body, type, { "content-security-policy": "sandbox allow-scripts" });
    }
    if (req.method === "POST" && pathname === "/send") {
      if (!originOk(req, u)) return json(res, 403, { error: "cross-origin request rejected" });
      let parsed;
      try { parsed = JSON.parse(await readBody(req)); } catch (e) { return e === TOO_LARGE ? tooLarge(req, res) : json(res, 400, { error: "body must be JSON" }); }
      if (!parsed || !Array.isArray(parsed.actions) || parsed.actions.length === 0) return json(res, 400, { error: "actions must be a non-empty array" });
      // The page sends each Send with one id until it hears back; a retry of a Send already saved gets that Send's seq, not a new one.
      const sendId = typeof parsed.id === "string" && parsed.id ? parsed.id.slice(0, 100) : "";
      const already = sendId && readEvents(events).find(({ ev }) => ev.type === "send" && ev.id === sendId);
      if (already) return json(res, 200, { ok: true, seq: Number(already.ev.seq) || 0, duplicate: true });
      const line = JSON.stringify({ type: "send", seq: ++seq, at: new Date().toISOString(), session, ...(sendId ? { id: sendId } : {}), actions: parsed.actions });
      fs.appendFileSync(events, line + "\n");
      process.stdout.write(line + "\n"); // this is what wakes the agent
      // The waiter takes the Send to the agent (a dead one is restarted and takes every Send past what was taken); with no agent on
      // record there is no waiter and an unheard Send goes to GOD.
      if (!runHook() && !(!selfListening && ensureWaiter(session)) && !listenerOf(session, selfListening).listening) {
        try { spawn(process.execPath, [SELF, "forward", "--session", session, "--seq", String(seq)], { stdio: ["ignore", 2, 2], detached: true }).unref(); } catch { /* the Send is saved */ }
      }
      return json(res, 200, { ok: true, seq });
    }
    if (req.method === "POST" && pathname === "/open-agent") {
      if (!originOk(req, u)) return json(res, 403, { error: "cross-origin request rejected" });
      const r = openAgentInOrca(session);
      return json(res, r.ok ? 200 : 409, r);
    }
    if (req.method === "POST" && pathname === "/theme") {
      if (!originOk(req, u)) return json(res, 403, { error: "cross-origin request rejected" });
      let t;
      try { t = JSON.parse(await readBody(req)).theme; } catch (e) { if (e === TOO_LARGE) return tooLarge(req, res); }
      if (!THEMES.includes(t)) return json(res, 400, { error: "theme must be system, light or dark" });
      writeJson(uiFile, { theme: t });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: "not found" });
  });
  // Port choice: an explicit --port wins; otherwise retry last time's port (so an open tab
  // just resumes polling after a restart) and fall back to ephemeral if it is taken.
  const explicit = o.port !== undefined && o.port !== true;
  let attempt = explicit ? Number(o.port) : rememberedPort(serverFile);
  // 8765 is the Mac page server's (software-factory ADR 0046): a session server that took it while that server restarted left the
  // owner's localhost:8765 on one session (9 Dec 2026). Serve the session through the page server, or on any other port.
  const PAGES_PORT = Number(process.env.FACTORY_PAGES_PORT || 8765);
  if (attempt === PAGES_PORT) {
    if (explicit) { console.error(`grill-with-ui: port ${PAGES_PORT} is the page server's; open the session at http://localhost:${PAGES_PORT}/ instead, or pass another --port`); process.exit(2); }
    attempt = 0;
  }
  srv.on("error", (e) => {
    if (!srv.listening && !explicit && attempt !== 0 && e.code === "EADDRINUSE") { attempt = 0; srv.listen(0, host); return; }
    die(`server error: ${e.message}`, 1);
  });
  srv.on("listening", () => {
    const { port } = srv.address();
    const display = anyInterface ? "127.0.0.1" : host;
    let url = `http://${display}:${port}/`;
    let lanUrl = null;
    if (lanToken && (needLanUrl || anyInterface)) {
      const lan = lanIPv4();
      if (lan) lanUrl = `http://${lan}:${port}/?t=${lanToken}`;
    } else if (lanToken) {
      // Explicit --host with a non-loopback address: the primary URL is the LAN URL.
      url = `http://${display}:${port}/?t=${lanToken}`;
    }
    // Every URL printed above names a host this server answers to.
    selfHosts = ["127.0.0.1", "localhost", "[::1]"].map((h) => `${h}:${port}`);
    if (lanUrl) selfHosts.push(new URL(lanUrl).host);
    if (!anyInterface && display !== "127.0.0.1" && display !== "localhost") {
      const h = display.toLowerCase();
      selfHosts.push(`${h.includes(":") && !h.startsWith("[") ? `[${h}]` : h}:${port}`);
    }
    selfOrigins = selfHosts.map((h) => `http://${h}`);
    writeJson(serverFile, { url, port, pid: process.pid, started: new Date().toISOString(), host, ...(lanUrl ? { lanUrl } : {}) });
    print({ type: "ready", url, session, ...(lanUrl ? { lanUrl } : {}) });
    if (o.open || openCommand) openPage(url, openCommand);
    // A Monitor reading this output is the listener itself; otherwise the session's waiter is, kept running while this server runs.
    if (!selfListening) { ensureWaiter(session); setInterval(() => ensureWaiter(session), 5000).unref(); }
    // Sends saved while no server ran are handled at once, not at the handler's next backstop
    try { if (lastSeq(events) > (Number(JSON.parse(fs.readFileSync(stateFile, "utf8")).agent?.handled) || 0)) runHook(); } catch { /* no state yet */ }
  });
  srv.listen(attempt, host);
  // server.json stays on exit on purpose: it remembers the port for the next serve, and
  // `url` checks the pid before trusting it.
  const bye = () => process.exit(0);
  process.on("SIGINT", bye); process.on("SIGTERM", bye); process.on("SIGHUP", bye);
}

// ---- serve --detach (wait mode, every OS) ----
// A server started as a harness background task, or with a shell `&` that keeps the harness's
// pipes open, can hold the agent's turn so `wait` never runs (issue #33). Instead this process
// starts the same server as a detached child with its output in serve.log and no inherited pipes,
// waits until it is listening, prints its ready line, and exits.
async function runningServer(session) {
  let info;
  try { info = JSON.parse(fs.readFileSync(path.join(session, "server.json"), "utf8")); } catch { return null; }
  if (!info || !info.url || !info.pid || !alive(info.pid)) return null;
  try { // the pid may have been reused: trust it only if the server at that url answers for this session
    const probe = new URL(info.url); probe.pathname = "/listener"; // keeps a --host URL's ?t= token
    const r = await fetch(probe, { signal: AbortSignal.timeout(2000) });
    return r.ok && (await r.json()).session === session ? info : null;
  } catch { return null; }
}
async function serveDetached(session) {
  const serverFile = path.join(session, "server.json");
  const log = path.join(session, "serve.log");
  const running = await runningServer(session);
  if (running) return print({ type: "ready", url: running.url, session, ...(running.lanUrl ? { lanUrl: running.lanUrl } : {}), pid: running.pid, log, already: true });
  const out = fs.openSync(log, "w");
  // windowsHide: no console window on Windows. detached: its own process group (POSIX: a new
  // session, so a closing terminal's SIGHUP does not reach it).
  const child = spawn(process.execPath, [SELF, ...process.argv.slice(2).filter((a) => a !== "--detach")],
    { detached: true, stdio: ["ignore", out, out], windowsHide: true });
  fs.closeSync(out);
  let exited = null;
  child.on("exit", (code, signal) => { exited = signal || `exit ${code}`; });
  child.on("error", (e) => { exited = e.message; });
  const lastLogLine = () => {
    try { return (fs.readFileSync(log, "utf8").trim().split("\n").pop() || "").replace(/^grill: /, ""); } catch { return ""; }
  };
  const fail = (why) => { const last = oneLine(lastLogLine()); die(`serve --detach: ${why}${last ? `: ${last}` : ""}; see ${log}`, 1); };
  const deadline = Date.now() + 10_000;
  for (;;) {
    let info = null;
    try { info = JSON.parse(fs.readFileSync(serverFile, "utf8")); } catch { /* not written yet */ }
    if (info && info.pid === child.pid && info.url) {
      child.unref();
      return print({ type: "ready", url: info.url, session, ...(info.lanUrl ? { lanUrl: info.lanUrl } : {}), pid: child.pid, log });
    }
    if (exited) return fail(`the server stopped before it was ready (${exited})`);
    if (Date.now() > deadline) { try { process.kill(child.pid); } catch { /* already gone */ } return fail("the server did not start within 10s"); }
    await sleep(50);
  }
}

// ---- wait (blocking, for agents without a Monitor tool) ----
function cmdWait(o) {
  const session = mustSession(o);
  const events = path.join(session, "events.jsonl");
  // No --after: everything already on disk counts as seen, snapshotted here at startup. A send
  // that lands while this process is still booting is therefore waited past rather than
  // returned, which is why wait mode passes --after <agent.handled> explicitly.
  const after = o.after !== undefined && o.after !== true ? Number(o.after) : lastSeq(events);
  const deadline = Date.now() + Number(o.timeout !== undefined && o.timeout !== true ? o.timeout : 480) * 1000;
  // The heartbeat tells the page an agent is listening (see listenerOf). A failed write only
  // costs one beat, so it never stops the wait.
  const listenerFile = path.join(session, "listener.json");
  let beat = 0;
  const tick = () => {
    if (Date.now() - beat >= HEARTBEAT_MS) {
      beat = Date.now();
      try { writeJson(listenerFile, { via: "wait", pid: process.pid, at: new Date().toISOString() }); } catch { /* next beat */ }
    }
    for (const { line, ev } of readEvents(events)) {
      if ((Number(ev.seq) || 0) > after) {
        // delivered: the waiter leaves this Send to the agent this wait prints it to (a later one still wakes the agent)
        try { writeJson(listenerFile, { via: "wait", pid: process.pid, at: new Date().toISOString(), delivered: Number(ev.seq) }); } catch { /* the waiter wakes the agent once more */ }
        process.stdout.write(line + "\n");
        process.exit(0);
      }
    }
    if (Date.now() >= deadline) process.exit(3);
    setTimeout(tick, 250);
  };
  tick();
}

function rememberedPort(serverFile) {
  try { const p = Number(JSON.parse(fs.readFileSync(serverFile, "utf8")).port); return Number.isInteger(p) && p > 0 ? p : 0; } catch { return 0; }
}

// ---- url ----
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function cmdUrl(o) {
  const session = mustSession(o);
  const serverFile = path.join(session, "server.json");
  const deadline = Date.now() + Number(o.timeout !== undefined && o.timeout !== true ? o.timeout : 5) * 1000;
  const tick = () => {
    try {
      const info = JSON.parse(fs.readFileSync(serverFile, "utf8"));
      if (info.url && (!info.pid || alive(info.pid))) {
        process.stdout.write(info.url + "\n");
        if (o.all && info.lanUrl) process.stdout.write(info.lanUrl + "\n");
        process.exit(0);
      }
    } catch { /* not there yet */ }
    if (Date.now() >= deadline) die(`no running server for ${session}`, 1);
    setTimeout(tick, 100);
  };
  tick();
}

// ---- patch (the agent's only way to write state.json) ----
// The agent sends only what changed, so the whole state never passes through its context.
//   null deletes a key, at any level
//   agent, visual: merge one level (visual.thread and visual.queued append)
//   questions: keyed by id. A known id merges one level (its thread appends). An unknown id
//     with a title is a new question, appended with defaults; without a title it is an error.
//   terms: keyed by term; a known term is replaced whole, a new one appended
//   any other key: replaced whole
// Before the merge, the server stamps the times the agent leaves out (see stampTimes).
class PatchError extends Error {}
const bad = (msg) => { throw new PatchError(msg); };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();
const fieldsOf = (p, where) => {
  if (Object.hasOwn(p, "__proto__")) bad(`"__proto__" in ${where} is not a state.json field`);
  return Object.entries(p);
};
// A value written whole carries no null-valued keys: null means "delete" everywhere.
const clean = (v) => (Array.isArray(v) ? v.map(clean)
  : isObj(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, clean(x)])) : v);
const newQuestionDefaults = () => ({ status: "open", deps: [], options: [], thread: [], durable: false, updated: false });
const THREAD = ["thread"];
const VISUAL_APPENDS = ["thread", "queued"];

// Agents do not reliably know the current time, so the server stamps every time the patch
// leaves out (or gives as null); an explicit time in the patch always wins:
//   agent.since          when the patch gives agent.status
//   <q>.explore.at       when the patch gives a question's explore
//   visual.at            when the patch changes visual.version
//   visual.drawing.since when the patch gives visual.drawing
//   finished.at          when the patch gives finished
//   at on each appended message in a question's thread or visual.thread
// Returns a stamped copy of the patch; shapes it does not recognise are left for the merge
// and validation to reject.
function stampTimes(p, state, now) {
  const fill = (o, k) => (isObj(o) && o[k] == null ? { ...o, [k]: now } : o);
  const messages = (list) => (Array.isArray(list) ? list.map((m) => fill(m, "at")) : list);
  const out = { ...p };
  if (isObj(out.agent) && out.agent.status != null) out.agent = fill(out.agent, "since");
  if (isObj(out.finished)) out.finished = fill(out.finished, "at");
  if (Array.isArray(out.questions)) {
    out.questions = out.questions.map((q) => {
      if (!isObj(q)) return q;
      const s = { ...q };
      if (isObj(s.explore)) s.explore = fill(s.explore, "at");
      if ("thread" in s) s.thread = messages(s.thread);
      return s;
    });
  }
  if (isObj(out.visual)) {
    let v = { ...out.visual };
    const current = isObj(state) && isObj(state.visual) ? state.visual.version : undefined;
    if (v.version != null && v.version !== current) v = fill(v, "at");
    if (isObj(v.drawing)) v.drawing = fill(v.drawing, "since");
    if ("thread" in v) v.thread = messages(v.thread);
    out.visual = v;
  }
  return out;
}

function appendTo(current, added, where) {
  if (!Array.isArray(added)) bad(`${where} in a patch must be an array of the new entries to append`);
  if (current !== undefined && !Array.isArray(current)) bad(`${where} in state.json is not an array`);
  return [...(current || []), ...added.map(clean)];
}
// One level: each key given replaces that key (null deletes it); keys in `appends` append.
function mergeOne(current, p, where, appends = []) {
  if (!isObj(p)) bad(`${where} in a patch must be an object`);
  const out = isObj(current) ? { ...current } : {};
  for (const [k, v] of fieldsOf(p, where)) {
    if (v === null) delete out[k];
    else if (appends.includes(k)) out[k] = appendTo(out[k], v, `${where}.${k}`);
    else out[k] = clean(v);
  }
  return out;
}
function patchQuestions(current, list) {
  if (!Array.isArray(list)) bad("questions in a patch must be an array of entries, each with an id");
  if (!Array.isArray(current)) bad("questions in state.json is not an array");
  const qs = current.slice();
  for (const p of list) {
    if (!isObj(p) || typeof p.id !== "string" || !p.id) bad("every question entry in a patch needs a string id");
    const i = qs.findIndex((q) => isObj(q) && q.id === p.id);
    if (i >= 0) { qs[i] = mergeOne(qs[i], p, p.id, THREAD); continue; }
    if (p.title == null) {
      const ids = qs.map((q) => q && q.id).join(", ") || "none yet";
      bad(`no question ${JSON.stringify(p.id)} in state.json (ids: ${ids}); a new question needs round, title, and rec`);
    }
    const missing = ["round", "rec"].filter((k) => p[k] == null);
    if (missing.length) bad(`new question ${p.id} needs ${missing.join(" and ")}`);
    const q = mergeOne({}, p, p.id, THREAD);
    for (const [k, d] of Object.entries(newQuestionDefaults())) if (!(k in q)) q[k] = d;
    qs.push(q);
  }
  return qs;
}
function patchTerms(current, list) {
  if (!Array.isArray(list)) bad("terms in a patch must be an array of entries, each with a term");
  if (current != null && !Array.isArray(current)) bad("terms in state.json is not an array");
  const ts = (current || []).slice();
  for (const t of list) {
    if (!isObj(t) || typeof t.term !== "string" || !t.term) bad("every term entry in a patch needs a string term");
    const i = ts.findIndex((x) => isObj(x) && x.term === t.term);
    if (i >= 0) ts[i] = clean(t); else ts.push(clean(t));
  }
  return ts;
}
function applyPatch(state, p, now) {
  if (!isObj(p)) bad("the patch must be a JSON object shaped like state.json");
  const out = { ...state };
  for (const [k, v] of fieldsOf(stampTimes(p, state, now), "the patch")) {
    if (v === null) delete out[k];
    else if (k === "agent") out.agent = mergeOne(out.agent, v, "agent");
    else if (k === "visual") out.visual = mergeOne(out.visual, v, "visual", VISUAL_APPENDS);
    else if (k === "questions") out.questions = patchQuestions(out.questions, v);
    else if (k === "terms") out.terms = patchTerms(out.terms, v);
    else out[k] = clean(v);
  }
  return out;
}

// The shape the page and SKILL.md rely on (the schema at the end of SKILL.md). Every field the
// page reads is checked for the type the render uses it as: a list it maps is an array, and text
// it shows is a string. Text goes through String() on the page, which throws on an object whose
// own toString is not a function, so "any value" is not safe there. Optional fields stay optional.
const STATUSES = ["open", "answered", "deferred", "reopened"];
const ANSWER_KINDS = ["accept", "option", "text"];
// Importance levels and option ratings. A grill without `axes` uses these four; a question
// without `level` and an option without `ratings` render as before (no pill, no chips).
const LEVELS = ["skim", "check", "careful", "yours"];
const RATINGS = ["good", "mixed", "poor", "na"];
const DEFAULT_AXES = [{ key: "ux", name: "User experience" }, { key: "correct", name: "Technical correctness" }, { key: "risk", name: "Risk" }, { key: "cost", name: "Cost" }];
function validateState(s) {
  const need = (ok, msg) => { if (!ok) bad(msg); };
  const str = (v) => typeof v === "string";
  const strs = (v) => Array.isArray(v) && v.every(str);
  const bool = (v) => typeof v === "boolean";
  const count = (v) => Number.isInteger(v) && v >= 0;
  const check = (o, k, ok, msg) => { if (k in o) need(ok(o[k]), msg); };
  const texts = (o, keys, where) => { for (const k of keys) check(o, k, str, `${where}.${k} must be a string`); };
  const messages = (list, where) => {
    need(Array.isArray(list), `${where} must be an array`);
    list.forEach((m, i) => need(isObj(m) && (m.who === "user" || m.who === "agent") && str(m.text) && (m.at === undefined || str(m.at)),
      `${where}[${i}] must be {"who":"user"|"agent","text":"…","at":"ISO"}`));
  };
  for (const k of ["topic", "intent", "doc", "project", "created", "note"]) check(s, k, str, `${k} must be a string`);
  if ("finished" in s) {
    need(isObj(s.finished), 'finished must be an object ({"doc","visual","at"})');
    texts(s.finished, ["doc", "visual", "at"], "finished");
  }
  if ("agent" in s) {
    need(isObj(s.agent), "agent must be an object");
    check(s.agent, "status", (v) => v === "waiting" || v === "working", 'agent.status must be "waiting" or "working"');
    check(s.agent, "since", str, "agent.since must be an ISO time string");
    check(s.agent, "handled", count, "agent.handled must be a whole number (the seq of the last handled send)");
  }
  if ("terms" in s) {
    need(Array.isArray(s.terms), "terms must be an array");
    s.terms.forEach((t, i) => {
      need(isObj(t) && str(t.term), `terms[${i}] needs a string term`);
      const w = `term ${JSON.stringify(t.term)}`;
      check(t, "def", str, `${w}: def must be a string`);
      check(t, "avoid", strs, `${w}: avoid must be an array of strings`);
    });
  }
  let axisKeys = DEFAULT_AXES.map((a) => a.key);
  if ("axes" in s) {
    need(Array.isArray(s.axes) && s.axes.length > 0, 'axes must be a non-empty array of {"key","name"}; leave it out (patch null) for the default four');
    const seen = new Set();
    s.axes.forEach((a, i) => {
      need(isObj(a) && str(a.key) && a.key.trim() !== "" && str(a.name) && a.name.trim() !== "", `axes[${i}] must be {"key","name"} with a non-empty string key and name`);
      need(!seen.has(a.key), `axis key ${a.key} appears twice in axes`); seen.add(a.key);
    });
    axisKeys = s.axes.map((a) => a.key);
  }
  need(Array.isArray(s.questions), "questions must be an array");
  const ids = new Set();
  s.questions.forEach((q, i) => {
    need(isObj(q) && str(q.id) && q.id !== "", `questions[${i}] needs a string id`);
    const w = q.id;
    need(!ids.has(w), `question id ${w} appears twice`); ids.add(w);
    need(Number.isFinite(q.round), `${w}.round must be a number`);
    need(str(q.title), `${w}.title must be a string`);
    need(STATUSES.includes(q.status), `${w}.status must be one of ${STATUSES.join("|")}`);
    need(isObj(q.rec), `${w}.rec must be an object ({"option","why"}, {"options","why"} or {"text","why"})`);
    texts(q.rec, ["option", "text", "why"], `${w}.rec`);
    check(q.rec, "options", strs, `${w}.rec.options must be an array of option letters`);
    check(q, "multi", bool, `${w}.multi must be true or false`);
    check(q, "body", str, `${w}.body must be a string`);
    check(q, "deps", strs, `${w}.deps must be an array of question ids`);
    check(q, "options", (v) => Array.isArray(v) && v.every((x) => isObj(x) && str(x.k) && (!("text" in x) || str(x.text))),
      `${w}.options must be an array of {"k","text"} with string k and text`);
    check(q, "level", (v) => LEVELS.includes(v), `${w}.level must be one of ${LEVELS.join("|")}`);
    check(q, "levelReason", str, `${w}.levelReason must be a string`);
    if ("level" in q) need(str(q.levelReason) && q.levelReason.trim() !== "", `${w}.levelReason is required with a level: a short line saying what drove it ("high stakes, close call")`);
    (q.options || []).forEach((o, i) => {
      if (!("ratings" in o)) return;
      const where = `${w}.options[${i}].ratings`;
      // Your call means the axes do not separate the options, so ratings there would be noise.
      need(q.level !== "yours", `${w} is a Your-call question (level "yours"), so its options carry no ratings: drop ${where}`);
      need(isObj(o.ratings), `${where} must be an object from axis key to ${RATINGS.join("|")}`);
      for (const [k, v] of Object.entries(o.ratings)) {
        need(axisKeys.includes(k), `${where}: ${k} is not an axis of this grill (axes: ${axisKeys.join(", ")})`);
        need(RATINGS.includes(v), `${where}.${k} must be one of ${RATINGS.join("|")}`);
      }
    });
    if ("answer" in q) {
      need(isObj(q.answer) && ANSWER_KINDS.includes(q.answer.kind), `${w}.answer.kind must be one of ${ANSWER_KINDS.join("|")}`);
      texts(q.answer, ["option", "text"], `${w}.answer`);
      check(q.answer, "options", strs, `${w}.answer.options must be an array of option letters`);
    }
    if ("explore" in q) {
      const e = q.explore;
      need(isObj(e) && Array.isArray(e.rows), `${w}.explore must be {"at","rows":[…]}`);
      check(e, "at", str, `${w}.explore.at must be an ISO time string`);
      e.rows.forEach((r, i) => {
        const where = `${w}.explore.rows[${i}]`;
        need(isObj(r), `${where} must be {"option","pros":[…],"cons":[…]}`);
        check(r, "option", str, `${where}.option must be a string`);
        for (const k of ["pros", "cons"]) check(r, k, strs, `${where}.${k} must be an array of strings`);
      });
    }
    for (const k of ["durable", "updated"]) check(q, k, bool, `${w}.${k} must be true or false`);
    if ("thread" in q) messages(q.thread, `${w}.thread`);
  });
  if ("review" in s) {
    need(isObj(s.review), 'review must be an object ({"title","note","at"}); the page body is <session>/review/index.html');
    texts(s.review, ["title", "note", "at"], "review");
  }
  if ("today" in s) {
    need(isObj(s.today), 'today must be an object ({"kind","note","at"}); the page shows <session>/today.html');
    check(s.today, "kind", (x) => x === "screens" || x === "graph", 'today.kind must be "screens" or "graph"');
    texts(s.today, ["note", "at"], "today");
  }
  if ("visual" in s) {
    const v = s.visual;
    need(isObj(v), "visual must be an object");
    check(v, "kind", (x) => x === "prototype" || x === "diagram", 'visual.kind must be "prototype" or "diagram"');
    check(v, "version", count, "visual.version must be a whole number");
    need("kind" in v && "version" in v, "visual needs kind and version; the first Visualize draw creates it (version 0)");
    check(v, "stale", bool, "visual.stale must be true or false");
    texts(v, ["note", "at"], "visual");
    check(v, "drawing", (x) => isObj(x) && (!("since" in x) || str(x.since)), 'visual.drawing must be {"since":"ISO","seq":N}');
    check(v, "queued", strs, "visual.queued must be an array of strings");
    if ("thread" in v) messages(v.thread, "visual.thread");
  }
}

function validateAxesChange(previous, next) {
  const hasRatings = (s) => Array.isArray(s.questions) && s.questions.some((q) => Array.isArray(q?.options)
    && q.options.some((o) => isObj(o?.ratings) && Object.keys(o.ratings).length > 0));
  if (!hasRatings(previous) || !hasRatings(next)) return;
  const axes = (s) => JSON.stringify((s.axes ?? DEFAULT_AXES).map(({ key, name }) => [key, name]));
  if (axes(previous) !== axes(next)) bad("axes cannot change while ratings remain; choose axes before rating options");
}

function cmdPatch(o) {
  const session = mustSession(o);
  const file = path.join(session, "state.json");
  let text;
  if (o.file !== undefined) {
    if (o.file === true) die("--file needs a path");
    try { text = fs.readFileSync(path.resolve(o.file), "utf8"); } catch (e) { die(`cannot read the patch file ${o.file}: ${e.code || oneLine(e.message)}`); }
  } else {
    // tty.isatty, not process.stdin.isTTY: touching process.stdin creates a stream that makes fd 0
    // non-blocking, and the read below would then fail with EAGAIN if the patch has not arrived yet.
    if (tty.isatty(0)) die("no patch: pipe a JSON patch on stdin or pass --file <path>");
    try { text = fs.readFileSync(0, "utf8"); } catch (e) { die(`cannot read the patch from stdin: ${e.code || oneLine(e.message)}`); }
  }
  if (!text.trim()) die("empty patch: send a JSON object shaped like state.json");
  let p;
  try { p = JSON.parse(text); } catch (e) { die(`the patch is not valid JSON (state.json unchanged): ${oneLine(e.message)}`); }
  if (!fs.existsSync(file)) die(`no state.json in ${session}; \`new\` creates it`);
  let state;
  try { state = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { die(`state.json in ${session} is not valid JSON, so it was not patched: ${oneLine(e.message)}`); }
  let next;
  try { next = applyPatch(state, p, new Date().toISOString()); validateState(next); validateAxesChange(state, next); } catch (e) {
    // Every failure owes the caller one line, never a stack trace: an error the merge never
    // expected (a patch nested deep enough to overflow clean, say) reports the same way.
    die(e instanceof PatchError ? `patch rejected (state.json unchanged): ${oneLine(e.message)}`
      : `could not apply the patch (state.json unchanged): ${oneLine(e.message)}`);
  }
  let bytes;
  try { bytes = writeJson(file, next); } catch (e) { die(`could not write state.json: ${e.code || oneLine(e.message)}`, 1); }
  // One short line, never the state itself: keeping the state out of the agent's context is the point.
  const qs = next.questions;
  print({ ok: true, questions: qs.length, open: qs.filter(isOpen).length, handled: Number(next.agent && next.agent.handled) || 0, bytes });
}

const o = parseArgs(process.argv.slice(2));
const cmds = { new: cmdNew, serve: cmdServe, sessions: cmdSessions, pending: cmdPending, wait: cmdWait, url: cmdUrl, patch: cmdPatch, forward: cmdForward, waiter: cmdWaiter };
// own keys only: `toString` and friends are inherited, not subcommands
// serve --detach is async; an unexpected failure still owes the caller one line, not a stack trace.
Promise.resolve((Object.hasOwn(cmds, o._[0] ?? "") ? cmds[o._[0]]
  : () => die("usage: server.mjs new|serve|sessions|pending|wait|url|patch [--session DIR] ..."))(o))
  .catch((e) => die(oneLine(e && e.message ? e.message : e), 1));
