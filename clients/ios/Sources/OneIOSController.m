#import "OneIOSController.h"
#import "BloodApp.h"
#import "Keychain.h"
#import "WebController.h"
#import "mac/ui_abi.h"

// A dev build can start signed in. DevConfig.h is not in git:
//   #define ONE_DEV_SERVER @"http://100.x.y.z:8780"
//   #define ONE_DEV_TOKEN @"..."
#if DEBUG && __has_include("DevConfig.h")
#import "DevConfig.h"
#endif

/// While a session works, its words should seem to be typed. Otherwise there is little to hear.
static const NSTimeInterval kBusySeconds = 0.6, kQuietSeconds = 2.5;
/// The slot `rich.blood` draws italics with. The system's own italic has no public name.
static const uint32_t kItalicFace = 16;
static NSString *const kItalicName = @"HelveticaNeue-Italic";
/// A key press. `ui_host_abi.h` has the number but no name for it.
static const uint32_t kKeyEvent = 7;
/// A finger that moves sideways over code or a table; see `EV_SLIDE` in `phone.blood`.
static const uint32_t kSlideEvent = 512;
/// Where a swipe back starts, in points from the left edge.
static const CGFloat kEdge = 24;
/// Goes before text for the clipboard; see `COPY_URL` in `app.blood`.
static NSString *const kCopy = @"one-ios:copy:";
/// The same for a question and for a message in full, both with JSON behind them.
static NSString *const kConfirm = @"one-ios:confirm:", *const kMessage = @"one-ios:message:";
/// Used until a person picks another in Settings.
static NSString *const kDefaultServer = @"https://workspace.pizzly-chromatic.ts.net:8780";

/// The parts of BloodViewController's own view this needs. Its class is private, but these are its properties.
@protocol OneBloodSurface <NSObject>
@property(nonatomic, readonly) uint64_t handle;
@property(nonatomic, readonly) CADisplayLink *link;
@property(nonatomic, readonly) UiMetal *renderer;
- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text;
@end

static UIColor *textColor(void) { return [UIColor colorWithRed:0xf1 / 255.0 green:0xf1 / 255.0 blue:0xf0 / 255.0 alpha:1]; }
static UIColor *caretColor(void) { return [UIColor colorWithRed:0xdc / 255.0 green:0xb3 / 255.0 blue:0x5c / 255.0 alpha:1]; }

/// A message while it is typed. Blood draws the box around it.
@interface DraftView : UITextView
@property(nonatomic, copy) void (^onSend)(void);
@end

@implementation DraftView
- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame textContainer:nil])) return nil;
    self.backgroundColor = UIColor.clearColor;
    self.textColor = textColor();
    self.tintColor = caretColor();
    self.textContainerInset = UIEdgeInsetsMake(12, 8, 12, 8);
    self.textContainer.lineFragmentPadding = 4;
    self.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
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
    self.tintColor = caretColor();
    self.hidden = YES;
    return self;
}
- (CGRect)textRectForBounds:(CGRect)bounds { return CGRectInset(bounds, 12, 0); }
- (CGRect)editingRectForBounds:(CGRect)bounds { return CGRectInset(bounds, 12, 0); }
/// Sets it up for "line", "search" or "secret".
- (void)take:(NSString *)kind {
    BOOL secret = [kind isEqual:@"secret"], plain = secret || [kind isEqual:@"search"];
    self.secureTextEntry = secret;
    // A key isn't a password or a code from a text message, so the keyboard shouldn't offer those.
    self.textContentType = nil;
    self.autocorrectionType = plain ? UITextAutocorrectionTypeNo : UITextAutocorrectionTypeDefault;
    self.spellCheckingType = plain ? UITextSpellCheckingTypeNo : UITextSpellCheckingTypeDefault;
    self.autocapitalizationType = plain ? UITextAutocapitalizationTypeNone : UITextAutocapitalizationTypeSentences;
    self.smartQuotesType = plain ? UITextSmartQuotesTypeNo : UITextSmartQuotesTypeDefault;
    self.smartDashesType = plain ? UITextSmartDashesTypeNo : UITextSmartDashesTypeDefault;
    self.returnKeyType = [kind isEqual:@"search"] ? UIReturnKeySearch : UIReturnKeyDone;
    [self reloadInputViews];
}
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

