#import "OneIOSController.h"
#import "Alerts.h"
#import "BloodApp.h"
#import "DeviceKeys.h"
#import "Files.h"
#import "Keychain.h"
#import "Look.h"
#import "Server.h"
#import "WebAppHost.h"
#import "Words.h"
#import "mac/ui_abi.h"

// A dev build can start signed in. DevConfig.h is not in git:
//   #define ONE_DEV_SERVER @"https://one.example.com:8780"
//   #define ONE_DEV_TOKEN @"..."
#if DEBUG && __has_include("DevConfig.h")
#import "DevConfig.h"
#endif

/// While an agent works, its words should seem to be typed. Otherwise there is little to hear.
static const NSTimeInterval kBusySeconds = 0.6, kQuietSeconds = 2.5;
/// How long a list of pull requests holds. For each read the server asks the Git host, which only takes so many.
static const NSTimeInterval kPullsSeconds = 60;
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
/// How far under the top of its page a sheet starts, so that the page shows behind it, how much smaller and darker the page is there, and the
/// corners of both.
static const CGFloat kSheetGap = 10, kSheetShrink = 0.92, kSheetDim = 0.45, kSheetCorner = 20;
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
/// The same for a question, with JSON behind it.
static NSString *const kConfirm = @"one-ios:confirm:";
/// Followed by how many ms to wait before the next frame; see `WAKE_URL` there.
static NSString *const kWake = @"one-ios:wake:";
/// The same for a menu and for text to hand to another app; see `MENU_URL` and `SHARE_URL` there.
static NSString *const kMenu = @"one-ios:menu:", *const kShare = @"one-ios:share:";
/// The same for the page of an app, with what `openApp:` reads. A web address without any of these opens in Safari.
static NSString *const kPage = @"one-ios:page:";
/// The same for what to sign in with, for notifications to go on or off, and for text to pick some words from.
static NSString *const kSignIn = @"one-ios:sign-in:", *const kNotify = @"one-ios:notify:", *const kSelect = @"one-ios:select:";
/// The same for files to pick and upload, for a picture to load or to let go of, and for a file of the server to open; see `PICK_URL` there.
static NSString *const kPick = @"one-ios:pick:", *const kPicture = @"one-ios:picture:", *const kUnload = @"one-ios:unload:", *const kFile = @"one-ios:file:";
/// The same for what an invite is for, and for who takes it.
static NSString *const kInvite = @"one-ios:invite:", *const kJoin = @"one-ios:join:";
/// The same for a saved network to switch to, to remove or to rename; see `network:`.
static NSString *const kNetwork = @"one-ios:network:";
/// What `App.reads` asks for that is kept for the next cold start. The first also says whether the server takes the token.
static NSString *const kSnapshot = @"/api/shell/snapshot", *const kHome = @"/api/home", *const kChannels = @"/api/channels";
/// Where the saved networks are in the defaults.
static NSString *const kNetworks = @"one.networks";

/// The parts of BloodViewController's own view this needs. Its class is private, but these are its properties.
@protocol OneBloodSurface <NSObject>
@property(nonatomic, readonly) uint64_t handle;
@property(nonatomic, readonly) CADisplayLink *link;
@property(nonatomic, readonly) UiMetal *renderer;
- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text;
@end

/// Has a display link run at 120 frames a second where the screen can.
static void quicken(CADisplayLink *link) { link.preferredFrameRateRange = CAFrameRateRangeMake(60, 120, 120); }

/// What a menu hangs from. Blood draws what is there, so nobody sees or touches this.
@interface AnchorButton : UIButton
/// The menu comes up, and it goes again. The button is only there in between.
@property(nonatomic, copy) void (^onOpen)(void), (^onEnd)(void);
@end

@implementation AnchorButton
- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame])) return nil;
    self.showsMenuAsPrimaryAction = YES;
    // A button without a word is still a button to VoiceOver, unless it is hidden from it.
    self.isAccessibilityElement = NO;
    self.accessibilityElementsHidden = YES;
    self.hidden = YES;
    return self;
}
- (BOOL)pointInside:(CGPoint)point withEvent:(UIEvent *)event { (void)point; (void)event; return NO; }
- (void)contextMenuInteraction:(UIContextMenuInteraction *)menu willDisplayMenuForConfiguration:(UIContextMenuConfiguration *)what animator:(id<UIContextMenuInteractionAnimating>)animator {
    [super contextMenuInteraction:menu willDisplayMenuForConfiguration:what animator:animator];
    if (self.onOpen) self.onOpen();
}
- (void)contextMenuInteraction:(UIContextMenuInteraction *)menu willEndForConfiguration:(UIContextMenuConfiguration *)what animator:(id<UIContextMenuInteractionAnimating>)animator {
    [super contextMenuInteraction:menu willEndForConfiguration:what animator:animator];
    self.hidden = YES;
    if (self.onEnd) self.onEnd();
}
@end

/// The bar over a keyboard without a key that puts it away: Done at its end, and Clear at its start when there is a `clear`.
static UIToolbar *keyboardBar(id target, SEL done, SEL clear) {
    UIToolbar *bar = [[UIToolbar alloc] initWithFrame:CGRectMake(0, 0, 320, 44)];
    NSMutableArray<UIBarButtonItem *> *items = [NSMutableArray array];
    if (clear) [items addObject:[[UIBarButtonItem alloc] initWithTitle:@"Clear" style:UIBarButtonItemStylePlain target:target action:clear]];
    [items addObject:[[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemFlexibleSpace target:nil action:nil]];
    [items addObject:[[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemDone target:target action:done]];
    bar.items = items;
    [bar sizeToFit];
    return bar;
}

/// Holds the fields that iOS draws and cuts them off at its edges, so that one in an app's screen scrolls under the bar at the top like the
/// rest of the page. Only the fields themselves take touches.
@interface FieldsView : UIView
@end

@implementation FieldsView
- (UIView *)hitTest:(CGPoint)point withEvent:(UIEvent *)event {
    UIView *hit = [super hitTest:point withEvent:event];
    return hit == self ? nil : hit;
}
@end

/// A message while it is typed, or a field of an app for more than one line. Blood draws the box around it.
@interface DraftView : UITextView
@property(nonatomic, copy) void (^onSend)(void);
/// Whether there is a Done over the keyboard. Return starts a new line, and unlike a message a field of an app has no other way out.
@property(nonatomic) BOOL hasDone;
@end

@implementation DraftView
- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame textContainer:nil])) return nil;
    self.backgroundColor = UIColor.clearColor;
    self.textColor = grey(0xed);
    self.tintColor = grey(0xed);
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
- (void)setHasDone:(BOOL)hasDone {
    if (_hasDone == hasDone) return;
    _hasDone = hasDone;
    self.inputAccessoryView = hasDone ? keyboardBar(self, @selector(resignFirstResponder), NULL) : nil;
    [self reloadInputViews];
}
@end

/// The same for a name, a search or a secret, which are one line.
@interface LineField : UITextField
@end

