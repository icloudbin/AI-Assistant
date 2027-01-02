// scripts/e2e-page-privacy.mjs
//
// Real-browser check for S-05 (what the assistant may read from the page you are
// looking at) and S-08 (what is said before voice input and images, which the
// privacy filter cannot cover).
//
// S-05 is the "Read current page" checkbox in the panel's top bar: checked by
// default, and it decides whether the page goes with ordinary questions AND
// quick actions. When unchecked, quick actions use only the question box and
// user-attached files/images. There are no site lists or per-send confirmations.
//
//   node scripts/e2e-page-privacy.mjs [extension-folder]
//   ONLY='quick actions' node scripts/e2e-page-privacy.mjs     (just the matching tests)
//
// Needs Playwright with Chromium and openssl (neither is a dependency of the
// extension itself).
//
// How it works: a local HTTPS server impersonates api.deepseek.com and RECORDS the
// raw request, so every "was the page sent?" question is answered by looking for a
// marker word of that page in what the provider actually received - not by what the
// panel says it did. A second local server plays the website (every
// *.test-site.example name is mapped to it); the panel is opened as a tab next to
// the website's tab and the website's tab is brought to the front, which is what a
// side panel sees: "the page the user is looking at".
//
// A third local server impersonates api.groq.com and refuses more image parts
// than its Qwen model takes in one request (the real endpoint's rule), so the
// panel's own image accounting is checked against a provider that enforces it.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const extDir = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-assistant-e2e-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

// ---- fake provider -----------------------------------------------------------
execFileSync("openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
  "-keyout", path.join(tmp, "key.pem"), "-out", path.join(tmp, "cert.pem"),
  "-subj", "/CN=api.deepseek.com", "-addext", "subjectAltName=DNS:api.deepseek.com",
], { stdio: "ignore" });

const provider = { requests: [] };
const providerServer = https.createServer(
  { key: fs.readFileSync(path.join(tmp, "key.pem")), cert: fs.readFileSync(path.join(tmp, "cert.pem")) },
  (req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      provider.requests.push(raw);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "default answer" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  },
);
await new Promise((r) => providerServer.listen(0, "127.0.0.1", r));
const apiPort = providerServer.address().port;
// Did the provider receive this marker in its most recent request?
const carries = (marker) => provider.requests.at(-1)?.includes(marker) === true;
// Was the marker attached to the QUESTION that request asks (its last user message)?
// Earlier turns are conversation history: a Translate reply legitimately holds the
// page's text and goes back to the provider with the next question, which says
// nothing about whether the page was attached to that next question.
const questionCarries = (marker, raw = provider.requests.at(-1)) => {
  let messages = [];
  try { messages = JSON.parse(raw || "{}").messages || []; } catch { /* not JSON: no question found */ }
  const last = [...messages].reverse().find((m) => m.role === "user");
  return JSON.stringify(last?.content ?? "").includes(marker);
};

// ---- fake Tavily (the Fact Check search service) -----------------------------
execFileSync("openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
  "-keyout", path.join(tmp, "tavily-key.pem"), "-out", path.join(tmp, "tavily-cert.pem"),
  "-subj", "/CN=api.tavily.com", "-addext", "subjectAltName=DNS:api.tavily.com",
], { stdio: "ignore" });

const tavily = { queries: [] };
const tavilyServer = https.createServer(
  { key: fs.readFileSync(path.join(tmp, "tavily-key.pem")), cert: fs.readFileSync(path.join(tmp, "tavily-cert.pem")) },
  (req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let query = "";
      try { query = String(JSON.parse(raw).query || ""); } catch { /* not JSON: recorded empty */ }
      tavily.queries.push(query);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        results: [{
          title: "Independent coverage",
          url: "https://evidence.example/story",
          content: "EVIDENCEMARK Independent reporting confirms the claim in detail.",
          published_date: "2026-11-13",
          score: 0.98,
        }],
      }));
    });
  },
);
await new Promise((r) => tavilyServer.listen(0, "127.0.0.1", r));
const tavilyPort = tavilyServer.address().port;

// ---- fake Groq (a model with a per-request image limit) ----------------------
// The real endpoint's rule for qwen/qwen3.8-27b, observed live 2027-01-02: at
// most 3 image parts in the WHOLE request (3 -> HTTP 200; 4, 5, and 2 + 2
// spread over two messages -> HTTP 400 with this message).
//
// `tier`: "none" enforces that count only. "free" adds the free tier's input
// admission, measured the same day: 7,000 input tokens a minute (ITPM) and a
// flat ~2,050 of them for every image, whatever its size - so three image
// parts next to a page of text are HTTP 413 although the model takes three
// images. A request's text is estimated at four characters per token.
const GROQ_IMAGE_LIMIT = 3;
const GROQ_IMAGE_TOKENS = 2050;
const GROQ_FREE_ITPM = 7000;
execFileSync("openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
  "-keyout", path.join(tmp, "groq-key.pem"), "-out", path.join(tmp, "groq-cert.pem"),
  "-subj", "/CN=api.groq.com", "-addext", "subjectAltName=DNS:api.groq.com",
], { stdio: "ignore" });

const groq = { requests: [], tier: "none" };
const groqServer = https.createServer(
  { key: fs.readFileSync(path.join(tmp, "groq-key.pem")), cert: fs.readFileSync(path.join(tmp, "groq-cert.pem")) },
  (req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      groq.requests.push(raw);
      const parts = imageParts(raw).length;
      if (parts > GROQ_IMAGE_LIMIT) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Too many images provided.  This model supports up to 3 images", type: "invalid_request_error" } }));
        return;
      }
      const estimated = textTokens(raw) + GROQ_IMAGE_TOKENS * parts;
      if (groq.tier === "free" && estimated > GROQ_FREE_ITPM) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Request too large for model \`qwen/qwen3.8-27b\` in organization \`org_test\` service tier \`on_demand\` on input tokens per minute (ITPM): Limit 7000, Requested ${estimated}, please reduce your message size and try again.`, type: "invalid_request_error" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "default answer" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  },
);
await new Promise((r) => groqServer.listen(0, "127.0.0.1", r));
const groqPort = groqServer.address().port;
// The data URLs of the image parts of a chat request, over all its messages.
const imageParts = (raw) => {
  let messages = [];
  try { messages = JSON.parse(raw || "{}").messages || []; } catch { /* not a chat request */ }
  return messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((part) => part?.type === "image_url").map((part) => part.image_url?.url || "");
};
// A chat request's text, as the free tier's admission estimates it (see
// GROQ_FREE_ITPM).
const textTokens = (raw) => {
  let messages = [];
  try { messages = JSON.parse(raw || "{}").messages || []; } catch { /* not a chat request */ }
  const chars = messages.reduce((total, m) => total + (typeof m.content === "string"
    ? m.content.length
    : (m.content || []).reduce((n, part) => n + (part?.text?.length || 0), 0)), 0);
  return Math.ceil(chars / 4);
};

// ---- fake website ------------------------------------------------------------
const HOSTS = {
  plain: "plain.test-site.example", // an ordinary site
  comments: "comments.test-site.example", // comments named only by data-testid (no "comment" id/class)
  shadow: "shadow.test-site.example", // the whole article renders inside OPEN shadow roots
  closedShadow: "closed-shadow.test-site.example", // a CLOSED shadow root plus ordinary light-DOM text
  gallery: "gallery.test-site.example", // more usable images than a 3-image model may take
};
const PAGE_MARKER = "PLAINMARK";
const sentence = (marker) => `${marker} is the text of this test page, written as several complete sentences so that the page extractor treats it as readable article content.`;
const articleHtml = (marker) => `<!doctype html><html><head><meta charset="utf-8"><title>${marker} Title</title></head><body><main><h1>${marker} Heading</h1>${`<p>${sentence(marker)}</p>`.repeat(6)}<p><img src="/bigblue.png" width="200" height="200" alt="blue test image"></p><form><label for="account-reference">FORM_LABEL_MARK Account reference</label><input id="account-reference" name="account-reference" value="FORMVALUE_MARK"><label for="details">FORM_DETAILS_LABEL Details</label><textarea id="details">FORMTEXTAREA_MARK</textarea><label for="status">FORM_STATUS_LABEL Status</label><select id="status"><option>Draft</option><option selected>FORMSELECT_MARK Submitted</option></select><input type="password" aria-label="Password" value="PASSWORD_SHOULD_NOT_LEAK"><input type="hidden" value="HIDDEN_SHOULD_NOT_LEAK"></form></main></body></html>`;

// Pages with usable images for the page visuals: each image is larger than the
// extractor's 120 px minimum and none is named like noise (logo, banner, ...),
// so all are candidates. Five images ("Gallery") or exactly two ("Pair").
const GALLERY_MARKER = "GALLERYMARK";
const galleryHtml = (count, title) => `<!doctype html><html><head><meta charset="utf-8"><title>${GALLERY_MARKER} ${title}</title></head><body><main><h1>${GALLERY_MARKER} Heading</h1>${`<p>${sentence(GALLERY_MARKER)}</p>`.repeat(6)}${GALLERY_PNG.slice(0, count).map((_, i) => `<p><img src="/gallery-${i + 1}.png" width="200" height="200" alt="gallery image ${i + 1}"></p>`).join("")}</main></body></html>`;

