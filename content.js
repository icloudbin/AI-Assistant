// content.js
//
// Extract the current page context, tried in this order:
//   1. Synology MailPlus - a dynamic ExtJS panel; the message body isn't
//      reachable via plain document.body.innerText, and its mail list can
//      be much larger than the extension's page-context
//      limit (handled below).
//   2. Proton Mail - the message body renders inside a sandboxed <iframe>,
//      isolating any script embedded in the email's own HTML from the mail
//      app's origin. innerText never crosses a document/frame boundary, so
//      a generic extractor sees the inbox list and the message header
//      chrome around the iframe, but never the opened email itself, no
//      matter how much of the character limit is left.
//   3. Reader-mode-style article extraction (extractReaderModeArticle,
//      below) - for ordinary pages (articles, blog posts, docs), scores
//      candidate containers by paragraph text vs. link density and keeps
//      only the best-scoring one, stripping nav/header/footer/sidebar/ads/
//      cookie-banner noise out of it first. This is a small original
//      heuristic, not Mozilla's Readability.js: the extension's CSP is
//      script-src 'self' with no bundled third-party libraries anywhere in
//      the project (matching the hand-rolled ZIP/inflate code already in
//      sidepanel.js), so it deliberately stays simple rather than trying to
//      match any specific library's exact scoring. It only ever replaces
//      step 4 below, never steps 1-2, and falls through to step 4 whenever
//      it isn't confident it actually found an article.
//   4. The live tree walked read-only (readVisibleText: hidden/noise subtrees
//      skipped, OPEN shadow roots and slot assignments included), cut at the
//      character limit - used whenever nothing above matches. (This used to be
//      a plain document.body.innerText read; that never crossed a shadow
//      boundary, and shadow-rendered pages came back empty.)
//
// This file is no longer registered in manifest.json content_scripts; it is
// injected on demand from sidepanel.js via chrome.scripting.executeScript
// when the user asks for page context (and again if an earlier instance is
// unreachable, e.g. the extension was reloaded while this tab stayed open). Everything therefore lives inside
// the single aiAssistantPageExtractor() function declaration below:
// re-injecting redeclares that function without error (top-level const/let
// would throw on re-injection), and the extractor closure is pure DOM code
// with no chrome.* calls, so even a closure captured by a stale, orphaned
// script instance still extracts correctly when the live listener below
// invokes it.

function aiAssistantPageExtractor() {

function extractSynologyMailPlus() {
  // A selected/open MailPlus message is represented by an expanded item.
  const message =
    document.querySelector(
      '.syno-mc-message-list .item-wrap.item-expanded'
    ) ||
    document.querySelector(
      '.syno-mc-thread-message-panel .item-wrap.item-expanded'
    ) ||
    document.querySelector(
      '.syno-mc-message-panel .item-wrap.item-expanded'
    );

  if (!message) return null;

  // The actual rendered message content is in .item-detail .body.reset.
  // Prefer this over document.body.innerText so the large mail list does not
  // consume the context limit before the message body is reached.
  const body =
    message.querySelector('.item-detail .body.reset') ||
    message.querySelector('.body.reset');

  if (!body) return null;

  const bodyText = (body.innerText || body.textContent || '').trim();
  if (!bodyText) return null;

  const subject =
    message.querySelector('.item-title .body-preview')?.innerText?.trim() ||
    message.querySelector('.subject')?.innerText?.trim() ||
    '';

  // Fallback lookups match a class *word* ("mail-to", "to-list"), never a mere
  // substring: [class*="to"] also matches "button", "bottom", "toolbar" and
  // returned arbitrary page text (sometimes the whole message) as the recipient.
  const byClassWord = (word) => {
    const re = new RegExp(`(?:^|[\\s_-])${word}(?:$|[\\s_-])`, 'i');
    return Array.from(message.querySelectorAll('[class]')).find((el) => re.test(el.getAttribute('class') || ''));
  };

  const sender =
    message.querySelector('.from')?.innerText?.trim() ||
    byClassWord('from')?.innerText?.trim() ||
    '';

  const recipient =
    message.querySelector('.to')?.innerText?.trim() ||
    byClassWord('to')?.innerText?.trim() ||
    '';

  // Put the message metadata before the body. This gives the model an
  // unambiguous representation of the email currently being displayed.
  const parts = [];
  if (subject) parts.push(`Subject: ${subject}`);
  if (sender) parts.push(`From: ${sender}`);
  if (recipient) parts.push(`To: ${recipient}`);
  parts.push(`Email body:\n${bodyText}`);

  return {
    source: 'synology-mailplus',
    title: document.title,
    url: location.href,
    text: capPageText(parts.join('\n\n')),
  };
}

// A selected/open Proton Mail message renders its body inside
// iframe[data-testid="content-iframe"] (sandbox="allow-same-origin ..."
// deliberately without allow-scripts, so anything embedded in the email's
// HTML can't execute - but allow-same-origin keeps the iframe's origin
// matching the parent's, so contentDocument is reachable from here; the
// try/catch below is only a safety net in case that ever changes).
// A conversation can have more than one message expanded at once, each
// with its own such iframe; data-subject is set individually per iframe, so
// pairing a subject to the right body doesn't depend on assuming a document
// order.
function extractProtonMail() {
  const iframes = document.querySelectorAll('iframe[data-testid="content-iframe"]');
  if (!iframes.length) return null;

  const bodies = [];
  for (const iframe of iframes) {
    let frameDoc;
    try {
      frameDoc = iframe.contentDocument;
    } catch (err) {
      continue; // cross-origin or otherwise inaccessible - skip, don't throw
    }
    const bodyText = (frameDoc?.body?.innerText || '').trim();
    if (!bodyText) continue;
    const subject = iframe.getAttribute('data-subject');
    bodies.push(subject ? `Subject: ${subject}\n${bodyText}` : bodyText);
  }
  if (!bodies.length) return null;

  // From/To live in the message header, outside the iframe. Best-effort only
  // (for the currently expanded message) - if Proton's markup doesn't match,
  // this returns '' and the caller just omits that line; it never blocks the
  // body extraction above, which is the actual bug being fixed here.
  const headerValue = (containerTestId) => {
    const container = document.querySelector(`[data-testid="${containerTestId}"]`);
    if (!container) return '';
    const names = Array.from(container.querySelectorAll('[data-testid="recipient-label"]')).map((el) => el.textContent.trim());
    const addresses = Array.from(container.querySelectorAll('[data-testid="recipient-address"]')).map((el) => el.textContent.trim());
    if (!names.length && !addresses.length) return '';
    return names.map((name, i) => `${name} ${addresses[i] || ''}`.trim()).join(', ');
  };

  const parts = [];
  const from = headerValue('message-header-expanded:From');
  const to = headerValue('message-header-expanded:To');
  if (from) parts.push(`From: ${from}`);
  if (to) parts.push(`To: ${to}`);
  parts.push(`Email body:\n${bodies.join('\n\n---\n\n')}`);

  return {
    source: 'proton-mail',
    title: document.title,
    url: location.href,
    text: capPageText(parts.join('\n\n')),
  };
}

// Keep enough text to cover a complete ordinary webpage instead of keeping
// only its first screenful. The former 20,000-character limit regularly cut
// off content lower on ecommerce pages (including Amazon product bullets),
// before it could reach the model. 120,000 characters is about 30,000 English
// tokens: large enough for a full product page while still leaving room for
// the user's question, instructions, and conversation history.
// Must equal MAX_PAGE_CONTEXT_CHARS in models.js. This file is injected with
// chrome.scripting.executeScript as a classic script, so it cannot import that
// module; scripts/check-package.mjs fails if the two values differ.
const PAGE_CONTEXT_CHAR_LIMIT = 120000;

// Set whenever extracted text had to be cut at PAGE_CONTEXT_CHAR_LIMIT during the
// current extraction. It travels with the result as `truncated: true` so that
// the translation path can tell the user the rest of the page was not translated
// (a cut that nobody hears about silently drops the end of the page).
let pageTextTruncated = false;

// Classic content script: cannot import models.js, so keep the same safe
// UTF-16-to-code-point cut used by the module-side truncation paths.
function cutAtCodePointBoundary(text, max) {
  const value = String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(max) || 0));
  if (value.length <= limit) return value;
  let end = limit;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return value.slice(0, end);
}

function capPageText(text) {
  if (text.length <= PAGE_CONTEXT_CHAR_LIMIT) return text;
  pageTextTruncated = true;
  return cutAtCodePointBoundary(text, PAGE_CONTEXT_CHAR_LIMIT);
}
const PAGE_IMAGE_URL_LIMIT = 8;
const PAGE_IMAGE_MIN_DIMENSION = 120;
const PAGE_IMAGE_MIN_AREA = 12000;
const PAGE_IMAGE_NOISE_RE = /(?:^|[-_./])(?:ad|ads|advert|advertisement|banner|avatar|icon|logo|pixel|tracking|spacer)(?:[-_./]|$)/i;