@implementation LineField {
    /// Has a long secret run out at its left, where a dot would be cut in half.
    CAGradientLayer *_fade;
    /// Picks a day, instead of a keyboard.
    UIDatePicker *_days;
    BOOL _decimal;
}
- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame])) return nil;
    self.textColor = grey(0xed);
    self.tintColor = grey(0xed);
    self.hidden = YES;
    return self;
}
- (CGRect)textRectForBounds:(CGRect)bounds { return CGRectInset(bounds, 12, 0); }
- (CGRect)editingRectForBounds:(CGRect)bounds { return CGRectInset(bounds, 12, 0); }
- (void)layoutSubviews {
    [super layoutSubviews];
    CGFloat dot = [@"•" sizeWithAttributes:@{NSFontAttributeName: self.font ?: [UIFont systemFontOfSize:16]}].width, wide = self.bounds.size.width;
    BOOL cut = self.secureTextEntry && self.text.length * dot > wide - 24;
    if (!cut) { self.layer.mask = nil; return; }
    if (!_fade) {
        _fade = [CAGradientLayer layer];
        _fade.startPoint = CGPointMake(0, 0.5);
        _fade.endPoint = CGPointMake(1, 0.5);
        _fade.colors = @[(id)UIColor.clearColor.CGColor, (id)UIColor.clearColor.CGColor, (id)UIColor.blackColor.CGColor];
    }
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _fade.frame = self.bounds;
    _fade.locations = @[@0, @(22 / wide), @(42 / wide)];
    self.layer.mask = _fade;
    [CATransaction commit];
}
/// How a day is written, such as 2026-12-24, whatever the phone's own calendar is.
+ (NSDateFormatter *)dayFormat {
    static NSDateFormatter *format;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        format = [[NSDateFormatter alloc] init];
        format.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
        format.calendar = [NSCalendar calendarWithIdentifier:NSCalendarIdentifierGregorian];
        format.dateFormat = @"yyyy-MM-dd";
    });
    return format;
}
- (BOOL)picksDay { return _days != nil; }
/// What was typed, with a point in a number also where the keyboard has a comma.
- (NSString *)said {
    NSString *comma = NSLocale.currentLocale.decimalSeparator, *text = self.text ?: @"";
    return _decimal && comma.length ? [text stringByReplacingOccurrencesOfString:comma withString:@"."] : text;
}
- (void)setText:(NSString *)text {
    [super setText:text];
    if (_days) _days.date = [LineField.dayFormat dateFromString:text ?: @""] ?: NSDate.date;
}
- (void)write:(NSString *)text {
    self.text = text;
    [self sendActionsForControlEvents:UIControlEventEditingChanged];
}
- (void)dayPicked { [self write:[LineField.dayFormat stringFromDate:_days.date]]; }
- (void)clearDay { [self write:@""]; [self resignFirstResponder]; }
/// Whoever only looks at the day that the picker starts with means that one.
- (void)finish {
    if (_days && !self.text.length) [self dayPicked];
    [self resignFirstResponder];
}
/// Sets it up for "line", "name", "person", "email", "search", "url", "secret", "number", "decimal" or "date".
- (void)take:(NSString *)kind {
    BOOL number = [kind isEqual:@"number"], date = [kind isEqual:@"date"];
    _decimal = [kind isEqual:@"decimal"];
    _days = nil;
    if (date) {
        _days = [[UIDatePicker alloc] init];
        _days.datePickerMode = UIDatePickerModeDate;
        _days.preferredDatePickerStyle = UIDatePickerStyleWheels;
        [_days addTarget:self action:@selector(dayPicked) forControlEvents:UIControlEventValueChanged];
    }
    self.inputView = _days;
    self.inputAccessoryView = number || _decimal || date ? keyboardBar(self, @selector(finish), date ? @selector(clearDay) : NULL) : nil;
    // A day is picked and not typed, so there is no caret, and the page draws it as a person writes it.
    self.tintColor = self.textColor = date ? UIColor.clearColor : grey(0xed);
    BOOL secret = [kind isEqual:@"secret"], search = [kind isEqual:@"search"], name = [kind isEqual:@"name"], person = [kind isEqual:@"person"], email = [kind isEqual:@"email"], url = [kind isEqual:@"url"];
    BOOL exact = secret || search || name || person || email || url || number || _decimal || date;
    self.secureTextEntry = secret;
    self.keyboardType = url ? UIKeyboardTypeURL : email ? UIKeyboardTypeEmailAddress : number ? UIKeyboardTypeNumberPad : _decimal ? UIKeyboardTypeDecimalPad : UIKeyboardTypeDefault;
    // A key isn't a password or a code from a text message, so the keyboard shouldn't offer those.
    self.textContentType = nil;
    self.passwordRules = nil;
    self.autocorrectionType = exact ? UITextAutocorrectionTypeNo : UITextAutocorrectionTypeDefault;
    self.spellCheckingType = exact ? UITextSpellCheckingTypeNo : UITextSpellCheckingTypeDefault;
    self.autocapitalizationType = person ? UITextAutocapitalizationTypeWords : exact ? UITextAutocapitalizationTypeNone : UITextAutocapitalizationTypeSentences;
    self.smartQuotesType = UITextSmartQuotesTypeNo;
    self.smartDashesType = UITextSmartDashesTypeNo;
    self.smartInsertDeleteType = UITextSmartInsertDeleteTypeNo;
    self.returnKeyType = search ? UIReturnKeySearch : name ? UIReturnKeyDefault : url || person ? UIReturnKeyNext : UIReturnKeyDone;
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

/// Everything one of Blood's `out, cap` exports has to say, or nil.
static NSData *take(uint64_t handle, uint64_t (*from)(uint64_t, uint8_t *, size_t)) {
    uint64_t n = from(handle, NULL, 0);
    if (!n) return nil;
    NSMutableData *data = [NSMutableData dataWithLength:n];
    return from(handle, data.mutableBytes, data.length) == n ? data : nil;
}

static id jsonAfter(NSString *url, NSString *prefix) { return jsonOf([[url substringFromIndex:prefix.length] dataUsingEncoding:NSUTF8StringEncoding]); }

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

/// What a server is called until someone names it: `host:port` of what `serverFrom` made.
static NSString *hostOf(NSString *server) { return [server componentsSeparatedByString:@"://"].lastObject; }

@interface OneIOSController () <NSURLSessionTaskDelegate, UITextViewDelegate, UITextFieldDelegate, UIGestureRecognizerDelegate, UIScrollViewDelegate, UIDocumentInteractionControllerDelegate>
@end

@implementation OneIOSController {
    NSURL *_stateURL;
    UIView<OneBloodSurface> *_surface;
    NSString *_server;
    /// `_server` is new here and hasn't sent a snapshot yet, so its address may be a typo.
    BOOL _untried;
    /// What makes this phone a device of `_server`, once someone is signed in there; see `keys`.
    DeviceKeys *_keys;
    /// The server is being asked about this phone, and it was asked since the app was last opened; see `enroll`.
    BOOL _enrolling, _enrolled;
    /// Someone typed a token since. Only then does a phone that was revoked ask to be let in again.
    BOOL _newcomer;
    /// Someone asked to be let in again, and hears it when that doesn't work.
    BOOL _requested;
    NSURLSession *_session;
    NSTimer *_timer;
    CFRunLoopObserverRef _observer;
    /// What Blood wants to read now, what is on its way of that, what Blood last heard of each, and what the server called that, so it can
    /// answer that nothing changed. All by path.
    NSArray<NSString *> *_reads;
    NSMutableDictionary<NSString *, NSURLSessionTask *> *_reading;
    NSMutableDictionary<NSString *, NSData *> *_told;
    NSMutableDictionary<NSString *, NSString *> *_etags;
    /// When each was answered last.
    NSMutableDictionary<NSString *, NSNumber *> *_heardAt;
    /// What isn't on disk yet of what is kept there, by path without the query.
    NSMutableDictionary<NSString *, NSData *> *_unsaved;
    /// Requests as `App.request` writes them, the one that `_posting` sends, and those on their way that never wait for it.
    NSMutableArray<NSDictionary *> *_outbox;
    NSURLSessionTask *_posting;
    NSDictionary *_sending;
    NSMutableSet<NSURLSessionTask *> *_apart;
    BOOL _introduced, _live;
    /// Google's page is open in Safari, so the first look after that must come in full.
    BOOL _atGoogle;
    NSString *_problem;
    /// `_drag` only watches how fast a page moves when the finger lets go. Blood's own view scrolls it.
    /// `_edge` slides a page away to the right, and `_lower` a sheet down.
    UIPanGestureRecognizer *_edge, *_lower, *_slide, *_drag;
    /// Takes the tap that stops a page, so it presses nothing.
    UITapGestureRecognizer *_halt;
    /// Opens the menu of what the finger stays on, such as a message or an icon.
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
    /// How many sheets are open. While there is one, `_ceiling` keeps the surface under the top of the page behind it, and `_behind` has a picture of
    /// that page.
    uint32_t _sheets;
    NSLayoutConstraint *_ceiling;
    UIView *_behind;
    /// The sheet that closes, while it slides down.
    UIView *_sinking;
    /// The heights that Blood last heard about; see `home_room` in `screens.blood`.
    CGFloat _fullHeight, _homeHeight;
    /// Waits for the frame after the new page was drawn at `_turnDrawn`, and which way that page comes in.
    CADisplayLink *_turnLink;
    CFTimeInterval _turnDrawn;
    uint32_t _turnWay;
    ShieldView *_shield;
    /// Where in a page this is, at the right edge while it scrolls.
    UIView *_thumb;
    /// What all of those are in.
    FieldsView *_fields;
    DraftView *_draft;
    LineField *_line;
    /// For a secret, and there only while one is typed. iOS goes on offering passwords in a field that once held one, so `_line` never does.
    LineField *_secret;
    /// The one of those that is typed in.
    UIView<UITextInput> *_typing;
    /// Which text `_typing` was given, or 0 while it's away; see `phone_field` in `phone.blood`.
    int32_t _draftID;
    /// Blood wasn't there to take the last thing typed.
    BOOL _draftUnsent;
    /// Goes up when the server or the token changes. What was asked for before that is of no use then.
    NSUInteger _visit;
    /// Picks files while it is open, and shows the last one that was opened.
    FilePicker *_picker;
    UIDocumentInteractionController *_opened;
}

- (instancetype)initWithStateURL:(NSURL *)url {
    if (!(self = [super initWithSnapshotURL:url])) return nil;
    _stateURL = url;
    _outbox = [NSMutableArray array];
    _apart = [NSMutableSet set];
    _reading = [NSMutableDictionary dictionary];
    _told = [NSMutableDictionary dictionary];
    _etags = [NSMutableDictionary dictionary];
    _heardAt = [NSMutableDictionary dictionary];
    _unsaved = [NSMutableDictionary dictionary];
    // Blood keeps the address, so there is one copy of it.
    _server = textIn(jsonOf([NSData dataWithContentsOfURL:url]), @"server") ?: @"";
#if defined(ONE_DEV_SERVER) && defined(ONE_DEV_TOKEN)
    if (!_server.length) _server = serverFrom(ONE_DEV_SERVER) ?: @"";
    // The Keychain outlives a reinstall, so the token in the build always replaces an older one.
    if ([_server isEqual:serverFrom(ONE_DEV_SERVER)]) keychainSetToken(_server, ONE_DEV_TOKEN);
#endif
    [self addNetwork:_server];
    return self;
}

- (UIStatusBarStyle)preferredStatusBarStyle { return UIStatusBarStyleLightContent; }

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
    _fields = [[FieldsView alloc] initWithFrame:self.view.bounds];
    _fields.clipsToBounds = YES;
    [self.view addSubview:_fields];
    _draft = [[DraftView alloc] initWithFrame:CGRectZero];
    _draft.delegate = self;
    [_fields addSubview:_draft];
    _line = [self addLine];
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
    // Blood gives the view behind it the colour of a sheet, but around one it is dark.
    _top.backgroundColor = UIColor.blackColor;
    [self.view insertSubview:_top atIndex:0];
    _bump = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight];
    _buzz = [[UINotificationFeedbackGenerator alloc] init];

    NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    config.HTTPShouldSetCookies = NO;
    config.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:NSOperationQueue.mainQueue];

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    for (NSString *name in @[UIContentSizeCategoryDidChangeNotification, UIAccessibilityBoldTextStatusDidChangeNotification, UIAccessibilityDarkerSystemColorsStatusDidChangeNotification])
        [nc addObserver:self selector:@selector(textChanged) name:name object:nil];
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
    Alerts.shared.changed = ^(NSString *state) {
        OneIOSController *me = weak;
        if (!me) return;
        // The next list of channels counts as new, so the badge is right at once.
        [me->_told removeAllObjects];
        [me news:@{@"notify": state}];
    };
    Alerts.shared.opened = ^(NSString *channel) { [weak openChannel:channel]; };
    [Alerts.shared follow:_server];
    [self start];
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    // Only one that isn't at its own top hears about the tap.
    CGSize size = _top.bounds.size;
    _top.contentSize = CGSizeMake(size.width, size.height * 2);
    _top.contentOffset = CGPointMake(0, size.height / 2);
    [self followKeyboard];
    [self measure];
}

/// The phone was turned. Blood draws everything anew for the other width, but a picture of the page as it was fits nowhere.
- (void)viewWillTransitionToSize:(CGSize)size withTransitionCoordinator:(id<UIViewControllerTransitionCoordinator>)coordinator {
    [super viewWillTransitionToSize:size withTransitionCoordinator:coordinator];
    [self stopCoasting];
    [self endTurn];
    [self hideThumb];
    [self dropLifted];
    [coordinator animateAlongsideTransition:^(id<UIViewControllerTransitionCoordinatorContext> context) {
        (void)context;
        uint32_t sheets = self->_sheets;
        if (!sheets) return;
        self->_sheets = 0;
        [self setSheets:sheets over:nil];
    } completion:nil];
}

/// Tells Blood how high its surface is without a keyboard, and how much of that the home bar lies over: lists run under it.
- (NSDictionary *)heights {
    UIEdgeInsets safe = self.view.safeAreaInsets;
    _fullHeight = lrint(self.view.bounds.size.height - safe.top - _ceiling.constant);
    _homeHeight = lrint(safe.bottom);
    return @{@"full_h": @(_fullHeight), @"home_h": @(_homeHeight)};
}
- (void)measure {
    CGFloat full = _fullHeight, home = _homeHeight;
    NSDictionary *now = [self heights];
    if (_introduced && (full != _fullHeight || home != _homeHeight)) [self news:now];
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
        if (each.firstItem == _surface && each.firstAttribute == NSLayoutAttributeTop) _ceiling = each;
    }
    // Without a keyboard the surface goes down to the end of the screen, behind the home bar.
    self.view.keyboardLayoutGuide.usesBottomSafeArea = NO;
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
    _enrolled = NO;
    // Blood counts on from here, but its clock stands still while the phone sleeps.
    if (_introduced) [self news:[self clock]];
    if (_atGoogle) { _atGoogle = NO; [self readAnew]; } else [self read];
}

