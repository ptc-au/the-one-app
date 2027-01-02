#import "OneWindow.h"
#import "OneApp.h"
#import "ui_abi.h"
#import <sys/socket.h>

// What `BloodSurface` has, and keeps out of its header.
@interface UIView (BloodSurface)
@property(nonatomic, readonly) uint64_t handle;
@property(nonatomic, readonly) UiMetal *renderer;
@property(nonatomic, readonly) UITextField *input;
@property(nonatomic, readonly) BOOL wantsKeyboard;
@property(nonatomic, readonly, copy) NSString *fieldText;
- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text;
@end

@interface UIAccessibilityElement (BloodElement)
@property(nonatomic, readonly) uint8_t role;
@property(nonatomic, readonly) BOOL readOnly;
@end

/// `ui.ios.EV_SELECT`: UTF-16 selection ends in `a` and `b`.
static const uint32_t kBloodIosEvSelect = 256;
/// Matches `EDITOR_BYTES` in `app/ios/phone.blood`.
static const NSUInteger kEditorMaxBytes = 65536;

/// Trims leading/trailing newlines and collapses internal newline runs into a single space,
/// matching Blood's single-line field normalization.
static NSString *sanitizeSingleLinePaste(NSString *raw) {
    NSCharacterSet *newlines = NSCharacterSet.newlineCharacterSet;
    NSString *trimmed = [raw stringByTrimmingCharactersInSet:newlines];
    if (!trimmed.length) return @"";
    NSMutableString *out = [NSMutableString stringWithCapacity:trimmed.length];
    BOOL inNewlineRun = NO;
    for (NSUInteger i = 0; i < trimmed.length; i++) {
        unichar ch = [trimmed characterAtIndex:i];
        if ([newlines characterIsMember:ch]) {
            if (!inNewlineRun) {
                [out appendString:@" "];
                inNewlineRun = YES;
            }
        } else {
            [out appendFormat:@"%C", ch];
            inNewlineRun = NO;
        }
    }
    return out;
}

/// The bell of one open phone. Only the main thread touches it.
@interface OneBell : NSObject
@property(nonatomic) uint64_t phone;
@property(nonatomic) dispatch_source_t source;
/// -1 once the phone is closed. The system may give the number to another file after that.
@property(nonatomic) int socket;
/// Suspends and resumes of a source have to match, or the system stops the app.
@property(nonatomic) BOOL paused;
/// The bell rang, and the phone hasn't listened since.
@property(nonatomic) BOOL wakePending;
@end

@implementation OneBell
@end

static __weak OneWindow *window;
/// By phone. A window that was replaced may close its phone after the next one opened.
static NSMutableDictionary<NSNumber *, OneBell *> *bells;

static UIView *surface(void) { return window.view.subviews.firstObject; }

static NSData *utf8(NSString *text) { return [text dataUsingEncoding:NSUTF8StringEncoding]; }

/// A value from the command line, for tests. A release build has none.
static NSString *argument(NSString *name) {
#if DEBUG
    return [[NSUserDefaults.standardUserDefaults volatileDomainForName:NSArgumentDomain][name] description];
#else
    return nil;
#endif
}

/// An ID that this install makes once and keeps.
static NSString *ownID(NSString *kind) {
    NSString *given = argument(kind);
    if (given) return given;
    NSString *key = [kind stringByAppendingString:@"ID"];
    NSString *kept = [NSUserDefaults.standardUserDefaults stringForKey:key];
    if (kept) return kept;
    NSString *hex = [[NSUUID.UUID.UUIDString stringByReplacingOccurrencesOfString:@"-" withString:@""] lowercaseString];
    NSString *made = [NSString stringWithFormat:@"%@-%@", [kind isEqualToString:@"device"] ? @"ios" : kind, hex];
    [NSUserDefaults.standardUserDefaults setObject:made forKey:key];
    return made;
}

static void ring(OneBell *bell) {
    if (bell.socket < 0) return;
    bell.wakePending = YES;
    UIView *view = surface();
    if (view.handle == bell.phone && [view send:BLOOD_IOS_EV_WAKE mods:0 a:0 b:0 text:nil]) return;
    // The phone took no event, so it didn't empty the socket. The system would call this again and again until someone does.
    char rung[64];
    while (recv(bell.socket, rung, sizeof rung, MSG_DONTWAIT) > 0) {}
}