// Returns a bounded list of meaningful visible <img> sources. The actual
// image bytes are fetched later in the page's own context
// (chrome.scripting.executeScript, see page-images.js), where fetch() is
// subject to the page's own CORS rules - sources that refuse cross-origin
// reads are skipped and reported to the user. CSS backgrounds and
// private/cookie-authenticated resources are deliberately not collected.
function extractPageImageUrls() {
  const urls = [];
  const seen = new Set();
  for (const img of document.images) {
    if (!img || img.getAttribute('aria-hidden') === 'true') continue;
    const style = getComputedStyle(img);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;

    const rect = img.getBoundingClientRect();
    const width = Math.max(img.naturalWidth || 0, img.width || 0, Math.round(rect.width));
    const height = Math.max(img.naturalHeight || 0, img.height || 0, Math.round(rect.height));
    if (Math.max(width, height) < PAGE_IMAGE_MIN_DIMENSION || width * height < PAGE_IMAGE_MIN_AREA) continue;

    const raw = img.currentSrc || img.dataset.src || img.dataset.original || img.dataset.lazySrc || img.src || '';
    let url;
    try {
      url = new URL(raw, location.href);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol)) continue;
    const hint = `${url.pathname} ${img.className || ''} ${img.id || ''}`;
    if (PAGE_IMAGE_NOISE_RE.test(hint) || seen.has(url.href)) continue;
    seen.add(url.href);
    urls.push(url.href);
    if (urls.length >= PAGE_IMAGE_URL_LIMIT) break;
  }
  return urls;
}

// Capture the currently visible values of ordinary form controls alongside
// readable page text. The article text walker intentionally skips input,
// select and textarea elements because their values are properties, not text
// nodes; without this pass, an enabled page-reading request could omit the
// actual information a user entered into a web form.
//
// What is NEVER captured, because it is a secret or a one-time credential
// rather than "what the form says": password and hidden controls, one-time
// codes and PINs, card security codes, captcha and security answers - told by
// control type, by an autocomplete token (on the control or on its form), by
// what the field is called (name, id, label, placeholder ...) or by a
// password manager's "ignore" marker. Search boxes are left out too: what was
// typed there is a query, not form content. The privacy filter
// (background.js) remains the safety net for everything else, and a Fact
// Check does not receive this block at all (see excludeFormFields).
const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
  "current-password", "new-password", "one-time-code",
  "cc-csc", "cc-number", "cc-exp", "cc-exp-month", "cc-exp-year",
]);
// What a field is CALLED when its value is a secret or a one-time credential.
// The name is first turned into a word list ("otpInput", "cc-Number" and
// "security_code" all become separate words), so the Latin alternatives are
// whole words and never match inside "shipping" or "pinterest".
const SENSITIVE_FIELD_NAME_RE = /(?:^| )(?:pin|pincode|otp|passcode|passwd|pwd|password|cvv|cvc|csc|cid|ccv|ssn|captcha|mfa|2fa|security code|security answer|secret answer|verification code|verification value|auth code|authentication code|login code|one time(?: code| password| pass| pin)?|mot de passe|motdepasse|contrase[nñ]a|maiden|code de sécurité|code de vérification|código de seguridad|セキュリティコード)(?: |$)|密码|口令|验证码|校验码|动态码|动态密码|支付密码|安全码|安全问题|保密答案|暗証|認証コード|パスワード|ワンタイム/;
function isSensitiveFieldName(raw) {
  const called = String(raw ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^a-z0-9\u0080-\uffff]+/gi, " ")
    .toLowerCase();
  return SENSITIVE_FIELD_NAME_RE.test(called);
}

function isSensitiveControl(el, type) {
  // What the field is called: its own names, its form's, and its label's.
  const labels = Array.from(el.labels || []);
  const labelText = labels.length
    ? labels.map((label) => label.textContent || "").join(" ")
    : (el.closest("label")?.textContent || "");
  const called = [
    el.name, el.id, el.getAttribute("autocomplete"), el.form?.getAttribute?.("autocomplete"),
    el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title"),
    el.getAttribute("data-testid"), String(labelText || "").slice(0, 120),
  ].filter(Boolean).join(" ");
  if (isSensitiveFieldName(called)) return true;
  const autocompleteTokens = String(el.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/).filter(Boolean)
    .concat(String(el.form?.getAttribute?.("autocomplete") || "").toLowerCase().split(/\s+/).filter(Boolean));
  if (autocompleteTokens.some((tok) => SENSITIVE_AUTOCOMPLETE_TOKENS.has(tok))) return true;
  // A numeric field of at most six characters is a PIN or a one-time code in
  // practice, whatever the site named it.
  if ((type === "text" || type === "tel" || type === "number") && el.inputMode === "numeric" && el.maxLength >= 0 && el.maxLength <= 6) return true;
  // Password managers mark fields they must never fill or remember.
  return Boolean(el.closest("[data-lpignore='true'], [data-1p-ignore], [data-bwignore]"));
}

function extractVisibleFormFields() {
  if (!document.body) return "";
  const controlSelector = "input, textarea, select, [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only'], [role='textbox'], [role='combobox'], [role='checkbox'], [role='radio']";
  const controls = [];
  const seenControls = new Set();
  const collectControls = (root, depth = 0) => {
    if (!root || depth > EXTRACT_MAX_DEPTH) return;
    for (const el of root.querySelectorAll(controlSelector)) {
      if (!seenControls.has(el)) {
        seenControls.add(el);
        controls.push(el);
      }
    }
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) collectControls(el.shadowRoot, depth + 1);
    }
  };
  collectControls(document.body);
  const lines = [];
  const seen = new Set();
  const hiddenByStyle = (el) => {
    if (el.closest("[hidden], [aria-hidden='true']")) return true;
    // One style query: checkVisibility() (Chrome 105+) already covers
    // display:none and opacity:0 on the element and on its ancestors, and
    // visibility on the element (it is inherited). The computed-style checks
    // are only the fallback for a browser without it.
    if (typeof el.checkVisibility === "function") {
      try {
        return !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      } catch {
        return true;
      }
    }
    try {
      const style = getComputedStyle(el);
      return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || Number(style.opacity) === 0;
    } catch {
      return true;
    }
  };
  const clean = (value, max = 2000) => cutAtCodePointBoundary(String(value ?? "").replace(/[\t\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim(), max);
  const labelFor = (el) => {
    const rootNode = typeof el.getRootNode === "function" ? el.getRootNode() : document;
    const labelledBy = clean(el.getAttribute("aria-labelledby"))
      .split(" ").filter(Boolean).map((id) => rootNode?.getElementById?.(id)?.innerText || document.getElementById(id)?.innerText || "").filter(Boolean).join(" ");
    const labels = Array.from(el.labels || []).map((label) => label.innerText || label.textContent || "").join(" ");
    const wrapping = el.closest("label")?.innerText || "";
    return clean(el.getAttribute("aria-label") || labelledBy || labels || wrapping || el.getAttribute("title") || el.getAttribute("placeholder") || el.name || el.id || "Unlabelled field", 240);
  };
  for (const el of controls) {
    if (!el || hiddenByStyle(el)) continue;
    const tag = el.localName;
    const type = tag === "input" ? String(el.type || "text").toLowerCase() : tag;
    if (["hidden", "password", "file", "submit", "button", "reset", "image", "search"].includes(type)) continue;
    // A search box (also the common ARIA spellings and a search landmark).
    if (el.getAttribute("role") === "searchbox" || el.closest("[role='search']")) continue;
    if (isSensitiveControl(el, type)) continue;
    let value = "";
    if (type === "checkbox" || type === "radio" || el.getAttribute("role") === "checkbox" || el.getAttribute("role") === "radio") {
      if (!el.checked && el.getAttribute("aria-checked") !== "true") continue;
      value = el.value || el.getAttribute("aria-label") || "checked";
    } else if (tag === "select") {
      value = Array.from(el.selectedOptions || []).map((option) => option.textContent || option.label || option.value).join(", ");
    } else if (tag === "textarea" || tag === "input") {
      value = el.value;
    } else {
      value = el.innerText || el.textContent || el.getAttribute("aria-valuetext") || el.getAttribute("aria-valuenow") || "";
    }
    value = clean(value);
    if (!value) continue;
    const label = labelFor(el);
    const key = `${label.toLowerCase()}|${value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- ${label}: ${value}`);
    if (lines.length >= 100) break;
  }
  return lines.length ? `VISIBLE FORM FIELDS:\n${lines.join("\n")}` : "";
}

// `formFields`: the form-fields block for this capture. extractPageContent()
// reads it ONCE per capture and passes it to whichever extractor returns - as
// "" when the capture must not carry form values (a Fact Check, see
// excludeFormFields). Undefined reads it now.
function withPageImages(result, formFields = undefined) {
  if (!result) return null;
  let block = formFields === undefined ? extractVisibleFormFields() : formFields;
  // Keep form context bounded and reserve room for it even when the article
  // itself reaches the page-text cap. Form values are often the key context
  // needed to explain a web form, so they must not be silently cut off at EOF.
  if (block.length > 20000) {
    block = cutAtCodePointBoundary(block, 20000);
    pageTextTruncated = true;
  }
  const baseText = String(result.text || "");
  const baseTextLimit = Math.max(0, PAGE_CONTEXT_CHAR_LIMIT - (block ? block.length + 2 : 0));
  let pageText = baseText;
  if (baseText.length > baseTextLimit) {
    pageTextTruncated = true;
    pageText = cutAtCodePointBoundary(baseText, baseTextLimit);
  }
  const text = [pageText, block].filter(Boolean).join("\n\n");
  return {
    ...result,
    text,
    imageUrls: extractPageImageUrls(),
    ...(pageTextTruncated ? { truncated: true } : {}),
  };
}

