# Side-panel regression test for the "Read current page" checkbox: checked by
# default, unchecking stops ordinary questions from carrying the page, and quick
# actions (Summarize, Translate, Key Points, ...) respect the box - when it is
# unchecked they send no page content, and with nothing supplied they send no
# request at all. Loads the REAL sidepanel.js
# in Chromium with stubbed chrome.* APIs. (The page-privacy behaviour against a real
# provider request is covered by scripts/e2e-page-privacy.mjs.)  Needs: pip install playwright (and a Chromium; set
# CHROMIUM_PATH to use a specific binary).   Run: python3 scripts/test-sidepanel-context.py
import sys, json, threading, http.server, functools, os
from playwright.sync_api import sync_playwright
ROOT=os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self,*a,**k): pass
handler=functools.partial(Q, directory=ROOT)
srv=http.server.ThreadingHTTPServer(("127.0.0.1",0),handler); port=srv.server_address[1]
threading.Thread(target=srv.serve_forever,daemon=True).start()

STUB = """
(() => {
  const store = window.__store = JSON.parse(sessionStorage.getItem('__store') || '{}');
  window.__sent = [];
  const D = { tab: { id: 7, windowId: 1, active: true, url: 'https://example.com/a', title: 'Example A' }, ext: { text: 'PAGE TEXT hello world', title: 'Example A', url: 'https://example.com/a' } };
  window.__tab = JSON.parse(sessionStorage.getItem('__tab') || 'null') || D.tab;
  window.__extract = JSON.parse(sessionStorage.getItem('__ext') || 'null') || D.ext;
  const persist = () => sessionStorage.setItem('__store', JSON.stringify(store));
  const ev = () => ({ addListener(){}, removeListener(){} });
  // storage.onChanged listeners are kept, so a test can deliver a change the way another panel window or a settings import does (window.__emitChange).
  const changed = { _l: [], addListener(f){ this._l.push(f); }, removeListener(f){ this._l = this._l.filter((x) => x !== f); } };
  window.__emitChange = (changes) => changed._l.slice().forEach((f) => f(changes, 'local'));
  const pick = (keys) => { if (keys == null) return {...store}; if (typeof keys === 'string') keys=[keys]; if (!Array.isArray(keys)) keys=Object.keys(keys); const o={}; for (const k of keys) if (k in store) o[k]=store[k]; return o; };
  window.chrome = {
    runtime: { id: 'x', lastError: undefined, getURL: (p)=>location.origin+'/'+p, sendMessage: async()=>({}), onMessage: ev(), openOptionsPage(){}, 
      connect: () => ({ postMessage: (m) => window.__sent.push(m), disconnect(){}, onMessage: { addListener: (f)=>{ window.__portL=f; }, removeListener(){} }, onDisconnect: ev() }) },
    storage: { local: { get: async (k)=>pick(k), set: async (o)=>{ Object.assign(store,o); persist(); }, remove: async()=>{} }, onChanged: changed },
    tabs: { query: async()=>[window.__tab], get: async()=>window.__tab, create(){}, sendMessage: (id, msg, opts, cb)=>{ if (window.__onSend) window.__onSend(id, msg); if (typeof opts === 'function') cb = opts; cb({ ok: true, data: { ...window.__extract } }); }, onActivated: ev(), onUpdated: ev(), onRemoved: ev(), captureVisibleTab: async()=>'' },
    windows: { WINDOW_ID_NONE: -1, getCurrent: async()=>({id:1}), getAll: async()=>[{id:1,focused:true,type:'normal'}], onFocusChanged: ev() },
    scripting: { executeScript: async()=>[] },
  };
})();
"""
def run(p, fn):
    b=p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH") or None, args=["--no-sandbox"])
    ctx=b.new_context(); page=ctx.new_page()
    errs=[]; page.on("pageerror", lambda e: errs.append(str(e)))
    page.add_init_script(STUB)
    page.goto(f"http://127.0.0.1:{port}/sidepanel/sidepanel.html"); page.wait_for_timeout(800)
    r=fn(page); b.close(); return r, errs

