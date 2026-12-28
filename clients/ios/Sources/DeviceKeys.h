#import <Foundation/Foundation.h>

/// This phone's own keys on one server, which make it a device there. It signs what the phone asks for.
/// No server gets another's, and the secret halves never leave the Keychain of this phone, also not in a backup.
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
/// What the server last said of it since the app started: "pending" until the network's owner approves it, then "active". "" before that.
@property(nonatomic, copy) NSString *status;

/// The 3373 bytes of a hybrid signature, or nil.
- (NSData *)signMessage:(NSData *)message;

/// Says in the headers of a request that this phone sent it. Call it last: it signs the method, path and body. Does nothing until the
/// server says that the phone is `active`: it takes a request without a signature, but turns down one from a phone that still waits.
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
