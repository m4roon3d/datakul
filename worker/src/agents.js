/* AI agents: multi-step helpers that plan, use tools and adjust as they go. The app runs the tools (it grades answers
   with the interview grader, runs SQL and Python in the browser, and knows the learner's progress); the gateway runs the
   model, one step per call, and checks every reply against a fixed shape before the app sees it.

     POST /api/agent { agent, sid?, provider?, model?, ...input } -> { sid, out, left, by }
       agent: interview | debug | coach | sim | jdgap. The first call of a run has no sid and counts against the daily limit;
       later calls carry the sid and count as steps (each agent has a maximum).
     GET/POST /api/admin/agents  (Bearer ADMIN_TOKEN) settings and today's counts.

   Limits keep the free AI allowances safe: each agent has a daily number of runs per learner (signed-in learners are
   counted by account, others by a one-way hash of their address and the date) and a maximum number of steps per run.
   The owner can switch each agent off, change its limit, or require sign-in, on the review page. No learner text is
   stored; agent_runs holds only counts (migration 0007). */
import { authed, maskPII, parseJSON } from "./community.js";
import { sessionUser } from "./accounts.js";

export const AGENTS = {
  interview: { label: "Live mock interviewer", daily: 3, maxSteps: 16, tokens: 1400 },
  debug: { label: "Bug finder", daily: 8, maxSteps: 6, tokens: 1000 },
  coach: { label: "Study coach", daily: 3, maxSteps: 2, tokens: 2000 },
  sim: { label: "Job sim follow-ups", daily: 6, maxSteps: 4, tokens: 1000 },
  jdgap: { label: "Job description gap finder", daily: 3, maxSteps: 2, tokens: 2000 },
};
export const MAX_DAILY = 30;
export const MAX_QUESTIONS = 8; // interview: questions asked before the interviewer must wrap up
export const MAX_PROBES = 3; // debug: test runs before the bug finder must give its hint
export const MAX_FOLLOWUPS = 2; // job sim: follow-up rounds per ticket
const DAY = () => new Date().toISOString().slice(0, 10); // UTC, like the AI allowances (resets 5:30 am IST)
const json = (o, status, cors) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors } });
const clip = (s, n) => String(s ?? "").slice(0, n);
const str = (v, n) => (typeof v === "string" ? v.trim().replace(/\s*—\s*/g, ", ").slice(0, n) : "");
const arr = (v) => (Array.isArray(v) ? v : []);
const int = (v) => (Number.isInteger(Number(v)) && v !== "" && v !== null ? Number(v) : NaN);
async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/* ---------------- settings (meta table, changed on the review page without a deployment) ---------------- */
export async function getSettings(env) {
  let v = {};
  try { const r = await env.DB.prepare("SELECT v FROM meta WHERE k = 'agents'").first(); v = r ? JSON.parse(r.v) : {}; } catch {}
  const a = {};
  for (const [k, d] of Object.entries(AGENTS)) {
    const s = (v.a && v.a[k]) || {};
    const n = Math.round(Number(s.daily));
    a[k] = { on: s.on !== false, daily: Number.isFinite(n) ? Math.min(MAX_DAILY, Math.max(1, n)) : d.daily };
  }
  return { signedIn: v.signedIn === true, a };
}
export async function saveSettings(env, patch) {
  const cur = await getSettings(env);
  if (typeof patch.signedIn === "boolean") cur.signedIn = patch.signedIn;
  for (const k of Object.keys(AGENTS)) {
    const p = patch.a && patch.a[k];
    if (!p) continue;
    if (typeof p.on === "boolean") cur.a[k].on = p.on;
    const n = Math.round(Number(p.daily));
    if (Number.isFinite(n)) cur.a[k].daily = Math.min(MAX_DAILY, Math.max(1, n));
  }
  await env.DB.prepare("INSERT INTO meta (k, v, updated) VALUES ('agents', ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated = excluded.updated")
    .bind(JSON.stringify(cur), Date.now()).run();
  return cur;
}

