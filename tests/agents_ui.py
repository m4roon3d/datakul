# Browser test for the AI agents (web/agents.js) against the real gateway with scripted AI replies (tests/agentfixture.mjs):
# live mock interview with a follow-up and a scorecard, the bug finder testing a query before hinting, the study coach's
# weekly plan on the Quests home, job sim follow-ups with XP, the gap finder adding side quests, the owner's switches on
# the review page, everything hidden when AI is off, and phone width in all three themes.
# Needs tests/l2server.mjs running (same as l2ui.py). The bug finder's SQL part needs sql.js on disk: set SQLJS_FILE to
# sql-asm.js (npm i sql.js@1.10.3); without it that part is skipped.
import json, os, uuid
from playwright.sync_api import sync_playwright
B = os.environ.get("L2_URL", "http://localhost:8788")
SQLJS = os.environ.get("SQLJS_FILE", "/tmp/sqljs/node_modules/sql.js/dist/sql-asm.js")
OUT = os.path.join(os.path.dirname(__file__), "out"); os.makedirs(OUT, exist_ok=True)
fails = 0
def ok(c, m):
    global fails
    print(("ok   " if c else "FAIL ") + m)
    if not c: fails += 1

LONG = "I would start by checking the source counts against the target, then look at the job logs for retries, and explain the fix with one concrete example from a payments pipeline we ran last year."
FU = "I would make the retry safe with a merge, an upsert on the order id, or overwrite the whole partition for that day so a second run gives the same result."
SIMFU = "Yes. We reload only the affected day instead of the full table, then reconcile totals against the bank file before sending them to finance by 4 pm."

def ctx(b, w=1280, h=900, theme=None, ai=True):
    # each context is a different learner (own address), so daily limits don't carry over between checks
    c = b.new_context(viewport={"width": w, "height": h}, extra_http_headers={"x-test-ip": str(uuid.uuid4())})
    if theme: c.add_init_script(f"localStorage.setItem('dp_theme', JSON.stringify('{theme}'));")
    if not ai: c.add_init_script("localStorage.setItem('dp_engine', JSON.stringify({provider:'library'}));")
    if os.path.exists(SQLJS): c.route("**/sql-asm.js", lambda r: r.fulfill(path=SQLJS, content_type="text/javascript"))
    return c

