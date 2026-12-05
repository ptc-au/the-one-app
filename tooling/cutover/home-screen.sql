-- A person's pages, their order and the tips they've seen, each a JSON blob of One Core's
-- (`<owner>/made/home-screen/home/{pages,order,tips}`), are rows of `kv` by the same names.
insert into kv (key, value)
select substr(name, instr(name, '/made/home-screen/home/') + length('/made/home-screen/home/')), cast(body as text)
from temp.blobs where name like '%/made/home-screen/home/%';
