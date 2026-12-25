# Notifications

Shows what you missed and lets you mute the rest.

**Adds:** the Inbox

| Tool | What it does |
|---|---|
| `notifications_list` | List your notifications, newest first. 50 unless you ask for more, up to 200. |
| `notifications_read` | Mark notifications as read. Up to 500 ids. Leave ids out to mark them all. |
| `notifications_send` | Notify someone in this workspace. |
| `notifications_mute` | Mute a Thing, a workspace, a topic, or everything. Leave until out to mute for good. |
| `notifications_mutes` | List what you've muted. |
| `notifications_unmute` | Remove a mute rule. |

- Muting a workspace mutes everything in it. You can have up to 200 mute rules.
- A muted notification still goes to the inbox, already read.
- `notifications_send` gives `saved: true` when no device showed it but it's in the inbox, and `reason: "muted"` when it was saved quietly. One sender can send one person 30 a minute, across all workspaces.
