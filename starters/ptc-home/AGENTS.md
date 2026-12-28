# Working on the PTC Home (`ptc/home`)

What everyone in the PTC Group sees on their Home: Claims, Directory, Finance, Board and Reports, with the Claims and Tasks widgets.

- `home.blood` is the only file that counts. Write it in Blood, as <https://blood-lang.org/llms.txt> says.
- A Home only places things. An app or a widget has to be in a Plugin of the Group before it shows here. `ptc/claims` and `one/tasks` are there. `ptc/directory`, `ptc/finance`, `ptc/board` and `ptc/reports` each need their own.
- An `id` is the Plugin, and after a colon the widget: `ptc/claims:claims`.
- `.Small` is 2x2, `.Medium` is 4x2 and `.Large` is 4x4.
- Staff can't change this Home. That comes from how PTC pins this repo (read only), not from a line in this file.
- Keep each person's own choices out of it, such as their Dock.
