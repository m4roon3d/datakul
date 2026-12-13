/* Datakul AI agents: helpers that take several steps, use the app's own tools and adjust as they go.
   The gateway runs the model one step at a time (POST /api/agent) and checks each reply; this file runs the tools:
   the interview grader, the SQL and Python runners, and the learner's progress.
     1. Live mock interviewer (Practice → Interview): picks questions from the bank, follows up on weak answers, scorecard.
     2. Bug finder (a coding problem): runs test queries or inputs on your code, then points at the bug with one hint.
     3. Study coach (Quests home): plans the rest of the week from your reviews, next quests, weak answers and practice.
     4. Job sim follow-ups (Job sim): the colleague answers back, pushes back or changes the requirement.
     5. Gap finder (Interview, Edit target): maps a job description to library topics and adds the gaps as side quests.
   Each agent has a daily number of runs (set by the owner); the app shows what's left. Loaded after exam.js. */
"use strict";

const AG = { info: null };
function agentAuth() {
  try { const s = JSON.parse(localStorage.getItem("dp_session")); return s && s.token && s.expires > Date.now() ? { authorization: "Bearer " + s.token } : {}; } catch (e) { return {}; }
}
async function loadAgentInfo() {
  if (!canShare()) return;
  try { const r = await fetch(GW + "/api/agents", { headers: agentAuth() }); if (r.ok) AG.info = await r.json(); } catch (e) { AG.info = null; }
  agentsRefresh();
}
const agentReady = (k) => aiOn() && !!(AG.info && AG.info.agents && AG.info.agents[k] && AG.info.agents[k].on);
function agentLeft(k) {
  const a = AG.info && AG.info.agents && AG.info.agents[k];
  return a ? `${a.left} of ${a.daily} left today` : "";
}
async function agentCall(agent, input) {
  const r = await fetch(GW + "/api/agent", {
    method: "POST", headers: { "content-type": "application/json", ...agentAuth() },
    body: JSON.stringify({ agent, provider: engine && engine.provider, model: engine && engine.model, ...input }),
  });
  let j = {};
  try { j = await r.json(); } catch (e) {}
  if (!r.ok) { const e = new Error(j.error || `The AI agent isn't available right now (${r.status}).`); e.limit = !!j.limit; throw e; }
  const a = AG.info && AG.info.agents && AG.info.agents[agent];
  if (a && j.left != null) a.left = j.left;
  return j;
}
const agentErr = (e) => `<p class="warnnote">${esc(e.message)}</p>`;
const agentFoot = (by) => `<p class="muted agfoot">${by ? "By " + esc(by) + ". " : ""}AI can be wrong; the reviewed library is the source of truth.</p>`;
function agentsRefresh() {
  try { liveButton(); } catch (e) {}
  try { jdButton(); } catch (e) {}
  try { if (!$("#view-quests").hidden && typeof renderQuests === "function") renderQuests(); } catch (e) {}
}

