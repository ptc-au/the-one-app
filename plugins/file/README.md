# File

Keeps files and folders, and takes what you share from other apps.

**Adds:** `file`, `folder`

| Tool | What it does |
|---|---|
| `file_read` | Read a text file. Returns its text and a version to pass to file.write. |
| `file_write` | Replace a file's text. Fails if the file changed since the version you read. |
| `file_download` | Get a file's bytes as base64. Use offset and length to get a big file in parts. |
| `folder_list` | List the files and folders in a folder. |
| `folder_upload` | Add a file to a folder. Pass text, or base64 for anything else. |
| `folder_create` | Make a folder inside this one. |

- The first bytes of a file decide its type. The name is only used when they don't.
- `file_write` needs the version you read, so two people can't write over each other.
