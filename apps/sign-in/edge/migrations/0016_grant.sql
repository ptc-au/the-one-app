-- What a person let their servers ask one of their devices for with nobody asking at that moment, as a scheduled job
-- does: a tool of the device's own, with what it's asked with (`grant` in `auth.ts`, `client::signed`).
create table "grant" (
  id text primary key,
  "userId" text not null references "user" (id) on delete cascade,
  device text not null,
  tool text not null,
  arguments text not null,
  name text not null,
  "createdAt" text not null
);
create index "grant_userId" on "grant" ("userId");