/* ---------------- runs: daily limit per learner, step limit per run ---------------- */
async function whoOf(request, env) {
  let user = null;
  if (env.GOOGLE_CLIENT_ID) { try { user = await sessionUser(request, env); } catch { user = null; } }
  if (user) return { who: "u:" + (await sha("agent|" + user.id)).slice(0, 24), user: true };
  const ip = request.headers.get("cf-connecting-ip") || "anon";
  return { who: "a:" + (await sha(`${env.ADMIN_TOKEN || "datakul"}|agent|${ip}|${DAY()}`)).slice(0, 24), user: false };
}
async function usedToday(env, who, agent) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_runs WHERE who = ? AND agent = ? AND day = ?").bind(who, agent, DAY()).first();
  return r ? r.n : 0;
}
export async function startRun(env, agent, who, daily) {
  const n = await usedToday(env, who, agent);
  if (n >= daily) return { error: `You've used today's ${daily} ${AGENTS[agent].label.toLowerCase()} run${daily === 1 ? "" : "s"}. ${daily === 1 ? "It resets" : "They reset"} at 5:30 am India time.`, status: 429, limit: true };
  const id = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
  const t = Date.now();
  await env.DB.prepare("INSERT INTO agent_runs (id, agent, who, day, steps, created, updated) VALUES (?, ?, ?, ?, 1, ?, ?)").bind(id, agent, who, DAY(), t, t).run();
  return { id, left: daily - n - 1 };
}
export async function stepRun(env, agent, who, sid) {
  const row = await env.DB.prepare("SELECT agent, who, steps FROM agent_runs WHERE id = ?").bind(clip(sid, 64)).first();
  if (!row || row.who !== who || row.agent !== agent) return { error: "This run has ended. Start a new one.", status: 403 };
  if (row.steps >= AGENTS[agent].maxSteps) return { error: "This run has reached its step limit. Start a new one.", status: 429, limit: true };
  await env.DB.prepare("UPDATE agent_runs SET steps = steps + 1, updated = ? WHERE id = ?").bind(Date.now(), clip(sid, 64)).run();
  return { id: sid, step: row.steps + 1 };
}
export async function pruneRuns(env, days = 30) {
  if (!env.DB) return;
  try { await env.DB.prepare("DELETE FROM agent_runs WHERE created < ?").bind(Date.now() - days * 86400000).run(); } catch {}
}

/* ---------------- shared pieces for replies ---------------- */
const POINTS_RULE = 'Each point is {"t": "what a good answer says, under 20 words", "k": ["2-4 lowercase keywords or short phrases a good answer would literally contain"]}. Keywords must be specific (never generic words like data, use, the, good).';
function points(v, min = 2, max = 4) {
  const out = arr(v).map((p) => ({ t: str(p && p.t, 160), k: [...new Set(arr(p && p.k).map((k) => str(k, 40).toLowerCase()).filter((k) => k.length >= 2))].slice(0, 5) }))
    .filter((p) => p.t && p.k.length >= 2).slice(0, max);
  return out.length >= min ? out : null;
}
const transcript = (turns, n, who) => arr(turns).slice(-n).map((t) => `${t && t.who === "me" ? "CANDIDATE" : who}: ${clip(maskPII(t && t.text), 1500)}${t && t.score != null ? `\n(Quick check: ${int(t.score)}% of key points${arr(t.missed).length ? "; missed: " + arr(t.missed).slice(0, 4).map((m) => clip(m, 120)).join("; ") : ""})` : ""}`).join("\n\n");

