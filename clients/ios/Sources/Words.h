#import <UIKit/UIKit.h>

/// All of a message, where any part of it can be picked and copied.
@interface WordsController : UIViewController
/// `picked` is what `picked_text` in `rich.blood` makes of the message.
- (instancetype)initWithPicked:(NSDictionary *)picked;
@end
