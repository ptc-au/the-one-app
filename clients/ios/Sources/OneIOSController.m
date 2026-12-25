#import "OneIOSController.h"
#import "BloodApp.h"
#import "Keychain.h"
#import "WebController.h"
#import "mac/ui_abi.h"

// A dev build can start signed in. DevConfig.h is not in git:
//   #define ONE_DEV_SERVER @"https://one.example.com:8780"
//   #define ONE_DEV_TOKEN @"..."
#if DEBUG && __has_include("DevConfig.h")
#import "DevConfig.h"
#endif

/// While a session works, its words should seem to be typed. Otherwise there is little to hear.
static const NSTimeInterval kBusySeconds = 0.6, kQuietSeconds = 2.5;
/// The slot `rich.blood` draws italics with, and the system's own italic. This is the one name CoreText finds it by:
/// asked for by its PostScript name it answers with Times New Roman.
static const uint32_t kItalicFace = 16;
static NSString *const kItalicName = @".AppleSystemUIFontItalic", *const kBoldItalicName = @".AppleSystemUIFontEmphasizedItalic";
/// The slot next to it is for words that are bold too, with the weight that slot 2 has.
static const uint32_t kBoldItalicFace = 17;
/// A scroll and a key press. `ui_host_abi.h` has their numbers but no names for them.
static const uint32_t kScrollEvent = 6, kKeyEvent = 7;
/// A finger that moves sideways over code or a table; see `EV_SLIDE` in `phone.blood`.
static const uint32_t kSlideEvent = 512;
/// A tap on the status bar; see `EV_TOP` there.
static const uint32_t kTopEvent = 513;
/// The finger that scrolled let go; see `EV_LIFT` there.
static const uint32_t kLiftEvent = 514;
/// A finger that stayed down on one place, in sixteenths of a point; see `EV_HOLD` there.
static const uint32_t kHoldEvent = 515;
/// How a sideways finger ended, in the `b` of `kSlideEvent`: it let go, or the system took it away.
static const int32_t kSlideLetGo = 1, kSlideCancelled = 2;
/// Asks for the next frame. `ui_host_abi.h` has no name for this one either.
static const uint32_t kTickEvent = 1;
/// What `blood_ios_turn` answers: a page opened or closed, or a sheet did.
enum { kTurnOn = 1, kTurnBack, kTurnUp, kTurnDown };
/// The spring that pages slide on. Its damping is `2 * sqrt(stiffness)` for a mass of 1, so it is as quick as can be
/// without going past its end: 90% of the way after 0.13 seconds.
static const CGFloat kTurnStiffness = 900, kTurnDamping = 60;
/// The same for sheets, which have further to go: 90% of the way after 0.17 seconds.
static const CGFloat kSheetStiffness = 500, kSheetDamping = 44.72;
/// How much of its light a page keeps under a sheet, and the corners a sheet has while it moves.
static const CGFloat kSheetDim = 0.4, kSheetCorner = 16;
/// The longest a new page takes no touches. It takes them as soon as it is in its place; see `endTurn`.
static const NSTimeInterval kTurnDeaf = 0.25;
/// How far the page underneath moves, as a part of its width.
static const CGFloat kTurnUnder = 0.3;
/// Marks a scroll that goes on after the finger let go.
static const uint32_t kCoasting = UI_WHEEL_PHASE_CHANGED << UI_WHEEL_MOMENTUM_SHIFT;
/// What is left of a page's speed after a 60th of a second, as in the system's own lists, the speeds in points per second at which it starts and stops
/// to coast, and the fastest it goes.
static const double kCoastKeeps = 0.967, kCoastFrom = 80, kCoastTo = 15, kCoastMost = 8000;
/// The same words as `UNSAFE` in `app.blood`.
static NSString *const kUnsafe = @"Use https:// for remote servers";
/// Where a swipe back starts, in points from the left edge.
static const CGFloat kEdge = 24;
/// Goes before text for the clipboard; see `COPY_URL` in `app.blood`.
static NSString *const kCopy = @"one-ios:copy:";
/// The same for a question and for a message in full, both with JSON behind them.
static NSString *const kConfirm = @"one-ios:confirm:", *const kMessage = @"one-ios:message:";
/// The same for a menu and for text to hand to another app; see `MENU_URL` and `SHARE_URL` there.
static NSString *const kMenu = @"one-ios:menu:", *const kShare = @"one-ios:share:";
/// The same for a web page to open, with the name and id of its Thing.
static NSString *const kPage = @"one-ios:page:";
/// Used until a person picks another in Settings.
static NSString *const kDefaultServer = @"https://workspace.pizzly-chromatic.ts.net:8780";

/// The parts of BloodViewController's own view this needs. Its class is private, but these are its properties.
@protocol OneBloodSurface <NSObject>
@property(nonatomic, readonly) uint64_t handle;
@property(nonatomic, readonly) CADisplayLink *link;
@property(nonatomic, readonly) UiMetal *renderer;
- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text;
@end

/// `T1` in `look.blood`.
static UIColor *textColor(void) { return [UIColor colorWithRed:0xed / 255.0 green:0xed / 255.0 blue:0xed / 255.0 alpha:1]; }

/// Has a display link run at 120 frames a second where the screen can.
static void quicken(CADisplayLink *link) { link.preferredFrameRateRange = CAFrameRateRangeMake(60, 120, 120); }

/// `RIM` there.
static UIColor *rimColor(void) { return [UIColor colorWithWhite:0x29 / 255.0 alpha:1]; }

/// What a menu hangs from. Blood draws what is there, so nobody sees or touches this.
@interface AnchorButton : UIButton
/// The menu comes up, and it goes again.
@property(nonatomic, copy) void (^onOpen)(void), (^onEnd)(void);
@end

@implementation AnchorButton
- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame])) return nil;
    self.showsMenuAsPrimaryAction = YES;
    self.isAccessibilityElement = NO;
    return self;
}
- (BOOL)pointInside:(CGPoint)point withEvent:(UIEvent *)event { (void)point; (void)event; return NO; }
- (void)contextMenuInteraction:(UIContextMenuInteraction *)menu willDisplayMenuForConfiguration:(UIContextMenuConfiguration *)what animator:(id<UIContextMenuInteractionAnimating>)animator {
    [super contextMenuInteraction:menu willDisplayMenuForConfiguration:what animator:animator];
    if (self.onOpen) self.onOpen();
}
- (void)contextMenuInteraction:(UIContextMenuInteraction *)menu willEndForConfiguration:(UIContextMenuConfiguration *)what animator:(id<UIContextMenuInteractionAnimating>)animator {
    [super contextMenuInteraction:menu willEndForConfiguration:what animator:animator];
    if (self.onEnd) self.onEnd();
}
@end

/// A message while it is typed. Blood draws the box around it.
@interface DraftView : UITextView
@property(nonatomic, copy) void (^onSend)(void);
@end

@implementation DraftView
- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame textContainer:nil])) return nil;
    self.backgroundColor = UIColor.clearColor;
    self.textColor = textColor();
    self.tintColor = textColor();
    self.textContainerInset = UIEdgeInsetsMake(12, 8, 12, 8);
    self.textContainer.lineFragmentPadding = 4;
    self.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    // A command must arrive as it was typed: "--oneline", not a dash.
    self.smartDashesType = UITextSmartDashesTypeNo;
    self.smartQuotesType = UITextSmartQuotesTypeNo;
    self.smartInsertDeleteType = UITextSmartInsertDeleteTypeNo;
    // The page under it goes to its top instead.
    self.scrollsToTop = NO;
    self.hidden = YES;
    return self;
}
/// Return starts a new line, so a keyboard with a Command key sends with both.
- (NSArray<UIKeyCommand *> *)keyCommands {
    UIKeyCommand *send = [UIKeyCommand keyCommandWithInput:@"\r" modifierFlags:UIKeyModifierCommand action:@selector(sendNow)];
    send.discoverabilityTitle = @"Send";
    return @[send];
}
- (void)sendNow { if (self.onSend) self.onSend(); }
@end

/// The same for a name, a search or a secret, which are one line.
@interface LineField : UITextField
@end

@implementation LineField
- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame])) return nil;
    self.textColor = textColor();
    self.tintColor = textColor();
    self.hidden = YES;
    return self;
}
- (CGRect)textRectForBounds:(CGRect)bounds { return CGRectInset(bounds, 12, 0); }
- (CGRect)editingRectForBounds:(CGRect)bounds { return CGRectInset(bounds, 12, 0); }
/// Sets it up for "line", "name", "search" or "secret".
- (void)take:(NSString *)kind {
    BOOL secret = [kind isEqual:@"secret"], search = [kind isEqual:@"search"], name = [kind isEqual:@"name"], plain = secret || search || name;
    self.secureTextEntry = secret;
    // A key isn't a password or a code from a text message, so the keyboard shouldn't offer those.
    self.textContentType = nil;
    self.autocorrectionType = plain ? UITextAutocorrectionTypeNo : UITextAutocorrectionTypeDefault;
    self.spellCheckingType = plain ? UITextSpellCheckingTypeNo : UITextSpellCheckingTypeDefault;
    self.autocapitalizationType = plain ? UITextAutocapitalizationTypeNone : UITextAutocapitalizationTypeSentences;
    self.smartQuotesType = UITextSmartQuotesTypeNo;
    self.smartDashesType = UITextSmartDashesTypeNo;
    self.smartInsertDeleteType = UITextSmartInsertDeleteTypeNo;
    self.returnKeyType = search ? UIReturnKeySearch : name ? UIReturnKeyDefault : UIReturnKeyDone;
    [self reloadInputViews];
}
@end

