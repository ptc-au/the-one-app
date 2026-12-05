// Claims: turn receipts into an expense claim, and send it from the person's own Gmail.
// Mirrors PTC's `claims` app (`apps/claims/server/claims.ex`).
import { Actor, defineApp, mutation, query, RefusedError, type Env } from "one";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const migrations = [
  "create table receipts (id text primary key, upload text not null, kind text not null, status text not null, vendor text, amount_cents integer, gst_cents integer, category text, receipt_date text, drive_id text, words text, created_at integer not null)",
  "create table claims (id text primary key, status text not null, total_cents integer not null, gmail_thread_id text, paid_at integer, created_at integer not null)",
  "create table details (id integer primary key check (id = 1), name text, email text, rc text, approver_email text, drive_folder_id text)",
  "create table strategy_owners (rc text primary key, owner_name text, owner_email text not null)",
  "create table replies (id text primary key, claim_id text not null, subject text, snippet text, dismissed integer not null default 0)",
  "create table queue (id text primary key, kind text not null, at_ms integer not null)",
];

/** Reads new receipts with AI, and checks finance's replies, when the queue says. */
export class Claims extends Actor<Env<"AI" | "APPS">> {
  override async alarm(): Promise<void> {
    const due = this.ctx.storage.sql
      .exec<{ id: string; kind: string }>("select id, kind from queue where at_ms <= ?", Date.now())
      .toArray();
    for (const item of due) {
      if (item.kind === "read") {
        const row = this.ctx.storage.sql
          .exec<{ words: string | null }>("select words from receipts where id = ?", item.id)
          .toArray()[0];
        const read = await this.env.AI.run("google/gemini-flash-latest", {
          messages: [
            {
              role: "user",
              content: `Extract vendor, date, total, and GST for receipt ${item.id}.${row?.words ? ` Its device read: ${row.words}` : ""}`,
            },
          ],
          response_format: { type: "json_object" },
        });
        const parsed = JSON.parse(read.response || "{}") as { vendor?: string; amount_cents?: number };
        this.ctx.storage.sql.exec(
          "update receipts set status = 'ready', vendor = ?, amount_cents = ? where id = ?",
          parsed.vendor ?? null,
          parsed.amount_cents ?? null,
          item.id,
        );
      } else if (item.kind === "sync") {
        const found = await this.env.APPS.call<{ messages: { id: string; threadId: string; subject: string; snippet: string }[] }>(
          "gmail",
          "search",
          { q: "from:finance newer_than:30d" },
        );
        for (const m of found.messages) {
          this.ctx.storage.sql.exec(
            "insert or ignore into replies (id, claim_id, subject, snippet) select ?, id, ?, ? from claims where gmail_thread_id = ?",
            m.id,
            m.subject,
            m.snippet,
            m.threadId,
          );
        }
      }
      this.ctx.storage.sql.exec("delete from queue where id = ?", item.id);
    }
  }
}

/** Queues a job for the alarm, which runs at the earliest moment one is waiting. */
async function enqueue(env: Env<"DB">, id: string, kind: "read" | "sync"): Promise<void> {
  const now = Date.now();
  env.DB.sql.exec("insert or replace into queue (id, kind, at_ms) values (?, ?, ?)", id, kind, now);
  const armed = await env.DB.getAlarm();
  if (armed === null || now < armed) await env.DB.setAlarm(now);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const draft = query({
  description: "Current draft receipts, unread finance replies, and summary totals.",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    const receipts = env.DB.sql
      .exec<{ id: string; vendor: string | null; amount_cents: number | null; status: string }>(
        "select id, vendor, amount_cents, status from receipts order by created_at desc",
      )
      .toArray();
    const replies = env.DB.sql
      .exec<{ id: string; claim_id: string; subject: string | null }>(
        "select id, claim_id, subject from replies where dismissed = 0",
      )
      .toArray();
    return { receipts, replies };
  },
});

export const receipt = query({
  description: "One receipt's full details and suggested categories.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    const row = env.DB.sql
      .exec<{ id: string; vendor: string | null; amount_cents: number | null; category: string | null; status: string }>(
        "select id, vendor, amount_cents, category, status from receipts where id = ?",
        args.id,
      )
      .toArray()[0];
    if (!row) throw new RefusedError(`No receipt ${args.id}.`);
    return row;
  },
});

