#import <UIKit/UIKit.h>

/// Reads one picked file and calls `done` on any queue: with its name, its type and its bytes, or without bytes and why not.
typedef void (^FileReader)(void (^done)(NSString *name, NSString *type, NSData *data, NSString *wrong));

/// Has someone pick files, from their photos, with the camera, as a scan or from Files. Keep it for as long as that is open.
@interface FilePicker : NSObject
/// `accept` is a list of types as in HTML, such as `image/*,application/pdf` or `.xlsx`. With neither photos nor PDFs in it, Files opens right away.
/// `then` hears of the files on the main queue, and only when there are any.
- (instancetype)initWithAccept:(NSString *)accept multiple:(BOOL)multiple then:(void (^)(NSArray<FileReader> *files))then;
- (void)openOver:(UIViewController *)page;
/// Opens the document scanner right away, or asks as `openOver:` does on a device without one.
- (void)scanOver:(UIViewController *)page;
@end

/// The picture in `data` as RGBA bytes, no larger than what fits in `room` pixels, or nil when it isn't a picture. Any queue can call it.
NSData *pixelsOf(NSData *data, CGSize room, CGSize *size);
