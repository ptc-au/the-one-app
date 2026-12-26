#import "Keychain.h"
#import <Security/Security.h>

static NSMutableDictionary *entry(NSString *server) {
    return [@{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: @"dev.drevan.one.v2.token",
        (__bridge id)kSecAttrAccount: server,
    } mutableCopy];
}

NSString *keychainToken(NSString *server) {
    if (!server.length) return nil;
    NSMutableDictionary *query = entry(server);
    query[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef found = NULL;
    if (SecItemCopyMatching((__bridge CFDictionaryRef)query, &found) != errSecSuccess) return nil;
    return [[NSString alloc] initWithData:(__bridge_transfer NSData *)found encoding:NSUTF8StringEncoding];
}

BOOL keychainSetToken(NSString *server, NSString *token) {
    NSMutableDictionary *item = entry(server);
    OSStatus gone = SecItemDelete((__bridge CFDictionaryRef)item);
    if (!token.length) return gone == errSecSuccess || gone == errSecItemNotFound;
    item[(__bridge id)kSecValueData] = [token dataUsingEncoding:NSUTF8StringEncoding];
    item[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;
    return SecItemAdd((__bridge CFDictionaryRef)item, NULL) == errSecSuccess;
}

void keychainOpenWhileLocked(NSString *server, BOOL open) {
    id when = (__bridge id)(open ? kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly : kSecAttrAccessibleWhenUnlockedThisDeviceOnly);
    OSStatus done = SecItemUpdate((__bridge CFDictionaryRef)entry(server), (__bridge CFDictionaryRef)@{(__bridge id)kSecAttrAccessible: when});
    if (done != errSecSuccess && done != errSecItemNotFound) NSLog(@"Cannot change who can read the token: %d", (int)done);
}
