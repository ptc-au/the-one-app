-- The network's servers its owners put on its list (`add_server` in `auth.ts`), which only this edge changes: the only
-- servers a person's keys are handed to (`servers` in `signed.ts`), whatever a server, which may hold the bucket's keys,
-- writes in the bucket's list.
create table server (
  key text primary key,
  "createdAt" text not null
);
