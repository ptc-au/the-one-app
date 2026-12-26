#import "WebController.h"
#import "Look.h"
#import <WebKit/WebKit.h>
#import <arpa/inet.h>

/// Where a swipe back starts, in points from the left edge.
static const CGFloat kEdge = 24;

/// Says "light" when a page has dark words on nothing, as one without any style does, and "dark" when it doesn't. Such a page
/// counts on the white that a browser has behind it. It looks at each word it finds in sight and what is behind that, once
/// the styles are there, and again when the page changes.
static NSString *const kLook = @"(() => {"
    "const paper = document.createElement('canvas').getContext('2d', { willReadFrequently: true });"
    "paper.canvas.width = paper.canvas.height = 1;"
    "const rgba = color => { paper.clearRect(0, 0, 1, 1); paper.fillStyle = '#000'; paper.fillStyle = color; paper.fillRect(0, 0, 1, 1); return paper.getImageData(0, 0, 1, 1).data; };"
    "const paints = e => { const s = getComputedStyle(e); return s.backgroundImage !== 'none' || rgba(s.backgroundColor)[3] > 127; };"
    "const media = l => !l.media || matchMedia(l.media).matches;"
    "const waits = () => document.readyState !== 'complete' && [...document.querySelectorAll('link[rel~=stylesheet]')].some(l => !l.sheet && !l.disabled && media(l));"
    "let last = 'dark', timer = 0;"
    "const look = () => {"
        "timer = 0;"
        "if (!document.body || waits()) return;"
        "let dark = 0, light = 0;"
        "if (!paints(document.documentElement) && !paints(document.body)) {"
            "const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), range = document.createRange();"
            "for (let n = 0; n < 400 && dark + light < 40 && words.nextNode(); n++) {"
                "const on = words.currentNode.parentElement;"
                "if (!words.currentNode.data.trim() || !on) continue;"
                "range.selectNodeContents(words.currentNode);"
                "const box = range.getClientRects()[0];"
                "if (!box || !box.width || box.bottom < 0 || box.top > innerHeight) continue;"
                "const s = getComputedStyle(on), ink = rgba(s.color);"
                "if (s.visibility !== 'visible' || !ink[3]) continue;"
                "let covered = document.elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2).some(paints);"
                "for (let e = on; e && !covered; e = e.parentElement) covered = paints(e);"
                "if (covered) continue;"
                "if (ink[0] * 0.3 + ink[1] * 0.59 + ink[2] * 0.11 < 128) dark++; else light++;"
            "}"
        "}"
        "const now = dark > light ? 'light' : 'dark';"
        "if (now !== last) { last = now; webkit.messageHandlers.canvas.postMessage(now); }"
    "};"
    "const soon = () => { timer = timer || setTimeout(look, 100); };"
    "new MutationObserver(soon).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] });"
    "document.addEventListener('DOMContentLoaded', look);"
    "document.addEventListener('load', soon, true);"
    "addEventListener('load', look);"
    // One that comes back as it was left starts on black again, and nothing in it changes.
    "addEventListener('pageshow', e => { if (e.persisted) { last = 'dark'; look(); } });"
"})()";

/// WebKit holds on to who hears a page, so this one doesn't hold on to the controller.
@interface PageEar : NSObject <WKScriptMessageHandler>
@property(nonatomic, copy) void (^heard)(id body);
@end
@implementation PageEar
- (void)userContentController:(WKUserContentController *)from didReceiveScriptMessage:(WKScriptMessage *)message { (void)from; self.heard(message.body); }
@end

/// Stands in for who decides about UIKit's swipe back, and passes on only what is public. By an inner question UIKit turns
/// every touch away on a page with a back button of its own, though its other answers still let the swipe start.
@interface PopSwipe : NSObject <UIGestureRecognizerDelegate>
@property(nonatomic, weak) id<UIGestureRecognizerDelegate> owner;
@end
@implementation PopSwipe
- (BOOL)respondsToSelector:(SEL)asked { return [super respondsToSelector:asked] || (![NSStringFromSelector(asked) hasPrefix:@"_"] && [self.owner respondsToSelector:asked]); }
- (id)forwardingTargetForSelector:(SEL)asked { (void)asked; return self.owner; }
/// UIKit's own answer is no while its bar is hidden, which here it always is. There is always a page under this one.
- (BOOL)gestureRecognizerShouldBegin:(UIGestureRecognizer *)gesture { (void)gesture; return YES; }
@end

