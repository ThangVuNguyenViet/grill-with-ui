// The question card stays beside the picture (owner, 6 Dec 2026): a round with a visual and a Today view shows the card with
// every option, the Recommended mark and its why, and each "Pick this if", next to the picture, never replaced by it.
// Needs a Chromium through Playwright: PLAYWRIGHT_PKG (an index.mjs exporting chromium) or playwright-core / @playwright/test
// resolvable from here; PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH picks the browser. Skips with a note when neither is installed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "server.mjs");

async function chromium() {
  for (const name of [process.env.PLAYWRIGHT_PKG, "playwright-core", "@playwright/test"].filter(Boolean)) {
    try { const m = await import(name); if (m.chromium) return m.chromium; } catch {}
  }
  return null;
}

function serve(session, env) {
  const child = spawn(process.execPath, [SERVER, "serve", "--session", session], { env, stdio: ["ignore", "pipe", "inherit"] });
  const ready = new Promise((res) => { let buf = ""; child.stdout.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) res(JSON.parse(buf.slice(0, i))); }); });
  return { child, ready };
}

const pw = await chromium();

test("a round with a visual keeps the card, its options and the recommendation beside the picture", { skip: pw ? false : "no Playwright here" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "grill-side-home-"));
  const env = { ...process.env, GRILL_HOME: home };
  const { session } = JSON.parse(execFileSync(process.execPath, [SERVER, "new", "--topic", "Count-in", "--doc", "docs/d.md"],
    { encoding: "utf8", env, cwd: mkdtempSync(join(tmpdir(), "grill-side-proj-")) }));
  const state = JSON.parse(readFileSync(join(session, "state.json"), "utf8"));
  const now = new Date().toISOString();
  writeFileSync(join(session, "visual.html"), "<!doctype html><body style='background:#123'><h1 id='v'>Prototype v1</h1></body>");
  writeFileSync(join(session, "today.html"), "<!doctype html><h1 id='t'>Today</h1>");
  writeFileSync(join(session, "state.json"), JSON.stringify({
    ...state,
    agent: { status: "waiting", since: now, handled: 0 },
    today: { kind: "screens", at: now, note: "the player today" },
    visual: { kind: "prototype", version: 1, at: now, note: "v1", thread: [] },
    questions: [{ id: "q1", round: 1, deps: [], title: "How long is the count-in?", body: "At 60 bpm one bar is 4 s. Rests on [the survey](https://example.com/r).",
      options: [{ k: "A", text: "One bar", pickIf: "never" }, { k: "B", text: "Two bars", pickIf: "slow pieces matter most" }],
      rec: { option: "A", why: "One bar is enough at most tempos." }, status: "open", durable: false, updated: false, thread: [] }],
  }));
  const srv = serve(session, env);
  const { url } = await srv.ready;
  const browser = await pw.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  try {
    for (const width of [1440, 1024]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.goto(url);
      await page.locator(".card").waitFor();
      await page.waitForFunction(() => document.body.classList.contains("side") && document.body.classList.contains("pic-visual"));
      const seen = async (sel) => page.locator(sel).first().isVisible();
      assert.ok(await seen(".card"), `${width}: card visible`);
      assert.equal(await page.locator(".opt").count(), 2);
      for (const sel of [".opt.rec .tag", ".why", ".pick-if", "#visual-frame", "nav .item"]) assert.ok(await seen(sel), `${width}: ${sel} visible`);
      assert.equal((await page.locator(".opt.rec .tag").textContent()).trim(), "Recommended");
      assert.match(await page.locator(".card").textContent(), /Rests on the survey/);
      const card = await page.locator(".card").boundingBox(); const pic = await page.locator("#visual").boundingBox();
      assert.ok(card.x + card.width <= pic.x + 1, `${width}: the card sits left of the picture, not under it`);
      await page.frameLocator("#visual-frame").locator("#v").waitFor();
      // Today is one click away and still keeps the card
      await page.locator("#today-btn").click();
      await page.waitForFunction(() => document.body.classList.contains("pic-today"));
      await page.frameLocator("#today-frame").locator("#t").waitFor();
      assert.ok(await seen(".card") && await seen(".opt.rec .tag") && await seen("#today-frame"), `${width}: Today beside the card`);
      await page.close();
    }
  } finally {
    await browser.close();
    srv.child.kill();
  }
});