/* ---------------- 1. live mock interviewer ---------------- */
const RATINGS = ["Strong hire", "Hire", "Lean hire", "Lean no hire", "No hire"];
function interviewMessages(b) {
  const pr = b.profile || {};
  const bank = arr(b.bank).slice(0, 14).map((q) => ({ n: int(q.n), q: clip(q.q, 300), pts: arr(q.pts).slice(0, 6).map((p) => clip(p, 140)) })).filter((q) => Number.isInteger(q.n));
  const used = new Set(arr(b.used).map(int));
  const asked = int(b.asked) || 0, last = asked >= MAX_QUESTIONS;
  const sys = [
    "Datakul agent: interview.",
    `You are a fair, friendly but rigorous interviewer for a ${clip(pr.role || "Data Engineer", 40)} role (${clip(pr.level || "Mid-level", 20)}) at ${clip(maskPII(pr.company) || "a company", 80)}${pr.domain ? `, ${clip(pr.domain, 40)} sector` : ""}.`,
    "Never claim insider knowledge of how a real company interviews. You run a typical interview for this role.",
    pr.jd ? `The job description says: ${clip(maskPII(pr.jd), 1500)}` : "",
    "You run the interview one turn at a time. Each turn you either ask a question from the BANK, ask one follow-up, or end.",
    "- Ask about 5 main questions from the BANK, varied in topic, easier first, matching the job description where possible. Use a bank question's number in \"bank\"; never reuse a number in USED.",
    "- After an answer that scored under 60% or skipped an important idea, you may ask ONE short follow-up probing what was missing, before moving on. Write its key points yourself.",
    "- \"say\" is 1-2 sentences reacting to the last answer as an interviewer would (neutral, specific, no score, no model answer), then a short bridge. On the first turn, greet and set the scene in 1-2 sentences.",
    last ? "- This is the final turn: you MUST end now with the scorecard." : `- End after at most ${MAX_QUESTIONS} questions in total, or earlier when you have enough signal.`,
    "- When ending, write the scorecard from the whole transcript and the quick-check scores. Be honest and specific.",
    "",
    "Reply with ONLY one JSON object, no prose, no code fence:",
    '{"say": "...", "next": "ask" | "followup" | "end", "bank": <number, for ask>, "question": "<for followup>", "points": [<for followup>],',
    ' "scorecard": {"rating": "' + RATINGS.join('" | "') + '", "verdict": "2 sentences", "strong": ["up to 3"], "work_on": ["up to 3, each naming the topic and what to add"], "next": "one concrete next step"} <only when next is end>}',
    POINTS_RULE,
    "",
    "BANK:",
    ...bank.map((q) => `${q.n}. ${q.q}  [key points: ${q.pts.join("; ")}]`),
    `USED: ${[...used].join(", ") || "none"}`,
    `QUESTIONS ASKED SO FAR: ${asked}`,
  ].filter(Boolean).join("\n");
  const tr = transcript(b.turns, 16, "INTERVIEWER");
  return { msgs: [{ role: "system", content: sys }, { role: "user", content: tr ? "TRANSCRIPT SO FAR:\n" + tr + "\n\nYour next turn." : "Start the interview." }], bank, used, last };
}
export function normInterview(o, ctx) {
  const { bank, used, last } = ctx;
  const out = { say: str(o.say, 600), next: ["ask", "followup", "end"].includes(o.next) ? o.next : "ask" };
  if (last) out.next = "end";
  if (out.next === "end") {
    const s = o.scorecard || {};
    out.scorecard = {
      rating: RATINGS.includes(s.rating) ? s.rating : "Lean hire",
      verdict: str(s.verdict, 400), strong: arr(s.strong).map((x) => str(x, 200)).filter(Boolean).slice(0, 3),
      work_on: arr(s.work_on).map((x) => str(x, 220)).filter(Boolean).slice(0, 3), next: str(s.next, 240),
    };
    if (!out.scorecard.verdict) throw new Error("scorecard is missing its verdict");
    return out;
  }
  if (out.next === "followup") {
    const pts = points(o.points), q = str(o.question, 400);
    if (pts && q.length >= 15) return { ...out, question: q, points: pts };
    out.next = "ask"; // a follow-up without usable points becomes the next bank question
  }
  const n = int(o.bank), free = bank.filter((q) => !used.has(q.n));
  const pick = bank.find((q) => q.n === n && !used.has(n)) || free[0];
  if (!pick) return { say: out.say, next: "end", scorecard: null, needEnd: true };
  return { ...out, bank: pick.n };
}

