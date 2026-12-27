#import "WebController.h"
#import "Look.h"
#import <CommonCrypto/CommonDigest.h>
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

/// What is watched of the web view.
static NSArray<NSString *> *watched(void) { return @[@"title", @"canGoBack", @"canGoForward", @"estimatedProgress", @"loading", @"URL"]; }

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

/// Whether both are the same place, however each is written: a site's first page has a slash at the end or none.
static BOOL urlsMatch(NSURL *a, NSURL *b) {
    if (!a || !b) return NO;
    NSArray *(^parts)(NSURL *) = ^NSArray *(NSURL *url) {
        NSURLComponents *all = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:YES];
        NSString *scheme = all.scheme.lowercaseString ?: @"", *path = all.percentEncodedPath;
        return @[scheme, all.host.lowercaseString ?: @"", all.port ?: ([scheme isEqual:@"https"] ? @443 : @80), path.length ? path : @"/",
                 all.percentEncodedQuery ?: @"", all.percentEncodedFragment ?: @""];
    };
    return [parts(a) isEqual:parts(b)];
}

/// Turns what a person typed into an address, as `address_of` does in the desktop's `app.blood`: words are a search. Nil when it is nothing to open.
static NSURL *addressOf(NSString *typed, BOOL *search) {
    *search = NO;
    BOOL (^is)(NSString *) = ^BOOL(NSString *pattern) { return [typed rangeOfString:pattern options:NSRegularExpressionSearch | NSCaseInsensitiveSearch].location != NSNotFound; };
    NSString *text = nil;
    if (is(@"^https?://")) text = typed;
    // Such an address is no words to search for either: that would send it to a stranger.
    else if (is(@"^(file|javascript|data):\\S")) return nil;
    else if (is(@"^(localhost|127\\.0\\.0\\.1)([:/?#]\\S*)?$")) text = [@"http://" stringByAppendingString:typed];
    else if (is(@"^\\S*\\.\\S*$")) text = [@"https://" stringByAppendingString:typed];
    else {
        *search = YES;
        NSCharacterSet *plain = [NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"];
        text = [@"https://duckduckgo.com/?q=" stringByAppendingString:[typed stringByAddingPercentEncodingWithAllowedCharacters:plain] ?: @""];
    }
    NSURL *url = [NSURL URLWithString:text];
    return isWeb(url) ? url : nil;
}

/// The site that `url` is on, as short as people say it.
static NSString *shortSite(NSURL *url) {
    NSString *host = url.host ?: @"";
    return [host hasPrefix:@"www."] ? [host substringFromIndex:4] : host;
}

/// How high the bar is that says a link's page is not where it started.
static CGFloat driftHeight(void) { return 38 * MAX(barScale(), 1.0); }

@interface WebController () <WKNavigationDelegate, WKUIDelegate, UIGestureRecognizerDelegate, UITextFieldDelegate>
@end

@implementation WebController {
    /// What this was opened for. For a link it is the address that is saved, and a new tab has none at first.
    NSURL *_url;
    NSString *_name, *_space;
    WKWebView *_web;
    /// The page's name and the menu at the top, as `nav_bar` in `screens.blood` draws them.
    UIView *_head;
    UILabel *_title;
    /// What the menu hangs from, right under the bar, where the name stays in sight.
    UIButton *_menu;
    UIButton *_more;
    NSLayoutConstraint *_headHeight;
    /// In place of `_title` on the page of a link.
    UITextField *_address;
    NSLayoutConstraint *_addressHeight;
    /// Somebody types in `_address`, so what is there stays.
    BOOL _typing;
    /// Under the page's top edge, which makes room for it while the page is not where the link starts.
    UIView *_drift;
    UILabel *_saved;
    BOOL _drifted;
    NSLayoutConstraint *_webTop;
    /// On its way to `_url`, and where that led: a site may send each visitor on to another address, and that is no drift.
    WKNavigation *_homing;
    NSURL *_home;
    /// Over the page of a new tab, and over any other while an address is typed.
    UIControl *_blank, *_shade;
    /// The keyboard came up by itself, which it does once.
    BOOL _asked;
    /// The link of a new tab is being made.
    BOOL _creating;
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

- (instancetype)initWithURL:(NSURL *)url name:(NSString *)name space:(NSString *)space {
    if ((self = [super initWithNibName:nil bundle:nil])) { _url = url; _name = [name copy]; _space = [space copy]; }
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
    config.websiteDataStore = storeOf(_space);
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
    for (NSString *path in watched()) [_web addObserver:self forKeyPath:path options:[path isEqual:@"canGoBack"] ? NSKeyValueObservingOptionInitial : 0 context:NULL];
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
    if (self.isLink) [self addAddress];
    else {
        _title = [[UILabel alloc] init];
        _title.textColor = grey(0xed);
        _title.textAlignment = NSTextAlignmentCenter;
        _title.accessibilityTraits = UIAccessibilityTraitHeader;
    }
    UIView *middle = self.isLink ? _address : _title;
    CGFloat beside = self.isLink ? 4 : 0;
    __weak WebController *weak = self;
    UIButton *back = [self button:@"chevron.left" says:@"Back"];
    [back addAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; [weak.navigationController popViewControllerAnimated:YES]; }] forControlEvents:UIControlEventPrimaryActionTriggered];
    UIButton *more = _more = [self button:@"ellipsis" says:@"More"];
    [more addAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; WebController *me = weak; if (me) [me->_menu performPrimaryAction]; }] forControlEvents:UIControlEventPrimaryActionTriggered];
    _menu = [[UIButton alloc] init];
    _menu.showsMenuAsPrimaryAction = YES;
    // It has no words, and `more` is what VoiceOver presses.
    _menu.isAccessibilityElement = NO;
    _menu.accessibilityElementsHidden = YES;
    UIView *line = [[UIView alloc] init];
    line.backgroundColor = grey(0x1c);
    for (UIView *view in @[back, middle, more, line, _menu]) { view.translatesAutoresizingMaskIntoConstraints = NO; [_head addSubview:view]; }
    [self.view addSubview:_head];
    _head.translatesAutoresizingMaskIntoConstraints = _web.translatesAutoresizingMaskIntoConstraints = NO;
    _headHeight = [_head.heightAnchor constraintEqualToConstant:52];
    _webTop = [_web.topAnchor constraintEqualToAnchor:line.bottomAnchor];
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
        [middle.leadingAnchor constraintEqualToAnchor:back.trailingAnchor constant:beside],
        [middle.trailingAnchor constraintEqualToAnchor:more.leadingAnchor constant:-beside],
        [middle.centerYAnchor constraintEqualToAnchor:_head.centerYAnchor],
        [_menu.topAnchor constraintEqualToAnchor:_head.bottomAnchor],
        [_menu.heightAnchor constraintEqualToConstant:1],
        [_menu.leadingAnchor constraintEqualToAnchor:more.leadingAnchor],
        [_menu.trailingAnchor constraintEqualToAnchor:more.trailingAnchor],
        [line.topAnchor constraintEqualToAnchor:_head.bottomAnchor],
        [line.heightAnchor constraintEqualToConstant:1],
        [line.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [line.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        _webTop,
        [_web.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [_web.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [_web.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    ]];
    if (self.isLink) [self addDrift];
    [self sizeHead];
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    for (NSString *name in @[UIContentSizeCategoryDidChangeNotification, UIAccessibilityBoldTextStatusDidChangeNotification]) [nc addObserver:self selector:@selector(sizeHead) name:name object:nil];
}

- (void)sizeHead {
    _headHeight.constant = barHeight();
    _title.font = [UIFont systemFontOfSize:16 * barScale() weight:UIFontWeightSemibold];
    _address.font = [UIFont systemFontOfSize:16 * barScale()];
    _addressHeight.constant = 36 * MAX(barScale(), 1.0);
    _address.layer.cornerRadius = _addressHeight.constant / 2;
    _webTop.constant = _drifted ? driftHeight() : 0;
}

- (void)addAddress {
    _address = [[UITextField alloc] init];
    _address.delegate = self;
    _address.textColor = _address.tintColor = grey(0xed);
    _address.backgroundColor = grey(0x16);
    _address.layer.borderColor = grey(0x28).CGColor;
    _address.layer.borderWidth = 1;
    _address.textAlignment = NSTextAlignmentCenter;
    // The one for addresses has no space bar, and words to search for need one.
    _address.keyboardType = UIKeyboardTypeWebSearch;
    _address.returnKeyType = UIReturnKeyGo;
    _address.enablesReturnKeyAutomatically = YES;
    _address.autocapitalizationType = UITextAutocapitalizationTypeNone;
    _address.autocorrectionType = UITextAutocorrectionTypeNo;
    _address.spellCheckingType = UITextSpellCheckingTypeNo;
    _address.smartQuotesType = UITextSmartQuotesTypeNo;
    _address.smartDashesType = UITextSmartDashesTypeNo;
    _address.clearButtonMode = UITextFieldViewModeWhileEditing;
    _address.accessibilityLabel = @"Address";
    // Keeps the words off the round ends.
    _address.leftView = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 14, 1)];
    _address.leftViewMode = UITextFieldViewModeAlways;
    _address.rightView = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 14, 1)];
    _address.rightViewMode = UITextFieldViewModeUnlessEditing;
    _addressHeight = [_address.heightAnchor constraintEqualToConstant:36];
    _addressHeight.active = YES;
}

