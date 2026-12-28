#import "BloodViewController.h"

/// Blood draws every screen. This does what Blood leaves to iOS: talks to the server, keeps the token in the
/// Keychain, and opens web pages.
@interface OneIOSController : BloodViewController
/// `url` is the file Blood keeps its state in: the server address, Group and channel.
- (instancetype)initWithStateURL:(NSURL *)url;
@end
