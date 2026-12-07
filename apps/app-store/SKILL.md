---
name: app-store
description: Read before showing a person which apps there are, or answering what's in the network's marketplace.
metadata:
  title: "App Store"
  subtitle: "Find apps and add them to a Home Screen"
  about: "Every app in your network, by what it's for: open one, or add it to your Home Screen, a group's or everyone's."
  category: Utilities
---

The App Store is where a person gets apps, as an iPhone's is. `marketplace` lists every app in it for them, in two
sections: "In <network>", the apps that run for them, the network's and those of repos in it they may see, and "Added
from outside <network>", apps a network owner added from a git URL outside it (`store`). Each is by its artifact (`app`), so two
apps with a name each have a page; a fork of one (`fork_of`) has its own, linked from its original's. Its page adds it
to an App Library at once, theirs, a group's they own or everyone's (`library_add`), then to a Home Screen
(`home-screen_add`), and opens it. Deploying, updating and trusting are One Core's own tools (`deploy`, `apps`,
`apps_update`), which an agent calls itself. A deleted app is restored, with what it kept, in Recently Deleted
(`soft-delete restore`), as everything deleted is.

Add App takes a git URL, such as a GitHub repo's: only network owners can add an app from outside the network, which
the network builds once, in its build sandbox, which is for whoever has no machine to build on (`deploy`'s `store`), and puts in their App Library. It runs in a sandbox with normal app
permissions, and only for whoever adds it to an App Library: it keeps each person's own data apart and reaches only
its own data, blobs, and the tools its caller can reach.