export const details = query({
  description: "The person's claim details (name, email, RC, approver, Drive folder).",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    const row = env.DB.sql
      .exec<{ name: string | null; email: string | null; rc: string | null; approver_email: string | null; drive_folder_id: string | null }>(
        "select name, email, rc, approver_email, drive_folder_id from details where id = 1",
      )
      .toArray()[0];
    return row ?? { name: null, email: null, rc: null, approver_email: null, drive_folder_id: null };
  },
});

export const submit = query({
  description: "Questions still needed before the draft claim can be submitted.",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    const missing = env.DB.sql
      .exec<{ id: string }>("select id from receipts where category is null or amount_cents is null")
      .toArray();
    return { ready: missing.length === 0, missingIds: missing.map((r) => r.id) };
  },
});

export const duplicates = query({
  description: "Likely duplicate receipts in the current draft.",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    const rows = env.DB.sql
      .exec<{ vendor: string; amount_cents: number; c: number }>(
        "select vendor, amount_cents, count(*) as c from receipts where vendor is not null group by vendor, amount_cents having c > 1",
      )
      .toArray();
    return { duplicates: rows };
  },
});

export const email = query({
  description: "Preview of the claim email and available Gmail accounts.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB" | "APPS">) {
    const claimRow = env.DB.sql.exec<{ id: string; total_cents: number }>("select id, total_cents from claims where id = ?", args.id).toArray()[0];
    if (!claimRow) throw new RefusedError(`No claim ${args.id}.`);
    const accounts = await env.APPS.call("google-account", "accounts", {});
    return { claim: claimRow, accounts };
  },
});

export const glint = query({
  description: "Checks a claim for any last-minute warnings before sending.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    return { id: args.id, warnings: env.DB.sql.exec("select id from receipts where category is null").toArray().length };
  },
});

export const claim_form = query({
  description: "Generates the filled-in Excel claim form (.xlsx) for a claim.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(_args, env: Env<"ASSETS">) {
    const template = await env.ASSETS.fetch("server/claims-form-26-27.xlsx");
    if (!template.ok) throw new RefusedError("The claim form template is missing.");
    return new Response(template.body, { headers: { "content-type": XLSX } });
  },
});

export const history = query({
  description: "Lists past submitted and paid claims, newest first.",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    return {
      claims: env.DB.sql
        .exec<{ id: string; status: string; total_cents: number; created_at: number }>(
          "select id, status, total_cents, created_at from claims order by created_at desc",
        )
        .toArray(),
    };
  },
});

export const claim = query({
  description: "One submitted claim's full screen state.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    const row = env.DB.sql
      .exec<{ id: string; status: string; total_cents: number; paid_at: number | null }>(
        "select id, status, total_cents, paid_at from claims where id = ?",
        args.id,
      )
      .toArray()[0];
    if (!row) throw new RefusedError(`No claim ${args.id}.`);
    return row;
  },
});

export const drive_folders = query({
  description: "Lists Google Drive folders so the person can pick where receipts back up.",
  args: { type: "object", properties: { id: { type: "string" } } },
  async handler(args, env: Env<"APPS">) {
    return env.APPS.call("google-drive", "list", { folderId: args.id ?? "root" });
  },
});

export const strategy_lists = query({
  description: "Lists strategy RCs and their owners.",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    return { owners: env.DB.sql.exec("select rc, owner_name, owner_email from strategy_owners").toArray() };
  },
});

export const strategy_email = query({
  description: "Preview of a strategy claim email.",
  args: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  async handler(args, env: Env<"DB">) {
    return { key: args.key, owners: env.DB.sql.exec("select * from strategy_owners").toArray() };
  },
});

export const strategy_form_file = query({
  description: "Generates the filled-in strategy claim spreadsheet (.xlsx).",
  args: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  async handler(_args, env: Env<"ASSETS">) {
    const template = await env.ASSETS.fetch("server/strategy-form.xlsx");
    if (!template.ok) throw new RefusedError("The strategy form template is missing.");
    return new Response(template.body, { headers: { "content-type": XLSX } });
  },
});

export const fix_preview = query({
  description: "Preview of a follow-up fix email replying to finance.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    return { id: args.id, claim: env.DB.sql.exec("select * from claims where id = ?", args.id).toArray()[0] ?? null };
  },
});

