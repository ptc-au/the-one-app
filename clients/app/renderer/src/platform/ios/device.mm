// What an iPhone does for a native window's page itself (`Device` in mod.rs): its picker, the pop-up menu a `<select>`
// opens in Safari, from a button over the picker's box; its share sheet; its document scanner; its haptics; its text
// size; how it is held; and a tap on its status bar.

#include <string>

#import <AVFoundation/AVFoundation.h>
#import <AuthenticationServices/AuthenticationServices.h>
#import <CoreMotion/CoreMotion.h>
#import <PhotosUI/PhotosUI.h>
#import <UIKit/UIKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <VisionKit/VisionKit.h>
#import <WebKit/WebKit.h>

typedef void (*DevicePicked)(void* context, int64_t node, const char* value);

// A button over a picker's box whose menu is the picker, which goes as its menu does.
@interface OnePicker : UIButton
@end

@implementation OnePicker
- (void)contextMenuInteraction:(UIContextMenuInteraction*)interaction
       willEndForConfiguration:(UIContextMenuConfiguration*)configuration
                      animator:(id<UIContextMenuInteractionAnimating>)animator {
  [super contextMenuInteraction:interaction willEndForConfiguration:configuration animator:animator];
  [animator addCompletion:^{
    [self removeFromSuperview];
  }];
}
@end

// Shows the picker for picker node `node` of the window `context` over `view`, at its box (in points), of `options`
// (JSON: each its `value`, `label` and whether it's `disabled`), `chosen` the one chosen or NULL. What's chosen goes to
// `picked`. → whether it showed.
extern "C" bool device_pick(UIView* view, double x, double y, double width, double height, const char* options, const char* chosen, void* context, int64_t node, DevicePicked picked) {
  NSData* json = [NSData dataWithBytes:options length:strlen(options)];
  NSArray* all = [NSJSONSerialization JSONObjectWithData:json options:0 error:nil];
  if (![all isKindOfClass:[NSArray class]]) return false;
  NSString* now = chosen ? [NSString stringWithUTF8String:chosen] : nil;
  NSMutableArray<UIMenuElement*>* actions = [NSMutableArray array];
  for (NSDictionary* option in all) {
    if (![option isKindOfClass:[NSDictionary class]]) continue;
    NSString* value = [option[@"value"] description];
    NSString* label = [option[@"label"] isKindOfClass:[NSString class]] ? option[@"label"] : value;
    std::string held = value.UTF8String;
    UIAction* action = [UIAction actionWithTitle:label image:nil identifier:nil handler:^(UIAction*) {
      picked(context, node, held.c_str());
    }];
    if ([value isEqualToString:now]) action.state = UIMenuElementStateOn;
    if ([option[@"disabled"] boolValue]) action.attributes = UIMenuElementAttributesDisabled;
    [actions addObject:action];
  }
  OnePicker* button = [OnePicker buttonWithType:UIButtonTypeCustom];
  button.frame = CGRectMake(x, y, width, height);
  button.menu = [UIMenu menuWithTitle:@"" image:nil identifier:nil options:UIMenuOptionsSingleSelection children:actions];
  button.showsMenuAsPrimaryAction = YES;
  [view addSubview:button];
  if (@available(iOS 17.4, *)) {
    [button performPrimaryAction];
    return true;
  }
  [button removeFromSuperview];
  return false;
}

// The share sheet for `text`, over `view`'s window.
extern "C" bool device_share(UIView* view, const char* text) {
  UIViewController* over = view.window.rootViewController;
  while (over.presentedViewController) over = over.presentedViewController;
  if (!over) return false;
  UIActivityViewController* sheet = [[UIActivityViewController alloc] initWithActivityItems:@[ [NSString stringWithUTF8String:text] ] applicationActivities:nil];
  sheet.popoverPresentationController.sourceView = view;
  [over presentViewController:sheet animated:YES completion:nil];
  return true;
}

// What hears the files a scanner or a picker gave: a JSON array of their paths.
typedef void (*DeviceFiles)(void* context, const char* files);

// What shows a document scanner and hears what it scanned (`device_scan`): VisionKit's, which finds each page's edges,
// takes it by itself and flattens it, as Notes' does.
@interface OneScanner : NSObject <VNDocumentCameraViewControllerDelegate, UIImagePickerControllerDelegate, UINavigationControllerDelegate, PHPickerViewControllerDelegate>
@property(nonatomic) void* context;
@property(nonatomic) DeviceFiles scanned;
@end

// The scanner that's showing, which holds itself until it has said what was scanned.
static OneScanner* scanning;

