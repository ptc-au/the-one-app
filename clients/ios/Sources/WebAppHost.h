#import <UIKit/UIKit.h>

/// Hosts the web page of an app from `apps/` under a bar with Back and the app's name. It is no browser: whatever leads away from the app's own
/// origin, or asks for a new window, opens in Safari.
@interface WebAppHost : UIViewController
/// `space` is the id of the Space the app is in: each has sign-ins and cookies of its own.
- (instancetype)initWithURL:(NSURL *)url name:(NSString *)name space:(NSString *)space;
/// Finds the address of the page again after its ticket expired, or nil. Only a page of the person's own server has this.
@property(nonatomic, copy) void (^renew)(void (^found)(NSURL *url));
@end