/// What shows under the bar at the top when the page is not the one the link is saved with.
- (void)addDrift {
    _drift = [[UIView alloc] init];
    _drift.backgroundColor = grey(0x12);
    _drift.hidden = YES;
    // Its words grow as far as `barScale` lets the bar above it.
    _drift.maximumContentSizeCategory = UIContentSizeCategoryExtraExtraExtraLarge;
    _saved = [[UILabel alloc] init];
    _saved.font = [UIFont preferredFontForTextStyle:UIFontTextStyleFootnote];
    _saved.adjustsFontForContentSizeCategory = YES;
    _saved.textColor = grey(0xa0);
    _saved.lineBreakMode = NSLineBreakByTruncatingMiddle;
    [_saved setContentCompressionResistancePriority:UILayoutPriorityDefaultLow forAxis:UILayoutConstraintAxisHorizontal];
    UIButton *reset = [self small:@"Reset" symbol:@"arrow.uturn.backward" color:grey(0xed) does:^(WebController *me) { [me reset]; }];
    UIButton *update = [self small:@"Update" symbol:@"checkmark" color:UIColor.systemBlueColor does:^(WebController *me) { [me update]; }];
    UIView *line = [[UIView alloc] init];
    line.backgroundColor = grey(0x1c);
    for (UIView *view in @[_saved, reset, update, line]) { view.translatesAutoresizingMaskIntoConstraints = NO; [_drift addSubview:view]; }
    _drift.translatesAutoresizingMaskIntoConstraints = NO;
    // The page lies over it, and slides down to show it.
    [self.view insertSubview:_drift belowSubview:_web];
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [_drift.topAnchor constraintEqualToAnchor:_head.bottomAnchor constant:1],
        [_drift.bottomAnchor constraintEqualToAnchor:_web.topAnchor],
        [_drift.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [_drift.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [_saved.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:16],
        [_saved.trailingAnchor constraintLessThanOrEqualToAnchor:reset.leadingAnchor constant:-4],
        [_saved.centerYAnchor constraintEqualToAnchor:_drift.centerYAnchor],
        [reset.trailingAnchor constraintEqualToAnchor:update.leadingAnchor],
        [reset.centerYAnchor constraintEqualToAnchor:_drift.centerYAnchor],
        [update.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor constant:-6],
        [update.centerYAnchor constraintEqualToAnchor:_drift.centerYAnchor],
        [line.bottomAnchor constraintEqualToAnchor:_drift.bottomAnchor],
        [line.heightAnchor constraintEqualToConstant:1],
        [line.leadingAnchor constraintEqualToAnchor:_drift.leadingAnchor],
        [line.trailingAnchor constraintEqualToAnchor:_drift.trailingAnchor],
    ]];
}

