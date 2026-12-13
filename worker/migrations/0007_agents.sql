-- AI agents (see worker/src/agents.js): one row per agent run, to enforce the daily limits and show counts on the
-- review page. No learner text is stored. "who" is a one-way hash: of the account id for signed-in learners, or of the
-- visitor's address and the date for everyone else, so anonymous runs can't be followed from one day to the next.
-- Rows are deleted after 30 days.
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  who TEXT NOT NULL,
  day TEXT NOT NULL,
  steps INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_runs_who ON agent_runs(who, agent, day);
CREATE INDEX IF NOT EXISTS agent_runs_day ON agent_runs(day, agent);