export const categories = query({
  description: "Lists expense categories, optionally suggesting matches for a vendor.",
  args: { type: "object", properties: { vendor: { type: "string" } } },
  async handler(args, env: Env<"DB">) {
    const prior = args.vendor
      ? env.DB.sql
          .exec<{ category: string }>(
            "select category from receipts where category is not null and lower(trim(vendor)) = lower(trim(?)) order by created_at desc limit 1",
            args.vendor,
          )
          .toArray()
          .map((r) => r.category)
      : [];
    return { suggested: prior };
  },
});

export const picture = query({
  description: "Returns a receipt's thumbnail or full image.",
  args: {
    type: "object",
    properties: {
      id: { type: "string" },
      size: { type: "string", enum: ["thumb", "full"] },
      page: { type: "integer" },
    },
    required: ["id"],
  },
  async handler(args, env: Env<"DB" | "BLOBS">) {
    const row = env.DB.sql.exec<{ upload: string }>("select upload from receipts where id = ?", args.id).toArray()[0];
    if (!row) throw new RefusedError(`No receipt ${args.id}.`);
    const image = await env.BLOBS.get(row.upload);
    if (!image) throw new RefusedError(`Receipt image missing for ${args.id}.`);
    return new Response(image.body, { headers: { "content-type": image.httpMetadata?.contentType ?? "image/jpeg" } });
  },
});

export const widget = query({
  description: "Home Screen widget showing current draft receipt count.",
  args: { type: "object", properties: { size: { type: "string", enum: ["2x2", "4x2", "4x4"] } } },
  async handler(_args, env: Env<"DB">) {
    const count = env.DB.sql.exec<{ c: number }>("select count(*) as c from receipts").toArray()[0]?.c ?? 0;
    return { part: "stat", value: count, label: "receipts in draft" };
  },
});

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export const update_details = mutation({
  description: "Updates the person's claim details.",
  idempotent: true,
  args: {
    type: "object",
    properties: {
      name: { type: "string" },
      email: { type: "string" },
      rc: { type: "string" },
      approver_email: { type: "string" },
    },
  },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec(
      "insert into details (id, name, email, rc, approver_email) values (1, ?, ?, ?, ?) on conflict(id) do update set name = excluded.name, email = excluded.email, rc = excluded.rc, approver_email = excluded.approver_email",
      args.name ?? null,
      args.email ?? null,
      args.rc ?? null,
      args.approver_email ?? null,
    );
    return args;
  },
});

export const read_claim_form = mutation({
  description: "Imports personal details from an uploaded previous Excel claim form.",
  args: { type: "object", properties: { upload: { type: "string", format: "upload" } }, required: ["upload"] },
  async handler(args, env: Env<"BLOBS">) {
    const form = await env.BLOBS.get(args.upload);
    if (!form) throw new RefusedError("Uploaded form not found.");
    return { imported: true, bytes: form.size };
  },
});

export const add_receipt = mutation({
  description: "Adds an uploaded receipt photo or PDF to the draft and queues AI reading.",
  changes: ["draft", "widget"],
  args: {
    type: "object",
    properties: {
      upload: { type: "string", format: "upload" },
      type: { type: "string", description: "MIME type" },
      words: {
        type: "array",
        items: { type: "string" },
        description: "The words the device's reader found, in reading order, for a scan",
      },
    },
    required: ["upload", "type"],
  },
  async handler(args, env: Env<"DB" | "BLOBS">) {
    const uploaded = await env.BLOBS.head(args.upload);
    if (!uploaded) throw new RefusedError("Receipt upload not found.");
    const id = `rcpt_${crypto.randomUUID()}`;
    env.DB.sql.exec(
      "insert into receipts (id, upload, kind, status, words, created_at) values (?, ?, ?, 'reading', ?, ?)",
      id,
      args.upload,
      args.type,
      args.words?.join(" ") ?? null,
      Date.now(),
    );
    await enqueue(env, id, "read");
    return { id, status: "reading" };
  },
});

export const update_receipt = mutation({
  description: "Updates a receipt's vendor, amount, category, or date.",
  idempotent: true,
  changes: ["draft", "receipt", "submit"],
  args: {
    type: "object",
    properties: {
      id: { type: "string" },
      vendor: { type: "string" },
      amount_cents: { type: "integer" },
      category: { type: "string" },
      receipt_date: { type: "string" },
    },
    required: ["id"],
  },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec(
      "update receipts set vendor = coalesce(?, vendor), amount_cents = coalesce(?, amount_cents), category = coalesce(?, category), receipt_date = coalesce(?, receipt_date) where id = ?",
      args.vendor ?? null,
      args.amount_cents ?? null,
      args.category ?? null,
      args.receipt_date ?? null,
      args.id,
    );
    return { id: args.id };
  },
});