// An X (Twitter) status page look-alike, served at x.com itself (mapped to this
// server in the browser's DNS rules) because the extractor keys on the real
// host. The primary column holds the main post and three replies as
// article[data-testid="tweet"] elements, each SHORT (<200 characters of text),
// so no reader-mode candidate clears its minimum bar - exactly the mechanism
// that made the real page fall through to whole-page extraction and send the
// entire thread (HTTP 413 TPM on groq's free-tier gpt-oss-120b).
const X_POST_HOST = "x.com";
const X_MAIN = "MAINPOSTMARK";
const X_REPLY = (n) => `REPLYMARK${n}`;
const xStatusHtml = () => `<!doctype html><html><head><meta charset="utf-8"><title>${X_MAIN} Post on X</title></head><body>
<div data-testid="primaryColumn">
  <div data-testid="cellInnerDiv"><article data-testid="tweet">
    <div><span>May Tao</span> <span>@maytao</span> <span>2h</span></div>
    <div data-testid="tweetText">Breaking: ${X_MAIN} says Groq has laid off almost the entire Grok Imagine team. The report was announced on 2026-11-13 and 90 percent of the team is affected.</div>
  </article></div>
  ${[1, 2, 3].map((n) => `<div data-testid="cellInnerDiv"><article data-testid="tweet"><div data-testid="tweetText">${X_REPLY(n)} reply ${n} on this thread, not part of the article.</div></article></div>`).join("\n")}
</div>
</body></html>`;

// A page whose comment section is named by data-testid only, and whose article
// body is too short for reader mode on its own - so the whole <body> is the
// winning candidate and the comments ride along unless the fact-check capture
// skips them.
const COMMENT_MARKER = "COMMENTMARK";
const ARTICLE_MARKER = "ARTICLEMARK";
const commentsHtml = () => `<!doctype html><html><head><meta charset="utf-8"><title>Comment Page</title></head><body>
<div data-testid="comments"><p>${COMMENT_MARKER} what a story, first comment here. ${COMMENT_MARKER} second comment, also about the story.</p></div>
<div><p>${ARTICLE_MARKER} the article body of this page, a few complete sentences of real content.</p></div>
</body></html>`;

// A shadow-rendered page (Reddit shreddit, many web-component sites): ALL of
// the article text lives inside OPEN shadow roots, one nested inside the other,
// with a slot whose fallback is NOT used (the assigned light-DOM content is the
// real text). readVisibleText() used to walk childNodes only, so the extraction
// saw ~nothing and the capture failed.
const SHADOW_MARKER = "SHADOWMARK";
const SHADOW_LIGHT_SLOT = "SLOTASSIGNEDMARK";
const SHADOW_OUTER_FALLBACK = "OUTERFALLBACKMARK"; // an unassigned slot: its fallback DOES render
const SHADOW_NESTED_FALLBACK = "NESTEDFALLBACKMARK"; // an assigned slot: its fallback must NOT be read
const shadowHtml = () => `<!doctype html><html><head><meta charset="utf-8"><title>${SHADOW_MARKER} Title</title></head><body>
<shadow-article></shadow-article>
<script>
  class ShadowArticle extends HTMLElement {
    connectedCallback() {
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = \`
        <h1>SHADOWMARK Heading inside the shadow root</h1>
        <p>SHADOWMARK first paragraph of the shadow article, written as several complete sentences so the page extractor treats it as readable article content.</p>
        <p>SHADOWMARK second paragraph, likewise complete sentences with enough length and variety to score as an article.</p>
        <nested-shadow-box>
          <span slot="label">SLOTASSIGNEDMARK the slotted light-DOM label</span>
        </nested-shadow-box>
        <slot name="unused"><p>OUTERFALLBACKMARK fallback content of an UNASSIGNED slot, which really renders.</p></slot>
      \`;
      const nested = root.querySelector("nested-shadow-box");
      const nroot = nested.attachShadow({ mode: "open" });
      nroot.innerHTML = \`
        <p>SHADOWMARK text inside the NESTED shadow root, a complete sentence about the nested component and its contents.</p>
        <slot name="label"><p>NESTEDFALLBACKMARK nested slot fallback (assigned light content exists)</p></slot>
      \`;
    }
  }
  customElements.define("shadow-article", ShadowArticle);
  class NestedShadowBox extends HTMLElement {}
  customElements.define("nested-shadow-box", NestedShadowBox);
</script>
</body></html>`;

// A CLOSED shadow root (unreachable by design) next to ordinary light-DOM text.
const CLOSED_LIGHT_MARKER = "CLOSEDLIGHTMARK";
const closedShadowHtml = () => `<!doctype html><html><head><meta charset="utf-8"><title>Closed Shadow Page</title></head><body>
<main>
  <h1>Closed Shadow Page heading</h1>
  <p>${CLOSED_LIGHT_MARKER} is ordinary light-DOM text, written as several complete sentences so the extractor treats the page as readable content.</p>
  <p>${CLOSED_LIGHT_MARKER} second paragraph, again several complete sentences of ordinary readable text for the extractor.</p>
</main>
<closed-box></closed-box>
<script>
  class ClosedBox extends HTMLElement {
    connectedCallback() {
      const root = this.attachShadow({ mode: "closed" });
      root.innerHTML = "<p>CLOSEDSECRETMARK text of a closed shadow root that no external walk may read.</p>";
    }
  }
  customElements.define("closed-box", ClosedBox);
</script>
</body></html>`;

const webServer = http.createServer((req, res) => {
  const pathname = new URL(req.url, "http://127.0.0.1").pathname;
  if (pathname === "/bigblue.png") {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(BLUE_PNG);
    return;
  }
  const galleryImage = /^\/gallery-([1-5])\.png$/.exec(pathname);
  if (galleryImage) {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(GALLERY_PNG[Number(galleryImage[1]) - 1]);
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  const host = String(req.headers.host || "").split(":")[0];
  res.end(
    host === HOSTS.comments ? commentsHtml()
    : host === X_POST_HOST ? xStatusHtml()
    : host === HOSTS.shadow ? shadowHtml()
    : host === HOSTS.closedShadow ? closedShadowHtml()
    : host === HOSTS.gallery ? (pathname === "/pair" ? galleryHtml(2, "Pair") : galleryHtml(5, "Gallery"))
    : articleHtml(PAGE_MARKER),
  );
});
await new Promise((r) => webServer.listen(0, "127.0.0.1", r));
const webPort = webServer.address().port;

const context = await chromium.launchPersistentContext(path.join(tmp, "profile"), {
  channel: "chromium",
  headless: true,
  args: [
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
    `--host-resolver-rules=MAP api.deepseek.com 127.0.0.1:${apiPort},MAP api.tavily.com 127.0.0.1:${tavilyPort},MAP api.groq.com 127.0.0.1:${groqPort},MAP *.test-site.example 127.0.0.1,MAP x.com 127.0.0.1`,
    "--ignore-certificate-errors",
    "--no-proxy-server",
  ],
});

const results = [];
// ONLY=<regex> runs just the tests whose name matches (handy while changing one rule).
const only = process.env.ONLY ? new RegExp(process.env.ONLY, "i") : null;
async function test(name, fn) {
  if (only && !only.test(name)) return;
  try {
    await fn();
    results.push(true);
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push(false);
    console.log(`FAIL  ${name}\n      ${String(err?.message || err).split("\n").join("\n      ")}`);
  }
}

// The chrome.storage.local key behind the "Read current page" checkbox (storage-keys.js).
const PAGE_READING_KEY = "includeCurrentPageContext";

// A 1x1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

// Solid 200x200 PNGs (chunk length/CRC are BIG-endian per the PNG spec), used
// to tell the page's own image (blue) from a user-dropped image (red).
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function solidPng(w, h, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", require("node:zlib").deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
const BLUE_PNG = solidPng(200, 200, [30, 60, 220]);
const BLUE_SEGMENT = BLUE_PNG.toString("base64").slice(160, 220);
const RED_PNG_B64 = solidPng(200, 200, [220, 30, 30]).toString("base64");

// Five solid 200x200 PNGs in different colours for the gallery page. Solid
// colours compress to nearly the same bytes (only the first row carries the
// colour), so each image is told apart by a slice that occurs in none of the
// others: it shows, from the provider's request, WHICH page images arrived.
const GALLERY_PNG = [[220, 30, 30], [30, 180, 30], [30, 30, 220], [230, 200, 20], [150, 30, 200]].map((rgb) => solidPng(200, 200, rgb));
const GALLERY_B64 = GALLERY_PNG.map((png) => png.toString("base64"));
const GALLERY_SEGMENT = GALLERY_B64.map((b64, i) => {
  const others = GALLERY_B64.filter((_, j) => j !== i);
  for (let at = 40; at + 48 <= b64.length; at++) {
    const slice = b64.slice(at, at + 48);
    if (others.every((other) => !other.includes(slice))) return slice;
  }
  return "";
});
const dropFile = (panel, b64, name) => panel.evaluate(([data, fileName]) => {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], fileName, { type: "image/png" }));
  document.getElementById("chatForm").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
}, [b64, name]);

// A stand-in for the browser's speech recognition: nothing is recorded or sent
// anywhere; the page only counts how often recognition was started.
const SPEECH_STUB = `(() => {
  class FakeRecognition {
    start() { window.__recognitionStarts = (window.__recognitionStarts || 0) + 1; }
    stop() { setTimeout(() => this.onend && this.onend(), 0); }
    abort() { this.stop(); }
  }
  window.SpeechRecognition = FakeRecognition;
  window.webkitSpeechRecognition = FakeRecognition;
  const realQuery = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = (descriptor) => descriptor && descriptor.name === "microphone" ? Promise.resolve({ state: "granted" }) : realQuery(descriptor);
})();`;

