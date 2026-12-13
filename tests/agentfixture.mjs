// Scripted AI replies for the agents in browser tests (tests/l2server.mjs). Each reply follows the shape the gateway asks for.
export function agentReply(agent, messages) {
  const sys = messages[0].content, user = messages[messages.length - 1].content;
  if (agent === "interview") {
    const asked = +(sys.match(/QUESTIONS ASKED SO FAR: (\d+)/) || [0, 0])[1];
    const bank = [...sys.matchAll(/^(\d+)\. /gm)].map((m) => +m[1]);
    if (sys.includes("you MUST end now") || asked >= 3) return { say: "Thanks, that's all from me.", next: "end", scorecard: { rating: "Lean hire", verdict: "Clear on basics, thin on trade-offs. Add one concrete example per answer.", strong: ["Structured answers"], work_on: ["Idempotency: say how a rerun avoids duplicates"], next: "Redo the idempotency quest, then try another live interview." } };
    if (asked === 1) return { say: "You mentioned retries; let me push on that.", next: "followup", question: "How would you make that retry safe to run twice?", points: [{ t: "Use a merge or upsert on a key", k: ["merge", "upsert"] }, { t: "Overwrite the partition", k: ["overwrite", "partition"] }] };
    return { say: asked ? "Good. Next one." : "Hi, thanks for joining. Let's start with your fundamentals.", next: "ask", bank: bank[asked] || bank[0] };
  }
  if (agent === "debug") {
    if (!user.includes("TEST 1")) return sys.includes("SQL query") ? { action: "run", query: "SELECT 1 AS checked", why: "check the grouping" } : { action: "run", setup: "", call: "None", why: "try an empty input" };
    const line = (sys.split("LEARNER'S CODE:\n")[1] || "").split("\n").find((l) => l.trim()) || "";
    return { action: "hint", verdict: "Not yet", line: line.trim(), bug: "The query counts rows, not distinct customers, so repeat orders inflate the total.", hint: "Look at what you count in the aggregate when the same customer appears twice." };
  }
  if (agent === "coach") {
    const opts = {};
    (sys.split("OPTIONS:\n")[1] || "").split("\n").forEach((l) => { const m = l.match(/^(\w+): (.+)$/); if (m) opts[m[1]] = [...m[2].matchAll(/(?:^|; )([^\s;]+) \(/g)].map((x) => x[1]); });
    const days = (sys.match(/Plan these days only: (.+)\./) || [0, "Mon"])[1].split(", ");
    const pick = (k, i) => (opts[k] && opts[k][i] ? [{ kind: k, id: opts[k][i], why: k === "learn" ? "Next quest in your chapter" : "Keeps you moving" }] : []);
    return { note: "Finish your next quests, then one practice problem to lock it in.", days: days.map((d, i) => ({ day: d, items: [...pick("review", i), ...pick("learn", i), ...pick("answer", i), ...(i === 0 ? pick("code", 0) : [])] })) };
  }
  if (agent === "sim") {
    if (sys.includes("wrapping up")) return { reply: "Perfect, that's what I needed. Thanks for handling this so quickly.", done: true, coach: "Good close: you confirmed the next step." };
    return { reply: "Thanks, that's clear. But finance closes the books at 4 pm today.", followup: "Can we skip the full reload and still give finance correct numbers by 4 pm?", points: [{ t: "Reload only the affected day", k: ["affected day", "one day"] }, { t: "Reconcile totals before sending", k: ["reconcil", "totals"] }], done: false, coach: "A senior would name the root cause in one line first." };
  }
  if (agent === "jdgap") {
    const ids = [...sys.matchAll(/^([a-z0-9-]+): /gm)].map((m) => m[1]);
    return { role: "Data Engineer", level: "Mid-level", skills: [{ skill: "Spark", must: true, ids: ids.slice(0, 2) }, { skill: "Kafka streaming", must: true, ids: ids.slice(2, 3) }, { skill: "Airflow", must: false, ids: ids.slice(3, 4) }, { skill: "Terraform", must: false, ids: [] }] };
  }
  return {};
}
