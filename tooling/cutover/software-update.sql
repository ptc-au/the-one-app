-- The network's own artifact, `network/own/software-update/`, keeps four blobs of One Core's: `dev_builds` (`{"off": [device]}`),
-- `installers` (`{<platform>: {name, build, file, size, sha256}}`), `testflight` (the link) and `oldest-build`, which the
-- edge reads where it is. The first three are rows; an installer's file stays a blob where it was.
insert or replace into dev_builds_off (device)
select j.value from temp.blobs b, json_each(cast(b.body as text), '$.off') j
where b.name like '%/own/software-update/dev_builds' and json_valid(cast(b.body as text));

insert or replace into installers (platform, name, build, file, size, sha256)
select j.key, json_extract(j.value, '$.name'), json_extract(j.value, '$.build'), json_extract(j.value, '$.file'),
  json_extract(j.value, '$.size'), json_extract(j.value, '$.sha256')
from temp.blobs b, json_each(cast(b.body as text)) j
where b.name like '%/own/software-update/installers' and json_valid(cast(b.body as text));

insert or replace into kv (key, value)
select 'testflight', cast(body as text) from temp.blobs where name like '%/own/software-update/testflight';
