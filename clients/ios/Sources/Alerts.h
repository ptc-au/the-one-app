#import <Foundation/Foundation.h>

/// Says what the server's sessions need while the app isn't on screen, and puts how many need someone on the app's icon.
/// It is off until a person turns it on in Settings, and only then does iOS ask them.
@interface Alerts : NSObject
@property(class, nonatomic, readonly) Alerts *shared;
/// "on", "off", or "denied" when the person wants them and iOS's own Settings don't allow it.
@property(nonatomic, readonly) NSString *state;
/// Hears each new `state`.
@property(nonatomic, copy) void (^changed)(NSString *state);
/// Hears which session a tapped notification was about, also one from before this was set.
@property(nonatomic, copy) void (^opened)(NSString *session);
/// Must be called before the app has finished launching.
- (void)begin;
- (void)turn:(BOOL)on;
/// The app talks to this server from now on, with a token that may be new.
- (void)follow:(NSString *)server;
/// A new snapshot from that server.
- (void)heard:(NSData *)snapshot;
/// Forgets everything about the server.
- (void)forget;
@end
