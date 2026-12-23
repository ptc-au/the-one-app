#import "WebController.h"
#import <WebKit/WebKit.h>

@interface WebController () <WKNavigationDelegate, WKUIDelegate>
@end

@implementation WebController {
    NSURL *_url;
    WKWebView *_web;
    UIBarButtonItem *_back, *_forward;
}

- (instancetype)initWithURL:(NSURL *)url {
    if ((self = [super initWithNibName:nil bundle:nil])) _url = url;
    return self;
}

- (void)loadView {
    _web = [[WKWebView alloc] initWithFrame:CGRectZero];
    _web.navigationDelegate = self;
    _web.UIDelegate = self;
    _web.allowsBackForwardNavigationGestures = YES;
    self.view = _web;
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.title = _url.host;
    self.navigationItem.rightBarButtonItem = [[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemDone target:self action:@selector(done)];
    _back = [self item:@"chevron.left" label:@"Back" action:@selector(back)];
    _forward = [self item:@"chevron.right" label:@"Forward" action:@selector(forward)];
    UIBarButtonItem *reload = [self item:@"arrow.clockwise" label:@"Reload" action:@selector(reload)];
    UIBarButtonItem *safari = [self item:@"safari" label:@"Open in Safari" action:@selector(safari)];
    UIBarButtonItem *space = [UIBarButtonItem flexibleSpaceItem];
    self.toolbarItems = @[_back, space, _forward, space, reload, space, safari];
    [self showWhere];
    [_web loadRequest:[NSURLRequest requestWithURL:_url]];
}

- (UIBarButtonItem *)item:(NSString *)symbol label:(NSString *)label action:(SEL)action {
    UIBarButtonItem *item = [[UIBarButtonItem alloc] initWithImage:[UIImage systemImageNamed:symbol] style:UIBarButtonItemStylePlain target:self action:action];
    item.accessibilityLabel = label;
    return item;
}

- (void)done { [self dismissViewControllerAnimated:YES completion:nil]; }
- (void)back { [_web goBack]; }
- (void)forward { [_web goForward]; }
// A page that never loaded has nothing to reload.
- (void)reload { if (_web.URL) [_web reload]; else [_web loadRequest:[NSURLRequest requestWithURL:_url]]; }
- (void)safari { [UIApplication.sharedApplication openURL:_web.URL ?: _url options:@{} completionHandler:nil]; }

- (void)showWhere {
    _back.enabled = _web.canGoBack;
    _forward.enabled = _web.canGoForward;
}

- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    self.navigationItem.prompt = nil;
    self.title = web.title.length ? web.title : web.URL.host;
    [self showWhere];
}
- (void)webView:(WKWebView *)web didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self webView:web didFailProvisionalNavigation:navigation withError:error];
}
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)web; (void)navigation;
    [self showWhere];
    // Going somewhere else before a page finished is not a problem worth showing.
    if (error.code != NSURLErrorCancelled) self.navigationItem.prompt = error.localizedDescription;
}

- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    (void)web;
    NSURL *url = action.request.URL;
    NSString *scheme = url.scheme.lowercaseString;
    if ([@[@"http", @"https", @"about", @"blob", @"data"] containsObject:scheme ?: @""]) { decide(WKNavigationActionPolicyAllow); return; }
    decide(WKNavigationActionPolicyCancel);
    // Mail, phone and other apps' links open there, but only when tapped.
    if (action.navigationType == WKNavigationTypeLinkActivated) [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
}

// Links that ask for a new window open in this one.
- (WKWebView *)webView:(WKWebView *)web createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    (void)configuration; (void)features;
    [web loadRequest:action.request];
    return nil;
}
@end
