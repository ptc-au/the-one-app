// Database: the database an app keeps its data in. The runtime makes it itself (`core/runtime/src/database`): each app
// that requires it gets a SQLite database per owner, its leases kept in the bucket, so this app starts nothing. It is
// here so the network lists it as an app, with its skill, as the apps that require it name it.
import { defineApp } from "one";

export const app = defineApp({
  name: "database",
  title: "Database",
  subtitle: "Where apps keep their data",
  about: "Gives every app here a database of its own, so what it keeps for you is yours, and what it keeps for a group is the group's.",
  category: "Admin",
  icon: "icon.svg",
  own: "network",
});
