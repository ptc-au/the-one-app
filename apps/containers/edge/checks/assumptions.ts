// What the `cloudflare` machine relies on from outside its own code, each with the doc that states it. Anything not here
// is the environment's nondeterministic choice, and the code has to be right without it.

export const assumptions = [
  {
    id: "container-inactivity",
    says: "A Container whose Durable Object has had no request for its inactivity timeout (`setInactivityTimeout`) is stopped, its files gone; without a timeout it is stopped shortly after the object is inactive. A timeout set is lost when the object restarts, so it is set again at each ask.",
    doc: "https://developers.cloudflare.com/containers/api/durable-object-container/#setinactivitytimeout",
    rulesOut: "a sandbox running for good after its last ask, or stopped between two asks a minute apart",
  },
  {
    id: "container-exec",
    says: "`exec()` runs a program in an already running container and rejects where none runs; its `output()` and `exitCode` settle once it ends, a nonzero code as a result, never a rejection.",
    doc: "https://developers.cloudflare.com/containers/api/durable-object-container/#exec",
    rulesOut: "a command's exit code arriving as an error",
  },
  {
    id: "sandbox-files",
    says: "`Files` reads and writes a file of the running container through `/usr/local/bin/sandbox-shim` of its image, and reports a Linux failure (`ENOENT`) as a `SandboxFileError`.",
    doc: "https://developers.cloudflare.com/sandbox/reference/",
    rulesOut: "a file read of a missing path succeeding, or failing with anything but `SandboxFileError`",
  },
];
