// Apple Reminders helper. Uses EventKit for reminders only, so macOS grants it Reminders and nothing else.
//
// Every method takes an optional `only`: the lists this caller may use. Anything outside it looks like it doesn't
// exist. The `apple-reminders` Thing sets it from its config, so a Thing can share one list and no others.
import EventKit
import Foundation

let access = Permission(
    "use your reminders", pane: "Reminders", anchor: "Privacy_Reminders", allow: "turn on \(thisApp)",
    access: {
        switch EKEventStore.authorizationStatus(for: .reminder) {
        case .fullAccess: .allowed
        case .notDetermined: .unknown
        default: .denied
        }
    },
    request: { answered in
        let store = EKEventStore()
        store.requestFullAccessToReminders { _, _ in withExtendedLifetime(store) { answered() } }
    })

serve([
    "lists": { input in
        let store = try openStore()
        let preferred = store.defaultCalendarForNewReminders()?.calendarIdentifier
        return try allowed(store, input).map { c in
            object(["name": c.title, "id": c.calendarIdentifier, "account": c.source?.title,
                    "default": c.calendarIdentifier == preferred ? true : nil])
        }
    },
    "list": { input in
        let store = try openStore()
        let lists = try input.string("list").map { [try list($0, in: allowed(store, input))] } ?? allowed(store, input)
        // EventKit reads an empty array as "every list".
        if lists.isEmpty { return [Any]() }
        let until = try input.date("until").map { $0.day ? Calendar.current.date(byAdding: .day, value: 1, to: $0.date)! : $0.date }
        let completed = input.bool("completed") ?? false
        var found = fetch(store, completed ? store.predicateForReminders(in: lists)
            : store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: until, calendars: lists))
        if completed, let until { found = found.filter { due($0).map { $0 < until } ?? false } }
        if let q = input.string("query") {
            found = found.filter { ($0.title ?? "").localizedCaseInsensitiveContains(q) || ($0.notes ?? "").localizedCaseInsensitiveContains(q) }
        }
        found.sort { (due($0) ?? .distantFuture, $0.title ?? "") < (due($1) ?? .distantFuture, $1.title ?? "") }
        return found.prefix(input.int("limit", or: 100)).map(json)
    },
    "create": { input in
        let store = try openStore()
        let lists = try allowed(store, input)
        let r = EKReminder(eventStore: store)
        r.title = try input.text("title")
        r.calendar = try input.string("list").map { try list($0, in: lists) } ?? defaultList(store, lists)
        r.notes = input.string("notes")
        try edit(r, input)
        try store.save(r, commit: true)
        return json(r)
    },
    "complete": { input in
        let store = try openStore()
        let r = try reminder(store, input)
        r.isCompleted = input.bool("completed") ?? true
        try store.save(r, commit: true)
        return json(r)
    },
    "update": { input in
        let store = try openStore()
        let r = try reminder(store, input)
        if let title = input.string("title") { r.title = title }
        if let name = input.string("list") { r.calendar = try list(name, in: allowed(store, input)) }
        if input.has("notes") { r.notes = input.string("notes") }
        try edit(r, input)
        try store.save(r, commit: true)
        return json(r)
    },
    "delete": { input in
        let store = try openStore()
        let r = try reminder(store, input)
        let title = r.title ?? ""
        try store.remove(r, commit: true)
        return ["deleted": title]
    },
])

func openStore() throws -> EKEventStore {
    try access.need()
    return EKEventStore()
}

/// The lists this caller may use: all of them, or those named in `only`.
func allowed(_ store: EKEventStore, _ input: Input) throws -> [EKCalendar] {
    let all = store.calendars(for: .reminder)
    guard input.has("only") else { return all }
    guard let only = input.strings("only") else { throw Refusal("only must be an array of list names") }
    return try only.map { try list($0, in: all) }
}

/// Finds a list by id, by name, or by "Account / Name" when two accounts have a list of the same name.
func list(_ name: String, in lists: [EKCalendar]) throws -> EKCalendar {
    if let c = lists.first(where: { $0.calendarIdentifier == name }) { return c }
    let found = lists.filter {
        [$0.title, "\($0.source?.title ?? "") / \($0.title)"].contains { $0.localizedCaseInsensitiveCompare(name) == .orderedSame }
    }
    if found.count == 1 { return found[0] }
    let names = lists.map { "\($0.source?.title ?? "") / \($0.title)" }.joined(separator: ", ")
    throw Refusal(found.isEmpty ? "no list called \(name); there are \(names)" : "several lists are called \(name); use one of \(names)")
}

func defaultList(_ store: EKEventStore, _ lists: [EKCalendar]) throws -> EKCalendar {
    let preferred = store.defaultCalendarForNewReminders()?.calendarIdentifier
    if let c = lists.first(where: { $0.calendarIdentifier == preferred }) ?? (lists.count == 1 ? lists[0] : nil) { return c }
    throw Refusal("say which list")
}

func reminder(_ store: EKEventStore, _ input: Input) throws -> EKReminder {
    let id = try input.text("id")
    guard let r = store.calendarItem(withIdentifier: id) as? EKReminder,
          try allowed(store, input).contains(where: { $0.calendarIdentifier == r.calendar?.calendarIdentifier }) else {
        throw Refusal("no reminder with id \(id); `list` lists them")
    }
    return r
}

func fetch(_ store: EKEventStore, _ predicate: NSPredicate) -> [EKReminder] {
    nonisolated(unsafe) var found: [EKReminder] = []
    let done = DispatchSemaphore(value: 0)
    store.fetchReminders(matching: predicate) { reminders in
        found = reminders ?? []
        done.signal()
    }
    done.wait()
    return found
}

/// Sets the due date and priority a call gives. A due time also alerts then, as it does when set in Reminders.
func edit(_ r: EKReminder, _ input: Input) throws {
    if let p = input.string("priority") {
        guard let value = ["none": 0, "high": 1, "medium": 5, "low": 9][p.lowercased()] else { throw Refusal("priority is high, medium, low or none") }
        r.priority = value
    }
    guard input.has("due") else { return }
    r.alarms?.forEach(r.removeAlarm)
    if ["none", "null", ""].contains(input.string("due")?.lowercased() ?? "") {
        r.dueDateComponents = nil
        return
    }
    guard let when = try input.date("due") else { return }
    r.dueDateComponents = Calendar.current.dateComponents(when.day ? [.year, .month, .day] : [.year, .month, .day, .hour, .minute], from: when.date)
    if !when.day { r.addAlarm(EKAlarm(absoluteDate: when.date)) }
}

func due(_ r: EKReminder) -> Date? { r.dueDateComponents.flatMap { Calendar.current.date(from: $0) } }

func json(_ r: EKReminder) -> [String: Any] {
    let timed = r.dueDateComponents?.hour != nil
    let priority: String? = switch r.priority { case 1...4: "high"; case 5: "medium"; case 6...9: "low"; default: nil }
    return object([
        "id": r.calendarItemIdentifier, "title": r.title ?? "", "list": r.calendar?.title,
        "due": due(r).map { timed ? iso($0) : isoDay($0) }, "priority": priority, "notes": r.notes?.nonEmpty,
        "completed": r.isCompleted ? iso(r.completionDate ?? .now) : nil,
    ])
}