static void pauseBell(OneBell *bell, BOOL pause) {
    if (pause == bell.paused) return;
    bell.paused = pause;
    if (pause) dispatch_suspend(bell.source);
    else dispatch_resume(bell.source);
}

static uint64_t openPhone(const uint8_t *snapshot, size_t length) {
    (void)snapshot, (void)length;
    NSString *fonts = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"fonts"];
    NSString *caPath = [NSBundle.mainBundle pathForResource:@"cacert" ofType:@"pem" inDirectory:@"certs"] ?: @"";
    NSString *support = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject;
    NSData *parts[] = {
        utf8(fonts), utf8(caPath), utf8([support stringByAppendingPathComponent:@"the-one-app"]), utf8(ownID(@"person")),
        utf8(ownID(@"device")), utf8(argument(@"join") ?: @""),
    };
    BOOL personExplicit = argument(@"person") != nil;
    BOOL isPhone = UIDevice.currentDevice.userInterfaceIdiom == UIUserInterfaceIdiomPhone;
    uint64_t made[2] = {0, 0};
    uint64_t phone = one_ios_open(parts[0].bytes, parts[0].length, parts[1].bytes, parts[1].length,
                                  parts[2].bytes, parts[2].length, parts[3].bytes, parts[3].length, personExplicit,
                                  parts[4].bytes, parts[4].length, parts[5].bytes, parts[5].length, isPhone, made, 2);
    if (!phone) return 0;
    uint64_t desk = made[0];
    NSThread *worker = [[NSThread alloc] initWithBlock:^{
        blood_thread_enter();
        one_ios_work(desk);
        // It returns once the window is closed, and also when it trapped.
        if (blood_last_trap_code()) NSLog(@"The worker crashed: %s", blood_last_trap_msg() ?: "unknown trap");
        blood_thread_leave();
    }];
    worker.name = @"app.theone.worker";
    worker.qualityOfService = NSQualityOfServiceUserInitiated;
    [worker start];
    OneBell *bell = [OneBell new];
    bell.phone = phone;
    bell.socket = (int)made[1];
    bell.source = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)bell.socket, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(bell.source, ^{ ring(bell); });
    // The phone owns the bell's socket, so it closes only after the system stopped watching it.
    dispatch_source_set_cancel_handler(bell.source, ^{ blood_ios_close(phone); });
    dispatch_resume(bell.source);
    if (!bells) bells = [NSMutableDictionary dictionary];
    bells[@(phone)] = bell;
    return phone;
}

static bool closePhone(uint64_t phone) {
    OneBell *bell = bells[@(phone)];
    if (!bell) return false;
    [bells removeObjectForKey:@(phone)];
    bell.socket = -1;
    dispatch_source_cancel(bell.source);
    // A paused source never gets to its cancel handler.
    pauseBell(bell, NO);
    bell.source = nil;
    return true;
}

static uint32_t phoneEvent(uint64_t phone, uint32_t kind, uint32_t mods, int32_t a, int32_t b, uint64_t now, bool still,
                           const uint8_t *text, size_t length) {
    // The phone listens at every event, whatever it is.
    OneBell *bell = bells[@(phone)];
    bell.wakePending = NO;
    uint32_t wants = blood_ios_event(phone, kind, mods, a, b, now, still, text, length);
    // It rang during the event, maybe after the phone listened.
    if (bell.wakePending) dispatch_async(dispatch_get_main_queue(), ^{ ring(bell); });
    return wants;
}

static UiMetal *renderer(uint64_t host) {
    UIView *view = surface();
    return view.handle == host ? view.renderer : NULL;
}

// Calls of Blood's `WindowHost` that `BloodViewController` leaves out.

uint64_t blood_ui_font(uint64_t host, uint64_t face, const uint8_t *spec, uint64_t length, uint64_t weight) {
    UiMetal *metal = renderer(host);
    return metal && ui_metal_register_face(metal, (uint32_t)face, spec, length, (uint32_t)weight);
}

uint64_t blood_ui_gpu_fence(uint64_t host, uint64_t token) {
    UiMetal *metal = renderer(host);
    return metal ? ui_metal_gpu_fence(metal, token) : 0;
}

