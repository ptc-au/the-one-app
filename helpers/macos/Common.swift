// Shared source, compiled into each helper. Every helper is still its own binary with its own bundle id.
import Foundation

/// Runs this program again as its own "responsible process" and returns its exit status.
///
/// macOS ties a permission to the responsible process, which for a child is normally its parent. Without this, a
/// helper's permissions (Full Disk Access included) would belong to the One App. Terminal and Xcode use the same
/// call. It isn't in the public headers, so it's looked up at run time.
func startedAsItself() -> Int32 {
    typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    guard let found = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else {
        FileHandle.standardError.write(Data("This macOS has no responsibility_spawnattrs_setdisclaim, so the helper can't ask for permissions under its own name\n".utf8))
        return 1
    }
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    _ = unsafeBitCast(found, to: Disclaim.self)(&attributes, 1)
    setenv("ONE_HELPER_OWN", "1", 1)
    let path = Bundle.main.executablePath ?? CommandLine.arguments[0]
    let argv: [UnsafeMutablePointer<CChar>?] = [strdup(path), nil]
    var pid = pid_t()
    let started = posix_spawn(&pid, path, nil, &attributes, argv, environ)
    guard started == 0 else {
        FileHandle.standardError.write(Data("The helper couldn't start itself: \(String(cString: strerror(started)))\n".utf8))
        return 1
    }
    var status: Int32 = 0
    while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
    return (status & 0x7f) == 0 ? (status >> 8) & 0xff : 1
}

/// An error the caller can read and act on.
struct Refusal: Error, CustomStringConvertible {
    var description: String
    init(_ description: String) { self.description = description }
}

/// The name macOS shows in its prompts and in Privacy & Security.
let thisApp = Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "this helper"

/// A call's params. Numbers and strings are accepted for each other, because the CLI guesses types.
struct Input {
    let raw: [String: Any]
    init(_ raw: [String: Any]) { self.raw = raw }

    func has(_ key: String) -> Bool { raw[key] != nil && !(raw[key] is NSNull) }

    func string(_ key: String) -> String? {
        switch raw[key] {
        case let s as String: s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : s
        case let n as NSNumber: n.stringValue
        default: nil
        }
    }

    func text(_ key: String) throws -> String {
        guard let s = string(key) else { throw Refusal("give \(key)") }
        return s
    }

    func int(_ key: String, or fallback: Int) -> Int {
        (raw[key] as? NSNumber)?.intValue ?? string(key).flatMap { Int($0) } ?? fallback
    }

    func bool(_ key: String) -> Bool? { raw[key] as? Bool ?? string(key).map { $0 == "true" } }

    func strings(_ key: String) -> [String]? {
        guard let list = raw[key] as? [Any] else { return nil }
        return list.compactMap { $0 as? String }
    }

    func date(_ key: String) throws -> When? {
        guard let s = string(key) else { return nil }
        guard let when = When(s) else {
            throw Refusal("\(key) must be an ISO 8601 date (2026-11-01) or date-time (2026-11-01T09:00 or 2026-11-01T09:00:00+10:00)")
        }
        return when
    }
}

/// A time from the caller: a moment, or a whole day.
struct When {
    var date: Date
    var day: Bool

    /// ISO 8601: a date, or a date-time with or without its offset (no offset means this Mac's time zone).
    init?(_ s: String) {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        let s = s.replacingOccurrences(of: " ", with: "T")
        for (format, day) in [("yyyy-MM-dd'T'HH:mm:ss.SSSXXXXX", false), ("yyyy-MM-dd'T'HH:mm:ssXXXXX", false),
                              ("yyyy-MM-dd'T'HH:mmXXXXX", false), ("yyyy-MM-dd'T'HH:mm:ss", false),
                              ("yyyy-MM-dd'T'HH:mm", false), ("yyyy-MM-dd", true)] {
            f.dateFormat = format
            if let date = f.date(from: s) {
                (self.date, self.day) = (date, day)
                return
            }
        }
        return nil
    }
}

/// A moment in this Mac's time zone, as 2026-11-01T09:00:00+10:00.
func iso(_ date: Date) -> String {
    let f = ISO8601DateFormatter()
    f.timeZone = .current
    return f.string(from: date)
}

/// A day, as 2026-11-01.
func isoDay(_ date: Date) -> String {
    let f = ISO8601DateFormatter()
    f.timeZone = .current
    f.formatOptions = [.withFullDate]
    return f.string(from: date)
}

