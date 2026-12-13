// AI agents and smart routing: daily limits, step limits, run ownership, owner settings, reply checks, and the
// model order when a model is resting. D1 on Node's SQLite; every AI call is stubbed.
import { readFileSync } from "node:fs";
import { D1Mock } from "./d1mock.mjs";
import worker, { routePlan } from "../worker/src/index.js";
import { normInterview, normDebug, normCoach, normSim, normJd, AGENTS, MAX_QUESTIONS } from "../worker/src/agents.js";
import { clearResting, restingModels } from "../worker/src/usage.js";

const DB = new D1Mock();
for (const f of ["0001_init.sql", "0002_usage.sql", "0003_accounts.sql", "0004_cert_questions.sql", "0005_answer_cache.sql", "0006_videos.sql", "0007_agents.sql"])
  await DB.exec(readFileSync(new URL("../worker/migrations/" + f, import.meta.url), "utf8"));
const env = { GROQ_API_KEY: "k", MISTRAL_API_KEY: "m", ADMIN_TOKEN: "tok", DB };

const REPLIES = {
  interview: { say: "Thanks. Let's start.", next: "ask", bank: 2 },
  debug: { action: "run", query: "SELECT user_id, COUNT(*) FROM orders GROUP BY user_id", why: "check duplicates" },
  coach: { note: "Reviews first.", days: [{ day: "Mon", items: [{ kind: "review", id: "cdc", why: "due today" }, { kind: "learn", id: "made-up", why: "x" }] }] },
  sim: { reply: "Thanks, that helps.", followup: "Finance wants it by 4 pm. What do you skip?", points: [{ t: "Keep the reconciliation check", k: ["reconcil", "check"] }, { t: "Tell finance the risk", k: ["risk", "finance"] }], done: false, coach: "Good." },
  jdgap: { role: "Data Engineer", level: "Mid-level", skills: [{ skill: "Spark", must: true, ids: ["spark", "nope"] }, { skill: "Airflow", must: false, ids: ["orchestration"] }] },
};
const calls = [];
let bad = 0; // when > 0, the next replies are not JSON (to test the repair retry)
let fail429 = new Set(); // models that answer 429
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body), sys = body.messages[0].content;
  calls.push({ model: body.model, sys: sys.slice(0, 40), all: JSON.stringify(body.messages), url: String(url) });
  if (fail429.has(body.model)) return new Response("busy", { status: 429 });
  const m = sys.match(/^Datakul agent: (\w+)\./);
  let content = m ? JSON.stringify(REPLIES[m[1]]) : "OK";
  if (bad > 0) { bad--; content = "Sure! Here's your plan: it's great."; }
  return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
};
const post = (path, b, ip = "1.1.1.1", headers = {}) => worker.fetch(new Request("https://gw" + path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...headers }, body: JSON.stringify(b) }), env, { waitUntil() {} });
const get = (path, ip = "1.1.1.1", headers = {}) => worker.fetch(new Request("https://gw" + path, { headers: { "cf-connecting-ip": ip, ...headers } }), env, { waitUntil() {} });

const fail = [];
const want = (c, m) => { if (!c) fail.push(m); else console.log("ok -", m); };
const bank = [{ n: 1, q: "What is CDC?", pts: ["log based"] }, { n: 2, q: "Explain idempotency", pts: ["same result"] }, { n: 3, q: "SCD2?", pts: ["history"] }];

/* ---- interview run: start, steps, ownership ---- */
let r = await post("/api/agent", { agent: "interview", bank, used: [], turns: [], asked: 0, profile: { role: "Data Engineer", company: "Call me at 9876543210" } });
let j = await r.json();
want(r.status === 200 && j.sid && j.out.next === "ask" && j.out.bank === 2, "interview starts and asks a bank question");
want(j.left === AGENTS.interview.daily - 1, "start counts one run against the daily limit");
const lastSys = calls[calls.length - 1];
want(calls.some((c) => c.all.includes("[number]")) && !calls.some((c) => c.all.includes("9876543210")), "phone numbers are masked before reaching the AI");
const sid = j.sid;
r = await post("/api/agent", { agent: "interview", sid, bank, used: [2], turns: [{ who: "ai", text: "Q" }, { who: "me", text: "An answer", score: 40, missed: ["same result"] }], asked: 1 });
j = await r.json();
want(r.status === 200 && j.out.bank === 1, "a used bank number is replaced with an unused one");
r = await post("/api/agent", { agent: "interview", sid, bank, used: [], asked: 1, turns: [] }, "2.2.2.2");
want(r.status === 403, "another visitor can't continue someone else's run");

