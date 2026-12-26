#import <UIKit/UIKit.h>

/// One web page, under the same bar that the pages of the app have.
@interface WebController : UIViewController
/// `name` is what a page of the person's own server is called, if it has one.
- (instancetype)initWithURL:(NSURL *)url name:(NSString *)name;
/// Finds the address of the page again after it stopped working, or nil. Only a page of the person's own server has this.
@property(nonatomic, copy) void (^renew)(void (^found)(NSURL *url));
/// Asks whether the Thing this is a page of can go, once the page is closed. Without it there is nothing to delete.
@property(nonatomic, copy) void (^remove)(void);
@end