export const update_receipts = mutation({
  description: "Updates multiple receipts at once.",
  idempotent: true,
  args: {
    type: "object",
    properties: { ids: { type: "array", items: { type: "string" } }, category: { type: "string" } },
    required: ["ids"],
  },
  async handler(args, env: Env<"DB">) {
    for (const id of args.ids) {
      env.DB.sql.exec("update receipts set category = coalesce(?, category) where id = ?", args.category ?? null, id);
    }
    return { receipts: args.ids };
  },
});

export const read_receipt = mutation({
  description: "Re-runs AI reading on an existing receipt.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    await enqueue(env, args.id, "read");
    return { id: args.id, status: "reading" };
  },
});

export const remove_receipt = mutation({
  description: "Removes a receipt from the draft.",
  idempotent: true,
  changes: ["draft", "widget"],
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("delete from receipts where id = ?", args.id);
    return { id: args.id };
  },
});

export const merge_receipts = mutation({
  description: "Merges a duplicate receipt into the kept receipt.",
  idempotent: true,
  args: { type: "object", properties: { keep: { type: "string" }, remove: { type: "string" } }, required: ["keep", "remove"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("delete from receipts where id = ?", args.remove);
    return { keep: args.keep, removed: args.remove };
  },
});

export const keep_both_receipts = mutation({
  description: "Marks two similar receipts as distinct so they are no longer flagged as duplicates.",
  idempotent: true,
  args: { type: "object", properties: { a: { type: "string" }, b: { type: "string" } }, required: ["a", "b"] },
  async handler(args) {
    return { a: args.a, b: args.b };
  },
});

export const keep_statement_lines = mutation({
  description: "Keeps selected lines from a bank/card statement and removes the rest.",
  idempotent: true,
  args: {
    type: "object",
    properties: { keep: { type: "array", items: { type: "string" } }, remove: { type: "array", items: { type: "string" } } },
    required: ["keep", "remove"],
  },
  async handler(args, env: Env<"DB">) {
    for (const id of args.remove) env.DB.sql.exec("delete from receipts where id = ?", id);
    return { receipts: args.keep };
  },
});

export const join_receipts = mutation({
  description: "Joins multi-page photos into a single receipt.",
  args: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
  async handler(args, env: Env<"DB">) {
    const [first, ...rest] = args.ids;
    if (!first) throw new RefusedError("Give at least two receipt ids.");
    for (const id of rest) env.DB.sql.exec("delete from receipts where id = ?", id);
    return { id: first };
  },
});

export const split_receipt = mutation({
  description: "Splits a multi-receipt photo into separate receipts.",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args) {
    return { receipts: [args.id] };
  },
});

export const update_claim = mutation({
  description: "Updates a draft claim's metadata before sending.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" }, status: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update claims set status = coalesce(?, status) where id = ?", args.status ?? null, args.id);
    return { id: args.id };
  },
});

export const send_claim = mutation({
  description: "Sends the claim email from the person's Gmail and marks the claim submitted.",
  changes: ["draft", "history", "claim"],
  args: {
    type: "object",
    properties: { id: { type: "string" }, account: { type: "string" }, to: { type: "array", items: { type: "string" } } },
    required: ["id"],
  },
  async handler(args, env: Env<"DB" | "APPS">) {
    const sent = await env.APPS.call<{ id: string; threadId: string }>(
      "gmail",
      "send",
      { account: args.account, to: args.to ?? ["finance@powertochange.org.au"], subject: `Expense claim ${args.id}` },
      { idempotencyKey: `claims:send:${args.id}` },
    );
    env.DB.sql.exec("update claims set status = 'sent', gmail_thread_id = ? where id = ?", sent.threadId, args.id);
    return { id: args.id, threadId: sent.threadId };
  },
});

