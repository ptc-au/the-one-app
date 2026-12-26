#import <Foundation/Foundation.h>

/// Whether the token may go to `server`; see `safe_for_secrets` in `app.blood`.
BOOL isSafe(NSString *server);
/// Asks `server` for `path` with its token, or nil when that would send the token in the clear.
NSMutableURLRequest *requestTo(NSString *server, NSString *path, NSString *token);

id jsonOf(NSData *data);
/// The text at `key`, or nil when there is something else or nothing.
NSString *textIn(id json, NSString *key);