@interface WebController () <WKNavigationDelegate, WKUIDelegate, UIGestureRecognizerDelegate>
@end

@implementation WebController {
    NSURL *_url;
    NSString *_name;
    WKWebView *_web;
    /// The page's name and the menu at the top, as `nav_bar` in `screens.blood` draws them.
    UIView *_head;
    UILabel *_title;
    /// What the menu hangs from, right under the bar, where the name stays in sight.
    UIButton *_menu;
    NSLayoutConstraint *_headHeight;
    UIProgressView *_bar;
    /// Over the page when it couldn't be had.
    UIView *_failed;
    UILabel *_why;
    /// What Retry gets again.
    NSURL *_wanted;
    /// The page on its way already has a new address, so it doesn't get another.
    BOOL _renewed;
    /// The answer was turned down here, so WebKit's word about that means nothing.
    BOOL _refused;
    /// The page has loaded or failed, so a title that is still empty stays empty.
    BOOL _settled;
    /// Decides about iOS's own swipe back from the edge, while this page shows.
    PopSwipe *_swipe;
    /// Goes back in the web page's own history, or closes the first page, from as close to the edge as `_edge` in `OneIOSController.m`. A pan and not one for
    /// screen edges, as WebKit's own is: that one turns down each touch that doesn't say it came from the bezel.
    UIPanGestureRecognizer *_past;
    CGPoint _touched;
    /// Lies over the page while a finger slides a picture of it away.
    UIView *_cover;
}

- (instancetype)initWithURL:(NSURL *)url name:(NSString *)name {
    if ((self = [super initWithNibName:nil bundle:nil])) { _url = url; _name = [name copy]; }
    return self;
}

/// Whether `url` is in the Thing this was opened for: "/s/<id>/" on the person's own server.
- (BOOL)isOurs:(NSURL *)url {
    if (!self.renew) return NO;
    NSArray<NSString *> *here = url.pathComponents, *first = _url.pathComponents;
    return [url.scheme isEqual:_url.scheme] && [url.host isEqual:_url.host] && (url.port == _url.port || [url.port isEqual:_url.port])
        && here.count > 2 && [[here subarrayWithRange:NSMakeRange(0, 3)] isEqual:[first subarrayWithRange:NSMakeRange(0, 3)]];
}

- (void)loadView {
    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    // In a world of its own, so the page neither sees this nor can call it.
    WKContentWorld *world = [WKContentWorld worldWithName:@"canvas"];
    __weak WebController *weak = self;
    PageEar *ear = [[PageEar alloc] init];
    ear.heard = ^(id body) { [weak paintCanvas:[body isEqual:@"light"]]; };
    [config.userContentController addScriptMessageHandler:ear contentWorld:world name:@"canvas"];
    [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:kLook injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES inContentWorld:world]];
    _web = [[WKWebView alloc] initWithFrame:CGRectZero configuration:config];
    _web.navigationDelegate = self;
    _web.UIDelegate = self;
    _past = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(swipedBack:)];
    _past.delegate = self;
    _past.maximumNumberOfTouches = 1;
    [_web addGestureRecognizer:_past];
    // What scrolls in the page waits until this is no swipe back.
    [_web.scrollView.panGestureRecognizer requireGestureRecognizerToFail:_past];
    [_web addObserver:self forKeyPath:@"title" options:0 context:NULL];
    [_web addObserver:self forKeyPath:@"canGoBack" options:NSKeyValueObservingOptionInitial context:NULL];
    [_web addObserver:self forKeyPath:@"canGoForward" options:0 context:NULL];
    [_web addObserver:self forKeyPath:@"estimatedProgress" options:0 context:NULL];
    [_web addObserver:self forKeyPath:@"loading" options:0 context:NULL];
    _web.opaque = NO;
    [self paintCanvas:NO];
    self.view = [[UIView alloc] init];
    self.view.backgroundColor = UIColor.blackColor;
    [self.view addSubview:_web];
    [self addHead];
}

