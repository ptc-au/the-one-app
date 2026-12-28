#import <Foundation/Foundation.h>

/// This phone's own keys on one server, which make it a device there. It signs what the phone asks for, and opens what is sealed
/// to it. No server gets another's, and the secret halves never leave the Keychain of this phone, also not in a backup.
@interface DeviceKeys : NSObject
/// Makes them the first time. Nil when the Keychain can't be read, such as before the phone was first unlocked.
+ (instancetype)keysFor:(NSString *)server;
/// Whoever signs in there next gets new ones.
+ (void)forget:(NSString *)server;

/// Ed25519 and ML-DSA-65 together, as 3968 hex digits.
@property(nonatomic, readonly) NSString *publicSignKeyHex;
/// X-Wing, as 2432 hex digits.
@property(nonatomic, readonly) NSString *publicBoxKeyHex;
/// What to compare on two screens, as the server and `one device` write it: "7f3a 91c2 ..", eight groups.
@property(nonatomic, readonly) NSString *fingerprint;
/// What the server calls this phone, or "" until it enrolled. Setting it saves it.
@property(nonatomic, copy) NSString *deviceID;

/// The 3373 bytes of a hybrid signature, or nil.
- (NSData *)signMessage:(NSData *)message;
/// What is in a box that was sealed to this phone, or nil when it's for someone else or was changed. The box doesn't say what it
/// is for: `openSecret` checks that.
- (NSData *)openVaultSealedHex:(NSString *)hex;
/// The secret in a `SealedSecret` of `core/vault`, or nil. Also nil when it was sealed for another place than the record says.
- (NSString *)openSecret:(NSDictionary *)record;

/// Says in the headers of a request that this phone sent it. Call it last: it signs the method, path and body. Does nothing until
/// the phone enrolled.
///
/// `X-One-Signature` is the base64 of the signature, since hex wouldn't leave enough of the 8 KB that a server takes as headers.
/// `X-One-Timestamp` is in milliseconds since 1970. What is signed is these lines, with "\n" between them:
///
///     one-request:v1
///     <X-One-Device-Id>
///     <X-One-Timestamp>
///     <method, such as POST>
///     <path and query, as sent>
///     <BLAKE2b-256 of the body, as hex>
- (void)signRequest:(NSMutableURLRequest *)request;
@end