@implementation OneScanner
// Tells what was scanned: a JPEG file (quality 90) of each page in a folder of its own, as a JSON array of their paths, none
// if it was cancelled.
- (void)finish:(NSArray<UIImage*>*)images {
  NSString* folder = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID UUID].UUIDString];
  [[NSFileManager defaultManager] createDirectoryAtPath:folder withIntermediateDirectories:YES attributes:nil error:nil];
  NSMutableArray<NSString*>* paths = [NSMutableArray array];
  for (UIImage* image in images) {
    NSString* path = [folder stringByAppendingPathComponent:[NSString stringWithFormat:@"scan-%lu.jpg", (unsigned long)paths.count + 1]];
    if ([UIImageJPEGRepresentation(image, 0.9) writeToFile:path atomically:YES]) [paths addObject:path];
  }
  NSData* json = [NSJSONSerialization dataWithJSONObject:paths options:0 error:nil];
  std::string told((const char*)json.bytes, json.length);
  OneScanner* me = self;
  scanning = nil;
  me.scanned(me.context, told.c_str());
}
- (void)documentCameraViewController:(VNDocumentCameraViewController*)controller didFinishWithScan:(VNDocumentCameraScan*)scan {
  NSMutableArray<UIImage*>* images = [NSMutableArray array];
  for (NSUInteger page = 0; page < scan.pageCount; page++) [images addObject:[scan imageOfPageAtIndex:page]];
  [controller dismissViewControllerAnimated:YES completion:^{
    [self finish:images];
  }];
}
- (void)documentCameraViewControllerDidCancel:(VNDocumentCameraViewController*)controller {
  [controller dismissViewControllerAnimated:YES completion:^{
    [self finish:@[]];
  }];
}
- (void)documentCameraViewController:(VNDocumentCameraViewController*)controller didFailWithError:(NSError*)error {
  [controller dismissViewControllerAnimated:YES completion:^{
    [self finish:@[]];
  }];
}
// Without a scanner (the simulator, an old iPhone), a photo from the camera.
- (void)imagePickerController:(UIImagePickerController*)picker didFinishPickingMediaWithInfo:(NSDictionary<UIImagePickerControllerInfoKey, id>*)info {
  UIImage* image = info[UIImagePickerControllerOriginalImage];
  [picker dismissViewControllerAnimated:YES completion:^{
    [self finish:image ? @[ image ] : @[]];
  }];
}
- (void)imagePickerControllerDidCancel:(UIImagePickerController*)picker {
  [picker dismissViewControllerAnimated:YES completion:^{
    [self finish:@[]];
  }];
}
// Without a camera either, photos chosen from the library, in the order they were chosen.
- (void)picker:(PHPickerViewController*)picker didFinishPicking:(NSArray<PHPickerResult*>*)results {
  NSMutableArray* loaded = [NSMutableArray array];
  dispatch_group_t group = dispatch_group_create();
  for (PHPickerResult* result in results) {
    NSUInteger at = loaded.count;
    [loaded addObject:[NSNull null]];
    dispatch_group_enter(group);
    [result.itemProvider loadObjectOfClass:[UIImage class] completionHandler:^(__kindof id<NSItemProviderReading> image, NSError*) {
      if ([image isKindOfClass:[UIImage class]]) loaded[at] = image;
      dispatch_group_leave(group);
    }];
  }
  [picker dismissViewControllerAnimated:YES completion:^{
    dispatch_group_notify(group, dispatch_get_main_queue(), ^{
      NSMutableArray<UIImage*>* images = [NSMutableArray array];
      for (id image in loaded) if ([image isKindOfClass:[UIImage class]]) [images addObject:image];
      [self finish:images];
    });
  }];
}
@end

// Whether VisionKit's document scanner is on this device.
extern "C" bool device_scans(void) {
  return [VNDocumentCameraViewController isSupported];
}

// The document scanner over `view`'s window: VisionKit's where there is one, else the camera's photo, else the photo
// library's. What it scanned goes to `scanned` as a JSON array of the paths of JPEG files, once it's shown and closed.
// → whether it showed.
extern "C" bool device_scan(UIView* view, void* context, DeviceFiles scanned) {
  UIViewController* over = view.window.rootViewController;
  while (over.presentedViewController) over = over.presentedViewController;
  if (!over || scanning) return false;
  OneScanner* scanner = [[OneScanner alloc] init];
  scanner.context = context;
  scanner.scanned = scanned;
  UIViewController* shown;
  if ([VNDocumentCameraViewController isSupported]) {
    VNDocumentCameraViewController* camera = [[VNDocumentCameraViewController alloc] init];
    camera.delegate = scanner;
    shown = camera;
  } else if ([UIImagePickerController isSourceTypeAvailable:UIImagePickerControllerSourceTypeCamera]) {
    UIImagePickerController* camera = [[UIImagePickerController alloc] init];
    camera.sourceType = UIImagePickerControllerSourceTypeCamera;
    camera.delegate = scanner;
    shown = camera;
  } else {
    PHPickerConfiguration* configuration = [[PHPickerConfiguration alloc] init];
    configuration.filter = [PHPickerFilter imagesFilter];
    configuration.selectionLimit = 0;
    configuration.selection = PHPickerConfigurationSelectionOrdered;
    PHPickerViewController* library = [[PHPickerViewController alloc] initWithConfiguration:configuration];
    library.delegate = scanner;
    shown = library;
  }
  scanning = scanner;
  [over presentViewController:shown animated:YES completion:nil];
  return true;
}

