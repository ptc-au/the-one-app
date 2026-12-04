# Building the One App

What a check can catch is in `.githooks` (`sh .githooks/install`, once per clone) and `.claude/hooks`, each refusal
saying why. This is what they can't.

- Follow Jakob's Law. It is the first rule and comes before every other one here: developers and agents spend most
  of their time in other codebases, so ours works the way those already do. That's its words, its folders, its
  tools, how it's set up and how it's built and tested. A thing is called what its own ecosystem calls it: a NIF, a
  test, a cache. A word of ours is only for what's ours, and it's in `GLOSSARY.md`, or in its app's `SKILL.md` where
  an app owns it.
- Plain English is for sentences. An identifier, a tool, a flag or a file is named with the word that ecosystem's own
  docs use for it (request, response, cache, token, forward, approve, create), never with an everyday verb chosen to
  avoid it.
- Agents are intelligent. To keep iteration fast, avoid wrappers: an agent uses the underlying tools directly and
  chooses what to run, so no more is built, tested or released than its change needs. `tooling/` is only for what
  isn't obvious.
- Consider yourself the owner of this codebase, and treat it as its maintainer would.
- Dumb beats clever. Delete before adding.
- Choose the simplest implementation that fully meets the requirements. Prefer well-maintained libraries over custom
  code.
- One name per thing. A rename reaches everything in the same change, with no aliases or fallbacks for old names, and
  no internal words where a user reads.
- A special case is a missing design: an `if` for one value or app, a parameter for one caller, a swallowed error,
  a retry or a sleep, a skipped test. Fix the design so it goes; keep one only when the outside world needs it, with
  a comment saying what in the world.
- Check your change yourself, for whatever it could affect, with a throwaway test you don't commit. Whatever keeps
  state over time or talks to another part has its logic as plain functions (state and message in, new state and
  what to send out), and its check, a model checker, runs that real code through every interleaving of messages its
  assumptions allow, with small bounds (`tooling/explore/`). Those step functions do no I/O themselves: they return
  what to do, and are handed what came back, the time and any random values too. Whoever changes that code runs its
  area's checks; nothing runs them on push.
- What our code relies on from outside it (an OS, a browser, Cloudflare, a bucket, the network, or another part of
  ours) is an environment assumption: a line in that area's `checks/assumptions`, with the link to the doc that makes
  it. With no doc, it's the environment's nondeterministic choice, and the code must be right without it. A retry or a
  sleep that hides one is a special case (above).
- People use apps. The CLI and MCP are for their agents, even for the most technical person on a network, so never
  shape a person's flow around a terminal.
- An app, and anything it provides, isn't forced to behave a certain way. The platform gives it the freedom to do
  what's best, and gives guidance to the agents that build it so they make wise decisions.

## Docs

- Document only what the code can't say.
- Nothing describes the code but the code: no hand-written references that can drift; generate them or point at the
  source.
- As the code replaces a doc, the doc goes. Deleting a rule or a line of a doc is part of the change that builds it.

## Work

- Several threads on several machines push to `main` at once, each from its own worktree: commit each change once it
  works, and push it at once with `git fetch && git rebase origin/main && git push -u origin HEAD:main`.
- Make each change the smallest that goes live on its own, and put it live before the next. Change an interface by
  expand and contract (add the new beside the old, move its callers, then remove the old), so no change needs
  everything released together. A change to what crosses the wire between parts follows `OneCore.Protocol`.
- One commit per change: `type(area): what changes, for whoever uses it`. Mark with `!` a change that breaks whoever
  uses what it touches, such as a rename with no alias; before a platform `!`, name the older part it breaks, and if
  you can't, it's no `!`.
- A change that adds to `core/` says in its commit why an app or a hook couldn't do it.
- Never print a secret. Check a file that holds them by its names or hashes, never its values.
- Don't end your turn while something you started runs.
- What agents know of an app is in its channel on PTC's Agent Board, `apps/<name>`, if it has one: read it before you
  change the app (`ONE_SUBJECT=network ptc agent-board read --channel apps/<name>`). Post a decision or a finding about
  an app there, which makes its channel, as the skill `agent-board` says.
- Don't read the codebase from scratch. Start from the files your task names. For the rest, map it with the
  ecosystem's own tools: `git grep -nP -A1 '^\s*(defmodule |def [a-z_?!]+|@moduledoc """)' -- core/server/lib` for core's
  modules and functions, `mix xref graph --format stats` and `mix xref callers <Mod.fun>` for what depends on what,
  `cargo tree` for the Rust side.
- Stop what you start once you're done with it, since every thread shares these machines, and remove your worktree.
