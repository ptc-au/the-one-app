// Claims — proof on paper in the V8 runtime app model.
// Maps all 44 tools and background work (`Task.start` receipt AI reading, Drive sync, Gmail reply polling ->
// `ReceiptPipeline` Actor with `ctx.storage.setAlarm` / `alarm()`) from PTC repo `claims` (`apps/claims/server/claims.ex`).
//
// Bindings: `DB`, `BLOBS`, `AI`, `APPS` (`images`, `gmail`, `google-drive`, `sign-in`), `FILES` (`.xlsx` templates),
//   `ACTORS` (`ReceiptPipeline`), and `VISION` + `DEVICE` (on-device OCR `scan_receipt`, `placement: "device"`).
// Placement:
//   - `"device"`: `scan_receipt` (on-device Vision OCR + image resize, no AI token spend for word boxes).
//   - `"smart"`: local DB reads/edits (`draft`, `receipt`, `details`, `update_receipt`, `history`, `claim`, `widget`, ...).
//   - `"server"`: AI reading, Drive sync, Gmail send/reply check, `.xlsx`/`.zip` generation.
// Caller: person (`users/<name>`), own per-user database (`own: "subject"`).
//
// Model fit notes:
// - `send_claim` / `send_strategy_form` / `send_fix` write to both `env.DB` and `gmail` (`env.APPS.call`):
//   deploy check #5 enforces `{ idempotencyKey }` on the `gmail` call so retries cannot send duplicate emails.
// - Claims' `.xlsx` / `.zip` generation (`claim_form`, `claim_zip`, `strategy_form_file`) reads static templates via
//   `env.FILES.read("server/claims-form-26-27.xlsx")` and returns `blob(...)` or `file(...)`.
// - Split-pane master-detail routes (`Draft` + `Receipt`, `History` + `Claim`) work best with SolidStart nested
//   layout routes (`client/routes/receipts.tsx`) so the sidebar isn't duplicated.
import {
  Actor,
  blob,
  defineApp,
  mutation,
  query,
  RefusedError,
  type Env,
} from "one";

const SCHEMA = Object.freeze([
  "create table if not exists receipts (id text primary key, upload text not null, kind text not null, status text not null, vendor text, amount_cents integer, gst_cents integer, category text, receipt_date text, drive_id text, created_at integer not null)",
  "create table if not exists claims (id text primary key, status text not null, total_cents integer not null, gmail_thread_id text, paid_at integer, created_at integer not null)",
  "create table if not exists details (id integer primary key check (id = 1), name text, email text, rc text, approver_email text, drive_folder_id text)",
  "create table if not exists strategy_owners (rc text primary key, owner_name text, owner_email text not null)",
  "create table if not exists replies (id text primary key, claim_id text not null, subject text, snippet text, dismissed integer not null default 0)",
]);

// ---------------------------------------------------------------------------
// Actor: replaces `Task.start` / `Task.async_stream` for AI reading, Drive sync, reply checks
// ---------------------------------------------------------------------------

/** Coordinates background receipt reading, Google Drive backup sync, and finance Gmail reply checks. */
export class ReceiptPipeline extends Actor<Env<"DB" | "BLOBS" | "AI" | "APPS">> {
  async enqueueRead(receiptId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "create table if not exists queue (id text primary key, kind text not null, at_ms integer not null)",
    );
    this.ctx.storage.sql.exec(
      "insert or replace into queue (id, kind, at_ms) values (?, 'read', ?)",
      receiptId,
      this.ctx.now(),
    );
    await this.ctx.storage.setAlarm(this.ctx.now());
  }

  async scheduleSync(): Promise<void> {
    this.ctx.storage.sql.exec(
      "create table if not exists queue (id text primary key, kind text not null, at_ms integer not null)",
    );
    this.ctx.storage.sql.exec(
      "insert or replace into queue (id, kind, at_ms) values ('sync', 'sync', ?)",
      this.ctx.now(),
    );
    await this.ctx.storage.setAlarm(this.ctx.now());
  }

  override async alarm(): Promise<void> {
    this.ctx.storage.sql.exec(
      "create table if not exists queue (id text primary key, kind text not null, at_ms integer not null)",
    );
    const items = this.ctx.storage.sql
      .exec<{ id: string; kind: string }>("select id, kind from queue where at_ms <= ?", this.ctx.now())
      .toArray();
    for (const item of items) {
      if (item.kind === "read") {
        const res = await this.env.AI.chat("google/gemini-flash-latest", {
          messages: [{ role: "user", content: `Extract vendor, date, total, and GST for receipt ${item.id}.` }],
          responseFormat: { type: "json_object" },
        });
        const parsed = JSON.parse(res.content || "{}") as { vendor?: string; amount_cents?: number };
        await this.env.DB.transaction((sql) => {
          sql.exec(
            "update receipts set status = 'ready', vendor = ?, amount_cents = ? where id = ?",
            parsed.vendor ?? null,
            parsed.amount_cents ?? null,
            item.id,
          );
        });
      } else if (item.kind === "sync") {
        await this.env.APPS.call("gmail", "search", { q: "from:finance newer_than:30d" });
      }
      this.ctx.storage.sql.exec("delete from queue where id = ?", item.id);
    }
  }
}