// What shows the picker of files to open and hears what was chosen (`device_open_files`): the photo library's where every kind
// asked for is an image, which hands back each photo as it is in JPEG, PNG or WebP and a JPEG of any other (a HEIC), as
// iOS's own picker does for a page; the Files app's for the rest, with a copy of each file.
@interface OneFiles : NSObject <PHPickerViewControllerDelegate, UIDocumentPickerDelegate>
@property(nonatomic) void* context;
@property(nonatomic) DeviceFiles chosen;
@end

// The picker that's showing, which holds itself until it has said what was chosen.
static OneFiles* choosing;

@implementation OneFiles
// Tells what was chosen as a JSON array of the paths of its files, none if it was cancelled.
- (void)finish:(NSArray<NSString*>*)paths {
  NSData* json = [NSJSONSerialization dataWithJSONObject:paths options:0 error:nil];
  std::string told((const char*)json.bytes, json.length);
  OneFiles* me = self;
  choosing = nil;
  me.chosen(me.context, told.c_str());
}
- (void)picker:(PHPickerViewController*)picker didFinishPicking:(NSArray<PHPickerResult*>*)results {
  NSString* folder = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSUUID UUID].UUIDString];
  NSMutableArray* loaded = [NSMutableArray array];
  dispatch_group_t group = dispatch_group_create();
  for (PHPickerResult* result in results) {
    NSUInteger at = loaded.count;
    [loaded addObject:[NSNull null]];
    // A folder for each, so each keeps the name its photo has.
    NSString* directory = [folder stringByAppendingPathComponent:[NSString stringWithFormat:@"%lu", (unsigned long)at]];
    [[NSFileManager defaultManager] createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil];
    NSItemProvider* provider = result.itemProvider;
    NSString* name = provider.suggestedName.length ? provider.suggestedName : @"Photo";
    NSString* kept = nil;
    for (NSString* identifier in provider.registeredTypeIdentifiers) {
      UTType* type = [UTType typeWithIdentifier:identifier];
      if ([type conformsToType:UTTypeJPEG] || [type conformsToType:UTTypePNG] || [type conformsToType:UTTypeWebP]) {
        kept = identifier;
        break;
      }
    }
    dispatch_group_enter(group);
    if (kept) {
      NSString* path = [directory stringByAppendingPathComponent:[name stringByAppendingPathExtension:[UTType typeWithIdentifier:kept].preferredFilenameExtension]];
      [provider loadFileRepresentationForTypeIdentifier:kept completionHandler:^(NSURL* url, NSError*) {
        if (url && [[NSFileManager defaultManager] copyItemAtURL:url toURL:[NSURL fileURLWithPath:path] error:nil]) {
          @synchronized(loaded) { loaded[at] = path; }
        }
        dispatch_group_leave(group);
      }];
    } else {
      NSString* path = [directory stringByAppendingPathComponent:[name stringByAppendingPathExtension:@"jpg"]];
      [provider loadObjectOfClass:[UIImage class] completionHandler:^(__kindof id<NSItemProviderReading> image, NSError*) {
        if ([image isKindOfClass:[UIImage class]] && [UIImageJPEGRepresentation(image, 0.9) writeToFile:path atomically:YES]) {
          @synchronized(loaded) { loaded[at] = path; }
        }
        dispatch_group_leave(group);
      }];
    }
  }
  [picker dismissViewControllerAnimated:YES completion:^{
    dispatch_group_notify(group, dispatch_get_main_queue(), ^{
      NSMutableArray<NSString*>* paths = [NSMutableArray array];
      for (id path in loaded) if ([path isKindOfClass:[NSString class]]) [paths addObject:path];
      [self finish:paths];
    });
  }];
}
- (void)documentPicker:(UIDocumentPickerViewController*)controller didPickDocumentsAtURLs:(NSArray<NSURL*>*)urls {
  NSMutableArray<NSString*>* paths = [NSMutableArray array];
  for (NSURL* url in urls) [paths addObject:url.path];
  [self finish:paths];
}
- (void)documentPickerWasCancelled:(UIDocumentPickerViewController*)controller {
  [self finish:@[]];
}
@end

// Shows `controller` over the top-most one of `view`'s window, once the one that's coming or going (a sheet closing) has
// finished, which UIKit refuses a presentation during.
static void present(UIView* view, UIViewController* controller) {
  UIViewController* over = view.window.rootViewController;
  while (over.presentedViewController) over = over.presentedViewController;
  id<UIViewControllerTransitionCoordinator> moving = over.transitionCoordinator;
  if (!moving) {
    [over presentViewController:controller animated:YES completion:nil];
    return;
  }
  [moving animateAlongsideTransition:nil completion:^(id<UIViewControllerTransitionCoordinatorContext>) {
    present(view, controller);
  }];
}