with sync_playwright() as p:
    b = p.chromium.launch(); errs = []

    # ---- 1. live mock interview ----
    c = ctx(b); pg = c.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
    calls = []
    pg.on("request", lambda r: calls.append(json.loads(r.post_data)) if r.url.endswith("/api/agent") and r.post_data else None)
    pg.goto(B + "/#interview"); pg.wait_for_timeout(900)
    ok(pg.is_visible("#startLive"), "interview: the live AI interview button shows when AI is on")
    ok("3 of 3 left today" in pg.inner_text("#liveLeft"), "interview: shows the runs left today")
    xp0 = pg.evaluate("QS.xp")
    pg.click("#startLive"); pg.wait_for_selector("#liveAns", timeout=5000)
    ok("Hi, thanks for joining" in pg.inner_text("#mockArea") and pg.is_hidden("#ctaBox"), "interview: the interviewer greets and asks the first question")
    first = calls[0]
    ok(len(first["bank"]) >= 3 and all("pts" in q for q in first["bank"]) and first["profile"]["role"] == "Data Engineer", "interview: sends the ranked question bank and target role")
    pg.fill("#liveAns", "Too short."); pg.click("#liveSend"); pg.wait_for_timeout(150)
    ok("Write a fuller answer" in pg.inner_text("#liveRes"), "interview: a one-liner asks for a fuller answer, no AI call")
    pg.fill("#liveAns", LONG); pg.click("#liveSend"); pg.wait_for_selector(".mock h3 .fu", timeout=5000)
    ok("safe to run twice" in pg.inner_text("#mockArea"), "interview: a weak answer gets a follow-up")
    ok(calls[-1]["turns"][-1]["who"] == "me" and "score" in calls[-1]["turns"][-1] and isinstance(calls[-1]["turns"][-1]["missed"], list), "interview: each answer goes back with its Quick check score and missed points")
    ok(pg.locator(".agthread .bub.me").count() >= 1, "interview: the conversation so far is shown")
    pg.fill("#liveAns", FU); pg.click("#liveSend"); pg.wait_for_function("document.querySelector('#liveAns') && !document.querySelector('.mock h3 .fu')", timeout=5000)
    pg.fill("#liveAns", LONG); pg.click("#liveSend"); pg.wait_for_selector("#liveClose", timeout=5000)
    t = pg.inner_text("#mockArea")
    ok("Lean hire" in t and "work on" in t.lower() and "Idempotency" in t, "interview: ends with a scorecard")
    ok(pg.evaluate("QS.xp") >= xp0 + 30, "interview: finishing gives 30 XP")
    ok(len(pg.evaluate("JSON.parse(localStorage.getItem('dp_live'))")) == 1, "interview: the result is kept (and syncs with an account)")
    ok(len({c.get("sid") for c in calls[1:]}) == 1 and calls[1].get("sid"), "interview: later steps continue the same run")
    pg.click("#liveClose"); pg.wait_for_timeout(200)
    ok(pg.is_visible("#ctaBox") and "2 of 3 left today" in pg.inner_text("#liveLeft"), "interview: closing returns to practice with one run used")
    c.close()

    # ---- 2. bug finder ----
    if os.path.exists(SQLJS):
        c = ctx(b); pg = c.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.goto(B + "/#practice"); pg.wait_for_timeout(800)
        pid = pg.evaluate("PROBLEMS.find((p) => p.lang === 'sql').id")
        pg.evaluate(f"openProblem('{pid}')"); pg.wait_for_selector("#pBug", timeout=5000)
        ok(pg.is_visible("#pBug"), "bug finder: shows on SQL problems")
        sol = pg.evaluate(f"PM['{pid}'].solution")
        pg.fill("#pcode", sol); pg.click("#pBug"); pg.wait_for_selector("#bugOut .verdict", timeout=8000)
        ok("No bug found" in pg.inner_text("#bugOut"), "bug finder: a correct query needs no AI")
        pg.fill("#pcode", "SELECT 1 AS wrong_answer FROM " + pg.evaluate(f"tableNames(PM['{pid}'].setup)[0]")); pg.click("#pBug")
        pg.wait_for_selector("#bugOut .agline, #bugOut .warnnote", timeout=8000)
        t = pg.inner_text("#pAi")
        ok("Hint:" in t and "look here" in t.lower(), "bug finder: ends with where to look and one hint")
        ok(pg.locator(".agsteps li").count() >= 2 and "Tested: check the grouping" in t, "bug finder: shows the test query it ran on your tables")
        pg.locator(".agsteps details summary").first.click(); pg.wait_for_timeout(100)
        ok("checked" in pg.inner_text(".agsteps details"), "bug finder: the test's real output is shown")
        ok(sol.strip()[:40] not in t, "bug finder: never shows the solution")
        c.close()
    else:
        print("skip bug finder SQL checks: no sql.js at " + SQLJS)

    # ---- 3. study coach ----
    c = ctx(b); pg = c.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(B + "/#quests"); pg.wait_for_timeout(900)
    ok(pg.is_visible(".agplan #planGo"), "coach: Quests home offers to plan the week")
    pg.select_option("#planMin", "45"); pg.click("#planGo"); pg.wait_for_selector(".agpi", timeout=6000)
    t = pg.inner_text(".agplan")
    ok("This week's plan" in t and "Finish your next quests" in t, "coach: the plan and the coach's note show on the home screen")
    pl = pg.evaluate("JSON.parse(localStorage.getItem('dp_plan'))")
    ok(pl and pl["minutes"] == 45 and all(it["t"] for d in pl["days"] for it in d["items"]), "coach: the plan is kept with topic names")
    first = pg.locator(".agplan .agplist").first.locator(".agpi").first
    kind = first.inner_text().split("\n")[0].strip().lower()
    first.click(); pg.wait_for_timeout(500)
    ok(pg.evaluate("location.hash") != "#quests" or not pg.is_visible("#view-quests"), f"coach: tapping a plan item ({kind}) opens it")
    pg.goto(B + "/#quests"); pg.wait_for_timeout(700)
    ok(pg.locator(".agpi.done").count() >= 1 if kind in ("learn", "exam set") else True, "coach: a learned item shows as done")
    c.close()

    # ---- 4. job sim follow-ups ----
    c = ctx(b, 390, 844); pg = c.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(B + "/#sim"); pg.wait_for_timeout(900)
    model = pg.evaluate("SIM.de.days[0].a")
    pg.fill("#simAns", model); pg.click("#simSend"); pg.wait_for_selector("#simThread", timeout=4000)
    xp0 = pg.evaluate("QS.xp")
    pg.click("#simThread"); pg.wait_for_selector("#simFuAns", timeout=5000)
    ok("finance closes the books at 4 pm" in pg.inner_text("#simThreadBox"), "job sim: the colleague answers back with a twist")
    ok("Coach's note" in pg.inner_text("#simThreadBox"), "job sim: a coach's note steps out of character")
    pg.fill("#simFuAns", SIMFU); pg.click("#simFuSend"); pg.wait_for_selector("#simFuAns", timeout=5000)
    ok(pg.evaluate("QS.xp") == xp0 + 15, "job sim: handling a follow-up gives 15 XP")
    pg.fill("#simFuAns", SIMFU); pg.click("#simFuSend"); pg.wait_for_selector(".simdone", timeout=5000)
    ok("Thread closed" in pg.inner_text("#simThreadBox") and "2 follow-ups" in pg.inner_text("#simThreadBox"), "job sim: the thread closes after two follow-ups")
    ok(pg.evaluate("JSON.parse(localStorage.getItem('dp_sim')).fu[SIM.de.days[0].id]") == 2, "job sim: follow-ups are saved with job sim progress")
    ok(pg.evaluate("document.documentElement.scrollWidth") <= 390, "job sim: the thread fits a phone")
    pg.screenshot(path=f"{OUT}/agents_sim_phone.png", full_page=True)
    c.close()

    # ---- 5. gap finder ----
    c = ctx(b); pg = c.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(B + "/#interview"); pg.wait_for_timeout(900)
    pg.click("#editBtn"); pg.wait_for_timeout(200)
    ok(pg.is_visible("#jdGap"), "gaps: Edit target has Find my gaps")
    pg.fill("#jd", "Short JD"); pg.click("#jdGap"); pg.wait_for_timeout(200)
    ok("Paste the full job description" in pg.inner_text("#jdBox"), "gaps: a too-short description is refused without an AI call")
    pg.fill("#jd", "We need a Data Engineer with 4+ years of Spark, Kafka streaming and Airflow, building payment reconciliation pipelines on AWS. Terraform is a plus. Contact hr@example.com.")
    pg.click("#jdGap"); pg.wait_for_selector(".agskills li", timeout=6000)
    t = pg.inner_text("#jdBox")
    ok(pg.locator(".agskills li").count() == 4 and "must-have" in t and "Not in the library yet" in t, "gaps: each skill shows covered, gap or not in the library")
    ok("You cover 0 of 4 skills" in t, "gaps: says how much of the job you cover")
    pg.click("#jdSide"); pg.wait_for_timeout(300)
    pg.goto(B + "/#quests"); pg.wait_for_timeout(800)
    ok("Gap for Data Engineer" in pg.inner_text(".side-q"), "gaps: gaps appear as side quests on the Quests home")
    c.close()

    # ---- 6. owner switches and AI off ----
    c = ctx(b); pg = c.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(B + "/admin.html"); pg.wait_for_timeout(500)
    pg.fill("#tokIn", "test-token"); pg.click("#login button[type=submit]"); pg.wait_for_timeout(700)
    pg.click("[data-tab=agents]"); pg.wait_for_selector("#agentsView table", timeout=4000)
    t = pg.inner_text("#agentsView")
    ok("Live mock interviewer" in t and "Smart routing" in t, "review page: AI agents tab lists agents and routing")
    pg.screenshot(path=f"{OUT}/agents_admin.png", full_page=True)
    pg.uncheck("[data-agon=interview]"); pg.wait_for_timeout(600)
    ok(not pg.is_checked("[data-agon=interview]"), "review page: an agent can be switched off")
    p2 = c.new_page(); p2.goto(B + "/#interview"); p2.wait_for_timeout(900)
    ok(p2.is_hidden("#startLive"), "a switched-off agent is hidden in the app")
    pg.check("[data-agon=interview]"); pg.wait_for_timeout(600)
    c.close()
    c = ctx(b, ai=False); pg = c.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(B + "/#interview"); pg.wait_for_timeout(900)
    ok(pg.is_hidden("#startLive") and pg.is_hidden("#jdGapWrap"), "AI off (library only): no agent buttons")
    pg.goto(B + "/#quests"); pg.wait_for_timeout(500)
    ok(pg.locator(".agplan").count() == 0, "AI off: no plan card")
    c.close()

    # ---- 7. phone width, all themes ----
    for theme in ["light", "dark", "black"]:
        c = ctx(b, 390, 844, theme); pg = c.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
        pg.goto(B + "/#quests"); pg.wait_for_timeout(800)
        pg.click("#planGo"); pg.wait_for_selector(".agpi", timeout=6000)
        ok(pg.evaluate("document.documentElement.scrollWidth") <= 390, f"{theme}: the plan card fits a phone")
        pg.screenshot(path=f"{OUT}/agents_plan_{theme}.png", full_page=False)
        pg.goto(B + "/#interview"); pg.wait_for_timeout(700)
        pg.click("#startLive"); pg.wait_for_selector("#liveAns", timeout=5000)
        pg.fill("#liveAns", LONG); pg.click("#liveSend"); pg.wait_for_selector(".mock h3 .fu", timeout=5000)
        ok(pg.evaluate("document.documentElement.scrollWidth") <= 390, f"{theme}: the live interview fits a phone")
        pg.screenshot(path=f"{OUT}/agents_live_{theme}.png", full_page=False)
        c.close()

    ok(not errs, "no page errors" + (": " + "; ".join(errs[:3]) if errs else ""))
    b.close()
if fails: raise SystemExit(f"{fails} FAILED")
print("ALL AGENT UI TESTS PASSED")
