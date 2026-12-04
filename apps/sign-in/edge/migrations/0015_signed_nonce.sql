-- Each signed call a server passed on as its person's proof, by its device and nonce, until it's stale (`signed.ts`),
-- so it proves nothing a second time.
create table "signedNonce" (nonce text primary key, at integer not null);