/// The bar at the top. It has the same height, signs and words in the same places as the one Blood draws, so nothing moves
/// between a page of the app and this one.
- (void)addHead {
    _head = [[UIView alloc] init];
    _title = [[UILabel alloc] init];
    _title.textColor = grey(0xed);
    _title.textAlignment = NSTextAlignmentCenter;
    _title.accessibilityTraits = UIAccessibilityTraitHeader;
    __weak WebController *weak = self;
    UIButton *back = [self button:@"chevron.left" says:@"Back"];
    [back addAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; [weak.navigationController popViewControllerAnimated:YES]; }] forControlEvents:UIControlEventPrimaryActionTriggered];
    UIButton *more = [self button:@"ellipsis" says:@"More"];
    [more addAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; WebController *me = weak; if (me) [me->_menu performPrimaryAction]; }] forControlEvents:UIControlEventPrimaryActionTriggered];
    _menu = [[UIButton alloc] init];
    _menu.showsMenuAsPrimaryAction = YES;
    // It has no words, and `more` is what VoiceOver presses.
    _menu.isAccessibilityElement = NO;
    _menu.accessibilityElementsHidden = YES;
    UIView *line = [[UIView alloc] init];
    line.backgroundColor = grey(0x1c);
    for (UIView *view in @[back, _title, more, line, _menu]) { view.translatesAutoresizingMaskIntoConstraints = NO; [_head addSubview:view]; }
    [self.view addSubview:_head];
    _head.translatesAutoresizingMaskIntoConstraints = _web.translatesAutoresizingMaskIntoConstraints = NO;
    _headHeight = [_head.heightAnchor constraintEqualToConstant:52];
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        _headHeight,
        [_head.topAnchor constraintEqualToAnchor:safe.topAnchor],
        [_head.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
        [_head.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
        [back.leadingAnchor constraintEqualToAnchor:_head.leadingAnchor constant:5.3],
        [back.centerYAnchor constraintEqualToAnchor:_head.centerYAnchor],
        [more.trailingAnchor constraintEqualToAnchor:_head.trailingAnchor constant:-4],
        [more.centerYAnchor constraintEqualToAnchor:_head.centerYAnchor],
        [_title.leadingAnchor constraintEqualToAnchor:back.trailingAnchor],
        [_title.trailingAnchor constraintEqualToAnchor:more.leadingAnchor],
        [_title.centerYAnchor constraintEqualToAnchor:_head.centerYAnchor],
        [_menu.topAnchor constraintEqualToAnchor:_head.bottomAnchor],
        [_menu.heightAnchor constraintEqualToConstant:1],
        [_menu.leadingAnchor constraintEqualToAnchor:more.leadingAnchor],
        [_menu.trailingAnchor constraintEqualToAnchor:more.trailingAnchor],
        [line.topAnchor constraintEqualToAnchor:_head.bottomAnchor],
        [line.heightAnchor constraintEqualToConstant:1],
        [line.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [line.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [_web.topAnchor constraintEqualToAnchor:line.bottomAnchor],
        [_web.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [_web.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [_web.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    ]];
    [self sizeHead];
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    for (NSString *name in @[UIContentSizeCategoryDidChangeNotification, UIAccessibilityBoldTextStatusDidChangeNotification]) [nc addObserver:self selector:@selector(sizeHead) name:name object:nil];
}

- (void)sizeHead {
    _headHeight.constant = barHeight();
    _title.font = [UIFont systemFontOfSize:16 * barScale() weight:UIFontWeightSemibold];
}

/// What shows where a page paints nothing. It is black until a page turns out to need white, so a dark one never flashes.
- (void)paintCanvas:(BOOL)light { _web.backgroundColor = _web.scrollView.backgroundColor = light ? UIColor.whiteColor : UIColor.blackColor; }

- (void)dealloc { for (NSString *path in @[@"title", @"canGoBack", @"canGoForward", @"estimatedProgress", @"loading"]) [_web removeObserver:self forKeyPath:path]; }

- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    (void)object; (void)change; (void)context;
    if ([path isEqual:@"title"]) { [self showTitle]; return; }
    if (![path hasPrefix:@"canGo"]) { [self showProgress]; return; }
    [self chooseSwipe];
    [self showWhere];
}

- (void)showProgress {
    BOOL loading = _web.loading;
    float now = (float)_web.estimatedProgress;
    // A new page starts over without the bar going backwards.
    [_bar setProgress:now animated:loading && now > _bar.progress];
    [UIView animateWithDuration:0.2 animations:^{ self->_bar.alpha = loading ? 1 : 0; }];
}

/// How far the page is, and the message with Retry that goes over a page that failed.
- (void)addCovers {
    UIColor *ink = grey(0xed);
    _bar = [[UIProgressView alloc] initWithProgressViewStyle:UIProgressViewStyleBar];
    _bar.progressTintColor = ink;
    _bar.trackTintColor = UIColor.clearColor;
    _bar.alpha = 0;
    _why = [[UILabel alloc] init];
    _why.font = [UIFont preferredFontForTextStyle:UIFontTextStyleBody];
    _why.adjustsFontForContentSizeCategory = YES;
    _why.textColor = grey(0xa0);
    _why.textAlignment = NSTextAlignmentCenter;
    _why.numberOfLines = 0;
    UIButtonConfiguration *look = UIButtonConfiguration.filledButtonConfiguration;
    look.title = @"Retry";
    look.baseBackgroundColor = ink;
    look.baseForegroundColor = UIColor.blackColor;
    look.contentInsets = NSDirectionalEdgeInsetsMake(12, 24, 12, 24);
    __weak WebController *weak = self;
    UIButton *again = [UIButton buttonWithConfiguration:look primaryAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; [weak reload]; }]];
    UIStackView *words = [[UIStackView alloc] initWithArrangedSubviews:@[_why, again]];
    words.axis = UILayoutConstraintAxisVertical;
    words.alignment = UIStackViewAlignmentCenter;
    words.spacing = 20;
    _failed = [[UIView alloc] init];
    _failed.backgroundColor = UIColor.blackColor;
    _failed.hidden = YES;
    [_failed addSubview:words];
    [self.view insertSubview:_failed aboveSubview:_web];
    [self.view addSubview:_bar];
    for (UIView *view in @[_bar, _failed, words]) view.translatesAutoresizingMaskIntoConstraints = NO;
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [_bar.topAnchor constraintEqualToAnchor:_web.topAnchor],
        [_bar.leadingAnchor constraintEqualToAnchor:_web.leadingAnchor],
        [_bar.trailingAnchor constraintEqualToAnchor:_web.trailingAnchor],
        [_bar.heightAnchor constraintEqualToConstant:2],
        [_failed.topAnchor constraintEqualToAnchor:_web.topAnchor],
        [_failed.bottomAnchor constraintEqualToAnchor:_web.bottomAnchor],
        [_failed.leadingAnchor constraintEqualToAnchor:_web.leadingAnchor],
        [_failed.trailingAnchor constraintEqualToAnchor:_web.trailingAnchor],
        [words.centerYAnchor constraintEqualToAnchor:safe.centerYAnchor],
        [words.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:32],
        [words.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor constant:-32],
    ]];
}