/* ---------------- 2. bug finder (SQL and Python practice) ---------------- */
function debugMessages(b) {
  const isSql = b.lang === "sql";
  const probes = arr(b.probes).slice(0, MAX_PROBES);
  const mustHint = probes.length >= MAX_PROBES || b.final === true;
  const sys = [
    "Datakul agent: debug.",
    `You are a patient debugging coach. A learner's ${isSql ? "SQL query" : "Python code"} for a practice problem gives the wrong result. Find the bug, then give ONE hint.`,
    "You may test a hypothesis before hinting. The app runs your test and shows you the output.",
    isSql
      ? "- To test: {\"action\": \"run\", \"query\": \"one read-only SELECT or WITH ... SELECT on the same tables\", \"why\": \"what you're checking\"}. You see up to 15 rows. Good tests: run part of the learner's query, count duplicates, look for NULLs or ties."
      : "- To test: {\"action\": \"run\", \"setup\": \"Python statements building inputs\", \"call\": \"one expression calling the learner's function\", \"why\": \"what you're checking\"}. You see the learner's output and the reference output for that input. Good tests: empty input, ties, duplicates, boundaries.",
    `- You have at most ${MAX_PROBES} tests. ${mustHint ? "You have used them: give the hint now." : `Tests used: ${probes.length}.`}`,
    "- To finish: {\"action\": \"hint\", \"verdict\": \"Correct\" | \"Nearly there\" | \"Not yet\", \"line\": \"the exact clause or line that is wrong, copied from the learner's code\", \"bug\": \"one sentence: what is wrong and which rows or inputs expose it\", \"hint\": \"one or two sentences that move them forward without giving the fix away\"}.",
    "- The REFERENCE SOLUTION is private: never quote it, never write the corrected code. Other correct approaches are fine; judge by behaviour.",
    "Reply with ONLY one JSON object, no prose, no code fence.",
    "",
    `PROBLEM: ${clip(b.title, 120)}`,
    clip(b.prompt, 2500),
    "",
    `LEARNER'S CODE:\n${clip(b.code, 5000)}`,
    `LAST RUN: ${clip(b.result, 800)}`,
    "",
    `REFERENCE SOLUTION (private):\n${clip(b.reference, 3000)}`,
  ].join("\n");
  const tests = probes.map((p, i) => `TEST ${i + 1}: ${clip(p.why, 200)}\n${clip(p.query || `${p.setup || ""}\n${p.call || ""}`, 800)}\nOUTPUT:\n${clip(p.out, 1500)}`).join("\n\n");
  return { msgs: [{ role: "system", content: sys }, { role: "user", content: tests ? tests + "\n\nYour next step." : "Your first step." }], mustHint, isSql };
}
export function normDebug(o, ctx) {
  if (o.action === "run" && !ctx.mustHint) {
    if (ctx.isSql) {
      const q = str(o.query, 1500).replace(/;\s*$/, "");
      if (/^(select|with)\b/i.test(q) && !q.includes(";")) return { action: "run", query: q, why: str(o.why, 200) };
    } else {
      const call = str(o.call, 400);
      if (call) return { action: "run", setup: str(o.setup, 1500), call, why: str(o.why, 200) };
    }
    throw new Error("the test it asked for isn't allowed");
  }
  const verdict = ["Correct", "Nearly there", "Not yet"].includes(o.verdict) ? o.verdict : "Not yet";
  const hint = str(o.hint, 500);
  if (!hint) throw new Error("no hint given");
  return { action: "hint", verdict, line: str(o.line, 300), bug: str(o.bug, 400), hint };
}

