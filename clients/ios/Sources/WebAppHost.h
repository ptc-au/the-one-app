#import <UIKit/UIKit.h>

/// Hosts the website of an app that is somewhere else, one with a `url` of its own, under a bar with Back and the app's name. Blood draws all
/// other apps. It is no browser: whatever leads away from the app's own origin, or asks for a new window, opens in Safari.
@interface WebAppHost : UIViewController
/// `group` says which Group the app is from: each has sign-ins and cookies of its own.
- (instancetype)initWithURL:(NSURL *)url name:(NSString *)name group:(NSString *)group;
@end
