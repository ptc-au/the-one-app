// Computer Use for the One App: the app macOS knows Computer Use by on a Mac. macOS asks for Screen Recording and
// Accessibility, and keeps what its person allows, in the name of the program it holds responsible for a process. The
// One App starts each program of Computer Use's through this app (Cua Driver's MCP server, the screen's stream), so
// it's this app that's allowed, with its own name and icon, and not the One App, which every app it runs would then
// have the use of. It's signed by a developer, so macOS keeps what's allowed through every build of it.
//
//     helper <program> [<argument>...]   runs the program as this app's child, with this app's input and output,
//                                        until it ends, and ends as it did
import Foundation

let program = Array(CommandLine.arguments.dropFirst())
guard !program.isEmpty else {
    FileHandle.standardError.write(Data("usage: helper <program> [<argument>...]\n".utf8))
    exit(64)
}

/// Runs `argv` with `attributes`, its input and output this one's, and gives its exit status once it ends.
func run(_ argv: [String], _ attributes: UnsafePointer<posix_spawnattr_t?>?) -> Int32 {
    var pid = pid_t()
    let started = posix_spawn(&pid, argv[0], nil, attributes, argv.map { strdup($0) } + [nil], environ)
    guard started == 0 else {
        FileHandle.standardError.write(Data("couldn't start \(argv[0]): \(String(cString: strerror(started)))\n".utf8))
        return 1
    }
    var status: Int32 = 0
    while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
    return (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
}

// Started by the One App, macOS holds the One App responsible for this app, so it first starts itself again, holding
// itself responsible, as Terminal and Xcode do with `responsibility_spawnattrs_setdisclaim`, which isn't in macOS's
// headers and so is looked up. That one runs the program.
if getenv("ONE_HELPER_OWN") == nil {
    typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    guard let found = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else {
        FileHandle.standardError.write(Data("This macOS has no responsibility_spawnattrs_setdisclaim, so Computer Use can't ask for permissions under its own name\n".utf8))
        exit(1)
    }
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    _ = unsafeBitCast(found, to: Disclaim.self)(&attributes, 1)
    setenv("ONE_HELPER_OWN", "1", 1)
    exit(run([Bundle.main.executablePath ?? CommandLine.arguments[0]] + program, &attributes))
}
exit(run(program, nil))
