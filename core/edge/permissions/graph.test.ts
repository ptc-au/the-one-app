// Invariant: access is only what the tuples grant, and taking a tuple or a membership away takes the access with it. A
// person who was shared an artifact, or put in a group, loses it the moment that's undone; a viewer never edits; and the
// network's or a group's last owner can't be removed, which would leave nobody who could ever share it again.
import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { keepsAnOwner, may, Refused, SCHEMA, sharesTx, type Sql } from "./graph.ts";

let db: Database;
const sql: Sql = { exec: (query, ...params) => db.query(query).all(...(params as never[])) as Record<string, unknown>[] };
const tuple = (artifact: string, relation: string, who: string) => sql.exec("insert into tuples (artifact, relation, who) values (?, ?, ?)", artifact, relation, who);
const revoke = (artifact: string, relation: string, who: string) => sql.exec("delete from tuples where artifact = ? and relation = ? and who = ?", artifact, relation, who);

const NOTE = "users/alice/made/notes/7";

beforeEach(() => {
  db = new Database(":memory:");
  for (const statement of SCHEMA) db.run(statement);
});

test("what's theirs is theirs alone, and a stranger has no access", () => {
  expect(may(sql, "users/alice", "owner", NOTE)).toBe(true);
  expect(may(sql, "users/bob", "viewer", NOTE)).toBe(false);
});

test("a share gives exactly its relation, and unsharing takes it back", () => {
  tuple(NOTE, "viewer", "users/bob");
  expect(may(sql, "users/bob", "viewer", NOTE)).toBe(true);
  expect(may(sql, "users/bob", "editor", NOTE)).toBe(false);
  expect(() => sharesTx(sql, "users/bob", NOTE, "viewer")).toThrow(Refused);
  revoke(NOTE, "viewer", "users/bob");
  expect(may(sql, "users/bob", "viewer", NOTE)).toBe(false);
});

test("an editor can share but not decide who's in; an owner can", () => {
  tuple(NOTE, "editor", "users/bob");
  sharesTx(sql, "users/bob", NOTE, "viewer");
  expect(() => sharesTx(sql, "users/bob", NOTE, "owner")).toThrow(Refused);
  tuple(NOTE, "owner", "users/bob");
  sharesTx(sql, "users/bob", NOTE, "owner");
});

test("a share to a group reaches its members only while they're in it", () => {
  tuple("groups/team", "member", "users/bob");
  tuple(NOTE, "viewer", "groups/team");
  expect(may(sql, "users/bob", "viewer", NOTE)).toBe(true);
  expect(may(sql, "users/carol", "viewer", NOTE)).toBe(false);
  revoke("groups/team", "member", "users/bob");
  expect(may(sql, "users/bob", "viewer", NOTE)).toBe(false);
});

test("a share of a folder reaches what's in it, and not beside it, until it's unshared", () => {
  tuple("users/alice/made/notes", "viewer", "users/carol");
  expect(may(sql, "users/carol", "viewer", NOTE)).toBe(true);
  expect(may(sql, "users/carol", "viewer", "users/alice/made/photos/1")).toBe(false);
  revoke("users/alice/made/notes", "viewer", "users/carol");
  expect(may(sql, "users/carol", "viewer", NOTE)).toBe(false);
});

test("the last owner of the network, or of a group, can't be taken away", () => {
  tuple("network", "owner", "users/alice");
  expect(() => keepsAnOwner(sql, null, "network", "owner", "users/alice")).toThrow(Refused);
  tuple("network", "owner", "users/bob");
  keepsAnOwner(sql, null, "network", "owner", "users/bob");
  expect(() => keepsAnOwner(sql, "users/bob", "network", "owner", "users/bob")).toThrow(Refused);
  tuple("groups/team", "owner", "users/alice");
  expect(() => keepsAnOwner(sql, null, "groups/team", "owner", "users/alice")).toThrow(Refused);
});
