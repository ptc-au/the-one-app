// What an iPhone does for a native window's page itself (`Device` in mod.rs): its picker, the pop-up menu a `<select>`
// opens in Safari, from a button over the picker's box; its share sheet; its document scanner; its haptics; its text
// size; how it is held; and a tap on its status bar.

#include <string>

#import <AVFoundation/AVFoundation.h>
#import <CoreMotion/CoreMotion.h>
#import <PhotosUI/PhotosUI.h>
#import <UIKit/UIKit.h>
#import <VisionKit/VisionKit.h>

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

typedef void (*DeviceScanned)(void* context, const char* files);

// What shows a document scanner and hears what it scanned (`device_scan`): VisionKit's, which finds each page's edges,
// takes it by itself and flattens it, as Notes' does.
@interface OneScanner : NSObject <VNDocumentCameraViewControllerDelegate, UIImagePickerControllerDelegate, UINavigationControllerDelegate, PHPickerViewControllerDelegate>
@property(nonatomic) void* context;
@property(nonatomic) DeviceScanned scanned;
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
extern "C" bool device_scan(UIView* view, void* context, DeviceScanned scanned) {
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