/// Over the page, and there only for a touch from before `until`. It goes by when the finger came down, not by when the
/// app got to it, so a busy moment lets nothing through.
@interface ShieldView : UIView
@property(nonatomic) NSTimeInterval until;
@end

@implementation ShieldView
- (BOOL)pointInside:(CGPoint)point withEvent:(UIEvent *)event { return event && event.timestamp < self.until && [super pointInside:point withEvent:event]; }
@end

/// How much larger than usual the phone's owner wants text. The accessibility sizes go further than these screens can.
static double textScale(void) {
    UIContentSizeCategory size = UIApplication.sharedApplication.preferredContentSizeCategory;
    if (UIContentSizeCategoryIsAccessibilityCategory(size)) return 1.45;
    NSNumber *scale = @{
        UIContentSizeCategoryExtraSmall: @0.85, UIContentSizeCategorySmall: @0.9, UIContentSizeCategoryMedium: @0.95,
        UIContentSizeCategoryExtraLarge: @1.1, UIContentSizeCategoryExtraExtraLarge: @1.2, UIContentSizeCategoryExtraExtraExtraLarge: @1.3,
    }[size];
    return scale ? scale.doubleValue : 1;
}

/// Everything one of Blood's `out, cap` exports has to say, or nil.
static NSData *take(uint64_t handle, uint64_t (*from)(uint64_t, uint8_t *, size_t)) {
    uint64_t n = from(handle, NULL, 0);
    if (!n) return nil;
    NSMutableData *data = [NSMutableData dataWithLength:n];
    return from(handle, data.mutableBytes, data.length) == n ? data : nil;
}

static id jsonOf(NSData *data) { return data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil; }
static NSString *textIn(id json, NSString *key) {
    id value = [json isKindOfClass:NSDictionary.class] ? json[key] : nil;
    return [value isKindOfClass:NSString.class] ? value : nil;
}

static id jsonAfter(NSString *url, NSString *prefix) { return jsonOf([[url substringFromIndex:prefix.length] dataUsingEncoding:NSUTF8StringEncoding]); }

/// Whether the token may go to `server`; see `safe_for_secrets` in `app.blood`.
static BOOL isSafe(NSString *server) {
    NSData *text = [server dataUsingEncoding:NSUTF8StringEncoding];
    return blood_ios_safe(text.bytes, text.length);
}

/// `scheme://host:port` of what a person typed, or nil. Without a scheme it gets https, and this phone itself http.
static NSString *serverFrom(NSString *typed) {
    NSString *text = [typed stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (![text containsString:@"://"]) {
        BOOL own = [text rangeOfString:@"^(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?/*$" options:NSRegularExpressionSearch | NSCaseInsensitiveSearch].location != NSNotFound;
        text = [(own ? @"http://" : @"https://") stringByAppendingString:text];
    }
    NSURLComponents *parts = [NSURLComponents componentsWithString:text];
    NSString *scheme = parts.scheme.lowercaseString;
    if (!parts.host.length || parts.user || parts.password || !([scheme isEqual:@"http"] || [scheme isEqual:@"https"])) return nil;
    NSString *port = parts.port ? [NSString stringWithFormat:@":%@", parts.port] : @"";
    NSString *host = parts.host.lowercaseString;
    // An IPv6 address comes with or without its brackets, depending on the version of iOS.
    if ([host containsString:@":"] && ![host hasPrefix:@"["]) host = [NSString stringWithFormat:@"[%@]", host];
    return [NSString stringWithFormat:@"%@://%@%@", scheme, host, port];
}

@interface OneIOSController () <NSURLSessionTaskDelegate, UITextViewDelegate, UITextFieldDelegate, UIGestureRecognizerDelegate, UIScrollViewDelegate>
@end

@implementation OneIOSController {
    NSURL *_stateURL;
    UIView<OneBloodSurface> *_surface;
    NSString *_server;
    NSURLSession *_session;
    NSTimer *_timer;
    CFRunLoopObserverRef _observer;
    NSMutableArray<NSData *> *_outbox;
    NSURLSessionTask *_reading, *_posting;
    /// What `_posting` sends.
    NSData *_sending;
    /// Stops on their way, which never wait for `_posting`.
    NSMutableSet<NSURLSessionTask *> *_stops;
    BOOL _introduced, _readAgain, _live;
    NSString *_problem;
    /// What the server called the snapshot on screen, so it can answer that nothing changed.
    NSString *_etag;
    /// The snapshot on screen when it isn't on disk yet.
    NSData *_unsaved;
    /// `_drag` only watches how fast a page moves when the finger lets go. Blood's own view scrolls it.
    /// `_edge` slides a page away to the right, and `_lower` a sheet down.
    UIPanGestureRecognizer *_edge, *_lower, *_slide, *_drag;
    /// Takes the tap that stops a page, so it presses nothing.
    UITapGestureRecognizer *_halt;
    /// Opens the menu of a message or of a session's row.
    UILongPressGestureRecognizer *_hold;
    AnchorButton *_anchor;
    /// What the open menu is about, a little larger and lighter than the page.
    UIView *_lifted;
    /// Nobody sees it: its top is where the keyboard's is, also while that moves. `_floor` keeps the bottom of the surface there.
    UIView *_brink;
    NSLayoutConstraint *_floor;
    CADisplayLink *_glide;
    /// Runs while a page coasts, at `_speed` points per second. `_rest` is what was too little to send.
    CADisplayLink *_coast;
    double _speed, _rest;
    CFTimeInterval _coastedAt;
    /// Where the last finger went down.
    CGPoint _touched;
    /// When the touch began that stopped a page.
    NSTimeInterval _haltedAt;
    /// iOS tells a tap on the status bar only to a scroll view, so there is an empty one behind everything.
    UIScrollView *_top;
    UIImpactFeedbackGenerator *_bump;
    UINotificationFeedbackGenerator *_buzz;
    /// A picture of the page that a finger slides away, over the page before it.
    UIView *_leaving;
    /// The same while pages slide by themselves.
    UIView *_turning;
    /// Waits for the frame after the new page was drawn at `_turnDrawn`, and which way that page comes in.
    CADisplayLink *_turnLink;
    CFTimeInterval _turnDrawn;
    uint32_t _turnWay;
    ShieldView *_shield;
    /// Where in a page this is, at the right edge while it scrolls.
    UIView *_thumb;
    /// The conversation the last snapshot was asked for with.
    NSString *_active;
    DraftView *_draft;
    LineField *_line;
    /// The one of those two that is typed in.
    UIView<UITextInput> *_typing;
    /// Which text `_typing` was given, or 0 while it's away; see `phone_field` in `phone.blood`.
    int32_t _draftID;
    /// Blood wasn't there to take the last thing typed.
    BOOL _draftUnsent;
}

- (instancetype)initWithStateURL:(NSURL *)url {
    if (!(self = [super initWithSnapshotURL:url])) return nil;
    _stateURL = url;
    _outbox = [NSMutableArray array];
    _stops = [NSMutableSet set];
    // Blood keeps the address, so there is one copy of it.
    _server = textIn(jsonOf([NSData dataWithContentsOfURL:url]), @"server") ?: @"";
#if defined(ONE_DEV_SERVER) && defined(ONE_DEV_TOKEN)
    if (!_server.length) _server = serverFrom(ONE_DEV_SERVER) ?: @"";
    // The Keychain outlives a reinstall, so the token in the build always replaces an older one.
    if ([_server isEqual:serverFrom(ONE_DEV_SERVER)]) keychainSetToken(_server, ONE_DEV_TOKEN);
#endif
    if (!_server.length) _server = kDefaultServer;
    return self;
}

- (UIStatusBarStyle)preferredStatusBarStyle { return UIStatusBarStyleLightContent; }

- (void)viewWillAppear:(BOOL)animated {
    [super viewWillAppear:animated];
    // Blood draws its own bar. A web page has the system's.
    [self.navigationController setNavigationBarHidden:YES animated:animated];
}

/// The view gets a new display link each time it comes on screen, also after a web page.
- (void)viewIsAppearing:(BOOL)animated {
    [super viewIsAppearing:animated];
    quicken(_surface.link);
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor colorNamed:@"Background"];
    _surface = (UIView<OneBloodSurface> *)self.view.subviews.firstObject;
    [self holdSurface];

    _shield = [[ShieldView alloc] initWithFrame:self.view.bounds];
    _shield.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    [self.view insertSubview:_shield aboveSubview:_surface];
    _draft = [[DraftView alloc] initWithFrame:CGRectZero];
    _draft.delegate = self;
    [self.view addSubview:_draft];
    _line = [[LineField alloc] initWithFrame:CGRectZero];
    _line.delegate = self;
    [_line addTarget:self action:@selector(sendDraft) forControlEvents:UIControlEventEditingChanged];
    [self.view addSubview:_line];
    _thumb = [[UIView alloc] initWithFrame:CGRectZero];
    _thumb.backgroundColor = [UIColor colorWithWhite:1 alpha:0.35];
    _thumb.layer.cornerRadius = 1.5;
    _thumb.alpha = 0;
    _thumb.userInteractionEnabled = NO;
    [self.view addSubview:_thumb];
    _edge = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(swipedAway:)];
    _lower = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(swipedAway:)];
    _slide = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(slid:)];
    _drag = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(dragged:)];
    _drag.cancelsTouchesInView = NO;
    for (UIPanGestureRecognizer *pan in @[_edge, _lower, _slide, _drag]) {
        pan.delegate = self;
        pan.maximumNumberOfTouches = 1;
        [self.view addGestureRecognizer:pan];
    }
    _halt = [[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(halted)];
    _halt.delegate = self;
    [self.view addGestureRecognizer:_halt];
    _hold = [[UILongPressGestureRecognizer alloc] initWithTarget:self action:@selector(held:)];
    _hold.delegate = self;
    [self.view addGestureRecognizer:_hold];
    _anchor = [[AnchorButton alloc] initWithFrame:CGRectZero];
    [self.view addSubview:_anchor];
    _top = [[UIScrollView alloc] initWithFrame:self.view.bounds];
    _top.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    _top.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    _top.showsVerticalScrollIndicator = NO;
    _top.isAccessibilityElement = NO;
    _top.accessibilityElementsHidden = YES;
    _top.panGestureRecognizer.enabled = NO;
    _top.delegate = self;
    [self.view insertSubview:_top atIndex:0];
    _bump = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight];
    _buzz = [[UINotificationFeedbackGenerator alloc] init];

    NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    config.HTTPShouldSetCookies = NO;
    config.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:NSOperationQueue.mainQueue];

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(textSizeChanged) name:UIContentSizeCategoryDidChangeNotification object:nil];
    [self setFonts];
    [nc addObserver:self selector:@selector(start) name:UIApplicationDidBecomeActiveNotification object:nil];
    [nc addObserver:self selector:@selector(stop) name:UIApplicationWillResignActiveNotification object:nil];
    [nc addObserver:self selector:@selector(leave) name:UIApplicationDidEnterBackgroundNotification object:nil];

    // Taps, keys and VoiceOver all end in the main run loop going back to sleep. That is when Blood is asked
    // what it wants done, so nothing here has to poll for it.
    __weak OneIOSController *weak = self;
    _draft.onSend = ^{ [weak sendKey:UI_KEY_ENTER]; };
    _observer = CFRunLoopObserverCreateWithHandler(NULL, kCFRunLoopBeforeWaiting, true, 0, ^(CFRunLoopObserverRef observer, CFRunLoopActivity activity) {
        (void)observer; (void)activity;
        [weak collect];
    });
    CFRunLoopAddObserver(CFRunLoopGetMain(), _observer, kCFRunLoopCommonModes);
    [self start];
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    // Only one that isn't at its own top hears about the tap.
    CGSize size = _top.bounds.size;
    _top.contentSize = CGSizeMake(size.width, size.height * 2);
    _top.contentOffset = CGPointMake(0, size.height / 2);
    [self followKeyboard];
}

