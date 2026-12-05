-- Each Vault item of One Core's (`<owner>/made/vault/<id>/item`, decrypted into `temp.blobs`) becomes rows in
-- `items`, `fields`, and `contents`. One Core names an app by its artifact (`network/apps/google-account`) in an item's
-- `app`, `type` and `access`, and the runtime by its name (`google-account`), as a call's caller says it. `requests`, `sign_ins`, and `handles` copy column-by-column from `old`.
insert or replace into items (id, name, kind, type, app, hosts, access, oauth, status, added, asked_away, changed, deleted)
select
  json_extract(cast(body as text), '$.id'),
  json_extract(cast(body as text), '$.name'),
  coalesce(json_extract(cast(body as text), '$.kind'), 'password'),
  case when json_extract(cast(body as text), '$.type') is null then null
    else json_set(json_extract(cast(body as text), '$.type'), '$.app', case when instr(json_extract(cast(body as text), '$.type.app'), '/apps/') > 0 then substr(json_extract(cast(body as text), '$.type.app'), instr(json_extract(cast(body as text), '$.type.app'), '/apps/') + 6) else json_extract(cast(body as text), '$.type.app') end) end,
  case when instr(json_extract(cast(body as text), '$.app'), '/apps/') > 0 then substr(json_extract(cast(body as text), '$.app'), instr(json_extract(cast(body as text), '$.app'), '/apps/') + 6) else json_extract(cast(body as text), '$.app') end,
  coalesce(json_extract(cast(body as text), '$.hosts'), '[]'),
  (select json_group_array(case when instr(value, '/apps/') > 0 then substr(value, instr(value, '/apps/') + 6) else value end) from json_each(cast(body as text), '$.access')),
  json_extract(cast(body as text), '$.oauth'),
  json_extract(cast(body as text), '$.status'),
  json_extract(cast(body as text), '$.added'),
  json_extract(cast(body as text), '$.asked_away'),
  coalesce(json_extract(cast(body as text), '$.changed'), 0),
  case
    when exists (select 1 from old.artifacts a where a.id = json_extract(cast(body as text), '$.id')) then null
    else coalesce(json_extract(cast(body as text), '$.changed'), 0)
  end
from temp.blobs
where name like '%/made/vault/%/item' and json_valid(cast(body as text));

insert or replace into fields (item, name, secret, value, sealed, length, sha256, position)
select
  json_extract(cast(b.body as text), '$.id'),
  json_extract(f.value, '$.name'),
  case when json_extract(f.value, '$.secret') then 1 else 0 end,
  json_extract(f.value, '$.value'),
  json_extract(f.value, '$.sealed'),
  json_extract(f.value, '$.length'),
  json_extract(f.value, '$.sha256'),
  cast(f.key as integer)
from temp.blobs b, json_each(cast(b.body as text), '$.fields') f
where b.name like '%/made/vault/%/item' and json_valid(cast(b.body as text));

insert or replace into contents (item, name, key, size, at)
select
  json_extract(cast(b.body as text), '$.id'),
  c.key,
  json_extract(c.value, '$.key'),
  coalesce(json_extract(c.value, '$.size'), 0),
  coalesce(json_extract(c.value, '$.at'), 0)
from temp.blobs b, json_each(cast(b.body as text), '$.contents') c
where b.name like '%/made/vault/%/item' and json_valid(cast(b.body as text));

-- A request's and a sign-in's app are named One Core's way too, and a sign-in's `apps` (the apps it began for).
update requests set app = substr(app, instr(app, '/apps/') + 6) where instr(app, '/apps/') > 0;
update sign_ins set app = substr(app, instr(app, '/apps/') + 6) where instr(app, '/apps/') > 0;
update sign_ins set apps = (
  select json_group_array(case when instr(value, '/apps/') > 0 then substr(value, instr(value, '/apps/') + 6) else value end)
  from json_each(sign_ins.apps)
) where json_valid(apps) and instr(apps, '/apps/') > 0;
