#import <UIKit/UIKit.h>

/// One web page, under the same bar that the pages of the app have. The page of a link has its address in that bar, where it can be changed.
@interface WebController : UIViewController
/// `name` is what a page of the person's own server is called, if it has one. Without a `url` this is a new tab, which is blank until somebody types
/// an address. `space` is the id of the Space it is in: each has sign-ins and cookies of its own.
- (instancetype)initWithURL:(NSURL *)url name:(NSString *)name space:(NSString *)space;
/// Finds the address of the page again after it stopped working, or nil. Only a page of the person's own server has this.
@property(nonatomic, copy) void (^renew)(void (^found)(NSURL *url));
/// Asks whether the Thing this is a page of can go, once the page is closed. Without it there is nothing to delete.
@property(nonatomic, copy) void (^remove)(void);
/// Set before the page shows, as what follows is.
@property(nonatomic) BOOL isLink;
/// The id of the link, or nil while a new tab has none.
@property(nonatomic, copy) NSString *thing;
/// Makes the link of a new tab, and says its id or what went wrong. Only a new tab has this.
@property(nonatomic, copy) void (^createLink)(NSURL *url, NSString *name, void (^made)(NSString *thing, NSString *wrong));
/// Gives the link another address, and says what went wrong, or nil.
@property(nonatomic, copy) void (^saveLink)(NSURL *url, NSString *thing, void (^saved)(NSString *wrong));
@end