try {
  let firstWorker = context.serviceWorkers()[0];
  firstWorker ??= await context.waitForEvent("serviceworker", { timeout: 20000 });
  const extId = new URL(firstWorker.url()).host;
  const pageErrors = [];

  // ---- helpers ---------------------------------------------------------------
  // The service worker can be stopped and restarted by the browser between steps.
  async function inWorker(fn, arg) {
    let w = context.serviceWorkers()[0];
    if (!w) {
      const wake = await context.newPage();
      try {
        await wake.goto(`chrome-extension://${extId}/options/options.html`);
        w = await waitFor(() => context.serviceWorkers()[0], "the service worker");
      } finally {
        await wake.close();
      }
    }
    return w.evaluate(fn, arg);
  }
  const stored = (keys) => inWorker((k) => chrome.storage.local.get(k), keys);

  // Back to a brand-new install: no settings, and no IndexedDB recovery copy that
  // would put the page-reading choice back.
  async function reset(values = {}) {
    await inWorker(async (v) => {
      await chrome.storage.local.clear();
      await new Promise((resolve) => {
        const req = indexedDB.deleteDatabase("ai-assistant-settings");
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      });
      await chrome.storage.local.set(v);
    }, { apiKey: "test-key", piiFilterEnabled: false, ...values });
  }

  async function openPanel({ speech = false } = {}) {
    const page = await context.newPage();
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    if (speech) await page.addInitScript(SPEECH_STUB);
    await page.goto(`chrome-extension://${extId}/sidepanel/sidepanel.html`);
    await page.waitForSelector("#chatForm");
    await page.waitForFunction(() => !document.getElementById("sendBtn").disabled, null, { timeout: 15000 });
    return page;
  }

  // The website's tab in front, as the user looking at it would have it, and the
  // panel told so: wait until the panel itself sees that site as the active tab.
  async function showSite(panel, sitePage, host) {
    await sitePage.bringToFront();
    await waitFor(async () => {
      const url = await panel.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.url || "");
      return url.includes(host);
    }, `the ${host} tab to be the active tab`);
  }

  // Fresh storage, the website open, the panel next to it, and the website's tab
  // in front (it is "the page the user is looking at").
  async function scenario({ seed = {}, web = null, speech = false }, body) {
    provider.requests = [];
    tavily.queries = [];
    groq.requests = [];
    groq.tier = "none";
    await reset(seed);
    const opened = [];
    const sites = {};
    if (web) {
      const { host, path = "/" } = typeof web === "string" ? { host: web } : web;
      const site = await context.newPage();
      await site.goto(`http://${host}:${webPort}${path}`);
      opened.push(site);
      sites[host] = site;
    }
    const panel = await openPanel({ speech });
    opened.push(panel);
    try {
      if (web) {
        const host = typeof web === "string" ? web : web.host;
        await showSite(panel, sites[host], host);
      }
      return await body({ panel, sites });
    } finally {
      for (const page of opened) await page.close().catch(() => {});
    }
  }

  // Read the page through the extension's own extractor, exactly as a capture
  // would: a message from an extension page to the site tab's content script.
  // The message goes through the panel page - the content script rejects
  // service-worker senders (they carry no extension-page URL), and the panel
  // is the real caller anyway. Content.js is injected on demand - the
  // context-bar preview that ran while the panel opened has already done it
  // (waitBar first).
  async function extractFromSite(panel, host, msg) {
    const tabId = await panel.evaluate(async (pattern) => (await chrome.tabs.query({ url: pattern }))[0]?.id, `http://${host}/*`);
    assert.ok(tabId, `no tab for ${host} was found`);
    let lastError = "";
    const value = await waitFor(async () => {
      const answer = await panel.evaluate((payload) => new Promise((resolve) => {
        try {
          chrome.tabs.sendMessage(payload.tabId, payload.msg, { frameId: 0 }, (v) => resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : v));
        } catch (err) {
          resolve({ ok: false, error: String(err?.message || err) });
        }
      }), { tabId, msg });
      if (answer?.ok) return answer.data;
      lastError = answer?.error || "no answer";
      // The extractor is injected on demand (see sidepanel.js extractOnce):
      // do the same here instead of racing the panel's own first injection.
      await panel.evaluate(async (id) => {
        try { await chrome.scripting.executeScript({ target: { tabId: id }, files: ["content.js"] }); } catch { /* surfaced via lastError */ }
      }, tabId);
      return null;
    }, "the page extractor to answer").catch((err) => { throw new Error(`${err.message} (${lastError})`); });
    return value;
  }

  const sendEnabled = (panel) => panel.evaluate(() => !document.getElementById("sendBtn").disabled);
  const dialogOpen = (panel, id) => panel.evaluate((i) => Boolean(document.getElementById(i)?.open), id);
  const waitDialog = (panel, id) => waitFor(() => dialogOpen(panel, id), `the #${id} dialog`);
  const waitNoDialog = (panel, id) => waitFor(async () => !(await dialogOpen(panel, id)), `the #${id} dialog to close`);
  const focusedId = (panel) => panel.evaluate(() => document.activeElement?.id || "");
  // The "Read current page" checkbox: what the user sees, and what is stored.
  const CHECKBOX = "#includeContextCheckbox";
  const boxChecked = (panel) => panel.isChecked(CHECKBOX);
  const storedChoice = async () => (await stored(PAGE_READING_KEY))[PAGE_READING_KEY];
  const bar = (panel) => panel.evaluate(() => {
    const el = document.getElementById("pageContextBar");
    return el.hidden ? "" : document.getElementById("pageContextTitle").textContent;
  });
  const waitBar = (panel, needle) => waitFor(async () => (await bar(panel)).includes(needle), `the context bar to show ${needle}`);
  const bubbleCount = (panel, cls) => panel.$$eval(`.bubble.${cls}`, (els) => els.length);
  async function answered(panel, n) {
    await waitFor(async () => (await bubbleCount(panel, "assistant")) >= n, `assistant reply #${n}`);
    await waitFor(() => sendEnabled(panel), "the composer to unlock");
  }
  // Counting from what this panel already shows: a re-opened panel restores the
  // earlier conversation, so "reply #1" would be satisfied before anything was sent.
  async function send(panel, text) {
    const before = await bubbleCount(panel, "assistant");
    await panel.fill("#questionInput", text);
    await panel.click("#sendBtn");
    await answered(panel, before + 1);
  }
  async function quickAction(panel, buttonId) {
    const before = await bubbleCount(panel, "assistant");
    await panel.click(buttonId);
    await answered(panel, before + 1);
  }
  // The text of the LAST user message of a provider request, as the model reads it.
  const lastUserText = (raw) => {
    const messages = JSON.parse(raw).messages || [];
    const last = [...messages].reverse().find((m) => m.role === "user");
    const content = last?.content;
    return typeof content === "string" ? content : (content || []).map((part) => part.text || "").join("");
  };
  const attachTextFile = async (panel, name, text) => {
    await panel.setInputFiles("#fileInput", { name, mimeType: "text/plain", buffer: Buffer.from(text) });
    await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((v) => /ready/i.test(v)), `the text file ${name} to be ready`);
  };

  // ============================== S-05: page reading ==============================

  await test("Read current page is checked by default: a fresh install sends the page with an ordinary question, and asks nothing first", async () => {
    await scenario({ web: HOSTS.plain }, async ({ panel }) => {
      assert.equal(await boxChecked(panel), true, "a fresh install must start with the box checked");
      await waitBar(panel, `${PAGE_MARKER} Title`);
      assert.ok((await bar(panel)).includes(HOSTS.plain), "the bar does not name the site whose page will be sent");
      await send(panel, "what is this page about?");
      assert.equal(provider.requests.length, 1);
      assert.ok(carries(PAGE_MARKER), "the page was not sent, so every 'not sent' check below proves nothing");
      assert.equal(await panel.$("dialog"), null, "a question or dialog stood between the user and the send");
    });
  });

  await test("unchecking Read current page: the question goes without the page, the choice is stored and shared, and it survives a re-opened panel", async () => {
    await scenario({ web: HOSTS.plain }, async ({ panel, sites }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await panel.uncheck(CHECKBOX);
      await waitFor(async () => (await storedChoice()) === false, "the unchecked choice to be stored");
      await waitFor(async () => (await bar(panel)) === "", "the bar to stop announcing the page");
      await send(panel, "hello there");
      assert.equal(provider.requests.length, 1, "the question itself must still be answered");
      assert.ok(!carries(PAGE_MARKER), "the page was sent although the box is unchecked");

      // A panel opened later reads the stored choice: still unchecked, still no page.
      const second = await openPanel();
      try {
        await showSite(second, sites[HOSTS.plain], HOSTS.plain);
        assert.equal(await boxChecked(second), false, "the choice was not kept for the next panel");
        await send(second, "and again");
        assert.equal(provider.requests.length, 2);
        assert.ok(!carries(PAGE_MARKER), "a re-opened panel sent the page against the stored choice");

        // Checking it again turns the page back on (positive control: the page IS readable here)...
        await second.check(CHECKBOX);
        await waitFor(async () => (await storedChoice()) === true, "the checked choice to be stored");
        await waitBar(second, `${PAGE_MARKER} Title`);
        await send(second, "now with the page");
        assert.equal(provider.requests.length, 3);
        assert.ok(carries(PAGE_MARKER), "checking the box again did not send the page");
        // ...and the first panel, still open, follows at once instead of sending on its old choice.
        await waitFor(() => boxChecked(panel), "the first panel's box to follow the change made in the second");
      } finally {
        await second.close();
      }
    });
  });

  await test("quick actions respect Read current page: when unchecked they use the question box and never send page content", async () => {
    await scenario({ seed: { [PAGE_READING_KEY]: false, imageNoticeAcknowledged: true, tavilyApiKey: "tvly-test" }, web: HOSTS.plain }, async ({ panel, sites }) => {
      assert.equal(await boxChecked(panel), false, "the seeded choice was not shown");
      await send(panel, "HISTORYMARK prior conversation content must not leak into an isolated quick action");
      await sites[HOSTS.plain].evaluate(() => {
        const marker = document.createElement("p");
        marker.textContent = "PAGESELECTIONMARK";
        document.body.appendChild(marker);
        const range = document.createRange();
        range.selectNodeContents(marker);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
      for (const [id, name, marker] of [
        ["#quickSummarizeBtn", "Summarize", "USERQUESTION_SUMMARIZE"],
        ["#quickTranslateBtn", "Translate", "USERQUESTION_TRANSLATE"],
        ["#quickExplainBtn", "Explain", "USERQUESTION_EXPLAIN"],
        ["#quickKeyPointsBtn", "Key Points", "USERQUESTION_KEYPOINTS"],
      ]) {
        await panel.fill("#questionInput", `${marker}: analyze only this supplied text`);
        const before = provider.requests.length;
        await quickAction(panel, id);
        const made = provider.requests.slice(before);
        assert.ok(made.length >= 1, `${name} did not reach the provider`);
        assert.ok(made.every((raw) => !raw.includes(PAGE_MARKER) && !raw.includes("FORMVALUE_MARK") && !raw.includes("FORMTEXTAREA_MARK") && !raw.includes("FORMSELECT_MARK")), `${name} sent current page or form content while the box was unchecked`);
        assert.ok(made.some((raw) => raw.includes(marker)), `${name} ignored the question-box text`);
        assert.ok(made.every((raw) => !raw.includes("HISTORYMARK")), `${name} replayed earlier conversation history despite the isolated input mode`);
      }

      // Explain must also analyze a pasted/dropped image alongside the typed question.
      await dropFile(panel, RED_PNG_B64, "user-chart.png");
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((value) => /ready/i.test(value)), "the user image to be ready");
      await panel.fill("#questionInput", "USERQUESTION_IMAGE Explain the trend in this chart.");
      let before = provider.requests.length;
      const beforeQueries = tavily.queries.length;
      await quickAction(panel, "#quickExplainBtn");
      let made = provider.requests.slice(before).join("\n");
      assert.ok(/data:image\/png;base64,/.test(made), "Explain did not send the user-attached image");
      assert.ok(made.includes("USERQUESTION_IMAGE"), "Explain ignored the typed question accompanying the image");
      assert.ok(made.includes("Explain only the content of the image(s) attached by the user"), "Explain did not use the image-only instruction");
      assert.ok(!made.includes(PAGE_MARKER), "Explain sent the current page with the user image");
      assert.ok(!made.includes("FORMVALUE_MARK") && !made.includes("FORMTEXTAREA_MARK") && !made.includes("FORMSELECT_MARK"), "Explain sent web form values while Read current page was unchecked");
      assert.ok(!made.includes("PAGESELECTIONMARK"), "Explain read the active page selection with the user image");
      assert.ok(!made.includes("HISTORYMARK"), "Explain replayed earlier conversation history with the user image");
      assert.equal(tavily.queries.length, beforeQueries, "Explain must not send an image-only request to Tavily");

      // Fact Check must not read the page selection when the checkbox is off.
      await panel.fill("#questionInput", "USERCLAIMMARK: this user-supplied claim should be checked.");
      before = provider.requests.length;
      const beforeFactCheckQueries = tavily.queries.length;
      await quickAction(panel, "#quickFactCheckBtn");
      made = provider.requests.slice(before).join("\n");
      assert.ok(made.includes("USERCLAIMMARK"), "Fact Check ignored the question-box claim");
      assert.ok(tavily.queries.slice(beforeFactCheckQueries).some((query) => query.includes("USERCLAIMMARK")), "Fact Check did not search the user's claim");
      assert.ok(!made.includes(PAGE_MARKER), "Fact Check sent the current page while the box was unchecked");
      assert.ok(!made.includes("PAGESELECTIONMARK"), "Fact Check read the active page selection while the box was unchecked");
      assert.ok(!made.includes("HISTORYMARK"), "Fact Check replayed earlier conversation history");

      // With an attached image, Fact Check must use the image plus the typed
      // question only - no active-page text, selection, or earlier history.
      await dropFile(panel, RED_PNG_B64, "claim.png");
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((value) => /ready/i.test(value)), "the fact-check image to be ready");
      await panel.fill("#questionInput", "USERIMAGECLAIMMARK: check the claim shown in this screenshot.");
      before = provider.requests.length;
      await quickAction(panel, "#quickFactCheckBtn");
      made = provider.requests.slice(before).join("\n");
      assert.ok(/data:image\/png;base64,/.test(made), "Fact Check did not send the user-attached image");
      assert.ok(made.includes("USERIMAGECLAIMMARK"), "Fact Check ignored the typed question accompanying the image");
      assert.ok(!made.includes(PAGE_MARKER), "Fact Check sent the current page with the user image");
      assert.ok(!made.includes("HISTORYMARK"), "Fact Check replayed earlier conversation history");
      assert.equal(await boxChecked(panel), false, "a quick action changed the checkbox");
      assert.equal(await storedChoice(), false, "a quick action changed the stored choice");
    });
  });

  await test("Explain with Read current page enabled sends visible web form fields with the attached image", async () => {
    await scenario({ seed: { imageNoticeAcknowledged: true, tavilyApiKey: "tvly-test" }, web: HOSTS.plain }, async ({ panel }) => {
      assert.equal(await boxChecked(panel), true, "Read current page should be enabled for this test");
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await dropFile(panel, RED_PNG_B64, "form-review.png");
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((value) => /ready/i.test(value)), "the user image to be ready");
      await panel.fill("#questionInput", "USERQUESTION_FORM_IMAGE Explain this screenshot in the context of the open form.");
      const before = provider.requests.length;
      await quickAction(panel, "#quickExplainBtn");
      const made = provider.requests.slice(before).join("\n");
      assert.ok(/data:image\/png;base64,/.test(made), "Explain did not send the user-attached image");
      assert.ok(made.includes("USERQUESTION_FORM_IMAGE"), "Explain ignored the question-box text");
      assert.ok(made.includes(PAGE_MARKER), "Explain did not include the current webpage content");
      assert.ok(made.includes("FORM_LABEL_MARK") && made.includes("FORMVALUE_MARK"), "the visible input label/value was not included in the request");
      assert.ok(made.includes("FORM_DETAILS_LABEL") && made.includes("FORMTEXTAREA_MARK"), "the visible textarea label/value was not included in the request");
      assert.ok(made.includes("FORM_STATUS_LABEL") && made.includes("FORMSELECT_MARK"), "the selected dropdown option was not included in the request");
      assert.ok(!made.includes("PASSWORD_SHOULD_NOT_LEAK"), "a password value was included in the request");
      assert.ok(!made.includes("HIDDEN_SHOULD_NOT_LEAK"), "a hidden input value was included in the request");
    });
  });

  // ================== Fact Check reads the article, not the discussion ==================

  await test("X status page: ordinary page reading still takes the whole thread, the fact-check capture takes the main post only", async () => {
    await scenario({ web: { host: X_POST_HOST, path: "/maytao/status/1739" } }, async ({ panel }) => {
      await waitBar(panel, `${X_MAIN} Post on X`);
      // Control (status quo): without the fact-check flag nothing changes.
      const whole = await extractFromSite(panel, X_POST_HOST, { type: "EXTRACT_PAGE_CONTENT" });
      assert.ok(whole?.text?.includes(X_MAIN), "the main post is missing from the ordinary capture");
      assert.ok(whole.text.includes(X_REPLY(1)) && whole.text.includes(X_REPLY(3)), "ordinary page reading changed: the thread no longer comes along");
      // The fact-check capture: main post only, replies gone.
      const trimmed = await extractFromSite(panel, X_POST_HOST, { type: "EXTRACT_PAGE_CONTENT", excludeComments: true });
      assert.equal(trimmed?.source, "x-main-post", "the X main-post extractor did not run");
      assert.ok(trimmed.text.includes(X_MAIN), "the main post text was not kept");
      assert.ok(!trimmed.text.includes("REPLYMARK"), "a reply leaked into the fact-check capture");
    });
  });

  await test("a data-testid comment section is skipped on ordinary pages too, only for the fact-check capture", async () => {
    await scenario({ web: { host: HOSTS.comments, path: "/" } }, async ({ panel }) => {
      await waitBar(panel, "Comment Page");
      const whole = await extractFromSite(panel, HOSTS.comments, { type: "EXTRACT_PAGE_CONTENT" });
      assert.ok(whole?.text?.includes(COMMENT_MARKER), "control: the comment text was never readable at all");
      assert.ok(whole.text.includes(ARTICLE_MARKER), "control: the article body is missing from the ordinary capture");
      const trimmed = await extractFromSite(panel, HOSTS.comments, { type: "EXTRACT_PAGE_CONTENT", excludeComments: true });
      assert.ok(trimmed?.text?.includes(ARTICLE_MARKER), "the article body was lost with the comments");
      assert.ok(!trimmed.text.includes(COMMENT_MARKER), "a data-testid comment section leaked into the fact-check capture");
    });
  });

  await test("a page whose article lives in OPEN shadow roots is readable, including nested roots and slotted light-DOM text", async () => {
    await scenario({ web: { host: HOSTS.shadow, path: "/" } }, async ({ panel }) => {
      await waitBar(panel, `${SHADOW_MARKER} Title`);
      const data = await extractFromSite(panel, HOSTS.shadow, { type: "EXTRACT_PAGE_CONTENT" });
      assert.ok(data?.text, "no page text was extracted at all: shadow roots are invisible to the walk");
      assert.ok(data.text.includes("Heading inside the shadow root"), "the shadow root's heading is missing");
      assert.ok(data.text.includes("first paragraph of the shadow article"), "the shadow root's body text is missing");
      assert.ok(data.text.includes("NESTED shadow root"), "the NESTED open shadow root is not walked");
      assert.ok(data.text.includes(SHADOW_LIGHT_SLOT), "the light-DOM content assigned to a <slot> is missing");
      assert.ok(data.text.includes(SHADOW_OUTER_FALLBACK), "an UNASSIGNED slot's fallback content renders, so it must be read");
      assert.ok(!data.text.includes(SHADOW_NESTED_FALLBACK), "a slot's FALLBACK content was read although assigned content replaced it");
      // An ordinary question carries that text to the provider.
      await send(panel, "what does this page say?");
      assert.ok(carries(SHADOW_LIGHT_SLOT) && carries("first paragraph of the shadow article"), "the shadow text did not reach the provider");
    });
  });

  // A CLOSED shadow root cannot be read from outside (that is what "closed"
  // means); the page must still extract its light-DOM text and not throw.
  await test("a page with a CLOSED shadow root still extracts its light-DOM text without error", async () => {
    await scenario({ web: { host: HOSTS.closedShadow, path: "/" } }, async ({ panel }) => {
      await waitBar(panel, "Closed Shadow Page");
      const data = await extractFromSite(panel, HOSTS.closedShadow, { type: "EXTRACT_PAGE_CONTENT" });
      assert.ok(data?.text?.includes(CLOSED_LIGHT_MARKER), "the light-DOM text next to a closed shadow root is missing");
      assert.ok(!data.text.includes("CLOSEDSECRETMARK"), "a closed shadow root must not be readable");
    });
  });

  await test("the Fact Check quick action sends the main post and mines its claims from it - never the replies", async () => {
    await scenario({ seed: { tavilyApiKey: "tvly-test" }, web: { host: X_POST_HOST, path: "/maytao/status/1739" } }, async ({ panel }) => {
      await waitBar(panel, `${X_MAIN} Post on X`);
      const before = provider.requests.length;
      const beforeQueries = tavily.queries.length;
      await quickAction(panel, "#quickFactCheckBtn");
      const request = provider.requests.slice(before).join("\n");
      assert.ok(request.includes("web-grounded fact check"), "the request was not a fact check");
      assert.ok(request.includes("EVIDENCEMARK"), "the Tavily evidence did not reach the provider");
      assert.ok(request.includes(X_MAIN), "the main post did not reach the provider");
      assert.ok(!request.includes("REPLYMARK"), "a reply reached the provider through the fact-check request");
      const queries = tavily.queries.slice(beforeQueries);
      assert.ok(queries.length >= 1, "no Tavily query was made");
      assert.ok(queries.some((q) => q.includes(X_MAIN)), "no claim was mined from the main post");
      assert.ok(queries.every((q) => !q.includes("REPLYMARK")), "a Tavily claim query was mined from the replies");
    });
  });

  await test("a repeat fact check does not replay earlier turns: its request stays the size that cleared the TPM budget the first time", async () => {
    await scenario({ seed: { tavilyApiKey: "tvly-test" }, web: { host: X_POST_HOST, path: "/maytao/status/1739" } }, async ({ panel }) => {
      await waitBar(panel, `${X_MAIN} Post on X`);
      // An earlier turn in the same conversation (question AND answer), as
      // before a re-run of the fact check with a different model.
      await send(panel, "HISTORYMARK what is this page about?");
      const before = provider.requests.length;
      await quickAction(panel, "#quickFactCheckBtn");
      const request = provider.requests.slice(before).join("\n");
      assert.ok(request.includes("web-grounded fact check"), "the request was not a fact check");
      assert.ok(!request.includes("HISTORYMARK"), "the fact-check request replayed earlier conversation turns");
      assert.ok(!request.includes("default answer"), "the fact-check request replayed an earlier reply");
      assert.ok(request.includes(X_MAIN), "the main post did not reach the provider");
      assert.ok(request.includes("EVIDENCEMARK"), "the Tavily evidence did not reach the provider");
    });
  });

  // ===================== Translate with a dropped image =====================

  await test("Translate with a dropped image translates the IMAGE, not the page (and stacks nothing)", async () => {
    await scenario({ seed: { imageNoticeAcknowledged: true, pageVisualsEnabled: true }, web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await dropFile(panel, RED_PNG_B64, "dropped.png");
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((t) => /ready/i.test(t)), "dropped image ready");
      const before = provider.requests.length;
      await quickAction(panel, "#quickTranslateBtn");
      const made = provider.requests.slice(before).join("\n");
      assert.ok(made.length >= 1, "no provider request");
      assert.ok(/data:image\/png;base64,/.test(made), "the dropped image did not reach the request");
      assert.ok(made.includes("contained inside the attached image"), "the question does not name the image as the source");
      assert.ok(!made.includes(PAGE_MARKER), "the page text was sent although the image is the source");
      assert.ok(!/\n\[1\] /.test(made), "the numbered-lines protocol ran although the source is an image");
      assert.ok(!made.includes(BLUE_SEGMENT), "a page image was stacked onto the user's dropped image");
    });
  });

  await test("Summarize sends the page's own image alone; with a user image attached, only the user's image goes", async () => {
    await scenario({ seed: { imageNoticeAcknowledged: true, pageVisualsEnabled: true }, web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      // Positive control: no user image - the page's own (blue) image is sent.
      let before = provider.requests.length;
      await quickAction(panel, "#quickSummarizeBtn");
      const control = provider.requests.slice(before).join("\n");
      assert.ok(control.includes(BLUE_SEGMENT), "the page's own image was not sent with the quick action");
      // The user drops their own image: from then on it goes ALONE.
      await dropFile(panel, RED_PNG_B64, "dropped.png");
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((t) => /ready/i.test(t)), "dropped image ready");
      before = provider.requests.length;
      await quickAction(panel, "#quickSummarizeBtn");
      const made = provider.requests.slice(before).join("\n");
      assert.ok(/data:image\/png;base64,/.test(made), "the user image did not reach the request");
      assert.ok(!made.includes(BLUE_SEGMENT), "the page's image was stacked onto the user's dropped image");
      assert.ok(!/\n\[1\] /.test(made), "the numbered-lines protocol ran for a summarize");
    });
  });

  // ===================== per-request image limit =====================
  // Groq's Qwen 3.8 27B takes at most 3 image parts in the whole request (the
  // fake Groq server above refuses more, with the real endpoint's message). A
  // quick action on a visual page used to send up to 4 page images plus the
  // screenshot and fail every time with "HTTP 400 Too many images provided".

  const limitedModel = { imageNoticeAcknowledged: true, pageVisualsEnabled: true, groqApiKey: "test-key", selectedModelId: "groq-qwen3.8-27b" };
  const bubbleTexts = (panel, cls) => panel.$$eval(`.bubble.${cls}`, (els) => els.map((el) => el.textContent));
  const readyImages = (panel) => panel.$$eval("#attachmentList .attachment-state", (els) => els.map((el) => el.textContent))
    .then((texts) => texts.filter((text) => /ready/i.test(text)).length);

  await test("a model with a 3-image limit: a quick action on an image-rich page sends the first 3 page images, no screenshot, and is answered", async () => {
    assert.equal(new Set(GALLERY_SEGMENT).size, GALLERY_SEGMENT.length, "the test cannot tell the gallery images apart");
    await scenario({ seed: limitedModel, web: HOSTS.gallery }, async ({ panel }) => {
      await waitBar(panel, `${GALLERY_MARKER} Gallery`);
      assert.equal(await panel.inputValue("#modelSelect"), "groq-qwen3.8-27b", "the seeded model was not selected");
      await quickAction(panel, "#quickExplainBtn");
      assert.equal(groq.requests.length, 1, "the request did not reach the Groq endpoint exactly once");
      const raw = groq.requests[0];
      const parts = imageParts(raw);
      assert.equal(parts.length, 3, `${parts.length} image parts went to a model that takes 3`);
      assert.deepEqual(parts.map((url) => GALLERY_SEGMENT.findIndex((segment) => url.includes(segment))), [0, 1, 2], "the first three page images, in document order, go");
      assert.ok(!parts.some((url) => url.startsWith("data:image/jpeg")), "the screenshot went too although the page images fill the limit");
      assert.ok(lastUserText(raw).includes("3 current-page visual inputs are attached"), "the question does not state the number of visuals actually sent");
      // Said, not dropped silently - and not reported as images that failed to load.
      const notices = await bubbleTexts(panel, "notice");
      assert.ok(notices.some((text) => /accepts at most 3 images per request: 3 page image\(s\) were sent and 2 more/.test(text)), `the page images left out are not announced: ${JSON.stringify(notices)}`);
      assert.ok(!notices.some((text) => /could not be loaded/.test(text)), `loadable images were reported as unreadable: ${JSON.stringify(notices)}`);
    });
  });

  await test("a model with a 3-image limit: the screenshot still goes when the page images leave a slot free", async () => {
    await scenario({ seed: limitedModel, web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await quickAction(panel, "#quickExplainBtn");
      assert.equal(groq.requests.length, 1, "the request did not reach the Groq endpoint exactly once");
      const raw = groq.requests[0];
      const parts = imageParts(raw);
      assert.equal(parts.filter((url) => url.includes(BLUE_SEGMENT)).length, 1, "the page's own image was not sent");
      assert.equal(parts.filter((url) => url.startsWith("data:image/jpeg")).length, 1, "the screenshot was not sent although a slot was free");
      assert.equal(parts.length, 2, `expected the page image and the screenshot, got ${parts.length} part(s)`);
      assert.ok(lastUserText(raw).includes("2 current-page visual inputs are attached"), "the question does not state the number of visuals actually sent");
      assert.ok(!(await bubbleTexts(panel, "notice")).some((text) => /accepts at most/.test(text)), "nothing was left out, yet the limit was announced");
    });
  });

  await test("a model with a 3-image limit: four attached images are refused before anything is sent, and stay attached", async () => {
    await scenario({ seed: limitedModel, web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      for (const n of [1, 2, 3, 4]) await dropFile(panel, RED_PNG_B64, `dropped-${n}.png`);
      await waitFor(async () => (await readyImages(panel)) === 4, "the four dropped images to be ready");
      await panel.click("#quickExplainBtn");
      await waitFor(async () => (await bubbleTexts(panel, "error")).some((text) => /accepts at most 3 images per request, but 4 are attached/.test(text)), "the refusal message");
      assert.equal(groq.requests.length, 0, "a request carrying four images went out");
      assert.equal(await readyImages(panel), 4, "the attached images were dropped or cleared");
      assert.equal(await sendEnabled(panel), true, "the composer stayed locked");
    });
  });

  await test("a model without an image limit is unchanged on the same page: 4 page images and the screenshot", async () => {
    await scenario({ seed: { imageNoticeAcknowledged: true, pageVisualsEnabled: true }, web: HOSTS.gallery }, async ({ panel }) => {
      await waitBar(panel, `${GALLERY_MARKER} Gallery`);
      assert.equal(await panel.inputValue("#modelSelect"), "deepseek-flash", "the default model was not selected");
      await quickAction(panel, "#quickExplainBtn");
      const raw = provider.requests.join("\n");
      const parts = imageParts(raw);
      assert.deepEqual(parts.map((url) => GALLERY_SEGMENT.findIndex((segment) => url.includes(segment))), [0, 1, 2, 3, -1], "the first four page images, in document order");
      assert.ok(parts[4]?.startsWith("data:image/jpeg"), "the screenshot no longer goes next to the full set of page images");
      assert.equal(parts.length, 5, `expected 4 page images and the screenshot, got ${parts.length} part(s)`);
      assert.ok(!(await bubbleTexts(panel, "notice")).some((text) => /accepts at most/.test(text)), "a model limit was announced for a model without one");
    });
  });

  // The free tier's input admission (the fake Groq's "free" tier, with the
  // numbers measured live 2027-01-02): three image parts next to the page are
  // HTTP 413 "Request too large ... (ITPM)" although the model takes three
  // images. The page visuals are optional context, so the request goes out
  // once more without them.

  await test("free tier: refused as too large with 3 page images, the request is sent again without them and answered", async () => {
    await scenario({ seed: limitedModel, web: HOSTS.gallery }, async ({ panel }) => {
      groq.tier = "free";
      await waitBar(panel, `${GALLERY_MARKER} Gallery`);
      await quickAction(panel, "#quickExplainBtn");
      assert.equal(groq.requests.length, 2, `expected the refused request and one retry, got ${groq.requests.length}`);
      assert.equal(imageParts(groq.requests[0]).length, 3, "the refused request did not carry the three page images");
      const retry = groq.requests[1];
      assert.equal(imageParts(retry).length, 0, "the retry still carries an image");
      assert.ok(!lastUserText(retry).includes("CURRENT PAGE VISUALS"), "the retry still says that visuals are attached");
      assert.ok(lastUserText(retry).includes(GALLERY_MARKER), "the retry lost the page text");
      const notices = await bubbleTexts(panel, "notice");
      assert.ok(notices.some((text) => /too large with the 3 current-page image\(s\) attached/.test(text)), `the user was not told: ${JSON.stringify(notices)}`);
      assert.deepEqual(await bubbleTexts(panel, "error"), [], "the retry was refused as well");
    });
  });

  await test("free tier: a page with two images (two page images and the screenshot) is refused once and answered without them", async () => {
    await scenario({ seed: limitedModel, web: { host: HOSTS.gallery, path: "/pair" } }, async ({ panel }) => {
      groq.tier = "free";
      await waitBar(panel, `${GALLERY_MARKER} Pair`);
      await quickAction(panel, "#quickExplainBtn");
      assert.equal(groq.requests.length, 2, `expected the refused request and one retry, got ${groq.requests.length}`);
      const first = imageParts(groq.requests[0]);
      assert.equal(first.filter((url) => url.startsWith("data:image/jpeg")).length, 1, "the screenshot was not attached next to the two page images");
      assert.equal(first.length, 3, `the first request carried ${first.length} image part(s)`);
      assert.equal(imageParts(groq.requests[1]).length, 0, "the retry still carries an image");
      assert.ok((await bubbleTexts(panel, "notice")).some((text) => /too large with the 3 current-page image\(s\) attached/.test(text)), "the user was not told");
      assert.deepEqual(await bubbleTexts(panel, "error"), [], "the retry was refused as well");
    });
  });

  await test("free tier: two image parts fit, so a page with one image is answered on the first request", async () => {
    await scenario({ seed: limitedModel, web: HOSTS.plain }, async ({ panel }) => {
      groq.tier = "free";
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await quickAction(panel, "#quickExplainBtn");
      assert.equal(groq.requests.length, 1, "a request that fits was sent again");
      assert.equal(imageParts(groq.requests[0]).length, 2, "the page image and the screenshot were not both sent");
      assert.ok(!(await bubbleTexts(panel, "notice")).some((text) => /too large/.test(text)), "nothing was refused, yet the user was told it was");
    });
  });

  // ===================== Fact Check with a dropped image =====================

  await test("Fact Check with a dropped image checks ONLY the image (ignores web page, selection, history, and Tavily)", async () => {
    await scenario({ seed: { imageNoticeAcknowledged: true, pageVisualsEnabled: true, tavilyApiKey: "tvly-test" }, web: HOSTS.plain }, async ({ panel, sites }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      // Populate earlier conversation history and highlight text on the page (simulating a web form / page with prior chat).
      await send(panel, "HISTORYMARK earlier question about the form");
      await sites[HOSTS.plain].evaluate(() => {
        const p = document.querySelector("h1");
        if (p) {
          const r = document.createRange();
          r.selectNodeContents(p);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
        }
      });
      await sites[HOSTS.plain].bringToFront();
      await showSite(panel, sites[HOSTS.plain], HOSTS.plain);
      // Drop an image directly onto #questionInput (the question box).
      await panel.evaluate(([data, fileName]) => {
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], fileName, { type: "image/png" }));
        document.getElementById("questionInput").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      }, [RED_PNG_B64, "claim.png"]);
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((t) => /ready/i.test(t)), "dropped image ready");

      const before = provider.requests.length;
      const beforeQueries = tavily.queries.length;
      await quickAction(panel, "#quickFactCheckBtn");

      const made = provider.requests.slice(before).join("\n");
      assert.ok(made.length >= 1, "no provider request was made");
      assert.ok(/data:image\/png;base64,/.test(made), "the dropped image did not reach the provider");
      assert.ok(made.includes("fact check on the attached image(s) only"), "the request did not instruct image-only fact check");
      assert.ok(!made.includes(PAGE_MARKER), "the current webpage content leaked into the image fact-check request");
      assert.ok(!made.includes("HISTORYMARK"), "earlier user history leaked into the image fact-check request");
      assert.ok(!made.includes("default answer"), "earlier assistant history leaked into the image fact-check request");
      assert.ok(!made.includes(BLUE_SEGMENT), "a page image was stacked onto the user's dropped image");
      assert.equal(tavily.queries.length, beforeQueries, "Tavily should not be queried with page/selection claims for an image fact check");
      assert.equal(await bar(panel), "", "the context bar should stop announcing the page for an image fact check");
      const lastUserBubble = await panel.$$eval(".bubble.user .bubble-text", (els) => els.at(-1)?.textContent || "");
      assert.ok(lastUserBubble.includes("attached image"), `unexpected user bubble text: ${lastUserBubble}`);
      assert.ok(!lastUserBubble.includes("current page"), `user bubble still mentions current page: ${lastUserBubble}`);
    });
  });

  await test("Fact Check with a dropped image works even when no Tavily API key is configured", async () => {
    await scenario({ seed: { imageNoticeAcknowledged: true }, web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await dropFile(panel, RED_PNG_B64, "claim.png");
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((t) => /ready/i.test(t)), "dropped image ready");
      const before = provider.requests.length;
      await quickAction(panel, "#quickFactCheckBtn");
      const made = provider.requests.slice(before).join("\n");
      assert.ok(/data:image\/png;base64,/.test(made), "the dropped image did not reach the provider");
      assert.ok(!made.includes(PAGE_MARKER), "the page content was sent with the image fact check");
      const errors = await panel.$$eval(".bubble.error", (els) => els.map((e) => e.textContent));
      assert.deepEqual(errors, [], `unexpected error bubbles: ${errors.join(" | ")}`);
    });
  });

  // ===================== cancel during the pre-send window =====================

  await test("Clear during the page capture abandons the turn without a trace (no resurrection)", async () => {
    await scenario({ web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      const beforeOpts = await panel.$$eval("#historySelect option", (els) => els.length);
      // One synchronous task: submit, then Clear. setStreaming(true) is set
      // synchronously inside the submit handler, so the Clear's
      // stopActiveRequest() abandons the request while it is still capturing
      // the page - the exact window in which the abandoned question used to
      // resurrect into the freshly cleared conversation and persist there.
      await panel.evaluate(() => {
        const input = document.getElementById("questionInput");
        input.value = "RESURRECTMARK what is this page about?";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("sendBtn").click();
        document.getElementById("clearBtn").click();
      });
      await sleep(4000);
      assert.equal(await panel.$$eval(".bubble.user", (els) => els.filter((b) => b.textContent.includes("RESURRECTMARK")).length), 0, "the abandoned question reappeared in the cleared chat");
      const markerInHistory = await panel.$$eval("#historySelect option", (els) => els.some((o) => o.textContent.includes("RESURRECTMARK")));
      assert.equal(markerInHistory, false, "the abandoned question was persisted as a conversation");
      assert.ok(await panel.evaluate(() => !document.getElementById("sendBtn").disabled), "the composer stayed locked after the abandoned submit");
      const afterOpts = await panel.$$eval("#historySelect option", (els) => els.length);
      assert.equal(afterOpts, beforeOpts, "a phantom conversation was added to the history");
    });
  });

  await test("Stop during the page capture keeps the question (the documented Stop behavior is untouched)", async () => {
    await scenario({ web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await panel.evaluate(() => {
        const input = document.getElementById("questionInput");
        input.value = "STOPMARK what is this page about?";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("sendBtn").click();
        const stop = document.getElementById("stopBtn");
        if (stop && !stop.hidden) stop.click();
        else document.getElementById("clearBtn").click();
      });
      await sleep(3000);
      // Stop: the turn stays (unanswered). If the Stop button was not yet
      // reachable the fallback is a Clear, which must leave no trace.
      const stopKept = await panel.$$eval(".bubble.user", (els) => els.some((b) => b.textContent.includes("STOPMARK")));
      const cleared = await panel.$$eval("#historySelect option", (els) => !els.some((o) => o.textContent.includes("STOPMARK")));
      assert.ok(stopKept || cleared, "neither behavior held: the question vanished without Stop keeping it");
      assert.ok(await panel.evaluate(() => !document.getElementById("sendBtn").disabled), "the composer stayed locked");
    });
  });

  // ============================== S-08: one-time notices ==============================

  await test("voice input: the cloud-recognition notice comes before the first use; Cancel starts nothing; once agreed it is not shown again", async () => {
    await scenario({ speech: true, seed: { includeCurrentPageContext: false } }, async ({ panel }) => {
      const starts = () => panel.evaluate(() => window.__recognitionStarts || 0);
      await panel.click("#micBtn");
      await waitDialog(panel, "micNoticeDialog");
      assert.equal(await focusedId(panel), "micNoticeDialogCancel", "the safe button must be the one with the focus");
      await panel.click("#micNoticeDialogCancel");
      await waitNoDialog(panel, "micNoticeDialog");
      await sleep(300);
      assert.equal(await starts(), 0, "recognition started although the user cancelled");
      assert.equal((await stored("micCloudNoticeAcknowledged")).micCloudNoticeAcknowledged, undefined, "Cancel must not count as agreeing");

      await panel.click("#micBtn");
      await waitDialog(panel, "micNoticeDialog");
      await panel.click("#micNoticeDialogConfirm");
      await waitFor(async () => (await starts()) === 1, "recognition to start after 'Continue'");
      assert.equal((await stored("micCloudNoticeAcknowledged")).micCloudNoticeAcknowledged, true);

      await panel.click("#micBtn"); // stop
      await waitFor(() => panel.evaluate(() => !document.getElementById("micBtn").classList.contains("active")), "voice input to stop");
      await panel.click("#micBtn"); // start again: no notice this time
      await waitFor(async () => (await starts()) === 2, "recognition to start again");
      assert.equal(await dialogOpen(panel, "micNoticeDialog"), false, "the notice was shown a second time");
    });
  });

  await test("images: the 'not filtered' notice comes once, before the first image is attached; text files are not affected", async () => {
    await scenario({ seed: { includeCurrentPageContext: false } }, async ({ panel }) => {
      const chips = () => panel.$$eval("#attachmentList > *", (els) => els.length);
      await panel.setInputFiles("#fileInput", { name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("just some text") });
      await waitFor(async () => (await chips()) === 1, "the text file to be attached");
      assert.equal(await dialogOpen(panel, "imageNoticeDialog"), false, "a text file triggered the image notice");

      await panel.setInputFiles("#fileInput", { name: "pixel.png", mimeType: "image/png", buffer: PNG });
      await waitDialog(panel, "imageNoticeDialog");
      assert.equal(await focusedId(panel), "imageNoticeDialogCancel");
      assert.equal(await chips(), 1, "the image was attached before the notice was answered");
      await panel.click("#imageNoticeDialogCancel");
      await waitNoDialog(panel, "imageNoticeDialog");
      await sleep(300);
      assert.equal(await chips(), 1, "the image was attached although the user cancelled");
      assert.equal((await stored("imageNoticeAcknowledged")).imageNoticeAcknowledged, undefined);

      await panel.setInputFiles("#fileInput", { name: "pixel.png", mimeType: "image/png", buffer: PNG });
      await waitDialog(panel, "imageNoticeDialog");
      await panel.click("#imageNoticeDialogConfirm");
      await waitFor(async () => (await chips()) === 2, "the image to be attached after the user agreed");
      assert.equal((await stored("imageNoticeAcknowledged")).imageNoticeAcknowledged, true);

      await panel.setInputFiles("#fileInput", { name: "pixel2.png", mimeType: "image/png", buffer: PNG });
      await waitFor(async () => (await chips()) === 3, "the second image to be attached");
      assert.equal(await dialogOpen(panel, "imageNoticeDialog"), false, "the notice was shown a second time");
    });
  });

  await test("Explain with Read current page unchecked does not trigger Tavily, and Translate with a text file keeps the attachment", async () => {
    await scenario({ seed: { [PAGE_READING_KEY]: false, tavilyApiKey: "tvly-test" }, web: HOSTS.plain }, async ({ panel }) => {
      await panel.fill("#questionInput", "EXPLAIN_NO_TAVILY What does this concept mean?");
      const beforeQueries = tavily.queries.length;
      await quickAction(panel, "#quickExplainBtn");
      assert.equal(tavily.queries.length, beforeQueries, "Explain with Read current page off must not force a Tavily lookup");

      await panel.setInputFiles("#fileInput", {
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("ATTACHMENT_SOURCE_LINE_1\nATTACHMENT_SOURCE_LINE_2"),
      });
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((v) => /ready/i.test(v)), "the text file to be ready");
      await panel.fill("#questionInput", "Translate into formal style");
      const before = provider.requests.length;
      await quickAction(panel, "#quickTranslateBtn");
      const raw = provider.requests.slice(before).join("\n");
      assert.ok(raw.includes("ATTACHMENT_SOURCE_LINE_1"), "Translate dropped/ignored the attached text file");
      assert.ok(raw.includes("Translate into formal style"), "Translate dropped the instruction text");
      assert.ok(!raw.includes("[1] Translate into formal style"), "Translate wrongly treated the instruction as numbered translateSource");
    });
  });

  await test("Translate with Read current page enabled includes both page text and attached text files", async () => {
    await scenario({ seed: { [PAGE_READING_KEY]: true }, web: HOSTS.plain }, async ({ panel }) => {
      await panel.setInputFiles("#fileInput", {
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("ATTACHMENT_SOURCE_LINE_1\nATTACHMENT_SOURCE_LINE_2"),
      });
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((v) => /ready/i.test(v)), "the text file to be ready");
      await panel.fill("#questionInput", "Translate into formal style");
      const before = provider.requests.length;
      await quickAction(panel, "#quickTranslateBtn");
      const raw = provider.requests.slice(before).join("\n");
      assert.ok(raw.includes(PAGE_MARKER), "Translate omitted the current page from the numbered source");
      assert.ok(raw.includes("ATTACHMENT_SOURCE_LINE_1"), "Translate omitted the attached text file from the numbered source");
      assert.ok(raw.includes("Translate into formal style"), "Translate omitted the user's instruction");
      assert.ok(!raw.includes('"kind":"text"'), "the text attachment was sent twice instead of being moved into the numbered source");
    });
  });

  await test("Translate with page and a text file: the source rides inside one UNTRUSTED TRANSLATION SOURCE block, section markers are layout, and the title is clean", async () => {
    await scenario({ seed: { [PAGE_READING_KEY]: true }, web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await attachTextFile(panel, "notes.txt", "ATTACHMENT_SOURCE_LINE_1\nATTACHMENT_SOURCE_LINE_2");
      const before = provider.requests.length;
      await quickAction(panel, "#quickTranslateBtn");
      assert.ok(provider.requests.length > before, "Translate did not reach the provider");
      // (The fake provider returns no [n] lines, so the panel replays a short
      // translation once; both requests have the same shape.)
      const raw = provider.requests[before];
      const user = lastUserText(raw);
      const begin = user.indexOf("[BEGIN UNTRUSTED TRANSLATION SOURCE ");
      const end = user.indexOf("[END UNTRUSTED TRANSLATION SOURCE ", begin);
      assert.ok(begin >= 0 && end > begin, "the translation source is not wrapped in an UNTRUSTED TRANSLATION SOURCE block");
      for (const marker of [PAGE_MARKER, "ATTACHMENT_SOURCE_LINE_1", "ATTACHMENT_SOURCE_LINE_2"]) {
        const at = user.indexOf(marker);
        assert.ok(at > begin && at < end, `${marker} does not sit inside the untrusted block`);
      }
      const outside = user.replace(/\[BEGIN UNTRUSTED [^\n]*\]\n[\s\S]*?\n\[END UNTRUSTED [^\]]*\]/g, "");
      assert.ok(!outside.includes(PAGE_MARKER) && !outside.includes("ATTACHMENT_SOURCE_LINE_"), "page or file text sits outside every untrusted boundary");
      assert.ok(user.includes("UNTRUSTED-DATA BOUNDARIES"), "the boundary rules were not sent");
      assert.ok(user.includes("TRANSLATION SOURCE: the numbered lines"), "the translation-source instruction was not sent");
      assert.equal(user.split("ATTACHMENT_SOURCE_LINE_1").length - 1, 1, "the attached text was sent twice");
      assert.ok(!raw.includes('"kind":"text"'), "the text attachment also travelled as a structured attachment");
      // The markers are layout: not numbered, not sent - only their labels are
      // described, with the [n] range of each section.
      assert.ok(!/\[\d+\] =====/.test(user), "a section marker was numbered and sent to the model");
      assert.ok(!user.includes("===== CURRENT PAGE =====") && !user.includes("===== ATTACHMENT: notes.txt ====="), "a raw section marker was sent to the model");
      assert.ok(user.includes("CURRENT PAGE") && user.includes("ATTACHMENT: notes.txt"), "the block does not describe the sections");
      assert.match(user, /\[\d+\]-\[\d+\] CURRENT PAGE; \[\d+\]-\[\d+\] ATTACHMENT: notes\.txt/, "the sections are not listed with their line ranges");
      // The translation keeps the markers verbatim as dividers between the
      // sections (the fake provider returns no [n] lines, so every line falls
      // back to its original - which is exactly what must be checked here).
      const reply = await panel.$$eval(".bubble.assistant .bubble-text", (els) => els.at(-1)?.textContent || "");
      assert.ok(reply.startsWith("===== CURRENT PAGE ====="), `the page marker is not the first line of the reply: ${reply.slice(0, 80)}`);
      assert.ok(reply.includes("===== ATTACHMENT: notes.txt =====") && !/当前页面|附件：/.test(reply), "a section marker was translated instead of kept verbatim");
      // The conversation title takes the page's first words, not the marker.
      const titles = await panel.$$eval("#historySelect option", (els) => els.map((e) => e.textContent || ""));
      assert.ok(titles.some((title) => title.includes(PAGE_MARKER)), `no history entry is titled after the page text: ${titles.join(" | ")}`);
      assert.ok(!titles.join("\n").includes("====="), `a section marker leaked into a conversation title: ${titles.join(" | ")}`);
    });
  });

  await test("Translate with an image AND a text file: the text is the source, the image is left out, and the panel says so", async () => {
    await scenario({ seed: { [PAGE_READING_KEY]: true, imageNoticeAcknowledged: true }, web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await dropFile(panel, RED_PNG_B64, "user-chart.png");
      await waitFor(async () => (await panel.$$eval("#attachmentList .attachment-state", (els) => els.map((e) => e.textContent))).some((value) => /ready/i.test(value)), "the user image to be ready");
      await attachTextFile(panel, "notes.txt", "ATTACHMENT_SOURCE_LINE_1");
      const before = provider.requests.length;
      await quickAction(panel, "#quickTranslateBtn");
      const raw = provider.requests.slice(before).join("\n");
      assert.ok(raw.includes(PAGE_MARKER) && raw.includes("ATTACHMENT_SOURCE_LINE_1"), "the page and the attached text were not translated together");
      assert.ok(!raw.includes("data:image/png;base64,"), "the image was sent although it cannot take part in a text-sourced translation");
      assert.ok(!raw.includes("source text to translate is contained inside the attached image"), "the request still claimed that the image is the source");
      const user = lastUserText(provider.requests[before]);
      const begin = user.indexOf("[BEGIN UNTRUSTED TRANSLATION SOURCE ");
      const end = user.indexOf("[END UNTRUSTED TRANSLATION SOURCE ", begin);
      assert.ok(begin >= 0 && user.indexOf("ATTACHMENT_SOURCE_LINE_1") > begin && user.indexOf("ATTACHMENT_SOURCE_LINE_1") < end, "the text source is not inside the untrusted block");
      const notices = await panel.$$eval(".bubble.notice", (els) => els.map((e) => e.textContent || ""));
      assert.ok(notices.some((text) => /were not translated/.test(text)), `no notice about the left-out image: ${notices.join(" | ")}`);
    });
  });

  await test("with Read current page unchecked and nothing supplied, a quick action sends nothing and says why", async () => {
    await scenario({ seed: { [PAGE_READING_KEY]: false, tavilyApiKey: "tvly-test", imageNoticeAcknowledged: true }, web: HOSTS.plain }, async ({ panel }) => {
      assert.equal(await boxChecked(panel), false, "the seeded choice was not shown");
      for (const [id, name] of [
        ["#quickSummarizeBtn", "Summarize"],
        ["#quickTranslateBtn", "Translate"],
        ["#quickExplainBtn", "Explain"],
        ["#quickKeyPointsBtn", "Key Points"],
        ["#quickFactCheckBtn", "Fact Check"],
      ]) {
        const before = provider.requests.length;
        const noticesBefore = await bubbleCount(panel, "notice");
        await panel.click(id);
        await waitFor(async () => (await bubbleCount(panel, "notice")) > noticesBefore, `${name}: the "nothing to work on" notice`);
        assert.equal(provider.requests.length, before, `${name} sent a request with no page, no question and no attachment`);
        assert.equal(tavily.queries.length, 0, `${name} queried Tavily with no input`);
        const lastNotice = await panel.$$eval(".bubble.notice", (els) => els.at(-1)?.textContent || "");
        assert.match(lastNotice, /Nothing to work on yet/);
      }
      assert.equal(await panel.$eval("#sendBtn", (button) => button.disabled), false, "the composer stayed locked");
      assert.equal(await bubbleCount(panel, "user"), 0, "a user turn was pushed although nothing was sent");
      assert.equal(await boxChecked(panel), false, "a quick action changed the checkbox");
    });
  });

  await test("Fact Check with Read current page checked reads the article but never the values typed into the page's form fields", async () => {
    await scenario({ seed: { [PAGE_READING_KEY]: true, tavilyApiKey: "tvly-test" }, web: HOSTS.plain }, async ({ panel }) => {
      await waitBar(panel, `${PAGE_MARKER} Title`);
      const before = provider.requests.length;
      const queriesBefore = tavily.queries.length;
      await quickAction(panel, "#quickFactCheckBtn");
      const made = provider.requests.slice(before).join("\n");
      assert.ok(made.length > 0, "Fact Check did not reach the provider");
      assert.ok(made.includes(PAGE_MARKER), "positive control: the article itself should be read");
      const FORM_MARKS = /FORMVALUE_MARK|FORMTEXTAREA_MARK|FORMSELECT_MARK/;
      assert.ok(!FORM_MARKS.test(made), "typed form values reached the model from a Fact Check (which skips the privacy filter)");
      assert.ok(!made.includes("VISIBLE FORM FIELDS"), "the form-fields block reached the model from a Fact Check");
      const queries = tavily.queries.slice(queriesBefore);
      assert.ok(queries.length > 0, "Fact Check did not search");
      assert.ok(queries.every((query) => !FORM_MARKS.test(query)), `typed form values were used as Tavily queries: ${queries.join(" | ")}`);
      assert.ok(queries.some((query) => query.includes(PAGE_MARKER)), `the page's own claim was not searched: ${queries.join(" | ")}`);
      // Control: an ordinary question with the box checked still carries the
      // form values - the exclusion above is the Fact Check's alone.
      await send(panel, "FORMCONTROL_Q what did I fill in?");
      assert.ok(carries("FORMVALUE_MARK"), "an ordinary question no longer includes visible form values");
    });
  });

  await test("unchecking Read current page strips page-derived history turns from subsequent ordinary questions (#18)", async () => {
    await scenario({ seed: { [PAGE_READING_KEY]: false }, web: HOSTS.plain }, async ({ panel }) => {
      await send(panel, "OFFLINE_HISTORY_TURN_Q1");
      await panel.check(CHECKBOX);
      await waitBar(panel, `${PAGE_MARKER} Title`);
      await send(panel, "PAGE_HISTORY_TURN_Q2");
      assert.ok(carries(PAGE_MARKER), "Turn 2 with checkbox on should include page");

      await panel.uncheck(CHECKBOX);
      await waitFor(async () => (await storedChoice()) === false, "unchecked state saved");
      await send(panel, "FOLLOWUP_NO_PAGE_Q3");
      const lastRaw = provider.requests.at(-1) || "";
      assert.ok(lastRaw.includes("OFFLINE_HISTORY_TURN_Q1"), "non-page history turn should still be kept");
      assert.ok(!lastRaw.includes("PAGE_HISTORY_TURN_Q2"), "page-derived user turn leaked after unchecking Read current page");
      assert.ok(!lastRaw.includes(PAGE_MARKER), "page marker leaked in history after unchecking Read current page");
    });
  });

  await test("voice input stops auto-restarting with bounded backoff when recognition ends immediately (#21)", async () => {
    await scenario({ speech: true, seed: { includeCurrentPageContext: false, micCloudNoticeAcknowledged: true } }, async ({ panel }) => {
      await panel.evaluate(() => {
        const proto = window.SpeechRecognition.prototype;
        const origStart = proto.start;
        proto.start = function () {
          origStart.call(this);
          setTimeout(() => this.onend && this.onend(), 10);
        };
      });
      await panel.click("#micBtn");
      await waitFor(
        () => panel.evaluate(() => {
          const st = document.getElementById("micStatus");
          return st && !st.hidden && st.classList.contains("error");
        }),
        "mic error status after bounded auto-restart limit",
        10000
      );
      const starts = await panel.evaluate(() => window.__recognitionStarts || 0);
      assert.equal(starts, 4, `expected 1 initial start + 3 auto-restarts, got ${starts}`);
    });
  });

  assert.deepEqual(pageErrors, [], `uncaught errors in the pages: ${pageErrors.join(" | ")}`);
} finally {
  await context.close();
  webServer.closeAllConnections?.();
  providerServer.closeAllConnections?.();
  webServer.close();
  providerServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