static NSString *notReached(NSInteger status) { return [NSString stringWithFormat:@"Couldn't reach the server (%ld)", (long)status]; }

static id jsonAfter(NSString *url, NSString *prefix) { return jsonOf([[url substringFromIndex:prefix.length] dataUsingEncoding:NSUTF8StringEncoding]); }

/// `scheme://host:port` of what a person typed, or nil. Without a scheme, an IP address gets http.
static NSString *serverFrom(NSString *typed) {
    NSString *text = [typed stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (![text containsString:@"://"]) {
        BOOL ip = [text rangeOfString:@"^[0-9.]+(:[0-9]+)?/*$" options:NSRegularExpressionSearch].location != NSNotFound;
        text = [(ip ? @"http://" : @"https://") stringByAppendingString:text];
    }
    NSURLComponents *parts = [NSURLComponents componentsWithString:text];
    NSString *scheme = parts.scheme.lowercaseString;
    if (!parts.host.length || parts.user || parts.password || !([scheme isEqual:@"http"] || [scheme isEqual:@"https"])) return nil;
    NSString *port = parts.port ? [NSString stringWithFormat:@":%@", parts.port] : @"";
    return [NSString stringWithFormat:@"%@://%@%@", scheme, parts.host.lowercaseString, port];
}

@interface OneIOSController () <NSURLSessionTaskDelegate, UITextViewDelegate, UITextFieldDelegate, UIGestureRecognizerDelegate>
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
    BOOL _introduced, _readAgain, _live;
    NSString *_problem;
    /// What the server called the snapshot on screen, so it can answer that nothing changed.
    NSString *_etag;
    /// The snapshot on screen when it isn't on disk yet.
    NSData *_unsaved;
    UIPanGestureRecognizer *_edge, *_slide;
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

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor colorNamed:@"Background"];
    _surface = (UIView<OneBloodSurface> *)self.view.subviews.firstObject;

    _draft = [[DraftView alloc] initWithFrame:CGRectZero];
    _draft.delegate = self;
    [self.view addSubview:_draft];
    _line = [[LineField alloc] initWithFrame:CGRectZero];
    _line.delegate = self;
    [_line addTarget:self action:@selector(sendDraft) forControlEvents:UIControlEventEditingChanged];
    [self.view addSubview:_line];
    _edge = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(swipedBack:)];
    _slide = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(slid:)];
    for (UIPanGestureRecognizer *pan in @[_edge, _slide]) {
        pan.delegate = self;
        pan.maximumNumberOfTouches = 1;
        [self.view addGestureRecognizer:pan];
    }

    NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    config.HTTPShouldSetCookies = NO;
    config.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:NSOperationQueue.mainQueue];

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(textSizeChanged) name:UIContentSizeCategoryDidChangeNotification object:nil];
    [self setFonts];
    [nc addObserver:self selector:@selector(start) name:UIApplicationDidBecomeActiveNotification object:nil];
    [nc addObserver:self selector:@selector(stop) name:UIApplicationWillResignActiveNotification object:nil];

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

- (void)dealloc {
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
    [self dropQuickReads];
    [self saveSnapshot];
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
        const char *italic = kItalicName.UTF8String;
        ui_metal_register_face(_surface.renderer, kItalicFace, (const uint8_t *)italic, strlen(italic), 0);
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
    for (NSData *body; (body = take(handle, blood_ios_take_action));) { [_outbox addObject:body]; asked = YES; }
    if (asked) { [self post]; [self pace]; }
    [self placeDraft];
    for (NSData *data; (data = take(handle, blood_ios_take_url));) {
        NSString *url = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        dispatch_async(dispatch_get_main_queue(), ^{
            if ([url isEqual:@"one-ios:configure"]) [self configure];
            else if ([url isEqual:@"one-ios:reconnect"]) [self reconnect];
            else if ([url isEqual:@"one-ios:sign-out"]) [self signOut];
            else if ([url hasPrefix:kConfirm]) [self confirm:jsonAfter(url, kConfirm)];
            else if ([url hasPrefix:kMessage]) [self getMessage:jsonAfter(url, kMessage)];
            else if ([url hasPrefix:kCopy]) UIPasteboard.generalPasteboard.string = [url substringFromIndex:kCopy.length];
            else [self open:url];
        });
    }
}

