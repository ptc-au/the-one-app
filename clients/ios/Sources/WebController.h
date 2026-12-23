#import <UIKit/UIKit.h>

/// One web page with Back, Forward, Reload, Safari and Done.
@interface WebController : UIViewController
- (instancetype)initWithURL:(NSURL *)url;
@end