- (UIButton *)small:(NSString *)title symbol:(NSString *)symbol color:(UIColor *)color does:(void (^)(WebController *))does {
    UIButtonConfiguration *look = UIButtonConfiguration.plainButtonConfiguration;
    look.buttonSize = UIButtonConfigurationSizeSmall;
    look.title = title;
    look.image = [UIImage systemImageNamed:symbol];
    look.preferredSymbolConfigurationForImage = [UIImageSymbolConfiguration configurationWithTextStyle:UIFontTextStyleCaption1];
    look.imagePadding = 4;
    look.baseForegroundColor = color;
    __weak WebController *weak = self;
    UIButton *button = [UIButton buttonWithConfiguration:look primaryAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; WebController *me = weak; if (me) does(me); }]];
    [button setContentCompressionResistancePriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];
    return button;
}

/// What shows where a page paints nothing. It is black until a page turns out to need white, so a dark one never flashes.
- (void)paintCanvas:(BOOL)light { _web.backgroundColor = _web.scrollView.backgroundColor = light ? UIColor.whiteColor : UIColor.blackColor; }

- (void)dealloc { for (NSString *path in watched()) [_web removeObserver:self forKeyPath:path]; }

- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    (void)object; (void)change; (void)context;
    if ([path isEqual:@"title"]) { [self showTitle]; return; }
    // Pages change it all the time as they go, so the menu is only made again when something in it is different.
    if ([path isEqual:@"URL"]) { [self showTitle]; if ([self hasDrifted] != _drifted) [self showWhere]; return; }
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