#pragma mark The keyboard

/// What Blood drew never stretches to fit its view: it stays as it is at the top. So a view that is on its way to
/// another height can't squash the words, and here it takes every height on the way, drawn anew for each. Blood's own
/// controller has it jump to the last one.
- (void)holdSurface {
    // UIKit picks the layer's gravity: on iOS a layer counts from the other side, where kCAGravityTopLeft is the bottom.
    _surface.contentMode = UIViewContentModeTopLeft;
    _surface.layer.contentsScale = self.traitCollection.displayScale;
    for (NSLayoutConstraint *each in self.view.constraints) {
        if (each.firstItem == _surface && each.firstAttribute == NSLayoutAttributeBottom) each.active = NO;
    }
    _brink = [[UIView alloc] init];
    _brink.hidden = YES;
    _brink.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:_brink];
    _floor = [_surface.bottomAnchor constraintEqualToAnchor:self.view.topAnchor constant:self.view.bounds.size.height];
    [NSLayoutConstraint activateConstraints:@[
        _floor,
        [_brink.topAnchor constraintEqualToAnchor:self.view.keyboardLayoutGuide.topAnchor],
        [_brink.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [_brink.widthAnchor constraintEqualToConstant:0], [_brink.heightAnchor constraintEqualToConstant:0],
    ]];
}

- (void)followKeyboard {
    if (_glide) return;
    if (!_brink.layer.animationKeys.count) { _floor.constant = _brink.frame.origin.y; return; }
    _glide = [CADisplayLink displayLinkWithTarget:self selector:@selector(glide:)];
    quicken(_glide);
    [_glide addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
}

/// The keyboard moves, so the surface ends where its top is when this frame shows. The text view goes along in the same step.
- (void)glide:(CADisplayLink *)link {
    BOOL there = !_brink.layer.animationKeys.count;
    _brink.layer.timeOffset = there ? 0 : link.targetTimestamp - link.timestamp;
    CALayer *shown = there ? nil : _brink.layer.presentationLayer;
    _floor.constant = (shown ?: _brink.layer).frame.origin.y;
    [UIView performWithoutAnimation:^{ [self.view layoutIfNeeded]; [self placeDraft]; }];
    if (!there) return;
    [link invalidate];
    _glide = nil;
}

- (void)dealloc {
    [_coast invalidate];
    [_glide invalidate];
    if (_observer) { CFRunLoopObserverInvalidate(_observer); CFRelease(_observer); }
    [_timer invalidate];
}

- (void)start {
    if (_timer || UIApplication.sharedApplication.applicationState == UIApplicationStateBackground) return;
    [self poll:kQuietSeconds];
    // Blood counts on from here, but its clock stands still while the phone sleeps.
    if (_introduced) [self news:@{@"now": [self now]}];
    [self read];
}

- (void)stop {
    [_timer invalidate];
    _timer = nil;
    [self stopCoasting];
    // A finger still on a row gets no more say in it.
    if (_slide.state == UIGestureRecognizerStateBegan || _slide.state == UIGestureRecognizerStateChanged) { _slide.enabled = NO; _slide.enabled = YES; }
    [self dropQuickReads];
    [self saveSnapshot];
}

/// Nobody can press Undo any more, so what waited for that goes out now.
- (void)leave {
    [self news:@{@"background": @YES}];
    [self collect];
}

- (void)poll:(NSTimeInterval)seconds {
    [_timer invalidate];
    __weak OneIOSController *weak = self;
    _timer = [NSTimer scheduledTimerWithTimeInterval:seconds repeats:YES block:^(NSTimer *timer) {
        (void)timer;
        OneIOSController *me = weak;
        if (me && !me->_reading) [me read];
    }];
}

/// Asks more often while a session works.
- (void)pace {
    if (!_timer || !_surface.handle) return;
    NSTimeInterval seconds = blood_ios_busy(_surface.handle) ? kBusySeconds : kQuietSeconds;
    if (_timer.timeInterval != seconds) [self poll:seconds];
}

- (NSNumber *)now { return @((long long)(NSDate.date.timeIntervalSince1970 * 1000)); }

/// An agent often answers a moment after an action, so this looks again before the next poll is due.
- (void)readSoon {
    [self dropQuickReads];
    for (NSNumber *delay in @[@1.0, @2.5]) [self performSelector:@selector(read) withObject:nil afterDelay:delay.doubleValue];
}

- (void)dropQuickReads { [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(read) object:nil]; }

#pragma mark Blood

- (void)wake { if (_timer) _surface.link.paused = NO; }

/// Hands JSON to Blood and asks for a frame. NO when it is not a snapshot or host news.
- (BOOL)tell:(NSData *)json {
    if (!_surface.handle || !blood_ios_set_world(_surface.handle, json.bytes, json.length)) return NO;
    [self wake];
    return YES;
}

- (void)news:(NSDictionary *)host {
    NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"host": host} options:0 error:nil];
    [self tell:json];
}