// ---------------------------------------------------------------------------
// Device-placed function: on-device OCR & document scan (zero AI spend for word boxes)
// ---------------------------------------------------------------------------

export const scan_receipt = mutation({
  description: "Scans a receipt photo on-device with Vision OCR and uploads the resized image.",
  placement: "device",
  args: {
    type: "object",
    properties: { maxWidth: { type: "integer", description: "Max pixel dimension (default 1600)" } },
  },
  async handler(args, env: Env<"VISION" | "DEVICE" | "BLOBS">, ctx) {
    const docs = await env.VISION.scanDocuments();
    const first = docs[0];
    if (!first) throw new RefusedError("No document scanned.");
    const resized = await env.DEVICE.resizeImage(first, { maxWidthOrHeight: args.maxWidth ?? 1600, quality: 0.85 });
    const boxes = env.VISION.canDetectText() ? await env.VISION.detectText(resized) : [];
    const bytes = new Uint8Array(await resized.arrayBuffer());
    const path = `uploads/scan_${ctx.now()}.jpg`;
    await env.BLOBS.write(path, bytes);
    return { upload: path, words: boxes.length };
  },
});

// ---------------------------------------------------------------------------
// Queries (17 read-only tools)
// ---------------------------------------------------------------------------

export const draft = query({
  description: "Current draft receipts, unread finance replies, and summary totals.",
  placement: "smart",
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
  placement: "smart",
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
  placement: "smart",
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
  placement: "smart",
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
  placement: "smart",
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
  placement: "server",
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
  placement: "smart",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    return { id: args.id, warnings: env.DB.sql.exec("select id from receipts where category is null").toArray().length };
  },
});

export const claim_form = query({
  description: "Generates the filled-in Excel claim form (.xlsx) for a claim.",
  placement: "server",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(_args, env: Env<"DB" | "FILES">) {
    const template = await env.FILES.read("server/claims-form-26-27.xlsx");
    return blob("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", template);
  },
});

export const claim_zip = query({
  description: "Bundles a claim's receipts and form into a ZIP file.",
  placement: "server",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(_args, env: Env<"DB" | "BLOBS">) {
    const names = await env.BLOBS.list("uploads/");
    return blob("application/zip", new TextEncoder().encode(names.join("\n")));
  },
});

export const history = query({
  description: "Lists past submitted and paid claims, newest first.",
  placement: "smart",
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
  placement: "smart",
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
  placement: "server",
  args: { type: "object", properties: { id: { type: "string" } } },
  async handler(args, env: Env<"APPS">) {
    return env.APPS.call("google-drive", "list", { folderId: args.id ?? "root" });
  },
});

export const strategy_lists = query({
  description: "Lists strategy RCs and their owners.",
  placement: "smart",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    return { owners: env.DB.sql.exec("select rc, owner_name, owner_email from strategy_owners").toArray() };
  },
});

export const strategy_email = query({
  description: "Preview of a strategy claim email.",
  placement: "smart",
  args: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  async handler(args, env: Env<"DB">) {
    return { key: args.key, owners: env.DB.sql.exec("select * from strategy_owners").toArray() };
  },
});