// The picker of files to open over `view`'s window, of `accept` (a JSON array of what a page's `accept` lists: `.png`,
// `image/*`, `application/pdf`; none for any), one or `multiple`. What was chosen goes to `chosen` as a JSON array of the
// paths of files, once it's shown and closed. → whether it showed.
extern "C" bool device_open_files(UIView* view, const char* accept, bool multiple, void* context, DeviceFiles chosen) {
  if (!view.window.rootViewController || choosing) return false;
  NSArray* kinds = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:accept length:strlen(accept)] options:0 error:nil];
  NSMutableArray<UTType*>* types = [NSMutableArray array];
  for (id kind in [kinds isKindOfClass:[NSArray class]] ? kinds : @[]) {
    if (![kind isKindOfClass:[NSString class]]) continue;
    NSString* text = [[kind stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]] lowercaseString];
    UTType* type = nil;
    if ([text hasPrefix:@"."]) {
      type = [UTType typeWithFilenameExtension:[text substringFromIndex:1]];
    } else if ([text isEqualToString:@"image/*"]) {
      type = UTTypeImage;
    } else if ([text isEqualToString:@"video/*"]) {
      type = UTTypeMovie;
    } else if ([text isEqualToString:@"audio/*"]) {
      type = UTTypeAudio;
    } else if ([text isEqualToString:@"text/*"]) {
      type = UTTypeText;
    } else if (![text hasSuffix:@"*"]) {
      type = [UTType typeWithMIMEType:text];
    }
    if (type) [types addObject:type];
  }
  if (!types.count) [types addObject:UTTypeItem];
  BOOL images = YES;
  for (UTType* type in types) images = images && [type conformsToType:UTTypeImage];
  OneFiles* files = [[OneFiles alloc] init];
  files.context = context;
  files.chosen = chosen;
  UIViewController* shown;
  if (images) {
    PHPickerConfiguration* configuration = [[PHPickerConfiguration alloc] init];
    configuration.filter = [PHPickerFilter imagesFilter];
    configuration.selectionLimit = multiple ? 0 : 1;
    configuration.selection = PHPickerConfigurationSelectionOrdered;
    PHPickerViewController* library = [[PHPickerViewController alloc] initWithConfiguration:configuration];
    library.delegate = files;
    shown = library;
  } else {
    UIDocumentPickerViewController* documents = [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:types asCopy:YES];
    documents.allowsMultipleSelection = multiple;
    documents.delegate = files;
    shown = documents;
  }
  choosing = files;
  present(view, shown);
  return true;
}

// What shows a code scanner and hears what it read (`device_scan_code`): the camera full-screen under a Cancel button, reading
// QR codes through AVFoundation's metadata output (VisionKit's `DataScannerViewController` is Swift's alone).
typedef void (*DeviceCodeRead)(void* context, int64_t error, const char* text);

@interface OneCodeScanner : UIViewController <AVCaptureMetadataOutputObjectsDelegate>
@property(nonatomic) void* context;
@property(nonatomic) DeviceCodeRead read;
@property(nonatomic, strong) AVCaptureSession* session;
@property(nonatomic, strong) AVCaptureVideoPreviewLayer* preview;
@property(nonatomic) BOOL done;
@end

// The code scanner that's showing, which holds itself until it has said what it read.
static OneCodeScanner* reading;

