-- A key's blobs of One Core's (`<owner>/made/encryption/key/...`) and its index of what's encrypted
-- (`<owner>/made/encryption/encrypted/<artifact>`) are rows. `<artifact>/keys/chosen` stays a blob in its artifact,
-- and the servers' X-Wing keys (`network/made/encryption/x-wing/`) go: only the edge's matters now.
insert into key (id, "check", name)
select 1, cast(body as text), (select cast(body as text) from temp.blobs where name like '%/made/encryption/key/name')
from temp.blobs where name like '%/made/encryption/key/check';

insert into devices (device, name, slot)
select substr(name, instr(name, '/key/devices/') + length('/key/devices/')), json_extract(cast(body as text), '$.name'),
  json_extract(cast(body as text), '$.slot')
from temp.blobs where name like '%/made/encryption/key/devices/%';

insert into asking (device, name, x_wing)
select substr(name, instr(name, '/key/asking/') + length('/key/asking/')), json_extract(cast(body as text), '$.name'),
  json_extract(cast(body as text), '$.x_wing')
from temp.blobs where name like '%/made/encryption/key/asking/%';

insert into owners (who, slot)
select substr(name, instr(name, '/key/owners/') + length('/key/owners/')), cast(body as text)
from temp.blobs where name like '%/made/encryption/key/owners/%';

insert into encrypted (artifact)
select substr(name, instr(name, '/made/encryption/encrypted/') + length('/made/encryption/encrypted/'))
from temp.blobs where name like '%/made/encryption/encrypted/%';