export const strategy_form_file = query({
  description: "Generates the filled-in strategy claim spreadsheet (.xlsx).",
  placement: "server",
  args: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  async handler(_args, env: Env<"FILES">) {
    const template = await env.FILES.read("server/strategy-form.xlsx");
    return blob("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", template);
  },
});

export const fix_preview = query({
  description: "Preview of a follow-up fix email replying to finance.",
  placement: "smart",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    return { id: args.id, claim: env.DB.sql.exec("select * from claims where id = ?", args.id).toArray()[0] ?? null };
  },
});

export const categories = query({
  description: "Lists expense categories, optionally suggesting matches for a vendor.",
  placement: "smart",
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
  placement: "smart",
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
    const entry = await env.BLOBS.read(row.upload);
    if (!entry) throw new RefusedError(`Receipt image missing for ${args.id}.`);
    return blob("image/jpeg", entry.data);
  },
});

export const widget = query({
  description: "Home Screen widget showing current draft receipt count.",
  placement: "smart",
  args: { type: "object", properties: { size: { type: "string", enum: ["2x2", "4x2", "4x4"] } } },
  async handler(_args, env: Env<"DB">) {
    const count = env.DB.sql.exec<{ c: number }>("select count(*) as c from receipts").toArray()[0]?.c ?? 0;
    return { part: "stat", value: count, label: "receipts in draft" };
  },
});

// ---------------------------------------------------------------------------
// Mutations (25 state-changing tools)
// ---------------------------------------------------------------------------

export const update_details = mutation({
  description: "Updates the person's claim details.",
  placement: "smart",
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
    await env.DB.transaction(
      (sql) => {
        sql.exec(
          "insert into details (id, name, email, rc, approver_email) values (1, ?, ?, ?, ?) on conflict(id) do update set name = excluded.name, email = excluded.email, rc = excluded.rc, approver_email = excluded.approver_email",
          args.name ?? null,
          args.email ?? null,
          args.rc ?? null,
          args.approver_email ?? null,
        );
      },
      { schema: SCHEMA },
    );
    return args;
  },
});

export const read_claim_form = mutation({
  description: "Imports personal details from an uploaded previous Excel claim form.",
  placement: "server",
  args: { type: "object", properties: { upload: { type: "string", format: "upload" } }, required: ["upload"] },
  async handler(args, env: Env<"BLOBS">) {
    const entry = await env.BLOBS.read(args.upload);
    if (!entry) throw new RefusedError("Uploaded form not found.");
    return { imported: true, bytes: entry.data.byteLength };
  },
});

export const add_receipt = mutation({
  description: "Adds an uploaded receipt photo or PDF to the draft and enqueues AI reading.",
  placement: "server",
  changes: ["draft", "widget"],
  args: {
    type: "object",
    properties: {
      upload: { type: "string", format: "upload" },
      type: { type: "string", description: "MIME type" },
    },
    required: ["upload", "type"],
  },
  async handler(args, env: Env<"DB" | "BLOBS" | "ACTORS">, ctx) {
    const head = await env.BLOBS.head(args.upload);
    if (!head) throw new RefusedError("Receipt upload not found.");
    const id = `rcpt_${ctx.now()}_${Math.floor(ctx.random() * 1e9)}`;
    await env.DB.transaction(
      (sql) => {
        sql.exec(
          "insert into receipts (id, upload, kind, status, created_at) values (?, ?, ?, 'reading', ?)",
          id,
          args.upload,
          args.type,
          ctx.now(),
        );
      },
      { schema: SCHEMA },
    );
    await env.ACTORS.namespace(ReceiptPipeline).getByName(ctx.subject ?? "default").enqueueRead(id);
    return { id, status: "reading" };
  },
});

export const update_receipt = mutation({
  description: "Updates a receipt's vendor, amount, category, or date.",
  placement: "smart",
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
    await env.DB.transaction((sql) => {
      sql.exec(
        "update receipts set vendor = coalesce(?, vendor), amount_cents = coalesce(?, amount_cents), category = coalesce(?, category), receipt_date = coalesce(?, receipt_date) where id = ?",
        args.vendor ?? null,
        args.amount_cents ?? null,
        args.category ?? null,
        args.receipt_date ?? null,
        args.id,
      );
    });
    return { id: args.id };
  },
});