@implementation OneCodeScanner
- (void)viewDidLoad {
  [super viewDidLoad];
  self.view.backgroundColor = UIColor.blackColor;
  self.preview = [AVCaptureVideoPreviewLayer layerWithSession:self.session];
  self.preview.videoGravity = AVLayerVideoGravityResizeAspectFill;
  [self.view.layer addSublayer:self.preview];
  UIButton* cancel = [UIButton buttonWithType:UIButtonTypeSystem];
  UIButtonConfiguration* look = [UIButtonConfiguration filledButtonConfiguration];
  look.title = @"Cancel";
  look.cornerStyle = UIButtonConfigurationCornerStyleCapsule;
  cancel.configuration = look;
  cancel.translatesAutoresizingMaskIntoConstraints = NO;
  [cancel addTarget:self action:@selector(cancel) forControlEvents:UIControlEventTouchUpInside];
  [self.view addSubview:cancel];
  UILabel* hint = [[UILabel alloc] init];
  hint.text = @"Point the camera at a QR code";
  hint.textColor = UIColor.whiteColor;
  hint.font = [UIFont preferredFontForTextStyle:UIFontTextStyleBody];
  hint.translatesAutoresizingMaskIntoConstraints = NO;
  [self.view addSubview:hint];
  [NSLayoutConstraint activateConstraints:@[
    [cancel.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
    [cancel.bottomAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.bottomAnchor constant:-24],
    [hint.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
    [hint.bottomAnchor constraintEqualToAnchor:cancel.topAnchor constant:-16],
  ]];
}
- (void)viewDidLayoutSubviews {
  [super viewDidLayoutSubviews];
  self.preview.frame = self.view.bounds;
  AVCaptureConnection* connection = self.preview.connection;
  UIInterfaceOrientation orientation = self.view.window.windowScene.interfaceOrientation;
  if (connection.isVideoOrientationSupported && orientation != UIInterfaceOrientationUnknown) connection.videoOrientation = (AVCaptureVideoOrientation)orientation;
}
- (BOOL)prefersStatusBarHidden {
  return YES;
}
// Tells what it read once it's gone: the text of the code, none (`NULL`) where it was cancelled.
- (void)finish:(NSString*)text {
  if (self.done) return;
  self.done = YES;
  OneCodeScanner* me = self;
  [self.session stopRunning];
  [self dismissViewControllerAnimated:YES completion:^{
    reading = nil;
    me.read(me.context, 0, text ? text.UTF8String : NULL);
  }];
}
- (void)cancel {
  [self finish:nil];
}
- (void)captureOutput:(AVCaptureOutput*)output didOutputMetadataObjects:(NSArray<__kindof AVMetadataObject*>*)objects fromConnection:(AVCaptureConnection*)connection {
  for (AVMetadataObject* object in objects) {
    if ([object isKindOfClass:[AVMetadataMachineReadableCodeObject class]]) {
      NSString* text = ((AVMetadataMachineReadableCodeObject*)object).stringValue;
      if (text.length > 0) return [self finish:text];
    }
  }
}
@end

// Whether this device has a camera to read codes with (not the simulator).
extern "C" bool device_scans_code(void) {
  return [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo] != nil;
}

// The code scanner over `view`'s window, which tells `read` the text of the first QR code it sees: `error` is 0 and `text`
// NULL where it was cancelled, 7 (a canonical code, PERMISSION_DENIED) where the camera is refused. → whether it showed or will tell.
extern "C" bool device_scan_code(UIView* view, void* context, DeviceCodeRead read) {
  AVCaptureDevice* camera = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
  UIViewController* over = view.window.rootViewController;
  while (over.presentedViewController) over = over.presentedViewController;
  if (!camera || !over || reading) return false;
  void (^show)(void) = ^{
    AVCaptureSession* session = [[AVCaptureSession alloc] init];
    AVCaptureDeviceInput* input = [AVCaptureDeviceInput deviceInputWithDevice:camera error:nil];
    AVCaptureMetadataOutput* output = [[AVCaptureMetadataOutput alloc] init];
    if (!input || ![session canAddInput:input]) return read(context, 7, NULL);
    [session addInput:input];
    if (![session canAddOutput:output]) return read(context, 7, NULL);
    [session addOutput:output];
    output.metadataObjectTypes = @[ AVMetadataObjectTypeQRCode ];
    OneCodeScanner* scanner = [[OneCodeScanner alloc] init];
    scanner.context = context;
    scanner.read = read;
    scanner.session = session;
    scanner.modalPresentationStyle = UIModalPresentationFullScreen;
    [output setMetadataObjectsDelegate:scanner queue:dispatch_get_main_queue()];
    reading = scanner;
    [over presentViewController:scanner animated:YES completion:^{
      dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        [session startRunning];
      });
    }];
  };
  AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
  if (status == AVAuthorizationStatusAuthorized) {
    show();
  } else if (status == AVAuthorizationStatusNotDetermined) {
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
      dispatch_async(dispatch_get_main_queue(), ^{
        if (granted) {
          show();
        } else {
          read(context, 7, NULL);
        }
      });
    }];
  } else {
    read(context, 7, NULL);
  }
  return true;
}

// A haptic, by its name: an impact's style, a selection, or a notification's outcome. → whether there's one by it.
extern "C" bool device_haptic(const char* kind) {
  NSString* named = [NSString stringWithUTF8String:kind];
  NSDictionary<NSString*, NSNumber*>* impacts = @{
    @"light" : @(UIImpactFeedbackStyleLight),
    @"medium" : @(UIImpactFeedbackStyleMedium),
    @"heavy" : @(UIImpactFeedbackStyleHeavy),
    @"rigid" : @(UIImpactFeedbackStyleRigid),
    @"soft" : @(UIImpactFeedbackStyleSoft),
  };
  NSDictionary<NSString*, NSNumber*>* outcomes = @{
    @"success" : @(UINotificationFeedbackTypeSuccess),
    @"warning" : @(UINotificationFeedbackTypeWarning),
    @"error" : @(UINotificationFeedbackTypeError),
  };
  if (impacts[named]) {
    [[[UIImpactFeedbackGenerator alloc] initWithStyle:(UIImpactFeedbackStyle)impacts[named].integerValue] impactOccurred];
  } else if (outcomes[named]) {
    [[[UINotificationFeedbackGenerator alloc] init] notificationOccurred:(UINotificationFeedbackType)outcomes[named].integerValue];
  } else if ([named isEqualToString:@"selection"]) {
    [[[UISelectionFeedbackGenerator alloc] init] selectionChanged];
  } else {
    return false;
  }
  return true;
}