/// A JSON object without the fields that have nothing.
func object(_ fields: [String: Any?]) -> [String: Any] { fields.compactMapValues { $0 } }

extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}

/// The state of a macOS permission for this helper. `unknown` means nobody has been asked yet.
enum Access { case allowed, denied, unknown }

/// A macOS permission that is requested the first time a call needs it.
///
/// The call waits up to `patience` for an answer, so clicking Allow lets it finish. If nobody answers in time, the
/// error says macOS is still asking. If it was denied, the error says how to turn it on and links to the right
/// System Settings pane. `what` completes "may ...", and `allow` says what to do in that pane.
final class Permission: @unchecked Sendable {
    let what: String, pane: String, anchor: String, allow: String
    let access: () -> Access
    let request: (@escaping @Sendable () -> Void) -> Void
    /// Signalled when macOS answers. Set only while a request is open.
    private var answer: DispatchSemaphore?

    init(_ what: String, pane: String, anchor: String, allow: String, access: @escaping () -> Access,
         request: @escaping (@escaping @Sendable () -> Void) -> Void) {
        (self.what, self.pane, self.anchor, self.allow, self.access, self.request) = (what, pane, anchor, allow, access, request)
    }

    func need() throws {
        switch access() {
        case .allowed: answer = nil; return
        case .denied: answer = nil; throw denied
        case .unknown: break
        }
        if answer == nil {
            let answered = DispatchSemaphore(value: 0)
            answer = answered
            request { answered.signal() }
        }
        guard answer!.wait(timeout: .now() + patience) == .success else {
            throw Refusal("macOS is asking on the Mac's screen whether \(thisApp) may \(what). Click Allow there, then ask again.")
        }
        answer = nil
        switch access() {
        case .allowed: return
        case .denied: throw denied
        case .unknown:
            throw Refusal("macOS said no without asking whether \(thisApp) may \(what), so there's nothing to allow on the Mac: " +
                          "this build of \(thisApp) can't be given it. The Mac's log says why: " +
                          "log show --last 5m --predicate 'subsystem == \"com.apple.TCC\"'")
        }
    }

    var denied: Refusal {
        Refusal("macOS doesn't let \(thisApp) \(what): it's turned off on the Mac. To allow it, open System Settings → " +
                "Privacy & Security → \(pane) on the Mac (\(settings(anchor))) and \(allow).")
    }
}

/// Seconds a call waits for someone to answer the macOS prompt. Core gives up on a device after 30, and calls to one
/// helper wait for each other, so this is short enough that the caller hears about the prompt and not of a silent Mac.
let patience: TimeInterval = 4

/// A link to one pane of Privacy & Security in System Settings.
func settings(_ anchor: String) -> String { "x-apple.systempreferences:com.apple.preference.security?\(anchor)" }

typealias Method = (Input) throws -> Any

/// Serves newline-delimited JSON-RPC 2.0 on stdin and stdout until stdin closes. Calls run one at a time.
func serve(_ methods: [String: Method]) {
    if ProcessInfo.processInfo.environment["ONE_HELPER_OWN"] == nil { exit(startedAsItself()) }

    func send(_ id: Any, _ body: [String: Any]) {
        let message = body.merging(["jsonrpc": "2.0", "id": id]) { $1 }
        guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
        FileHandle.standardOutput.write(data + Data("\n".utf8))
    }
    func fail(_ id: Any, _ code: Int, _ message: String) { send(id, ["error": ["code": code, "message": message]]) }

    Thread.detachNewThread {
        while let line = readLine() {
            if line.isEmpty { continue }
            guard let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else {
                fail(NSNull(), -32700, "that line isn't a JSON object")
                continue
            }
            // A message without an id is a notification, and gets no answer.
            guard let id = message["id"] else { continue }
            guard let name = message["method"] as? String, let method = methods[name] else {
                fail(id, -32601, "\(thisApp) has no method \(message["method"] ?? ""); it has \(methods.keys.sorted().joined(separator: ", "))")
                continue
            }
            autoreleasepool {
                do {
                    send(id, ["result": try method(Input(message["params"] as? [String: Any] ?? [:]))])
                } catch {
                    fail(id, -32000, error is Refusal ? "\(error)" : error.localizedDescription)
                }
            }
        }
        exit(0)
    }
    dispatchMain()
}