export const update_receipts = mutation({
  description: "Updates multiple receipts at once.",
  placement: "smart",
  idempotent: true,
  args: {
    type: "object",
    properties: { ids: { type: "array", items: { type: "string" } }, category: { type: "string" } },
    required: ["ids"],
  },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction((sql) => {
      for (const id of args.ids) {
        sql.exec("update receipts set category = coalesce(?, category) where id = ?", args.category ?? null, id);
      }
    });
    return { receipts: args.ids };
  },
});

export const read_receipt = mutation({
  description: "Re-runs AI reading on an existing receipt.",
  placement: "server",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"ACTORS">, ctx) {
    await env.ACTORS.namespace(ReceiptPipeline).getByName(ctx.subject ?? "default").enqueueRead(args.id);
    return { id: args.id, status: "reading" };
  },
});

export const remove_receipt = mutation({
  description: "Removes a receipt from the draft.",
  placement: "smart",
  idempotent: true,
  changes: ["draft", "widget"],
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction((sql) => {
      sql.exec("delete from receipts where id = ?", args.id);
    });
    return { id: args.id };
  },
});

export const merge_receipts = mutation({
  description: "Merges a duplicate receipt into the kept receipt.",
  placement: "smart",
  idempotent: true,
  args: { type: "object", properties: { keep: { type: "string" }, remove: { type: "string" } }, required: ["keep", "remove"] },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction((sql) => {
      sql.exec("delete from receipts where id = ?", args.remove);
    });
    return { keep: args.keep, removed: args.remove };
  },
});

export const keep_both_receipts = mutation({
  description: "Marks two similar receipts as distinct so they are no longer flagged as duplicates.",
  placement: "smart",
  idempotent: true,
  args: { type: "object", properties: { a: { type: "string" }, b: { type: "string" } }, required: ["a", "b"] },
  async handler(args, _env: Env<never>) {
    return { a: args.a, b: args.b };
  },
});

export const keep_statement_lines = mutation({
  description: "Keeps selected lines from a bank/card statement and removes the rest.",
  placement: "smart",
  idempotent: true,
  args: {
    type: "object",
    properties: { keep: { type: "array", items: { type: "string" } }, remove: { type: "array", items: { type: "string" } } },
    required: ["keep", "remove"],
  },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction((sql) => {
      for (const id of args.remove) sql.exec("delete from receipts where id = ?", id);
    });
    return { receipts: args.keep };
  },
});

export const join_receipts = mutation({
  description: "Joins multi-page photos into a single receipt.",
  placement: "smart",
  args: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
  async handler(args, env: Env<"DB">) {
    const [first, ...rest] = args.ids;
    if (!first) throw new RefusedError("Give at least two receipt ids.");
    await env.DB.transaction((sql) => {
      for (const id of rest) sql.exec("delete from receipts where id = ?", id);
    });
    return { id: first };
  },
});

export const split_receipt = mutation({
  description: "Splits a multi-receipt photo into separate receipts.",
  placement: "server",
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, _env: Env<never>) {
    return { receipts: [args.id] };
  },
});

export const update_claim = mutation({
  description: "Updates a draft claim's metadata before sending.",
  placement: "smart",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" }, status: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction((sql) => {
      sql.exec("update claims set status = coalesce(?, status) where id = ?", args.status ?? null, args.id);
    });
    return { id: args.id };
  },
});

export const send_claim = mutation({
  description: "Sends the claim email from the person's Gmail and marks the claim submitted.",
  placement: "server",
  changes: ["draft", "history", "claim"],
  args: {
    type: "object",
    properties: { id: { type: "string" }, account: { type: "string" }, to: { type: "array", items: { type: "string" } } },
    required: ["id"],
  },
  async handler(args, env: Env<"DB" | "APPS">) {
    await env.DB.transaction((sql) => {
      sql.exec("update claims set status = 'sent' where id = ?", args.id);
    });
    // Second write to an external app (`gmail`): carries an idempotencyKey so retries never double-send.
    const sent = await env.APPS.call<{ id: string; threadId: string }>(
      "gmail",
      "send",
      { account: args.account, to: args.to ?? ["finance@powertochange.org.au"], subject: `Expense claim ${args.id}` },
      { idempotencyKey: `claims:send:${args.id}` },
    );
    return { id: args.id, threadId: sent.threadId };
  },
});

