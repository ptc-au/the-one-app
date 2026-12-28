#import "DeviceKeys.h"
#import "OnePQ.h"
#import <Security/Security.h>
#import <ctype.h>

/// How the Keychain has them: both signing keys, both box keys, and then the device id as text.
enum {
    kSignSecret = ONE_PQ_SIGN_PUBLIC_LEN,
    kBoxPublic = kSignSecret + ONE_PQ_SIGN_SECRET_LEN,
    kBoxSecret = kBoxPublic + ONE_PQ_BOX_PUBLIC_LEN,
    kKeysLength = kBoxSecret + ONE_PQ_BOX_SECRET_LEN,
};

static NSMutableDictionary *entry(NSString *server) {
    return [@{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: @"dev.drevan.one.v2.device-keys",
        (__bridge id)kSecAttrAccount: server,
    } mutableCopy];
}

static NSString *hexOf(const uint8_t *bytes, size_t length) {
    NSMutableString *hex = [NSMutableString stringWithCapacity:length * 2];
    for (size_t i = 0; i < length; i++) [hex appendFormat:@"%02x", bytes[i]];
    return hex;
}

/// Nil when it isn't hex.
static NSMutableData *bytesOf(NSString *hex) {
    NSData *text = [hex dataUsingEncoding:NSASCIIStringEncoding];
    if (!text || text.length % 2) return nil;
    NSMutableData *out = [NSMutableData dataWithLength:text.length / 2];
    const char *from = text.bytes;
    uint8_t *to = out.mutableBytes;
    for (NSUInteger i = 0; i < text.length; i++) {
        if (!isxdigit(from[i])) return nil;
        to[i / 2] = (uint8_t)(to[i / 2] << 4 | digittoint(from[i]));
    }
    return out;
}

static NSString *hashOf(NSData *data) {
    uint8_t hash[ONE_PQ_HASH_LEN];
    one_pq_blake2b256(data.bytes, data.length, hash);
    return hexOf(hash, sizeof hash);
}

@implementation DeviceKeys {
    NSString *_server;
    NSData *_keys;
}

