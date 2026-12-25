# Repo

A git checkout on a device, with a worktree for each session.

**Adds:** `repo`

| Tool | What it does |
|---|---|
| `repo_status` | Show the branch, how far it is from its remote, and the changed files. |
| `repo_branches` | List local branches, newest first, and the worktree each one is open in. |
| `worktree_create` | Make a new branch in its own worktree. |
| `worktree_remove` | Remove a worktree. Its branch stays. Fails if it has uncommitted changes, unless discard is true. |
| `repo_diff` | Show changes as a patch, with each changed file and its line counts. Without base, it shows uncommitted changes. With base, everything since that branch. Files that git doesn't track yet are only named, in new_files. |

- `session.prepare` gives a session its own worktree, on a branch called `one/<id>`.
- `session.carry` moves a session's work to the same repo on another device. Commit and push it first.
- A session uses the repo it's connected to, or the only one in its workspace.
- Pull requests are in the browser, not here.