- (void)collect {
    uint64_t handle = _surface.handle;
    if (!handle) return;
    if (!_introduced) {
        _introduced = YES;
        const char *italic = kItalicName.UTF8String, *both = kBoldItalicName.UTF8String;
        ui_metal_register_face(_surface.renderer, kItalicFace, (const uint8_t *)italic, strlen(italic), 0);
        ui_metal_register_face(_surface.renderer, kBoldItalicFace, (const uint8_t *)both, strlen(both), 0);
        NSDictionary *info = NSBundle.mainBundle.infoDictionary;
        NSMutableDictionary *host = [@{
            @"server": _server, @"now": [self now], @"text_scale": @(textScale()), @"signed_in": @([self hasToken]),
            @"version": [NSString stringWithFormat:@"%@ (%@)", info[@"CFBundleShortVersionString"], info[@"CFBundleVersion"]],
        } mutableCopy];
        host[@"cached"] = [self savedSnapshot];
        [self news:host];
        [self read];
    }
    BOOL asked = NO;
    for (NSData *body; (body = take(handle, blood_ios_take_action));) {
        [self feel:body];
        asked = YES;
        // A stop is of no use behind something slow.
        if ([textIn(jsonOf(body), @"action") isEqual:@"session.stop"]) [self postStop:body]; else [_outbox addObject:body];
    }
    if (asked) { [self post]; [self pace]; }
    uint32_t way = blood_ios_turn(handle);
    if (way) [self turn:way];
    [self showThumb];
    [self placeDraft];
    // Only the open conversation comes in full, so another one has to be asked for. Its first read can't wait for a poll.
    // Nor can it wait for an answer about the one before, which may be long.
    if (_active && ![_active isEqual:[self activeSession]]) {
        [_reading cancel];
        _reading = nil;
        _readAgain = NO;
        _active = nil;
        [self read];
    }
    for (NSData *data; (data = take(handle, blood_ios_take_url));) {
        NSString *url = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        dispatch_async(dispatch_get_main_queue(), ^{
            if ([url isEqual:@"one-ios:configure"]) [self configure];
            else if ([url isEqual:@"one-ios:reconnect"]) [self reconnect];
            else if ([url isEqual:@"one-ios:sign-out"]) [self signOut];
            else if ([url hasPrefix:kConfirm]) [self confirm:jsonAfter(url, kConfirm)];
            else if ([url hasPrefix:kMenu]) [self choose:jsonAfter(url, kMenu)];
            else if ([url hasPrefix:kShare]) [self share:[url substringFromIndex:kShare.length]];
            else if ([url isEqual:@"one-ios:halt"]) [self stopCoasting];
            else if ([url hasPrefix:kMessage]) [self getMessage:jsonAfter(url, kMessage)];
            else if ([url hasPrefix:kPage]) { id page = jsonAfter(url, kPage); [self open:textIn(page, @"url") name:textIn(page, @"name") thing:textIn(page, @"id")]; }
            else if ([url isEqual:@"one-ios:bump"]) [self->_bump impactOccurred];
            else if ([url hasPrefix:kCopy]) { UIPasteboard.generalPasteboard.string = [url substringFromIndex:kCopy.length]; [self->_bump impactOccurred]; UIAccessibilityPostNotification(UIAccessibilityAnnouncementNotification, @"Copied"); }
            else [self open:url name:nil thing:nil];
        });
    }
}

/// A light tap under the finger for what a person sends, stops or allows.
- (void)feel:(NSData *)body {
    NSArray *felt = @[@"session.new", @"session.send", @"session.answer", @"session.approve", @"session.stop", @"grant.approve", @"secret.submit"];
    if ([felt containsObject:textIn(jsonOf(body), @"action") ?: @""]) [_bump impactOccurred];
}

/// Slides from the page on screen to the one Blood hasn't drawn yet. An opened page comes in from the right over the
/// old one, and a closed one leaves the same way. A sheet does it from below.
- (void)turn:(uint32_t)way {
    // What is on screen while pages slide is half of two, so that slide ends before the picture is taken.
    BOOL sliding = _turning != nil;
    [self endTurn];
    // A second tap was meant for the page that goes, so the new one takes none yet.
    _shield.until = CACurrentMediaTime() + kTurnDeaf;
    if (_leaving || !self.view.window || UIAccessibilityIsReduceMotionEnabled()) { [self wake]; return; }
    UIView *old = [self.view snapshotViewAfterScreenUpdates:sliding];
    if (!old) { [self wake]; return; }
    old.userInteractionEnabled = NO;
    old.accessibilityElementsHidden = YES;
    _turning = old;
    [self.view addSubview:old];
    [self hideThumb];
    // Metal doesn't wait for the rest of the screen, so the new page would show for a frame before its cover does.
    [CATransaction flush];
    CGSize size = _surface.bounds.size;
    [_surface send:kTickEvent mods:0 a:(int32_t)(floor(size.width) * 16) b:(int32_t)(floor(size.height) * 16) text:nil];
    // What was drawn just now is on its way to the screen, and the old page covers it until then.
    _turnWay = way;
    _turnDrawn = CACurrentMediaTime();
    _turnLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(slideTurn:)];
    quicken(_turnLink);
    [_turnLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
}

/// The next frame is here, so both pages can start to slide.
- (void)slideTurn:(CADisplayLink *)link {
    // A new link may first tell of the frame before that.
    if (link.timestamp < _turnDrawn) return;
    [_turnLink invalidate];
    _turnLink = nil;
    UIView *old = _turning;
    if (!old) return;
    BOOL sheet = _turnWay == kTurnUp || _turnWay == kTurnDown, closes = _turnWay == kTurnBack || _turnWay == kTurnDown;
    CGSize size = self.view.bounds.size;
    CGFloat far = sheet ? size.height : size.width, under = sheet ? 0 : -far * kTurnUnder;
    if (!closes) [self.view insertSubview:old belowSubview:_surface];
    [CATransaction begin];
    [CATransaction setCompletionBlock:^{ if (self->_turning == old) [self endTurn]; }];
    NSString *way = sheet ? @"transform.translation.y" : @"transform.translation.x";
    [self move:_surface along:way from:closes ? under : far to:0];
    [self move:old along:way from:0 to:closes ? far : under];
    if (sheet) {
        [self edge:closes ? old : _surface];
        [self move:closes ? _surface : old along:@"opacity" from:closes ? kSheetDim : 1 to:closes ? 1 : kSheetDim];
        // What is typed in lies over the surface, and comes up with it.
        if (!closes && _typing) [self move:_typing along:way from:far to:0];
    }
    [CATransaction commit];
}

/// The outline of a sheet that moves. It is as black as the page under it, so without this nobody sees where it ends.
- (void)edge:(UIView *)sheet {
    sheet.layer.cornerRadius = kSheetCorner;
    sheet.layer.borderWidth = 1;
    sheet.layer.borderColor = rimColor().CGColor;
    sheet.clipsToBounds = YES;
}

/// Only what is shown moves. The view itself stays where it is.
- (void)move:(UIView *)view along:(NSString *)path from:(CGFloat)from to:(CGFloat)to {
    BOOL sheet = _turnWay == kTurnUp || _turnWay == kTurnDown;
    CASpringAnimation *slide = [CASpringAnimation animationWithKeyPath:path];
    slide.fromValue = @(from);
    slide.toValue = @(to);
    slide.mass = 1;
    slide.stiffness = sheet ? kSheetStiffness : kTurnStiffness;
    slide.damping = sheet ? kSheetDamping : kTurnDamping;
    slide.duration = slide.settlingDuration;
    slide.preferredFrameRateRange = CAFrameRateRangeMake(80, 120, 120);
    slide.fillMode = kCAFillModeForwards;
    slide.removedOnCompletion = NO;
    [view.layer addAnimation:slide forKey:path];
}

- (void)endTurn {
    UIView *old = _turning;
    _turning = nil;
    [_turnLink invalidate];
    _turnLink = nil;
    // The page is in its place, so the next tap is meant for it.
    _shield.until = 0;
    [old removeFromSuperview];
    for (UIView *view in @[_surface, _draft, _line]) for (NSString *path in @[@"transform.translation.x", @"transform.translation.y", @"opacity"]) [view.layer removeAnimationForKey:path];
    _surface.layer.cornerRadius = _surface.layer.borderWidth = 0;
    _surface.clipsToBounds = NO;
}

/// Shows how far down the page is, until a moment after it was last moved.
- (void)showThumb {
    NSDictionary *at = jsonOf(take(_surface.handle, blood_ios_thumb));
    if (!at) return;
    CGRect frame = CGRectMake(_surface.bounds.size.width - 6, [at[@"y"] doubleValue], 3, [at[@"h"] doubleValue]);
    [_thumb.layer removeAllAnimations];
    _thumb.frame = [self.view convertRect:frame fromView:_surface];
    _thumb.alpha = 1;
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(fadeThumb) object:nil];
    [self performSelector:@selector(fadeThumb) withObject:nil afterDelay:0.6 inModes:@[NSRunLoopCommonModes]];
}

- (void)fadeThumb { [UIView animateWithDuration:0.3 delay:0 options:UIViewAnimationOptionBeginFromCurrentState animations:^{ self->_thumb.alpha = 0; } completion:nil]; }

- (void)hideThumb {
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(fadeThumb) object:nil];
    [_thumb.layer removeAllAnimations];
    _thumb.alpha = 0;
}

/// A swipe back starts at the left edge, when there is something to go back to. Everywhere else a sideways finger slides what is too wide.
- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gesture shouldReceiveTouch:(UITouch *)touch {
    // Every recognizer is asked before the view hears of the touch, so this is the first moment to stop a page.
    _touched = [touch locationInView:self.view];
    if (_coast) {
        [self stopCoasting];
        // The bar at the top doesn't move with the page, so a tap there is meant for its buttons.
        if (_touched.y >= self.view.safeAreaInsets.top + 56 * MAX(textScale(), 1.0)) _haltedAt = touch.timestamp;
    }
    if (gesture == _halt) return touch.view == _surface && touch.timestamp == _haltedAt;
    if (gesture == _drag) return touch.view == _surface;
    BOOL edge = _touched.x < kEdge;
    return gesture == _edge ? edge : !edge && touch.view == _surface;
}

