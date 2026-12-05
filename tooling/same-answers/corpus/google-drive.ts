// Google Drive's corpus, against the emulated Google a local network has (`tooling/network google`), which has no
// files: a journey that makes a folder and files as the owner, finds and reads them, renames, moves and trashes them,
// and the errors for files that aren't there or aren't theirs, then calls made from every tool's schema.
import { Builder, from, fromSchemas, sentence, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const files: unknown[] = ["file_missing", "root"];
  const id = (step: number) => from(step, "structuredContent.id");
  const data = (text: string) => Buffer.from(text).toString("base64");

  b.add("owner", "google-drive_drives_list");
  b.add("owner", "google-drive_drives_list", { pageSize: 5 });
  b.add("owner", "google-drive_drives_list", { q: "name contains 'Systems'" });
  b.add("owner", "google-drive_files_list");
  b.add("owner", "google-drive_files_get", { fileId: "root" });
  const ids = b.add("owner", "google-drive_generate_ids", { count: 3 });
  b.add("owner", "google-drive_generate_ids", { count: 1 });
  b.add("owner", "google-drive_generate_ids", { count: 0 });
  b.add("owner", "google-drive_generate_ids", {});

  // Making.
  const folder = b.add("owner", "google-drive_files_create", { body: { name: "Receipts", mimeType: "application/vnd.google-apps.folder", parents: ["root"] } });
  const named = b.add("owner", "google-drive_files_create", { body: { name: "Empty note", id: from(ids, "structuredContent.ids.0") }, fields: "id,name,parents" });
  b.add("owner", "google-drive_files_create", { body: { name: "Empty note", id: from(ids, "structuredContent.ids.0") } });
  const upload = b.add("owner", "google-drive_files_upload", { metadata: { name: "hello.txt", parents: [id(folder)] }, data: data("Hello, Drive."), type: "text/plain" });
  const second = b.add("owner", "google-drive_files_upload", { metadata: { name: "budget.csv", mimeType: "text/csv" }, data: data("a,b\n1,2\n") });
  b.add("owner", "google-drive_files_upload", { metadata: { name: "no data.txt" }, type: "text/plain" });
  b.add("owner", "google-drive_files_upload", { metadata: { name: "bad.txt" }, data: "!!! not base64 !!!", type: "text/plain" });
  b.add("owner", "google-drive_files_upload", { metadata: { name: "no type" }, data: data("x") });
  b.add("owner", "google-drive_files_upload", { metadata: { name: "gone.txt" }, upload: "uploads/nothing", type: "text/plain" });
  b.add("owner", "google-drive_files_upload", { metadata: { name: "in nowhere", parents: ["folder_missing"] }, data: data("x"), type: "text/plain" });
  b.add("owner", "google-drive_files_create", { body: { name: "In nowhere", parents: ["folder_missing"] } });
  b.add("owner", "google-drive_files_create", { body: {} });
  b.add("owner", "google-drive_files_create", {});
  files.push(id(folder), id(named), id(upload), id(second));

  // Finding and reading.
  b.add("owner", "google-drive_files_list", { q: "name contains 'hello'" });
  b.add("owner", "google-drive_files_list", { q: "mimeType = 'application/vnd.google-apps.folder' and trashed = false" });
  b.add("owner", "google-drive_files_list", { q: `'${"root"}' in parents and trashed = false`, orderBy: "name" });
  b.add("owner", "google-drive_files_list", { orderBy: "modifiedTime desc", pageSize: 2 });
  b.add("owner", "google-drive_files_list", { q: "fullText contains 'nothing like this'" });
  b.add("owner", "google-drive_files_list", { fields: "files(id,name)" });
  b.add("owner", "google-drive_files_list", { corpora: "allDrives", includeItemsFromAllDrives: true });
  b.add("owner", "google-drive_files_list", { corpora: "drive" });
  b.add("owner", "google-drive_files_list", { q: "this isn't a query" });
  b.add("owner", "google-drive_files_list", { pageToken: "not a page" });
  b.add("owner", "google-drive_files_get", { fileId: id(folder) });
  b.add("owner", "google-drive_files_get", { fileId: id(upload) });
  b.add("owner", "google-drive_files_get", { fileId: id(upload), fields: "id,name,size,parents" });
  b.add("owner", "google-drive_files_get", { fileId: id(second), fields: "id,name,mimeType" });
  b.add("owner", "google-drive_files_get", { fileId: "file_missing" });
  b.add("owner", "google-drive_files_get", { fileId: "https://drive.google.com/drive/folders/file_missing" });
  b.add("owner", "google-drive_files_get", { fileId: id(upload), account: "nobody@example.com" });
  b.add("owner", "google-drive_files_get", {});

  // Renaming, moving and trashing.
  b.add("owner", "google-drive_files_update", { fileId: id(upload), body: { name: "hello again.txt" } });
  b.add("owner", "google-drive_files_update", { fileId: id(upload), body: { description: "A note.", appProperties: { kind: "greeting" } }, fields: "id,name,parents" });
  b.add("owner", "google-drive_files_update", { fileId: id(second), addParents: id(folder), removeParents: "root" });
  b.add("owner", "google-drive_files_get", { fileId: id(second), fields: "id,name,parents" });
  b.add("owner", "google-drive_files_list", { q: `'${"root"}' in parents` });
  b.add("owner", "google-drive_files_update", { fileId: id(second), addParents: "folder_missing" });
  b.add("owner", "google-drive_files_update", { fileId: "file_missing", body: { name: "nothing" } });
  b.add("owner", "google-drive_files_update", { body: { name: "no id" } });
  b.add("owner", "google-drive_files_update", { fileId: id(named), body: { trashed: true } });
  b.add("owner", "google-drive_files_list", { q: "trashed = true" });
  b.add("owner", "google-drive_files_get", { fileId: id(named) });
  b.add("owner", "google-drive_files_update", { fileId: id(named), body: { trashed: false } });
  b.add("owner", "google-drive_files_update", { fileId: id(named) });

  // Others.
  const aliceFile = b.add("alice", "google-drive_files_upload", { metadata: { name: "alice.txt" }, data: data("Alice's."), type: "text/plain" });
  files.push(id(aliceFile));
  b.add("alice", "google-drive_files_list");
  b.add("alice", "google-drive_files_get", { fileId: id(aliceFile) });
  b.add("alice", "google-drive_files_get", { fileId: id(upload) });
  b.add("alice", "google-drive_files_update", { fileId: id(upload), body: { name: "Alice's now" } });
  b.add("alice", "google-drive_files_update", { fileId: id(aliceFile), body: { trashed: true } });
  b.add("bob", "google-drive_files_list", { q: "name contains 'alice'" });
  b.add("bob", "google-drive_files_get", { fileId: id(aliceFile) });
  b.add("owner", "google-drive_files_get", { fileId: id(aliceFile) });
  b.add("owner", "google-drive_files_update", { fileId: id(upload), body: { trashed: true } });
  b.add("owner", "google-drive_files_list", { q: "trashed = false" });

  const counts = shares(weights, tools.map((tool) => tool.name), 60, 4);
  fromSchemas(b, tools, counts, users, (tool, name) => {
    if (name === "fileId") return b.chance(0.2) ? "file_missing" : b.pick(files);
    if (name === "account") return b.chance(0.85) ? skip : b.pick(["owner@example.com", "alice@example.com", "nobody@example.com"]);
    if (name === "q") return b.pick(["name contains 'hello'", "trashed = false", "mimeType = 'text/plain'", "fullText contains 'Hello'"]);
    if (name === "fields") return b.chance(0.7) ? skip : b.pick(["id,name", "id,name,parents", "files(id,name)"]);
    if (name === "orderBy") return b.pick(["name", "modifiedTime desc", "folder,name"]);
    if (name === "pageSize") return b.int(1, 5);
    if (name === "pageToken" || name === "driveId" || name === "corpora" || name === "includeItemsFromAllDrives") return skip;
    if (name === "count") return b.int(1, 5);
    if (name === "addParents" || name === "removeParents") return b.chance(0.8) ? skip : "root";
    if (name === "body" && tool === "google-drive_files_update") return b.pick([{ name: sentence(b, 2) }, { trashed: false }, { description: sentence(b, 3) }]);
    if (name === "body") return { name: sentence(b, 2), ...(b.chance(0.5) ? { parents: ["root"] } : {}) };
    if (name === "metadata") return { name: `${sentence(b, 1)}.txt` };
    if (name === "data") return data(sentence(b, 4));
    if (name === "type") return "text/plain";
    if (name === "upload") return skip;
    return undefined;
  });
  return b.corpus();
}
