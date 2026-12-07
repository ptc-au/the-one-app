import CryptoKit
import Foundation
import UserNotifications

/// The app's notification extension. What APNs carries is the notification encrypted to this iPhone (`n`), with a
/// fixed line for Apple to see; this opens it before it shows, with the key the app keeps in the keychain group it
/// shares with this extension (`core/client/src/key.rs`). It's `core/encryption/src/cipher.rs` (`open_notification`), as CryptoKit does it:
///
/// - The notification key is HKDF-SHA256 of the device's key (its 32 bytes), for
///   `one/notifications/1/key`, and is an Ed25519 key as the device's is.
/// - What's sealed to it is HPKE (RFC 9180) in base mode, for `one/notifications/1/notification` and the key's public
///   half in hex, on a line of its own. From iOS 26, which has CryptoKit's X-Wing, the app registers the key's X-Wing
///   key, whose private key is HKDF-SHA256 of the key's 32 bytes for `one/encryption/2/x-wing`, and what's sealed to
///   that is X-Wing, HKDF-SHA256 and AES-256-GCM, starting with that suite's IDs (`xWing`) and then the encapsulated
///   key. Before, and to an iPhone that registered none, it's X25519, HKDF-SHA256 and ChaCha20-Poly1305, to the key's
///   X25519 form, whose first 32 bytes are the encapsulated key.
///
/// One that doesn't open shows the fixed line, as an iPhone too old for HPKE does.
final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent,
              let sealed = (request.content.userInfo["n"] as? String).flatMap({ Data(base64Encoded: $0) }),
              let said = try? Self.open(sealed)
        else { return contentHandler(request.content) }
        content.title = said["title"] as? String ?? ""
        content.body = said["text"] as? String ?? ""
        content.userInfo["app"] = said["app"]
        contentHandler(content)
    }

    /// The notification `sealed` holds, opened with this iPhone's key: its `title`, `text` and `app`.
    static func open(_ sealed: Data) throws -> [String: Any] {
        guard #available(iOS 17, *) else { throw Unopened() }
        var found: CFTypeRef?
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword, kSecAttrService: "app.theone.client.key", kSecAttrAccount: "key",
            kSecUseDataProtectionKeychain: true, kSecReturnData: true,
        ]
        guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess, let device = found as? Data else { throw Unopened() }
        guard device.count == 32, sealed.count > 32 else { throw Unopened() }
        let seed = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: device), info: Data("one/notifications/1/key".utf8), outputByteCount: 32)
            .withUnsafeBytes { Data($0) }
        let named = try Curve25519.Signing.PrivateKey(rawRepresentation: seed).publicKey.rawRepresentation.map { String(format: "%02x", $0) }.joined()
        let info = Data("one/notifications/1/notification\n\(named)".utf8)
        let opened: Data
        if #available(iOS 26, *), sealed.starts(with: xWing), sealed.count > xWing.count + 1120 {
            let own = try XWingMLKEM768X25519.PrivateKey(seedRepresentation: HKDF<SHA256>.deriveKey(
                inputKeyMaterial: SymmetricKey(data: seed), info: Data("one/encryption/2/x-wing".utf8), outputByteCount: 32
            ).withUnsafeBytes { Data($0) }, publicKey: nil)
            let body = sealed.dropFirst(xWing.count)
            var recipient = try HPKE.Recipient(privateKey: own, ciphersuite: .XWingMLKEM768X25519_SHA256_AES_GCM_256, info: info, encapsulatedKey: body.prefix(1120))
            opened = try recipient.open(body.dropFirst(1120), authenticating: Data())
        } else {
            let own = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(SHA512.hash(data: seed)).prefix(32))
            var recipient = try HPKE.Recipient(privateKey: own, ciphersuite: .Curve25519_SHA256_ChachaPoly, info: info, encapsulatedKey: sealed.prefix(32))
            opened = try recipient.open(sealed.dropFirst(32), authenticating: Data())
        }
        guard let said = try JSONSerialization.jsonObject(with: opened) as? [String: Any] else { throw Unopened() }
        return said
    }

    /// What's sealed with X-Wing starts with: its HPKE suite's IDs (X-Wing, HKDF-SHA256, AES-256-GCM).
    static let xWing: [UInt8] = [0x64, 0x7a, 0x00, 0x01, 0x00, 0x02]

    struct Unopened: Error {}
}