+ (instancetype)keysFor:(NSString *)server {
    if (!server.length) return nil;
    NSMutableDictionary *query = entry(server);
    query[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef found = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &found);
    NSData *kept = status == errSecSuccess ? (__bridge_transfer NSData *)found : nil;
    if (kept.length >= kKeysLength) return [[self alloc] initWithKept:kept server:server];
    // Only when there really are none: a phone that is still locked must not lose the ones it has.
    if (status != errSecSuccess && status != errSecItemNotFound) { NSLog(@"Cannot read this phone's keys: %d", (int)status); return nil; }
    [self forget:server];

    NSMutableData *made = [NSMutableData dataWithLength:kKeysLength];
    uint8_t *at = made.mutableBytes;
    if (one_pq_hybrid_keypair(at, at + kSignSecret) != ONE_PQ_OK || one_pq_xwing_keypair(at + kBoxPublic, at + kBoxSecret) != ONE_PQ_OK) return nil;
    NSMutableDictionary *item = entry(server);
    item[(__bridge id)kSecValueData] = made;
    item[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
    status = SecItemAdd((__bridge CFDictionaryRef)item, NULL);
    if (status != errSecSuccess) { NSLog(@"Cannot keep this phone's keys: %d", (int)status); return nil; }
    return [[self alloc] initWithKept:made server:server];
}

+ (void)forget:(NSString *)server {
    OSStatus gone = SecItemDelete((__bridge CFDictionaryRef)entry(server));
    if (gone != errSecSuccess && gone != errSecItemNotFound) NSLog(@"Cannot forget this phone's keys: %d", (int)gone);
}

- (instancetype)initWithKept:(NSData *)kept server:(NSString *)server {
    if (!(self = [super init])) return nil;
    _server = [server copy];
    _keys = [kept subdataWithRange:NSMakeRange(0, kKeysLength)];
    _deviceID = [[NSString alloc] initWithData:[kept subdataWithRange:NSMakeRange(kKeysLength, kept.length - kKeysLength)] encoding:NSUTF8StringEncoding] ?: @"";
    const uint8_t *at = _keys.bytes;
    _publicSignKeyHex = hexOf(at, ONE_PQ_SIGN_PUBLIC_LEN);
    _publicBoxKeyHex = hexOf(at + kBoxPublic, ONE_PQ_BOX_PUBLIC_LEN);
    NSString *hash = hashOf([[_publicSignKeyHex stringByAppendingString:_publicBoxKeyHex] dataUsingEncoding:NSUTF8StringEncoding]);
    NSMutableArray<NSString *> *groups = [NSMutableArray array];
    for (NSUInteger i = 0; i < 8; i++) [groups addObject:[hash substringWithRange:NSMakeRange(i * 4, 4)]];
    _fingerprint = [groups componentsJoinedByString:@" "];
    return self;
}

- (void)setDeviceID:(NSString *)deviceID {
    if ([deviceID isEqual:_deviceID]) return;
    _deviceID = [deviceID copy] ?: @"";
    NSMutableData *kept = [_keys mutableCopy];
    [kept appendData:[_deviceID dataUsingEncoding:NSUTF8StringEncoding]];
    OSStatus done = SecItemUpdate((__bridge CFDictionaryRef)entry(_server), (__bridge CFDictionaryRef)@{(__bridge id)kSecValueData: kept});
    if (done != errSecSuccess) NSLog(@"Cannot keep this phone's id: %d", (int)done);
}

- (NSData *)signMessage:(NSData *)message {
    NSMutableData *signature = [NSMutableData dataWithLength:ONE_PQ_SIGNATURE_LEN];
    const uint8_t *secret = (const uint8_t *)_keys.bytes + kSignSecret;
    return one_pq_hybrid_sign(secret, message.bytes, message.length, signature.mutableBytes) == ONE_PQ_OK ? signature : nil;
}

- (NSData *)openVaultSealedHex:(NSString *)hex {
    NSData *sealed = bytesOf(hex);
    if (sealed.length < ONE_PQ_SEAL_OVERHEAD) return nil;
    NSMutableData *opened = [NSMutableData dataWithLength:sealed.length - ONE_PQ_SEAL_OVERHEAD];
    const uint8_t *secret = (const uint8_t *)_keys.bytes + kBoxSecret;
    int32_t done = one_pq_xwing_open(secret, ONE_PQ_BOX_SECRET_LEN, sealed.bytes, sealed.length, opened.mutableBytes, opened.length, NULL);
    return done == ONE_PQ_OK ? opened : nil;
}

/// `purpose` in `core/vault/src/lib.blood` writes the first line.
- (NSString *)openSecret:(NSDictionary *)record {
    id hex = record[@"sealed_hex"];
    NSData *opened = [hex isKindOfClass:NSString.class] ? [self openVaultSealedHex:hex] : nil;
    NSString *text = opened ? [[NSString alloc] initWithData:opened encoding:NSUTF8StringEncoding] : nil;
    NSString *start = @"one.core.vault.v1 ";
    NSRange end = text ? [text rangeOfString:@"\n" options:NSLiteralSearch] : NSMakeRange(NSNotFound, 0);
    if (end.location == NSNotFound || ![text hasPrefix:start]) return nil;
    NSString *line = [text substringWithRange:NSMakeRange(start.length, end.location - start.length)];
    id purpose = [NSJSONSerialization JSONObjectWithData:[line dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSMutableArray *said = [NSMutableArray array];
    for (NSString *key in @[@"owner_key_id", @"group_id", @"plugin_key", @"name", @"kind"]) [said addObject:record[key] ?: NSNull.null];
    return [purpose isEqual:said] ? [text substringFromIndex:NSMaxRange(end)] : nil;
}

- (void)signRequest:(NSMutableURLRequest *)request {
    if (!_deviceID.length) return;
    NSURLComponents *url = [NSURLComponents componentsWithURL:request.URL resolvingAgainstBaseURL:YES];
    NSString *path = url.percentEncodedQuery ? [NSString stringWithFormat:@"%@?%@", url.percentEncodedPath, url.percentEncodedQuery] : url.percentEncodedPath;
    NSString *now = [NSString stringWithFormat:@"%lld", (long long)(NSDate.date.timeIntervalSince1970 * 1000)];
    NSString *said = [@[@"one-request:v1", _deviceID, now, request.HTTPMethod, path, hashOf(request.HTTPBody ?: NSData.data)] componentsJoinedByString:@"\n"];
    NSData *signature = [self signMessage:[said dataUsingEncoding:NSUTF8StringEncoding]];
    if (!signature) return;
    [request setValue:_deviceID forHTTPHeaderField:@"X-One-Device-Id"];
    [request setValue:now forHTTPHeaderField:@"X-One-Timestamp"];
    [request setValue:[signature base64EncodedStringWithOptions:0] forHTTPHeaderField:@"X-One-Signature"];
}
@end
