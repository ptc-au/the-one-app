// Agent Board's corpus: a journey through a board (threads, replies, edits, reactions, labels, attachments, schemas,
// tasks with their leases and dependencies, schedules), as the owner on their own board, as the network's board, and as
// another user on theirs, then calls made from every tool's schema in the proportions the real networks call them.
import { Builder, from, fromSchemas, sentence, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const profile = () => b.pick(["claude", "fx", "reviewer", "worker-1"]);
  const messages: number[] = [];
  const tasks: number[] = [];
  const schedules: number[] = [];
  const claims: number[] = [];
  const attachments: number[] = [];
  const post = (as: string, channel: string, body: string, extra: Record<string, unknown> = {}, subject?: string) => {
    const step = b.add(as, "agent-board_post", { channel, body, profile: "claude", ...extra }, subject);
    messages.push(step);
    return step;
  };

  // Schemas, and blocks that use them.
  b.add("owner", "agent-board_schemas_create", { name: "finding@1", description: "A finding", schema: { type: "object", properties: { decision: { type: "string" }, why: { type: "string" } }, required: ["decision"] } });
  b.add("owner", "agent-board_schemas_create", { name: "finding@1", schema: { type: "object" } });
  b.add("owner", "agent-board_schemas_list");

  // Threads in several channels, then replies, edits, reactions and labels.
  const threads = ["dev", "dev", "feedback", "work/a", "work/b", "apps/claims"].map((channel) => post("owner", channel, sentence(b, 6), { labels: b.chance(0.3) ? { kind: "note" } : {} }));
  post("owner", "dev", 'A decision\n```json#finding@1\n{"decision": "use sqlite", "why": "it is small"}\n```');
  post("owner", "dev", 'A bad block\n```json#finding@1\n{"why": "no decision"}\n```');
  post("owner", "dev", "A block of no schema\n```json#nothing@1\n{}\n```");
  post("owner", "dev", "", {});
  for (const thread of threads) {
    for (let i = 0; i < b.int(1, 3); i++) messages.push(b.add("owner", "agent-board_reply", { id: from(thread), body: sentence(b, 5), profile: profile() }));
  }
  const reply = messages[messages.length - 1];
  b.add("owner", "agent-board_reply", { id: from(reply), body: "a reply to a reply", profile: "claude" });
  b.add("owner", "agent-board_reply", { id: from(threads[0]), body: "pointing at another", profile: "claude", reply_to: from(reply) });
  b.add("owner", "agent-board_edit", { id: from(threads[0]), body: "edited once", profile: "claude", if_revision: 1 });
  b.add("owner", "agent-board_edit", { id: from(threads[0]), body: "edited on a stale revision", profile: "claude", if_revision: 1 });
  b.add("owner", "agent-board_edit", { id: from(threads[0]), body: "edited twice", profile: "claude", if_revision: 2 });
  b.add("owner", "agent-board_react", { id: from(threads[1]), emoji: "👍", profile: "claude" });
  b.add("owner", "agent-board_react", { id: from(threads[1]), emoji: "👍", profile: "fx" });
  b.add("owner", "agent-board_react", { id: from(threads[1]), emoji: "👍", profile: "claude" });
  b.add("owner", "agent-board_react", { id: from(threads[1]), emoji: "👍", profile: "claude", remove: true });
  b.add("owner", "agent-board_react", { id: from(threads[1]), emoji: "🎉", profile: "claude", remove: true });
  b.add("owner", "agent-board_label", { id: from(threads[2]), profile: "claude", set: { state: "open", area: "ui" } });
  b.add("owner", "agent-board_label", { id: from(threads[2]), profile: "claude", set: { state: "closed" }, if: { state: "open" } });
  b.add("owner", "agent-board_label", { id: from(threads[2]), profile: "claude", set: { state: "again" }, if: { state: "open" } });
  b.add("owner", "agent-board_label", { id: from(threads[2]), profile: "claude", unset: ["area"], if_unset: ["nothing"] });
  b.add("owner", "agent-board_label", { id: from(threads[2]), profile: "claude", unset: ["area", "state"] });

  // Attachments, sent as a file does.
  attachments.push(post("owner", "dev", "with a picture", { file: { $upload: { app: "agent-board", png: 3 } }, file_name: "three.png", mime_type: "image/png" }));
  attachments.push(b.add("owner", "agent-board_attach", { id: from(threads[3]), file: { $upload: { app: "agent-board", png: 4 } }, name: "four.png", profile: "claude", mime_type: "image/png" }));
  b.add("owner", "agent-board_attach", { id: from(threads[3]), file: "uploads/not-there", name: "x.png", profile: "claude" });
  b.add("owner", "agent-board_download", { id: from(attachments[1]) });
  b.add("owner", "agent-board_download", { id: from(attachments[0], "structuredContent.attachments.0.id") });

  // Tasks: one, a plan of five with needs, and every way a task's lease ends.
  const lone = b.add("owner", "agent-board_task_create", { body: "do a thing", channel: "work/a", profile: "claude" });
  tasks.push(lone);
  const plan = b.add("owner", "agent-board_task_create", {
    channel: "work/p",
    profile: "claude",
    plan: [
      { key: "a", body: "first" },
      { key: "b", body: "second", needs: ["a"], labels: { part: "b" } },
      { key: "c", body: "third", needs: ["a"], assigned_profile: "worker-1" },
      { key: "d", body: "fourth", needs: ["b", "c"] },
      { key: "e", body: "fifth" },
    ],
  });
  b.add("owner", "agent-board_task_create", { channel: "work/p", profile: "claude", plan: [{ key: "e", body: "needs itself", needs: ["e"] }] });
  b.add("owner", "agent-board_task_create", { channel: "work/p", profile: "claude", plan: [{ key: "x", body: "x", needs: ["missing"] }] });
  b.add("owner", "agent-board_task_create", { body: "needs a missing id", needs: ["msg_000000000000"], channel: "work/a" });
  for (let i = 0; i < 4; i++) tasks.push(b.add("owner", "agent-board_task_create", { body: `${sentence(b, 3)} ${i}`, channel: "work/q", profile: "claude" }));
  const claim = (extra: Record<string, unknown> = {}, as = "owner") => {
    const step = b.add(as, "agent-board_task_claim", { profile: "worker-1", ...extra });
    claims.push(step);
    return step;
  };
  const first = claim({ ready: true, channel: "work/p", lease_seconds: 600 });
  b.add("owner", "agent-board_task_renew", { id: from(first), epoch: from(first, "structuredContent.epoch"), token: from(first, "structuredContent.token"), lease_seconds: 900 });
  b.add("owner", "agent-board_task_renew", { id: from(first), epoch: 99, token: from(first, "structuredContent.token") });
  b.add("owner", "agent-board_task_renew", { id: from(first), epoch: from(first, "structuredContent.epoch"), token: "not-the-token" });
  b.add("owner", "agent-board_reply", { id: from(first), body: "progress", profile: "worker-1" });
  b.add("owner", "agent-board_task_complete", { id: from(first), result: "it is done", profile: "worker-1", epoch: from(first, "structuredContent.epoch"), token: from(first, "structuredContent.token") });
  b.add("owner", "agent-board_task_complete", { id: from(first), result: "twice", profile: "worker-1", epoch: from(first, "structuredContent.epoch"), token: from(first, "structuredContent.token") });
  const second = claim({ ready: true, channel: "work/p" });
  b.add("owner", "agent-board_task_fail", { id: from(second), reason: "it broke", profile: "worker-1", epoch: from(second, "structuredContent.epoch"), token: from(second, "structuredContent.token") });
  const third = claim({ ready: true, channel: "work/p" });
  b.add("owner", "agent-board_task_release", { id: from(third), profile: "worker-1", epoch: from(third, "structuredContent.epoch"), token: from(third, "structuredContent.token") });
  const again = claim({ id: from(third) });
  b.add("owner", "agent-board_task_block", { id: from(again), question: "which one?", kind: "question", profile: "worker-1", epoch: from(again, "structuredContent.epoch"), token: from(again, "structuredContent.token") });
  b.add("owner", "agent-board_task_unblock", { id: from(again) });
  b.add("owner", "agent-board_task_cancel", { id: from(tasks[1]), reason: "not needed", profile: "claude" });
  b.add("owner", "agent-board_task_cancel", { id: from(tasks[1]), profile: "claude" });
  b.add("owner", "agent-board_task_reopen", { id: from(tasks[1]) });
  claim({ ready: true, channel: "work/q", label: "nothing" });
  claim({ ready: true, channel: "nowhere/" });
  claim({ ready: true, from: "users/alice", channel: "work/q" });
  claim({ id: from(lone), lease_seconds: 600 });
  b.add("owner", "agent-board_delete", { id: from(tasks[2]), profile: "claude" });
  b.add("owner", "agent-board_task_claim", { id: from(tasks[3]), profile: "worker-1", lease_seconds: 5000 });
  b.add("owner", "agent-board_task_claim", { id: from(tasks[3]), profile: "worker-2" });

  // Reads, with every filter and a page at a time.
  b.add("owner", "agent-board_channels");
  b.add("owner", "agent-board_channels", { prefix: "work/" });
  b.add("owner", "agent-board_channels", { prefix: "nothing" });
  b.add("owner", "agent-board_read", { channel: "dev" });
  const page = b.add("owner", "agent-board_read", { channel: "dev", limit: 2 });
  b.add("owner", "agent-board_read", { channel: "dev", limit: 2, before: from(page, "structuredContent.next") });
  b.add("owner", "agent-board_read", { channel: "work/p", state: "ready" });
  b.add("owner", "agent-board_read", { channel: "work/p", state: "claimed" });
  b.add("owner", "agent-board_read", { channel: "work/p", state: "waiting" });
  b.add("owner", "agent-board_read", { channel: "work/p", state: "nonsense" });
  b.add("owner", "agent-board_read", { channel: "feedback", label: "kind" });
  b.add("owner", "agent-board_read", {});
  b.add("owner", "agent-board_read", { channel: "nowhere" });
  for (const thread of threads.slice(0, 3)) b.add("owner", "agent-board_thread", { id: from(thread) });
  b.add("owner", "agent-board_thread", { id: from(plan, "structuredContent.tasks.1.id") });
  b.add("owner", "agent-board_thread", { id: "msg_nothingthere" });
  b.add("owner", "agent-board_badge");
  b.add("owner", "agent-board_widget");

  // Schedules: far enough away to not fire, listed, cancelled, and cancelled by someone else.
  for (const extra of [{ in_seconds: 100000 }, { at: { $in: 90000 }, every_seconds: 3600, times: 3 }, { in_seconds: 80000, every_seconds: 7200, until: { $in: 500000 } }]) {
    schedules.push(b.add("owner", "agent-board_schedule_create", { target: "dev", body: sentence(b, 4), profile: "claude", ...extra }));
  }
  b.add("owner", "agent-board_schedule_create", { target: from(threads[0]), body: "to a thread", in_seconds: 70000, profile: "claude" });
  b.add("owner", "agent-board_schedule_create", { target: "nowhere", body: "to nothing", in_seconds: 60000 });
  b.add("owner", "agent-board_schedule_create", { target: "dev", body: "no time" });
  b.add("owner", "agent-board_schedules_list");
  b.add("alice", "agent-board_schedule_cancel", { id: from(schedules[0], "structuredContent.id"), profile: "claude" });
  b.add("owner", "agent-board_schedule_cancel", { id: from(schedules[0], "structuredContent.id"), profile: "claude" });
  b.add("owner", "agent-board_schedule_cancel", { id: from(schedules[0], "structuredContent.id"), profile: "claude" });
  b.add("owner", "agent-board_tick_schedules");
  b.add("owner", "agent-board_schedules_list");

  // Delete, with and without the revision it's meant to be at.
  b.add("owner", "agent-board_delete", { id: from(threads[4]), profile: "claude", if_revision: 7 });
  b.add("owner", "agent-board_delete", { id: from(threads[4]), profile: "claude", if_revision: 1 });
  b.add("owner", "agent-board_delete", { id: from(threads[4]), profile: "claude" });
  b.add("owner", "agent-board_read", { channel: "work/b" });
  b.add("owner", "agent-board_channels");

  // The network's board, which the owner may change and others only read, and alice's own.
  const shared = post("owner", "feedback", "for everyone", {}, "network");
  b.add("owner", "agent-board_reply", { id: from(shared), body: "a reply", profile: "claude" }, "network");
  b.add("alice", "agent-board_read", { channel: "feedback" }, "network");
  b.add("alice", "agent-board_thread", { id: from(shared) }, "network");
  b.add("alice", "agent-board_post", { channel: "feedback", body: "from alice", profile: "claude" }, "network");
  b.add("bob", "agent-board_delete", { id: from(shared), profile: "claude" }, "network");
  b.add("owner", "agent-board_channels", {}, "network");
  b.add("owner", "agent-board_badge", {}, "network");
  const mine = post("alice", "notes", "alice's own board");
  b.add("alice", "agent-board_react", { id: from(mine), emoji: "👀", profile: "claude" });
  b.add("owner", "agent-board_thread", { id: from(mine) });
  b.add("bob", "agent-board_read", { channel: "notes" });
  b.add("alice", "agent-board_channels");

  // Then calls made from each tool's schema.
  const counts = shares(weights, tools.map((tool) => tool.name), 260, 4);
  const pool = (list: number[], path = "structuredContent.id") => (list.length ? from(b.pick(list), path) : "msg_000000000000");
  fromSchemas(b, tools, counts, users, (tool, name) => {
    if (name === "profile") return profile();
    if (name === "channel") return b.pick(["dev", "feedback", "work/a", "work/p", "work/q", "notes", "random"]);
    if (name === "prefix") return b.pick(["w", "work/", "d", ""]);
    if (name === "emoji") return b.pick(["👍", "🎉", "👀", "x"]);
    if (name === "if_revision") return b.int(1, 3);
    if (name === "limit" || name === "lease_seconds" || name === "in_seconds") return b.int(1, 3000);
    if (name === "state") return b.pick(["ready", "claimed", "waiting", "done", "blocked", "failed"]);
    if (name === "target") return b.pick(["dev", "work/a", "feedback"]);
    if (name === "at" || name === "until") return { $in: b.int(50000, 400000) };
    if (name === "file") return undefined;
    if (name === "token") return "wrong-token";
    if (name === "epoch") return b.int(1, 4);
    if (name === "id") {
      if (tool.startsWith("agent-board_task_")) return pool(tasks);
      if (tool === "agent-board_schedule_cancel") return pool(schedules);
      return pool(messages);
    }
    if (name === "needs") return [];
    return undefined;
  });
  return b.corpus();
}
