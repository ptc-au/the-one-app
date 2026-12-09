---
name: home-screen
description: Read before putting an app or a widget on a Home Screen page, arranging one, answering what's on someone's, or giving an app's entrypoint a category or the user it's about.
metadata:
  title: "Home Screen"
  subtitle: "Your pages of apps"
  about: "Your Home Screen, everyone's and your groups': pages of apps and widgets, arranged your way, and an App Library of the apps you've added, by category."
  category: Utilities
---

Home Screen is the network's launcher: the app every client opens first, which draws the rest. It keeps how each
owner's pages are arranged: `pages` gives an owner's Home Screen, `arrange` changes its pages, and `add` and `remove`
put an app on them or take it off. A person edits their pages as on a phone: touch and hold, or right-click, then Edit
Home Screen. Apps come from the App Store, whose `app-store_marketplace` lists what could be, into an App Library
(`library_add`), and from there onto pages.

Its words:

- **Home Screen**: every owner's pages, then the App Library, one for everyone you can reach.
  An owner is a user, a group, or the network, which a person reads as Everyone. A user sees their pages, everyone's
  and their groups', and moves between them with the owner switcher.
- **Page**: a fixed grid of apps and widgets, four across and six down, which never scrolls: what doesn't fit goes on
  the next. It holds only what was put there. A page can be hidden, kept but not shown, and a page with nothing on it
  goes. An owner's pages are one layout, so arranging everyone's or a group's arranges it for everyone who sees it.
  The user themselves arranges theirs, and a group's or the network's `owner`s theirs (`arranges`).
  An entry names an app by its name, which the app keeps when it moves to another owner: an app moved to a group keeps
  its place on people's pages, and its widget's, under the id it has now. One that names an app that's gone is left off,
  and doesn't ask for it. A group's own app's widget is drawn for the group, on anyone's page.
- **App Library**: an owner's apps, by category, as an iPhone's: what's deployed for them, and what was added for them
  from the App Store (`library_add`, `added`), at once, with nothing built, which Remove App takes out again
  (`library_remove`). A user's, the one a person sees, shows theirs, their groups' and everyone's; asked for a group
  (`pages`), its own and everyone's; for everyone, only everyone's. A colleague's app, from a repo you may see, is in
  the App Store, not your App Library, until you add it. Each app is there once, as the narrowest app's, and a group's
  own opens for the group. An app deployed or added lands there, not on a page. An app goes on an owner's pages only
  where it runs for them (`pages`' `apps`).
- A background app, with no entrypoint, is only in the App Library, under Background Apps, and opens its section in
  Settings (its own page there, or a section of its sidebar); one with no section isn't listed on a computer's or a
  phone's screens, which ask Settings for them (`settings_sections`). `add` refuses it and `arrange` skips it, each
  saying why.
- Deploying an app puts its code on a server, so for the network only its owners and those they let (`deployer`,
  see `permissions`) do it, and for a group, its owners. Whoever can't asks one of them themselves.

## Entrypoints

A screen is an app entrypoint where it says so, `export const entrypoint = true`; an app with no such screen is a
background app, whatever its other screens (Vault's accounts, a connector's sign-in page).

## Categories

An App Library groups apps by the categories the App Store does, an app's `metadata.category` (the skill
building-apps), in that order. An entrypoint that's for something else than its app says one of them as its own
`category`. Admin, what other apps stand on, shows only to the network's owners.
`launcher` is this one's.

## Who an app is for

Where an app sits decides only who sees it. An app opens for whoever opens it, wherever its icon is, as a phone's does
on a shared Home Screen: Claims on everyone's page opens with your own claims. The one exception is a group's own
app, which runs for the group, so it opens for the group (`pages` gives it its `subject`). An app that shows a
group's or the network's data gets there by its own screens and permissions, not by which page its icon is on.