- (void)failedAt:(NSURL *)url because:(NSString *)why {
    _wanted = url;
    _why.text = why;
    _failed.hidden = NO;
    UIAccessibilityPostNotification(UIAccessibilityScreenChangedNotification, _why);
}

/// A swipe from the left edge goes back in the web page's history first, and then closes it. Since iOS 26 a swipe that starts
/// anywhere closes it too, but sliders, maps and cards in a page need those, so that one is off while a page shows.
- (void)chooseSwipe {
    self.navigationController.interactivePopGestureRecognizer.enabled = !_web.canGoBack;
    [self swipeAnywhere:NO];
}

- (void)swipeAnywhere:(BOOL)on {
    if (@available(iOS 26.0, *)) self.navigationController.interactiveContentPopGestureRecognizer.enabled = on;
}

- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gesture shouldReceiveTouch:(UITouch *)touch {
    (void)gesture;
    _touched = [touch locationInView:_web];
    return _touched.x < kEdge;
}
- (BOOL)gestureRecognizerShouldBegin:(UIGestureRecognizer *)gesture {
    CGPoint at = [gesture locationInView:_web];
    return !_cover && at.x - _touched.x > fabs(at.y - _touched.y);
}
/// iOS's own swipe back goes first, as the page it closes follows the finger. It only takes a finger that came over the bezel.
- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gesture shouldRequireFailureOfGestureRecognizer:(UIGestureRecognizer *)other {
    return gesture == _past && other == self.navigationController.interactivePopGestureRecognizer;
}

