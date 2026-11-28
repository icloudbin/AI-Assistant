// sidepanel/rendering/markdown.js
//
// The Markdown-to-HTML pipeline for model replies: HTML escaping, inline
// formatting (emphasis, code spans, links and images - including titles in
// both raw and &quot;-escaped form), and the block-level renderer (headings,
// fences, quotes, GFM tables, nested lists with loose-list blank lines).
// Pure string functions - no DOM and no chrome.* - directly unit-testable in
// Node (scripts/test-markdown-render.mjs; a `location` stub is supplied
// there because link/image URLs resolve against the panel's own URL).
//
// SECURITY invariant: EVERYTHING passes through escapeHtml() before the
// link/image rules run, and generated tags are re-checked by
// sanitizeRenderedHtml() in sidepanel.js before insertion.

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// href/src are captured from text that already went through escapeHtml(): every
// `&` is `&amp;`, quotes are &quot;/&#39;, angle brackets &lt;/&gt;. Decode ALL
// of them - &amp; LAST, so a literal "&lt;" written in the source round-trips -
// before handing the value to the URL parser. Decoding only &amp; (the old
// behavior) turned a Wikipedia-style ".../Don't_Stop" into ".../Don&#39;t_Stop"
// and the link 404'd.
function decodeUrlEntities(s) {
  return String(s ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

// URL part of a Markdown link or image. Matches text that may contain one level
// of balanced parentheses, so Wikipedia-style "Foo_(bar)" survives. If the
// parentheses are unbalanced it falls back to everything up to the first ")".
// The optional CommonMark title (`[t](url "Title")`) is matched in BOTH raw and
// escaped form: these regexes run on text that has already been through
// escapeHtml (see inlineMarkdownToHtml), where every `"` is `&quot;` - a raw
// `"...` title group could never match and titled links/images degraded to
// literal text.
// The label/alt class excludes `[` as well as `]`: with `[` allowed, a long
// run of "[" with no "]( " made the greedy label consume to the end of the
// text and backtrack one character at a time - O(n²) per render, 40k "[" took
// >1.2s, amplified by the streaming re-renders. Excluding `[` matches
// CommonMark (the inner link of "[a [b](url)" wins, the outer "[" is literal)
// and makes every failed attempt O(1).
// The URL class excludes `[` like the label class, with one exception: a
// MATCHED bracket pair is allowed as a unit (http://[::1]:8080/x - an IPv6
// literal host). With `[` free, "![a](" followed by a long "[" run made the
// URL part consume to the end and backtrack one character at a time - O(n²).
const MD_LINK_URL = String.raw`((?:[^()\[\s]|\([^()\[\s]*\)|\[[^\]\[\s]*\])+|[^)\[\s]+)`;
// Titles in inlineMarkdownToHtml() arrive already HTML-escaped (`"` -> `&quot;`).
// Do not match `&quot;` with `[^"]*`: `&quot;` contains no literal `"`, so a
// greedy `[^"]*` spans across `) ... (` to the last titled link/image on the
// line and swallows everything between them.
const MD_LINK_TITLE = String.raw`(?:\s+(?:"[^"\n]*"|&quot;(?:[^&\n]|&(?!quot;))*&quot;))?`;
const MD_IMAGE_RE = new RegExp(String.raw`!\[([^\]\[]*)\]\(` + MD_LINK_URL + MD_LINK_TITLE + String.raw`\)`, "g");
const MD_LINK_RE = new RegExp(String.raw`\[([^\]\[]+)\]\(` + MD_LINK_URL + MD_LINK_TITLE + String.raw`\)`, "g");

function inlineMarkdownToHtml(text) {
  // Code spans and the generated tags below are swapped for placeholders while
  // the rules run and put back at the end. A placeholder is a private-use
  // character, the index and a second private-use character (U+E000..U+E003),
  // not printable text such as "@@HTMLTAG0@@": a model can write any printable
  // string, and a literal "@@INLINECODE0@@" in a reply used to be replaced by
  // the first code span while the real placeholder stayed in the output.
  // Private-use characters are not Markdown syntax, letters or digits, so no
  // rule below treats them specially, and any that are already in the text are
  // removed first, so the text can never contain a placeholder of its own.
  let s = escapeHtml(text).replace(/[\uE000-\uE003]/g, "");
  const codeToken = (i) => `\uE000${i}\uE001`;
  const tagToken = (i) => `\uE002${i}\uE003`;
  const codeSpans = [];
  // Generated <a>/<img> tags are kept out of the string while the emphasis
  // rules below run. Those rules work on the HTML built so far and would
  // otherwise rewrite characters inside href/src/alt (a URL containing
  // "_next_" or "*a*" gained <em> tags and led to the wrong address).
  const htmlTags = [];
  const stashTag = (html) => {
    const token = tagToken(htmlTags.length);
    htmlTags.push(html);
    return token;
  };
  s = s.replace(/`([^`\n]+)`/g, (_, code) => {
    const token = codeToken(codeSpans.length);
    codeSpans.push(`<code>${code}</code>`);
    return token;
  });

  // Some models return image Markdown in a nested/escaped form such as:
  // ![image]([https://example.com/image.png](https://example.com/image.png))
  // or ![image]\(https://example.com/image.png\).
  // Normalize these common variants before parsing standard Markdown images.
  // INSIDE the cheap-marker guard below and with `[` excluded from the alt
  // class: the old forms ran unconditionally with `[^...]*` classes that
  // allowed `[`, so 80 KB of "![" made the label consume to the end of the
  // text and backtrack one character at a time - O(n²) per render (measured
  // 2.4 s; "![a](" ×20k took 5.1 s).
  const hasImageMarkers = s.includes("](") || s.includes("]\\(");
  if (hasImageMarkers) {
    s = s.replace(
      /!\[([^\]\[]*)\]\(\[([^\]\[]+)\]\((https?:\/\/[^\s)]+)\)\)/gi,
      (_, alt, _displayUrl, realUrl) => `![${alt}](${realUrl})`
    );
    s = s.replace(
      /!\[([^\]\[]*)\]\\\((https?:\/\/[^\s)]+)\\\)/gi,
      (_, alt, src) => `![${alt}](${src})`
    );
  }

  // Markdown images and links. Both rules require the literal sequence "](":
  // skipping them outright when it is absent keeps pathological input (40k "["
  // with no close) at a single indexOf scan instead of a regex sweep. Images
  // run before normal Markdown links so that ![alt](url) is not accidentally
  // consumed as [alt](url). Only allow remote HTTP(S) images and image data
  // URLs.
  // alt is NOT escaped again here: it was captured from text that already
  // went through escapeHtml() above, and escaping twice made alt text with
  // & " < > render as visible entities ("AT&amp;amp;T").
  if (hasImageMarkers) {
    s = s.replace(MD_IMAGE_RE, (_, alt, src) => {
      const rawSrc = decodeUrlEntities(src);
      try {
        const u = new URL(rawSrc, location.href);
        const isHttpImage = ["http:", "https:"].includes(u.protocol);
        const isDataImage = u.protocol === "data:" && /^data:image\/(?:png|jpeg|jpg|gif|webp);/i.test(rawSrc);
        if (!isHttpImage && !isDataImage) return `![${alt}](${src})`;
        const safeSrc = escapeHtml(isDataImage ? rawSrc : u.href);
        return stashTag(`<img src="${safeSrc}" alt="${alt}" loading="lazy" decoding="async">`);
      } catch {
        return `![${alt}](${src})`;
      }
    });

    // Markdown links: only permit safe navigable protocols.
    s = s.replace(MD_LINK_RE, (_, label, href) => {
      const rawHref = decodeUrlEntities(href);
      try {
        const u = new URL(rawHref, location.href);
        if (!["http:", "https:", "mailto:"].includes(u.protocol)) return label;

        // Some models ignore the requested Markdown-image syntax and return
        // [image](https://host/path/file.webp) instead. Treat links whose URL
        // clearly points at an image the worker can actually fetch as images,
        // so the conversation UI still renders the requested image rather than
        // showing a clickable "image" link. SVG is deliberately excluded: the
        // worker refuses SVG by content sniffing (see background.js), so an
        // .svg link converted here could only ever render a permanently
        // failing placeholder - it stays an ordinary link instead.
        const imagePath = u.pathname.toLowerCase();
        const isImageUrl = /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(imagePath);
        if (isImageUrl && (u.protocol === "http:" || u.protocol === "https:")) {
          // label already carries escaped entities (see the escapeHtml above) -
          // escaping again produced "AT&amp;amp;T" style alt text.
          const safeSrc = escapeHtml(u.href);
          return stashTag(`<img src="${safeSrc}" alt="${label}" loading="lazy" decoding="async">`);
        }

        const safeHref = escapeHtml(u.href);
        return `${stashTag(`<a href="${safeHref}" target="_blank" rel="noopener noreferrer">`)}${label}</a>`;
      } catch {
        return label;
      }
    });
  }

  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  // Underscore and asterisk emphasis follow word/arithmetic boundary guards:
  // intraword delimiters are not emphasis, so snake_case identifiers such as
  // foo_bar_baz and arithmetic expressions like 3*4*5 survive rendering
  // instead of becoming foo<em>bar</em>baz or 3<em>4</em>5.
  s = s.replace(/(?<![\p{L}\p{N}])__([^_\n]+)__(?![\p{L}\p{N}])/gu, "<strong>$1</strong>");
  s = s.replace(/(?<![\p{L}\p{N}*])\*(?!\s)([^*\n]*[^*\s])\*(?![\p{L}\p{N}*])/gu, "<em>$1</em>");
  s = s.replace(/(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu, "<em>$1</em>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");

  for (let i = 0; i < codeSpans.length; i++) {
    // A replacer function is required: with a plain replacement string, "$&",
    // "$$", "$`" and "$'" inside the code span would be interpreted as special
    // replacement patterns and corrupt the output (e.g. `$&` in a regex).
    s = s.replace(codeToken(i), () => codeSpans[i]);
  }
  for (let i = 0; i < htmlTags.length; i++) {
    s = s.replace(tagToken(i), () => htmlTags[i]);
  }
  return s;
}

function splitTableRow(line) {
  let str = line.trim();
  if (str.startsWith("|")) {
    str = str.slice(1);
  }
  if (str.endsWith("|")) {
    let backslashes = 0;
    for (let k = str.length - 2; k >= 0 && str[k] === "\\"; k--) {
      backslashes++;
    }
    if (backslashes % 2 === 0) {
      str = str.slice(0, -1);
    }
  }

  const cells = [];
  let current = "";
  let inCode = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];

    if (ch === "\\") {
      if (!inCode && i + 1 < str.length && str[i + 1] === "|") {
        current += "|";
        i++;
        continue;
      }
      current += ch;
      if (!inCode && i + 1 < str.length && str[i + 1] === "`") {
        current += str[i + 1];
        i++;
        continue;
      }
      continue;
    }

    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }

    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }

    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length >= 2 && cells.every((cell) => /^\s*:?-+:?\s*$/.test(cell));
}

