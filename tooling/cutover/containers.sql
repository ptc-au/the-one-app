-- The name each container's owner gave it, a blob of One Core's, `network/own/containers/names/<whose>/<name>`, whose body is
-- the machine that has it (`whose` is `users/<name>`), is a row. `rtrim(rest, <rest without its slashes>)` is `<whose>/`.
insert or replace into names (whose, name, machine)
select rtrim(rtrim(rest, replace(rest, '/', '')), '/'), substr(rest, length(rtrim(rest, replace(rest, '/', ''))) + 1), cast(body as text)
from (
  select substr(name, instr(name, '/own/containers/names/') + length('/own/containers/names/')) as rest, body
  from temp.blobs where name like '%/own/containers/names/%'
);
