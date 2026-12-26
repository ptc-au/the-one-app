# File

Keeps files and folders.

**Adds:** `file`, `folder`

| Tool | What it does |
|---|---|
| `file_read` | Read a text file. Returns its text, and a version and revision to pass to file_write. |
| `file_write` | Replace a file's text. Fails if the file changed since the version you read, or since the `revision` if you pass one. |
| `file_download` | Get a file's bytes as base64. Use offset and length to get a big file in parts. |
| `folder_list` | List the files and folders in a folder. |
| `folder_upload` | Add a file to a folder. Pass text, or base64 for anything else. |

- The first bytes of a file decide its type. The name is only used when they don't.
- `file_write` needs the version you read, so two people can't write over each other.
- A file only opens contents that `file_write` or `folder_upload` gave it. Another file's `blob` in its config is refused.
