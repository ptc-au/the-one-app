-- The network's owners, by their user, so a rename doesn't change who owns it: whom an owner's signed call adds or
-- takes off (`add_owner`, `remove_owner` in `auth.ts`), the first as the network is made (`inviteOwner`). Only this
-- edge changes it, so a server, which may hold the bucket's keys, can't make anyone an owner.
create table owner (
  "userId" text primary key references "user" (id) on delete cascade,
  "createdAt" text not null
);