typedef void (*DeviceTilted)(double alpha, double beta, double gamma);

// How the phone is held, as the web's `deviceorientation` event has it: CoreMotion's attitude from where it was (a reference
// frame with no north, so no compass to calibrate), told to `tilted` sixty times a second, from a queue of its own, until it's
// stopped. → whether there's a motion sensor (there's none in the simulator).
extern "C" bool device_orientation(bool on, DeviceTilted tilted) {
  static CMMotionManager* motion = [[CMMotionManager alloc] init];
  if (!motion.deviceMotionAvailable) return false;
  [motion stopDeviceMotionUpdates];
  if (!on) return true;
  motion.deviceMotionUpdateInterval = 1.0 / 60.0;
  [motion startDeviceMotionUpdatesUsingReferenceFrame:CMAttitudeReferenceFrameXArbitraryZVertical
                                              toQueue:[[NSOperationQueue alloc] init]
                                          withHandler:^(CMDeviceMotion* data, NSError*) {
                                            if (!data) return;
                                            const double degrees = 180.0 / M_PI;
                                            tilted(fmod(data.attitude.yaw * degrees + 360.0, 360.0), data.attitude.pitch * degrees, data.attitude.roll * degrees);
                                          }];
  return true;
}

// The text size its person chose (Dynamic Type), as its body text's size in points.
extern "C" double device_text_size() {
  return [UIFont preferredFontForTextStyle:UIFontTextStyleBody].pointSize;
}

typedef void (*DeviceTapped)(void* context);

// A scroll view a point high along a window's top, which iOS asks as its status bar is tapped (`scrollsToTop`): it
// says no, and tells the window, whose page scrolls to its top itself.
@interface OneStatusBar : UIScrollView <UIScrollViewDelegate>
@property(nonatomic) void* context;
@property(nonatomic) DeviceTapped tapped;
@end

@implementation OneStatusBar
- (BOOL)scrollViewShouldScrollToTop:(UIScrollView*)scrollView {
  self.tapped(self.context);
  return NO;
}
@end

extern "C" void device_status_bar(UIView* view, void* context, DeviceTapped tapped) {
  OneStatusBar* bar = [[OneStatusBar alloc] initWithFrame:CGRectMake(0, 0, view.bounds.size.width, 1)];
  bar.autoresizingMask = UIViewAutoresizingFlexibleWidth;
  bar.contentSize = CGSizeMake(view.bounds.size.width, 3);
  bar.contentOffset = CGPointMake(0, 1);
  bar.scrollsToTop = YES;
  bar.context = context;
  bar.tapped = tapped;
  bar.delegate = bar;
  [view addSubview:bar];
}

// What hears a passkey's answer: WebAuthn's JSON of the passkey used or made, or why there's none, and neither where its
// person cancelled.
typedef void (*DevicePasskey)(void* context, const char* error, const char* credential);

static NSData* unbase64url(id text) {
  if (![text isKindOfClass:[NSString class]]) return nil;
  NSMutableString* plain = [[[text stringByReplacingOccurrencesOfString:@"-" withString:@"+"] stringByReplacingOccurrencesOfString:@"_" withString:@"/"] mutableCopy];
  while (plain.length % 4) [plain appendString:@"="];
  return [[NSData alloc] initWithBase64EncodedString:plain options:0];
}

static NSString* base64url(NSData* data) {
  if (!data) return nil;
  NSString* text = [data base64EncodedStringWithOptions:0];
  text = [[text stringByReplacingOccurrencesOfString:@"+" withString:@"-"] stringByReplacingOccurrencesOfString:@"/" withString:@"_"];
  return [text stringByReplacingOccurrencesOfString:@"=" withString:@""];
}

// The PRF input WebAuthn's JSON asks for (`extensions.prf.eval.first`), if it asks for one.
static NSData* prfInput(NSDictionary* request) {
  id prf = [request[@"extensions"] isKindOfClass:[NSDictionary class]] ? request[@"extensions"][@"prf"] : nil;
  id eval = [prf isKindOfClass:[NSDictionary class]] ? prf[@"eval"] : nil;
  return [eval isKindOfClass:[NSDictionary class]] ? unbase64url(eval[@"first"]) : nil;
}

// One ask of AuthenticationServices' passkey sheet, which keeps itself until it's answered.
@interface OnePasskey : NSObject <ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding>
@property(nonatomic, strong) UIWindow* window;
@property(nonatomic, copy) void (^answer)(NSString* error, NSDictionary* credential);
@property(nonatomic, strong) ASAuthorizationController* controller;
@property(nonatomic, strong) OnePasskey* kept;
@end