/* ---------------- 3. study coach ---------------- */
const KINDS = ["learn", "answer", "review", "code", "sim", "cert"];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
function coachMessages(b) {
  const opts = {};
  for (const k of KINDS) opts[k] = arr(b.options && b.options[k]).slice(0, 12).map((x) => ({ id: clip(x.id, 60), t: clip(x.t, 120), n: clip(x.n, 80) })).filter((x) => x.id);
  const days = arr(b.days).filter((d) => WEEKDAYS.includes(d)).slice(0, 7);
  const sys = [
    "Datakul agent: coach.",
    `You are a study coach for a learner on the ${clip(b.track || "Data Engineer", 40)} path. Plan the rest of their week from the OPTIONS below.`,
    `They have about ${Math.min(180, Math.max(10, int(b.minutes) || 30))} minutes a day. Rough costs: learn 8 min, answer 6, review 4, code 15, sim 15, cert 10 (a short exam set).`,
    "- Reviews that are due come first. Then the next quests in their chapter (learn, then answer the same topic). Weak answers (under 60%) are worth a retry. Mix in one code problem or job sim day if time allows. Rest days are fine if they asked for fewer days.",
    "- Only use items from OPTIONS, with their exact id and kind. Do not invent topics. Each item at most once in the week.",
    "- \"why\" is a short reason under 12 words. \"note\" is 1-2 encouraging, specific sentences about the week's focus, using their stats.",
    "Reply with ONLY one JSON object, no prose, no code fence:",
    '{"note": "...", "days": [{"day": "Mon", "items": [{"kind": "learn", "id": "...", "why": "..."}]}]}',
    `Plan these days only: ${days.join(", ") || "Mon, Tue, Wed, Thu, Fri"}.`,
    "",
    `STATS: ${clip(JSON.stringify(b.stats || {}), 600)}`,
    "OPTIONS:",
    ...KINDS.filter((k) => opts[k].length).map((k) => `${k}: ` + opts[k].map((x) => `${x.id} (${x.t}${x.n ? ", " + x.n : ""})`).join("; ")),
  ].join("\n");
  return { msgs: [{ role: "system", content: sys }, { role: "user", content: "Write the plan." }], opts, days };
}
export function normCoach(o, ctx) {
  const ok = {}; KINDS.forEach((k) => (ok[k] = new Set(ctx.opts[k].map((x) => x.id))));
  const usedIds = new Set();
  const days = arr(o.days).filter((d) => d && WEEKDAYS.includes(d.day) && (!ctx.days.length || ctx.days.includes(d.day))).slice(0, 7).map((d) => ({
    day: d.day,
    items: arr(d.items).filter((it) => it && KINDS.includes(it.kind) && ok[it.kind].has(String(it.id)) && !usedIds.has(it.kind + ":" + it.id) && usedIds.add(it.kind + ":" + it.id))
      .slice(0, 4).map((it) => ({ kind: it.kind, id: String(it.id), why: str(it.why, 120) })),
  })).filter((d) => d.items.length);
  if (!days.length) throw new Error("the plan had no usable items");
  return { note: str(o.note, 320), days };
}

/* ---------------- 4. job sim follow-ups ---------------- */
function simMessages(b) {
  const round = Math.max(1, int(b.round) || 1), last = round > MAX_FOLLOWUPS;
  const sys = [
    "Datakul agent: sim.",
    `You are ${clip(b.from, 60)}, ${clip(b.fromRole, 60)} at ${clip(b.company, 60)}, a fictional Indian company. You sent a ticket to a new ${clip(b.role, 40)} in their first week, and you're now in a work chat thread with them.`,
    "Stay in character: busy, realistic, polite, never a teacher. Do not invent facts that contradict the ticket.",
    last
      ? "- This thread is wrapping up: react to their latest reply in 2-3 sentences and close the thread. Set done to true and leave followup empty."
      : "- React to their latest reply in 2-3 sentences, then push the work forward with ONE realistic twist that tests judgement: push back on their plan, add a constraint (a deadline, a stakeholder, a cost), or change a requirement. Ask them for one specific thing. Write the key points a good reply to that would make.",
    "- \"coach\" steps out of character: one line on what a senior would do differently in their latest reply (or praise if it was strong).",
    "Reply with ONLY one JSON object, no prose, no code fence:",
    '{"reply": "your chat message, in character", "followup": "the one thing you ask them for, or empty", "points": [...], "done": false, "coach": "..."}',
    POINTS_RULE,
    "",
    `TICKET: ${clip(b.ticket, 900)}`,
    `ORIGINAL TASK: ${clip(b.task, 300)}`,
    `KEY POINTS OF THE ORIGINAL TASK: ${arr(b.points).slice(0, 8).map((p) => clip(p, 160)).join("; ")}`,
  ].join("\n");
  const tr = arr(b.thread).slice(-6).map((t) => `${t && t.who === "me" ? "NEW HIRE" : clip(b.from, 40).toUpperCase()}: ${clip(maskPII(t && t.text), 1500)}${t && t.score != null ? ` (quick check ${int(t.score)}%)` : ""}`).join("\n\n");
  return { msgs: [{ role: "system", content: sys }, { role: "user", content: "THREAD:\n" + tr }], last };
}
export function normSim(o, ctx) {
  const reply = str(o.reply, 900);
  if (!reply) throw new Error("no reply");
  const coach = str(o.coach, 300);
  if (ctx.last || o.done === true) return { reply, coach, done: true };
  const fu = str(o.followup, 400), pts = points(o.points);
  if (!fu || !pts) return { reply, coach, done: true };
  return { reply, followup: fu, points: pts, coach, done: false };
}

