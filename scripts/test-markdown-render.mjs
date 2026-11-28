#!/usr/bin/env node
// Unit tests for sidepanel/rendering/markdown.js (the reply-rendering
// pipeline moved verbatim from sidepanel.js). A `location` stub is supplied
// because link/image URLs resolve against the panel page's own URL.
// Run:  node scripts/test-markdown-render.mjs
import assert from "node:assert/strict";
globalThis.location = { href: "https://panel.example/" };
const { escapeHtml, inlineMarkdownToHtml, markdownToHtml } = await import("../sidepanel/rendering/markdown.js");

// ---------- escapeHtml ----------
assert.equal(escapeHtml(`<a href="x">&'</a>`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");

// ---------- inline: escaping happens BEFORE the link/image rules ----------
const titled = inlineMarkdownToHtml('[t](https://example.com/x "Title")');
assert.ok(titled.includes('<a href="https://example.com/x"'), "titled link renders as an anchor");
assert.ok(!titled.includes("&quot;Title&quot;"), "the raw title does not leak into the output");
const titledImg = inlineMarkdownToHtml('![alt](https://example.com/i.png "Pic")');
assert.ok(titledImg.includes('<img src="https://example.com/i.png"'), "titled image renders as an image tag");
assert.ok(!titledImg.includes("&quot;Pic&quot;"), "no literal &quot; in the image output");

// Image/link alt text is captured from ALREADY-escaped text: escaping it a
// second time rendered "AT&amp;amp;T" as visible entities.
assert.equal(
  inlineMarkdownToHtml("![AT&T logo](https://example.com/a.png)"),
  '<img src="https://example.com/a.png" alt="AT&amp;T logo" loading="lazy" decoding="async">',
  "image alt is escaped exactly once"
);
assert.ok(inlineMarkdownToHtml("[AT&T](https://example.com/a.png)").includes('alt="AT&amp;T"'), "link-as-image alt is not double-escaped");

// ---------- inline: dangerous URLs degrade to plain text ----------
assert.equal(inlineMarkdownToHtml("[x](javascript:alert(1))"), "x", "javascript: link reduced to its label");
assert.ok(!inlineMarkdownToHtml("![i](data:image/svg+xml;base64,AAAA)").includes("<img"), "svg data URL not rendered");
assert.ok(inlineMarkdownToHtml("![i](data:image/png;base64,AAAA)").includes("<img"), "png data URL rendered");

// ---------- inline: emphasis, code spans, strikethrough ----------
assert.equal(inlineMarkdownToHtml("**b**"), "<strong>b</strong>");
assert.equal(inlineMarkdownToHtml("*i*"), "<em>i</em>");
assert.equal(inlineMarkdownToHtml("~~gone~~"), "<del>gone</del>");
assert.equal(inlineMarkdownToHtml("`<b>`"), "<code>&lt;b&gt;</code>", "code span content stays escaped");
assert.equal(inlineMarkdownToHtml("snake_case_name"), "snake_case_name", "intraword underscores are not emphasis");
assert.equal(inlineMarkdownToHtml("3*4*5"), "3*4*5", "arithmetic asterisks are not emphasis");
assert.equal(inlineMarkdownToHtml("foo*bar*baz"), "foo*bar*baz", "intraword asterisks are not emphasis");
assert.equal(inlineMarkdownToHtml("hello *italic* world"), "hello <em>italic</em> world", "space-delimited asterisk is emphasis");

// ---------- block: fences escape their content and keep the language class ----------
const fenced = markdownToHtml("```js\nconst a = \"<b>\";\n```");
assert.ok(fenced.includes('<code class="language-js">'), "language class preserved");
assert.ok(fenced.includes("const a = &quot;&lt;b&gt;&quot;;"), "fence content fully escaped");

// ---------- block: nested lists keep structure; loose lists stay one list ----------
const nested = markdownToHtml("- a\n  - b\n    - c\n- d");
const ulCount = (nested.match(/<ul>/g) || []).length;
assert.equal(ulCount, 3, "three nesting levels -> three <ul>");
assert.ok(nested.indexOf("- a") === -1 && nested.includes("d"), "markers consumed");
const loose = markdownToHtml("- first item\n\n- second item");
assert.equal((loose.match(/<ul>/g) || []).length, 1, "blank line between same-type items does not split the list");
assert.ok(loose.includes("first item") && loose.includes("second item"));

// ---------- block: ordered start numbers survive ----------
assert.ok(markdownToHtml("3. three\n4. four").includes('<ol start="3">'), "start attribute for non-1 numbering");

// ---------- block: headings, quotes, hr, tables ----------
assert.ok(markdownToHtml("## Head").includes("<h2>Head</h2>"));
assert.ok(markdownToHtml("> quoted").includes("<blockquote>quoted</blockquote>"));
assert.ok(markdownToHtml("a\n\n---\n\nb").includes("<hr>"));
const table = markdownToHtml("| A | B |\n| --- | --- |\n| 1 | 2 |");
assert.ok(table.includes("<table>") && table.includes("<th>A</th>") && table.includes("<td>2</td>"), "GFM table");
const tableWithCodePipe = markdownToHtml("| Code | Description |\n| --- | --- |\n| `a | b` | pipe in code |");
assert.ok(tableWithCodePipe.includes("<code>a | b</code>") && tableWithCodePipe.includes("<td>pipe in code</td>"), "table cells respect pipes inside code spans");
const tableWithEscapedPipe = markdownToHtml("| Symbol | Description |\n| --- | --- |\n| \\| | literal pipe |");
assert.ok(tableWithEscapedPipe.includes("<td>|</td>") && tableWithEscapedPipe.includes("<td>literal pipe</td>"), "table cells respect escaped pipes");
const tableWithExtraCells = markdownToHtml("| A | B |\n| --- | --- |\n| 1 | 2 | 3 | 4 |");
assert.ok(tableWithExtraCells.includes("<td>3</td>") && tableWithExtraCells.includes("<td>4</td>"), "data cells beyond the header count are kept");
const alignedTable = markdownToHtml("| L | C | R |\n| :--- | :---: | ---: |\n| a | b | c |");
assert.ok(alignedTable.includes('<th align="left">L</th>') && alignedTable.includes('<th align="center">C</th>') && alignedTable.includes('<th align="right">R</th>'), "column alignment is preserved");

// ---------- block: a paragraph's inline content is still escaped ----------
assert.ok(markdownToHtml("hello <script>alert(1)</script>").includes("&lt;script&gt;"), "raw HTML in prose is escaped");

// ---------- regression guards from the browser fixes (v1.10.108) ----------
// Titled links used to degrade to literal text because escapeHtml ran first.
assert.ok(markdownToHtml("See [doc](https://example.com/d \"Docs\").").includes('<a href="https://example.com/d"'), "titled link inside a paragraph");
// The nested-list anchor shape produced by content.js (empty parent item) renders nested.
const anchored = markdownToHtml("-\n  - alpha nested entry\n- plain sibling item");
assert.ok(anchored.includes("alpha nested entry") && anchored.includes("plain sibling item"), "empty-parent anchor markup renders both levels");

// ---------- field-report fixes: apostrophe URLs, 4-backtick fences, link-scan cost ----------
{
  // An apostrophe in the URL: escapeHtml turned ' into &#39; and the old
  // &amp;-only decode left the ENTITY in the href -> the Wikipedia-style link
  // 404'd. The attribute now carries &#39;, which the HTML parser decodes
  // back to ' - and a literal &lt; written in the source round-trips
  // (&amp; decodes LAST).
  const html = inlineMarkdownToHtml("[docs](https://en.wikipedia.org/wiki/Don't_Stop)");
  assert.ok(html.includes('href="https://en.wikipedia.org/wiki/Don&#39;t_Stop"'), "apostrophe URL survives as a single-escaped attribute: " + html);
  assert.ok(!html.includes("&amp;#39;"), "no double-escaped apostrophe in the href");
  assert.ok(inlineMarkdownToHtml("[q](https://example.com/a?x=1&amp;lt;z)").includes('href="https://example.com/a?x=1&amp;amp;lt;z"'), "a literal entity in the URL round-trips (the attribute is the escaped form of the decoded value)");
  const img = inlineMarkdownToHtml("![pic](https://example.com/it's.png)");
  assert.ok(img.includes('src="https://example.com/it&#39;s.png"') && !img.includes("&amp;#39;"), "apostrophe image src survives");
}
{
  // A four-backtick outer fence contains an inner ``` fence: the old
  // startsWith("```") closer (fence = the first 3 chars) split the sample in
  // two and leaked the rest as markdown.
  const md = ["````", "```js", "const a = 1;", "```", "still code: const b = 2;", "````"].join("\n");
  const html = markdownToHtml(md);
  assert.equal((html.match(/<pre/g) || []).length, 1, "one code block for a 4-backtick fence with an inner fence");
  assert.ok(html.includes("const a = 1;") && html.includes("still code: const b = 2;"), "inner fence and following code stay inside");
  // A "```js" line inside a ``` block is CONTENT: a closing fence cannot carry
  // an info string (CommonMark).
  const inner = markdownToHtml(["```", "```js", "x = 1", "```"].join("\n"));
  assert.equal((inner.match(/<pre/g) || []).length, 1, "inner fence line stays inside");
  assert.ok(inner.includes("```js"), "the inner fence line is code content");
  // Tilde fences still close, and only on tildes.
  const tilde = markdownToHtml("~~~\ncode\n~~~\nafter");
  assert.ok(tilde.indexOf("</code>") < tilde.indexOf("after"), "tilde fence closes on tildes");
}
{
  // The link scan must not go quadratic on "[" runs: 40k "[" took >1.2s per
  // render (amplified by streaming re-renders). The label class excludes "[".
  const s = "[".repeat(40000);
  const t0 = Date.now();
  const html = inlineMarkdownToHtml(s);
  assert.ok(Date.now() - t0 < 300, `40k "[" rendered in ${Date.now() - t0}ms`);
  assert.ok(!html.includes("<a "), "no link in bracket soup");
}

{
  // The table width was measured with `Math.max(headers.length, ...rows.map(...))`:
  // a spread throws RangeError ("Maximum call stack size exceeded") once the
  // row count passes V8's call-argument limit (~125k) - reachable inside the
  // 1M-char reply cap, and the streaming render has no catch, so one huge
  // table killed every remaining chunk of the reply. Measured by a loop now.
  const rowStrings = [];
  for (let i = 0; i < 200000; i++) rowStrings.push(`| r${i} | x |`);
  const huge = markdownToHtml(`| a | b |\n| --- | --- |\n${rowStrings.join("\n")}`);
  assert.ok(huge.includes("<table>"), "a 200k-row table renders instead of throwing");
  assert.ok(huge.includes("<td>r199999</td>"), "the last huge-table row survived");
  assert.ok(huge.includes("<td>x</td>"), "extra cells beyond the header kept");
}

{
  // Multiple titled links or images on the same line: `&quot;[^"]*&quot;`
  // used to span from the first link's title to the last link's title,
  // swallowing the prose and links in between.
  const twoLinks = markdownToHtml('[a](https://a.example "t1") middle [b](https://b.example "t2")');
  assert.ok(
    twoLinks.includes('<a href="https://a.example/"') &&
    twoLinks.includes(" middle ") &&
    twoLinks.includes('<a href="https://b.example/"'),
    "multiple titled links on one line keep middle text and both anchors: " + twoLinks
  );
  const twoImgs = markdownToHtml('![i1](https://a.example/1.png "p1") and ![i2](https://b.example/2.png "p2")');
  assert.ok(
    twoImgs.includes('src="https://a.example/1.png"') &&
    twoImgs.includes(" and ") &&
    twoImgs.includes('src="https://b.example/2.png"'),
    "multiple titled images on one line keep middle text and both images: " + twoImgs
  );
  // Entities inside a title (e.g. &amp; / &#39;) still match in linear time.
  const entityTitle = inlineMarkdownToHtml('[AT&T](https://att.example "AT&T\'s & <page>") and [x](https://x.example "ok")');
  assert.ok(entityTitle.includes('href="https://att.example/"') && entityTitle.includes('href="https://x.example/"') && entityTitle.includes(" and "), entityTitle);
}

console.log("OK: rendering/markdown.js — escaping order, titled links/images, URL policy, fences, nested/loose lists, tables.");
process.exit(0);