- (void)stop {
    [_timer invalidate];
    _timer = nil;
    [self stopCoasting];
    // A finger still on a row gets no more say in it.
    if (_slide.state == UIGestureRecognizerStateBegan || _slide.state == UIGestureRecognizerStateChanged) { _slide.enabled = NO; _slide.enabled = YES; }
    [self dropQuickReads];
    [self keep];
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
        [me read];
    }];
}

/// Asks more often while an agent works.
- (void)pace {
    if (!_timer || !_surface.handle) return;
    NSTimeInterval seconds = blood_ios_busy(_surface.handle) ? kBusySeconds : kQuietSeconds;
    if (_timer.timeInterval != seconds) [self poll:seconds];
}

/// The time here, and how far that is ahead of UTC.
- (NSDictionary *)clock { return @{@"now": @((long long)(NSDate.date.timeIntervalSince1970 * 1000)), @"zone": @(NSTimeZone.localTimeZone.secondsFromGMT)}; }

/// An agent often answers a moment after an action, so this looks again before the next poll is due.
- (void)readSoon {
    [self dropQuickReads];
    for (NSNumber *delay in @[@1.0, @2.5]) [self performSelector:@selector(read) withObject:nil afterDelay:delay.doubleValue];
}

- (void)dropQuickReads { [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(read) object:nil]; }

#pragma mark Blood

- (void)wake { if (_timer) _surface.link.paused = NO; }

/// Hands JSON to Blood and asks for a frame. NO when Blood can't read it.
- (BOOL)tell:(NSData *)json {
    if (!_surface.handle || !blood_ios_set_world(_surface.handle, json.bytes, json.length)) return NO;
    [self wake];
    return YES;
}

- (BOOL)news:(NSDictionary *)host { return [self tell:[NSJSONSerialization dataWithJSONObject:@{@"host": host} options:0 error:nil]]; }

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
            @"server": _server, @"signed_in": @([self hasToken]), @"notify": Alerts.shared.state,
            @"version": [NSString stringWithFormat:@"%@ (%@)", info[@"CFBundleShortVersionString"], info[@"CFBundleVersion"]],
        } mutableCopy];
        for (NSDictionary *more in @[[self clock], [self textLook], [self heights], [self device]]) [host addEntriesFromDictionary:more];
        host[@"networks"] = [self networks];
        if (_server.length) host[@"link"] = [self hasToken] ? @"connecting" : @"sign_in";
        [self news:host];
        NSDictionary *kept = [self kept];
        for (NSString *path in kept) [self news:@{@"cached": @{@"path": path, @"json": kept[path]}}];
        [self read];
    }
    BOOL asked = NO;
    for (NSData *data; (data = take(handle, blood_ios_take_action));) {
        NSDictionary *request = jsonOf(data);
        if (![request isKindOfClass:NSDictionary.class]) continue;
        [self feel:request];
        asked = YES;
        // Such as a stop, which is of no use behind something slow.
        if ([request[@"apart"] isEqual:@YES]) [self postApart:request]; else [_outbox addObject:request];
    }
    if (asked) { [self post]; [self pace]; }
    uint32_t way = blood_ios_turn(handle);
    if (way) [self turn:way];
    // Without any motion there is no turn.
    else if (!_leaving && !_turning && blood_ios_sheets(handle) != _sheets) [self setSheets:blood_ios_sheets(handle) over:nil];
    [self showThumb];
    [self placeDraft];
    // Another page or channel needs something else, and its first read can't wait for a poll.
    if (_reads && ![_reads isEqual:[self wanted]]) [self read];
    for (NSData *data; (data = take(handle, blood_ios_take_url));) {
        NSString *url = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        dispatch_async(dispatch_get_main_queue(), ^{
            if ([url isEqual:@"one-ios:reconnect"]) [self reconnect];
            else if ([url isEqual:@"one-ios:sign-out"]) [self signOut];
            else if ([url hasPrefix:kSignIn]) [self signIn:jsonAfter(url, kSignIn)];
            else if ([url hasPrefix:kInvite]) [self seeInvite:jsonAfter(url, kInvite)];
            else if ([url hasPrefix:kJoin]) [self join:jsonAfter(url, kJoin)];
            else if ([url hasPrefix:kNetwork]) [self network:jsonAfter(url, kNetwork)];
            else if ([url isEqual:@"one-ios:google"]) [self signInAtGoogle];
            else if ([url isEqual:@"one-ios:renew"]) [self requestAccess];
            else if ([url isEqual:@"one-ios:reread"]) [self readAnew];
            else if ([url hasPrefix:kNotify]) [Alerts.shared turn:[url hasSuffix:@"on"]];
            else if ([url hasPrefix:kSelect]) [self select:jsonAfter(url, kSelect)];
            else if ([url hasPrefix:kConfirm]) [self confirm:jsonAfter(url, kConfirm)];
            else if ([url hasPrefix:kMenu]) [self choose:jsonAfter(url, kMenu)];
            else if ([url hasPrefix:kShare]) [self share:[url substringFromIndex:kShare.length]];
            else if ([url hasPrefix:kPick]) [self pick:jsonAfter(url, kPick)];
            else if ([url hasPrefix:kPicture]) [self loadPicture:jsonAfter(url, kPicture)];
            else if ([url hasPrefix:kUnload]) ui_metal_release_image(self->_surface.renderer, (uint32_t)[url substringFromIndex:kUnload.length].integerValue);
            else if ([url hasPrefix:kFile]) [self openFile:jsonAfter(url, kFile)];
            else if ([url isEqual:@"one-ios:halt"]) [self stopCoasting];
            else if ([url hasPrefix:kWake]) [self performSelector:@selector(wake) withObject:nil afterDelay:[url substringFromIndex:kWake.length].doubleValue / 1000];
            else if ([url hasPrefix:kPage]) [self openApp:jsonAfter(url, kPage)];
            else if ([url isEqual:@"one-ios:bump"]) [self->_bump impactOccurred];
            else if ([url hasPrefix:kCopy]) { UIPasteboard.generalPasteboard.string = [url substringFromIndex:kCopy.length]; [self->_bump impactOccurred]; UIAccessibilityPostNotification(UIAccessibilityAnnouncementNotification, @"Copied"); }
            else [self openInSafari:url];
        });
    }
}

/// A light tap under the finger for what a person sends, stops, allows or takes back. The first part of a `key` says what it is.
- (void)feel:(NSDictionary *)request {
    NSString *what = [textIn(request, @"key") componentsSeparatedByString:@"/"].firstObject;
    if ([@[@"channel", @"send", @"answer", @"approve", @"stop", @"grant", @"secret", @"undo"] containsObject:what ?: @""]) [_bump impactOccurred];
}

/// Slides from the page on screen to the one Blood hasn't drawn yet. An opened page comes in from the right over the
/// old one, and a closed one leaves the same way. A sheet does it from below.
- (void)turn:(uint32_t)way {
    // What is on screen while pages slide is half of two, so that slide ends before the picture is taken.
    BOOL sliding = _turning != nil;
    [self endTurn];
    // A second tap was meant for the page that goes, so the new one takes none yet.
    _shield.until = CACurrentMediaTime() + kTurnDeaf;
    uint32_t sheets = blood_ios_sheets(_surface.handle);
    BOOL still = UIAccessibilityIsReduceMotionEnabled();
    UIView *old = _leaving || !self.view.window ? nil : [self.view snapshotViewAfterScreenUpdates:sliding];
    if (!old || still) { [self setSheets:sheets over:old]; [self wake]; return; }
    old.userInteractionEnabled = NO;
    old.accessibilityElementsHidden = YES;
    // Only the sheet itself goes down.
    if (way == kTurnDown && _sheets) _sinking = [self sheetPicture:sliding];
    _turning = old;
    [self.view addSubview:old];
    [self hideThumb];
    // Metal doesn't wait for the rest of the screen, so the new page would show for a frame before its cover does.
    [CATransaction flush];
    // The first sheet has the page it opens over behind it. The next one lies over the first, in the same place.
    BOOL first = way == kTurnUp && sheets && !_sheets;
    [self setSheets:sheets over:first ? [self.view snapshotViewAfterScreenUpdates:NO] : nil];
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
    UIView *goes = old;
    if (sheet && closes && _sinking) {
        // The new page is drawn by now, so the picture that covered it can go.
        [self.view addSubview:_sinking];
        [old removeFromSuperview];
        goes = _sinking;
    } else if (!closes) [self.view insertSubview:old belowSubview:_surface];
    [CATransaction begin];
    [CATransaction setCompletionBlock:^{ if (self->_turning == old) [self endTurn]; }];
    NSString *way = sheet ? @"transform.translation.y" : @"transform.translation.x";
    if (sheet && closes) {
        // The page behind comes forward again.
        if (!_sheets) {
            CGFloat high = _surface.bounds.size.height;
            _surface.layer.cornerRadius = kSheetCorner;
            _surface.clipsToBounds = YES;
            [self move:_surface along:@"transform.scale" from:kSheetShrink to:1];
            [self move:_surface along:way from:-high * (1 - kSheetShrink) / 2 to:0];
            [self move:_surface along:@"opacity" from:kSheetDim to:1];
        }
    } else [self move:_surface along:way from:closes ? under : far to:0];
    if (!sheet || closes) [self move:goes along:way from:0 to:closes ? far : under];
    if (sheet && !closes) {
        // `_behind` has the same picture, and goes back while the sheet comes.
        if (_behind && _sheets == 1) {
            [old removeFromSuperview];
            [self move:_behind along:@"transform.scale" from:1 to:kSheetShrink];
            [self move:_behind.subviews.firstObject along:@"opacity" from:1 to:kSheetDim];
        }
        // What is typed in lies over the surface, and comes up with it.
        if (_typing) [self move:_typing along:way from:far to:0];
    }
    [CATransaction commit];
}

/// The outline of a sheet, which shows where it ends.
- (void)edge:(UIView *)sheet {
    sheet.layer.cornerRadius = kSheetCorner;
    sheet.layer.cornerCurve = kCACornerCurveContinuous;
    sheet.layer.maskedCorners = kCALayerMinXMinYCorner | kCALayerMaxXMinYCorner;
    sheet.clipsToBounds = YES;
}

/// Where the page is that a sheet opens over.
- (CGRect)pageRect {
    CGSize size = self.view.bounds.size;
    UIEdgeInsets safe = self.view.safeAreaInsets;
    return CGRectMake(safe.left, safe.top, size.width - safe.left - safe.right, size.height - safe.top);
}