/* ---------------- 5. job description gap finder ---------------- */
function jdMessages(b) {
  const topics = arr(b.topics).slice(0, 90).map((t) => ({ id: clip(t.id, 60), t: clip(t.t, 100) })).filter((t) => t.id);
  const sys = [
    "Datakul agent: jdgap.",
    "You read a job description for a data role and map what it asks for to topics in the Datakul library.",
    "- List the skills the job really needs (8-14), most important first. Mark must-haves (stated as required, or central to the role).",
    "- For each skill, give up to 3 TOPIC ids that teach it, from the list only, exact ids. If no topic fits, give an empty list.",
    "- Also give role (a short title) and level (Junior, Mid-level or Senior, from years or wording).",
    "Reply with ONLY one JSON object, no prose, no code fence:",
    '{"role": "...", "level": "...", "skills": [{"skill": "short name", "must": true, "ids": ["topic-id"]}]}',
    "",
    "TOPICS (id: title):",
    ...topics.map((t) => `${t.id}: ${t.t}`),
  ].join("\n");
  return { msgs: [{ role: "system", content: sys }, { role: "user", content: "JOB DESCRIPTION:\n" + clip(maskPII(b.jd), 4000) }], ids: new Set(topics.map((t) => t.id)) };
}
export function normJd(o, ctx) {
  const skills = arr(o.skills).map((s) => ({ skill: str(s && s.skill, 60), must: !!(s && s.must), ids: [...new Set(arr(s && s.ids).map(String).filter((id) => ctx.ids.has(id)))].slice(0, 3) }))
    .filter((s) => s.skill).slice(0, 14);
  if (skills.length < 2) throw new Error("too few skills found");
  return { role: str(o.role, 80), level: str(o.level, 40), skills };
}

/* ---------------- the step: build, call, check, repair once ---------------- */
const BUILD = {
  interview: [interviewMessages, normInterview],
  debug: [debugMessages, normDebug],
  coach: [coachMessages, normCoach],
  sim: [simMessages, normSim],
  jdgap: [jdMessages, normJd],
};
export function validInput(agent, b) {
  if (agent === "debug") return String(b.code || "").trim().length >= 10 && !!b.reference;
  if (agent === "coach") return KINDS.some((k) => arr(b.options && b.options[k]).length);
  if (agent === "sim") return arr(b.thread).some((t) => t && t.who === "me" && String(t.text || "").trim());
  if (agent === "jdgap") return String(b.jd || "").trim().length >= 60 && arr(b.topics).length >= 5;
  if (agent === "interview") return arr(b.bank).length >= 3;
  return false;
}
export async function runStep(agent, body, env, deps) {
  const [build, norm] = BUILD[agent];
  const ctx = build(body);
  const opts = { maxTokens: AGENTS[agent].tokens, mode: "agent-" + agent, prefer: body.provider ? { provider: String(body.provider), model: String(body.model || "") } : null };
  let msgs = ctx.msgs, last = null, err = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await deps.complete(msgs, env, opts);
    last = r;
    try {
      const out = norm(parseJSON(r.text), ctx);
      if (out.needEnd) { // the interviewer ran out of bank questions without ending: ask once more for the scorecard
        const again = build({ ...body, asked: MAX_QUESTIONS });
        const r2 = await deps.complete(again.msgs, env, opts);
        return { out: norm(parseJSON(r2.text), again), by: `${r2.provider} · ${r2.model}` };
      }
      return { out, by: `${r.provider} · ${r.model}` };
    } catch (e) {
      err = e;
      msgs = [...ctx.msgs, { role: "assistant", content: clip(r.text, 6000) }, { role: "user", content: `That reply can't be used (${clip(e.message, 160)}). Reply again with only the JSON object in the exact shape asked for.` }];
    }
  }
  throw new Error("The AI's reply couldn't be used: " + (err ? err.message : "unknown") + (last ? ` (${last.provider})` : ""));
}