def setpage(page, tab, ext):
    page.evaluate("([t,e])=>{sessionStorage.setItem('__tab',JSON.stringify(t));sessionStorage.setItem('__ext',JSON.stringify(e));}", [tab, ext])

def collect_asks(page):
    res=page.evaluate("window.__sent.filter(m=>m.type==='ASK').map(m=>m.payload)")
    page.evaluate("(id)=>{ if(window.__portL){ window.__portL({type:'START',requestId:id}); window.__portL({type:'CHUNK',delta:'ok',requestId:id}); window.__portL({type:'DONE',requestId:id}); } }", res[-1]["requestId"] if res else None)
    page.wait_for_timeout(300)
    return res

def ask(page, q):
    page.evaluate("window.__sent.length=0")
    page.fill("#questionInput", q); page.press("#questionInput","Enter"); page.wait_for_timeout(900)
    return collect_asks(page)

def quick(page, selector):
    page.evaluate("window.__sent.length=0")
    page.click(selector); page.wait_for_timeout(900)
    return collect_asks(page)

fails=0
def check(name, ok, extra=""):
    global fails
    if not ok: fails+=1
    print(("PASS" if ok else "FAIL"), name, extra)

with sync_playwright() as p:
    # 1. default ON, shows what will be sent
    def t1(page):
        on=page.is_checked("#includeContextCheckbox"); bar=page.inner_text("#pageContextBar")
        a=ask(page,"what is this?")
        return on,bar,a
    (on,bar,a),errs=run(p,t1)
    check("default is ON", on is True)
    check("bar says what will be sent", "Example A" in bar and "example.com" in bar, repr(bar))
    check("ordinary question sends page", bool(a) and a[0]["includePageContext"] is True and "PAGE TEXT" in json.dumps(a[0]["pageContext"]), json.dumps(a)[:300])
    check("no page errors", not errs, str(errs))

    # 2. turning it off is remembered across panel re-opens (reload keeps sessionStorage-backed store)
    def t2(page):
        page.uncheck("#includeContextCheckbox"); page.wait_for_timeout(200)
        saved=page.evaluate("window.__store.includeCurrentPageContext")
        page.reload(); page.wait_for_timeout(900)
        on=page.is_checked("#includeContextCheckbox")
        a=ask(page,"hello")
        return saved,on,a
    (saved,on,a),_=run(p,t2)
    check("opt-out saved to storage", saved is False)
    check("opt-out remembered after reopening the panel", on is False)
    check("and no page is sent", a and a[0]["includePageContext"] is False and a[0]["pageContext"] is None)

    # 3. quick actions respect the box: when unchecked, Summarize, Translate and Key
    #    Points send no page content and do not change the user's choice. With nothing
    #    supplied (no question, no attachment) they send no request at all and say why.
    def t3(page):
        page.uncheck("#includeContextCheckbox"); page.wait_for_timeout(200)
        before=ask(page,"an ordinary question")
        # Nothing supplied: the composer is empty and no file is attached.
        page.evaluate("window.__sent.length=0")
        page.click("#quickSummarizeBtn"); page.wait_for_timeout(600)
        empty_sent=page.evaluate("window.__sent.filter(m=>m.type==='ASK').length")
        empty_log=page.inner_text("#chatLog")
        q="USERQUESTIONMARK: only this supplied text"
        page.fill("#questionInput",q); summarize=quick(page,"#quickSummarizeBtn")
        page.fill("#questionInput",q); keypoints=quick(page,"#quickKeyPointsBtn")
        page.fill("#questionInput",q); translate=quick(page,"#quickTranslateBtn")
        still_off=page.is_checked("#includeContextCheckbox")
        saved=page.evaluate("window.__store.includeCurrentPageContext")
        after=ask(page,"one more question")
        return before,empty_sent,empty_log,summarize,keypoints,translate,still_off,saved,after
    (before,empty_sent,empty_log,summarize,keypoints,translate,still_off,saved,after),errs=run(p,t3)
    head=lambda a: json.dumps(a[0])[:300] if a else "no ASK sent"
    check("unchecked: an ordinary question carries no page", before and before[0]["includePageContext"] is False and before[0]["pageContext"] is None)
    check("unchecked, nothing supplied: a quick action sends no request", empty_sent == 0, f"ASK sent={empty_sent}")
    check("unchecked, nothing supplied: the panel says why", "Nothing to work on yet" in empty_log, repr(empty_log[-160:]))
    check("unchecked: Summarize sends no page", bool(summarize) and summarize[0]["includePageContext"] is False and summarize[0]["pageContext"] is None and "USERQUESTIONMARK" in json.dumps(summarize[0]), head(summarize))
    check("unchecked: Key Points sends no page", bool(keypoints) and keypoints[0]["includePageContext"] is False and keypoints[0]["pageContext"] is None and "USERQUESTIONMARK" in json.dumps(keypoints[0]), head(keypoints))
    check("unchecked: Translate sends no page", bool(translate) and translate[0]["includePageContext"] is False and translate[0]["pageContext"] is None and translate[0].get("translateMode") is True and "USERQUESTIONMARK" in json.dumps(translate[0]), head(translate))
    check("unchecked: none of the quick actions sent page content", not any("PAGE TEXT" in json.dumps(a[0]) for a in (summarize,keypoints,translate) if a))
    check("quick actions leave the box unchecked and the stored choice alone", still_off is False and saved is False, f"checked={still_off} saved={saved}")
    check("after quick actions an ordinary question carries no page again", after and after[0]["includePageContext"] is False and after[0]["pageContext"] is None)
    check("no page errors (quick actions)", not errs, str(errs))

    # 4. an unexpected exception while preparing a request must not lock the composer
    def t6(page):
        page.evaluate("window.__tab = { id: 7, windowId: 1, active: true, title: 'x', get url() { throw new Error('boom-url'); } }")
        page.evaluate("window.__sent.length=0")
        page.fill("#questionInput", "will this lock the panel?"); page.press("#questionInput", "Enter"); page.wait_for_timeout(900)
        locked = page.evaluate("document.getElementById('sendBtn').disabled || document.getElementById('questionInput').disabled")
        log = page.inner_text("#chatLog")
        draft = page.input_value("#questionInput")
        sent_failed = page.evaluate("window.__sent.filter(m=>m.type==='ASK').length")
        # the panel works again once the tab is readable
        page.evaluate("window.__tab = { id: 7, windowId: 1, active: true, url: 'https://example.com/a', title: 'Example A' }")
        a = ask(page, "second try")
        return locked, log, draft, sent_failed, a
    (locked, log, draft, sent_failed, a), errs = run(p, t6)
    check("exception during prepare: composer is unlocked", locked is False)
    check("exception during prepare: user sees an error", "boom-url" in log, repr(log[-120:]))
    check("exception during prepare: draft text is restored", draft == "will this lock the panel?", repr(draft))
    check("exception during prepare: nothing half-sent", sent_failed == 0)
    check("panel still works afterwards", bool(a) and a[0]["question"].startswith("second try"), json.dumps(a)[:200])

    # 5. A translation request names the language the text is translated INTO (the "Preferred
    #    Translation Language"), so the worker can tell a line the model left alone because it
    #    is already in that language from a line it skipped. Other requests name none.
    def t7(page):
        out = {}
        for code in ["zh-CN", "zh-TW", "ja", "fr"]:
            page.evaluate("(c)=>{ window.__store.preferredTranslationLanguage = c; }", code)
            out[code] = quick(page, "#quickTranslateBtn")
        page.evaluate("delete window.__store.preferredTranslationLanguage")
        out["default"] = quick(page, "#quickTranslateBtn")
        page.evaluate("(c)=>{ window.__store.preferredTranslationLanguage = c; }", "zh-CN")
        out["ordinary"] = ask(page, "what is this?")
        out["summarize"] = quick(page, "#quickSummarizeBtn")
        return out
    out, errs = run(p, t7)
    for code in ["zh-CN", "zh-TW", "ja", "fr"]:
        a = out[code]
        check(f"Translate ({code} preferred): the request names the target", bool(a) and a[0].get("translateMode") is True and a[0].get("translateTarget") == code, json.dumps(a)[:200])
    check("Translate (no preference): the target is English, the default", bool(out["default"]) and out["default"][0].get("translateTarget") == "en", json.dumps(out["default"])[:200])
    check("an ordinary question names no target, whatever the preference", bool(out["ordinary"]) and out["ordinary"][0].get("translateTarget") is None, json.dumps(out["ordinary"])[:200])
    check("Summarize names no target either", bool(out["summarize"]) and out["summarize"][0].get("translateTarget") is None, json.dumps(out["summarize"])[:200])
    check("no page errors (translate target)", not errs, str(errs))

    # 8. A Fact Check captures the page without the values typed into its form
    #    fields and without the comments under the article - on EVERY attempt,
    #    including the retry made when the page changes while it is being read.
    def t8(page):
        page.evaluate("""() => {
          window.__fcMsgs = [];
          window.__onSend = (id, msg) => {
            window.__fcMsgs.push(msg);
            // Under the first page capture the tab moves to another address:
            // that capture must not be used, and the page is captured again.
            if (msg.type === 'EXTRACT_PAGE_CONTENT' && window.__fcMsgs.filter((m) => m.type === 'EXTRACT_PAGE_CONTENT').length === 1) {
              window.__tab.url = 'https://example.com/moved';
            }
          };
        }""")
        page.fill("#questionInput", "CLAIMMARK: the page says hello world")
        fact = quick(page, "#quickFactCheckBtn")
        msgs = page.evaluate("window.__fcMsgs.filter((m) => m.type === 'EXTRACT_PAGE_CONTENT')")
        return fact, msgs
    (fact, msgs), errs = run(p, t8)
    opts = lambda m: (m.get("excludeComments"), m.get("excludeFormFields"))
    check("Fact Check: a page that moves under the capture is captured again", len(msgs) == 2, json.dumps(msgs))
    check("Fact Check: the first capture leaves out form fields and comments", bool(msgs) and opts(msgs[0]) == (True, True), json.dumps(msgs))
    check("Fact Check: the second capture keeps both options", len(msgs) == 2 and opts(msgs[1]) == (True, True), json.dumps(msgs))
    check("Fact Check: the request carries the page", bool(fact) and fact[0]["includePageContext"] is True and fact[0]["factCheck"]["enabled"] is True and "PAGE TEXT" in json.dumps(fact[0].get("pageContext")), json.dumps(fact)[:300])
    check("no page errors (fact check capture)", not errs, str(errs))

    # 9. The checkbox has the last word on a page read. Switched off by another
    #    panel window (storage.onChanged) after the request was decided with the
    #    page and before the page was captured, the page is not read for that
    #    request, and a selection read for it earlier is not passed on either.
    def t9(page):
        page.evaluate("""() => {
          const set = chrome.storage.local.set.bind(chrome.storage.local);
          let flipped = false;
          chrome.storage.local.set = async (o) => {
            // The conversation is saved between the send decision and the page capture.
            if (!flipped && o && 'conversationHistory' in o) { flipped = true; window.__emitChange({ includeCurrentPageContext: { newValue: false } }); }
            return set(o);
          };
          window.__reads = { page: 0, selection: 0 };
          window.__onSend = (id, msg) => { if (msg.type === 'EXTRACT_PAGE_CONTENT') window.__reads.page++; if (msg.type === 'EXTRACT_SELECTION') window.__reads.selection++; };
        }""")
        page.fill("#questionInput", "CLAIMMARK: the page says hello world")
        fact = quick(page, "#quickFactCheckBtn")
        reads = page.evaluate("window.__reads")
        checked = page.is_checked("#includeContextCheckbox")
        return fact, reads, checked
    (fact, reads, checked), errs = run(p, t9)
    check("box switched off before the capture: the selection had been read while it was on", reads["selection"] == 1, json.dumps(reads))
    check("box switched off before the capture: the page is never read", reads["page"] == 0, json.dumps(reads))
    check("box switched off before the capture: the request carries no page and no selection", bool(fact) and fact[0]["includePageContext"] is False and fact[0]["pageContext"] is None and fact[0]["factCheck"]["selectedText"] == "", json.dumps(fact)[:300])
    check("box switched off before the capture: the checkbox shows it", checked is False)
    check("no page errors (box switched off mid-request)", not errs, str(errs))
srv.shutdown()
sys.exit(1 if fails else 0)
