-- The backup under way: one that carries on from it began at `at`. What it had walked and listed goes, so a backup
-- under way as the network moves walks again from the start; `blobs` fills itself from the newest backup's list.
insert into run (id, server, at, made, first) select 1, server, at, made, at from old.run;