// A heading line longer than this is not treated as a heading; it renders as an
// ordinary paragraph. No real title comes close, and it bounds the work done on
// one line (the panel re-renders the whole reply every ~100 ms while
// streaming, and the text can be page content the model repeated).
const MAX_HEADING_LINE_CHARS = 2000;
const WHITESPACE_CHAR_RE = /\s/;
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

// ATX heading: 1-6 "#", whitespace, the text, then an optional closing run of
// "#" that is separated from the text by whitespace. `trimmed` must already be
// trimmed (the caller's `line.trim()`). Returns { level, text } or null.
//
// Hand-written single pass, equivalent to the pattern it replaces,
//   /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/
// which was O(n²) on a heading containing a long run of whitespace: for every
// length the lazy `.+?` tried, `(?:\s+#+)?\s*$` rescanned the rest of the run
// (20k spaces took 1.5 s, 40k took 6 s - while the paragraph of the same
// length took 0 ms). Every index below is visited a constant number of times.
function parseAtxHeading(trimmed) {
  const n = trimmed.length;
  if (n < 3 || n > MAX_HEADING_LINE_CHARS || trimmed.charCodeAt(0) !== 35 /* # */) return null;
  let level = 1;
  while (level < n && trimmed.charCodeAt(level) === 35) level++;
  if (level > 6) return null; // seven "#" are text, not a heading
  let start = level;
  while (start < n && WHITESPACE_CHAR_RE.test(trimmed[start])) start++;
  if (start === level || start === n) return null; // "#text", or nothing after the marker
  let end = n;
  // Closing run: strip it only when it is the tail of the line, made of "#"
  // alone, and preceded by whitespace ("# Title ##", but not "# C#" or "# ###").
  let hashes = n;
  while (hashes > start && trimmed.charCodeAt(hashes - 1) === 35) hashes--;
  if (hashes < n && hashes > start && WHITESPACE_CHAR_RE.test(trimmed[hashes - 1])) {
    end = hashes - 1;
    while (end > start && WHITESPACE_CHAR_RE.test(trimmed[end - 1])) end--;
  }
  const text = trimmed.slice(start, end);
  // The old pattern's `.` never matched a line terminator.
  if (LINE_TERMINATOR_RE.test(text)) return null;
  return { level, text };
}