/// For windows that let clicks through to what is behind them. A phone has none.
uint64_t blood_ui_set_overlay_hits(uint64_t host, const ClipRect *rects, uint64_t count, uint64_t blocking) {
    (void)host, (void)rects, (void)count, (void)blocking;
    return 0;
}

uint64_t blood_ui_clipboard_write(uint64_t host, const uint8_t *text, uint64_t len) {
    (void)host;
    if (!text || len == 0) {
        UIPasteboard.generalPasteboard.string = @"";
        return 1;
    }
    NSString *str = [[NSString alloc] initWithBytes:text length:(NSUInteger)len encoding:NSUTF8StringEncoding];
    if (!str) return 0;
    UIPasteboard.generalPasteboard.string = str;
    return 1;
}

@interface OneWindow () <UIEditMenuInteractionDelegate>
@end

@implementation OneWindow {
    BOOL _wasAway;
    UIEditMenuInteraction *_editMenu;
}

+ (instancetype)open {
    const BloodIosCallbacks calls = {
        .open = openPhone,
        .close = closePhone,
        .event = phoneEvent,
        .last_trap_code = blood_last_trap_code,
        .last_trap_msg = blood_last_trap_msg,
    };
    OneWindow *made = [[self alloc] initWithCallbacks:&calls];
    window = made;
    return made;
}

- (void)viewDidLoad {
    // Register for `UIApplicationWillResignActiveNotification` before `[super viewDidLoad]` so `resigned`
    // flushes pending drafts synchronously BEFORE `BloodViewController` suspends the surface.
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserver:self selector:@selector(resigned) name:UIApplicationWillResignActiveNotification object:nil];
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.blackColor;
    // While the keyboard moves, the page keeps its size instead of stretching.
    UIView *s = surface();
    s.contentMode = UIViewContentModeTopLeft;
    _editMenu = [[UIEditMenuInteraction alloc] initWithDelegate:self];
    [s addInteraction:_editMenu];
    UILongPressGestureRecognizer *longPress = [[UILongPressGestureRecognizer alloc] initWithTarget:self action:@selector(longPress:)];
    longPress.minimumPressDuration = 0.45;
    longPress.cancelsTouchesInView = NO;
    [s addGestureRecognizer:longPress];
    UIScreenEdgePanGestureRecognizer *back = [[UIScreenEdgePanGestureRecognizer alloc] initWithTarget:self action:@selector(back:)];
    back.edges = UIRectEdgeLeft;
    [self.view addGestureRecognizer:back];
    [center addObserver:self selector:@selector(left) name:UIApplicationDidEnterBackgroundNotification object:nil];
    [center addObserver:self selector:@selector(returned) name:UIApplicationDidBecomeActiveNotification object:nil];
}

- (void)dealloc {
    [NSNotificationCenter.defaultCenter removeObserver:self];
}

- (UIStatusBarStyle)preferredStatusBarStyle { return UIStatusBarStyleLightContent; }

- (UIAccessibilityElement *)editableFieldAtPoint:(CGPoint)point inSurface:(UIView *)s {
    for (id item in s.accessibilityElements) {
        if (![item isKindOfClass:UIAccessibilityElement.class]) continue;
        UIAccessibilityElement *el = (UIAccessibilityElement *)item;
        if (!CGRectContainsPoint(el.accessibilityFrameInContainerSpace, point)) continue;
        if (el.accessibilityTraits & UIAccessibilityTraitNotEnabled) continue;
        if ([el respondsToSelector:@selector(role)] && [el respondsToSelector:@selector(readOnly)] &&
            el.role == UI_A11Y_ROLE_TEXT_FIELD && !el.readOnly) {
            return el;
        }
    }
    return nil;
}

- (void)longPress:(UILongPressGestureRecognizer *)press {
    if (press.state != UIGestureRecognizerStateBegan) return;
    UIView *s = surface();
    if (!s) return;
    CGPoint point = [press locationInView:s];
    // Always require an editable field directly under the press point so long-pressing
    // empty space (or sidebar network headers) never pops up a dead Paste menu.
    UIAccessibilityElement *field = [self editableFieldAtPoint:point inSurface:s];
    if (!field) return;
    UITextField *input = s.input;
    if (!input.isFirstResponder && !s.wantsKeyboard) {
        [field accessibilityActivate];
    }
    if (!input.isFirstResponder && !s.wantsKeyboard) return;
    UIEditMenuConfiguration *config = [UIEditMenuConfiguration configurationWithIdentifier:nil sourcePoint:point];
    [_editMenu presentEditMenuWithConfiguration:config];
}

