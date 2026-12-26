#import <Foundation/Foundation.h>

/// The server's token, kept per server address so that one server never gets another's.
NSString *keychainToken(NSString *server);
/// Without a token, forgets the one it had.
BOOL keychainSetToken(NSString *server, NSString *token);
/// Whether the app can also read it while the phone is locked, once someone has unlocked it since it started.
void keychainOpenWhileLocked(NSString *server, BOOL open);
