// The first visual without a tap (owner, 8 Dec 2026) and the no-subagent default, against a real `serve`.
// PLAYWRIGHT_PKG=/path/to/@playwright/test/index.mjs node test/auto-visual.e2e.mjs
// Optional GRILL_EVIDENCE_DIR saves a screenshot of the page on first open and after the visual lands.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_PKG || "@playwright/test");
const server = join(dirname(fileURLToPath(import.meta.url)), "..", "server.mjs");
const scratch = mkdtempSync(join(tmpdir(), "grill-auto-visual-"));
const env = { ...process.env, GRILL_HOME: join(scratch, "home"), ORCA_CLI_COMMAND: "false" }; // an unheard Send is forwarded: never to the real Orca
delete env.ORCA_TERMINAL_HANDLE;
const evidence = process.env.GRILL_EVIDENCE_DIR;
if (evidence) mkdirSync(evidence, { recursive: true });
const cli = (args, input) => execFileSync(process.execPath, [server, ...args], { env, cwd: scratch, encoding: "utf8", input });
const question = { id: "q1", round: 1, title: "Where does the panel go", body: "Pick a side.", options: [{ k: "A", text: "Left" }, { k: "B", text: "Right" }], rec: { option: "B", why: "Reads first." }, status: "open" };
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const children = [];

async function grill(topic, state) {
  const { session } = JSON.parse(cli(["new", "--topic", topic]));
  const patch = (value) => cli(["patch", "--session", session], JSON.stringify(value));
  patch(state);
  const child = spawn(process.execPath, [server, "serve", "--session", session], { env, stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  const ready = await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("Server did not become ready")), 5000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const line = output.split("\n").find((s) => s.includes('"type":"ready"'));
      if (line) { clearTimeout(timeout); resolve(JSON.parse(line)); }
    });
  });
  const sends = () => (existsSync(join(session, "events.jsonl")) ? readFileSync(join(session, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : []);
  return { session, patch, sends, url: ready.url };
}

try {
  // 1. The agent is still writing round 1 (working): nothing is asked yet.
  const g = await grill("Panel placement", { agent: { status: "working" }, questions: [question] });
  await page.goto(g.url);
  await page.locator(".opt.rec").waitFor();
  await page.waitForTimeout(2000);
  assert.deepEqual(g.sends(), [], "no request while the agent is busy");
  assert.equal(await page.locator("#use-subagent").isChecked(), false, "Use subagent is off by default");

  // 2. Round 1 is out and the agent waits: the page asks for the first visual by itself, no click.
  g.patch({ agent: { status: "waiting", handled: 0 } });
  await page.waitForFunction(() => document.querySelector("#visualize")?.textContent.includes("Visualizing"));
  assert.deepEqual(g.sends().map((e) => e.actions), [[{ type: "visualize", subagent: false }]], "one visualize request, drawn by the main agent");
  assert.equal(await page.locator("body.visualize").count(), 0, "the owner stays on the questions while it is drawn");
  if (evidence) await page.screenshot({ path: join(evidence, "first-open.png") });

  // 3. A reload does not ask again: once per grill.
  await page.reload();
  await page.locator(".opt.rec").waitFor();
  await page.waitForTimeout(1500);
  assert.equal(g.sends().length, 1, "a reload does not ask twice");

  // 4. The agent draws inline and publishes v1: it shows beside the questions without a click.
  const seq = g.sends()[0].seq;
  g.patch({ agent: { status: "working" }, visual: { kind: "prototype", version: 0, thread: [], stale: false, drawing: { seq } } });
  writeFileSync(join(g.session, "visual.html"), "<!doctype html><title>v1</title><h1>Panel on the right</h1>");
  g.patch({ agent: { status: "waiting", handled: seq }, visual: { version: 1, drawing: null, note: "v1: first cut" } });
  await page.waitForFunction(() => document.body.classList.contains("pic-visual") && (document.querySelector("#visual-frame")?.getAttribute("src") || "").includes("v=1"));
  assert.equal(await page.frameLocator("#visual-frame").locator("h1").textContent(), "Panel on the right");
  assert.equal(await page.locator("#visualize").textContent(), "Visual · v1", "Visualize stays, now as the visual's button");
  assert.equal(await page.locator("#regen").count(), 1, "Regenerate stays for redrawing");
  assert.equal(g.sends().length, 1);
  if (evidence) await page.screenshot({ path: join(evidence, "visual-landed.png") });

  // 5. A grill whose agent already started a draw, and one with no questions yet, ask for nothing.
  const started = await grill("Agent drew first", { agent: { status: "waiting", handled: 0 }, questions: [question], visual: { kind: "diagram", version: 0, thread: [], stale: false, drawing: { seq: 0 } } });
  await page.goto(started.url);
  await page.locator(".opt.rec").waitFor();
  await page.waitForTimeout(1500);
  assert.deepEqual(started.sends(), [], "an agent's own draw is not requested again");
  const empty = await grill("No questions yet", { agent: { status: "waiting", handled: 0 } });
  await page.goto(empty.url);
  await page.waitForTimeout(1500);
  assert.deepEqual(empty.sends(), [], "nothing to draw before round 1");

  assert.deepEqual(errors, []);
  console.log("auto visual e2e: passed (subagent off by default, first visual asked without a click once the agent waits, once per grill, shown beside the questions, none when the agent drew or no questions)");
} finally {
  await browser.close();
  for (const c of children) if (c.exitCode === null) c.kill();
  rmSync(scratch, { recursive: true, force: true });
}