- (NSRange)selectionInInput:(UITextField *)input currentLength:(NSUInteger)length {
    if (!input.isFirstResponder || !input.selectedTextRange) return NSMakeRange(length, 0);
    UITextRange *r = input.selectedTextRange;
    NSInteger start = [input offsetFromPosition:input.beginningOfDocument toPosition:r.start];
    NSInteger len = [input offsetFromPosition:r.start toPosition:r.end];
    if (start < 0) start = 0;
    if (len < 0) len = 0;
    NSUInteger uStart = MIN((NSUInteger)start, length);
    NSUInteger uLen = MIN((NSUInteger)len, length - uStart);
    return NSMakeRange(uStart, uLen);
}

- (void)pasteIntoFocusedField {
    UIView *s = surface();
    UITextField *input = s.input;
    if (!s || !input || (!input.isFirstResponder && !s.wantsKeyboard)) return;
    NSString *pasted = UIPasteboard.generalPasteboard.string;
    if (!pasted.length) return;
    // Cleaning a huge text would freeze the window. UTF-8 never takes fewer bytes than UTF-16 takes units.
    if (pasted.length > kEditorMaxBytes) {
        NSLog(@"Paste refused: %lu characters, and a field takes %lu bytes", (unsigned long)pasted.length, (unsigned long)kEditorMaxBytes);
        return;
    }
    NSString *clean = sanitizeSingleLinePaste(pasted);
    if (!clean.length) return;
    NSString *current = input.isFirstResponder ? (input.text ?: @"") : (s.fieldText ?: input.text ?: @"");
    NSRange sel = [self selectionInInput:input currentLength:current.length];
    NSString *next = [current stringByReplacingCharactersInRange:sel withString:clean];
    NSUInteger oldBytes = [current lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
    NSUInteger newBytes = [next lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
    if (newBytes > kEditorMaxBytes && newBytes >= oldBytes) {
        NSLog(@"Paste refused: the field would have %lu bytes, and takes %lu", (unsigned long)newBytes, (unsigned long)kEditorMaxBytes);
        return;
    }
    input.text = next;
    NSUInteger caret = sel.location + clean.length;
    UITextPosition *pos = [input positionFromPosition:input.beginningOfDocument offset:(NSInteger)caret];
    if (pos) input.selectedTextRange = [input textRangeFromPosition:pos toPosition:pos];
    [s send:UI_EV_COMMIT mods:0 a:0 b:0 text:utf8(next)];
    // Restore the post-paste caret position in Blood so mid-text paste does not jump to the end.
    [s send:kBloodIosEvSelect mods:0 a:(int32_t)caret b:(int32_t)caret text:nil];
}

- (void)copyFromFocusedField {
    UIView *s = surface();
    UITextField *input = s.input;
    if (!s || !input || (!input.isFirstResponder && !s.wantsKeyboard)) return;
    NSString *current = input.isFirstResponder ? (input.text ?: @"") : (s.fieldText ?: input.text ?: @"");
    if (!current.length) return;
    NSRange sel = [self selectionInInput:input currentLength:current.length];
    NSString *copied = sel.length > 0 ? [current substringWithRange:sel] : current;
    UIPasteboard.generalPasteboard.string = copied;
}

- (void)selectAllInFocusedFieldAt:(CGPoint)point {
    UIView *s = surface();
    UITextField *input = s.input;
    if (!s || !input || (!input.isFirstResponder && !s.wantsKeyboard)) return;
    NSString *current = input.isFirstResponder ? (input.text ?: @"") : (s.fieldText ?: input.text ?: @"");
    if (!current.length) return;
    if (!input.isFirstResponder) [input becomeFirstResponder];
    if (![input.text isEqualToString:current]) input.text = current;
    UITextRange *all = [input textRangeFromPosition:input.beginningOfDocument toPosition:input.endOfDocument];
    if (all) input.selectedTextRange = all;
    [s send:kBloodIosEvSelect mods:0 a:0 b:(int32_t)current.length text:nil];
    __weak typeof(self) weakSelf = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        OneWindow *strongSelf = weakSelf;
        if (!strongSelf) return;
        UIEditMenuConfiguration *config = [UIEditMenuConfiguration configurationWithIdentifier:nil sourcePoint:point];
        [strongSelf->_editMenu presentEditMenuWithConfiguration:config];
    });
}