/// The page follows the finger, and far or fast enough it goes, as a page of the app does; see `swipedAway:` in `OneIOSController.m`.
- (void)swipedBack:(UIPanGestureRecognizer *)swipe {
    CGFloat far = _web.bounds.size.width, by = MIN(MAX([swipe translationInView:_web].x, 0), far), speed = [swipe velocityInView:_web].x;
    BOOL gone = swipe.state == UIGestureRecognizerStateEnded && speed > -200 && (by > far * 0.4 || speed > 600);
    if (!_cover && !_web.canGoBack) { if (gone) [self.navigationController popViewControllerAnimated:YES]; return; }
    if (swipe.state == UIGestureRecognizerStateBegan) {
        UIView *shown = [_web snapshotViewAfterScreenUpdates:NO];
        if (!shown) return;
        _cover = [[UIView alloc] initWithFrame:_web.bounds];
        _cover.backgroundColor = UIColor.blackColor;
        [_cover addSubview:shown];
        [_web addSubview:_cover];
    }
    if (!_cover) return;
    UIView *cover = _cover, *page = cover.subviews.firstObject;
    if (swipe.state == UIGestureRecognizerStateBegan || swipe.state == UIGestureRecognizerStateChanged) { page.transform = CGAffineTransformMakeTranslation(by, 0); return; }
    _cover = nil;
    WKBackForwardListItem *to = gone ? _web.backForwardList.backItem : nil;
    if (gone) [_web goBack];
    NSTimeInterval time = UIAccessibilityIsReduceMotionEnabled() ? 0 : MIN(MAX((gone ? far - by : by) / MAX(fabs(speed), 900), 0.08), 0.3);
    [UIView animateWithDuration:time delay:0 options:UIViewAnimationOptionCurveEaseOut animations:^{
        page.transform = CGAffineTransformMakeTranslation(gone ? far : 0, 0);
    } completion:^(BOOL finished) { (void)finished; [self lift:cover at:to tries:20]; }];
}

/// Takes the cover away once the page at `to` is there, or after a second, so the one that left doesn't show again.
- (void)lift:(UIView *)cover at:(WKBackForwardListItem *)to tries:(int)tries {
    if (!to || !tries || _web.backForwardList.currentItem == to) { [cover removeFromSuperview]; return; }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 20), dispatch_get_main_queue(), ^{ [self lift:cover at:to tries:tries - 1]; });
}

- (void)viewDidLoad {
    [super viewDidLoad];
    [self showWhere];
    [self addCovers];
    [self load:_url];
}

/// A page of the person's own server is told that it's in the app, which has its name and Reload at the top already.
- (void)load:(NSURL *)url { [_web loadRequest:[NSURLRequest requestWithURL:[self isOurs:url] ? [self say:YES in:url] : url]]; }

- (NSURL *)say:(BOOL)embedded in:(NSURL *)url {
    NSURLComponents *parts = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:YES];
    NSMutableArray<NSURLQueryItem *> *query = [NSMutableArray array];
    for (NSURLQueryItem *each in parts.percentEncodedQueryItems) if (![each.name isEqual:@"embedded"]) [query addObject:each];
    if (embedded) [query addObject:[NSURLQueryItem queryItemWithName:@"embedded" value:@"1"]];
    parts.percentEncodedQueryItems = query.count ? query : nil;
    return parts.URL ?: url;
}

