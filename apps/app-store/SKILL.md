---
name: app-store
description: Read before showing a person which apps there are, or answering what's in the network's marketplace.
metadata:
  title: "App Store"
  subtitle: "Find apps and add them to a Home Screen"
  about: "Every app in your network, by what it's for: open one, or add it to your Home Screen, a group's or everyone's."
  category: Utilities
---

The App Store is where a person finds apps, as VS Code's Extensions view is. `marketplace` lists every app they see, in
two sections: "In <network>", the apps of repos in the network that they may see, and "Added by <network>", apps an
owner added from a git URL outside it (`added`). Each is by its artifact (`app`), so two apps with a name each have a
page; a fork of one (`fork_of`) has its own, linked from its original's. An app runs for whoever can see it: the
network's for everyone, and one from someone's repo for whoever may see the repo. Its page opens it, or adds it to a
Home Screen the person may arrange (`home-screen_add`). Deploying, updating and trusting are One Core's own tools
(`deploy`, `apps`, `apps_update`, `apps_trust`), which an agent calls itself. A deleted app is restored, with what it
kept, in Recently Deleted (`soft-delete restore`), as everything deleted is.

An app from outside the network is a stranger's code: the skill adding-apps says how to check it for the person and
deploy it (`one deploy <git url>`), which the app leaves to their AI.
