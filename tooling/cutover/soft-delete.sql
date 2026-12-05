-- Each of Recently Deleted's records, a blob in One Core (`network/own/soft-delete/items/<id>`), is a row.
insert into items (id, record)
select substr(name, instr(name, '/own/soft-delete/items/') + length('/own/soft-delete/items/')), cast(body as text)
from temp.blobs where name like '%/own/soft-delete/items/%';