/// Gets the page a new ticket, and opens the same place in it with that.
- (void)renewAt:(NSURL *)old {
    __weak WebController *weak = self;
    self.renew(^(NSURL *found) {
        WebController *me = weak;
        if (!me) return;
        if (!found) { [me failedAt:old because:@"This page has expired"]; return; }
        me->_url = found;
        // "/s/<id>/~<ticket>/" is how every address of the page starts.
        NSString *was = old.absoluteString;
        NSRange start = [was rangeOfString:@"/s/[^/]+/~[^/?#]+/?" options:NSRegularExpressionSearch];
        NSString *rest = start.location == NSNotFound ? @"" : [was substringFromIndex:NSMaxRange(start)];
        NSString *now = found.absoluteString;
        // The pattern took the slash after the old ticket, and the new address may end without one.
        if (rest.length && ![now hasSuffix:@"/"]) now = [now stringByAppendingString:@"/"];
        [me load:[NSURL URLWithString:[now stringByAppendingString:rest]] ?: found];
    });
}

- (void)viewWillAppear:(BOOL)animated {
    [super viewWillAppear:animated];
    [self chooseSwipe];
}

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    UIGestureRecognizer *edge = self.navigationController.interactivePopGestureRecognizer;
    _swipe = [[PopSwipe alloc] init];
    _swipe.owner = edge.delegate;
    edge.delegate = _swipe;
}

- (void)viewWillDisappear:(BOOL)animated {
    [super viewWillDisappear:animated];
    UIGestureRecognizer *edge = self.navigationController.interactivePopGestureRecognizer;
    if (_swipe) edge.delegate = _swipe.owner;
    _swipe = nil;
    edge.enabled = YES;
    [self swipeAnywhere:YES];
}

/// A plain sign in the bar at the top, as big and bright as the ones Blood draws, on a circle while a finger is on it. Blood makes one of 20
/// points as wide as UIKit does one of 17.5, and its arrow stands a point further in.
- (UIButton *)button:(NSString *)symbol says:(NSString *)label {
    UIButtonConfiguration *look = UIButtonConfiguration.plainButtonConfiguration;
    look.image = [UIImage systemImageNamed:symbol];
    look.preferredSymbolConfigurationForImage = [UIImageSymbolConfiguration configurationWithPointSize:17.5 weight:UIImageSymbolWeightRegular scale:UIImageSymbolScaleMedium];
    look.contentInsets = NSDirectionalEdgeInsetsZero;
    look.background.cornerRadius = 22;
    look.cornerStyle = UIButtonConfigurationCornerStyleFixed;
    look.baseForegroundColor = grey(0xed);
    UIButton *button = [UIButton buttonWithConfiguration:look primaryAction:nil];
    button.configurationUpdateHandler = ^(UIButton *each) {
        UIButtonConfiguration *now = each.configuration;
        now.background.backgroundColor = each.highlighted ? grey(0x1f) : UIColor.clearColor;
        each.configuration = now;
    };
    button.accessibilityLabel = label;
    [NSLayoutConstraint activateConstraints:@[[button.widthAnchor constraintEqualToConstant:44], [button.heightAnchor constraintEqualToConstant:44]]];
    return button;
}

// One that failed is asked for by its address, because the web view may still hold the page before it.
- (void)reload {
    _renewed = NO;
    if (_wanted || !_web.URL) [self load:_wanted ?: _url]; else [_web reload];
}
- (void)safari {
    NSURL *at = _web.URL ?: _url;
    [UIApplication.sharedApplication openURL:[self isOurs:at] ? [self say:NO in:at] : at options:@{} completionHandler:nil];
}

- (void)copyLink {
    UIPasteboard.generalPasteboard.URL = _web.URL ?: _url;
    UIAccessibilityPostNotification(UIAccessibilityAnnouncementNotification, @"Copied");
}

- (void)share {
    if (self.presentedViewController) return;
    UIActivityViewController *sheet = [[UIActivityViewController alloc] initWithActivityItems:@[_web.URL ?: _url] applicationActivities:nil];
    // Only an iPad hangs it from something, and can't show it without.
    sheet.popoverPresentationController.sourceView = _menu;
    [self presentViewController:sheet animated:YES completion:nil];
}