/// What a new tab shows, and what goes over a page while its address is typed. A tap on the first starts to type, and on the second stops.
- (void)addBlank {
    __weak WebController *weak = self;
    _blank = [[UIControl alloc] init];
    _blank.backgroundColor = UIColor.blackColor;
    [_blank addAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; WebController *me = weak; if (me) [me->_address becomeFirstResponder]; }] forControlEvents:UIControlEventTouchUpInside];
    _shade = [[UIControl alloc] init];
    _shade.backgroundColor = [UIColor colorWithWhite:0 alpha:0.5];
    _shade.hidden = YES;
    [_shade addAction:[UIAction actionWithHandler:^(UIAction *action) { (void)action; [weak.viewIfLoaded endEditing:YES]; }] forControlEvents:UIControlEventTouchDown];
    UILabel *hint = [[UILabel alloc] init];
    hint.text = @"Enter a website or search";
    hint.font = [UIFont preferredFontForTextStyle:UIFontTextStyleBody];
    hint.adjustsFontForContentSizeCategory = YES;
    hint.textColor = grey(0xa0);
    hint.textAlignment = NSTextAlignmentCenter;
    hint.numberOfLines = 0;
    [_blank addSubview:hint];
    for (UIView *view in @[_blank, _shade]) {
        view.translatesAutoresizingMaskIntoConstraints = NO;
        [self.view insertSubview:view aboveSubview:_failed];
        [NSLayoutConstraint activateConstraints:@[
            [view.topAnchor constraintEqualToAnchor:_web.topAnchor],
            [view.bottomAnchor constraintEqualToAnchor:_web.bottomAnchor],
            [view.leadingAnchor constraintEqualToAnchor:_web.leadingAnchor],
            [view.trailingAnchor constraintEqualToAnchor:_web.trailingAnchor],
        ]];
    }
    hint.translatesAutoresizingMaskIntoConstraints = NO;
    // In the middle of what the keyboard leaves.
    UILayoutGuide *room = [[UILayoutGuide alloc] init], *safe = self.view.safeAreaLayoutGuide;
    [self.view addLayoutGuide:room];
    [NSLayoutConstraint activateConstraints:@[
        [room.topAnchor constraintEqualToAnchor:_web.topAnchor],
        [room.bottomAnchor constraintEqualToAnchor:self.view.keyboardLayoutGuide.topAnchor],
        [hint.centerYAnchor constraintEqualToAnchor:room.centerYAnchor],
        [hint.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:32],
        [hint.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor constant:-32],
    ]];
}