/* =============== 1. live mock interviewer =============== */
let live = null;
const LIVE_XP = 30;
function liveButton() {
  const box = $("#ctaBox");
  if (!box) return;
  let b = $("#startLive");
  if (!b) {
    box.querySelector("#startMock").insertAdjacentHTML("afterend", `<button class="btn quiet wide" id="startLive" type="button" hidden>Live AI interview<small>Follows up on your answers, then gives a scorecard</small></button><p class="muted agleft" id="liveLeft" hidden></p>`);
    b = $("#startLive");
    b.onclick = startLive;
  }
  b.hidden = !agentReady("interview");
  $("#liveLeft").hidden = b.hidden;
  $("#liveLeft").textContent = agentLeft("interview");
}
async function startLive() {
  const ranked = rank().slice(0, 12);
  if (ranked.length < 3) return;
  live = {
    sid: null, bank: ranked.map((x, k) => ({ n: k + 1, i: x.i })), used: [], turns: [], asked: 0, scores: [], cur: null, busy: false, by: "",
    profile: { role: RN[F.role.value], level: LVN[F.level.value], company: F.company.value.trim(), domain: DN[F.domain.value], jd: F.jd.value.trim().slice(0, 1500) },
  };
  mock = null;
  $("#ctaBox").hidden = true;
  await liveStep();
}
function liveInput(extra) {
  return {
    sid: live.sid, profile: live.profile, used: live.used, asked: live.asked, ...extra,
    bank: live.bank.map((b) => ({ n: b.n, q: Q[b.i].q, pts: Q[b.i].p.map((p) => p.t) })),
    turns: live.turns.slice(-16),
  };
}
async function liveStep(extra = {}) {
  live.busy = true;
  renderLive(climbLoader(live.sid ? "The interviewer is thinking…" : "Setting up your interview…"));
  try {
    const j = await agentCall("interview", liveInput(extra));
    live.sid = j.sid; live.by = j.by;
    const o = j.out;
    if (!o || o.next === "end") { live.end = o.scorecard; live.say = o.say; finishLive(); return; }
    if (o.next === "followup") live.cur = { kind: "fu", q: o.question, p: o.points };
    else { const b = live.bank.find((x) => x.n === o.bank); live.used.push(b.n); live.cur = { kind: "bank", i: b.i, q: Q[b.i].q, p: Q[b.i].p, c: Q[b.i].c }; }
    live.asked++;
    live.say = o.say;
    live.turns.push({ who: "ai", text: [o.say, live.cur.q].filter(Boolean).join(" ") });
    live.busy = false;
    renderLive();
  } catch (e) {
    live.busy = false;
    renderLive(agentErr(e) + `<div class="acts"><button class="btn quiet" type="button" id="liveRetry">${e.limit ? "Close" : "Try again"}</button></div>`);
    $("#liveRetry").onclick = () => (e.limit ? closeLive() : liveStep(extra));
  }
}
function renderLive(status) {
  const el = $("#mockArea");
  if (!live) { el.innerHTML = ""; return; }
  const shown = live.turns.slice(-4, -1);
  el.innerHTML = `<div class="mock live"><div class="top"><span class="eyebrow">Live AI interview${live.profile.company ? " · " + esc(live.profile.company) : ""}</span><span class="muted" style="margin-left:auto;font-size:13px">Question ${Math.max(1, live.asked)}</span></div>
    ${shown.length ? `<div class="agthread">${shown.map((t) => `<div class="bub ${t.who === "me" ? "me" : "them"}">${esc(t.text.length > 260 ? t.text.slice(0, 260) + "…" : t.text)}${t.score != null ? `<small>Quick check ${t.score}%</small>` : ""}</div>`).join("")}</div>` : ""}
    ${status ? `<div>${status}</div>` : live.cur ? `
      ${live.say ? `<p class="agsay">${esc(live.say)}</p>` : ""}
      <h3>${live.cur.kind === "fu" ? '<span class="fu">Follow-up</span> ' : ""}${esc(live.cur.q)}</h3>
      <textarea class="ans-in" id="liveAns" placeholder="Answer as you would out loud…"></textarea>
      <div class="acts"><button class="btn" type="button" id="liveSend">Send answer</button><button class="ghostlink" type="button" id="liveEnd">End and get my scorecard</button><button class="ghostlink" type="button" id="liveQuit">Quit</button></div>
      <div id="liveRes"></div>` : ""}
    ${agentFoot(live.by)}</div>`;
  if ($("#liveSend")) {
    $("#liveSend").onclick = liveAnswer;
    $("#liveEnd").onclick = () => liveStep({ asked: 99 });
    $("#liveQuit").onclick = closeLive;
    $("#liveAns").focus({ preventScroll: true });
  }
  el.scrollIntoView({ behavior: calm() ? "auto" : "smooth", block: "start" });
}
function liveAnswer() {
  if (live.busy) return;
  const v = $("#liveAns").value;
  if (tooShort(v)) { $("#liveRes").innerHTML = SHORT_MSG; return; }
  const g = grade(v, { p: live.cur.p });
  if (live.cur.kind === "bank" && typeof questEvent === "function") questEvent("answer", { c: live.cur.c, pct: g.pct, i: live.cur.i, mock: true });
  live.scores.push({ q: live.cur.q, pct: g.pct, n: g.n, of: g.res.length, c: live.cur.c || null, fu: live.cur.kind === "fu" });
  live.turns.push({ who: "me", text: v, score: g.pct, missed: g.res.filter((r) => !r.ok).map((r) => r.t) });
  liveStep();
}
function finishLive() {
  live.busy = false;
  const sc = live.end || {}, s = live.scores, avg = s.length ? Math.round(s.reduce((a, b) => a + b.pct, 0) / s.length) : 0;
  const weak = [...new Set(s.filter((x) => x.pct < 60 && x.c).map((x) => x.c))];
  if (s.length >= 3) {
    const hist = store.get("live", []);
    hist.push({ t: Date.now(), rating: sc.rating || "", avg, n: s.length, role: live.profile.role });
    store.set("live", hist.slice(-30));
    if (typeof award === "function") award(LIVE_XP, "Live AI interview complete");
  }
  $("#mockArea").innerHTML = `<div class="mock live"><span class="eyebrow">Live AI interview · scorecard</span>
    ${sc.rating ? `<h3>${esc(sc.rating)}</h3>` : `<h3>Interview ended</h3>`}
    ${sc.verdict ? `<p>${esc(sc.verdict)}</p>` : ""}
    ${s.length ? `<div>${s.map((x) => `<div class="sumrow"><span>${x.fu ? "<i>Follow-up:</i> " : ""}${esc(x.q)}</span><span>${x.n}/${x.of}</span></div>`).join("")}<div class="sumrow"><b>Key points covered</b><b>${avg}%</b></div></div>` : ""}
    ${sc.strong && sc.strong.length ? `<div><span class="eyebrow">Strong</span><ul class="agul">${sc.strong.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}
    ${sc.work_on && sc.work_on.length ? `<div><span class="eyebrow">Work on</span><ul class="agul">${sc.work_on.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}
    ${sc.next ? `<p><b>Next:</b> ${esc(sc.next)}</p>` : ""}
    ${weak.length ? `<div class="next"><span class="eyebrow">Study these next</span>${weak.map((c) => `<button class="lnk" type="button" ${act({ a: "concept", id: c })}>${esc(CM[c].title)}</button>`).join("")}</div><p class="muted" style="font-size:13px">Topics you answered under 60% come back in your reviews.</p>` : ""}
    <div class="acts"><button class="btn" type="button" id="liveAgain" ${agentReady("interview") ? "" : "hidden"}>New interview</button><button class="btn quiet" type="button" id="liveClose">Close</button></div>
    <p class="muted agleft">${esc(agentLeft("interview"))}</p>${agentFoot(live.by)}</div>`;
  $("#liveAgain").onclick = startLive;
  $("#liveClose").onclick = closeLive;
}
function closeLive() { live = null; $("#mockArea").innerHTML = ""; $("#ctaBox").hidden = false; liveButton(); }

/* =============== 2. bug finder =============== */
let bugBusy = false;
const rowsText = (res, cap = 15) => !res ? "(no rows)" : [res.columns.join(" | "), ...res.values.slice(0, cap).map((r) => r.map((v) => (v === null ? "NULL" : String(v))).join(" | "))].join("\n") + (res.values.length > cap ? `\n… ${res.values.length} rows in all` : "");
async function bugCurrentResult(p, code) {
  if (p.lang === "sql") {
    const SQL = await loadSql();
    let got;
    try { got = runSql(SQL, p.setup, code); } catch (e) { return { ok: false, text: "Error: " + e.message }; }
    const exp = runSql(SQL, p.setup, p.solution), r = compare(got, exp, p.ordered);
    return { ok: r.ok, text: r.ok ? "Matches the expected output." : `Wrong answer: ${r.why}\nLearner's output:\n${rowsText(got, 10)}\nExpected:\n${rowsText(exp, 10)}` };
  }
  const res = await pyRun({ lang: p.lang, entry: p.entry, ordered: p.ordered !== false, code, reference: p.solution, tests: p.tests });
  if (res.error) return { ok: false, text: "Error: " + res.error };
  const f = res.tests.filter((t) => !t.ok);
  return { ok: !f.length, text: f.length ? `${res.tests.length - f.length} of ${res.tests.length} tests pass. First failure "${f[0].name}": input ${String(f[0].input || "").slice(0, 300)}; ${f[0].error ? "error " + f[0].error : `got ${String(f[0].got).slice(0, 300)}, expected ${String(f[0].expected).slice(0, 300)}`}` : "All tests pass." };
}
async function bugProbe(p, code, step) {
  if (p.lang === "sql") {
    const SQL = await loadSql();
    try { return rowsText(runSql(SQL, p.setup, step.query)); } catch (e) { return "Error: " + e.message; }
  }
  const res = await pyRun({ lang: p.lang, entry: p.entry, ordered: p.ordered !== false, code, reference: p.solution, tests: [{ name: "probe", setup: step.setup || "", call: step.call, hidden: false }] });
  if (res.error) return "Error: " + res.error;
  const t = res.tests[0] || {};
  return t.error ? `Learner's code raised: ${t.error}\nReference output: ${t.expected ?? ""}` : `Learner's output: ${t.got}\nReference output: ${t.expected}${t.ok ? " (same)" : " (different)"}`;
}
async function findBug(p) {
  const host = $("#pAi"), code = $("#pcode").value;
  if (bugBusy) return;
  if (code.trim() === (p.starter || "").trim() || code.trim().length < 15) { host.innerHTML = `<p class="muted">Write your attempt first. The bug finder tests what you've written.</p>`; return; }
  bugBusy = true;
  const btn = $("#pBug"); if (btn) btn.disabled = true;
  host.innerHTML = `<div class="aifb bugfind"><span class="eyebrow">Bug finder</span><ol class="agsteps" id="bugSteps"></ol><div id="bugOut">${climbLoader("Running your code…")}</div></div>`;
  const steps = $("#bugSteps"), out = $("#bugOut");
  const note = (html) => steps.insertAdjacentHTML("beforeend", `<li>${html}</li>`);
  try {
    const cur = await bugCurrentResult(p, code);
    if (pView !== p.id) return;
    if (cur.ok) { out.innerHTML = `<div class="verdict good"><b>No bug found</b><span>Your code already gives the expected result. Submit it.</span></div>`; return; }
    note(`Ran your code: ${esc(cur.text.split("\n")[0])}`);
    const probes = [];
    let sid = null, j = null;
    for (let k = 0; k < 5; k++) {
      out.innerHTML = climbLoader(probes.length ? "Looking at the result…" : "Working out where it goes wrong…");
      j = await agentCall("debug", { sid, lang: p.lang, title: p.title, prompt: p.prompt + (p.example ? "\n\nExample:\n" + p.example : ""), code, result: cur.text, reference: p.solution, probes });
      sid = j.sid;
      if (pView !== p.id) return;
      if (j.out.action !== "run") break;
      const res = await bugProbe(p, code, j.out);
      probes.push({ ...j.out, out: res.slice(0, 1500) });
      note(`<details><summary>Tested: ${esc(j.out.why || "a hunch")} ${CHEV}</summary><pre class="code">${esc(j.out.query || [j.out.setup, j.out.call].filter(Boolean).join("\n"))}</pre><pre class="code">${esc(res)}</pre></details>`);
    }
    const o = j.out;
    if (o.action !== "hint") throw new Error("The bug finder didn't reach a conclusion. Try the AI review instead.");
    out.innerHTML = `<div class="verdict ${o.verdict === "Correct" ? "good" : "bad"}"><b>${esc(o.verdict)}</b><span>${esc(o.bug)}</span></div>
      ${o.line ? `<p class="agline"><span class="eyebrow">Look here</span><code>${esc(o.line)}</code></p>` : ""}
      <p><b>Hint:</b> ${esc(o.hint)}</p>${agentFoot(j.by)}<p class="muted agleft">${esc(agentLeft("debug"))}</p>`;
    if (typeof setStatus === "function" && statusOf(p.id) === "new") setStatus(p.id, "attempted");
  } catch (e) {
    out.innerHTML = agentErr(e);
  } finally { bugBusy = false; if ($("#pBug")) $("#pBug").disabled = false; }
}

/* =============== 3. study coach =============== */
const PLAN_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const mondayOf = (s) => { const d = new Date(s + "T12:00:00"); return addDays(s, -((d.getDay() + 6) % 7)); };
const dayName = (s) => PLAN_DAYS[(new Date(s + "T12:00:00").getDay() + 6) % 7];
const thisPlan = () => { const pl = store.get("plan", null); return pl && pl.week === mondayOf(today()) ? pl : null; };
let coachBusy = false, coachErr = "";
function coachOptions() {
  const t = pathTrack(), info = chapterInfo(chapters(t)), ch = currentChapter(info);
  const next = info.filter((c) => c.unlocked && !c.cleared).slice(0, 2).flatMap((c) => c.ids.filter((id) => !questState(id).done)).slice(0, 10);
  const week = addDays(today(), 6);
  const review = Object.entries(QS.rev).filter(([id, r]) => CM[id] && r.due <= week).sort((a, b) => (a[1].due > b[1].due ? 1 : -1)).slice(0, 10)
    .map(([id, r]) => ({ id, t: CM[id].title, n: r.due <= today() ? "due now" : "due " + dayName(r.due) }));
  const learn = next.filter((id) => !seen.has(id)).map((id) => ({ id, t: CM[id].title, n: "next quest" }));
  const answer = Object.keys(CM).filter((id) => QI[id] && (seen.has(id) || next.includes(id)) && (QS.ans[id] || 0) < 60).sort((a, b) => next.indexOf(b) - next.indexOf(a)).slice(0, 10)
    .map((id) => ({ id, t: CM[id].title, n: QS.ans[id] ? `best ${QS.ans[id]}%` : "not answered yet" }));
  const code = allProblems().filter((p) => statusOf(p.id) !== "solved" && (!p.concept || next.includes(p.concept) || seen.has(p.concept))).slice(0, 6).map((p) => ({ id: p.id, t: p.title, n: p.lang + " · " + p.diff }));
  const sim = [];
  if (typeof SIM !== "undefined" && SIM[t]) { const st = simState(), d = SIM[t].days.find((x) => !simCleared(st, x.id)); if (d) sim.push({ id: d.id, t: d.subj, n: SIM[t].co }); }
  const cert = typeof CERTS !== "undefined" ? CERTS.slice(0, 2).map((c) => ({ id: c.id, t: c.short + " practice set", n: "15 questions" })) : [];
  return { options: { review, learn, answer, code, sim, cert }, chapter: clean(ch.mod) };
}
async function makePlan(minutes) {
  if (coachBusy) return;
  coachBusy = true; coachErr = "";
  renderQuests();
  try {
    const { options, chapter } = coachOptions();
    const d0 = dayName(today()), days = PLAN_DAYS.slice(PLAN_DAYS.indexOf(d0));
    const stats = { level: levelOf(QS.xp), xp: QS.xp, streak: QS.streak.n, questsDone: Object.keys(QS.done).length, chapter, reviewsDueNow: dueReviews().length, weakAnswers: options.answer.length };
    const j = await agentCall("coach", { track: RN[pathTrack()], minutes, days, stats, options });
    const names = {}; Object.entries(options).forEach(([k, l]) => l.forEach((x) => (names[k + ":" + x.id] = x.t)));
    j.out.days.forEach((d) => d.items.forEach((it) => (it.t = names[it.kind + ":" + it.id] || it.id)));
    store.set("plan", { week: mondayOf(today()), made: today(), minutes, note: j.out.note, days: j.out.days, by: j.by, opened: [] });
  } catch (e) { coachErr = e.message; }
  coachBusy = false;
  renderQuests();
}
function planDone(it, pl) {
  if (it.kind === "learn") return seen.has(it.id);
  if (it.kind === "answer") return (QS.ans[it.id] || 0) >= 60;
  if (it.kind === "review") { const r = QS.rev[it.id]; return !!(r && r.due > today() && (r.n > 0 || (pl.opened || []).includes("review:" + it.id))); }
  if (it.kind === "code") return statusOf(it.id) === "solved";
  if (it.kind === "sim") return typeof simState === "function" && simCleared(simState(), it.id);
  return (pl.opened || []).includes(it.kind + ":" + it.id);
}
const KIND_LABEL = { learn: "Learn", answer: "Answer", review: "Review", code: "Code", sim: "Job sim", cert: "Exam set" };
function planCard() {
  const pl = thisPlan();
  if (!pl) {
    if (!agentReady("coach")) return "";
    return `<div class="card agplan"><div class="agph"><b>Plan my week</b><span class="muted">${esc(agentLeft("coach"))}</span></div>
      <p class="muted" style="font-size:14px">The study coach looks at your reviews, next quests, weak answers and practice, and plans the rest of this week.</p>
      ${coachErr ? `<p class="warnnote">${esc(coachErr)}</p>` : ""}
      <div class="acts"><label class="sr" for="planMin">Minutes a day</label><select id="planMin" class="pathsel">${[15, 30, 45, 60, 90].map((m) => `<option value="${m}" ${m === store.get("planMin", 30) ? "selected" : ""}>${m} min a day</option>`).join("")}</select>
      <button class="btn" type="button" id="planGo" ${coachBusy ? "disabled" : ""}>${coachBusy ? "Planning…" : "Plan my week"}</button></div></div>`;
  }
  const td = dayName(today()), d = pl.days.find((x) => x.day === td);
  const item = (it) => { const ok = planDone(it, pl); return `<button class="agpi${ok ? " done" : ""}" type="button" data-plan='${esc(JSON.stringify({ k: it.kind, id: it.id }))}'><b class="mk">${ok ? "✓" : ""}</b><span><small>${KIND_LABEL[it.kind]}</small>${esc(it.t)}<i>${esc(it.why || "")}</i></span>${ARR}</button>`; };
  const all = pl.days.flatMap((x) => x.items), n = all.filter((it) => planDone(it, pl)).length;
  return `<div class="card agplan"><div class="agph"><b>This week's plan</b><span class="muted">${n} of ${all.length} done</span></div>
    ${pl.note ? `<p class="muted" style="font-size:14px">${esc(pl.note)}</p>` : ""}
    <span class="eyebrow">Today</span>${d ? `<div class="agplist">${d.items.map(item).join("")}</div>` : `<p class="muted" style="font-size:14px">Nothing planned today. A rest day, or pick from later in the week.</p>`}
    <details class="agweek"><summary>Whole week ${CHEV}</summary>${pl.days.map((x) => `<span class="eyebrow">${x.day}</span><div class="agplist">${x.items.map(item).join("")}</div>`).join("")}</details>
    ${coachErr ? `<p class="warnnote">${esc(coachErr)}</p>` : ""}
    <div class="acts">${agentReady("coach") ? `<button class="ghostlink" type="button" id="planRedo" ${coachBusy ? "disabled" : ""}>${coachBusy ? "Planning…" : "Replan the rest of the week"}</button>` : ""}</div></div>`;
}
document.addEventListener("click", (e) => {
  if (e.target.closest("#planGo")) { const m = +$("#planMin").value || 30; store.set("planMin", m); makePlan(m); return; }
  if (e.target.closest("#planRedo")) { makePlan((thisPlan() || {}).minutes || store.get("planMin", 30)); return; }
  const b = e.target.closest("[data-plan]");
  if (!b) return;
  const o = JSON.parse(b.dataset.plan), pl = thisPlan();
  if (pl) { pl.opened = [...new Set([...(pl.opened || []), o.k + ":" + o.id])]; store.set("plan", pl); }
  if (o.k === "learn") questStep(o.id);
  else if (o.k === "answer" || o.k === "review") goAnswer(o.id);
  else if (o.k === "code") openProblem(o.id);
  else if (o.k === "sim") { const t = pathTrack(); simTrack = t; simDay = Math.max(0, SIM[t].days.findIndex((x) => x.id === o.id)); showView("sim"); window.scrollTo({ top: 0 }); }
  else if (o.k === "cert") { showView("cert"); window.scrollTo({ top: 0 }); }
});

/* =============== 4. job sim follow-ups =============== */
const SIM_FU_XP = 15;
const threads = {};
function simThreadBtn(d) {
  if (!agentReady("sim")) return "";
  return `<div class="acts"><button class="btn quiet" type="button" id="simThread">Continue the thread with ${esc(d.from.split(" ")[0])}</button><span class="muted agleft">${esc(agentLeft("sim"))}</span></div><div id="simThreadBox"></div>`;
}
function simNow() { const t = simTrackNow(), S = SIM[t]; return { t, S, d: S.days[simDay] }; }
async function simThreadStep() {
  const { S, d } = simNow(), th = threads[d.id], box = $("#simThreadBox");
  th.busy = true; renderThread(climbLoader(`${d.from.split(" ")[0]} is typing…`));
  try {
    const j = await agentCall("sim", { sid: th.sid, round: th.round, role: S.role, company: S.co, from: d.from, fromRole: d.fromRole, ticket: `${d.subj}\n${d.msg}`, task: d.ask, points: d.p.map((p) => p.t), thread: th.msgs.slice(-6) });
    th.sid = j.sid; th.by = j.by;
    th.msgs.push({ who: "them", text: j.out.reply });
    th.coach = j.out.coach; th.done = j.out.done; th.fu = j.out.done ? null : { q: j.out.followup, p: j.out.points };
    th.busy = false; renderThread();
  } catch (e) { th.busy = false; if (box) renderThread(agentErr(e)); }
}
function renderThread(status) {
  const { d } = simNow(), th = threads[d.id], box = $("#simThreadBox");
  if (!box || !th) return;
  box.innerHTML = `<div class="aifb"><span class="eyebrow">Thread with ${esc(d.from)}</span>
    <div class="agthread">${th.msgs.slice(1).map((m) => `<div class="bub ${m.who === "me" ? "me" : "them"}">${esc(m.text)}${m.score != null ? `<small>Quick check ${m.score}%</small>` : ""}</div>`).join("")}</div>
    ${status || ""}
    ${!status && th.coach ? `<p class="muted" style="font-size:13.5px"><b>Coach's note:</b> ${esc(th.coach)}</p>` : ""}
    ${!status && th.fu ? `<p class="simask"><b>${esc(d.from.split(" ")[0])} needs:</b> ${esc(th.fu.q)}</p><label class="sr" for="simFuAns">Your reply</label><textarea class="ans-in" id="simFuAns" placeholder="Reply in the thread…"></textarea><div class="acts"><button class="btn" type="button" id="simFuSend">Send</button></div><div id="simFuRes"></div>` : ""}
    ${!status && th.done ? `<p class="simdone">Thread closed. ${th.cleared ? `You handled ${th.cleared} follow-up${th.cleared > 1 ? "s" : ""}.` : ""}</p>` : ""}
    ${agentFoot(th.by)}</div>`;
}
document.addEventListener("click", (e) => {
  if (e.target.closest("#simThread")) {
    const { d } = simNow(), v = $("#simAns").value;
    if (tooShort(v)) return;
    threads[d.id] = { sid: null, round: 1, msgs: [{ who: "them", text: `${d.subj}: ${d.msg}` }, { who: "me", text: v, score: grade(v, d).pct }], cleared: 0 };
    e.target.closest("#simThread").disabled = true;
    simThreadStep();
    return;
  }
  if (e.target.closest("#simFuSend")) {
    const { t, d } = simNow(), th = threads[d.id], v = $("#simFuAns").value;
    if (th.busy) return;
    if (tooShort(v)) { $("#simFuRes").innerHTML = SHORT_MSG; return; }
    const g = grade(v, { p: th.fu.p });
    th.msgs.push({ who: "me", text: v, score: g.pct });
    if (g.pct >= 60) {
      th.cleared++;
      const st = simState(); st.fu = st.fu || {};
      if ((st.fu[d.id] || 0) < th.round) { st.fu[d.id] = th.round; simSave(st); if (typeof award === "function") award(SIM_FU_XP, `Job sim: handled ${d.from.split(" ")[0]}'s follow-up`); }
    }
    th.round++;
    simThreadStep();
  }
});

