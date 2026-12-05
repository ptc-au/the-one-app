---
name: database
description: Read before writing an app that keeps data or has scheduled jobs, which it keeps in a database with this app.
metadata:
  title: "Database"
  subtitle: "Where apps keep their data"
  about: "Gives every app here a database of its own, so what it keeps for you is yours, and what it keeps for a group is the group's."
  category: Admin
---

An app keeps its data in a database of its own, `env.DB`: SQLite, one for each user and each group it runs for. The
runtime makes it (`core/runtime/src/database`), and the skill `building-apps` says how an app uses it. This app is here
so the network lists it, with this skill.

Its words:

- **Lease**: the record of which server writes a database for now. One server holds it at a time, kept in the bucket.
