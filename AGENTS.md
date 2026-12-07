# Building the One App

What a check can catch is in `.githooks` (`sh .githooks/install`, once per clone) and `.claude/hooks`, each refusal
saying why. This is what they can't.

- Follow Jakob's Law. It is the first rule and comes before every other one here: developers and agents spend most
  of their time in other codebases, so ours works the way those already do. That's its words, its folders, its
  tools, how it's set up and how it's built and tested. A thing is called what its own ecosystem calls it: an isolate, a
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
  state over time or talks to another part does all its I/O through `env` or `ctx`, and takes the time and random
  values from the Web APIs (`Date.now()`, `crypto`, timers). The runtime records each, so replay and the model checker
  control them.
- Only the highest-value invariant tests are kept: the ones that, broken, do real damage, in four kinds: auth and
  revocation, the deploy sandbox's isolation, backup and restore, and what crosses the wire. They're the ecosystem's
  own (`bun test`, `cargo test`, and `tooling/explore/` where a check needs every interleaving of messages), the suite
  stays under 30 s, and there is no unit-test pyramid. It runs in `tooling/release` before publishing, never on push.
  A new test says which invariant it guards, and its place is added to `.githooks/pre-commit` as a deliberate change.
- What our code relies on from outside it (an OS, a browser, Cloudflare, a bucket, the network, or another part of
  ours) is an environment assumption: a line in the `checks/assumptions` of the kept test that relies on it, with the
  link to the doc that makes it. With no doc, it's the environment's nondeterministic choice, and the code must be
  right without it. A retry or a sleep that hides one is a special case (above).
- A number (a timeout, an interval, a retry, a cap) lives in our code only when we own that decision. Where the
  platform, the protocol, the OS or a library decides it, use theirs and handle its error when it's hit.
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
- A change ships only its own part: an app, the edge, the server and each client are released alone, and a part whose
  inputs didn't change is left as it is, restarting nothing.
- Make each change the smallest that goes live on its own, and put it live before the next. Change an interface by
  expand and contract (add the new beside the old, move its callers, then remove the old), so no change needs
  everything released together. A change to what crosses the wire between parts follows `core/protocol.json`
  (`PROTOCOL` in `core/client/src/lib.rs`).
- One commit per change: `type(area): what changes, for whoever uses it`.
- A change that adds to `core/` says in its commit why an app or a hook couldn't do it.
- Never print a secret. Check a file that holds them by its names or hashes, never its values.
- Don't end your turn while something you started runs.
- What agents know of an app is in its channel on PTC's Agent Board, `apps/<name>`, if it has one: read it before you
  change the app (`ONE_SUBJECT=network ptc agent-board read --channel apps/<name>`). Post a decision or a finding about
  an app there, which makes its channel, as the skill `agent-board` says.
- Don't read the codebase from scratch. Start from the files your task names. For the rest, map it with the
  ecosystem's own tools: `git grep -nP '^\s*(pub(\(\w+\))? )?(async )?(fn|struct|enum|mod|trait) ' -- core/runtime/src`
  for core's modules and functions, and `cargo tree` for what depends on what.
- Stop what you start once you're done with it, since every thread shares these machines, and remove your worktree.