// A result only counts as a usable "article" if it clears this much text -
// otherwise extractReaderModeArticle() returns null and the caller falls
// through to the plain innerText fallback. Also the minimum before a
// candidate element is scored at all (see readerModeScore).
const READER_MODE_MIN_TEXT_LENGTH = 200;

// A candidate whose text is more than half link text is treated as a
// navigation/link-list block (a menu, a "related articles" rail, a tag
// cloud) rather than an article, regardless of its raw length.
const READER_MODE_MAX_LINK_DENSITY = 0.5;

// A single article page rarely has more than a handful of elements matching
// candidateSelector below. Far more than that (a forum thread, a listing
// page with one ".content" div per row) means candidateSelector isn't
// picking out "the article" at all - bail out rather than cloning and
// scoring dozens of subtrees for no benefit.
const READER_MODE_MAX_CANDIDATES = 60;

// Tag names that are never the article itself and are always stripped out
// of a candidate before it's scored or its text is read. <form> is NOT in this
// list on purpose: ASP.NET WebForms, JSF and Struts pages wrap the whole page
// (header, article, footer) in a single <form>, so treating every form as
// chrome emptied those pages. Forms are classified in readerModeClassifyNoise().
const READER_MODE_NOISE_TAGS = new Set([
  'nav', 'header', 'footer', 'aside', 'script', 'style', 'noscript',
  'iframe', 'button', 'svg',
]);

// Cheap pre-filter: an id/class that could be noise contains one of these
// substrings. Only elements that pass it are tokenised and checked against the
// word lists below, so the common case costs a single regex test.
const READER_MODE_NOISE_PATTERN =
  /nav|menu|sidebar|footer|header|comment|cookie|consent|banner|subscribe|newsletter|popup|modal|overlay|social|share|related|widget|breadcrumb|pagination|pager|advert|sponsor|promo|masthead|skip-link/i;

// id/class are split into whole words (camelCase, '-', '_' and digits are word
// boundaries) and compared against these sets. The old substring match flagged
// "shared-content", "unrelated", "commentary" or "headline-news" as chrome.
//
// STRONG words mark chrome whatever it contains.
const READER_MODE_STRONG_NOISE_WORDS = new Set([
  'comment', 'comments', 'commentlist', 'cookie', 'cookies', 'consent',
  'banner', 'banners', 'subscribe', 'newsletter', 'newsletters', 'popup',
  'popups', 'modal', 'modals', 'overlay', 'overlays', 'social', 'share',
  'shares', 'sharing', 'related', 'widget', 'widgets', 'breadcrumb',
  'breadcrumbs', 'pagination', 'pager', 'advert', 'adverts', 'advertisement',
  'advertisements', 'sponsor', 'sponsors', 'sponsored', 'promo', 'promos',
  'promoted', 'promotion', 'promotions', 'masthead',
]);
// LAYOUT words describe where a block sits ("has-sidebar", "post-header-wrapper",
// "content-with-sidebar") and are routinely put on wrappers around the real
// content. Such an element is chrome unless it holds most of the page's text.
const READER_MODE_LAYOUT_NOISE_WORDS = new Set([
  'nav', 'navbar', 'navigation', 'mainnav', 'topnav', 'sidenav', 'subnav',
  'sitenav', 'menu', 'menus', 'sidebar', 'sidebars', 'header', 'headers',
  'footer', 'footers',
]);
const READER_MODE_SKIP_LINK_PATTERN = /skip[-_]?link/i;

// A layout-named element or a <form> counts as the page's content, not chrome,
// when its non-link text is at least this share of the whole page's.
const READER_MODE_MAIN_PROSE_SHARE = 0.5;

// Classification results and the page-wide text length are computed lazily and
// cached for one extraction run (reset at the start of extractPageContent()).
let readerModeNoiseCache = new WeakMap();
let readerModeProseCache = new WeakMap();
let readerModeMeasureCache = new WeakMap();
let mdBlockDescendantCache = new WeakMap();
let readerModePageProse = -1;
// Cap the total number of nodes scored in one extraction. A page with many
// nested candidates could otherwise make findReaderModeBestEl() do
// O(candidates x subtree) work on the tab's main thread.
const READER_MODE_MAX_SCORED_NODES = 250000;
let readerModeScoredNodes = 0;

function resetReaderModeCache() {
  readerModeNoiseCache = new WeakMap();
  readerModeProseCache = new WeakMap();
  readerModeMeasureCache = new WeakMap();
  mdBlockDescendantCache = new WeakMap();
  readerModePageProse = -1;
  readerModeScoredNodes = 0;
}

// Length of the text in el's subtree that is not inside a link. Scripts,
// styles and other non-rendered tags are left out. Deliberately does not call
// readerModeIsNoise(): it is what readerModeIsNoise() uses to decide.
function readerModeProseLength(el) {
  const cached = readerModeProseCache.get(el);
  if (cached !== undefined) return cached;
  let length = 0;
  const walk = (node, inLink, depth) => {
    for (const c of composedChildren(node)) {
      if (c.nodeType === 3) {
        if (!inLink) length += c.nodeValue.trim().length;
      } else if (c.nodeType === 1 && depth < EXTRACT_MAX_DEPTH && !VISIBLE_TEXT_SKIP_TAGS.has(c.localName)) {
        walk(c, inLink || c.localName === 'a', depth + 1);
      }
    }
  };
  walk(el, false, 0);
  readerModeProseCache.set(el, length);
  return length;
}

function readerModeHoldsMostOfPage(el) {
  if (readerModePageProse < 0) {
    readerModePageProse = document.body ? readerModeProseLength(document.body) : 0;
  }
  const own = readerModeProseLength(el);
  return own >= READER_MODE_MIN_TEXT_LENGTH && own >= readerModePageProse * READER_MODE_MAIN_PROSE_SHARE;
}

function readerModeNameWords(signature) {
  return signature.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean);
}

function readerModeClassifyNoise(el) {
  // A modal overlay (consent bar, sign-in prompt) is chrome unless it holds
  // most of the page's text - unnamed fixed overlays leaked their text into
  // the extraction (round-17 #18). Same rule as <form> below.
  if (el.getAttribute?.('role') === 'dialog' || el.getAttribute?.('aria-modal') === 'true') {
    return !readerModeHoldsMostOfPage(el);
  }
  if (el.localName === 'form') {
    // A site-search box is chrome; any other form is chrome unless it is the
    // page (a form-wrapped page, or a form that is the main content).
    if (el.getAttribute('role') === 'search') return true;
    return !readerModeHoldsMostOfPage(el);
  }
  const signature = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
  if (!READER_MODE_NOISE_PATTERN.test(signature)) return false;
  if (READER_MODE_SKIP_LINK_PATTERN.test(signature)) return true;
  const words = readerModeNameWords(signature);
  if (words.some((w) => READER_MODE_STRONG_NOISE_WORDS.has(w))) return true;
  if (words.some((w) => READER_MODE_LAYOUT_NOISE_WORDS.has(w))) return !readerModeHoldsMostOfPage(el);
  return false;
}

function readerModeIsNoise(el) {
  if (!el.tagName) return false;
  if (READER_MODE_NOISE_TAGS.has(el.tagName.toLowerCase())) return true;
  let noise = readerModeNoiseCache.get(el);
  if (noise === undefined) {
    noise = readerModeClassifyNoise(el);
    readerModeNoiseCache.set(el, noise);
  }
  return noise;
}

// Page DOMs are never modified or duplicated while extracting. Everything
// below only READS the live tree. The previous implementation cloned
// document.body (or the article container) and attached the clone to the live
// page for a moment to get layout-aware innerText. That fired page
// MutationObservers (breaking some SPAs and tripping anti-tamper/anti-bot
// scripts), briefly duplicated every id on the page, could re-trigger media
// and resource loading, and forced a full-page reflow on large documents.

// Nesting guard for the recursive walks below; real pages are far shallower.
const EXTRACT_MAX_DEPTH = 600;

// textContent of `root` with noise subtrees left out - the same text the old
// "clone, strip noise, read textContent" sequence produced, without the clone.
// The root itself is never treated as noise.
function textContentWithoutNoise(root) {
  let text = '';
  const walk = (node, depth) => {
    for (const c of composedChildren(node)) {
      if (c.nodeType === 3) text += c.nodeValue;
      else if (c.nodeType === 1 && depth < EXTRACT_MAX_DEPTH && !readerModeIsNoise(c)) walk(c, depth + 1);
    }
  };
  walk(root, 0);
  return text;
}

// Elements whose contents are never part of the readable page text.
const VISIBLE_TEXT_SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'head', 'title', 'meta', 'link',
  'canvas', 'object', 'embed', 'video', 'audio', 'iframe', 'svg', 'textarea',
]);

// The children a READER sees, not the children the DOM tree exposes: a shadow
// host renders its SHADOW tree (its light-DOM children appear only where a
// <slot> assigns them, and a slot with nothing assigned shows its fallback
// content). Walking childNodes alone therefore sees NOTHING on a
// shadow-rendered page (Reddit shreddit, most web-component sites): the walk
// returned empty text and every capture of such a page failed. document.body
// .innerText does not cross the boundary either - probed in Chromium: a page
// whose whole article sits in an open shadow root has an EMPTY
// body.innerText, while the shadow tree's textContent has it all.
// A CLOSED shadow root is unreachable by design (element.shadowRoot is null);
// its host keeps whatever light-DOM text it has, exactly as before.
function composedChildren(el) {
  if (el.localName === 'slot') {
    // assignedNodes({ flatten: true }) follows nested slots to the real nodes
    // (assignedNodes() alone stops at an intermediate slot). Empty result =
    // nothing was assigned, so the fallback children are what renders.
    try {
      const assigned = el.assignedNodes ? el.assignedNodes({ flatten: true }) : null;
      if (assigned && assigned.length) return assigned;
    } catch (err) { /* fall through to the fallback content */ }
    return el.childNodes;
  }
  if (el.shadowRoot) return el.shadowRoot.childNodes;
  return el.childNodes;
}