@implementation OnePasskey
// Asks for a passkey of WebAuthn's options `request` (as JSON, its binary in base64url) to be used, or with `create`
// made, over `window`, and tells `answer`. → whether it asked.
+ (BOOL)ask:(NSDictionary*)request create:(BOOL)create window:(UIWindow*)window answer:(void (^)(NSString*, NSDictionary*))answer {
  if (!window || ![request isKindOfClass:[NSDictionary class]]) return NO;
  NSData* challenge = unbase64url(request[@"challenge"]);
  if (!challenge) return NO;
  ASAuthorizationRequest* ask;
  if (create) {
    NSDictionary* rp = request[@"rp"];
    NSDictionary* user = request[@"user"];
    if (![rp isKindOfClass:[NSDictionary class]] || ![user isKindOfClass:[NSDictionary class]]) return NO;
    ASAuthorizationPlatformPublicKeyCredentialProvider* provider = [[ASAuthorizationPlatformPublicKeyCredentialProvider alloc] initWithRelyingPartyIdentifier:rp[@"id"]];
    ASAuthorizationPlatformPublicKeyCredentialRegistrationRequest* made = [provider createCredentialRegistrationRequestWithChallenge:challenge name:user[@"name"] userID:unbase64url(user[@"id"])];
    id selection = request[@"authenticatorSelection"];
    if ([selection isKindOfClass:[NSDictionary class]] && [selection[@"userVerification"] isKindOfClass:[NSString class]]) made.userVerificationPreference = selection[@"userVerification"];
    if (@available(iOS 18.0, *)) {
      NSData* input = prfInput(request);
      made.prf = input ? [[ASAuthorizationPublicKeyCredentialPRFRegistrationInput alloc] initWithInputValues:[[ASAuthorizationPublicKeyCredentialPRFAssertionInputValues alloc] initWithSaltInput1:input saltInput2:nil]]
                       : [ASAuthorizationPublicKeyCredentialPRFRegistrationInput checkForSupport];
    }
    ask = made;
  } else {
    ASAuthorizationPlatformPublicKeyCredentialProvider* provider = [[ASAuthorizationPlatformPublicKeyCredentialProvider alloc] initWithRelyingPartyIdentifier:request[@"rpId"]];
    ASAuthorizationPlatformPublicKeyCredentialAssertionRequest* used = [provider createCredentialAssertionRequestWithChallenge:challenge];
    NSMutableArray* allowed = [NSMutableArray array];
    for (id credential in [request[@"allowCredentials"] isKindOfClass:[NSArray class]] ? request[@"allowCredentials"] : @[]) {
      NSData* identifier = [credential isKindOfClass:[NSDictionary class]] ? unbase64url(credential[@"id"]) : nil;
      if (identifier) [allowed addObject:[[ASAuthorizationPlatformPublicKeyCredentialDescriptor alloc] initWithCredentialID:identifier]];
    }
    used.allowedCredentials = allowed;
    if ([request[@"userVerification"] isKindOfClass:[NSString class]]) used.userVerificationPreference = request[@"userVerification"];
    if (@available(iOS 18.0, *)) {
      NSData* input = prfInput(request);
      if (input) used.prf = [[ASAuthorizationPublicKeyCredentialPRFAssertionInput alloc] initWithInputValues:[[ASAuthorizationPublicKeyCredentialPRFAssertionInputValues alloc] initWithSaltInput1:input saltInput2:nil] perCredentialInputValues:nil];
    }
    ask = used;
  }
  OnePasskey* passkey = [[OnePasskey alloc] init];
  passkey.window = window;
  passkey.answer = answer;
  passkey.kept = passkey;
  passkey.controller = [[ASAuthorizationController alloc] initWithAuthorizationRequests:@[ ask ]];
  passkey.controller.delegate = passkey;
  passkey.controller.presentationContextProvider = passkey;
  [passkey.controller performRequests];
  return YES;
}

- (ASPresentationAnchor)presentationAnchorForAuthorizationController:(ASAuthorizationController*)controller {
  return self.window;
}

- (void)finish:(NSString*)error credential:(NSDictionary*)credential {
  if (self.answer) self.answer(error, credential);
  self.answer = nil;
  self.kept = nil;
}