/// A swipe back starts at the left edge. Everywhere else a sideways finger slides what is too wide.
- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gesture shouldReceiveTouch:(UITouch *)touch {
    BOOL edge = [touch locationInView:self.view].x < kEdge;
    return gesture == _edge ? edge : !edge && touch.view == _surface;
}

- (BOOL)gestureRecognizerShouldBegin:(UIGestureRecognizer *)gesture {
    CGPoint moved = [(UIPanGestureRecognizer *)gesture translationInView:self.view];
    return (gesture == _edge ? moved.x : fabs(moved.x)) > fabs(moved.y);
}

- (void)slid:(UIPanGestureRecognizer *)pan {
    CGFloat by = [pan translationInView:self.view].x;
    [pan setTranslation:CGPointZero inView:self.view];
    [_surface send:kSlideEvent mods:0 a:(int32_t)lrint(by * 16) b:0 text:nil];
    if (pan.state == UIGestureRecognizerStateEnded) [_surface send:kSlideEvent mods:0 a:(int32_t)lrint([pan velocityInView:self.view].x) b:1 text:nil];
}

- (void)swipedBack:(UIPanGestureRecognizer *)swipe {
    if (swipe.state != UIGestureRecognizerStateEnded) return;
    if ([swipe translationInView:self.view].x > 80 || [swipe velocityInView:self.view].x > 600) [self news:@{@"back": @YES}];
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
        if (!_draftID) return;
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
    for (NSMutableDictionary *session in [self rows:@"sessions" of:snapshot]) [session removeObjectForKey:@"secret"];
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

- (NSMutableURLRequest *)request:(NSString *)path {
    NSURL *url = _server.length ? [NSURL URLWithString:[_server stringByAppendingString:path]] : nil;
    if (!url) return nil;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    NSString *token = keychainToken(_server);
    if (token.length) [request setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
    return request;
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
    NSMutableURLRequest *request = [self request:@"/api/shell/snapshot"];
    if (!request) return;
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
        } else [me offline:status == 0 ? @"" : status == 200 ? @"Couldn't read the server's answer" : notReached(status)];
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
    if (!request) return;
    NSData *body = _outbox.firstObject;
    [_outbox removeObjectAtIndex:0];
    request.HTTPMethod = @"POST";
    request.HTTPBody = body;
    request.timeoutInterval = 60;
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    __weak OneIOSController *weak = self;
    __block NSURLSessionTask *task = nil;
    task = [_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        OneIOSController *me = weak;
        if (!me || me->_posting != task) return;
        me->_posting = nil;
        me->_sending = nil;
        // Blood may have shown a change that the server didn't make, so the next snapshot must come in full.
        me->_etag = nil;
        NSInteger status = error ? 0 : ((NSHTTPURLResponse *)response).statusCode;
        id answer = jsonOf(data);
        if (status >= 200 && status < 300) {
            NSString *page = textIn(answer, @"open");
            if (page.length) [me open:page];
            NSString *made = [textIn(jsonOf(body), @"action") isEqual:@"session.new"] ? textIn(answer, @"id") : nil;
            if (made.length) [me news:@{@"created": made}];
            if (me->_timer) [me readSoon];
        } else {
            // A snapshot asked for before this can't say whether it arrived.
            [me->_reading cancel];
            me->_reading = nil;
            NSString *notice = status == 401 ? @"Sign in first" : textIn(answer, @"error") ?: status ? notReached(status) : @"Couldn't reach the server";
            [me failed:body notice:notice unknown:status == 0];
            if (status == 401) [me news:@{@"link": @"sign_in"}];
        }
        [me read];
        [me post];
    }];
    _posting = task;
    _sending = body;
    [task resume];
}

/// Gives an action back to Blood, so nothing typed is lost. `unknown` says the server may have it all the same.
- (void)failed:(NSData *)body notice:(NSString *)notice unknown:(BOOL)unknown {
    NSMutableDictionary *sent = [jsonOf(body) mutableCopy];
    // Blood still has the secret, and it goes nowhere else.
    [sent removeObjectForKey:@"value"];
    NSMutableDictionary *news = [@{@"unknown": @(unknown)} mutableCopy];
    news[@"failed"] = sent;
    news[@"notice"] = notice;
    [self news:news];
}