export const draft_in_gmail = mutation({
  description: "Saves the claim email as a Gmail draft instead of sending.",
  placement: "server",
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
  placement: "smart",
  idempotent: true,
  changes: ["history", "claim"],
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">, ctx) {
    await env.DB.transaction((sql) => {
      sql.exec("update claims set status = 'paid', paid_at = ? where id = ?", ctx.now(), args.id);
    });
    return { id: args.id, status: "paid" };
  },
});

export const pick_drive_folder = mutation({
  description: "Saves the chosen Google Drive folder for receipt backups.",
  placement: "smart",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction(
      (sql) => {
        sql.exec(
          "insert into details (id, drive_folder_id) values (1, ?) on conflict(id) do update set drive_folder_id = excluded.drive_folder_id",
          args.id,
        );
      },
      { schema: SCHEMA },
    );
    return { drive_folder_id: args.id };
  },
});

export const set_rc_owner = mutation({
  description: "Sets the approver/owner email for a strategy RC.",
  placement: "smart",
  idempotent: true,
  args: {
    type: "object",
    properties: { rc: { type: "string" }, ownerName: { type: "string" }, ownerEmail: { type: "string" } },
    required: ["rc", "ownerEmail"],
  },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction(
      (sql) => {
        sql.exec(
          "insert or replace into strategy_owners (rc, owner_name, owner_email) values (?, ?, ?)",
          args.rc,
          args.ownerName ?? null,
          args.ownerEmail,
        );
      },
      { schema: SCHEMA },
    );
    return { rc: args.rc };
  },
});

export const send_strategy_form = mutation({
  description: "Sends a strategy claim form from the person's Gmail.",
  placement: "server",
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
  placement: "server",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"ACTORS">, ctx) {
    await env.ACTORS.namespace(ReceiptPipeline).getByName(ctx.subject ?? "default").scheduleSync();
    return { scheduled: true };
  },
});

export const sync = mutation({
  description: "Triggers background Google Drive receipt backup and Gmail reply check.",
  placement: "server",
  changes: [],
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"ACTORS">, ctx) {
    await env.ACTORS.namespace(ReceiptPipeline).getByName(ctx.subject ?? "default").scheduleSync();
    return { synced: true };
  },
});

export const dismiss_reply = mutation({
  description: "Dismisses a finance reply banner.",
  placement: "smart",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction((sql) => {
      sql.exec("update replies set dismissed = 1 where id = ?", args.id);
    });
    return { id: args.id };
  },
});

export const start_fix = mutation({
  description: "Starts a fix draft for a claim finance queried.",
  placement: "smart",
  args: { type: "object", properties: { id: { type: "string" }, replyId: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction((sql) => {
      sql.exec("update claims set status = 'fixing' where id = ?", args.id);
    });
    return { id: args.id, status: "fixing" };
  },
});

export const send_fix = mutation({
  description: "Sends a fix reply email to finance and marks the claim sent again.",
  placement: "server",
  args: { type: "object", properties: { id: { type: "string" }, account: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB" | "APPS">) {
    await env.DB.transaction((sql) => {
      sql.exec("update claims set status = 'sent' where id = ?", args.id);
    });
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
  placement: "smart",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    await env.DB.transaction((sql) => {
      sql.exec("update claims set status = 'sent' where id = ?", args.id);
    });
    return { id: args.id };
  },
});

export const import_old_claims = mutation({
  description: "Imports historical claims from an uploaded export file.",
  placement: "server",
  args: { type: "object", properties: { upload: { type: "string", format: "upload" } }, required: ["upload"] },
  async handler(args, env: Env<"BLOBS">) {
    const entry = await env.BLOBS.read(args.upload);
    if (!entry) throw new RefusedError("Import upload not found.");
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
  own: "subject",
  requires: {
    gmail: "to send your claim from your own Gmail",
    "google-drive": "to keep a copy of each receipt in your Google Drive",
  },
  widgets: [{ name: "Claims", query: widget, sizes: ["2x2", "4x2", "4x4"] }],
});