/* ---- daily limit ---- */
for (let i = 0; i < AGENTS.interview.daily - 1; i++) await post("/api/agent", { agent: "interview", bank, used: [], turns: [], asked: 0 });
r = await post("/api/agent", { agent: "interview", bank, used: [], turns: [], asked: 0 });
j = await r.json();
want(r.status === 429 && j.limit && /reset/.test(j.error), "the daily limit stops a new run with a clear message");
r = await post("/api/agent", { agent: "interview", bank, used: [], turns: [], asked: 0 }, "3.3.3.3");
want(r.status === 200, "the limit is per learner");
const st = await (await get("/api/agents")).json();
want(st.agents.interview.left === 0 && st.agents.debug.left === AGENTS.debug.daily, "the app can read what's left today");

/* ---- step limit ---- */
await DB.prepare("UPDATE agent_runs SET steps = ? WHERE id = ?").bind(AGENTS.interview.maxSteps, sid).run();
r = await post("/api/agent", { agent: "interview", sid, bank, used: [], turns: [], asked: 2 });
want(r.status === 429, "a run stops at its step limit");

/* ---- owner settings ---- */
r = await post("/api/admin/agents", { a: { debug: { on: false }, coach: { daily: 99 } } }, "1.1.1.1", { authorization: "Bearer tok" });
j = await r.json();
want(r.status === 200 && j.settings.a.debug.on === false && j.settings.a.coach.daily === 30, "the owner can switch an agent off and limits are capped at 30");
want(j.agents.find((a) => a.id === "interview").runs >= 4 && Array.isArray(j.resting), "the review page sees today's run counts and resting models");
r = await post("/api/agent", { agent: "debug", lang: "sql", code: "SELECT * FROM orders", reference: "SELECT 1", title: "t", prompt: "p" });
want(r.status === 403, "a switched-off agent refuses runs");
r = await post("/api/admin/agents", { a: { debug: { on: true } } }, "1.1.1.1", { authorization: "Bearer nope" });
want(r.status === 401, "settings need the admin token");
await post("/api/admin/agents", { a: { debug: { on: true } } }, "1.1.1.1", { authorization: "Bearer tok" });

/* ---- the other agents end to end ---- */
r = await post("/api/agent", { agent: "debug", lang: "sql", code: "SELECT * FROM orders", reference: "SELECT 1", title: "t", prompt: "p", probes: [] });
j = await r.json();
want(r.status === 200 && j.out.action === "run" && j.out.query.startsWith("SELECT"), "bug finder can ask to run a test query");
r = await post("/api/agent", { agent: "coach", options: { review: [{ id: "cdc", t: "CDC" }], learn: [{ id: "spark", t: "Spark" }] }, days: ["Mon", "Tue"] });
j = await r.json();
want(r.status === 200 && j.out.days[0].items.length === 1 && j.out.days[0].items[0].id === "cdc", "coach keeps only items it was offered");
r = await post("/api/agent", { agent: "sim", round: 1, from: "Priya", thread: [{ who: "them", text: "ticket" }, { who: "me", text: "my reply", score: 70 }] });
j = await r.json();
want(r.status === 200 && j.out.followup && j.out.points.length === 2 && !j.out.done, "job sim colleague pushes back with a follow-up and key points");
r = await post("/api/agent", { agent: "jdgap", jd: "We need a data engineer with Spark, Airflow, Kafka, dbt and strong SQL for payments data. ".repeat(2), topics: ["spark", "orchestration", "kafka", "dbt", "sql"].map((id) => ({ id, t: id })) });
j = await r.json();
want(r.status === 200 && j.out.skills[0].ids.join() === "spark", "gap finder drops topic ids it wasn't given");
r = await post("/api/agent", { agent: "jdgap", jd: "short", topics: [] });
want(r.status === 400, "empty input is refused before any AI call");

/* ---- repair retry ---- */
bad = 1;
r = await post("/api/agent", { agent: "coach", options: { review: [{ id: "cdc", t: "CDC" }] } }, "4.4.4.4");
want(r.status === 200, "a reply that isn't JSON gets one repair attempt");
bad = 2;
r = await post("/api/agent", { agent: "coach", options: { review: [{ id: "cdc", t: "CDC" }] } }, "4.4.4.4");
want(r.status === 502, "two unusable replies give a clear error, not a broken plan");