/// Makes the surface as high as a page or a sheet is. `page` is a picture of the whole screen from before the first sheet, or nil.
- (void)setSheets:(uint32_t)sheets over:(UIView *)page {
    BOOL was = _sheets > 0, now = sheets > 0;
    _sheets = sheets;
    if (was == now) return;
    _ceiling.constant = now ? kSheetGap : 0;
    [_behind removeFromSuperview];
    _behind = nil;
    if (now) {
        CGRect at = [self pageRect];
        // It shrinks towards the middle of its top.
        _behind = [[UIView alloc] init];
        _behind.layer.anchorPoint = CGPointMake(0.5, 0);
        _behind.bounds = CGRectMake(0, 0, at.size.width, at.size.height);
        _behind.center = CGPointMake(CGRectGetMidX(at), at.origin.y);
        _behind.transform = CGAffineTransformMakeScale(kSheetShrink, kSheetShrink);
        _behind.backgroundColor = grey(0x1c);
        _behind.userInteractionEnabled = NO;
        _behind.accessibilityElementsHidden = YES;
        [self edge:_behind];
        _behind.layer.borderWidth = 1;
        _behind.layer.borderColor = grey(0x29).CGColor;
        UIView *picture = page ?: [[UIView alloc] init];
        picture.frame = CGRectMake(-at.origin.x, -at.origin.y, self.view.bounds.size.width, self.view.bounds.size.height);
        picture.alpha = kSheetDim;
        [_behind addSubview:picture];
        [self.view insertSubview:_behind belowSubview:_surface];
    }
    [self shapeSurface];
    [UIView performWithoutAnimation:^{ [self.view layoutIfNeeded]; }];
    [self measure];
}

- (void)shapeSurface {
    if (_sheets) { [self edge:_surface]; return; }
    _surface.layer.cornerRadius = 0;
    _surface.clipsToBounds = NO;
}

/// A picture of the sheet on screen, down to the end of the screen, also where the keyboard was.
- (UIView *)sheetPicture:(BOOL)updated {
    CGRect at = _surface.frame;
    UIView *shown = [self.view resizableSnapshotViewFromRect:at afterScreenUpdates:updated withCapInsets:UIEdgeInsetsZero];
    if (!shown) return nil;
    UIView *sheet = [[UIView alloc] initWithFrame:CGRectMake(at.origin.x, at.origin.y, at.size.width, self.view.bounds.size.height - at.origin.y)];
    sheet.backgroundColor = grey(0x16);
    sheet.userInteractionEnabled = NO;
    sheet.accessibilityElementsHidden = YES;
    [sheet addSubview:shown];
    [self edge:sheet];
    return sheet;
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
    [_sinking removeFromSuperview];
    _sinking = nil;
    for (UIView *view in [@[_surface] arrayByAddingObjectsFromArray:[self fields]]) for (NSString *path in @[@"transform.translation.x", @"transform.translation.y", @"transform.scale", @"opacity"]) [view.layer removeAnimationForKey:path];
    [_behind.layer removeAllAnimations];
    [_behind.subviews.firstObject.layer removeAllAnimations];
    [self shapeSurface];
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

/// A swipe back starts at the left edge, when there is something to go back to. Everywhere else, and at the edge when there is nothing to go back to,
/// a sideways finger slides what is too wide or turns the pages of Home.
- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gesture shouldReceiveTouch:(UITouch *)touch {
    // Every recognizer is asked before the view hears of the touch, so this is the first moment to stop a page.
    _touched = [touch locationInView:self.view];
    if (_coast) {
        [self stopCoasting];
        // Only what moves is caught by the finger. The bar at the top and the buttons under a page stand still, so a tap there is meant for them.
        CGPoint at = [touch locationInView:_surface];
        if (_surface.handle && blood_ios_coasts(_surface.handle, (int32_t)lrint(at.x * 16), (int32_t)lrint(at.y * 16))) _haltedAt = touch.timestamp;
    }
    if (gesture == _halt) return touch.view == _surface && touch.timestamp == _haltedAt;
    if (gesture == _drag) return touch.view == _surface;
    BOOL edge = _touched.x < self.view.safeAreaInsets.left + kEdge && _surface.handle && blood_ios_deep(_surface.handle);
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
    // The page behind the only sheet is there already, as a picture.
    BOOL last = down && _sheets == 1 && _behind;
    CGSize size = self.view.bounds.size;
    CGPoint moved = [swipe translationInView:self.view], speeds = [swipe velocityInView:self.view];
    CGFloat far = down ? size.height : size.width, by = MIN(MAX(down ? moved.y : moved.x, 0), far);
    void (^put)(CGFloat) = ^(CGFloat n) {
        self->_leaving.transform = CGAffineTransformMakeTranslation(down ? 0 : n, down ? n : 0);
        if (!last) return;
        CGFloat part = n / far, scale = kSheetShrink + (1 - kSheetShrink) * part;
        self->_behind.transform = CGAffineTransformMakeScale(scale, scale);
        self->_behind.subviews.firstObject.alpha = kSheetDim + (1 - kSheetDim) * part;
    };
    if (swipe.state == UIGestureRecognizerStateBegan) {
        [self dropDrag];
        BOOL sliding = _turning != nil;
        [self endTurn];
        [self hideThumb];
        // A sheet that comes back still has its keyboard, so that stays until the sheet is gone.
        if (!down) [self.view endEditing:YES];
        // The picture has what was typed, but a caret that stands still in it is no caret.
        if (down) for (UIView *field in [self fields]) field.tintColor = UIColor.clearColor;
        BOOL updated = sliding || (down && _typing);
        _leaving = down ? [self sheetPicture:updated] : [self.view snapshotViewAfterScreenUpdates:updated];
        if (down) _typing.alpha = 0;
        else { _leaving.layer.shadowOpacity = 0.6f; _leaving.layer.shadowRadius = 12; }
        [self.view addSubview:_leaving];
        if (last) _surface.alpha = 0;
        // Blood's frames go out on their own, so the picture has to be up before what lies beneath is drawn.
        [CATransaction flush];
        if (!last) [self news:@{@"peek": @YES}];
    }
    if (!_leaving) return;
    if (swipe.state == UIGestureRecognizerStateBegan || swipe.state == UIGestureRecognizerStateChanged) { put(by); return; }
    CGFloat speed = down ? speeds.y : speeds.x;
    BOOL gone = swipe.state == UIGestureRecognizerStateEnded && speed > -200 && (by > far * (down ? 0.25 : 0.4) || speed > 600);
    CGFloat left = gone ? far - by : by;
    NSTimeInterval time = UIAccessibilityIsReduceMotionEnabled() ? 0 : MIN(MAX(left / MAX(fabs(speed), 900), 0.08), 0.3);
    [UIView animateWithDuration:time delay:0 options:UIViewAnimationOptionCurveEaseOut animations:^{
        put(gone ? far : 0);
    } completion:^(BOOL finished) {
        (void)finished;
        UIView *behind = last && gone ? self->_behind : nil;
        if (gone || !last) [self news:gone ? @{@"back": @YES} : @{@"peek": @NO}];
        if (behind) {
            // It is the page now, until the page itself is drawn under it.
            self->_behind = nil;
            [self.view insertSubview:behind aboveSubview:self->_surface];
            behind.layer.cornerRadius = behind.layer.borderWidth = 0;
        }
        self->_surface.alpha = 1;
        if (gone && down) [self setSheets:blood_ios_sheets(self->_surface.handle) over:nil];
        // The picture stays until Blood has drawn what goes in its place.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 15), dispatch_get_main_queue(), ^{
            [behind removeFromSuperview];
            [self->_leaving removeFromSuperview];
            self->_leaving = nil;
            for (UIView *field in [self fields]) { field.alpha = 1; field.tintColor = grey(0xed); }
        });
    }];
}

- (void)sendKey:(int32_t)key { [_surface send:kKeyEvent mods:0 a:key b:0 text:nil]; }

/// The fields that iOS draws look like the words around them.
- (UIFont *)fieldFont { return [UIFont systemFontOfSize:16 * textScale() weight:UIAccessibilityIsBoldTextEnabled() ? UIFontWeightMedium : UIFontWeightRegular]; }
- (void)setFonts { _draft.font = _line.font = _secret.font = [self fieldFont]; }

/// Puts `said` in the text view. The lines of a field of an app are as far apart as Blood draws them, with the words in the middle of each.
- (void)showDraft:(NSString *)said inPage:(BOOL)inPage {
    UIFont *font = [self fieldFont];
    NSMutableDictionary<NSAttributedStringKey, id> *look = [@{NSFontAttributeName: font, NSForegroundColorAttributeName: grey(0xed)} mutableCopy];
    if (inPage) {
        NSMutableParagraphStyle *lines = [[NSMutableParagraphStyle alloc] init];
        lines.minimumLineHeight = lines.maximumLineHeight = font.pointSize * 1.5;
        look[NSParagraphStyleAttributeName] = lines;
        look[NSBaselineOffsetAttributeName] = @((lines.minimumLineHeight - font.lineHeight) / 2);
    }
    _draft.attributedText = [[NSAttributedString alloc] initWithString:said attributes:look];
    _draft.typingAttributes = look;
}

- (NSArray<UIView *> *)fields { return _secret ? @[_draft, _line, _secret] : @[_draft, _line]; }

- (LineField *)addLine {
    LineField *line = [[LineField alloc] initWithFrame:CGRectZero];
    line.delegate = self;
    line.font = [self fieldFont];
    [line addTarget:self action:@selector(sendDraft) forControlEvents:UIControlEventEditingChanged];
    [_fields addSubview:line];
    return line;
}

/// How the phone's owner wants text, for Blood to draw it so.
- (NSDictionary *)textLook { return @{@"text_scale": @(textScale()), @"bold": @(UIAccessibilityIsBoldTextEnabled()), @"sharp": @(UIAccessibilityDarkerSystemColorsEnabled())}; }

