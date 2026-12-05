// What Agent Board's tasks, leases, and schedules rely on from outside its own code, each with the doc that states it.
// Its checks (`claims.ts`) keep to these and nothing more; anything not here is the environment's nondeterministic choice.
export const assumptions = [
  {
    id: "actor-storage-turn",
    says: "A turn's SQLite writes and alarm update up to its first external await commit together, whole or not at all.",
    doc: "core/runtime/SKILL.md (The database is an Actor)",
    rules_out: "a task, its claim, its reply, or its alarm written in part; not a caller stopping after the turn committed",
  },
  {
    id: "actor-alarm",
    says: "An alarm set on an Actor fires `alarm()` at least once at or after the scheduled time.",
    doc: "core/runtime/SKILL.md (The database is an Actor)",
    rules_out: "an armed alarm never firing",
  },
  {
    id: "events-emit",
    says: "An event emitted through `env.EVENTS.emit` is delivered at least once to subscribers.",
    doc: "core/runtime/types/one.d.ts (Events)",
    rules_out: "an emitted event silently dropped once `emit` resolves",
  },
  {
    id: "clocks",
    says: "A server's clock may be set or slewed at any time, and two servers' clocks may differ by any amount.",
    doc: "core/server/checks/assumptions.exs (clocks)",
    rules_out: "nothing: a lease running out or a schedule falling due only paces who may claim and when it fires",
  },
] as const;