- (BOOL)gestureRecognizerShouldBegin:(UIGestureRecognizer *)gesture {
    // Only Blood knows whether what is under the finger has a menu. A button that is held still works.
    if (gesture == _hold) { CGPoint at = [gesture locationInView:_surface]; return _surface.handle && blood_ios_holds(_surface.handle, (int32_t)lrint(at.x * 16), (int32_t)lrint(at.y * 16)); }
    if (gesture != _edge && gesture != _lower && gesture != _slide) return YES;
    // Not `translationInView:`, which is still zero here when a quick finger's first step is a long one.
    CGPoint at = [gesture locationInView:self.view], moved = CGPointMake(at.x - _touched.x, at.y - _touched.y);
    if (gesture == _edge) return !_leaving && _surface.handle && blood_ios_deep(_surface.handle) && moved.x > fabs(moved.y);
    if (gesture == _lower) return !_leaving && _surface.handle && moved.y > fabs(moved.x) && blood_ios_lowers(_surface.handle);
    // A finger on its way up or down is never taken for a sideways one.
    return fabs(moved.x) > fabs(moved.y) * 2 && _surface.handle && blood_ios_slides(_surface.handle);
}

- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gesture shouldRecognizeSimultaneouslyWithGestureRecognizer:(UIGestureRecognizer *)other {
    return gesture == _drag || other == _drag;
}

- (void)halted {}

- (void)held:(UILongPressGestureRecognizer *)hold {
    if (hold.state != UIGestureRecognizerStateBegan) return;
    [self dropDrag];
    CGPoint at = [hold locationInView:_surface];
    [_surface send:kHoldEvent mods:0 a:(int32_t)lrint(at.x * 16) b:(int32_t)lrint(at.y * 16) text:nil];
}

/// Lets the page coast on when the finger lets go of it.
- (void)dragged:(UIPanGestureRecognizer *)pan {
    if (pan.state >= UIGestureRecognizerStateEnded) [_surface send:kLiftEvent mods:0 a:0 b:0 text:nil];
    if (pan.state != UIGestureRecognizerStateEnded) return;
    double speed = [pan velocityInView:self.view].y;
    if (fabs(speed) < kCoastFrom || !_timer) return;
    [self stopCoasting];
    _speed = MIN(MAX(speed, -kCoastMost), kCoastMost);
    _rest = 0;
    _coastedAt = CACurrentMediaTime();
    _coast = [CADisplayLink displayLinkWithTarget:self selector:@selector(coast:)];
    quicken(_coast);
    [_coast addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
}

- (void)coast:(CADisplayLink *)link {
    (void)link;
    // The pace is by the clock, so a slow frame or a faster screen changes nothing.
    CFTimeInterval now = CACurrentMediaTime(), time = MIN(MAX(now - _coastedAt, 0), 0.05);
    _coastedAt = now;
    double left = _speed * pow(kCoastKeeps, time * 60);
    double by = (left - _speed) / (log(kCoastKeeps) * 60) + _rest;
    _speed = left;
    // Blood counts in sixteenths of a point.
    int32_t step = (int32_t)trunc(by * 16);
    _rest = by - step / 16.0;
    // How far the page goes past its end depends on its speed there, not on how long this frame took.
    if (step) [_surface send:kScrollEvent mods:kCoasting a:(int32_t)lrint(_speed) b:step text:nil];
    if (fabs(_speed) < kCoastTo) [self stopCoasting];
}

- (void)stopCoasting {
    [_coast invalidate];
    _coast = nil;
}

- (BOOL)scrollViewShouldScrollToTop:(UIScrollView *)view {
    (void)view;
    [self stopCoasting];
    [_surface send:kTopEvent mods:0 a:0 b:0 text:nil];
    return NO;
}

/// The finger does something else than scroll, so the page must not coast after it.
- (void)dropDrag { _drag.enabled = NO; _drag.enabled = YES; }

- (void)slid:(UIPanGestureRecognizer *)pan {
    if (pan.state == UIGestureRecognizerStateBegan) { [self dropDrag]; [_bump prepare]; }
    if (pan.state == UIGestureRecognizerStateCancelled || pan.state == UIGestureRecognizerStateFailed) {
        // Blood takes no events while the app isn't active, but it always takes news.
        if (![_surface send:kSlideEvent mods:0 a:0 b:kSlideCancelled text:nil]) [self news:@{@"interrupted": @YES}];
        return;
    }
    CGFloat by = [pan translationInView:self.view].x;
    [pan setTranslation:CGPointZero inView:self.view];
    [_surface send:kSlideEvent mods:0 a:(int32_t)lrint(by * 16) b:0 text:nil];
    if (pan.state == UIGestureRecognizerStateEnded) [_surface send:kSlideEvent mods:0 a:(int32_t)lrint([pan velocityInView:self.view].x) b:kSlideLetGo text:nil];
}

/// The page or the sheet follows the finger, and the one before it shows underneath.
- (void)swipedAway:(UIPanGestureRecognizer *)swipe {
    BOOL down = swipe == _lower;
    CGSize size = self.view.bounds.size;
    CGPoint moved = [swipe translationInView:self.view], speeds = [swipe velocityInView:self.view];
    CGFloat far = down ? size.height : size.width, by = MIN(MAX(down ? moved.y : moved.x, 0), far);
    CGAffineTransform (^at)(CGFloat) = ^(CGFloat n) { return CGAffineTransformMakeTranslation(down ? 0 : n, down ? n : 0); };
    if (swipe.state == UIGestureRecognizerStateBegan) {
        [self dropDrag];
        BOOL sliding = _turning != nil;
        [self endTurn];
        [self hideThumb];
        // A sheet that comes back still has its keyboard, so that stays until the sheet is gone.
        if (!down) [self.view endEditing:YES];
        // The picture has what was typed, but a caret that stands still in it is no caret.
        if (down) _draft.tintColor = _line.tintColor = UIColor.clearColor;
        _leaving = [self.view snapshotViewAfterScreenUpdates:sliding || (down && _typing)];
        if (down) { [self edge:_leaving]; _typing.alpha = 0; }
        else { _leaving.layer.shadowOpacity = 0.6f; _leaving.layer.shadowRadius = 12; }
        [self.view addSubview:_leaving];
        // Blood's frames go out on their own, so the picture has to be up before what lies beneath is drawn.
        [CATransaction flush];
        [self news:@{@"peek": @YES}];
    }
    if (!_leaving) return;
    if (swipe.state == UIGestureRecognizerStateBegan || swipe.state == UIGestureRecognizerStateChanged) { _leaving.transform = at(by); return; }
    CGFloat speed = down ? speeds.y : speeds.x;
    BOOL gone = swipe.state == UIGestureRecognizerStateEnded && speed > -200 && (by > far * (down ? 0.25 : 0.4) || speed > 600);
    CGFloat left = gone ? far - by : by;
    NSTimeInterval time = UIAccessibilityIsReduceMotionEnabled() ? 0 : MIN(MAX(left / MAX(fabs(speed), 900), 0.08), 0.3);
    [UIView animateWithDuration:time delay:0 options:UIViewAnimationOptionCurveEaseOut animations:^{
        self->_leaving.transform = at(gone ? far : 0);
    } completion:^(BOOL finished) {
        (void)finished;
        [self news:gone ? @{@"back": @YES} : @{@"peek": @NO}];
        // The picture stays until Blood has drawn what goes in its place.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 15), dispatch_get_main_queue(), ^{
            [self->_leaving removeFromSuperview];
            self->_leaving = nil;
            self->_draft.alpha = self->_line.alpha = 1;
            self->_draft.tintColor = self->_line.tintColor = textColor();
        });
    }];
}

- (void)sendKey:(int32_t)key { [_surface send:kKeyEvent mods:0 a:key b:0 text:nil]; }

- (void)setFonts { _draft.font = _line.font = [UIFont systemFontOfSize:16 * textScale()]; }

- (void)textSizeChanged {
    [self setFonts];
    if (_introduced) [self news:@{@"text_scale": @(textScale())}];
    if (_draftID) [self sendDraft];
}

#pragma mark Typing

/// Puts a text view where Blood left room for it, or takes it away.
- (void)placeDraft {
    NSDictionary *field = jsonOf(take(_surface.handle, blood_ios_field));
    if (!field) {
        // Under a sheet that a finger holds there is no field, but the sheet may come back.
        if (!_draftID || _typing.alpha == 0) return;
        _draftID = 0;
        _draftUnsent = NO;
        UIView *old = _typing;
        _typing = nil;
        [self putAway:old];
        return;
    }
    NSString *kind = textIn(field, @"kind");
    UIView<UITextInput> *view = [kind isEqual:@"text"] ? _draft : _line;
    CGRect frame = CGRectMake([field[@"x"] doubleValue], [field[@"y"] doubleValue], [field[@"w"] doubleValue], [field[@"h"] doubleValue]);
    frame = [self.view convertRect:frame fromView:_surface];
    if (!CGRectEqualToRect(view.frame, frame)) view.frame = frame;
    int32_t fieldID = [field[@"id"] intValue];
    if (fieldID != _draftID) {
        BOOL opening = !_draftID || view != _typing;
        UIView *old = view == _typing ? nil : _typing;
        _draftID = fieldID;
        _typing = view;
        if (view == _line) [_line take:kind];
        view.accessibilityLabel = textIn(field, @"label");
        NSData *text = take(_surface.handle, blood_ios_draft);
        NSString *said = text ? [[NSString alloc] initWithData:text encoding:NSUTF8StringEncoding] : @"";
        if (view == _line) _line.text = said; else _draft.text = said;
        view.hidden = NO;
        if (opening) [view becomeFirstResponder];
        // The new one has the keyboard by now, so it doesn't go down and up again.
        [self putAway:old];
        // Tells Blood how tall this text is.
        [self sendDraft];
    } else if (_draftUnsent) [self sendDraft];
}