- (void)textChanged {
    [self setFonts];
    if (_introduced) [self news:[self textLook]];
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
    if ([kind isEqual:@"secret"] && !_secret) _secret = [self addLine];
    LineField *line = [kind isEqual:@"text"] ? nil : [kind isEqual:@"secret"] ? _secret : _line;
    UIView<UITextInput> *view = line ?: _draft;
    CGRect frame = CGRectMake([field[@"x"] doubleValue], [field[@"y"] doubleValue], [field[@"w"] doubleValue], [field[@"h"] doubleValue]);
    // A field of an app only shows in the part of the page that scrolls, and any other one on the whole screen.
    NSDictionary *page = [field[@"page"] isKindOfClass:NSDictionary.class] ? field[@"page"] : nil;
    CGRect room = self.view.bounds;
    if (page) room = [self.view convertRect:CGRectMake(0, [page[@"y"] doubleValue], _surface.bounds.size.width, [page[@"h"] doubleValue]) fromView:_surface];
    if (!CGRectEqualToRect(_fields.frame, room)) _fields.frame = room;
    frame = [_fields convertRect:frame fromView:_surface];
    if (!CGRectEqualToRect(view.frame, frame)) view.frame = frame;
    if (!line) _draft.hasDone = page != nil;
    int32_t fieldID = [field[@"id"] intValue];
    if (fieldID != _draftID) {
        BOOL opening = !_draftID || view != _typing;
        UIView *old = view == _typing ? nil : _typing;
        _draftID = fieldID;
        _typing = view;
        [line take:kind];
        view.accessibilityLabel = textIn(field, @"label");
        NSData *text = take(_surface.handle, blood_ios_draft);
        NSString *said = text ? [[NSString alloc] initWithData:text encoding:NSUTF8StringEncoding] : @"";
        if (line) line.text = said; else [self showDraft:said inPage:page != nil];
        view.hidden = NO;
        // iOS takes a field next to a secret one for a name to sign in with, and offers passwords there too. So that one is gone first.
        if (old && old == _secret) { [self putAway:old]; old = nil; }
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
    if (view == _draft) _draft.text = @""; else if (view == _line) _line.text = @"";
    else if (view && view == _secret) { [_secret removeFromSuperview]; _secret = nil; }
}

- (void)sendDraft {
    if (!_draftID) return;
    LineField *line = _typing == _draft ? nil : (LineField *)_typing;
    [line setNeedsLayout];
    NSData *text = [(line ? line.said : _draft.text) dataUsingEncoding:NSUTF8StringEncoding];
    CGFloat height = line ? 0 : ceil([_draft sizeThatFits:CGSizeMake(_draft.bounds.size.width, CGFLOAT_MAX)].height);
    _draftUnsent = ![_surface send:UI_EV_COMMIT mods:0 a:_draftID b:(int32_t)(MIN(height, 1000) * 16) text:text];
    [self wake];
}

- (void)textViewDidChange:(UITextView *)view { (void)view; [self sendDraft]; }

/// A day only comes from its picker, also with a keyboard on the desk.
- (BOOL)textField:(UITextField *)field shouldChangeCharactersInRange:(NSRange)range replacementString:(NSString *)text {
    (void)range; (void)text;
    return ![field isKindOfClass:LineField.class] || !((LineField *)field).picksDay;
}

/// Blood knows whether Return does something in this field or only puts the keyboard away; see `App.submit_field`.
- (BOOL)textFieldShouldReturn:(UITextField *)field { (void)field; [self sendKey:UI_KEY_ENTER]; return NO; }

/// The keyboard went away by itself, such as with its own hide key.
- (void)textViewDidEndEditing:(UITextView *)view { [self ended:view]; }
- (void)textFieldDidEndEditing:(UITextField *)field { [self ended:field]; }
- (void)ended:(UIView *)view { if (_draftID && view == _typing) [self sendKey:UI_KEY_ESCAPE]; }

#pragma mark What was on screen last time

- (NSURL *)keptURL {
    NSURL *folder = [NSFileManager.defaultManager URLsForDirectory:NSCachesDirectory inDomains:NSUserDomainMask].firstObject;
    return [folder URLByAppendingPathComponent:@"snapshot.json"];
}

/// What this server last gave, by path.
- (NSDictionary *)kept {
    id saved = jsonOf([NSData dataWithContentsOfURL:[self keptURL]]);
    if (![textIn(saved, @"server") isEqual:_server]) return @{};
    id reads = saved[@"reads"];
    return [reads isKindOfClass:NSDictionary.class] ? reads : @{};
}

/// Keeps Home and the list of channels for the next cold start, without what the server was asked to keep secret or what is in any Thing. No
/// messages are kept.
- (void)keep {
    if (!_unsaved.count) return;
    NSMutableDictionary *reads = [[self kept] mutableCopy];
    for (NSString *path in _unsaved) reads[path] = [NSJSONSerialization JSONObjectWithData:_unsaved[path] options:NSJSONReadingMutableContainers error:nil];
    [_unsaved removeAllObjects];
    for (NSMutableDictionary *row in [self rows:@"threads" of:reads[kSnapshot]]) [row removeObjectForKey:@"secret"];
    for (NSMutableDictionary *row in [self rows:@"things" of:reads[kSnapshot]]) [row removeObjectForKey:@"toml"];
    NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"server": _server, @"reads": reads} options:0 error:nil];
    NSError *error = nil;
    if (![data writeToURL:[self keptURL] options:NSDataWritingAtomic | NSDataWritingFileProtectionComplete error:&error])
        NSLog(@"Cannot keep what was on screen: %@", error);
}

- (NSArray<NSMutableDictionary *> *)rows:(NSString *)key of:(id)json {
    NSMutableArray *rows = [NSMutableArray array];
    id found = [json isKindOfClass:NSDictionary.class] ? json[key] : nil;
    if ([found isKindOfClass:NSArray.class]) for (id row in found) if ([row isKindOfClass:NSMutableDictionary.class]) [rows addObject:row];
    return rows;
}

- (void)forgetKept {
    [self forgetReads];
    [_unsaved removeAllObjects];
    [NSFileManager.defaultManager removeItemAtURL:[self keptURL] error:nil];
    [NSFileManager.defaultManager removeItemAtURL:[self openedURL] error:nil];
}

#pragma mark The server

- (BOOL)hasToken { return keychainToken(_server).length > 0; }

/// Nil for a server that would get the token in the clear.
- (NSMutableURLRequest *)request:(NSString *)path {
    return requestTo(_server, path, keychainToken(_server));
}

/// What the page on screen needs to know from the server; see `App.reads`.
- (NSArray<NSString *> *)wanted {
    id paths = _surface.handle ? jsonOf(take(_surface.handle, blood_ios_reads)) : nil;
    return [paths isKindOfClass:NSArray.class] ? paths : @[];
}

/// The server never redirects these, and following one could take the token to another host.
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request completionHandler:(void (^)(NSURLRequest *))follow {
    (void)session; (void)task; (void)response; (void)request;
    follow(nil);
}

/// Asks for everything that isn't on its way yet. Each comes in by itself, so a slow one holds nothing up.
- (void)read {
    if (!_introduced || !_timer) return;
    _reads = [self wanted];
    for (NSString *path in _reading.allKeys) if (![_reads containsObject:path]) { [_reading[path] cancel]; [_reading removeObjectForKey:path]; }
    // A page that opens again later hears it in full.
    for (NSMutableDictionary *each in @[_told, _etags, _heardAt]) for (NSString *path in each.allKeys) if (![_reads containsObject:path]) [each removeObjectForKey:path];
    if (_server.length && !isSafe(_server)) { [self offline:kUnsafe]; return; }
    for (NSString *path in _reads) if (!_reading[path] && ![self holds:path]) [self get:path];
}

/// Whether what `path` gave last is still new enough. Opening its page again, or a change, always reads it anew.
- (BOOL)holds:(NSString *)path { return [path hasSuffix:@"/prs"] && _heardAt[path] && CACurrentMediaTime() - _heardAt[path].doubleValue < kPullsSeconds; }

- (void)get:(NSString *)path {
    NSMutableURLRequest *request = [self request:path];
    if (!request) return;
    request.timeoutInterval = 15;
    if (_etags[path]) [request setValue:_etags[path] forHTTPHeaderField:@"If-None-Match"];
    __weak OneIOSController *weak = self;
    __block NSURLSessionTask *task = nil;
    task = [_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        OneIOSController *me = weak;
        // An answer from the server before this one, or from before a change, is of no use.
        if (!me || me->_reading[path] != task) return;
        [me->_reading removeObjectForKey:path];
        NSHTTPURLResponse *answer = error ? nil : (NSHTTPURLResponse *)response;
        [me got:data of:path status:answer.statusCode etag:[answer valueForHTTPHeaderField:@"ETag"]];
    }];
    _reading[path] = task;
    [task resume];
}

/// `status` is 0 when no answer came.
- (void)got:(NSData *)data of:(NSString *)path status:(NSInteger)status etag:(NSString *)etag {
    _heardAt[path] = @(CACurrentMediaTime());
    NSString *wrong = status == 200 || status == 304 ? nil : textIn(jsonOf(data), @"error") ?: @"";
    if (status == 200 && ![data isEqual:_told[path]]) {
        if ([self tell:data of:path]) {
            _told[path] = data;
            _etags[path] = etag;
            NSString *bare = [path componentsSeparatedByString:@"?"].firstObject;
            if ([@[kSnapshot, kHome, kChannels] containsObject:bare]) _unsaved[bare] = data;
            if ([bare isEqual:kChannels]) [Alerts.shared heard:data];
        } else wrong = @"Couldn't read the server's answer";
    // Seconds on screen still count up.
    } else if (!wrong && blood_ios_busy(_surface.handle)) [self wake];

    if (![path hasPrefix:kSnapshot]) {
        if (wrong) [self missed:path because:wrong];
        return;
    }
    if (status == 401 || status == 403) {
        [self news:@{@"link": @"sign_in"}];
        _live = NO;
        _problem = nil;
    // The page says that it is offline, and why is for the server's own log.
    } else if (wrong) [self offline:status == 200 ? wrong : @""];
    else {
        if (!_live) [self news:@{@"link": @"live"}];
        _live = YES;
        _untried = NO;
        _problem = nil;
        [self enroll];
    }
    [self pace];
}