- (void)failedAt:(NSURL *)url because:(NSString *)why {
    _wanted = url;
    // The bar at the top now names the address that failed.
    if (self.isLink) [self showWhere];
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
    [self addCovers];
    if (self.isLink) [self addBlank];
    [self showWhere];
    if (!_url) return;
    // One that comes with an address needs nobody to type it.
    if (self.createLink) [self make:_name.length ? _name : shortSite(_url)];
    [self load:_url];
}

/// A page of the person's own server is told that it's in the app, which has its name and Reload at the top already.
- (void)load:(NSURL *)url {
    WKNavigation *trip = [_web loadRequest:[NSURLRequest requestWithURL:[self isOurs:url] ? [self say:YES in:url] : url]];
    if (self.isLink) _homing = urlsMatch(url, _url) ? trip : nil;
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
    if (!self.isLink || _url || _asked) return;
    _asked = YES;
    [_address becomeFirstResponder];
}

- (void)viewWillDisappear:(BOOL)animated {
    [super viewWillDisappear:animated];
    [_address resignFirstResponder];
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
    if (!_typing) _address.text = shortSite([self place]);
}

#pragma mark The page of a link

/// Where a link's page is, or where it should have been when it failed.
- (NSURL *)place { return _wanted ?: _web.URL ?: _url; }

- (BOOL)hasDrifted {
    NSURL *at = [self place];
    // Until it gets there, a trip to the saved address goes past others.
    if (!self.isLink || !self.thing.length || _homing || !isWeb(at)) return NO;
    return !urlsMatch(at, _url) && !urlsMatch(at, _home);
}

- (void)showDrift {
    if (!_drift) return;
    NSString *path = _url.path.length > 1 ? _url.path : @"";
    _saved.text = [NSString stringWithFormat:@"Saved: %@%@", shortSite(_url), path];
    BOOL drifted = [self hasDrifted];
    if (drifted == _drifted) return;
    _drifted = drifted;
    // Whatever waits to be laid out goes first, so that only this moves.
    BOOL moves = self.view.window && !UIAccessibilityIsReduceMotionEnabled();
    if (moves) [self.view layoutIfNeeded];
    _drift.hidden = !drifted;
    _webTop.constant = drifted ? driftHeight() : 0;
    if (moves) [UIView animateWithDuration:0.2 animations:^{ [self.view layoutIfNeeded]; }];
}

- (void)reset {
    [self.view endEditing:YES];
    _wanted = nil;
    [self load:_url];
}

/// Saves the link with the address its page has now.
- (void)update {
    [self.view endEditing:YES];
    NSURL *before = _url;
    _url = [self place];
    _home = nil;
    [self saveOver:before];
}

/// Saves the link with `_url`, which was `before` until now.
- (void)saveOver:(NSURL *)before {
    NSURL *now = _url;
    [self showWhere];
    __weak WebController *weak = self;
    self.saveLink(now, self.thing, ^(NSString *wrong) {
        WebController *me = weak;
        if (!me || !wrong) return;
        // It is still saved as it was, unless somebody has changed it again since.
        if (me->_url == now) me->_url = before;
        [me showWhere];
        [me complain:wrong];
    });
}