function markdownToHtml(markdown) {
  const lines = String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  let paragraph = [];
  let listType = null;
  let listItems = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const text = paragraph.join("\n").trim();
    if (text) out.push(`<p>${inlineMarkdownToHtml(text).replace(/\n/g, "<br>")}</p>`);
    paragraph = [];
  };

  const flushList = () => {
    if (!listType || !listItems.length) return;
    // Items carry their indentation and marker type, so nested lists, mixed
    // ordered/unordered nesting and an ordered list's start number survive.
    let html = "";
    const stack = []; // { indent, type }
    const closeTop = () => { html += `</li></${stack.pop().type}>`; };
    for (const item of listItems) {
      while (stack.length && item.indent < stack[stack.length - 1].indent) closeTop();
      const top = stack[stack.length - 1];
      if (!top || item.indent > top.indent) {
        const start = item.type === "ol" && item.num !== 1 ? ` start="${item.num}"` : "";
        html += `<${item.type}${start}><li>`;
        stack.push({ indent: item.indent, type: item.type });
      } else if (top.type !== item.type) {
        closeTop();
        const start = item.type === "ol" && item.num !== 1 ? ` start="${item.num}"` : "";
        html += `<${item.type}${start}><li>`;
        stack.push({ indent: item.indent, type: item.type });
      } else {
        html += "</li><li>";
      }
      html += inlineMarkdownToHtml(item.text).replace(/\n/g, "<br>");
    }
    while (stack.length) closeTop();
    out.push(html);
    listType = null;
    listItems = [];
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      flushParagraph();
      // A blank line ends the list UNLESS the list continues right after it.
      // Markdown (and real LLM output especially) commonly writes "loose"
      // lists with a blank line between items, particularly once an item's
      // text gets long - that's still one list, not a new one for every
      // item. Skip past any run of blank lines to the next real line; only
      // flush if that line isn't another item of the SAME list type
      // (switching from ordered to unordered, or ending the list entirely,
      // still correctly flushes).
      if (listType) {
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j++;
        const nextTrimmed = j < lines.length ? lines[j].trim() : "";
        const nextIndent = j < lines.length ? (lines[j].match(/^[ \t]*/)[0].replace(/\t/g, "    ").length) : 0;
        const continuesSameList =
          (listType === "ol" && /^\d+[.)]\s+/.test(nextTrimmed)) || (listType === "ul" && /^[-+*]\s+/.test(nextTrimmed)) ||
          (nextIndent > 0 && /^(?:\d+[.)]|[-+*])\s+/.test(nextTrimmed));
        if (!continuesSameList) flushList();
      }
      i++;
      continue;
    }

    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      flushParagraph();
      flushList();
      const fence = fenceMatch[1];
      const fenceChar = fence[0];
      const language = trimmed.slice(fence.length).trim().split(/\s+/)[0] || "";
      const codeLines = [];
      i++;
      // CommonMark closing fence: a run of the SAME character, at least as long
      // as the opening one, alone on its line. The old startsWith(fence) check
      // (fence = the first 3 chars) ended a ```` outer fence at an inner ```
      // and swallowed inner-open lines like "```js" as closers.
      const closeRe = new RegExp(`^${fenceChar}{${fence.length},}$`);
      while (i < lines.length && !closeRe.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const langClass = language ? ` class="language-${escapeHtml(language.replace(/[^a-zA-Z0-9_-]/g, ""))}"` : "";
      // Wrapped in .code-block (same idea as .table-wrap below, for a table)
      // so a copy button can be anchored to a container that doesn't itself
      // scroll horizontally - <pre> does, via overflow-x, so a button
      // positioned against <pre> directly would scroll out of view with
      // long lines.
      out.push(`<div class="code-block"><pre><code${langClass}>${escapeHtml(codeLines.join("\n"))}</code></pre></div>`);
      continue;
    }

    const heading = parseAtxHeading(trimmed);
    if (heading) {
      flushParagraph();
      flushList();
      out.push(`<h${heading.level}>${inlineMarkdownToHtml(heading.text)}</h${heading.level}>`);
      i++;
      continue;
    }

    if (/^(---+|\*\*\*+|___+)$/.test(trimmed)) {
      flushParagraph();
      flushList();
      out.push("<hr>");
      i++;
      continue;
    }

    if (trimmed.startsWith(">")) {
      flushParagraph();
      flushList();
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      out.push(`<blockquote>${inlineMarkdownToHtml(quoteLines.join("\n")).replace(/\n/g, "<br>")}</blockquote>`);
      continue;
    }

    // GFM-style tables.
    if (i + 1 < lines.length && line.includes("|") && isTableSeparator(lines[i + 1])) {
      flushParagraph();
      flushList();
      const headers = splitTableRow(line);
      const separator = splitTableRow(lines[i + 1]);
      const aligns = separator.map((cell) => {
        const value = cell.trim();
        if (value.startsWith(":") && value.endsWith(":")) return "center";
        if (value.endsWith(":")) return "right";
        if (value.startsWith(":")) return "left";
        return "";
      });
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      // GFM allows data rows with more cells than the header; keep them
      // instead of silently dropping the extras. Measured with a loop on
      // purpose: a spread (`Math.max(...rows.map(...))`) throws RangeError
      // once the row count passes V8's call-argument limit (~125k rows,
      // reachable within the 1M-char reply cap), and the streaming render has
      // no catch - one huge table killed the whole reply.
      const width = rows.reduce((max, row) => Math.max(max, row.length), headers.length);
      const pad = (row) => Array.from({ length: width }, (_, index) => row[index] || "");
      const cell = (tag, value, index) =>
        `<${tag}${aligns[index] ? ` align="${aligns[index]}"` : ""}>${inlineMarkdownToHtml(value)}</${tag}>`;
      const headHtml = pad(headers).map((value, index) => cell("th", value, index)).join("");
      const bodyHtml = rows
        .map((row) => `<tr>${pad(row).map((value, index) => cell("td", value, index)).join("")}</tr>`)
        .join("");
      out.push(`<div class="table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`);
      continue;
    }

    const ordered = trimmed.match(/^\d+[.)]\s+(.+)$/);
    const unordered = trimmed.match(/^[-+*]\s+(.+)$/);
    if (ordered || unordered) {
      flushParagraph();
      const nextType = ordered ? "ol" : "ul";
      // A different marker type only starts a new list at the top level;
      // deeper (indented) items nest instead.
      if (listType && listType !== nextType && !(listItems.length && line.match(/^[ \t]*/)[0].length > 0)) flushList();
      if (!listType) listType = nextType;
      listItems.push({
        indent: line.match(/^[ \t]*/)[0].replace(/\t/g, "    ").length,
        type: nextType,
        num: ordered ? Number(trimmed.match(/^\d+/)[0]) : 1,
        text: (ordered || unordered)[1],
      });
      i++;
      continue;
    }

    // A non-blank line directly under a list item (an indented continuation
    // or a "lazy" continuation line) belongs to that item. Previously it was
    // pushed onto `paragraph`, which was flushed into the output BEFORE the
    // still-open list, so the text jumped above the list it belonged to.
    if (listType && listItems.length) {
      listItems[listItems.length - 1].text += `\n${trimmed}`;
      i++;
      continue;
    }

    paragraph.push(trimmed);
    i++;
  }

  flushParagraph();
  flushList();
  return out.join("");
}

export { escapeHtml, inlineMarkdownToHtml, markdownToHtml, isTableSeparator, splitTableRow, parseAtxHeading, MAX_HEADING_LINE_CHARS };
