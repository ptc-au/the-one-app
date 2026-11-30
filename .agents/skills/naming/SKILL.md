---
name: naming
description: Use whenever you name anything, before you write the name down - a function, module, file, folder, flag, table, column, tool, event, concept, a word in a report or a commit. Finds the standard name the thing's own field already uses, so nobody has to learn ours.
---

## Jakob's Law

Jakob's Law, from Jakob Nielsen's usability work, says people spend most of their time on *other* sites, so they expect
yours to work like those. The same holds for code: developers and agents spend most of their time in other codebases,
papers and docs. Every name here is read by someone who already knows the standard one. AGENTS.md puts this rule first.

## What a made-up name costs

- **It can't be searched.** "invariant" finds Lamport, TLA+, every textbook and every answer about it. "rule" finds
  nothing useful. The reader, or the agent, starts from zero.
- **It hides what's known.** A standard name carries its whole literature: known pitfalls, known fixes, prior art. On
  30 Nov the model checks called their properties "rules", the environment "the opponent" and fences "gen", so nobody
  reached for what papers say about invariants, liveness, environment assumptions or fencing tokens.
- **It costs every reader, again and again.** Each new agent or person has to learn our word, map it to theirs, and
  carry both. Then the two drift apart.
- **It costs a rename later.** That's a change that reaches every file, skill and stored column, plus a migration for
  anything saved. Renaming 17 model-checking words (30 Nov) is a whole job.

## Find the standard name first

1. **Ask what the thing is, not what it does here.** Find its general kind: "a number that rises on each new owner, so
   writes from an old one are refused" is a *fencing token* or *epoch*.
2. **Look it up where its field writes about it:**
   - the docs of the language, framework or library you're in (Elixir's, Phoenix's, Rust's, Cloudflare's, MCP's);
   - the protocol or spec (an RFC, OAuth, WebRTC);
   - the field's literature (TLA+ and the model-checking papers, Kleppmann for distributed systems, Fowler for testing).

   Use the word they use, in the form the ecosystem gives an identifier.
3. **Check it reads right as a search.** A newcomer typing the name into a search engine should land on the concept.
4. **Use the narrowest standard word that fits.** "lease" beats "claim"; "outbox" beats "send queue"; "idempotent" beats
   "safe to repeat".
5. **Only if nothing standard exists** is it ours. Then it goes in `GLOSSARY.md`, or in its app's `SKILL.md`, with what
   it means, in the same change that adds it.

## Watch for these

- **An everyday verb or noun picked to sound friendly** ("keep", "tell", "promise", "stand-in"). In an identifier, use
  the technical word. Plain English is for sentences.
- **A name that describes this one use** ("the owner number", "the order that broke it") when the thing has a general
  name ("epoch", "counterexample").
- **Our word drifting into a report or commit**, then into code. Use the standard word from the first draft; reports
  teach the next agent its words.

Already wrong somewhere? Rename it everywhere in one change, as AGENTS.md says: no aliases, and a migration for
anything stored.
