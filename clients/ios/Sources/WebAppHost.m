#import "WebAppHost.h"
#import "Look.h"
#import <CommonCrypto/CommonDigest.h>
#import <WebKit/WebKit.h>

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

/// What is watched of the web view.
static NSArray<NSString *> *watched(void) { return @[@"canGoBack", @"estimatedProgress", @"loading"]; }

/// Where the cookies and sign-ins of a Space are kept. Its id is a UUID, and any other text makes one that is always the same.
static WKWebsiteDataStore *storeOf(NSString *space) {
    if (!space.length) return WKWebsiteDataStore.defaultDataStore;
    NSUUID *key = [[NSUUID alloc] initWithUUIDString:space];
    if (!key) {
        NSData *text = [space dataUsingEncoding:NSUTF8StringEncoding];
        unsigned char hash[CC_SHA256_DIGEST_LENGTH];
        CC_SHA256(text.bytes, (CC_LONG)text.length, hash);
        key = [[NSUUID alloc] initWithUUIDBytes:hash];
    }
    return [WKWebsiteDataStore dataStoreForIdentifier:key];
}

static BOOL isWeb(NSURL *url) { return url.host.length && [@[@"http", @"https"] containsObject:url.scheme.lowercaseString ?: @""]; }

/// Whether both web addresses have the same scheme, host and port, however each is written.
static BOOL sameOrigin(NSURL *a, NSURL *b) {
    NSArray *(^origin)(NSURL *) = ^NSArray *(NSURL *url) {
        NSString *scheme = url.scheme.lowercaseString ?: @"";
        return @[scheme, url.host.lowercaseString ?: @"", url.port ?: ([scheme isEqual:@"https"] ? @443 : @80)];
    };
    return isWeb(a) && isWeb(b) && [origin(a) isEqual:origin(b)];
}

@interface WebAppHost () <WKNavigationDelegate, WKUIDelegate>
@end

@implementation WebAppHost {
    /// The app's first page.
    NSURL *_url;
    NSString *_name, *_space;
    WKWebView *_web;
    /// The bar at the top, as `nav_bar` in `screens.blood` draws it.
    UIView *_head;
    UILabel *_title;
    NSLayoutConstraint *_headHeight;
    UIProgressView *_bar;
    /// Over the page when it couldn't be had.
    UIView *_failed;
    UILabel *_why;
    /// What Retry gets again.
    NSURL *_wanted;
    /// The page on its way already has a new ticket, so it doesn't get another.
    BOOL _renewed;
    /// The answer was turned down here, so WebKit's word about that means nothing.
    BOOL _refused;
    /// Decides about iOS's own swipe back from the edge, while this page shows.
    PopSwipe *_swipe;
}

- (instancetype)initWithURL:(NSURL *)url name:(NSString *)name space:(NSString *)space {
    if ((self = [super initWithNibName:nil bundle:nil])) { _url = url; _name = [name copy]; _space = [space copy]; }
    return self;
}

/// Whether `url` is in the Thing this was opened for: "/s/<id>/" on the person's own server.
- (BOOL)isOurs:(NSURL *)url {
    NSArray<NSString *> *here = url.pathComponents, *first = _url.pathComponents;
    return self.renew && sameOrigin(url, _url) && here.count > 2 && first.count > 2 && [here[1] isEqual:first[1]] && [here[2] isEqual:first[2]];
}

#pragma mark What is on screen

- (void)loadView {
    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.websiteDataStore = storeOf(_space);
    _web = [[WKWebView alloc] initWithFrame:CGRectZero configuration:config];
    _web.navigationDelegate = self;
    _web.UIDelegate = self;
    _web.allowsBackForwardNavigationGestures = YES;
    _web.backgroundColor = _web.scrollView.backgroundColor = UIColor.blackColor;
    // Black until a page is there, so a dark one never flashes white; see `didFinishNavigation`.
    _web.opaque = NO;
    for (NSString *path in watched()) [_web addObserver:self forKeyPath:path options:0 context:NULL];
    self.view = [[UIView alloc] init];
    self.view.backgroundColor = UIColor.blackColor;
    self.title = _name;
    [self.view addSubview:_web];
    [self addHead];
    [self addCovers];
}