- (UIAction *)choice:(NSString *)title symbol:(NSString *)symbol does:(void (^)(WebController *))does {
    __weak WebController *weak = self;
    return [UIAction actionWithTitle:title image:[UIImage systemImageNamed:symbol] identifier:nil handler:^(UIAction *chosen) {
        (void)chosen;
        WebController *me = weak;
        if (me) does(me);
    }];
}

/// The site that `url` is on, or nil when that is only a number, or this very device.
static NSString *siteOf(NSURL *url) {
    NSString *host = url.host;
    struct in6_addr room;
    BOOL number = [host containsString:@":"] || (host.length && inet_pton(AF_INET, host.UTF8String, &room) == 1);
    return number || [host isEqual:@"localhost"] ? nil : host;
}

/// The page's own name. While it loads, the name from before stays: at first that is the Thing's, or none. Only a page that turns
/// out to have no name is called after its site, but an address of one's own server says nothing to a person.
- (void)showTitle {
    NSURL *at = _web.URL ?: _url;
    BOOL ours = [self isOurs:at];
    if (ours && _name.length) self.title = _name;
    else if (_web.title.length) self.title = _web.title;
    else if (_settled) self.title = (ours ? nil : siteOf(at)) ?: _name;
    else if (!self.title.length) self.title = _name;
    _title.text = self.title;
}

- (void)showWhere {
    [self showTitle];
    NSMutableArray<UIMenuElement *> *choices = [NSMutableArray array];
    if (_web.canGoBack) [choices addObject:[self choice:@"Back" symbol:@"chevron.left" does:^(WebController *me) { [me->_web goBack]; }]];
    if (_web.canGoForward) [choices addObject:[self choice:@"Forward" symbol:@"chevron.right" does:^(WebController *me) { [me->_web goForward]; }]];
    [choices addObject:[self choice:@"Reload" symbol:@"arrow.clockwise" does:^(WebController *me) { [me reload]; }]];
    [choices addObject:[self choice:@"Open in Safari" symbol:@"safari" does:^(WebController *me) { [me safari]; }]];
    // The address of a Thing's own page has a ticket in it, which lets whoever gets it in as this person. Without one it opens for nobody.
    if (![self isOurs:_web.URL ?: _url]) {
        [choices addObject:[self choice:@"Copy Link" symbol:@"link" does:^(WebController *me) { [me copyLink]; }]];
        [choices addObject:[self choice:@"Share" symbol:@"square.and.arrow.up" does:^(WebController *me) { [me share]; }]];
    }
    if (self.remove) {
        UIAction *gone = [self choice:[NSString stringWithFormat:@"Delete '%@'", _name] symbol:@"trash" does:^(WebController *me) { [me leaveAndRemove]; }];
        gone.attributes = UIMenuElementAttributesDestructive;
        // Under a line of its own, away from what a thumb is after.
        [choices addObject:[UIMenu menuWithTitle:@"" image:nil identifier:nil options:UIMenuOptionsDisplayInline children:@[gone]]];
    }
    _menu.menu = [UIMenu menuWithChildren:choices];
}

/// The question comes on the page before this one, where Undo will be too.
- (void)leaveAndRemove {
    void (^remove)(void) = self.remove;
    UINavigationController *pages = self.navigationController;
    [pages popViewControllerAnimated:YES];
    if (![pages.transitionCoordinator animateAlongsideTransition:nil completion:^(id<UIViewControllerTransitionCoordinatorContext> context) { (void)context; remove(); }]) remove();
}