- (void)putAway:(UIView *)view {
    [view resignFirstResponder];
    view.hidden = YES;
    if (view == _line) _line.text = @""; else if (view == _draft) _draft.text = @"";
}

- (void)sendDraft {
    if (!_draftID) return;
    BOOL line = _typing == _line;
    NSData *text = [(line ? _line.text : _draft.text) dataUsingEncoding:NSUTF8StringEncoding];
    CGFloat height = line ? 0 : ceil([_draft sizeThatFits:CGSizeMake(_draft.bounds.size.width, CGFLOAT_MAX)].height);
    _draftUnsent = ![_surface send:UI_EV_COMMIT mods:0 a:_draftID b:(int32_t)(MIN(height, 1000) * 16) text:text];
    [self wake];
}

- (void)textViewDidChange:(UITextView *)view { (void)view; [self sendDraft]; }

- (BOOL)textFieldShouldReturn:(UITextField *)field { (void)field; [self sendKey:UI_KEY_ENTER]; return NO; }

/// The keyboard went away by itself, such as with its own hide key.
- (void)textViewDidEndEditing:(UITextView *)view { [self ended:view]; }
- (void)textFieldDidEndEditing:(UITextField *)field { [self ended:field]; }
- (void)ended:(UIView *)view { if (_draftID && view == _typing) [self sendKey:UI_KEY_ESCAPE]; }

#pragma mark The last snapshot

- (NSURL *)snapshotURL {
    NSURL *folder = [NSFileManager.defaultManager URLsForDirectory:NSCachesDirectory inDomains:NSUserDomainMask].firstObject;
    return [folder URLByAppendingPathComponent:@"snapshot.json"];
}

/// What was on screen last time, if it came from this server.
- (NSDictionary *)savedSnapshot {
    id saved = jsonOf([NSData dataWithContentsOfURL:[self snapshotURL]]);
    if (![textIn(saved, @"server") isEqual:_server]) return nil;
    id snapshot = saved[@"snapshot"];
    return [snapshot isKindOfClass:NSDictionary.class] ? snapshot : nil;
}

/// Keeps the snapshot for the next cold start, without requests for secrets or what is in encrypted Things.
- (void)saveSnapshot {
    if (!_unsaved) return;
    NSMutableDictionary *snapshot = [NSJSONSerialization JSONObjectWithData:_unsaved options:NSJSONReadingMutableContainers error:nil];
    _unsaved = nil;
    if (![snapshot isKindOfClass:NSMutableDictionary.class]) return;
    for (NSMutableDictionary *session in [self rows:@"sessions" of:snapshot]) {
        // Only that there was one, so its row still says what it waits for.
        if ([session[@"secret"] isKindOfClass:NSDictionary.class]) session[@"asked_secret"] = @YES;
        [session removeObjectForKey:@"secret"];
    }
    for (NSMutableDictionary *thing in [self rows:@"things" of:snapshot]) {
        if ([textIn(thing, @"type") hasSuffix:@"-encrypted"]) [thing removeObjectForKey:@"toml"];
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"server": _server, @"snapshot": snapshot} options:0 error:nil];
    NSError *error = nil;
    if (![data writeToURL:[self snapshotURL] options:NSDataWritingAtomic | NSDataWritingFileProtectionComplete error:&error])
        NSLog(@"Cannot keep the snapshot: %@", error);
}

- (NSArray<NSMutableDictionary *> *)rows:(NSString *)key of:(NSDictionary *)snapshot {
    NSMutableArray *rows = [NSMutableArray array];
    id found = snapshot[key];
    if ([found isKindOfClass:NSArray.class]) for (id row in found) if ([row isKindOfClass:NSMutableDictionary.class]) [rows addObject:row];
    return rows;
}

- (void)forgetSnapshot {
    _etag = nil;
    _unsaved = nil;
    [NSFileManager.defaultManager removeItemAtURL:[self snapshotURL] error:nil];
}

#pragma mark The server

- (BOOL)hasToken { return keychainToken(_server).length > 0; }

/// Nil for a server that would get the token in the clear.
- (NSMutableURLRequest *)request:(NSString *)path {
    NSURL *url = isSafe(_server) ? [NSURL URLWithString:[_server stringByAppendingString:path]] : nil;
    if (!url) return nil;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    NSString *token = keychainToken(_server);
    if (token.length) [request setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
    // "Today" on a widget means today here.
    [request setValue:[NSString stringWithFormat:@"%ld", (long)(NSTimeZone.localTimeZone.secondsFromGMT / 60)] forHTTPHeaderField:@"X-UTC-Offset-Minutes"];
    return request;
}

/// The conversation on screen, or "".
- (NSString *)activeSession {
    NSData *found = _surface.handle ? take(_surface.handle, blood_ios_session) : nil;
    return found ? [[NSString alloc] initWithData:found encoding:NSUTF8StringEncoding] : @"";
}

/// `text` as one part of a path or a query.
- (NSString *)escaped:(NSString *)text {
    NSCharacterSet *plain = [NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"];
    return [text stringByAddingPercentEncodingWithAllowedCharacters:plain];
}

/// The server never redirects these, and following one could take the token to another host.
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request completionHandler:(void (^)(NSURLRequest *))follow {
    (void)session; (void)task; (void)response; (void)request;
    follow(nil);
}

- (void)read {
    if (!_introduced || !_timer) return;
    if (_reading) { _readAgain = YES; return; }
    if (_server.length && !isSafe(_server)) { [self offline:kUnsafe]; return; }
    NSString *active = [self activeSession];
    // Without a session the parameter is still there, so that none comes in full.
    NSMutableURLRequest *request = [self request:[@"/api/shell/snapshot?active=" stringByAppendingString:[self escaped:active]]];
    if (!request) return;
    _active = active;
    request.timeoutInterval = 15;
    if (_etag) [request setValue:_etag forHTTPHeaderField:@"If-None-Match"];
    __weak OneIOSController *weak = self;
    __block NSURLSessionTask *task = nil;
    task = [_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        OneIOSController *me = weak;
        // An answer from the server before this one is of no use.
        if (!me || me->_reading != task) return;
        me->_reading = nil;
        NSInteger status = error ? 0 : ((NSHTTPURLResponse *)response).statusCode;
        if (status == 304) {
            if (!me->_live) [me news:@{@"link": @"live"}];
            // Seconds on screen still count up.
            else if (blood_ios_busy(me->_surface.handle)) [me wake];
            me->_live = YES;
            me->_problem = nil;
        } else if (status == 200 && [me tell:data]) {
            me->_etag = [(NSHTTPURLResponse *)response valueForHTTPHeaderField:@"ETag"];
            BOOL first = !me->_live;
            me->_live = YES;
            me->_problem = nil;
            me->_unsaved = data;
            // The rest are kept when the app goes to the background.
            if (first) [me saveSnapshot];
        } else if (status == 401 || status == 403) {
            [me news:@{@"link": @"sign_in"}];
            me->_live = NO;
            me->_problem = nil;
        // The page says that it is offline, and why is for the server's own log.
        } else [me offline:status == 200 ? @"Couldn't read the server's answer" : @""];
        [me pace];
        if (me->_readAgain) { me->_readAgain = NO; [me read]; }
    }];
    _reading = task;
    [task resume];
}

/// Says each problem once, not on every poll.
- (void)offline:(NSString *)problem {
    [self news:problem.length && ![problem isEqual:_problem] ? @{@"link": @"offline", @"notice": problem} : @{@"link": @"offline"}];
    _problem = problem;
    _live = NO;
}

/// One at a time, so messages arrive in the order they were sent.
- (void)post {
    if (_posting || !_outbox.count) return;
    NSMutableURLRequest *request = [self request:@"/api/shell/action"];
    if (!request && _server.length) {
        // It can't go there, and must not wait for another server either.
        NSArray<NSData *> *stuck = [_outbox copy];
        [_outbox removeAllObjects];
        for (NSData *each in stuck) [self failed:each notice:kUnsafe unknown:NO];
    }
    if (!request) return;
    NSData *body = _outbox.firstObject;
    [_outbox removeObjectAtIndex:0];
    _sending = body;
    _posting = [self send:body with:request];
    [_posting resume];
}

- (void)postStop:(NSData *)body {
    NSMutableURLRequest *request = [self request:@"/api/shell/action"];
    if (!request) { [self failed:body notice:kUnsafe unknown:NO]; return; }
    NSURLSessionTask *task = [self send:body with:request];
    [_stops addObject:task];
    [task resume];
}

/// Asks iOS for time to finish something after the app leaves the screen. What it answers gives that time back.
static void (^moreTime(void))(void) {
    UIApplication *app = UIApplication.sharedApplication;
    __block UIBackgroundTaskIdentifier more = UIBackgroundTaskInvalid;
    void (^end)(void) = ^{
        UIBackgroundTaskIdentifier now = more;
        more = UIBackgroundTaskInvalid;
        if (now != UIBackgroundTaskInvalid) [app endBackgroundTask:now];
    };
    more = [app beginBackgroundTaskWithName:@"Send" expirationHandler:end];
    return end;
}

- (NSURLSessionTask *)send:(NSData *)body with:(NSMutableURLRequest *)request {
    request.HTTPMethod = @"POST";
    request.HTTPBody = body;
    request.timeoutInterval = 60;
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    // Someone who taps Allow and locks the phone still allowed it.
    void (^done)(void) = moreTime();
    __weak OneIOSController *weak = self;
    __block __weak NSURLSessionTask *sent = nil;
    NSURLSessionTask *task = [_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        // The next in line asks for its own time before this one's ends.
        [weak answered:sent body:body data:data status:error ? 0 : ((NSHTTPURLResponse *)response).statusCode];
        done();
    }];
    sent = task;
    return task;
}

