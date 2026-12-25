#import <Foundation/Foundation.h>

/// The server's token, kept per server address so that one server never gets another's.
NSString *keychainToken(NSString *server);
/// Without a token, forgets the one it had.
BOOL keychainSetToken(NSString *server, NSString *token);