/// Passes on what the server gave as it is. NO when Blood can't read it.
- (BOOL)tell:(NSData *)data of:(NSString *)path {
    // Only whole JSON goes inside other JSON.
    if (!jsonOf(data)) return NO;
    NSData *name = [NSJSONSerialization dataWithJSONObject:path options:NSJSONWritingFragmentsAllowed error:nil];
    NSMutableData *news = [[@"{\"host\":{\"read\":{\"path\":" dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
    [news appendData:name];
    [news appendData:[@",\"json\":" dataUsingEncoding:NSUTF8StringEncoding]];
    [news appendData:data];
    [news appendData:[@"}}}" dataUsingEncoding:NSUTF8StringEncoding]];
    return [self tell:news];
}

/// Says once why something couldn't be read, until it can be.
- (void)missed:(NSString *)path because:(NSString *)why {
    NSData *said = [why dataUsingEncoding:NSUTF8StringEncoding];
    if ([_told[path] isEqual:said]) return;
    _told[path] = said;
    [_etags removeObjectForKey:path];
    [self news:@{@"read": @{@"path": path, @"error": why}}];
}

/// The next reads come in full, and what is on its way doesn't count: it may be from before a change.
- (void)forgetReads {
    for (NSURLSessionTask *task in _reading.allValues) [task cancel];
    [_reading removeAllObjects];
    [_told removeAllObjects];
    [_etags removeAllObjects];
    [_heardAt removeAllObjects];
}

- (void)readAnew {
    [self forgetReads];
    [self read];
}

/// Says each problem once, not on every poll.
- (void)offline:(NSString *)problem {
    [self news:problem.length && ![problem isEqual:_problem] ? @{@"link": @"offline", @"notice": problem} : @{@"link": @"offline"}];
    _problem = problem;
    _live = NO;
}

/// One at a time, so messages arrive in the order they were sent.
- (void)post {
    while (!_posting && _outbox.count) {
        NSDictionary *asked = _outbox.firstObject;
        [_outbox removeObjectAtIndex:0];
        _posting = [self send:asked];
        _sending = _posting ? asked : nil;
        [_posting resume];
    }
}

- (void)postApart:(NSDictionary *)asked {
    NSURLSessionTask *task = [self send:asked];
    if (task) [_apart addObject:task];
    [task resume];
}

static NSString *const kAway = @"Couldn't reach the server";
/// What to say about an answer that isn't a yes. `status` is 0 when none came.
static NSString *wrongOf(id answer, NSInteger status) { return status == 401 ? @"Sign in first" : textIn(answer, @"error") ?: kAway; }

/// What to call a file from the server: as it says itself, or else `usual`. Never a path.
static NSString *fileName(NSHTTPURLResponse *response, NSString *usual) {
    NSString *given = response.suggestedFilename.lastPathComponent;
    if ([response valueForHTTPHeaderField:@"Content-Disposition"] || !usual.length) return given.length ? given : @"File";
    NSString *plain = [usual stringByReplacingOccurrencesOfString:@"/" withString:@"-"], *end = given.pathExtension;
    return end.length && !plain.pathExtension.length ? [plain stringByAppendingPathExtension:end] ?: plain : plain;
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

/// The request that Blood asked for, or nil when it can't go to this server, which Blood hears at once.
- (NSURLSessionTask *)send:(NSDictionary *)asked {
    NSMutableURLRequest *request = [self request:textIn(asked, @"path") ?: @""];
    if (!request) { [self answer:asked json:nil wrong:_server.length ? kUnsafe : @"Sign in first" unknown:NO]; return nil; }
    request.HTTPMethod = textIn(asked, @"method") ?: @"POST";
    if (asked[@"body"]) {
        request.HTTPBody = [NSJSONSerialization dataWithJSONObject:asked[@"body"] options:0 error:nil];
        [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    }
    request.timeoutInterval = 60;
    [[self keys] signRequest:request];
    // Someone who taps Allow and locks the phone still allowed it.
    void (^done)(void) = moreTime();
    __weak OneIOSController *weak = self;
    __block __weak NSURLSessionTask *sent = nil;
    NSURLSessionTask *task = [_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        // The next in line asks for its own time before this one's ends.
        [weak answered:sent asked:asked data:data status:error ? 0 : ((NSHTTPURLResponse *)response).statusCode];
        done();
    }];
    sent = task;
    return task;
}

- (void)answered:(NSURLSessionTask *)task asked:(NSDictionary *)asked data:(NSData *)data status:(NSInteger)status {
    if (task && task == _posting) { _posting = nil; _sending = nil; }
    else if (task && [_apart containsObject:task]) [_apart removeObject:task];
    else return;
    // Whatever an app does by itself changes nothing of what is read here. Anything else may have, also when it failed: Blood can show a change that
    // the server didn't make.
    BOOL changes = ![self isCall:asked];
    if (changes) [self forgetReads];
    id answer = jsonOf(data);
    BOOL took = status >= 200 && status < 300;
    // What would help goes along with what is wrong; Blood makes a button of it.
    [self answer:asked json:answer wrong:took ? nil : status == 401 ? @"Sign in first" : textIn(answer, @"error") ?: @"Couldn't reach the server" unknown:status == 0];
    if (status == 401) [self news:@{@"link": @"sign_in"}];
    // That may be about this phone, if someone revoked it meanwhile.
    if (status == 401 || status == 403) _enrolled = NO;
    if (changes) {
        if (took && _timer) [self readSoon];
        [self read];
    }
    [self post];
}

/// Whether this only asks an app of a Plugin something.
- (BOOL)isCall:(NSDictionary *)asked { return [textIn(asked, @"path") hasSuffix:@"/call"]; }

/// Tells Blood what came of a request, by its `key`. `wrong` is nil when it went well, and `unknown` says the server may have it all the same.
/// Nothing that was sent goes along: it can have a secret in it, which Blood still has.
- (void)answer:(NSDictionary *)asked json:(id)json wrong:(NSString *)wrong unknown:(BOOL)unknown {
    NSString *key = textIn(asked, @"key") ?: @"";
    if (!wrong && [self news:@{@"answer": @{@"key": key, @"ok": @YES, @"json": json ?: @{}}}]) return;
    if (![self isCall:asked]) [_buzz notificationOccurred:UINotificationFeedbackTypeError];
    NSMutableDictionary *said = [@{@"key": key, @"ok": @NO, @"error": wrong ?: @"Couldn't read the server's answer", @"unknown": @(unknown)} mutableCopy];
    // What is wrong by its code, what would help, and the Home that is there now when an edit was of an older one.
    if (wrong && [json isKindOfClass:NSDictionary.class]) for (NSString *more in @[@"code", @"fix", @"home"]) said[more] = json[more];
    [self news:@{@"answer": said}];
}

#pragma mark Pages and settings

/// A notification about this channel was tapped.
- (void)openChannel:(NSString *)channel {
    [self dismissViewControllerAnimated:NO completion:nil];
    [self.navigationController popToViewController:self animated:NO];
    // Blood is there once the first page is.
    if (!_introduced) { dispatch_async(dispatch_get_main_queue(), ^{ [self openChannel:channel]; }); return; }
    [self news:@{@"open": channel}];
    [self read];
}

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

/// The rectangle that Blood wrote as `x`, `y`, `w` and `h`.
static CGRect rectOf(NSDictionary *at) { return CGRectMake([at[@"x"] doubleValue], [at[@"y"] doubleValue], [at[@"w"] doubleValue], [at[@"h"] doubleValue]); }

/// A menu next to what the finger stayed on, which it must not cover, at the setting it is for, or right under the button at the end of the bar, where the page's name stays in sight.
- (void)choose:(NSDictionary *)menu {
    NSArray *choices = [menu isKindOfClass:NSDictionary.class] ? menu[@"choices"] : nil;
    if (self.presentedViewController || !menu[@"n"] || ![choices isKindOfClass:NSArray.class]) return;
    __weak OneIOSController *weak = self;
    // What stands apart from the rest is under a line of its own.
    NSMutableArray<UIMenuElement *> *lines = [NSMutableArray array], *apart = [NSMutableArray array];
    [choices enumerateObjectsUsingBlock:^(id choice, NSUInteger i, BOOL *stop) {
        (void)stop;
        if (![choice isKindOfClass:NSDictionary.class]) return;
        NSString *symbol = textIn(choice, @"symbol"), *note = textIn(choice, @"note");
        UIAction *line = [UIAction actionWithTitle:textIn(choice, @"label") ?: @"" image:symbol.length ? [UIImage systemImageNamed:symbol] ?: [UIImage imageNamed:symbol] : nil identifier:nil handler:^(UIAction *action) {
            (void)action;
            [weak news:@{@"chosen": menu[@"n"], @"choice": @(i)}];
        }];
        if (note.length) line.subtitle = note;
        if ([choice[@"on"] isEqual:@YES]) line.state = UIMenuElementStateOn;
        if ([choice[@"danger"] isEqual:@YES]) line.attributes = UIMenuElementAttributesDestructive;
        [[choice[@"apart"] isEqual:@YES] ? apart : lines addObject:line];
    }];
    if (apart.count) [lines addObject:[UIMenu menuWithTitle:@"" image:nil identifier:nil options:UIMenuOptionsDisplayInline children:apart]];
    NSDictionary *from = [menu[@"from"] isKindOfClass:NSDictionary.class] ? menu[@"from"] : nil, *held = [menu[@"lift"] isKindOfClass:NSDictionary.class] ? menu[@"lift"] : nil;
    CGRect at = from ? rectOf(from) : held ? CGRectIntersection(rectOf(held), _surface.bounds)
        : menu[@"x"] && menu[@"y"] ? CGRectMake([menu[@"x"] doubleValue], [menu[@"y"] doubleValue], 1, 1) : CGRectMake(_surface.bounds.size.width - 48, barHeight(), 44, 1);
    _anchor.frame = [self.view convertRect:at fromView:_surface];
    // The page moves when the keyboard comes or goes, and a picture over it would stay behind as a second bubble.
    BOOL still = !_glide && !_typing.isFirstResponder && !_brink.layer.animationKeys.count;
    NSDictionary *lift = still ? held : nil;
    _anchor.hidden = NO;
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
    CGRect box = CGRectIntersection(rectOf(at), _surface.bounds);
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

/// Shows the text of a message where some of its words can be picked.
- (void)select:(NSDictionary *)picked {
    if (self.presentedViewController || !picked) return;
    UINavigationController *sheet = [[UINavigationController alloc] initWithRootViewController:[[WordsController alloc] initWithPicked:picked]];
    UISheetPresentationController *look = sheet.sheetPresentationController;
    look.detents = @[UISheetPresentationControllerDetent.mediumDetent, UISheetPresentationControllerDetent.largeDetent];
    look.prefersGrabberVisible = YES;
    look.preferredCornerRadius = kSheetCorner;
    [self presentViewController:sheet animated:YES completion:nil];
}

/// The web address that `text` is, also when it is only a path on the server. Without one Blood hears about it, and this is nil.
- (NSURL *)webAddress:(NSString *)text {
    NSURL *url = [NSURL URLWithString:text ?: @"" relativeToURL:[NSURL URLWithString:_server]].absoluteURL;
    if (url.host.length && [@[@"http", @"https"] containsObject:url.scheme.lowercaseString ?: @""]) return url;
    [self news:@{@"notice": @"That isn't a web address"}];
    return nil;
}

- (void)openInSafari:(NSString *)address {
    NSURL *url = [self webAddress:address];
    if (url) [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
}

/// Opens the website of an app: its `url`, its `name` and the `group` it is from. The same Group name on another network is another Group.
- (void)openApp:(NSDictionary *)page {
    NSURL *url = [self webAddress:textIn(page, @"url")];
    if (!url || self.presentedViewController || self.navigationController.topViewController != self) return;
    NSString *group = [NSString stringWithFormat:@"%@ %@", _server, textIn(page, @"group") ?: @""];
    [self.navigationController pushViewController:[[WebAppHost alloc] initWithURL:url name:textIn(page, @"name") group:group] animated:YES];
}

#pragma mark Files

/// Has someone pick files for an app, and uploads them one after the other.
- (void)pick:(NSDictionary *)asked {
    if (!asked || self.presentedViewController) return;
    NSUInteger visit = _visit;
    __weak OneIOSController *weak = self;
    _picker = [[FilePicker alloc] initWithAccept:textIn(asked, @"accept") ?: @"" multiple:[asked[@"multiple"] isEqual:@YES] then:^(NSArray<FileReader> *files) {
        OneIOSController *me = weak;
        if (!me || me->_visit != visit) return;
        [me upload:@{@"count": @(files.count)} of:asked];
        [me upload:files from:0 of:asked visit:visit];
    }];
    if ([asked[@"scans"] isEqual:@YES]) [_picker scanOver:self]; else [_picker openOver:self];
}

/// Tells Blood how a file is doing that was picked.
- (void)upload:(NSDictionary *)news of:(NSDictionary *)asked {
    NSMutableDictionary *all = [news mutableCopy];
    all[@"screen"] = asked[@"screen"];
    all[@"id"] = asked[@"id"];
    [self news:@{@"upload": all}];
}

/// Uploads these files from the one at `at`. Blood hears of every one of them, so none seems to go on forever.
- (void)upload:(NSArray<FileReader> *)files from:(NSUInteger)at of:(NSDictionary *)asked visit:(NSUInteger)visit {
    if (at >= files.count) return;
    // Someone who sends a receipt and locks the phone still sent it.
    void (^more)(void) = moreTime();
    __weak OneIOSController *weak = self;
    files[at](^(NSString *name, NSString *type, NSData *data, NSString *wrong) {
        void (^next)(id, NSString *) = ^(id blob, NSString *why) {
            OneIOSController *me = weak;
            [me upload:blob ? @{@"name": name, @"blob": blob} : @{@"name": name, @"error": why ?: kAway} of:asked];
            [me upload:files from:at + 1 of:asked visit:visit];
            more();
        };
        dispatch_async(dispatch_get_main_queue(), ^{
            OneIOSController *me = weak;
            NSMutableURLRequest *request = data && me && me->_visit == visit ? [me request:textIn(asked, @"path") ?: @""] : nil;
            if (!request) { next(nil, wrong); return; }
            request.HTTPMethod = @"POST";
            request.HTTPBody = data;
            request.timeoutInterval = 120;
            [request setValue:type forHTTPHeaderField:@"Content-Type"];
            [request setValue:[name stringByAddingPercentEncodingWithAllowedCharacters:NSCharacterSet.alphanumericCharacterSet] forHTTPHeaderField:@"X-File-Name"];
            [[me keys] signRequest:request];
            [[me->_session dataTaskWithRequest:request completionHandler:^(NSData *said, NSURLResponse *response, NSError *error) {
                NSInteger status = error ? 0 : ((NSHTTPURLResponse *)response).statusCode;
                id answer = jsonOf(said);
                BOOL took = status >= 200 && status < 300 && textIn(answer, @"id");
                next(took ? answer : nil, took ? nil : wrongOf(answer, status));
            }] resume];
        });
    });
}

/// Gets a file from the server. `then` hears its bytes, or what went wrong.
- (void)fetch:(NSString *)path then:(void (^)(NSData *data, NSHTTPURLResponse *response, NSString *wrong))then {
    NSMutableURLRequest *request = [path hasPrefix:@"/api/"] ? [self request:path] : nil;
    if (!request) { then(nil, nil, kAway); return; }
    request.timeoutInterval = 60;
    [[self keys] signRequest:request];
    NSUInteger visit = _visit;
    __weak OneIOSController *weak = self;
    [[_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        OneIOSController *me = weak;
        if (!me) return;
        NSHTTPURLResponse *answer = error ? nil : (NSHTTPURLResponse *)response;
        BOOL took = answer.statusCode >= 200 && answer.statusCode < 300 && me->_visit == visit;
        then(took ? data : nil, answer, took ? nil : wrongOf(jsonOf(data), answer.statusCode));
    }] resume];
}

/// Loads a picture into a texture for Blood to draw, as sharp as the screen is.
- (void)loadPicture:(NSDictionary *)asked {
    if (![asked[@"n"] isKindOfClass:NSNumber.class]) return;
    NSNumber *n = asked[@"n"];
    CGFloat scale = MAX(self.traitCollection.displayScale, 1);
    CGSize room = CGSizeMake([asked[@"w"] doubleValue] * scale, [asked[@"h"] doubleValue] * scale);
    __weak OneIOSController *weak = self;
    [self fetch:textIn(asked, @"url") ?: @"" then:^(NSData *data, NSHTTPURLResponse *response, NSString *wrong) {
        (void)wrong;
        if (!data) { [weak news:@{@"picture": @{@"n": n}}]; return; }
        NSString *name = response.suggestedFilename ?: @"";
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            CGSize size = CGSizeZero;
            NSData *pixels = pixelsOf(data, room, &size);
            dispatch_async(dispatch_get_main_queue(), ^{
                OneIOSController *me = weak;
                if (!me) return;
                if (!pixels) { [me news:@{@"picture": @{@"n": n, @"document": @YES, @"name": name}}]; return; }
                uint32_t image = ui_metal_upload_image(me->_surface.renderer, 0, pixels.bytes, pixels.length, (uint32_t)size.width, (uint32_t)size.height);
                BOOL heard = [me news:@{@"picture": @{@"n": n, @"image": @(image), @"w": @(size.width), @"h": @(size.height), @"name": name}}];
                if (!heard) ui_metal_release_image(me->_surface.renderer, image);
            });
        });
    }];
}

/// Where the file is that was opened last.
- (NSURL *)openedURL { return [[NSURL fileURLWithPath:NSTemporaryDirectory() isDirectory:YES] URLByAppendingPathComponent:@"opened" isDirectory:YES]; }

/// Gets a file from the server and shows it, with the system's own way to share it.
- (void)openFile:(NSDictionary *)asked {
    NSString *path = textIn(asked, @"url");
    if (!path) return;
    NSUInteger visit = _visit;
    __weak OneIOSController *weak = self;
    [self fetch:path then:^(NSData *data, NSHTTPURLResponse *response, NSString *wrong) {
        OneIOSController *me = weak;
        if (!me) return;
        // Whoever is signed in now didn't ask for it.
        if (me->_visit != visit) { [me news:@{@"opened": path}]; return; }
        NSURL *file = data ? [me keepOpened:data name:fileName(response, textIn(asked, @"name"))] : nil;
        if (!file) { [me news:@{@"opened": path, @"notice": wrong ?: @"This phone couldn't save the file"}]; return; }
        [me news:@{@"opened": path}];
        if (me.presentedViewController || !me.viewIfLoaded.window) return;
        me->_opened = [UIDocumentInteractionController interactionControllerWithURL:file];
        me->_opened.delegate = me;
        // iOS can't show every kind of file, but some other app may.
        if (![me->_opened presentPreviewAnimated:YES])
            [me presentViewController:[[UIActivityViewController alloc] initWithActivityItems:@[file] applicationActivities:nil] animated:YES completion:nil];
    }];
}

/// Saves a file where the preview and other apps can read it, in place of the one before.
- (NSURL *)keepOpened:(NSData *)data name:(NSString *)name {
    NSURL *folder = [self openedURL];
    [NSFileManager.defaultManager removeItemAtURL:folder error:nil];
    [NSFileManager.defaultManager createDirectoryAtURL:folder withIntermediateDirectories:YES attributes:nil error:nil];
    NSURL *file = [folder URLByAppendingPathComponent:name isDirectory:NO];
    return [data writeToURL:file options:NSDataWritingAtomic | NSDataWritingFileProtectionComplete error:nil] ? file : nil;
}

- (UIViewController *)documentInteractionControllerViewControllerForPreview:(UIDocumentInteractionController *)controller { (void)controller; return self; }

#pragma mark Asking the server

/// Asks the server for `path`, or posts `body` there when there is one. `then` hears the answer or what went wrong, and the HTTP
/// status, which is 0 when none came.
- (void)ask:(NSString *)path with:(NSDictionary *)body then:(void (^)(id answer, NSString *wrong, NSInteger status))then {
    NSMutableURLRequest *request = [self request:path];
    if (!request) { then(nil, kUnsafe, 0); return; }
    request.timeoutInterval = 60;
    if (body) {
        request.HTTPMethod = @"POST";
        request.HTTPBody = [NSJSONSerialization dataWithJSONObject:body options:0 error:nil];
        [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
        [[self keys] signRequest:request];
    }
    void (^done)(void) = moreTime();
    [[_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger status = error ? 0 : ((NSHTTPURLResponse *)response).statusCode;
        id answer = jsonOf(data);
        BOOL took = status >= 200 && status < 300;
        then(took ? answer : nil, took ? nil : wrongOf(answer, status), status);
        done();
    }] resume];
}

/// Google refuses to sign anyone in inside a web view, so this goes to Safari. What came of it is in what `start` asks for.
- (void)signInAtGoogle {
    NSString *server = _server;
    __weak OneIOSController *weak = self;
    [self ask:@"/api/oauth/google/start" with:nil then:^(id answer, NSString *wrong, NSInteger status) {
        (void)status;
        OneIOSController *me = weak;
        if (!me || ![me->_server isEqual:server]) return;
        NSURL *url = [NSURL URLWithString:textIn(answer, @"url") ?: @""];
        if (wrong || ![url.scheme.lowercaseString isEqual:@"https"]) { [me leftForGoogle:wrong ?: @"Couldn't open Google"]; return; }
        me->_atGoogle = YES;
        [UIApplication.sharedApplication openURL:url options:@{} completionHandler:^(BOOL opened) {
            OneIOSController *still = weak;
            if (!still) return;
            if (!opened) still->_atGoogle = NO;
            [still leftForGoogle:opened ? nil : @"Couldn't open Safari"];
        }];
    }];
}

/// Tells Blood that Google's page is open, or why it isn't.
- (void)leftForGoogle:(NSString *)wrong {
    if (wrong) [_buzz notificationOccurred:UINotificationFeedbackTypeError];
    NSMutableDictionary *news = [@{@"google": @YES} mutableCopy];
    news[@"notice"] = wrong;
    [self news:news];
}

/// Tries what was typed. Blood hears why it can't be used, or how the connection is once the server has answered.
- (void)signIn:(NSDictionary *)typed {
    [self refuse:[self useServer:textIn(typed, @"server") ?: @"" token:textIn(typed, @"token") ?: @""]];
}

/// Says why someone can't sign in, or nothing when they can.
- (void)refuse:(NSString *)wrong {
    if (!wrong) return;
    [_buzz notificationOccurred:UINotificationFeedbackTypeError];
    [self news:@{@"refused": wrong}];
}

/// Asks what an invite is for. Whoever has its link needs no token for that.
- (void)seeInvite:(NSDictionary *)link {
    NSString *code = textIn(link, @"code"), *server = serverFrom(textIn(link, @"server") ?: @"");
    NSMutableURLRequest *request = server && code ? requestTo(server, [@"/api/auth/invite?code=" stringByAppendingString:code], nil) : nil;
    if (!request) return;
    __weak OneIOSController *weak = self;
    [[_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger status = error ? 0 : ((NSHTTPURLResponse *)response).statusCode;
        NSMutableDictionary *got = [@{@"code": code, @"gone": @(status == 403 || status == 404)} mutableCopy];
        if (status == 200) for (NSString *key in @[@"workspace", @"role"]) got[key] = textIn(jsonOf(data), key);
        [weak news:@{@"invite": got}];
    }] resume];
}

/// Takes an invite for someone new, and signs in with the token that comes back.
- (void)join:(NSDictionary *)typed {
    NSString *server = serverFrom(textIn(typed, @"server") ?: @"");
    if (!server) { [self refuse:@"That isn't a server address"]; return; }
    NSMutableURLRequest *request = requestTo(server, @"/api/auth/invite", nil);
    if (!request) { [self refuse:kUnsafe]; return; }
    request.HTTPMethod = @"POST";
    request.HTTPBody = [NSJSONSerialization dataWithJSONObject:@{@"code": textIn(typed, @"code") ?: @"", @"name": textIn(typed, @"name") ?: @"", @"email": textIn(typed, @"email") ?: @""} options:0 error:nil];
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    void (^done)(void) = moreTime();
    __weak OneIOSController *weak = self;
    [[_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger status = error ? 0 : ((NSHTTPURLResponse *)response).statusCode;
        id answer = jsonOf(data);
        NSString *token = status == 200 ? textIn(answer, @"token") : nil;
        if (token.length) [weak refuse:[weak useServer:server token:token]];
        else if (status == 403 || status == 404) [weak refuse:@"This invite was used already, or it has ended. Ask for a new one."];
        else if (status == 409) [weak refuse:@"This email already has an account. Sign in with its token instead."];
        else [weak refuse:textIn(answer, @"error") ?: @"Couldn't reach the server"];
        done();
    }] resume];
}