// Read-only stand-in for element.innerText on a noise-stripped copy. Walks the
// live tree and emulates the parts of innerText that matter for reading:
// elements that are display:none (any cause - [hidden], CSS classes) or
// visibility:hidden are left out, block-level elements start and end a line
// (<p> a blank line), <br> is a newline, table cells are tab-separated, and
// whitespace is collapsed unless the element is preformatted. Noise elements
// (see readerModeIsNoise) are skipped. Nothing is cloned, inserted, or modified.
function readVisibleText(root, { filterNoise = true, skipElements = null } = {}) {
  const items = []; // text tokens ({ text, pre }) and required-line-break counts (numbers)
  const pushBreak = (n) => {
    const last = items.length - 1;
    if (last >= 0 && typeof items[last] === 'number') {
      if (items[last] < n) items[last] = n;
    } else {
      items.push(n);
    }
  };

  const isDefinitelyHidden = (el) => {
    if (el.hasAttribute?.('hidden') || el.style?.display === 'none') return true;
    // A <slot> has no box of its own (display: contents, 0x0), so it always
    // looks hidden - while the content it renders (the assigned light-DOM
    // nodes, or the fallback children) is very much visible. Judge those
    // nodes, never the slot element itself.
    if (el.localName === 'slot') return false;
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: false })) return true;
      } catch {}
    } else if (el !== document.body && el !== document.documentElement && el.offsetParent === null && el.offsetWidth === 0 && el.offsetHeight === 0 && el.style?.position !== 'fixed') {
      try {
        if (getComputedStyle(el).position !== 'fixed') return true;
      } catch {
        return true;
      }
    }
    return false;
  };

  const walk = (el, depth) => {
    if (skipElements?.has(el)) return;
    // A shadow host renders its shadow tree: its own inline box is not what is
    // on screen, so a host whose shadow root exists is walked through it
    // (composedChildren) instead of being pruned on its own geometry.
    if (!el.shadowRoot && isDefinitelyHidden(el)) return;
    const style = getComputedStyle(el);
    const display = style.display;
    if (display === 'none') return;
    const visible = style.visibility === 'visible';
    const ws = style.whiteSpace;
    const preserve = ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces';
    const preLine = ws === 'pre-line';
    const isBlock = display !== 'inline' && display !== 'contents' && display !== 'table-cell' &&
      !display.startsWith('inline') && !display.startsWith('ruby');
    const breakCount = el.localName === 'p' ? 2 : 1;
    const closedDetails = el.localName === 'details' && !el.open;

    if (isBlock && visible) pushBreak(breakCount);
    for (const c of composedChildren(el)) {
      if (c.nodeType === 3) {
        if (!visible || closedDetails) continue;
        let text = c.nodeValue;
        if (!preserve) {
          text = preLine
            ? text.replace(/[ \t\f\r]*\n[ \t\f\r]*/g, '\n').replace(/[ \t\f\r]+/g, ' ')
            : text.replace(/[ \t\n\r\f]+/g, ' ');
        }
        if (text) items.push({ text, pre: preserve });
      } else if (c.nodeType === 1) {
        if (skipElements?.has(c)) continue;
        const tag = c.localName;
        if (VISIBLE_TEXT_SKIP_TAGS.has(tag) || (filterNoise && readerModeIsNoise(c))) continue;
        // The body of a collapsed <details> is not rendered; only <summary> is.
        if (closedDetails && tag !== 'summary') continue;
        if (tag === 'br') {
          if (visible && !isDefinitelyHidden(c)) items.push({ text: '\n', pre: true });
        } else if (depth < EXTRACT_MAX_DEPTH) {
          walk(c, depth + 1);
        }
      }
    }
    if (isBlock && visible) pushBreak(breakCount);
    else if (display === 'table-cell' && visible && el.nextElementSibling) items.push({ text: '\t', pre: true });
  };
  walk(root, 0);

  // Assemble: adjacent line-break requirements merge to the largest one,
  // leading/trailing breaks are dropped, and collapsible spaces never start a
  // line, end a line, or double up across element boundaries. Built from an
  // array of parts with the last character tracked separately: re-scanning or
  // re-flattening one ever-growing string for every token is quadratic and took
  // seconds on very large pages.
  const parts = [];
  let last = ''; // last character emitted ('' while nothing has been emitted)
  const trimTrailingSpaces = () => {
    while (parts.length) {
      const part = parts[parts.length - 1];
      let end = part.length;
      while (end > 0 && part.charCodeAt(end - 1) === 32) end--;
      if (end === part.length) break;
      if (end === 0) parts.pop();
      else { parts[parts.length - 1] = part.slice(0, end); break; }
    }
    const tail = parts[parts.length - 1];
    last = tail ? tail[tail.length - 1] : '';
  };
  let pending = 0;
  for (const item of items) {
    if (typeof item === 'number') {
      if (item > pending) pending = item;
      continue;
    }
    let text = item.text;
    if (!item.pre && (!last || pending || last === ' ' || last === '\n' || last === '\t')) text = text.replace(/^ +/, '');
    if (!text) continue;
    if (pending && last) {
      trimTrailingSpaces();
      parts.push('\n'.repeat(pending));
    } else if (item.pre && text.startsWith('\n')) {
      trimTrailingSpaces();
    }
    pending = 0;
    parts.push(text);
    last = text[text.length - 1];
  }
  return parts.join('');
}

// Cheap text/link measurement (no layout/reflow needed), used only to score and
// compare candidates against each other. Reads the live tree directly and skips
// noise subtrees, so nothing is cloned and the live page is never affected.
function readerModeMeasure(root) {
  const cached = readerModeMeasureCache.get(root);
  if (cached) return cached;
  if (readerModeScoredNodes > READER_MODE_MAX_SCORED_NODES) {
    return { textLength: 0, linkDensity: 1, longParagraphCount: 0 };
  }
  let linkText = '';
  let longParagraphCount = 0;
  let budgetHit = false;
  const walk = (node, inLink, depth) => {
    if (budgetHit) return '';
    let own = '';
    for (const c of composedChildren(node)) {
      if (c.nodeType === 3) {
        own += c.nodeValue;
      } else if (c.nodeType === 1 && depth < EXTRACT_MAX_DEPTH && !readerModeIsNoise(c)) {
        if (++readerModeScoredNodes > READER_MODE_MAX_SCORED_NODES) {
          budgetHit = true;
          return '';
        }
        const isLink = c.localName === 'a';
        const sub = walk(c, inLink || isLink, depth + 1);
        own += sub;
        if (budgetHit) break;
        if (isLink && !inLink) linkText += sub;
        if (c.localName === 'p' && sub.trim().length > 40) longParagraphCount++;
      }
    }
    return own;
  };
  const raw = walk(root, false, 0);
  if (budgetHit) {
    const aborted = { textLength: 0, linkDensity: 1, longParagraphCount: 0 };
    readerModeMeasureCache.set(root, aborted);
    return aborted;
  }
  const text = raw.replace(/\s+/g, ' ').trim();
  linkText = linkText.replace(/\s+/g, ' ').trim();
  const linkDensity = text.length ? linkText.length / text.length : 1;
  const result = { textLength: text.length, linkDensity, longParagraphCount };
  readerModeMeasureCache.set(root, result);
  return result;
}

// Returns a numeric score, or null if root fails the minimum bar outright
// (too short, or too link-dense to plausibly be an article).
function readerModeScore(root) {
  const m = readerModeMeasure(root);
  if (m.textLength < READER_MODE_MIN_TEXT_LENGTH) return null;
  if (m.linkDensity > READER_MODE_MAX_LINK_DENSITY) return null;

  let score = m.textLength * (1 - m.linkDensity) + m.longParagraphCount * 50;
  const tag = root.tagName.toLowerCase();
  if (tag === 'article') score += 500;
  if (tag === 'main' || root.getAttribute('role') === 'main') score += 300;
  if (/\b(article|post|entry|story|content|main)\b/i.test(`${root.id || ''} ${root.className || ''}`)) {
    score += 200;
  }
  return score;
}

// Finds the best-scoring "article-shaped" container on the page and returns
// its cleaned text, or null if nothing scores well enough to be confident -
// the caller then falls through to the plain innerText fallback exactly as
// it did before this function existed.