- (void)webView:(WKWebView *)web didStartProvisionalNavigation:(WKNavigation *)navigation { (void)web; (void)navigation; _settled = NO; }
- (void)webView:(WKWebView *)web didCommitNavigation:(WKNavigation *)navigation {
    (void)web; (void)navigation;
    _renewed = NO;
    _wanted = nil;
    _failed.hidden = YES;
    [self paintCanvas:NO];
}
- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation {
    (void)web; (void)navigation;
    _settled = YES;
    [self showWhere];
}
- (void)webView:(WKWebView *)web didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self webView:web didFailProvisionalNavigation:navigation withError:error];
}
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)navigation;
    if (_refused) { _refused = NO; [self showWhere]; return; }
    _settled = YES;
    [self showWhere];
    // Going somewhere else before a page finished is not a problem worth showing.
    if ([error.domain isEqual:NSURLErrorDomain] && error.code == NSURLErrorCancelled) return;
    // Nor is a link that another app or a download took (102), while there is a page to stay on.
    if ([error.domain isEqual:@"WebKitErrorDomain"] && error.code == 102 && web.backForwardList.currentItem) return;
    [self failedAt:error.userInfo[NSURLErrorFailingURLErrorKey] ?: _url because:error.localizedDescription];
}
// iOS ends a page that takes too much memory, which leaves it blank.
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)web { [self failedAt:web.URL ?: _url because:@"The page stopped working"]; }

#pragma mark What a page asks

/// Shows `box`, or answers with `otherwise` when there is no place for it. WebKit must always get one answer.
- (void)show:(UIAlertController *)box otherwise:(void (^)(void))otherwise {
    if (self.presentedViewController || !self.viewIfLoaded.window) { otherwise(); return; }
    [self presentViewController:box animated:YES completion:nil];
}

- (UIAlertController *)box:(NSString *)message from:(WKFrameInfo *)frame {
    NSString *host = frame.securityOrigin.host;
    return [UIAlertController alertControllerWithTitle:host.length ? host : self.title message:message preferredStyle:UIAlertControllerStyleAlert];
}

- (void)webView:(WKWebView *)web runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))done {
    (void)web;
    UIAlertController *box = [self box:message from:frame];
    [box addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) { (void)action; done(); }]];
    [self show:box otherwise:done];
}

- (void)webView:(WKWebView *)web runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))done {
    (void)web;
    UIAlertController *box = [self box:message from:frame];
    [box addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *action) { (void)action; done(NO); }]];
    [box addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) { (void)action; done(YES); }]];
    [self show:box otherwise:^{ done(NO); }];
}

- (void)webView:(WKWebView *)web runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt defaultText:(NSString *)text initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSString *))done {
    (void)web;
    UIAlertController *box = [self box:prompt from:frame];
    [box addTextFieldWithConfigurationHandler:^(UITextField *field) { field.text = text; }];
    __weak UIAlertController *weak = box;
    [box addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *action) { (void)action; done(nil); }]];
    [box addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) { (void)action; done(weak.textFields.firstObject.text ?: @""); }]];
    [self show:box otherwise:^{ done(nil); }];
}

- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSURL *url = action.request.URL;
    NSString *scheme = url.scheme.lowercaseString;
    (void)web;
    if ([@[@"http", @"https", @"about", @"blob", @"data"] containsObject:scheme ?: @""]) { decide(WKNavigationActionPolicyAllow); return; }
    decide(WKNavigationActionPolicyCancel);
    // Mail, phone and other apps' links open there, but only when tapped.
    if (action.navigationType == WKNavigationTypeLinkActivated) [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
}

/// The server says what went wrong in JSON, which is not for people. An old ticket is one it doesn't know, and it can have a new one.
- (void)webView:(WKWebView *)web decidePolicyForNavigationResponse:(WKNavigationResponse *)answer decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    (void)web;
    NSURL *url = answer.response.URL;
    NSInteger status = [answer.response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)answer.response).statusCode : 200;
    BOOL old = status == 401 && !_renewed, json = [answer.response.MIMEType isEqual:@"application/json"];
    if (!answer.forMainFrame || status < 400 || ![self isOurs:url] || !(old || json)) {
        decide(answer.canShowMIMEType ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
        return;
    }
    _refused = YES;
    decide(WKNavigationResponsePolicyCancel);
    if (old) { _renewed = YES; [self renewAt:url]; }
    else [self failedAt:url because:status == 401 ? @"This page has expired" : @"Couldn't open this page"];
}

// Links that ask for a new window open in this one.
- (WKWebView *)webView:(WKWebView *)web createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    (void)configuration; (void)features;
    [web loadRequest:action.request];
    return nil;
}
@end
