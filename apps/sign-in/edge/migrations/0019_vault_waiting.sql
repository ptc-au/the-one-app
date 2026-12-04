-- The Vault items used while nobody asked, before their owners said whether they may be (`waiting` in `signed.ts`):
-- each is still opened for that, and said, until they allow it on the item in Vault, once the edge refuses every
-- other. Only this edge writes it.
create table "vaultWaiting" (
  artifact text primary key,
  "since" text not null
);