- (void)authorizationController:(ASAuthorizationController*)controller didCompleteWithAuthorization:(ASAuthorization*)authorization {
  id given = authorization.credential;
  NSMutableDictionary* extensions = [NSMutableDictionary dictionary];
  if ([given isKindOfClass:[ASAuthorizationPlatformPublicKeyCredentialAssertion class]]) {
    ASAuthorizationPlatformPublicKeyCredentialAssertion* used = given;
    if (@available(iOS 18.0, *)) {
      if (used.prf) extensions[@"prf"] = @{@"results" : @{@"first" : base64url(used.prf.first)}};
    }
    NSString* identifier = base64url(used.credentialID);
    NSMutableDictionary* response = [@{@"clientDataJSON" : base64url(used.rawClientDataJSON), @"authenticatorData" : base64url(used.rawAuthenticatorData), @"signature" : base64url(used.signature)} mutableCopy];
    if (used.userID.length) response[@"userHandle"] = base64url(used.userID);
    return [self finish:nil credential:@{@"id" : identifier, @"rawId" : identifier, @"type" : @"public-key", @"authenticatorAttachment" : @"platform", @"response" : response, @"clientExtensionResults" : extensions}];
  }
  if ([given isKindOfClass:[ASAuthorizationPlatformPublicKeyCredentialRegistration class]]) {
    ASAuthorizationPlatformPublicKeyCredentialRegistration* made = given;
    if (@available(iOS 18.0, *)) {
      if (made.prf) {
        NSMutableDictionary* prf = [@{@"enabled" : @(made.prf.isSupported)} mutableCopy];
        if (made.prf.first) prf[@"results"] = @{@"first" : base64url(made.prf.first)};
        extensions[@"prf"] = prf;
      }
    }
    NSString* identifier = base64url(made.credentialID);
    NSDictionary* response = @{@"clientDataJSON" : base64url(made.rawClientDataJSON), @"attestationObject" : base64url(made.rawAttestationObject), @"transports" : @[ @"internal", @"hybrid" ]};
    return [self finish:nil credential:@{@"id" : identifier, @"rawId" : identifier, @"type" : @"public-key", @"authenticatorAttachment" : @"platform", @"response" : response, @"clientExtensionResults" : extensions}];
  }
  [self finish:@"That wasn't a passkey" credential:nil];
}

- (void)authorizationController:(ASAuthorizationController*)controller didCompleteWithError:(NSError*)error {
  if ([error.domain isEqualToString:ASAuthorizationErrorDomain] && error.code == ASAuthorizationErrorCanceled) return [self finish:nil credential:nil];
  [self finish:error.localizedDescription ?: @"The passkey didn't work" credential:nil];
}
@end

static const char* json(NSDictionary* credential) {
  return credential ? [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:credential options:0 error:nil] encoding:NSUTF8StringEncoding].UTF8String : NULL;
}

// The passkey sheet over `view`'s window, for WebAuthn's options `request` (JSON), to use a passkey or with `create`
// make one: its answer goes to `done`, once. → whether it showed.
extern "C" bool device_passkey(UIView* view, const char* request, bool create, void* context, DevicePasskey done) {
  NSDictionary* asked = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:request length:strlen(request)] options:0 error:nil];
  return [OnePasskey ask:asked create:create window:view.window answer:^(NSString* error, NSDictionary* credential) {
    done(context, error.UTF8String, json(credential));
  }];
}

// What answers the network's sign-in page in the app's web view as it asks for a passkey (`native` in
// apps/sign-in/edge/page/passkey.ts), with the passkey sheet, which gives its PRF output where the web view's WebAuthn
// doesn't. Only a page of the network whose passkey it is asks, at its own address: an app's page is never at an
// https one, and WebAuthn takes http only at localhost.
@interface OnePasskeys : NSObject <WKScriptMessageHandlerWithReply>
@end

@implementation OnePasskeys
- (void)userContentController:(WKUserContentController*)controller didReceiveScriptMessage:(WKScriptMessage*)message replyHandler:(void (^)(id, NSString*))reply {
  NSDictionary* asked = [message.body isKindOfClass:[NSDictionary class]] ? message.body : nil;
  BOOL create = [asked[@"create"] boolValue];
  NSDictionary* request = [asked[@"request"] isKindOfClass:[NSDictionary class]] ? asked[@"request"] : nil;
  WKSecurityOrigin* origin = message.frameInfo.securityOrigin;
  NSString* rp = create ? ([request[@"rp"] isKindOfClass:[NSDictionary class]] ? request[@"rp"][@"id"] : nil) : request[@"rpId"];
  BOOL secure = [origin.protocol isEqualToString:@"https"] || ([origin.protocol isEqualToString:@"http"] && [origin.host isEqualToString:@"localhost"]);
  BOOL theirs = [rp isKindOfClass:[NSString class]] && rp.length && ([origin.host isEqualToString:rp] || [origin.host hasSuffix:[@"." stringByAppendingString:rp]]);
  if (!message.frameInfo.isMainFrame || !secure || !theirs) return reply(@{@"error" : @"Only the network's own page asks for its passkeys"}, nil);
  BOOL asking = [OnePasskey ask:request create:create window:message.webView.window answer:^(NSString* error, NSDictionary* credential) {
    reply(@{@"error" : error ?: [NSNull null], @"credential" : credential ?: [NSNull null]}, nil);
  }];
  if (!asking) reply(@{@"error" : @"The passkey sheet didn't open"}, nil);
}
@end

// Lets the network's sign-in page in `web` ask for passkeys (`OnePasskeys`), as `window.webkit.messageHandlers.onePasskey`.
extern "C" void device_passkeys_in(WKWebView* web) {
  [web.configuration.userContentController addScriptMessageHandlerWithReply:[[OnePasskeys alloc] init] contentWorld:WKContentWorld.pageWorld name:@"onePasskey"];
}
