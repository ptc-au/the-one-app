#import "OneIOSController.h"
#import "BloodApp.h"
#import "Keychain.h"
#import "WebController.h"

// A dev build can start signed in. DevConfig.h is not in git:
//   #define ONE_DEV_SERVER @"http://100.x.y.z:8780"
//   #define ONE_DEV_TOKEN @"..."
#if DEBUG && __has_include("DevConfig.h")
#import "DevConfig.h"
#endif

static const NSTimeInterval kPollSeconds = 2.0;
/// Used until a person picks another in Settings.
static NSString *const kDefaultServer = @"https://workspace.pizzly-chromatic.ts.net:8780";

/// The parts of BloodViewController's own view this needs. Its class is private, but these are its properties.
@protocol OneBloodSurface <NSObject>
@property(nonatomic, readonly) uint64_t handle;
@property(nonatomic, readonly) CADisplayLink *link;
@property(nonatomic, readonly) UITextField *input;
@end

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

@interface OneIOSController () <NSURLSessionTaskDelegate>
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
    BOOL _introduced, _readAgain;
    NSString *_problem;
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

    NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    config.HTTPShouldSetCookies = NO;
    config.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:NSOperationQueue.mainQueue];

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(typingBegan:) name:UITextFieldTextDidBeginEditingNotification object:_surface.input];
    [nc addObserver:self selector:@selector(start) name:UIApplicationDidBecomeActiveNotification object:nil];
    [nc addObserver:self selector:@selector(stop) name:UIApplicationWillResignActiveNotification object:nil];

    // Taps, keys and VoiceOver all end in the main run loop going back to sleep. That is when Blood is asked
    // what it wants done, so nothing here has to poll for it.
    __weak OneIOSController *weak = self;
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
    __weak OneIOSController *weak = self;
    _timer = [NSTimer scheduledTimerWithTimeInterval:kPollSeconds repeats:YES block:^(NSTimer *timer) { (void)timer; [weak read]; }];
    [self read];
}

- (void)stop {
    [_timer invalidate];
    _timer = nil;
    [self dropQuickReads];
}

/// An agent often answers a moment after an action, so this looks again before the next poll is due.
- (void)readSoon {
    [self dropQuickReads];
    for (NSNumber *delay in @[@1.0, @2.5]) [self performSelector:@selector(read) withObject:nil afterDelay:delay.doubleValue];
}

- (void)dropQuickReads { [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(read) object:nil]; }

#pragma mark Blood

/// Hands JSON to Blood and asks for a frame. NO when it is not a snapshot or host news.
- (BOOL)tell:(NSData *)json {
    if (!_surface.handle || !blood_ios_set_world(_surface.handle, json.bytes, json.length)) return NO;
    if (_timer) _surface.link.paused = NO;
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
        [self news:@{@"server": _server}];
        [self read];
    }
    for (NSData *body; (body = take(handle, blood_ios_take_action));) [_outbox addObject:body];
    [self post];
    for (NSData *data; (data = take(handle, blood_ios_take_url));) {
        NSString *url = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        dispatch_async(dispatch_get_main_queue(), ^{
            if ([url isEqual:@"one-ios:configure"]) [self configure]; else [self open:url];
        });
    }
}

/// Blood draws the field, and a hidden UITextField takes the typing. It starts empty, so it gets the text Blood
/// already has.
- (void)typingBegan:(NSNotification *)notification {
    (void)notification;
    NSData *data = _surface.handle ? take(_surface.handle, blood_ios_editing) : nil;
    NSString *said = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
    if (!said.length) return;
    BOOL secret = [said hasPrefix:@"s"];
    UITextField *input = _surface.input;
    input.secureTextEntry = secret;
    input.textContentType = secret ? UITextContentTypeOneTimeCode : nil;
    input.returnKeyType = secret ? UIReturnKeyDone : UIReturnKeySend;
    input.text = [said substringFromIndex:1];
    [input reloadInputViews];
}

#pragma mark Core

- (NSMutableURLRequest *)request:(NSString *)path {
    NSURL *url = _server.length ? [NSURL URLWithString:[_server stringByAppendingString:path]] : nil;
    if (!url) return nil;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    NSString *token = keychainToken(_server);
    if (token.length) [request setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
    return request;
}

/// Core never redirects these, and following one could take the token to another host.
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
    __weak OneIOSController *weak = self;
    __block NSURLSessionTask *task = nil;
    task = [_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        OneIOSController *me = weak;
        // An answer from the server before this one is of no use.
        if (!me || me->_reading != task) return;
        me->_reading = nil;
        NSInteger status = error ? 0 : ((NSHTTPURLResponse *)response).statusCode;
        if (status == 200 && [me tell:data]) me->_problem = nil;
        else [me offline:status == 0 ? @"" : status == 401 || status == 403 ? (keychainToken(me->_server).length ? @"Core refused the token" : @"Core needs a token") : [NSString stringWithFormat:@"Core's answer made no sense (status %ld)", (long)status]];
        if (me->_readAgain) { me->_readAgain = NO; [me read]; }
    }];
    _reading = task;
    [task resume];
}

/// Says each problem once, not on every poll.
- (void)offline:(NSString *)problem {
    [self news:problem.length && ![problem isEqual:_problem] ? @{@"link": @"offline", @"notice": problem} : @{@"link": @"offline"}];
    _problem = problem;
}

/// One at a time, so messages arrive in the order they were sent.
- (void)post {
    if (_posting || !_outbox.count) return;
    NSData *body = _outbox.firstObject;
    [_outbox removeObjectAtIndex:0];
    NSMutableURLRequest *request = [self request:@"/api/shell/action"];
    if (!request) return;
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
        NSInteger status = error ? 0 : ((NSHTTPURLResponse *)response).statusCode;
        id answer = jsonOf(data);
        if (status >= 200 && status < 300) {
            NSString *page = textIn(answer, @"open");
            if (page.length) [me open:page];
            if (me->_timer) [me readSoon];
        } else {
            NSMutableDictionary *news = [@{@"notice": status ? textIn(answer, @"error") ?: [NSString stringWithFormat:@"Core said no (status %ld)", (long)status] : @"Core didn't answer"} mutableCopy];
            // Blood puts a message back in its field. Nothing else is worth keeping, least of all a secret.
            id sent = jsonOf(body);
            if ([textIn(sent, @"action") isEqual:@"session.send"]) news[@"failed"] = sent;
            [me news:news];
        }
        [me read];
        [me post];
    }];
    _posting = task;
    [task resume];
}

#pragma mark Pages and settings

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
    // Whatever was under way belonged to the server and token before.
    [self dropQuickReads];
    [_reading cancel];
    [_posting cancel];
    _reading = _posting = nil;
    _readAgain = NO;
    _problem = nil;
    if (![server isEqual:_server]) [_outbox removeAllObjects];
    _server = server;
    [self news:@{@"server": server, @"link": @"connecting"}];
    [self read];
    [self post];
}
@end