/* ---- reply checks ---- */
let threw;
const ictx = { bank: bank.map((b) => ({ ...b })), used: new Set([1, 2, 3]), last: false };
want(normInterview({ next: "ask", bank: 1 }, ictx).needEnd, "interviewer with no questions left is asked to end");
want(normInterview({ next: "end", scorecard: { rating: "Superb", verdict: "Solid round." } }, { ...ictx, used: new Set() }).scorecard.rating === "Lean hire", "an unknown rating falls back to a fixed scale");
threw = false; try { normInterview({ next: "ask", bank: 1, say: "Hi" }, { ...ictx, used: new Set(), last: true }); } catch { threw = true; }
want(threw, "on the final turn, a reply without a scorecard is sent back for repair");
want(normInterview({ next: "followup", question: "Why?", points: [] }, { ...ictx, used: new Set() }).next === "ask", "a follow-up without key points becomes a bank question");
threw = false; try { normDebug({ action: "run", query: "DROP TABLE orders" }, { isSql: true, mustHint: false }); } catch { threw = true; }
want(threw, "bug finder can only run read-only queries");
threw = false; try { normDebug({ action: "run", query: "SELECT 1; DELETE FROM t" }, { isSql: true, mustHint: false }); } catch { threw = true; }
want(threw, "bug finder can't chain statements");
threw = false; try { normDebug({ action: "run", query: "SELECT 1" }, { isSql: true, mustHint: true }); } catch { threw = true; }
want(threw, "after its tests, the bug finder must give a hint");
want(normSim({ reply: "Thanks", followup: "More?", points: [{ t: "a", k: ["x1", "y1"] }, { t: "b", k: ["z1", "w1"] }] }, { last: true }).done, "the last job sim round closes the thread");
want(normCoach({ days: [{ day: "Mon", items: [{ kind: "learn", id: "a" }, { kind: "learn", id: "a" }] }] }, { opts: { learn: [{ id: "a" }], answer: [], review: [], code: [], sim: [], cert: [] }, days: [] }).days[0].items.length === 1, "coach never plans the same item twice");
want(normJd({ skills: [{ skill: "SQL", ids: ["x"] }, { skill: "Spark", ids: [] }] }, { ids: new Set(["y"]) }).skills[0].ids.length === 0, "gap finder ids must come from the list");
want(MAX_QUESTIONS === 8, "interviews end by 8 questions");

/* ---- smart routing ---- */
const groq = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
let plan = routePlan(["groq", "mistral"], "groq", groq[0], new Set());
want(plan.map((x) => x[1]).join() === `${groq[0]},mistral-small-latest`, "with nothing resting, one model per provider as before");
plan = routePlan(["groq", "mistral"], "groq", groq[0], new Set(["groq|" + groq[0]]));
want(plan[0][1] === groq[1] && plan[1][1] === groq[2] && plan[plan.length - 1][1] === groq[0], "a resting Groq model hands over to its sibling models first, and goes last");
// a real 429 in the log makes the model rest
clearResting();
const day = new Date().toISOString().slice(0, 10);
await DB.prepare("INSERT INTO usage (day, ts, provider, model, mode, ok, status, ms, tin, tout, reported, fallback) VALUES (?, ?, 'groq', ?, 'tutor', 0, 429, 10, 0, 0, 0, 0)").bind(day, Date.now() + 50, groq[0]).run();
const rest = await restingModels(env);
want(rest.set.has("groq|" + groq[0]) && /busy/.test(rest.why["groq|" + groq[0]]), "a model that said busy rests for a while");
calls.length = 0;
r = await post("/api/chat", { mode: "tutor", provider: "groq", model: groq[0], question: "what is cdc" });
await r.text();
want(calls[0] && calls[0].model === groq[1], "the tutor goes straight to a sibling model instead of waiting on a busy one");
clearResting();
await DB.prepare("INSERT INTO usage (day, ts, provider, model, mode, ok, status, ms, tin, tout, reported, fallback) VALUES (?, ?, 'groq', ?, 'tutor', 1, 200, 10, 0, 0, 0, 0)").bind(day, Date.now() + 100, groq[0]).run();
want(!(await restingModels(env)).set.has("groq|" + groq[0]), "a success after the busy reply ends the rest");
const status = await (await get("/api/admin/agents", "1.1.1.1", { authorization: "Bearer tok" })).json();
want(Array.isArray(status.week) && status.week.length >= 1, "review page gets the last 7 days of runs");

if (fail.length) { console.error("FAILED:\n- " + fail.join("\n- ")); process.exit(1); }
console.log("ALL AGENT TESTS PASSED");