// Reddit uses custom <shreddit-post> and <shreddit-comment> elements.
// The main post has its article body inside the post element itself;
// comments are separate custom elements. Handle this before generic
// reader-mode heuristics so a comment is never mistaken for the article.
function extractRedditArticle() {
  const host = String(location.hostname || '').toLowerCase();
  // One pattern covers old.reddit.com too: that host also ends in reddit.com.
  if (!/(^|\.)reddit\.com$/.test(host)) {
    return null;
  }

  const post = document.querySelector('shreddit-post[id^="t3_"], shreddit-post[post-type], shreddit-post');
  if (!post) return null;

  const title =
    String(post.getAttribute('post-title') || '').trim() ||
    (post.querySelector('h1[slot="title"], h1[id^="post-title-"], h1')?.innerText || '').replace(/\s+/g, ' ').trim() ||
    document.title;

  // IMPORTANT: scope body lookup to the main shreddit-post element.
  // Do not use document.querySelector('.md') because Reddit comments also
  // use .md and would otherwise be selected instead of the main post.
  const bodySelectors = [
    'shreddit-post-text-body .md[property="schema:articleBody"]',
    'shreddit-post-text-body [property="schema:articleBody"]',
    'shreddit-post-text-body .md',
    '[slot="text-body"] .md[property="schema:articleBody"]',
    '[slot="text-body"] [property="schema:articleBody"]',
    'div.md[property="schema:articleBody"]',
  ];

  let bodyEl = null;
  for (const selector of bodySelectors) {
    const el = post.querySelector(selector);
    const text = (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
    if (text) {
      bodyEl = el;
      break;
    }
  }

  // Some Reddit layouts expose the body through a direct text-body slot.
  if (!bodyEl) {
    const slotBody = post.querySelector('[slot="text-body"]');
    const text = (slotBody?.innerText || slotBody?.textContent || '').replace(/\s+/g, ' ').trim();
    if (text) bodyEl = slotBody;
  }

  if (!bodyEl) return null;

  const articleText = (bodyEl.innerText || bodyEl.textContent || '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!articleText) return null;

  const parts = [];
  if (title) parts.push(`MAIN ARTICLE TITLE:\n${title}`);
  parts.push(`MAIN ARTICLE:\n${articleText}`);

  // Add comments only after the main article. Scope the lookup to comments
  // and never let comment content participate in main-post selection.
  const comments = [];
  const seen = new Set();
  let commentChars = 0;
  for (const comment of Array.from(document.querySelectorAll('shreddit-comment'))) {
    if (seen.has(comment)) continue;
    seen.add(comment);

    // Skip comments that are clearly promoted/advertising containers. "ad" must
    // be a whole word in the id/test-id: the old [id*="ad"] substring match also
    // hit ids such as "thread", "header" or "loaded" and silently dropped real
    // comments.
    const isAdWord = (value) => /(?:^|[-_:\s])ads?(?:$|[-_:\s])/i.test(String(value || ''));
    let adWrapper = comment.closest('shreddit-comments-page-ad');
    for (let node = comment.parentElement; node && !adWrapper; node = node.parentElement) {
      if (isAdWord(node.id) || isAdWord(node.getAttribute('data-testid'))) adWrapper = node;
    }
    if (adWrapper) continue;

    const commentBody = comment.querySelector(
      '.md[property="schema:commentBody"], [property="schema:commentBody"], .md'
    );
    const text = (commentBody?.innerText || commentBody?.textContent || '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (text) {
      // Stop collecting at the page cap: the layout-forcing innerText pass
      // ran for EVERY rendered comment while the result was cut at the cap
      // anyway - multi-second jank on large threads for thrown-away work
      // (round-17 #15).
      comments.push(text);
      commentChars += text.length;
      if (commentChars >= PAGE_CONTEXT_CHAR_LIMIT) break;
    }
  }

  if (comments.length) {
    parts.push(`COMMENTS:\n${comments.join('\n\n---\n\n')}`);
  }

  return {
    source: 'reddit',
    title: title || document.title,
    url: location.href,
    text: capPageText(parts.join('\n\n')),
  };
}

// Synology Community forum pages use a dedicated #original-post container for
// the thread's main article, while replies/comments live in separate
// .reply-panel / comment containers. Prefer this structure explicitly so a
// forum thread is never mistaken for a generic article containing replies.
function extractSynologyCommunity() {
  const host = String(location.hostname || '').toLowerCase();
  if (!/(^|\.)community\.synology\.com$/.test(host)) return null;

  // Synology Community has a stable thread structure:
  //   #original-post                  -> the topic / main article
  //   #replies-container .reply-panel -> replies
  // The main post and replies can both contain .editor-tinymce-container,
  // therefore the selector must always start from #original-post.
  const original = document.querySelector('#original-post');
  if (!original) return null;

  const title = (
    original.querySelector('h1.post-title, h2.post-title, .post-title')?.innerText ||
    document.title ||
    ''
  ).replace(/\s+/g, ' ').trim();

  const bodyCandidates = [
    '#original-post .editor-tinymce-container',
    '#original-post [class*="editor-tinymce-container"]',
    '#original-post .post-content',
    '#original-post .article-content',
    '#original-post [class*="post-content"]',
  ];

  let articleBody = null;
  for (const selector of bodyCandidates) {
    const el = original.querySelector(selector);
    const value = (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
    if (value) {
      articleBody = el;
      break;
    }
  }
  if (!articleBody) return null;

  const articleText = (articleBody.innerText || articleBody.textContent || '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!articleText) return null;

  const parts = [];
  if (title) parts.push(`MAIN ARTICLE TITLE:\n${title}`);
  parts.push(`MAIN ARTICLE:\n${articleText}`);

  // Replies/comments are deliberately collected only AFTER the main article.
  // Never search the whole document for .editor-tinymce-container here.
  const repliesRoot = document.querySelector('#replies-container');
  if (repliesRoot) {
    const replies = [];
    const replyPanels = repliesRoot.querySelectorAll(':scope > .reply-panel, .reply-panel');

    for (const panel of replyPanels) {
      const clone = panel.cloneNode(true);
      for (const noise of Array.from(clone.querySelectorAll(
        'header, nav, footer, aside, script, style, noscript, iframe, form, button, svg, ' +
        '.post-action-buttons, .btn-group, .com_btn_like, .reply-bottom-block, ' +
        '.quick-r-btn, .post-avatar, .post-avatar-name, .post-avatar-date'
      ))) {
        noise.remove();
      }

      // Prefer the actual reply post body; then include nested comment bodies.
      const replyBody = clone.querySelector('.replay-main-post .editor-tinymce-container, .replay-main-post [class*="editor-tinymce-container"]');
      const replyText = (replyBody?.innerText || replyBody?.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
      const commentTexts = Array.from(clone.querySelectorAll('.comment-content'))
        .map((el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);

      const combined = [replyText, ...commentTexts].filter(Boolean).join('\n\n');
      if (combined) replies.push(combined);
    }

    if (replies.length) {
      parts.push(`REPLIES AND COMMENTS:\n${replies.join('\n\n---\n\n')}`);
    }
  }

  return {
    source: 'synology-community',
    title: title || document.title,
    url: location.href,
    text: capPageText(parts.join('\n\n')),
  };
}

function findReaderModeBestEl() {
  const candidateSelector =
    'article, main, [role="main"], [class*="article"], [class*="post"], ' +
    '[class*="content"], [id*="article"], [id*="content"], [id*="main"]';
  const seen = new Set();
  const candidates = [];
  for (const el of document.querySelectorAll(candidateSelector)) {
    if (seen.has(el) || readerModeIsNoise(el)) continue;
    seen.add(el);
    candidates.push(el);
  }
  if (candidates.length > READER_MODE_MAX_CANDIDATES) return null;
  // No semantic/heuristic container matched at all (rare, but possible on a
  // very plain or heavily-scripted page) - give <body> itself one chance
  // rather than giving up immediately.
  if (!candidates.length && document.body) candidates.push(document.body);

  let bestEl = null;
  let bestScore = -Infinity;
  for (const el of candidates) {
    const score = readerModeScore(el);
    if (score !== null && score > bestScore) {
      bestScore = score;
      bestEl = el;
    }
  }
  if (!bestEl) return null;
  return bestEl;
}

function extractReaderModeArticle(skipElements = null) {
  const bestEl = findReaderModeBestEl();
  if (!bestEl) return null;

  // Re-read the winning candidate's visible, layout-aware text (rather than
  // reusing the cheap textContent-based measurement above) by walking the live
  // tree read-only - see readVisibleText(). The page is never modified.
  // skipElements (fact check only) removes comment subtrees that sit inside
  // the winning candidate - a <body> candidate would otherwise carry the
  // whole discussion.
  const text = readVisibleText(bestEl, { skipElements }).replace(/\n{3,}/g, '\n\n').trim();
  if (text.length < READER_MODE_MIN_TEXT_LENGTH) return null;

  return {
    source: 'reader-mode',
    title: document.title,
    url: location.href,
    text: capPageText(text),
  };
}

// Amazon's product facts are distributed across several independent page
// modules rather than one article-shaped container. Put every product module
// before the cleaned full-page text so facts below a long navigation, offer,
// or recommendation section are never lost merely because they appear late in
// document order. textContent is intentional for these known product modules:
// Amazon keeps some details in collapsed panels, which innerText omits until a
// user expands them. Scripts, styles, and common page chrome are removed from
// the clone before it is read.
function extractAmazonProductPage() {
  const host = String(location.hostname || '').toLowerCase();
  if (!/(^|\.)amazon\.[a-z]{2,3}(?:\.[a-z]{2})?$/.test(host)) return null;

  const sectionSelectors = [
    '#productTitle',
    '#feature-bullets',
    '#productDescription',
    '#productDescription_feature_div',
    '#aplus',
    '#aplus_feature_div',
    '#aplus3p_feature_div',
    '#productOverview_feature_div',
    '#detailBulletsWrapper_feature_div',
    '#detailBullets_feature_div',
    '#prodDetails',
    '#productDetails_feature_div',
    '#productDetails_db_sections',
    '#productFactsDesktopExpander',
    '#productFactsMobileExpander',
  ];
  const seen = new Set();

  for (const selector of sectionSelectors) {
    for (const el of document.querySelectorAll(selector)) seen.add(el);
  }
  // Several of the selectors are nested (for example #productDescription is
  // inside #productDescription_feature_div). Keep only the outermost matching
  // elements so the same text is not appended once per selector.
  const captured = [...seen].filter(
    (el) => ![...seen].some((other) => other !== el && other.contains(el))
  );
  const sections = [];
  for (const el of captured) {
    const text = textContentWithoutNoise(el).replace(/\s+/g, ' ').trim();
    if (text) sections.push(text);
  }
  if (!sections.length) return null;

  // Preserve a cleaned representation of the rest of the page as well. This
  // lets questions about material outside the standard product modules still
  // use the full page, while product facts remain at the front of the context.
  // The captured modules are skipped here, otherwise every product fact would
  // appear a second time in the FULL READABLE PAGE block.
  const fullPageText = document.body
    ? readVisibleText(document.body, { skipElements: new Set(captured) }).replace(/\n{3,}/g, '\n\n').trim()
    : '';

  const text = [
    'AMAZON PRODUCT INFORMATION:',
    sections.join('\n\n'),
    fullPageText ? `FULL READABLE PAGE:\n${fullPageText}` : '',
  ].filter(Boolean).join('\n\n');

  return {
    source: 'amazon-product',
    title: document.title,
    url: location.href,
    text: capPageText(text),
  };
}

// ---------------------------------------------------------------------------
// Structure-preserving extraction (used by Translate).
//
// readVisibleText() above flattens a page to plain text: heading levels, list
// markers/numbering, table structure, links, bold/italic and code blocks are
// all lost before the text ever reaches the model, so a translation can never
// reproduce them. This converts the DOM to Markdown instead, keeping that
// structure explicit in the text. Only scripts/menus/ads/hidden elements are
// skipped; <header> content (article titles) is kept.
// ---------------------------------------------------------------------------
const MD_SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object',
  'embed', 'video', 'audio', 'button', 'select', 'input', 'textarea',
  'nav', 'aside', 'footer', 'head', 'title', 'meta', 'link',
]);
const MD_NOISE_PATTERN = /cookie|consent|banner|newsletter|popup|modal|overlay|advert|sponsor|skip-link/i;
// Container words do not make a block chrome by themselves; they let a name
// such as "comment-list" be classified as noise while a real content wrapper
// such as "cookie-recipe" or "newsletter-archive" is kept.
const MD_NEUTRAL_NAME_WORDS = new Set([
  'list', 'container', 'wrapper', 'section', 'block', 'area', 'panel', 'inner',
  'outer', 'box', 'grid', 'row', 'column', 'col', 'left', 'right', 'top', 'bottom',
  'dialog', 'content', 'main', 'body',
]);
// Deeply nested pages must not overflow the recursive Markdown walker. Beyond
// this depth the subtree is flattened to plain text instead of recursing.
const MD_MAX_DEPTH = 200;
const MD_BLOCK_TAGS = new Set([
  'address', 'article', 'blockquote', 'body', 'dd', 'details', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
  'hgroup', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'summary', 'table',
  'tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'ul', 'caption',
]);
const MD_BLOCK_DESCENDANT_TAGS = new Set([
  'p', 'div', 'ul', 'ol', 'li', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'pre', 'section', 'article', 'figure',
]);
const MD_LIST_MARK = '\u0001';
const MD_LIST_MARK_RE = new RegExp(MD_LIST_MARK, 'g');

function mdHasBlockDescendant(el, depth = 0) {
  if (!el.childElementCount || depth >= MD_MAX_DEPTH) return false;
  const cached = mdBlockDescendantCache.get(el);
  if (cached !== undefined) return cached;
  let found = false;
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    if (MD_BLOCK_DESCENDANT_TAGS.has(child.localName) || mdHasBlockDescendant(child, depth + 1)) {
      found = true;
      break;
    }
  }
  mdBlockDescendantCache.set(el, found);
  return found;
}

function mdDisplay(el) {
  try { return getComputedStyle(el).display || ''; } catch (err) { return ''; }
}

function mdNameNoise(el) {
  const signature = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`;
  if (!MD_NOISE_PATTERN.test(signature)) return false;
  if (READER_MODE_SKIP_LINK_PATTERN.test(signature)) return true;
  const words = readerModeNameWords(signature);
  if (!words.length) return false;
  const strong = words.some((word) => READER_MODE_STRONG_NOISE_WORDS.has(word));
  const layout = words.some((word) => READER_MODE_LAYOUT_NOISE_WORDS.has(word));
  if (!strong && !layout) return false;
  // Only classify as chrome when every word is a noise or neutral container
  // word. This keeps legitimate compound content names (cookie-recipe,
  // newsletter-archive, commentary, ...) instead of dropping them because one
  // substring matched.
  const allNoise = words.every((word) =>
    READER_MODE_STRONG_NOISE_WORDS.has(word) ||
    READER_MODE_LAYOUT_NOISE_WORDS.has(word) ||
    MD_NEUTRAL_NAME_WORDS.has(word)
  );
  if (!allNoise) return false;
  // Layout names are also routinely on wrappers around the real content; a
  // wrapper holding most of the page's prose is content, not chrome.
  if (layout) return !readerModeHoldsMostOfPage(el);
  return strong;
}

function mdSkip(el) {
  if (MD_SKIP_TAGS.has(el.localName)) return true;
  // <form> is skipped like other chrome, except a form that holds most of the
  // page's text (form-wrapped pages) - same rule as readerModeIsNoise().
  if (el.localName === 'form' && readerModeIsNoise(el)) return true;
  // A modal overlay (consent bar, sign-in prompt) is chrome unless it holds
  // most of the page's text - same rule as readerModeIsNoise() (round-17 #18).
  if ((el.getAttribute?.('role') === 'dialog' || el.getAttribute?.('aria-modal') === 'true') && !readerModeHoldsMostOfPage(el)) return true;
  if (el.hasAttribute('hidden')) return true;
  if (mdDisplay(el) === 'none') return true;
  // visibility:hidden/collapse text is invisible to the reader but was still
  // collected here (the plain-text extractor does check visibility), so the
  // translation showed "ghost" text the original page never displays.
  try {
    const visibility = getComputedStyle(el).visibility;
    if (visibility === 'hidden' || visibility === 'collapse') return true;
  } catch (err) { /* style unreachable: keep the element */ }
  // The body of a closed <details> is not rendered; only <summary> is. Without
  // this, translation included invisible text the reader never sees.
  const closedDetails = el.parentElement?.closest?.('details:not([open])');
  if (closedDetails && !el.closest('summary')) return true;
  return mdNameNoise(el);
}

function mdIsBlock(el) {
  if (MD_BLOCK_TAGS.has(el.localName)) return true;
  const d = mdDisplay(el);
  return !!d && d !== 'inline' && d !== 'contents' && d !== 'table-cell' && !d.startsWith('inline') && !d.startsWith('ruby');
}

function mdAbsUrl(u) {
  try {
    const x = new URL(u, location.href);
    return /^(https?:|mailto:)$/.test(x.protocol) ? x.href : '';
  } catch (err) { return ''; }
}

function mdWrap(inner, mark) {
  const core = inner.trim();
  if (!core || core.includes('\n')) return inner;
  return `${inner.match(/^\s*/)[0]}${mark}${core}${mark}${inner.match(/\s*$/)[0]}`;
}

function mdInlineList(nodes, pre, depth = 0) {
  if (depth > MD_MAX_DEPTH) {
    return Array.from(nodes)
      .map((node) => (node.nodeType === 3 ? node.nodeValue || '' : node.textContent || ''))
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
  }
  let out = '';
  for (const c of nodes) {
    if (c.nodeType === 3) {
      out += pre ? c.nodeValue : c.nodeValue.replace(/[ \t\r\n\f]+/g, ' ');
      continue;
    }
    if (c.nodeType !== 1 || mdSkip(c)) continue;
    const tag = c.localName;
    // A <br> in article text is an author-visible break. Treat it as a
    // paragraph boundary in the Markdown translation source rather than a
    // single soft line break: the side-panel renderer otherwise places both
    // sides in one <p>, and translated long-form posts lose the paragraph
    // separation that the original page shows. LineTranslator retains this
    // blank line deterministically while translating the surrounding text.
    if (tag === 'br') { out += '\n\n'; continue; }
    if (tag === 'img') {
      const src = mdAbsUrl(c.getAttribute('src') || '');
      if (src) out += `![${(c.getAttribute('alt') || '').replace(/[\[\]\n]/g, ' ').trim()}](${src})`;
      continue;
    }
    const inner = mdInlineList(Array.from(composedChildren(c)), pre, depth + 1);
    if (tag === 'strong' || tag === 'b') out += mdWrap(inner, '**');
    else if (tag === 'em' || tag === 'i') out += mdWrap(inner, '*');
    else if (tag === 'del' || tag === 's' || tag === 'strike') out += mdWrap(inner, '~~');
    else if (tag === 'code' || tag === 'kbd' || tag === 'samp') out += inner.trim() ? `\`${inner.trim().replace(/`/g, "'")}\`` : inner;
    else if (tag === 'a') {
      const href = mdAbsUrl(c.getAttribute('href') || '');
      // A link whose label is an image ("[![alt](src)](href)") must keep the
      // image Markdown intact: stripping brackets from it produced
      // "[!alt_(src)](href)", which renders as literal text instead of the
      // image inside the link. Ordinary text labels keep the bracket strip
      // (round-trip safety for stray brackets in the label). The detection
      // also covers the escaped-image form ("![alt]\(src\)").
      const hasImage = /!\[[^\]\[]*\]\(/.test(inner);
      const label = hasImage ? inner.trim() : inner.replace(/[\[\]]/g, '').trim();
      out += href && label && !label.includes('\n') ? `${inner.match(/^\s*/)[0]}[${label}](${href})${inner.match(/\s*$/)[0]}` : inner;
    } else if (mdIsBlock(c)) out += ` ${inner} `;
    else out += inner;
  }
  return out;
}

function mdCleanInline(text) {
  return text.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
}

function mdTable(el) {
  const rows = [];
  // Only rows of THIS table: querySelectorAll('tr') also collected rows of
  // nested tables, so a nested table's cells were emitted twice (once
  // flattened into the outer cell, once as their own rows).
  for (const tr of el.querySelectorAll(':scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr, :scope > tr')) {
    const cells = Array.from(tr.children)
      .filter((cell) => cell.localName === 'td' || cell.localName === 'th')
      .map((cell) => mdInlineList(Array.from(composedChildren(cell)), false).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return '';
  // Loop, not a spread: a page table larger than V8's call-argument limit
  // (~125k rows) must not throw RangeError here and abort the whole page
  // extraction (the listener turns any throw into {ok:false}).
  const width = rows.reduce((max, r) => Math.max(max, r.length), 0);
  const lines = rows.map((r) => `| ${Array.from({ length: width }, (_, i) => r[i] || '').join(' | ')} |`);
  lines.splice(1, 0, `| ${Array(width).fill('---').join(' | ')} |`);
  return lines.join('\n');
}

function mdList(el, depth) {
  if (depth > MD_MAX_DEPTH) return mdCleanInline(el.textContent || '');
  const ordered = el.localName === 'ol';
  let n = parseInt(el.getAttribute('start') || '1', 10) || 1;
  const pad = '  '.repeat(depth);
  const lines = [];
  for (const li of el.children) {
    // Malformed HTML keeps a nested <ul>/<ol> as a SIBLING of the outer <li>
    // (a list start tag does not close the outer list); skipping it here
    // silently deleted that sublist's items from the translation source.
    if (li.localName === 'ul' || li.localName === 'ol') {
      const nested = mdList(li, depth + 1);
      if (nested) lines.push(nested);
      continue;
    }
    if (li.localName !== 'li' || mdSkip(li)) continue;
    const blocks = mdBlocksOf(li, depth + 1);
    const marker = ordered ? `${n++}. ` : '- ';
    let first = true;
    for (const block of blocks) {
      if (block.startsWith(MD_LIST_MARK)) {
        // A nested list as the li's FIRST block used to be emitted before any
        // parent marker, and its 2-space indent alone reads as a sibling item
        // in CommonMark - flattening the structure. Anchor it under an empty
        // parent item so the nesting survives.
        if (first) {
          lines.push(`${pad}${marker.trimEnd()}`);
          first = false;
        }
        lines.push(block.slice(1));
      } else {
        const text = block.split('\n').map((l, i) => (first && i === 0 ? `${pad}${marker}${l}` : `${pad}   ${l}`)).join('\n');
        lines.push(text);
        first = false;
      }
    }
  }
  return lines.join('\n');
}

function mdBlocksOf(root, depth = 0) {
  if (depth > MD_MAX_DEPTH) {
    const text = mdCleanInline(root.textContent || '');
    return text ? [text] : [];
  }
  const blocks = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const text = mdCleanInline(mdInlineList(run, false, depth));
    run = [];
    if (text) blocks.push(text);
  };
  const visit = (parent, level) => {
    for (const c of Array.from(composedChildren(parent))) {
      if (c.nodeType === 3) { run.push(c); continue; }
      if (c.nodeType !== 1 || mdSkip(c)) continue;
      const tag = c.localName;
      if (level >= MD_MAX_DEPTH) {
        flush();
        const text = mdCleanInline(c.textContent || '');
        if (text) blocks.push(text);
        continue;
      }
      if (/^h[1-6]$/.test(tag)) {
        flush();
        const text = mdInlineList(Array.from(composedChildren(c)), false, level + 1).replace(/\s+/g, ' ').trim();
        if (text) blocks.push(`${'#'.repeat(Number(tag[1]))} ${text}`);
      } else if (tag === 'ul' || tag === 'ol') {
        flush();
        const list = mdList(c, depth);
        if (list) blocks.push(depth > 0 ? MD_LIST_MARK + list : list);
      } else if (tag === 'blockquote') {
        flush();
        const inner = mdBlocksOf(c, depth + 1).map((b) => b.replace(MD_LIST_MARK_RE, '')).join('\n\n');
        if (inner) blocks.push(inner.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n'));
      } else if (tag === 'pre') {
        flush();
        const code = (c.textContent || '').replace(/\n+$/, '');
        if (code.trim()) blocks.push('```\n' + code + '\n```');
      } else if (tag === 'table') {
        flush();
        const table = mdTable(c);
        if (table) blocks.push(table);
      } else if (tag === 'hr') {
        flush();
        blocks.push('---');
      } else if (mdIsBlock(c) || mdHasBlockDescendant(c)) {
        flush();
        visit(c, level + 1);
        flush();
      } else {
        run.push(c);
      }
    }
  };
  visit(root, depth);
  flush();
  return blocks;
}

function mdCut(text) {
  let out = text.replace(MD_LIST_MARK_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  if (out.length > PAGE_CONTEXT_CHAR_LIMIT) {
    pageTextTruncated = true;
    out = cutAtCodePointBoundary(out, PAGE_CONTEXT_CHAR_LIMIT);
    const cut = out.lastIndexOf('\n');
    if (cut > 0) out = out.slice(0, cut);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fact-check page capture: the article, not the discussion under it.
//
// A fact check on a busy post page used to read the WHOLE discussion: on X
// (Twitter) the main post and every reply sit in one shared timeline of
// short article[data-testid="tweet"] elements whose names carry no "comment"
// word (data-testid only), so every generic rule missed them and the whole
// thread - easily 16k+ characters - went out as one page, blowing the small
// token budgets of free-tier models (HTTP 413 on groq's gpt-oss-120b) and
// mining "claims" out of random replies. Only the Fact Check quick action
// opts into this (excludeComments); ordinary page reading is unchanged.
// ---------------------------------------------------------------------------

// X main post only. The first article[data-testid="tweet"] in the primary
// column is the post the URL points at (quoted posts are nested INSIDE it and
// come along); every following one is a reply. Modelled on
// extractRedditArticle. Author, timestamp and post text are read; the action
// row's buttons are noise tags. The author's own follow-up posts look like
// any other reply and are left out - a self-thread is not distinguishable
// from a discussion in this DOM.
function extractXMainPost(formFields = undefined) {
  const host = String(location.hostname || '').toLowerCase();
  if (!/(^|\.)x\.com$/.test(host) && !/(^|\.)twitter\.com$/.test(host)) return null;
  // Only post pages /<user>/status/<id>: a timeline, search or profile has no
  // single main post, and the first article there would be an arbitrary tweet.
  if (!/^\/[^/]+\/status\/\d+/.test(String(location.pathname || ''))) return null;
  const article =
    document.querySelector('[data-testid="primaryColumn"] article[data-testid="tweet"]') ||
    document.querySelector('article[data-testid="tweet"]');
  if (!article) return null;
  // Read-only visible-text walk (see readVisibleText) - the page is never
  // touched. Hidden elements are out; a "Show more" cut stays a cut, exactly
  // like for any other collapsed content.
  const text = readVisibleText(article).replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return null;
  return withPageImages({
    source: 'x-main-post',
    title: document.title,
    url: location.href,
    text: capPageText(text),
  }, formFields);
}

// Comment sections that carry their role only in a data-testid (component-style
// test ids): an id/class named "comments" is already a STRONG noise word (see
// readerModeClassifyNoise), so this only adds the test-id spelling. An element
// that holds most of the page's prose is kept - forum software sometimes
// renders the whole thread inside one "comments" component.
function findCommentSkipElements() {
  const commentWords = new Set(['comment', 'comments', 'replies', 'disqus']);
  const skip = new Set();
  let seen = 0;
  for (const el of document.querySelectorAll('[data-testid]')) {
    if (++seen > READER_MODE_MAX_SCORED_NODES) break;
    const words = readerModeNameWords(String(el.getAttribute('data-testid') || ''));
    if (words.some((w) => commentWords.has(w)) && !readerModeHoldsMostOfPage(el)) skip.add(el);
  }
  return skip;
}

function extractPageMarkdownContent() {
  // findReaderModeBestEl() falls back to <body> itself when no candidate
  // scored; the Set keeps that case from extracting the whole page twice.
  const roots = [...new Set([findReaderModeBestEl(), document.body].filter(Boolean))];
  for (let i = 0; i < roots.length; i++) {
    pageTextTruncated = false; // only the root that is actually returned counts
    const text = mdCut(mdBlocksOf(roots[i]).join('\n\n'));
    if (text && (text.length >= READER_MODE_MIN_TEXT_LENGTH || i === roots.length - 1)) {
      return { source: 'markdown-page', format: 'markdown', title: document.title, url: location.href, text };
    }
  }
  return null;
}

// The current selection as Markdown (null when nothing is selected).
function extractSelectionMarkdown() {
  pageTextTruncated = false;
  const sel = getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
  const holder = document.createElement('div');
  for (let i = 0; i < sel.rangeCount; i++) {
    // Multi-range selections (Ctrl+drag): separate the fragments with a blank
    // line, or adjacent fragments get glued into one word ("HelloWorld"),
    // and keep document order via the ranges' own order per fragment.
    if (i > 0) holder.appendChild(document.createTextNode('\n\n'));
    holder.appendChild(sel.getRangeAt(i).cloneContents());
  }
  // A selection is explicit user intent: the whole-page chrome heuristics
  // (banner/aside/footer names on the ORIGINAL elements, preserved in the
  // fragment) must not drop parts of it without a word (round-17 #17). The
  // fragments are a detached clone, so clearing id/class only disables the
  // name-based noise checks for this extraction - script/style/template
  // elements are still skipped by tag, and the live page is never touched.
  for (const el of holder.querySelectorAll('[id],[class]')) {
    el.removeAttribute('id');
    el.removeAttribute('class');
  }
  const text = mdCut(mdBlocksOf(holder).join('\n\n'));
  if (!text) return null;
  // Inline emphasis and deletion are Markdown structure too. If either is
  // missed here, a paragraph-recovery path can correctly retain blank lines
  // but later render its literal marker characters as plain text.
  // The single-asterisk alternative requires CommonMark-style flanking: an
  // asterisk hugging a letter/digit on either side (2*3*4, *.txt files and
  // *.md) is ordinary text, and flagging it as Markdown made the renderer
  // rewrite exactly that text into <em>.
  const structured = /^(#{1,6} |[-*] |\d+\. |> |\||```)/m.test(text)
    || /\*\*|~~[^~\n]*\S[^~\n]*~~|\]\(|`/.test(text)
    || /(?<![\p{L}\p{N}*])\*(?!\s)[^*\n]*[^\s*]\*(?![\p{L}\p{N}])/u.test(text);
  return { text, structured, truncated: pageTextTruncated };
}

function extractPageContent(opts) {
  resetReaderModeCache();
  pageTextTruncated = false;
  // The form-fields block is read ONCE per capture, here, and handed to
  // whichever extractor returns (the empty-text fallback below used to read
  // it a second time). A Fact Check (see excludeComments) gets none: it skips
  // the privacy filter and turns page sentences into search queries, and the
  // values in that block are what the USER typed into the page.
  const formFields = opts && opts.excludeFormFields ? '' : extractVisibleFormFields();
  const mailPlus = extractSynologyMailPlus();
  if (mailPlus) return withPageImages(mailPlus, formFields);

  const protonMail = extractProtonMail();
  if (protonMail) return withPageImages(protonMail, formFields);

  const reddit = extractRedditArticle();
  if (reddit) return withPageImages(reddit, formFields);

  const synologyCommunity = extractSynologyCommunity();
  if (synologyCommunity) return withPageImages(synologyCommunity, formFields);

  const amazonProduct = extractAmazonProductPage();
  if (amazonProduct) return withPageImages(amazonProduct, formFields);

  // Only the Fact Check quick action asks for the article without the
  // discussion under it (see the block comment above).
  const excludeComments = !!(opts && opts.excludeComments);
  if (excludeComments) {
    const xPost = extractXMainPost(formFields);
    if (xPost) return xPost;
  }

  if (opts && opts.markdown) {
    const markdownPage = extractPageMarkdownContent();
    if (markdownPage) return withPageImages(markdownPage, formFields);
  }

  // Comment containers named by data-testid are skipped here (reader mode and
  // the fallback below), not by readerModeIsNoise: the noise classifier is
  // shared by every caller, and only the fact check asked for this.
  const commentSkip = excludeComments ? findCommentSkipElements() : null;

  const readerMode = extractReaderModeArticle(commentSkip);
  if (readerMode) return withPageImages(readerMode, formFields);

  // Last-resort extraction: still exclude common page chrome/noise rather
  // than returning document.body.innerText verbatim. This is important for
  // quick actions such as Translate: when a page has no obvious <article> or
  // <main>, the model should receive the readable page content without
  // navigation, headers, footers, sidebars, cookie banners, and ads.
  if (!document.body) return null;

  // Walk the live tree read-only (see readVisibleText): the page is never
  // cloned, modified, or re-laid out.
  let text = readVisibleText(document.body, { skipElements: commentSkip }).replace(/\n{3,}/g, '\n\n').trim();
  // Noise filtering must never be the reason a page comes back empty: when it
  // left (almost) nothing, read the page again without it. Menus and footers
  // may come along, but the content is not lost. The comment skip stays: a
  // fact check that fell back to "almost nothing but comments" wants neither.
  if (text.length < READER_MODE_MIN_TEXT_LENGTH) {
    const unfiltered = readVisibleText(document.body, { filterNoise: false, skipElements: commentSkip }).replace(/\n{3,}/g, '\n\n').trim();
    if (unfiltered.length > text.length) text = unfiltered;
  }
  // A page can be meaningful even when it has no extractable text, such as
  // an image gallery or a scanned document. Keep that page available to the
  // quick actions when it contains eligible images, so they can still be
  // fetched and included in the model request.
  if (!text) {
    const imageUrls = extractPageImageUrls();
    if (!imageUrls.length && !formFields) return null;
    return withPageImages({
      source: imageUrls.length ? 'generic-page-images' : 'generic-page-form',
      title: document.title,
      url: location.href,
      text: '',
    }, formFields);
  }

  return withPageImages({
    source: 'generic-page-cleaned',
    title: document.title,
    url: location.href,
    text: capPageText(text),
  }, formFields);
}

  return { extractPageContent, extractSelectionMarkdown };
}

if (!globalThis.__aiAssistantPageExtractor) {
  globalThis.__aiAssistantPageExtractor = aiAssistantPageExtractor;
}

// content.js is injected on demand (chrome.scripting.executeScript), and every
// injection into the same tab runs again in the SAME isolated world, so each
// run would otherwise add one more message listener - N injections meant the
// extractor ran N times per request. The listener is therefore registered
// unconditionally (a re-injection after an extension reload needs a live one),
// but the previously registered one is removed first, so exactly one is ever
// active per page.
if (globalThis.__aiAssistantMessageListener) {
  try { chrome.runtime.onMessage.removeListener(globalThis.__aiAssistantMessageListener); } catch (err) { /* orphaned context: nothing to remove */ }
}
globalThis.__aiAssistantMessageListener = (msg, sender, sendResponse) => {
  if (msg?.type !== "EXTRACT_PAGE_CONTENT" && msg?.type !== "EXTRACT_SELECTION") return false;
  // Only the extension's own pages (side panel) may request page text. Reject
  // other extensions, and anything carrying a tab (another content script)
  // or a non-extension URL. Web pages cannot reach this listener at all.
  if (
    !sender ||
    sender.id !== chrome.runtime.id ||
    sender.tab ||
    typeof sender.url !== "string" ||
    !sender.url.startsWith(chrome.runtime.getURL(""))
  ) {
    return false;
  }
  if (msg.type === "EXTRACT_SELECTION") {
    // A selection read clones only the selected range (no whole-DOM walk), so
    // it answers synchronously instead of going through the idle-slot path
    // below. Used by the Fact Check quick action: the claim is the user's own
    // highlighted text, read raw here and filtered by the background worker
    // before it is sent anywhere (see getActivePageSelection in sidepanel.js).
    // data is null with no selection.
    try {
      sendResponse({ ok: true, data: globalThis.__aiAssistantPageExtractor().extractSelectionMarkdown() });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
    return false;
  }
  // Always answer: an exception inside the extractor used to leave the sender
  // with "message port closed before a response was received" and no data.
  // The extraction is a synchronous whole-DOM walk (hundreds of milliseconds
  // on very large pages), so the listener answers ASYNC (returning true keeps
  // the channel open) and runs the walk in an idle slot of the page rather
  // than in the middle of its input/scroll handling.
  let extractionStarted = false;
  const runExtraction = () => {
    // sendResponse may be called exactly once; whichever scheduler fires
    // first wins and the other becomes a no-op.
    if (extractionStarted) return;
    extractionStarted = true;
    try {
      sendResponse({ ok: true, data: globalThis.__aiAssistantPageExtractor().extractPageContent({ markdown: msg.format === 'markdown', excludeComments: msg.excludeComments === true, excludeFormFields: msg.excludeFormFields === true }) });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  };
  if (typeof requestIdleCallback === "function") {
    // requestIdleCallback is NOT dispatched while the document is hidden (no
    // frames are produced; the timeout option only preempts busy frames, it
    // does not force a hidden page to run). The side panel can submit just as
    // this tab is being hidden, so a plain timer races the idle callback: in
    // a background tab it is throttled, but unlike rIC it does fire, which
    // bounds the wait instead of hanging until the user returns to this tab.
    requestIdleCallback(() => runExtraction(), { timeout: 200 });
    setTimeout(runExtraction, 250);
  } else {
    setTimeout(runExtraction, 0);
  }
  return true;
};
chrome.runtime.onMessage.addListener(globalThis.__aiAssistantMessageListener);
