// Apple Contacts helper. Uses the Contacts framework only, so macOS grants it Contacts and nothing else.
import Contacts
import Foundation

let access = Permission(
    "use your contacts", pane: "Contacts", anchor: "Privacy_Contacts", allow: "turn on \(thisApp)",
    access: {
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized, .limited: .allowed
        case .notDetermined: .unknown
        default: .denied
        }
    },
    request: { answered in
        let store = CNContactStore()
        store.requestAccess(for: .contacts) { _, _ in withExtendedLifetime(store) { answered() } }
    })

serve([
    "search": { input in
        let store = try openStore()
        let q = try input.text("query")
        var predicates = [CNContact.predicateForContacts(matchingName: q)]
        if q.contains("@") { predicates.append(CNContact.predicateForContacts(matchingEmailAddress: q)) }
        if q.filter(\.isNumber).count >= 6 { predicates.append(CNContact.predicateForContacts(matching: CNPhoneNumber(stringValue: q))) }
        var found: [String: CNContact] = [:]
        for p in predicates {
            for c in try store.unifiedContacts(matching: p, keysToFetch: keys) { found[c.identifier] = c }
        }
        return found.values.sorted { name($0) < name($1) }.prefix(input.int("limit", or: 25)).map(json)
    },
    "get": { input in
        let store = try openStore()
        let id = try input.text("id")
        do {
            return json(try store.unifiedContact(withIdentifier: id, keysToFetch: keys))
        } catch let error as CNError where error.code == .recordDoesNotExist {
            throw Refusal("no contact with id \(id); `search` finds them")
        }
    },
    "create": { input in
        let store = try openStore()
        let c = CNMutableContact()
        c.givenName = input.string("given_name") ?? ""
        c.familyName = input.string("family_name") ?? ""
        c.organizationName = input.string("organization") ?? ""
        c.jobTitle = input.string("job") ?? ""
        guard !name(c).isEmpty else { throw Refusal("give given_name, family_name or organization") }
        c.phoneNumbers = (input.strings("phones") ?? []).map { CNLabeledValue(label: CNLabelPhoneNumberMobile, value: CNPhoneNumber(stringValue: $0)) }
        c.emailAddresses = (input.strings("emails") ?? []).map { CNLabeledValue(label: CNLabelHome, value: $0 as NSString) }
        let request = CNSaveRequest()
        request.add(c, toContainerWithIdentifier: nil)
        try store.execute(request)
        return json(try store.unifiedContact(withIdentifier: c.identifier, keysToFetch: keys))
    },
])

func openStore() throws -> CNContactStore {
    try access.need()
    return CNContactStore()
}

var keys: [CNKeyDescriptor] {
    [
        CNContactIdentifierKey, CNContactGivenNameKey, CNContactFamilyNameKey, CNContactNicknameKey,
        CNContactOrganizationNameKey, CNContactJobTitleKey, CNContactPhoneNumbersKey, CNContactEmailAddressesKey,
        CNContactPostalAddressesKey, CNContactBirthdayKey, CNContactUrlAddressesKey,
    ] as [CNKeyDescriptor]
}

/// The person's name, or the organization's when there is none.
func name(_ c: CNContact) -> String {
    let name = [c.givenName, c.familyName].filter { !$0.isEmpty }.joined(separator: " ")
    return name.isEmpty ? c.organizationName : name
}

func json(_ c: CNContact) -> [String: Any] {
    func label(_ l: String?) -> String { l.map { CNLabeledValue<NSString>.localizedString(forLabel: $0) } ?? "" }
    let birthday = c.birthday.map { b in
        [b.year, b.month, b.day].compactMap { $0 }.filter { $0 != NSDateComponentUndefined }.map { String(format: "%02d", $0) }.joined(separator: "-")
    }
    return object([
        "id": c.identifier, "name": name(c), "nickname": c.nickname.nonEmpty,
        "organization": c.organizationName.nonEmpty, "job": c.jobTitle.nonEmpty,
        "phones": c.phoneNumbers.isEmpty ? nil : c.phoneNumbers.map { ["label": label($0.label), "number": $0.value.stringValue] },
        "emails": c.emailAddresses.isEmpty ? nil : c.emailAddresses.map { ["label": label($0.label), "address": $0.value as String] },
        "addresses": c.postalAddresses.isEmpty ? nil : c.postalAddresses.map {
            ["label": label($0.label), "address": CNPostalAddressFormatter.string(from: $0.value, style: .mailingAddress)]
        },
        "birthday": birthday, "urls": c.urlAddresses.isEmpty ? nil : c.urlAddresses.map { $0.value as String },
    ])
}
