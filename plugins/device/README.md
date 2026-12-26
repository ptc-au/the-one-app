# Device

A computer connected to your workspace.

**Adds:** `device`

| Tool | What it does |
|---|---|
| `device_info` | Get a computer's name, system and status: `pending`, `active` or `revoked`. |

- Core makes the Thing when a computer joins with `one device`. Nobody can make one by hand.
- Move it to another workspace, and it's there for that workspace and the ones below it.
- Only the person whose computer it is, or the network's owner, can rename, move or revoke it. Only the network's owner can approve it. A role in the workspace isn't enough.
- Keys, status and approval stay in Core. The Thing has no settings, so editing it can't change them.
- Deleting it revokes the computer for good. To use that computer again, it has to join again.