/* =============== 5. job description gap finder =============== */
let jdBusy = false;
function jdButton() {
  const sk = $("#skills");
  if (!sk) return;
  let w = $("#jdGapWrap");
  if (!w) { sk.insertAdjacentHTML("afterend", `<div class="full" id="jdGapWrap" hidden><button class="btn quiet" type="button" id="jdGap">Find my gaps for this job</button> <span class="muted agleft" id="jdLeft"></span></div>`); w = $("#jdGapWrap"); }
  w.hidden = !agentReady("jdgap");
  $("#jdLeft").textContent = agentLeft("jdgap");
  if (!$("#jdBox")) $(".target").insertAdjacentHTML("afterend", `<div id="jdBox"></div>`);
  renderJd();
}
function jdTopics(jd) {
  const t = pathTrack(), score = new Map();
  jd.split(/[.;\n,]+/).map((s) => s.trim()).filter((s) => s.length > 2).forEach((s) => search(s).slice(0, 4).forEach((x, k) => score.set(x.c.id, (score.get(x.c.id) || 0) + x.s / (k + 1))));
  (typeof jdSkills === "function" ? jdSkills() : []).forEach((sk) => search(sk).slice(0, 3).forEach((x) => score.set(x.c.id, (score.get(x.c.id) || 0) + x.s)));
  const ids = [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id).slice(0, 70);
  C.filter((c) => c.t === t && !ids.includes(c.id)).forEach((c) => ids.length < 90 && ids.push(c.id));
  return ids.map((id) => ({ id, t: CM[id].title }));
}
async function findGaps() {
  if (jdBusy) return;
  const jd = F.jd.value.trim();
  if (jd.length < 60) { $("#jdBox").innerHTML = `<p class="muted card agcard">Paste the full job description first (a few lines at least).</p>`; return; }
  jdBusy = true; $("#jdGap").disabled = true;
  $("#jdBox").innerHTML = `<div class="card agcard">${climbLoader("Reading the job description…")}</div>`;
  try {
    const j = await agentCall("jdgap", { jd: jd.slice(0, 4000), topics: jdTopics(jd) });
    store.set("jd", { made: today(), role: j.out.role, level: j.out.level, skills: j.out.skills, by: j.by, side: (store.get("jd", {}) || {}).side || false });
    renderJd();
    $("#jdLeft").textContent = agentLeft("jdgap");
  } catch (e) { $("#jdBox").innerHTML = `<div class="card agcard">${agentErr(e)}</div>`; }
  jdBusy = false; $("#jdGap").disabled = false;
}
const skillState = (s) => !s.ids.length ? "none" : s.ids.every((id) => questState(id).done) ? "done" : s.ids.some((id) => seen.has(id)) ? "part" : "gap";
const jdGapIds = (g) => [...new Set(g.skills.filter((s) => ["gap", "part"].includes(skillState(s))).sort((a, b) => b.must - a.must).flatMap((s) => s.ids.filter((id) => !questState(id).done)))];
function renderJd() {
  const box = $("#jdBox"), g = store.get("jd", null);
  if (!box) return;
  if (!g || !g.skills) { box.innerHTML = ""; return; }
  const st = g.skills.map((s) => ({ ...s, st: skillState(s) })), done = st.filter((s) => s.st === "done").length;
  const must = st.filter((s) => s.must), mustDone = must.filter((s) => s.st === "done").length, gaps = jdGapIds(g);
  const icon = { done: "✓", part: "◐", gap: "○", none: "·" }, lab = { done: "Covered", part: "Started", gap: "Gap", none: "Not in the library yet" };
  box.innerHTML = `<div class="card agcard"><div class="agph"><b>Your gaps for ${esc(g.role || "this job")}${g.level ? " · " + esc(g.level) : ""}</b><button class="ghostlink" type="button" id="jdClear">Clear</button></div>
    <p class="muted" style="font-size:14px">You cover ${done} of ${st.length} skills${must.length ? ` (${mustDone} of ${must.length} must-haves)` : ""}. Covered means the quests are done: studied and answered.</p>
    <ul class="agskills">${st.map((s) => `<li class="s-${s.st}"><b class="mk" title="${lab[s.st]}">${icon[s.st]}</b><span><b>${esc(s.skill)}</b>${s.must ? ' <small class="must">must-have</small>' : ""}<span class="agtopics">${s.ids.map((id) => `<button class="lnk" type="button" ${act({ a: "qstep", id })}>${questState(id).done ? "✓ " : ""}${esc(CM[id].title)}</button>`).join("") || `<small class="muted">${lab.none}</small>`}</span></span></li>`).join("")}</ul>
    <div class="acts">${gaps.length ? `<button class="btn" type="button" ${act({ a: "qstep", id: gaps[0] })}>Start with ${esc(CM[gaps[0]].title)}</button><button class="btn quiet" type="button" id="jdSide" ${g.side ? "disabled" : ""}>${g.side ? "Gaps are in your side quests" : "Add gaps to side quests"}</button>` : `<p class="muted">No gaps left in the library topics for this job. Try a live AI interview.</p>`}</div>
    ${agentFoot(g.by)}</div>`;
}
// Quests home: up to two gaps from the target job as side quests.
function jdSide(ch) {
  const g = store.get("jd", null);
  if (!g || !g.side || !g.skills) return [];
  return jdGapIds(g).filter((id) => CM[id] && !ch.ids.includes(id)).slice(0, 2).map((id) => `<button class="sq" type="button" ${act({ a: "qstep", id })}><i class="tdot" style="background:var(--${CM[id].t})"></i><span><b>${esc(CM[id].title)}</b><small>Gap for ${esc(g.role || "your target job")} · side quest</small></span>${ARR}</button>`);
}
document.addEventListener("click", (e) => {
  if (e.target.closest("#jdGap")) return findGaps();
  if (e.target.closest("#jdSide")) { const g = store.get("jd", null); if (g) { g.side = true; store.set("jd", g); renderJd(); if (typeof toast === "function") toast("<span>Gaps added to your side quests</span>"); } return; }
  if (e.target.closest("#jdClear")) { store.set("jd", null); renderJd(); }
});

loadAgentInfo();
// The answer engine can change in Settings: show or hide the agents to match.
document.addEventListener("click", (e) => { if (e.target.closest("#sheetDone")) setTimeout(agentsRefresh, 50); });
