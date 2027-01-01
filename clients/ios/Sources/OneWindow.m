#import "OneWindow.h"
#import "OneApp.h"
#import "ui_abi.h"
#import <sys/socket.h>

// What `BloodSurface` has, and keeps out of its header.
@interface UIView (BloodSurface)
@property(nonatomic, readonly) uint64_t handle;
@property(nonatomic, readonly) UiMetal *renderer;
- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text;
@end

static __weak OneWindow *window;
static dispatch_source_t bell;
static int bellSocket;
/// Suspends and resumes of a source have to match, or the system stops the app.
static BOOL bellPaused;
/// The bell rang, and the phone hasn't listened since.
static BOOL wakePending;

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

static void ring(void) {
    wakePending = YES;
    if ([surface() send:BLOOD_IOS_EV_WAKE mods:0 a:0 b:0 text:nil]) return;
    // The phone took no event, so it didn't empty the socket. The system would call this again and again until someone does.
    char rung[64];
    while (recv(bellSocket, rung, sizeof rung, MSG_DONTWAIT) > 0) {}
}

static void pauseBell(BOOL pause) {
    if (!bell || pause == bellPaused) return;
    bellPaused = pause;
    if (pause) dispatch_suspend(bell);
    else dispatch_resume(bell);
}

static uint64_t openPhone(const uint8_t *snapshot, size_t length) {
    (void)snapshot, (void)length;
    NSString *fonts = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"fonts"];
    NSString *support = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject;
    NSData *parts[] = {
        utf8(fonts), utf8([support stringByAppendingPathComponent:@"the-one-app"]), utf8(ownID(@"person")),
        utf8(ownID(@"device")), utf8(argument(@"join") ?: @""),
    };
    BOOL personExplicit = argument(@"person") != nil;
    uint64_t made[2] = {0, 0};
    uint64_t phone = one_ios_open(parts[0].bytes, parts[0].length, parts[1].bytes, parts[1].length,
                                  parts[2].bytes, parts[2].length, personExplicit,
                                  parts[3].bytes, parts[3].length, parts[4].bytes, parts[4].length, made, 2);
    if (!phone) return 0;
    uint64_t desk = made[0];
    NSThread *worker = [[NSThread alloc] initWithBlock:^{
        blood_thread_enter();
        one_ios_work(desk);
        blood_thread_leave();
    }];
    worker.name = @"app.theone.worker";
    worker.qualityOfService = NSQualityOfServiceUserInitiated;
    [worker start];
    bellSocket = (int)made[1];
    bellPaused = wakePending = NO;
    bell = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)bellSocket, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(bell, ^{ ring(); });
    // The phone owns the bell's socket, so it closes only after the system stopped watching it.
    dispatch_source_set_cancel_handler(bell, ^{ blood_ios_close(phone); });
    dispatch_resume(bell);
    return phone;
}

static bool closePhone(uint64_t phone) {
    (void)phone;
    if (bell) dispatch_source_cancel(bell);
    // A paused source never gets to its cancel handler.
    pauseBell(NO);
    bell = nil;
    return true;
}

static uint32_t phoneEvent(uint64_t phone, uint32_t kind, uint32_t mods, int32_t a, int32_t b, uint64_t now, bool still,
                           const uint8_t *text, size_t length) {
    // The phone listens at every event, whatever it is.
    wakePending = NO;
    uint32_t wants = blood_ios_event(phone, kind, mods, a, b, now, still, text, length);
    // It rang during the event, maybe after the phone listened.
    if (wakePending) dispatch_async(dispatch_get_main_queue(), ^{ ring(); });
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

@implementation OneWindow {
    BOOL _wasAway;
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
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.blackColor;
    // While the keyboard moves, the page keeps its size instead of stretching.
    surface().contentMode = UIViewContentModeTopLeft;
    UIScreenEdgePanGestureRecognizer *back = [[UIScreenEdgePanGestureRecognizer alloc] initWithTarget:self action:@selector(back:)];
    back.edges = UIRectEdgeLeft;
    [self.view addGestureRecognizer:back];
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserver:self selector:@selector(resigned) name:UIApplicationWillResignActiveNotification object:nil];
    [center addObserver:self selector:@selector(left) name:UIApplicationDidEnterBackgroundNotification object:nil];
    [center addObserver:self selector:@selector(returned) name:UIApplicationDidBecomeActiveNotification object:nil];
}

- (UIStatusBarStyle)preferredStatusBarStyle { return UIStatusBarStyleLightContent; }

- (void)back:(UIScreenEdgePanGestureRecognizer *)pan {
    if (pan.state != UIGestureRecognizerStateEnded) return;
    BOOL far = [pan translationInView:self.view].x > self.view.bounds.size.width / 3;
    BOOL fast = [pan velocityInView:self.view].x > 500;
    if (far || fast) [surface() send:BLOOD_IOS_EV_NAV_BACK mods:BLOOD_IOS_NAV_PHASE_COMMITTED a:10000 b:0 text:nil];
}

- (void)resigned { pauseBell(YES); }

- (void)left { _wasAway = YES; }

- (void)returned {
    BOOL wasAway = _wasAway;
    _wasAway = NO;
    pauseBell(NO);
    // The surface takes no events until it has seen this notification too.
    dispatch_async(dispatch_get_main_queue(), ^{
        if (wakePending) ring();
        if (wasAway) [surface() send:BLOOD_IOS_EV_FOREGROUND mods:0 a:1 b:0 text:nil];
    });
}

@end