- (void)dealloc { for (NSString *path in watched()) [_web removeObserver:self forKeyPath:path]; }

/// The bar has the same height, sign and words in the same places as the one Blood draws, so nothing moves between a page of the app and this one.
- (void)addHead {
    _head = [[UIView alloc] init];
    _title = [[UILabel alloc] init];
    _title.text = _name;
    _title.textColor = grey(0xed);
    _title.textAlignment = NSTextAlignmentCenter;
    _title.accessibilityTraits = UIAccessibilityTraitHeader;
    UIButton *back = [self backButton];
    UIView *line = [[UIView alloc] init];
    line.backgroundColor = grey(0x1c);
    for (UIView *view in @[back, _title, line]) { view.translatesAutoresizingMaskIntoConstraints = NO; [_head addSubview:view]; }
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
        [_title.leadingAnchor constraintEqualToAnchor:back.trailingAnchor],
        // As much room as Back takes, so the name is in the middle.
        [_title.trailingAnchor constraintEqualToAnchor:_head.trailingAnchor constant:-49.3],
        [_title.centerYAnchor constraintEqualToAnchor:_head.centerYAnchor],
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

/// As big and bright as the one Blood draws, on a circle while a finger is on it. Blood makes a sign of 20 points as wide as UIKit does one of
/// 17.5, and its arrow stands a point further in.
- (UIButton *)backButton {
    UIButtonConfiguration *look = UIButtonConfiguration.plainButtonConfiguration;
    look.image = [UIImage systemImageNamed:@"chevron.left"];
    look.preferredSymbolConfigurationForImage = [UIImageSymbolConfiguration configurationWithPointSize:17.5 weight:UIImageSymbolWeightRegular scale:UIImageSymbolScaleMedium];
    look.contentInsets = NSDirectionalEdgeInsetsZero;
    look.background.cornerRadius = 22;
    look.cornerStyle = UIButtonConfigurationCornerStyleFixed;
    look.baseForegroundColor = grey(0xed);
    __weak WebAppHost *weak = self;
    UIButton *back = [UIButton buttonWithConfiguration:look primaryAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; [weak.navigationController popViewControllerAnimated:YES]; }]];
    back.configurationUpdateHandler = ^(UIButton *each) {
        UIButtonConfiguration *now = each.configuration;
        now.background.backgroundColor = each.highlighted ? grey(0x1f) : UIColor.clearColor;
        each.configuration = now;
    };
    back.accessibilityLabel = @"Back";
    [NSLayoutConstraint activateConstraints:@[[back.widthAnchor constraintEqualToConstant:44], [back.heightAnchor constraintEqualToConstant:44]]];
    return back;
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
    __weak WebAppHost *weak = self;
    UIButton *again = [UIButton buttonWithConfiguration:look primaryAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; [weak retry]; }]];
    UIStackView *words = [[UIStackView alloc] initWithArrangedSubviews:@[_why, again]];
    words.axis = UILayoutConstraintAxisVertical;
    words.alignment = UIStackViewAlignmentCenter;
    words.spacing = 20;
    _failed = [[UIView alloc] init];
    _failed.backgroundColor = UIColor.blackColor;
    _failed.hidden = YES;
    [_failed addSubview:words];
    [self.view addSubview:_failed];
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

- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    (void)object; (void)change; (void)context;
    if ([path isEqual:@"canGoBack"]) { [self chooseSwipe]; return; }
    BOOL loading = _web.loading;
    float now = (float)_web.estimatedProgress;
    // A new page starts over without the bar going backwards.
    [_bar setProgress:now animated:loading && now > _bar.progress];
    [UIView animateWithDuration:0.2 animations:^{ self->_bar.alpha = loading ? 1 : 0; }];
}