- (UIMenu *)editMenuInteraction:(UIEditMenuInteraction *)interaction
           menuForConfiguration:(UIEditMenuConfiguration *)configuration
               suggestedActions:(NSArray<UIMenuElement *> *)suggestedActions {
    (void)interaction;
    (void)suggestedActions;
    UIView *s = surface();
    UITextField *input = s.input;
    if (!s || (!input.isFirstResponder && !s.wantsKeyboard)) return nil;
    NSString *current = input.isFirstResponder ? (input.text ?: @"") : (s.fieldText ?: input.text ?: @"");
    NSMutableArray<UIAction *> *actions = [NSMutableArray array];
    __weak typeof(self) weakSelf = self;
    CGPoint point = configuration.sourcePoint;

    if (UIPasteboard.generalPasteboard.hasStrings) {
        [actions addObject:[UIAction actionWithTitle:@"Paste" image:nil identifier:nil handler:^(__kindof UIAction *action) {
            (void)action;
            [weakSelf pasteIntoFocusedField];
        }]];
    }
    if (current.length > 0) {
        [actions addObject:[UIAction actionWithTitle:@"Copy" image:nil identifier:nil handler:^(__kindof UIAction *action) {
            (void)action;
            [weakSelf copyFromFocusedField];
        }]];
        [actions addObject:[UIAction actionWithTitle:@"Select All" image:nil identifier:nil handler:^(__kindof UIAction *action) {
            (void)action;
            [weakSelf selectAllInFocusedFieldAt:point];
        }]];
    }
    if (actions.count == 0) return nil;
    return [UIMenu menuWithChildren:actions];
}

- (void)back:(UIScreenEdgePanGestureRecognizer *)pan {
    if (pan.state != UIGestureRecognizerStateEnded) return;
    BOOL far = [pan translationInView:self.view].x > self.view.bounds.size.width / 3;
    BOOL fast = [pan velocityInView:self.view].x > 500;
    if (far || fast) [surface() send:BLOOD_IOS_EV_NAV_BACK mods:BLOOD_IOS_NAV_PHASE_COMMITTED a:10000 b:0 text:nil];
}

- (void)resigned {
    // Flush unsent drafts synchronously before `BloodViewController` suspends the surface on resign-active.
    UIView *s = surface();
    if (s && ![s send:BLOOD_IOS_EV_FOREGROUND mods:0 a:0 b:0 text:nil]) {
        NSLog(@"one: surface refused resign-active draft flush event");
    }
    for (OneBell *bell in bells.allValues) pauseBell(bell, YES);
}

- (void)left {
    _wasAway = YES;
    // Keep the app alive briefly in the background so the SQLite worker finishes writing drafts flushed in `resigned`.
    UIApplication *app = UIApplication.sharedApplication;
    __block UIBackgroundTaskIdentifier task = UIBackgroundTaskInvalid;
    void (^finish)(void) = ^{
        if (task != UIBackgroundTaskInvalid) {
            UIBackgroundTaskIdentifier ending = task;
            task = UIBackgroundTaskInvalid;
            [app endBackgroundTask:ending];
        }
    };
    task = [app beginBackgroundTaskWithExpirationHandler:^{
        if (NSThread.isMainThread) {
            finish();
        } else {
            dispatch_sync(dispatch_get_main_queue(), finish);
        }
    }];
    if (task != UIBackgroundTaskInvalid) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)), dispatch_get_main_queue(), finish);
    }
}

- (void)returned {
    BOOL wasAway = _wasAway;
    _wasAway = NO;
    for (OneBell *bell in bells.allValues) pauseBell(bell, NO);
    // The surface takes no events until it has seen this notification too.
    dispatch_async(dispatch_get_main_queue(), ^{
        for (OneBell *bell in bells.allValues) {
            if (bell.wakePending) ring(bell);
        }
        if (wasAway) [surface() send:BLOOD_IOS_EV_FOREGROUND mods:0 a:1 b:0 text:nil];
    });
}

@end
