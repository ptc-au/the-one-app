// Claims' corpus, against a network with the emulated Google and no AI model, so each receipt's reading fails the
// same way and a person's details are typed in: a journey through a person's details, receipts (added, read, filled in,
// ticked, merged, joined, split, removed), the claim form, sending it from the emulated Gmail, sent claims and the
// fixing of one, strategy claims and Drive, as the owner and as others, then calls made from every tool's schema in
// the proportions the real networks call them.
import { Builder, from, fromSchemas, sentence, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

// AI reads a receipt after it's added; a step that adds one waits until the draft says none is being read.
const settled = { path: "structuredContent.receipt.read", isNot: "reading" };
const reading = { tool: "claims_draft", args: {}, path: "structuredContent.reading", is: null };

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const receipts: number[] = [];
  const claimIds: unknown[] = [];
  const upload = (png: number) => ({ $upload: { app: "claims", png } });
  const id = (step: number) => from(step, "structuredContent.id");
  const add = (as: string, png: number, name = `receipt-${png}.png`) => {
    const step = b.add(as, "claims_add_receipt", { upload: upload(png), name, type: "image/png" });
    b.steps[step].wait = reading;
    b.add(as, "claims_receipt", { id: id(step) }, undefined, settled);
    if (as === "owner") receipts.push(step);
    return step;
  };

  // Details, categories, an empty draft.
  b.add("owner", "claims_details");
  b.add("owner", "claims_draft");
  b.add("owner", "claims_submit");
  b.add("owner", "claims_duplicates");
  b.add("owner", "claims_history");
  b.add("owner", "claims_categories");
  b.add("owner", "claims_categories", { search: "pizza" });
  b.add("owner", "claims_categories", { vendor: "Woolworths" });
  b.add("owner", "claims_categories", { search: "zzzz" });
  b.add("owner", "claims_strategy_lists");
  b.add("owner", "claims_update_details", { firstName: "Olivia", lastName: "Owner", email: "owner@example.com", rc: "1234", supervisor: "Sam Supervisor", tmn: 80000, bankAccount: "4321", card1: "1111" });
  b.add("owner", "claims_update_details", { bankAccount: "1234567890" });
  b.add("owner", "claims_update_details", { tmn: -5 });
  b.add("owner", "claims_update_details", { tmn: 80000 });
  b.add("owner", "claims_update_details", { spouseFirstName: "Sid", spouseLastName: "Owner", associate: false, supportAccount: true, noCard: false });
  b.add("owner", "claims_update_details", {});
  b.add("owner", "claims_details");
  b.add("owner", "claims_widget", { size: "2x2" });
  b.add("owner", "claims_widget", { size: "4x2" });

  // Receipts: added, waited for, filled in.
  const [one, two, three, four] = [1, 2, 3, 4].map((n) => add("owner", n));
  b.add("owner", "claims_add_receipt", { upload: upload(5), name: "notes.txt", type: "text/plain" });
  b.add("owner", "claims_add_receipt", { upload: "uploads/nothing", name: "x.png", type: "image/png" });
  const nameless = b.add("owner", "claims_add_receipt", { upload: upload(6), name: "", type: "image/png" });
  b.steps[nameless].wait = reading;
  b.add("owner", "claims_draft");
  b.add("owner", "claims_read_receipt", { id: id(one) });
  b.add("owner", "claims_receipt", { id: id(one) }, undefined, settled);
  b.add("owner", "claims_receipt", { id: "no-such-receipt" });
  b.add("owner", "claims_picture", { id: id(one) });
  b.add("owner", "claims_picture", { id: id(one), size: "full" });
  b.add("owner", "claims_picture", { id: id(one), page: 2 });
  b.add("owner", "claims_picture", { id: "no-such-receipt" });
  const fill = (step: number, vendor: string, date: string, total: number, category: string, extra: Record<string, unknown> = {}) =>
    b.add("owner", "claims_update_receipt", { id: id(step), vendor, date, total, category, gst: Math.round(total / 11), whose: "me", mfbPercent: 0, description: sentence(b, 3), ...extra });
  fill(one, "Officeworks", "2026-11-20", 47.85, "Office Consumables");
  fill(two, "Officeworks", "2026-11-20", 47.85, "Office Consumables");
  fill(three, "Woolworths", "2026-11-22", 120.4, "Groceries/Household", { mfbPercent: 20 });
  fill(four, "Qantas", "2026-11-25", 389, "Flights", { whose: "spouse" });
  b.add("owner", "claims_update_receipt", { id: id(one), category: "Not a category" });
  b.add("owner", "claims_update_receipt", { id: id(one), date: "not a date" });
  b.add("owner", "claims_update_receipt", { id: id(one), total: -3 });
  b.add("owner", "claims_update_receipt", { id: id(one), total: 47.85, gst: 4.35 });
  b.add("owner", "claims_update_receipt", { id: id(one), mfbPercent: 150 });
  b.add("owner", "claims_update_receipt", { id: id(one), vendor: null, description: null });
  b.add("owner", "claims_update_receipt", { id: id(one), vendor: "Officeworks", description: "Printer paper" });
  b.add("owner", "claims_update_receipt", { id: id(one), included: false });
  b.add("owner", "claims_update_receipt", { id: id(one), included: true });
  b.add("owner", "claims_update_receipt", { id: id(four), strategy: { percent: 50, rc: "2140", account: "7222-AUS", payee: "me" } });
  b.add("owner", "claims_update_receipt", { id: id(four), strategy: { percent: 500 } });
  b.add("owner", "claims_update_receipt", { id: id(four), strategy: null });
  b.add("owner", "claims_update_receipts", { ids: [id(three), id(four)], mfbPercent: 10 });
  b.add("owner", "claims_update_receipts", { ids: [id(three), "no-such-receipt"], whose: "me" });
  b.add("owner", "claims_update_receipts", { ids: [] });
  b.add("owner", "claims_receipt", { id: id(three) });
  b.add("owner", "claims_draft");

  // Duplicates, joining, splitting, removing.
  b.add("owner", "claims_duplicates");
  b.add("owner", "claims_keep_both_receipts", { a: id(one), b: id(three) });
  b.add("owner", "claims_merge_receipts", { keep: id(one), remove: id(two) });
  b.add("owner", "claims_merge_receipts", { keep: id(one), remove: id(two) });
  b.add("owner", "claims_duplicates");
  const five = add("owner", 7);
  const six = add("owner", 8);
  b.add("owner", "claims_join_receipts", { ids: [id(five), id(six)] });
  b.add("owner", "claims_join_receipts", { ids: [id(five)] });
  b.add("owner", "claims_split_receipt", { id: id(five) });
  b.add("owner", "claims_split_receipt", { id: id(three) });
  b.add("owner", "claims_keep_statement_lines", { keep: [], remove: [] });
  b.add("owner", "claims_remove_receipt", { id: id(five) });
  b.add("owner", "claims_remove_receipt", { id: id(five) });
  b.add("owner", "claims_remove_receipt", { id: id(six) });
  b.add("owner", "claims_remove_receipt", { id: id(nameless) });
  b.add("owner", "claims_draft");

  // The claim: what it asks, where it's paid, its email and form, and sending it.
  b.add("owner", "claims_submit");
  const draft = b.add("owner", "claims_draft");
  const claim = from(draft, "structuredContent.claim.id");
  b.add("owner", "claims_update_claim", { id: claim, payTo: "Credit Card 1" });
  b.add("owner", "claims_update_claim", { id: claim, payTo: "Cash" });
  b.add("owner", "claims_update_claim", { id: claim, payTo: "Bank Account", balance: 2000, reason: "A large item", authoriser: "Sam Supervisor", approverEmail: "sam@example.com" });
  b.add("owner", "claims_update_claim", { id: "no-such-claim", payTo: "Bank Account" });
  b.add("owner", "claims_email", { id: claim });
  b.add("owner", "claims_claim_form", { id: claim });
  b.add("owner", "claims_claim_zip", { id: claim });
  b.add("owner", "claims_glint", { id: claim });
  b.add("owner", "claims_glint", { id: claim });
  b.add("owner", "claims_drive_folders", { id: "drv_notes" });
  b.add("owner", "claims_pick_drive_folder", { id: "drv_notes" });
  b.add("owner", "claims_pick_drive_folder", { id: "drv_missing" });
  b.add("owner", "claims_draft");
  b.add("owner", "claims_draft_in_gmail", { id: claim, account: "owner@example.com" });
  b.add("owner", "claims_send_claim", { id: claim, account: "nobody@example.com" });
  const sent = b.add("owner", "claims_send_claim", { id: claim, body: "Hi finance, my claim for November.", account: "owner@example.com" });
  b.add("owner", "claims_send_claim", { id: claim });
  claimIds.push(claim);
  b.add("owner", "claims_history");
  b.add("owner", "claims_claim", { id: claim });
  b.add("owner", "claims_claim", { id: "no-such-claim" });
  b.add("owner", "claims_draft");
  b.add("owner", "claims_check_replies");
  b.add("owner", "claims_sync");
  b.add("owner", "claims_mark_paid", { id: claim });
  b.add("owner", "claims_mark_paid", { id: claim });
  b.add("owner", "claims_claim", { id: claim });
  b.add("owner", "claims_start_fix", { id: claim });
  b.add("owner", "claims_fix_preview", { id: claim });
  b.add("owner", "claims_send_fix", { id: claim, account: "owner@example.com" });
  b.add("owner", "claims_cancel_fix", { id: claim });
  b.add("owner", "claims_dismiss_reply", { id: "no-such-reply" });
  void sent;

  // Strategy claims.
  const seven = add("owner", 9);
  b.add("owner", "claims_update_receipt", { id: id(seven), vendor: "Print Shop", date: "2026-11-27", total: 300, category: "Ministry Materials", gst: 27, whose: "me", mfbPercent: 0, strategy: { percent: 100, rc: "2140", account: "7222-AUS", payee: "me" } });
  b.add("owner", "claims_set_rc_owner", { rc: "2140", ownerName: "Rita Owner", ownerEmail: "rita@example.com" });
  b.add("owner", "claims_strategy_lists");
  const strategy = b.add("owner", "claims_draft");
  b.add("owner", "claims_strategy_email", { key: from(strategy, "structuredContent.strategyForms.0.key") });
  b.add("owner", "claims_strategy_form_file", { key: from(strategy, "structuredContent.strategyForms.0.key") });
  b.add("owner", "claims_send_strategy_form", { key: from(strategy, "structuredContent.strategyForms.0.key"), account: "owner@example.com" });
  b.add("owner", "claims_strategy_email", { key: "no-such-form" });

  // Forms uploaded, and other people's claims, which are their own.
  b.add("owner", "claims_read_claim_form", { upload: upload(10) });
  b.add("owner", "claims_import_old_claims", { upload: upload(11) });
  b.add("alice", "claims_details");
  b.add("alice", "claims_draft");
  b.add("alice", "claims_history");
  add("alice", 12);
  b.add("alice", "claims_receipt", { id: id(receipts[0]) });
  b.add("alice", "claims_remove_receipt", { id: id(receipts[0]) });
  b.add("bob", "claims_draft");
  b.add("bob", "claims_claim", { id: claim });

  // Then calls made from each tool's schema.
  const counts = shares(weights, tools.map((tool) => tool.name), 200, 3);
  const pick = () => (receipts.length && b.chance(0.9) ? id(b.pick(receipts)) : "no-such-receipt");
  const first = b.steps.length;
  fromSchemas(b, tools, counts, users, (tool, name) => {
    if (name === "id" || name === "keep" || name === "remove" || name === "a" || name === "b") return tool.includes("claim") && !tool.includes("receipt") ? (b.chance(0.7) ? claim : "no-such-claim") : pick();
    if (name === "ids") return [pick(), pick()];
    if (name === "upload") return upload(b.int(1, 12));
    if (name === "account") return b.chance(0.8) ? skip : b.pick(["owner@example.com", "nobody@example.com"]);
    if (name === "type") return b.pick(["image/png", "application/pdf", "text/plain"]);
    if (name === "name") return `fuzz-${b.int(1, 99)}.png`;
    if (name === "payTo") return b.pick(["Credit Card 1", "Bank Account", "External BPAY"]);
    if (name === "size") return b.pick(["small", "full"]);
    if (name === "page") return b.int(1, 3);
    if (name === "email" || name === "approverEmail" || name === "ownerEmail" || name === "nsdEmail") return "someone@example.com";
    if (name === "key") return "no-such-form";
    if (name === "rc") return "2140";
    if (name === "replyId") return "no-such-reply";
    if (name === "size") return "2x2";
    if (name === "bankAccount" || name === "card1" || name === "card2" || name === "housing1" || name === "housing2" || name === "ptcCard") return String(b.int(1000, 9999));
    if (name === "tmn" || name === "balance" || name === "total" || name === "gst") return b.int(1, 90000);
    if (name === "mfbPercent") return b.int(0, 100);
    if (name === "logbook" || name === "strategy") return skip;
    if (name === "remove" && tool === "claims_keep_statement_lines") return [];
    return undefined;
  });
  for (const step of b.steps.slice(first)) if (step.tool === "claims_add_receipt" || step.tool === "claims_read_receipt") step.wait = reading;
  void claimIds;
  return b.corpus();
}