- (void)answered:(NSURLSessionTask *)task body:(NSData *)body data:(NSData *)data status:(NSInteger)status {
    if (task && task == _posting) { _posting = nil; _sending = nil; }
    else if (task && [_stops containsObject:task]) [_stops removeObject:task];
    else return;
    // Blood may have shown a change that the server didn't make, so the next snapshot must come in full.
    _etag = nil;
    // One that was asked for before this can't say what came of it.
    [_reading cancel];
    _reading = nil;
    id answer = jsonOf(data);
    if (status >= 200 && status < 300) {
        NSString *page = textIn(answer, @"open"), *action = textIn(jsonOf(body), @"action"), *made = textIn(answer, @"id");
        if (page.length) [self open:page name:nil thing:nil];
        if (made.length && [action isEqual:@"session.new"]) [self news:@{@"created": made}];
        NSMutableDictionary *news = [@{@"done": [self sent:body]} mutableCopy];
        if ([action isEqual:@"workspace.new"]) news[@"made"] = made;
        [self news:news];
        if (_timer) [self readSoon];
    } else {
        NSString *notice = status == 401 ? @"Sign in first" : textIn(answer, @"error") ?: @"Couldn't reach the server";
        [self failed:body notice:notice unknown:status == 0];
        if (status == 401) [self news:@{@"link": @"sign_in"}];
    }
    [self read];
    [self post];
}

/// An action as Blood gave it, without the secret in it: Blood still has that, and it goes nowhere else.
- (NSDictionary *)sent:(NSData *)body {
    NSMutableDictionary *sent = [jsonOf(body) mutableCopy] ?: [NSMutableDictionary dictionary];
    [sent removeObjectForKey:@"value"];
    return sent;
}

/// Gives an action back to Blood, so nothing typed is lost. `unknown` says the server may have it all the same.
- (void)failed:(NSData *)body notice:(NSString *)notice unknown:(BOOL)unknown {
    if (notice) [_buzz notificationOccurred:UINotificationFeedbackTypeError];
    NSMutableDictionary *news = [@{@"unknown": @(unknown)} mutableCopy];
    news[@"failed"] = [self sent:body];
    news[@"notice"] = notice;
    [self news:news];
}

/// Gets one message with nothing cut, such as the output of a long build.
- (void)getMessage:(NSDictionary *)which {
    NSString *session = textIn(which, @"session"), *message = textIn(which, @"id");
    if (!session || !message) return;
    NSString *path = [NSString stringWithFormat:@"/api/shell/session/%@/message/%@", [self escaped:session], [self escaped:message]];
    NSMutableURLRequest *request = [self request:path];
    NSString *server = _server;
    __weak OneIOSController *weak = self;
    void (^say)(NSDictionary *) = ^(NSDictionary *found) {
        NSMutableDictionary *got = [@{@"session": session, @"id": message} mutableCopy];
        got[@"message"] = found;
        [weak news:@{@"message": got}];
    };
    if (!request) { say(nil); return; }
    request.timeoutInterval = 30;
    [[_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        OneIOSController *me = weak;
        if (!me || ![me->_server isEqual:server]) return;
        id found = !error && ((NSHTTPURLResponse *)response).statusCode == 200 ? jsonOf(data) : nil;
        say([found isKindOfClass:NSDictionary.class] ? found : nil);
    }] resume];
}

#pragma mark Pages and settings

/// Asks before something that is hard to undo. Only a yes goes back.
- (void)confirm:(NSDictionary *)question {
    if (self.presentedViewController || ![question isKindOfClass:NSDictionary.class] || !question[@"n"]) return;
    UIAlertController *sure = [UIAlertController alertControllerWithTitle:textIn(question, @"title") message:textIn(question, @"message") preferredStyle:UIAlertControllerStyleAlert];
    [sure addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:nil]];
    __weak OneIOSController *weak = self;
    BOOL danger = [question[@"danger"] isEqual:@YES];
    [sure addAction:[UIAlertAction actionWithTitle:textIn(question, @"button") style:danger ? UIAlertActionStyleDestructive : UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
        (void)action;
        OneIOSController *me = weak;
        if (danger && me) [me->_buzz notificationOccurred:UINotificationFeedbackTypeWarning];
        [me news:@{@"confirmed": question[@"n"]}];
    }]];
    [self presentViewController:sure animated:YES completion:nil];
}

/// A menu at the finger that asked for it, or right under the button at the end of the bar, where the page's name stays in sight.
- (void)choose:(NSDictionary *)menu {
    NSArray *choices = [menu isKindOfClass:NSDictionary.class] ? menu[@"choices"] : nil;
    if (self.presentedViewController || !menu[@"n"] || ![choices isKindOfClass:NSArray.class]) return;
    __weak OneIOSController *weak = self;
    NSMutableArray<UIAction *> *lines = [NSMutableArray array];
    [choices enumerateObjectsUsingBlock:^(id choice, NSUInteger i, BOOL *stop) {
        (void)stop;
        UIAction *line = [UIAction actionWithTitle:textIn(choice, @"label") image:[UIImage systemImageNamed:textIn(choice, @"symbol") ?: @""] identifier:nil handler:^(UIAction *action) {
            (void)action;
            [weak news:@{@"chosen": menu[@"n"], @"choice": @(i)}];
        }];
        if ([choice isKindOfClass:NSDictionary.class] && [choice[@"danger"] isEqual:@YES]) line.attributes = UIMenuElementAttributesDestructive;
        [lines addObject:line];
    }];
    // `nav_bar` in `screens.blood` is this high, and grows with the text but never shrinks.
    CGFloat bar = 52.0 * MAX(textScale(), 1.0);
    CGRect at = menu[@"x"] && menu[@"y"] ? CGRectMake([menu[@"x"] doubleValue], [menu[@"y"] doubleValue], 1, 1) : CGRectMake(_surface.bounds.size.width - 48, bar, 44, 1);
    _anchor.frame = [self.view convertRect:at fromView:_surface];
    // The page moves when the keyboard comes or goes, and a picture over it would stay behind as a second bubble.
    BOOL still = !_glide && !_draft.isFirstResponder && !_line.isFirstResponder && !_brink.layer.animationKeys.count;
    NSDictionary *lift = still && [menu[@"lift"] isKindOfClass:NSDictionary.class] ? menu[@"lift"] : nil;
    _anchor.onOpen = lift ? ^{ [weak lift:lift]; } : nil;
    _anchor.onEnd = ^{ [weak dropLifted]; };
    _anchor.menu = [UIMenu menuWithTitle:textIn(menu, @"title") ?: @"" children:lines];
    // UIKit looks for the button where the screen last had it, so its new place has to be there first.
    [CATransaction flush];
    [_anchor performPrimaryAction];
}

/// Shows what a menu is about over the page, a little larger and lighter.
- (void)lift:(NSDictionary *)at {
    [_lifted removeFromSuperview];
    CGRect box = CGRectMake([at[@"x"] doubleValue], [at[@"y"] doubleValue], [at[@"w"] doubleValue], [at[@"h"] doubleValue]);
    box = CGRectIntersection(box, _surface.bounds);
    UIView *picture = CGRectIsEmpty(box) ? nil : [_surface resizableSnapshotViewFromRect:box afterScreenUpdates:NO withCapInsets:UIEdgeInsetsZero];
    if (!picture) return;
    UIView *up = [[UIView alloc] initWithFrame:[self.view convertRect:box fromView:_surface]];
    up.userInteractionEnabled = NO;
    up.accessibilityElementsHidden = YES;
    up.clipsToBounds = YES;
    up.layer.cornerRadius = [at[@"r"] doubleValue];
    UIView *light = [[UIView alloc] initWithFrame:up.bounds];
    light.backgroundColor = [UIColor colorWithWhite:1 alpha:0.1];
    [up addSubview:picture];
    [up addSubview:light];
    [self.view insertSubview:up aboveSubview:_surface];
    _lifted = up;
    if (UIAccessibilityIsReduceMotionEnabled()) return;
    light.alpha = 0;
    CGFloat larger = 1 + 6 / MAX(box.size.width, box.size.height);
    [UIView animateWithDuration:0.25 delay:0 options:UIViewAnimationOptionCurveEaseOut animations:^{ light.alpha = 1; up.transform = CGAffineTransformMakeScale(larger, larger); } completion:nil];
}

