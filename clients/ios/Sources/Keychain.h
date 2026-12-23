#import <Foundation/Foundation.h>

/// Core's token, kept per server address so that one server never gets another's.
NSString *keychainToken(NSString *server);
BOOL keychainSetToken(NSString *server, NSString *token);