/// Makes the link of a new tab, once.
- (void)make:(NSString *)name {
    NSURL *url = _url;
    _creating = YES;
    __weak WebController *weak = self;
    self.createLink(url, name, ^(NSString *thing, NSString *wrong) {
        WebController *me = weak;
        if (!me) return;
        me->_creating = NO;
        // The next address that is typed tries again.
        if (!thing.length) { [me complain:wrong]; return; }
        me.thing = thing;
        me->_name = [name copy];
        [me showWhere];
        // Another address was typed while this was on its way.
        if (!urlsMatch(me->_url, url)) [me saveOver:url];
    });
}

/// Opens what was typed. A new address changes the link too, but words to search for only lead somewhere from it, where Update can save that.
- (void)go:(NSString *)typed {
    BOOL search = NO;
    NSURL *url = addressOf(typed, &search);
    if (!url) { [self complain:@"That isn't a web address"]; return; }
    NSURL *before = _url;
    BOOL makes = self.createLink && !self.thing.length && !_creating;
    BOOL changes = makes || ((!search || _creating) && !urlsMatch(url, [self place]) && !urlsMatch(url, _url));
    [_address resignFirstResponder];
    _wanted = nil;
    if (changes) { _url = url; _home = nil; }
    // On its way first, so that the page it leaves is no drift from the new address.
    [self load:url];
    if (makes) [self make:search ? typed : shortSite(url)];
    else if (changes && self.thing.length) [self saveOver:before];
    [self showWhere];
}

- (void)complain:(NSString *)wrong {
    UIAlertController *box = [UIAlertController alertControllerWithTitle:wrong message:nil preferredStyle:UIAlertControllerStyleAlert];
    [box addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleDefault handler:nil]];
    [self show:box otherwise:^{}];
}

/// All of the address, chosen, so that the first key replaces it.
- (void)textFieldDidBeginEditing:(UITextField *)field {
    _typing = YES;
    _shade.hidden = !_url;
    field.textAlignment = NSTextAlignmentNatural;
    field.text = [self place].absoluteString;
    dispatch_async(dispatch_get_main_queue(), ^{ if (field.isFirstResponder) [field selectAll:nil]; });
}

- (void)textFieldDidEndEditing:(UITextField *)field {
    _typing = NO;
    _shade.hidden = YES;
    field.textAlignment = NSTextAlignmentCenter;
    [self showTitle];
}

- (BOOL)textFieldShouldReturn:(UITextField *)field {
    NSString *typed = [field.text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (typed.length) [self go:typed];
    return NO;
}

#pragma mark The menu

- (void)showWhere {
    [self showTitle];
    [self showDrift];
    // A blank tab has nothing to reload, share or delete.
    _blank.hidden = _url != nil;
    _more.hidden = !_url;
    NSMutableArray<UIMenuElement *> *choices = [NSMutableArray array];
    if (_web.canGoBack) [choices addObject:[self choice:@"Back" symbol:@"chevron.left" does:^(WebController *me) { [me->_web goBack]; }]];
    if (_web.canGoForward) [choices addObject:[self choice:@"Forward" symbol:@"chevron.right" does:^(WebController *me) { [me->_web goForward]; }]];
    [choices addObject:[self choice:@"Reload" symbol:@"arrow.clockwise" does:^(WebController *me) { [me reload]; }]];
    if (_drifted) {
        [choices addObject:[self choice:@"Reset to start" symbol:@"arrow.uturn.backward" does:^(WebController *me) { [me reset]; }]];
        [choices addObject:[self choice:@"Update saved link" symbol:@"checkmark" does:^(WebController *me) { [me update]; }]];
    }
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
    if (_homing && navigation == _homing) { _homing = nil; _home = web.URL; }
    _renewed = NO;
    _wanted = nil;
    _failed.hidden = YES;
    [self paintCanvas:NO];
    if (self.isLink) [self showWhere];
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
    if (_homing && navigation == _homing) _homing = nil;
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
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)web { _homing = nil; [self failedAt:web.URL ?: _url because:@"The page stopped working"]; }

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