/* ---------------- routes ---------------- */
export async function handleAgents(request, url, env, cors, deps) {
  const p = url.pathname;
  if (p === "/api/admin/agents") {
    if (!env.ADMIN_TOKEN) return json({ error: "Admin is off. Set the ADMIN_TOKEN secret." }, 503, cors);
    if (!(await authed(request, env))) return json({ error: "Wrong or missing admin token." }, 401, cors);
    if (!env.DB) return json({ error: "Agents need the database." }, 503, cors);
    if (request.method === "POST") { let b = {}; try { b = await request.json(); } catch {} await saveSettings(env, b); }
    return json(await adminOverview(env, deps), 200, cors);
  }
  if (p === "/api/agents" && request.method === "GET") {
    if (!env.DB) return json({ agents: {} }, 200, cors);
    const s = await getSettings(env), { who, user } = await whoOf(request, env);
    const agents = {};
    for (const [k, d] of Object.entries(AGENTS)) agents[k] = { label: d.label, on: s.a[k].on, daily: s.a[k].daily, left: Math.max(0, s.a[k].daily - (await usedToday(env, who, k))) };
    return json({ agents, signedIn: s.signedIn && !!env.GOOGLE_CLIENT_ID, user }, 200, cors);
  }
  if (p !== "/api/agent" || request.method !== "POST") return null;
  const ip = request.headers.get("cf-connecting-ip") || "anon";
  if (deps.rateLimited("agent:" + ip)) return json({ error: "You're going quickly. Please wait a few minutes." }, 429, cors);
  if (!env.DB) return json({ error: "Agents need the database." }, 503, cors);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Request body must be JSON." }, 400, cors); }
  const agent = String(body.agent || "");
  if (!AGENTS[agent]) return json({ error: "Unknown agent." }, 400, cors);
  if (!validInput(agent, body)) return json({ error: "Nothing to work on yet." }, 400, cors);
  const s = await getSettings(env);
  if (!s.a[agent].on) return json({ error: `The ${AGENTS[agent].label.toLowerCase()} is switched off for now.`, off: true }, 403, cors);
  const { who, user } = await whoOf(request, env);
  if (s.signedIn && env.GOOGLE_CLIENT_ID && !user) return json({ error: "Sign in (in Settings) to use the AI agents.", signin: true }, 401, cors);
  const run = body.sid ? await stepRun(env, agent, who, body.sid) : await startRun(env, agent, who, s.a[agent].daily);
  if (run.error) return json({ error: run.error, limit: !!run.limit }, run.status, cors);
  try {
    const r = await runStep(agent, body, env, deps);
    const left = run.left != null ? run.left : Math.max(0, s.a[agent].daily - (await usedToday(env, who, agent)));
    return json({ sid: run.id, out: r.out, by: r.by, left }, 200, cors);
  } catch (e) {
    return json({ error: clip(e.message, 300) }, 502, cors);
  }
}

export async function adminOverview(env, deps) {
  const s = await getSettings(env), day = DAY();
  let rows = [], week = [];
  try {
    rows = (await env.DB.prepare("SELECT agent, COUNT(*) AS runs, SUM(steps) AS steps, COUNT(DISTINCT who) AS people FROM agent_runs WHERE day = ? GROUP BY agent").bind(day).all()).results || [];
    const since = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
    week = (await env.DB.prepare("SELECT day, COUNT(*) AS runs, SUM(steps) AS steps FROM agent_runs WHERE day >= ? GROUP BY day ORDER BY day").bind(since).all()).results || [];
  } catch (e) { return { settings: s, error: "The agent_runs table is missing. It is created by migration 0007 on the next deploy.", agents: [] }; }
  const resting = deps && deps.resting ? await deps.resting() : [];
  return {
    settings: s, day, week, resting, accounts: !!env.GOOGLE_CLIENT_ID,
    agents: Object.entries(AGENTS).map(([k, d]) => { const r = rows.find((x) => x.agent === k) || {}; return { id: k, label: d.label, maxSteps: d.maxSteps, ...s.a[k], runs: r.runs || 0, steps: r.steps || 0, people: r.people || 0 }; }),
  };
}