/// Nil, or why it can't be used.
- (NSString *)useServer:(NSString *)typed token:(NSString *)typedToken {
    NSString *server = serverFrom(typed);
    if (!server) return @"That isn't a server address";
    if (!isSafe(server)) return kUnsafe;
    NSString *token = [typedToken stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (token.length && !keychainSetToken(server, token)) return @"The Keychain didn't save the token";
    BOOL moves = ![server isEqual:_server];
    if (token.length || moves) [self forgetKept];
    NSDictionary *cut = moves ? nil : _sending;
    // What was sent already has the address and token of its own server, so it may still get there. Nobody waits for the answer.
    if (moves) { _posting = nil; [_apart removeAllObjects]; }
    [self dropRequests];
    if (moves) {
        [self dropActions];
        // Someone who types another address after one that never worked corrects it.
        if (_untried) { keychainSetToken(_server, nil); [DeviceKeys forget:_server]; [self saveNetwork:_server name:nil]; }
        _untried = [self addNetwork:server];
    }
    _server = server;
    _keys = nil;
    _enrolling = _enrolled = _requested = NO;
    _newcomer = token.length > 0;
    [Alerts.shared follow:server];
    NSMutableDictionary *news = [@{@"server": server, @"link": [self hasToken] ? @"connecting" : @"sign_in", @"signed_in": @([self hasToken]), @"networks": [self networks]} mutableCopy];
    [news addEntriesFromDictionary:[self device]];
    [self news:news];
    // It was on its way to this same server, so the next read says whether it got there.
    if (cut) [self answer:cut json:nil wrong:@"Couldn't reach the server" unknown:YES];
    [self read];
    [self post];
    return nil;
}

#pragma mark This phone as a device

/// The keys of this phone on the server, or nil while nobody is signed in.
- (DeviceKeys *)keys {
    if (!_keys && [self hasToken]) _keys = [DeviceKeys keysFor:_server];
    return _keys;
}

/// Which device this phone is, for Blood. The id is "" until the server knows it, and the status until the server said it.
- (NSDictionary *)device {
    DeviceKeys *keys = [self keys];
    return @{@"device_id": keys.deviceID ?: @"", @"fingerprint": keys.fingerprint ?: @"", @"device_status": keys.status ?: @""};
}

/// Finds this phone among the devices on the server, or adds it. The network's owner approves it like any other device, and it signs nothing
/// before that. So while it waits, this looks again with each poll.
- (void)enroll {
    if (_enrolling) return;
    DeviceKeys *keys = [self keys];
    if (!keys || (_enrolled && ![keys.status isEqual:@"pending"])) return;
    _enrolling = YES;
    __weak OneIOSController *weak = self;
    [self ask:@"/api/devices" with:nil then:^(id answer, NSString *wrong, NSInteger status) {
        OneIOSController *me = weak;
        if (!me || me->_keys != keys) return;
        me->_enrolling = NO;
        id rows = [answer isKindOfClass:NSDictionary.class] ? answer[@"devices"] : nil;
        // The next poll tries again.
        if (![rows isKindOfClass:NSArray.class]) { NSLog(@"Cannot look for this phone: %ld %@", (long)status, wrong); return; }
        me->_enrolled = YES;
        for (id row in rows) {
            if (![textIn(row, @"pub_sign_key") isEqual:keys.publicSignKeyHex]) continue;
            NSString *now = textIn(row, @"status") ?: @"";
            if (![now isEqual:@"revoked"]) { me->_newcomer = NO; [me became:textIn(row, @"id") status:now]; return; }
            [me became:@"" status:now];
            if (!me->_newcomer) return;
            // The server never takes a revoked key again.
            [me renewKeys];
            break;
        }
        [me enrollAs:UIDevice.currentDevice.name again:YES];
    }];
}

/// Adds this phone as a device that only signs and opens: without `capabilities`, nothing ever runs on it. `again` is whether to
/// try under another name when the server has that one.
- (void)enrollAs:(NSString *)name again:(BOOL)again {
    DeviceKeys *keys = [self keys];
    if (!keys) return;
    NSDictionary *device = @{
        @"name": name, @"os": @"ios", @"arch": @"aarch64", @"capabilities": @[], @"role": @"admin",
        @"sign_key": keys.publicSignKeyHex, @"box_key": keys.publicBoxKeyHex,
    };
    __weak OneIOSController *weak = self;
    [self ask:@"/api/devices/enroll" with:device then:^(id answer, NSString *wrong, NSInteger status) {
        OneIOSController *me = weak;
        if (!me || me->_keys != keys) return;
        NSString *made = textIn(answer, @"id");
        if (made.length) { me->_newcomer = me->_requested = NO; [me became:made status:textIn(answer, @"status") ?: @"pending"]; [me readAnew]; return; }
        NSLog(@"Cannot enroll this phone: %ld %@", (long)status, wrong);
        if (status != 409 || !again) {
            if (!me->_requested) return;
            // Someone waits for this, and can ask again.
            me->_requested = NO;
            [me became:@"" status:@"revoked"];
            [me news:@{@"notice": wrong ?: @"Couldn't reach the server"}];
            return;
        }
        // iOS calls most phones just "iPhone". Or these keys are of someone who used this phone before, whose device it stays.
        [me renewKeys];
        [me enrollAs:[NSString stringWithFormat:@"%@ %@", name, [[me keys].fingerprint substringToIndex:4].uppercaseString ?: @""] again:NO];
    }];
}

/// This phone was revoked and asks to be let in again. The server never takes a revoked key again, so it does that with new ones. What an
/// older look for this phone finds is of the old keys and counts for nothing.
- (void)requestAccess {
    [self renewKeys];
    _enrolling = _enrolled = NO;
    _requested = YES;
    [self news:[self device]];
    [self enroll];
}

- (void)renewKeys {
    [DeviceKeys forget:_server];
    _keys = nil;
}

- (void)became:(NSString *)deviceID status:(NSString *)status {
    DeviceKeys *keys = [self keys];
    if ([deviceID isEqual:keys.deviceID] && [status isEqual:keys.status]) return;
    keys.deviceID = deviceID;
    keys.status = status;
    [self news:[self device]];
}

#pragma mark Networks

/// The servers someone signed in to, in that order, each with its `server` and `name`. Their tokens are in the Keychain.
- (NSArray<NSDictionary *> *)savedNetworks {
    NSMutableArray<NSDictionary *> *saved = [NSMutableArray array];
    for (id each in [NSUserDefaults.standardUserDefaults arrayForKey:kNetworks])
        if (textIn(each, @"server").length && textIn(each, @"name").length) [saved addObject:each];
    return saved;
}

/// The same for Blood, which also hears which one is `active`.
- (NSArray<NSDictionary *> *)networks {
    NSMutableArray<NSDictionary *> *shown = [NSMutableArray array];
    for (NSDictionary *each in [self savedNetworks])
        [shown addObject:@{@"server": each[@"server"], @"name": each[@"name"], @"active": @([each[@"server"] isEqual:_server])}];
    return shown;
}

/// Gives a network a name, or forgets it without one. A new one goes last.
- (void)saveNetwork:(NSString *)server name:(NSString *)name {
    NSMutableArray<NSDictionary *> *all = [[self savedNetworks] mutableCopy];
    NSUInteger at = [[all valueForKey:@"server"] indexOfObject:server];
    if (at != NSNotFound) [all removeObjectAtIndex:at];
    if (name) [all insertObject:@{@"server": server, @"name": name} atIndex:MIN(at, all.count)];
    [NSUserDefaults.standardUserDefaults setObject:all forKey:kNetworks];
}

/// Saves a server that isn't there yet under its address. NO when there is nothing to save.
- (BOOL)addNetwork:(NSString *)server {
    if (!server.length || [[[self savedNetworks] valueForKey:@"server"] containsObject:server]) return NO;
    [self saveNetwork:server name:hostOf(server)];
    return YES;
}

/// `{"op":"switch","server":".."}`, `{"op":"remove","server":".."}` or `{"op":"rename","server":"..","name":".."}`.
- (void)network:(NSDictionary *)asked {
    NSString *op = textIn(asked, @"op"), *server = serverFrom(textIn(asked, @"server") ?: @"");
    if (!server) return;
    if ([op isEqual:@"switch"]) {
        if ([server isEqual:_server]) return;
        // Nobody corrects an address here, so the network they leave stays.
        _untried = NO;
        NSString *wrong = [self useServer:server token:@""];
        if (wrong) [self news:@{@"notice": wrong}];
    } else if ([op isEqual:@"remove"]) {
        [self removeNetwork:server];
    } else if ([op isEqual:@"rename"] && [[[self savedNetworks] valueForKey:@"server"] containsObject:server]) {
        NSString *name = [textIn(asked, @"name") stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        [self saveNetwork:server name:name.length ? name : hostOf(server)];
        [self news:@{@"networks": [self networks]}];
    }
}

/// Forgets a network, its token and what this phone was there. After the one in use comes the first that is left, or none.
- (void)removeNetwork:(NSString *)server {
    if (!keychainSetToken(server, nil)) { [self news:@{@"notice": @"The Keychain didn't let go of the token"}]; return; }
    [DeviceKeys forget:server];
    [self saveNetwork:server name:nil];
    if (![server isEqual:_server]) { [self news:@{@"networks": [self networks]}]; return; }
    for (NSDictionary *each in [self savedNetworks]) if (![self useServer:each[@"server"] token:@""]) return;
    [self dropRequests];
    [self dropActions];
    [self forgetKept];
    [Alerts.shared forget];
    _server = @"";
    _keys = nil;
    _enrolling = _enrolled = _requested = NO;
    _untried = NO;
    [self news:@{@"server": @"", @"signed_out": @YES, @"networks": [self networks]}];
}

#pragma mark Leaving a server

/// Whatever is under way belongs to the server and token of before.
- (void)dropRequests {
    _visit++;
    [self dropQuickReads];
    [self forgetReads];
    [_posting cancel];
    _posting = nil;
    _sending = nil;
    _live = NO;
    _problem = nil;
}

/// The server they were for is not this one any more.
- (void)dropActions {
    [_outbox removeAllObjects];
    NSSet<NSURLSessionTask *> *apart = [_apart copy];
    [_apart removeAllObjects];
    for (NSURLSessionTask *each in apart) [each cancel];
}

- (void)reconnect {
    _live = NO;
    // The same problem is worth saying again to someone who asked.
    _problem = nil;
    [self readAnew];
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
        // Whoever signs in next may be someone else, so this phone is a new device then.
        [DeviceKeys forget:me->_server];
        me->_keys = nil;
        me->_enrolling = me->_enrolled = me->_requested = NO;
        [me dropRequests];
        [me dropActions];
        [me forgetKept];
        [Alerts.shared forget];
        [me news:@{@"signed_out": @YES}];
    }]];
    [self presentViewController:sure animated:YES completion:nil];
}
@end