/// Gets one message with nothing cut, such as the output of a long build.
- (void)getMessage:(NSDictionary *)which {
    NSString *session = textIn(which, @"session"), *message = textIn(which, @"id");
    if (!session || !message) return;
    NSCharacterSet *plain = [NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"];
    NSString *path = [NSString stringWithFormat:@"/api/shell/session/%@/message/%@", [session stringByAddingPercentEncodingWithAllowedCharacters:plain], [message stringByAddingPercentEncodingWithAllowedCharacters:plain]];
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
    [sure addAction:[UIAlertAction actionWithTitle:textIn(question, @"button") style:UIAlertActionStyleDestructive handler:^(UIAlertAction *action) {
        (void)action;
        [weak news:@{@"confirmed": question[@"n"]}];
    }]];
    [self presentViewController:sure animated:YES completion:nil];
}

- (void)open:(NSString *)address {
    NSURL *url = [NSURL URLWithString:address relativeToURL:[NSURL URLWithString:_server]].absoluteURL;
    NSString *scheme = url.scheme.lowercaseString;
    if (!url.host.length || !([scheme isEqual:@"http"] || [scheme isEqual:@"https"])) { [self news:@{@"notice": @"That isn't a web address"}]; return; }
    if (self.presentedViewController) return;
    UINavigationController *page = [[UINavigationController alloc] initWithRootViewController:[[WebController alloc] initWithURL:url]];
    page.toolbarHidden = NO;
    page.modalPresentationStyle = UIModalPresentationFullScreen;
    [self presentViewController:page animated:YES completion:nil];
}

- (void)configure {
    if (self.presentedViewController) return;
    UIAlertController *form = [UIAlertController alertControllerWithTitle:@"Server & Token" message:nil preferredStyle:UIAlertControllerStyleAlert];
    NSString *now = _server;
    [form addTextFieldWithConfigurationHandler:^(UITextField *field) {
        field.text = now;
        field.placeholder = kDefaultServer;
        field.keyboardType = UIKeyboardTypeURL;
        field.autocapitalizationType = UITextAutocapitalizationTypeNone;
        field.autocorrectionType = UITextAutocorrectionTypeNo;
        field.accessibilityLabel = @"Server";
    }];
    [form addTextFieldWithConfigurationHandler:^(UITextField *field) {
        field.placeholder = keychainToken(now).length ? @"Token (saved)" : @"Token";
        field.secureTextEntry = YES;
        field.accessibilityLabel = @"Token";
    }];
    __weak UIAlertController *weakForm = form;
    [form addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:nil]];
    UIAlertAction *save = [UIAlertAction actionWithTitle:@"Save" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
        (void)action;
        [self useServer:weakForm.textFields[0].text token:weakForm.textFields[1].text];
    }];
    [form addAction:save];
    form.preferredAction = save;
    [self presentViewController:form animated:YES completion:nil];
}

- (void)useServer:(NSString *)typed token:(NSString *)typedToken {
    NSString *server = serverFrom(typed);
    if (!server) { [self news:@{@"notice": @"That isn't a server address"}]; return; }
    NSString *token = [typedToken stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (token.length && !keychainSetToken(server, token)) { [self news:@{@"notice": @"The Keychain didn't save the token"}]; return; }
    if (token.length || ![server isEqual:_server]) [self forgetSnapshot];
    NSData *cut = [server isEqual:_server] ? _sending : nil;
    [self dropRequests];
    if (![server isEqual:_server]) [_outbox removeAllObjects];
    _server = server;
    [self news:@{@"server": server, @"link": @"connecting", @"signed_in": @([self hasToken])}];
    // It was on its way to this same server, so the next snapshot says whether it got there.
    if (cut) [self failed:cut notice:nil unknown:YES];
    [self read];
    [self post];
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
        if (!keychainSetToken(me->_server, nil)) { [me news:@{@"notice": @"The Keychain didn't let go of the token"}]; return; }
        [me dropRequests];
        [me->_outbox removeAllObjects];
        [me forgetSnapshot];
        [me news:@{@"signed_out": @YES}];
        [me read];
    }]];
    [self presentViewController:sure animated:YES completion:nil];
}
@end