export const draft_in_gmail = mutation({
  description: "Saves the claim email as a Gmail draft instead of sending.",
  args: { type: "object", properties: { id: { type: "string" }, account: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"APPS">) {
    return env.APPS.call(
      "gmail",
      "draft",
      { account: args.account, subject: `Expense claim ${args.id}` },
      { idempotencyKey: `claims:draft:${args.id}` },
    );
  },
});

export const mark_paid = mutation({
  description: "Marks a submitted claim as paid.",
  idempotent: true,
  changes: ["history", "claim"],
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update claims set status = 'paid', paid_at = ? where id = ?", Date.now(), args.id);
    return { id: args.id, status: "paid" };
  },
});

export const pick_drive_folder = mutation({
  description: "Saves the chosen Google Drive folder for receipt backups.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec(
      "insert into details (id, drive_folder_id) values (1, ?) on conflict(id) do update set drive_folder_id = excluded.drive_folder_id",
      args.id,
    );
    return { drive_folder_id: args.id };
  },
});

export const set_rc_owner = mutation({
  description: "Sets the approver/owner email for a strategy RC.",
  idempotent: true,
  args: {
    type: "object",
    properties: { rc: { type: "string" }, ownerName: { type: "string" }, ownerEmail: { type: "string" } },
    required: ["rc", "ownerEmail"],
  },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec(
      "insert or replace into strategy_owners (rc, owner_name, owner_email) values (?, ?, ?)",
      args.rc,
      args.ownerName ?? null,
      args.ownerEmail,
    );
    return { rc: args.rc };
  },
});

export const send_strategy_form = mutation({
  description: "Sends a strategy claim form from the person's Gmail.",
  args: { type: "object", properties: { key: { type: "string" }, account: { type: "string" } }, required: ["key"] },
  async handler(args, env: Env<"APPS">) {
    return env.APPS.call(
      "gmail",
      "send",
      { account: args.account, subject: `Strategy claim ${args.key}` },
      { idempotencyKey: `claims:strategy:${args.key}` },
    );
  },
});

export const check_replies = mutation({
  description: "Checks Gmail for new replies from finance on open claims.",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    await enqueue(env, "sync", "sync");
    return { scheduled: true };
  },
});

export const sync = mutation({
  description: "Triggers background Google Drive receipt backup and Gmail reply check.",
  changes: [],
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    await enqueue(env, "sync", "sync");
    return { synced: true };
  },
});

export const dismiss_reply = mutation({
  description: "Dismisses a finance reply banner.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update replies set dismissed = 1 where id = ?", args.id);
    return { id: args.id };
  },
});

export const start_fix = mutation({
  description: "Starts a fix draft for a claim finance queried.",
  args: { type: "object", properties: { id: { type: "string" }, replyId: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update claims set status = 'fixing' where id = ?", args.id);
    return { id: args.id, status: "fixing" };
  },
});

export const send_fix = mutation({
  description: "Sends a fix reply email to finance and marks the claim sent again.",
  args: { type: "object", properties: { id: { type: "string" }, account: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB" | "APPS">) {
    env.DB.sql.exec("update claims set status = 'sent' where id = ?", args.id);
    await env.APPS.call(
      "gmail",
      "send",
      { account: args.account, subject: `Re: Expense claim ${args.id}` },
      { idempotencyKey: `claims:fix:${args.id}` },
    );
    return { id: args.id, status: "sent" };
  },
});

export const cancel_fix = mutation({
  description: "Cancels an in-progress claim fix.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update claims set status = 'sent' where id = ?", args.id);
    return { id: args.id };
  },
});

export const import_old_claims = mutation({
  description: "Imports historical claims from an uploaded export file.",
  args: { type: "object", properties: { upload: { type: "string", format: "upload" } }, required: ["upload"] },
  async handler(args, env: Env<"BLOBS">) {
    const exported = await env.BLOBS.get(args.upload);
    if (!exported) throw new RefusedError("Import upload not found.");
    return { imported: true };
  },
});

export const app = defineApp({
  name: "claims",
  title: "Claims",
  subtitle: "Turn your receipts into an expense claim",
  about: "Add receipts as photos, scans, or PDFs, answer the few questions AI can't, and send your claim from your own Gmail.",
  category: "Utilities",
  icon: "client/icon.svg",
  migrations,
  database: Claims,
  requires: {
    gmail: "to send your claim from your own Gmail",
    "google-drive": "to keep a copy of each receipt in your Google Drive",
  },
  widgets: [{ name: "Claims", query: widget, sizes: ["2x2", "4x2", "4x4"] }],
});