- (void)dropLifted {
    UIView *up = _lifted;
    _lifted = nil;
    [UIView animateWithDuration:0.2 delay:0 options:UIViewAnimationOptionBeginFromCurrentState animations:^{ up.transform = CGAffineTransformIdentity; up.subviews.lastObject.alpha = 0; } completion:^(BOOL finished) { (void)finished; [up removeFromSuperview]; }];
}

/// Hands the text of a message to another app.
- (void)share:(NSString *)text {
    if (self.presentedViewController) return;
    [self presentViewController:[[UIActivityViewController alloc] initWithActivityItems:@[text] applicationActivities:nil] animated:YES completion:nil];
}

/// `name` and `thing` say which Thing the page is of, when it is one.
- (void)open:(NSString *)address name:(NSString *)name thing:(NSString *)thing {
    NSURL *url = [NSURL URLWithString:address ?: @"" relativeToURL:[NSURL URLWithString:_server]].absoluteURL;
    NSString *scheme = url.scheme.lowercaseString;
    if (!url.host.length || !([scheme isEqual:@"http"] || [scheme isEqual:@"https"])) { [self news:@{@"notice": @"That isn't a web address"}]; return; }
    if (self.presentedViewController || self.navigationController.topViewController != self) return;
    // A page of the server itself is a Thing's: "/s/<id>/~<ticket>/". The ticket lets the browser in, so the token stays here.
    NSArray<NSString *> *parts = url.pathComponents;
    BOOL ours = parts.count > 2 && [parts[1] isEqual:@"s"] && [url.absoluteString hasPrefix:[_server stringByAppendingString:@"/s/"]];
    NSString *shown = ours ? parts[2] : nil, *server = _server;
    __weak OneIOSController *weak = self;
    WebController *page = [[WebController alloc] initWithURL:url name:name];
    if (shown) page.renew = ^(void (^found)(NSURL *)) { [weak pageOf:shown on:server found:found]; };
    if (thing) page.remove = ^{ [weak news:@{@"remove": thing}]; };
    [self.navigationController pushViewController:page animated:YES];
}

/// Where a Thing's page is now, or nil. The ticket in the address ends with the server that gave it.
- (void)pageOf:(NSString *)thing on:(NSString *)server found:(void (^)(NSURL *))found {
    NSMutableURLRequest *request = [_server isEqual:server] ? [self request:@"/api/shell/snapshot?active="] : nil;
    if (!request) { found(nil); return; }
    request.timeoutInterval = 15;
    // The addresses in the last snapshot are as old as this one.
    _etag = nil;
    [[_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        id snapshot = !error && ((NSHTTPURLResponse *)response).statusCode == 200 ? jsonOf(data) : nil;
        id rows = [snapshot isKindOfClass:NSDictionary.class] ? snapshot[@"things"] : nil;
        NSURL *now = nil;
        if ([rows isKindOfClass:NSArray.class]) for (id row in rows) {
            if ([textIn(row, @"id") isEqual:thing]) now = [NSURL URLWithString:textIn(row, @"url") ?: @"" relativeToURL:[NSURL URLWithString:server]].absoluteURL;
        }
        found([now.absoluteString hasPrefix:[server stringByAppendingString:@"/s/"]] ? now : nil);
    }] resume];
}

- (void)configure { [self configureWith:_server token:@"" problem:nil]; }

/// `problem` is what was wrong with what was typed last time, which is all still there.
- (void)configureWith:(NSString *)server token:(NSString *)token problem:(NSString *)problem {
    if (self.presentedViewController) return;
    UIAlertController *form = [UIAlertController alertControllerWithTitle:@"Server & Token" message:problem preferredStyle:UIAlertControllerStyleAlert];
    NSString *now = _server;
    // iOS offers to save as a password what a secret field holds when it leaves the screen, whatever kind of field it says it
    // is. So the token is kept here, and the field is empty by then.
    __block NSString *secret = token;
    __weak UIAlertController *weakForm = form;
    void (^empty)(void) = ^{ if (weakForm.isBeingDismissed) weakForm.textFields.lastObject.text = @""; };
    [form addTextFieldWithConfigurationHandler:^(UITextField *field) {
        field.text = server;
        field.placeholder = kDefaultServer;
        field.keyboardType = UIKeyboardTypeURL;
        field.textContentType = UITextContentTypeURL;
        field.autocapitalizationType = UITextAutocapitalizationTypeNone;
        field.autocorrectionType = UITextAutocorrectionTypeNo;
        field.accessibilityLabel = @"Server";
        [field addAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; empty(); }] forControlEvents:UIControlEventEditingDidEnd];
    }];
    [form addTextFieldWithConfigurationHandler:^(UITextField *field) {
        field.text = token;
        field.placeholder = keychainToken(now).length ? @"Token (saved)" : @"Token";
        field.secureTextEntry = YES;
        // The keyboard shouldn't offer passwords either.
        field.textContentType = UITextContentTypeOneTimeCode;
        field.passwordRules = nil;
        field.autocapitalizationType = UITextAutocapitalizationTypeNone;
        field.autocorrectionType = UITextAutocorrectionTypeNo;
        field.spellCheckingType = UITextSpellCheckingTypeNo;
        field.accessibilityLabel = @"Token";
        [field addAction:[UIAction actionWithHandler:^(UIAction *action) { secret = ((UITextField *)action.sender).text; }] forControlEvents:UIControlEventEditingChanged];
        [field addAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; empty(); }] forControlEvents:UIControlEventEditingDidEnd];
    }];
    [form addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:nil]];
    UIAlertAction *save = [UIAlertAction actionWithTitle:@"Save" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
        (void)action;
        NSString *typed = weakForm.textFields[0].text ?: @"", *typedToken = secret ?: @"";
        NSString *wrong = [self useServer:typed token:typedToken];
        if (!wrong) return;
        [self->_buzz notificationOccurred:UINotificationFeedbackTypeError];
        dispatch_async(dispatch_get_main_queue(), ^{ [self configureWith:typed token:typedToken problem:wrong]; });
    }];
    [form addAction:save];
    form.preferredAction = save;
    [self presentViewController:form animated:YES completion:nil];
}

/// Nil, or why it can't be used.
- (NSString *)useServer:(NSString *)typed token:(NSString *)typedToken {
    NSString *server = serverFrom(typed);
    if (!server) return @"That isn't a server address";
    if (!isSafe(server)) return kUnsafe;
    NSString *token = [typedToken stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (token.length && !keychainSetToken(server, token)) return @"The Keychain didn't save the token";
    if (token.length || ![server isEqual:_server]) [self forgetSnapshot];
    NSData *cut = [server isEqual:_server] ? _sending : nil;
    [self dropRequests];
    if (![server isEqual:_server]) [self dropActions];
    _server = server;
    [self news:@{@"server": server, @"link": @"connecting", @"signed_in": @([self hasToken])}];
    // It was on its way to this same server, so the next snapshot says whether it got there.
    if (cut) [self failed:cut notice:nil unknown:YES];
    [self read];
    [self post];
    return nil;
}

/// Whatever is under way belongs to the server and token of before.
- (void)dropRequests {
    [self dropQuickReads];
    [_reading cancel];
    [_posting cancel];
    _reading = _posting = nil;
    _sending = nil;
    _readAgain = _live = NO;
    _problem = nil;
}

/// The server they were for is not this one any more.
- (void)dropActions {
    [_outbox removeAllObjects];
    NSSet<NSURLSessionTask *> *stops = [_stops copy];
    [_stops removeAllObjects];
    for (NSURLSessionTask *stop in stops) [stop cancel];
}

- (void)reconnect {
    [_reading cancel];
    _reading = nil;
    _readAgain = _live = NO;
    _etag = nil;
    // The same problem is worth saying again to someone who asked.
    _problem = nil;
    [self read];
    [self post];
}

- (void)signOut {
    if (self.presentedViewController) return;
    UIAlertController *sure = [UIAlertController alertControllerWithTitle:@"Sign out?" message:@"You need the token to sign in again." preferredStyle:UIAlertControllerStyleAlert];
    [sure addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:nil]];
    __weak OneIOSController *weak = self;
    [sure addAction:[UIAlertAction actionWithTitle:@"Sign out" style:UIAlertActionStyleDestructive handler:^(UIAlertAction *action) {
        (void)action;
        OneIOSController *me = weak;
        if (!me) return;
        [me->_buzz notificationOccurred:UINotificationFeedbackTypeWarning];
        if (!keychainSetToken(me->_server, nil)) { [me news:@{@"notice": @"The Keychain didn't let go of the token"}]; return; }
        [me dropRequests];
        [me dropActions];
        [me forgetSnapshot];
        [me news:@{@"signed_out": @YES}];
        [me read];
    }]];
    [self presentViewController:sure animated:YES completion:nil];
}
@end