- (void)failedAt:(NSURL *)url because:(NSString *)why {
    _wanted = url;
    _why.text = why;
    _failed.hidden = NO;
    UIAccessibilityPostNotification(UIAccessibilityScreenChangedNotification, _why);
}

#pragma mark Swipes

/// A swipe from the left edge goes back in the app's own history first, which WebKit does, and then closes it. Since iOS 26 a swipe that starts
/// anywhere closes it too, but sliders, maps and cards in a page need those, so that one is off while a page shows.
- (void)chooseSwipe {
    self.navigationController.interactivePopGestureRecognizer.enabled = !_web.canGoBack;
    [self swipeAnywhere:NO];
}

- (void)swipeAnywhere:(BOOL)on {
    if (@available(iOS 26.0, *)) self.navigationController.interactiveContentPopGestureRecognizer.enabled = on;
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

#pragma mark Loading

- (void)viewDidLoad {
    [super viewDidLoad];
    [self load:_url];
}

/// A page of the person's own server is told that it's in the app, which has its name at the top already.
- (void)load:(NSURL *)url { [_web loadRequest:[NSURLRequest requestWithURL:[self isOurs:url] ? [self say:YES in:url] : url]]; }

- (void)retry {
    _renewed = NO;
    [self load:_wanted ?: _url];
}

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
    __weak WebAppHost *weak = self;
    self.renew(^(NSURL *found) {
        WebAppHost *me = weak;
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

/// Opens in Safari what isn't for this page.
- (void)leaveFor:(NSURL *)url {
    [UIApplication.sharedApplication openURL:[self isOurs:url] ? [self say:NO in:url] : url options:@{} completionHandler:nil];
}

- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    NSURL *url = action.request.URL;
    if (isWeb(url)) {
        // One for a new window has no frame yet, and `createWebViewWithConfiguration` below hears of it next.
        BOOL leaves = action.targetFrame.mainFrame && !sameOrigin(url, _url);
        decide(leaves ? WKNavigationActionPolicyCancel : WKNavigationActionPolicyAllow);
        if (!leaves) return;
        [self leaveFor:url];
        // The app's first page led away, so there is nothing here to stay on.
        if (!web.backForwardList.currentItem) [self failedAt:_url because:@"This page opened in Safari"];
        return;
    }
    if ([@[@"about", @"blob", @"data"] containsObject:url.scheme.lowercaseString ?: @""]) { decide(WKNavigationActionPolicyAllow); return; }
    decide(WKNavigationActionPolicyCancel);
    // Mail, phone and other apps' links open there, but only when tapped.
    if (action.navigationType == WKNavigationTypeLinkActivated) [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
}

- (WKWebView *)webView:(WKWebView *)web createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    (void)web; (void)configuration; (void)features;
    if (isWeb(action.request.URL)) [self leaveFor:action.request.URL];
    return nil;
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

- (void)webView:(WKWebView *)web didCommitNavigation:(WKNavigation *)navigation {
    (void)navigation;
    _renewed = NO;
    _wanted = nil;
    _failed.hidden = YES;
    web.opaque = NO;
}
/// A page that paints no background counts on the white that a browser has behind it.
- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation { (void)navigation; web.opaque = YES; }
- (void)webView:(WKWebView *)web didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self webView:web didFailProvisionalNavigation:navigation withError:error];
}
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)navigation;
    if (_refused) { _refused = NO; return; }
    // Going somewhere else before a page finished is not a problem worth showing.
    if ([error.domain isEqual:NSURLErrorDomain] && error.code == NSURLErrorCancelled) return;
    // Nor is a page that went to Safari or a download that was turned down (102), while there is a page or a message to stay on.
    if ([error.domain isEqual:@"WebKitErrorDomain"] && error.code == 102 && (web.backForwardList.currentItem || !_failed.hidden)) return;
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
@end
