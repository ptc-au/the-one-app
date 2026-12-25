# Repo

A git checkout on a device, and its worktrees.

**Adds:** `repo`

| Tool | What it does |
|---|---|
| `repo_status` | Show the branch, how far it is from its remote, and the changed files. |
| `repo_branches` | List local branches, newest first, and the worktree each one is open in. |
| `worktree_create` | Make a new branch in its own worktree. |
| `worktree_remove` | Remove a worktree. Its branch stays. Fails if it has uncommitted changes, unless discard is true. |
| `repo_diff` | Show changes as a patch, with each changed file and its line counts. Without base, it shows uncommitted changes. With base, everything since that branch. Files that git doesn't track yet are only named, in new_files. |

- `session.carry` moves a session's work to the same repo on another device, on a branch called `one/<id>`. Commit and push it first. Moving back picks up the branch it left there. A session in a subfolder stays in that subfolder.
- A session's repo is the one its folder is in, from those it's connected to and those in its workspace. The new device needs a repo with the same origin, or the session doesn't move.
- Pull requests are in the browser, not here.
