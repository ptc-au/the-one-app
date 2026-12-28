#import "Alerts.h"
#import "BloodApp.h"
#import "Keychain.h"
#import "Server.h"
#import <BackgroundTasks/BackgroundTasks.h>
#import <UIKit/UIKit.h>
#import <UserNotifications/UserNotifications.h>

/// Also in Info.plist.
static NSString *const kRefresh = @"dev.drevan.one.v2.refresh";
/// What is kept: whether the person wants this, the server, and what `alerts.blood` last answered about it.
static NSString *const kWanted = @"alerts.on", *const kServer = @"alerts.server", *const kLast = @"alerts.last";
/// iOS gives about half a minute after the app leaves the screen, so this looks as often as that is worth.
static const NSTimeInterval kLingerSeconds = 3;
/// The soonest iOS may wake the app to look again. It decides itself when.
static const NSTimeInterval kRefreshSeconds = 15 * 60;

@interface Alerts () <UNUserNotificationCenterDelegate, NSURLSessionTaskDelegate>
@end

@implementation Alerts {
    NSURLSession *_session;
    /// A tapped notification that nobody has heard of yet.
    NSString *_waiting;
    /// iOS's leave to go on for a moment after the app left the screen, and the token for that: the Keychain may lock meanwhile.
    UIBackgroundTaskIdentifier _more;
    NSString *_token;
}

+ (Alerts *)shared {
    static Alerts *one;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ one = [[Alerts alloc] init]; });
    return one;
}

- (instancetype)init {
    if (!(self = [super init])) return nil;
    _state = @"off";
    _more = UIBackgroundTaskInvalid;
    NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    config.HTTPShouldSetCookies = NO;
    config.timeoutIntervalForRequest = 15;
    _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:NSOperationQueue.mainQueue];
    return self;
}

static NSUserDefaults *kept(void) { return NSUserDefaults.standardUserDefaults; }
- (BOOL)isOn { return [_state isEqual:@"on"]; }

- (void)begin {
    UNUserNotificationCenter.currentNotificationCenter.delegate = self;
    [BGTaskScheduler.sharedScheduler registerForTaskWithIdentifier:kRefresh usingQueue:dispatch_get_main_queue() launchHandler:^(BGTask *task) { [self refresh:task]; }];
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(came) name:UIApplicationDidBecomeActiveNotification object:nil];
    [nc addObserver:self selector:@selector(left) name:UIApplicationDidEnterBackgroundNotification object:nil];
    [self look:nil];
}

/// Finds out what iOS allows. It never asks the person anything.
- (void)look:(void (^)(void))then {
    if (![kept() boolForKey:kWanted]) { [self become:@"off"]; if (then) then(); return; }
    [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        UNAuthorizationStatus status = settings.authorizationStatus;
        dispatch_async(dispatch_get_main_queue(), ^{
            BOOL allowed = status == UNAuthorizationStatusAuthorized || status == UNAuthorizationStatusProvisional || status == UNAuthorizationStatusEphemeral;
            if ([kept() boolForKey:kWanted]) [self become:allowed ? @"on" : status == UNAuthorizationStatusDenied ? @"denied" : @"off"];
            if (then) then();
        });
    }];
}

- (void)become:(NSString *)state {
    if ([_state isEqual:state]) return;
    _state = state;
    // Only someone who wants to hear from the app while the phone is locked has a token that can be read then.
    NSString *server = [kept() stringForKey:kServer];
    if (server) keychainOpenWhileLocked(server, self.isOn);
    [self showBadge];
    if (self.changed) self.changed(state);
}

- (void)turn:(BOOL)on {
    BOOL refused = [_state isEqual:@"denied"];
    [kept() setBool:on forKey:kWanted];
    if (!on) {
        [BGTaskScheduler.sharedScheduler cancelTaskRequestWithIdentifier:kRefresh];
        [UNUserNotificationCenter.currentNotificationCenter removeAllDeliveredNotifications];
        [self become:@"off"];
        return;
    }
    // iOS asks once. After a no, only its own Settings can change that.
    if (refused) { [UIApplication.sharedApplication openURL:[NSURL URLWithString:UIApplicationOpenNotificationSettingsURLString] options:@{} completionHandler:nil]; return; }
    UNAuthorizationOptions what = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
    [UNUserNotificationCenter.currentNotificationCenter requestAuthorizationWithOptions:what completionHandler:^(BOOL granted, NSError *error) {
        (void)granted;
        if (error) NSLog(@"Cannot ask about notifications: %@", error);
        dispatch_async(dispatch_get_main_queue(), ^{ [self look:nil]; });
    }];
}

- (void)setOpened:(void (^)(NSString *))opened {
    _opened = [opened copy];
    if (!_waiting || !opened) return;
    opened(_waiting);
    _waiting = nil;
}

#pragma mark What is new

- (void)follow:(NSString *)server {
    NSString *before = [kept() stringForKey:kServer];
    if (![server isEqual:before]) {
        // Nothing looks at that one any more while the phone is locked.
        if (before.length) keychainOpenWhileLocked(before, NO);
        [self forget];
        [kept() setObject:server forKey:kServer];
    }
    // A new token starts out closed.
    if (self.isOn) keychainOpenWhileLocked(server, YES);
}

- (void)forget {
    [kept() removeObjectForKey:kServer];
    [kept() removeObjectForKey:kLast];
    [UNUserNotificationCenter.currentNotificationCenter removeAllDeliveredNotifications];
    [self showBadge];
}

- (NSDictionary *)last {
    id last = jsonOf([kept() dataForKey:kLast]);
    return [last isKindOfClass:NSDictionary.class] ? last : nil;
}

/// How many wait for a person, on the app's icon. A person who doesn't want to hear from the app sees none.
- (void)showBadge {
    NSInteger n = self.isOn ? [[self last][@"badge"] integerValue] : 0;
    [UNUserNotificationCenter.currentNotificationCenter setBadgeCount:n withCompletionHandler:nil];
}

- (void)heard:(NSData *)snapshot {
    if (!self.isOn) { [kept() removeObjectForKey:kLast]; return; }
    NSData *was = [kept() dataForKey:kLast] ?: NSData.data;
    uint64_t n = blood_ios_alerts(was.bytes, was.length, snapshot.bytes, snapshot.length, NULL, 0);
    if (!n) return;
    NSMutableData *now = [NSMutableData dataWithLength:n];
    if (blood_ios_alerts(was.bytes, was.length, snapshot.bytes, snapshot.length, now.mutableBytes, now.length) != n || [now isEqual:was]) return;
    [kept() setObject:now forKey:kLast];
    [self showBadge];
    // Someone who looks at the app sees it there.
    if (UIApplication.sharedApplication.applicationState == UIApplicationStateActive) return;
    id news = [self last][@"news"];
    if ([news isKindOfClass:NSArray.class]) for (id each in news) {
        NSString *thread = textIn(each, @"thread");
        if (!thread) continue;
        UNMutableNotificationContent *said = [[UNMutableNotificationContent alloc] init];
        said.title = textIn(each, @"title") ?: @"";
        said.body = textIn(each, @"body") ?: @"";
        said.sound = UNNotificationSound.defaultSound;
        said.threadIdentifier = thread;
        said.userInfo = @{@"thread": thread};
        // The newest word about a thread takes the place of the one before.
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:thread content:said trigger:nil];
        [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:request withCompletionHandler:nil];
    }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response withCompletionHandler:(void (^)(void))done {
    (void)center;
    NSString *thread = textIn(response.notification.request.content.userInfo, @"thread");
    if (thread && self.opened) self.opened(thread); else _waiting = thread;
    done();
}

#pragma mark While the app isn't on screen

- (void)came {
    [self stopLingering];
    [UNUserNotificationCenter.currentNotificationCenter removeAllDeliveredNotifications];
    // They may come from iOS's Settings.
    [self look:nil];
}

- (void)left {
    if (!self.isOn || _more != UIBackgroundTaskInvalid) return;
    [self askForRefresh];
    NSString *server = [kept() stringForKey:kServer];
    _token = server ? keychainToken(server) : nil;
    if (!_token) return;
    _more = [UIApplication.sharedApplication beginBackgroundTaskWithName:@"Look" expirationHandler:^{ [self stopLingering]; }];
    [self linger];
}

/// Looks again until iOS wants the app to stop, or until no thread works any more.
- (void)linger {
    if (_more == UIBackgroundTaskInvalid) return;
    [self fetch:_token then:^(BOOL found) {
        NSDictionary *seen = [self last][@"seen"];
        if (found && !([seen isKindOfClass:NSDictionary.class] && [seen.allValues containsObject:@"working"])) { [self stopLingering]; return; }
        [self performSelector:@selector(linger) withObject:nil afterDelay:kLingerSeconds];
    }];
}

- (void)stopLingering {
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(linger) object:nil];
    _token = nil;
    UIBackgroundTaskIdentifier more = _more;
    _more = UIBackgroundTaskInvalid;
    if (more != UIBackgroundTaskInvalid) [UIApplication.sharedApplication endBackgroundTask:more];
}

- (void)askForRefresh {
    BGAppRefreshTaskRequest *request = [[BGAppRefreshTaskRequest alloc] initWithIdentifier:kRefresh];
    request.earliestBeginDate = [NSDate dateWithTimeIntervalSinceNow:kRefreshSeconds];
    NSError *error = nil;
    // The simulator never can.
    if (![BGTaskScheduler.sharedScheduler submitTaskRequest:request error:&error] && error.code != BGTaskSchedulerErrorCodeUnavailable) NSLog(@"Cannot ask for a refresh: %@", error);
}

/// iOS woke the app to look.
- (void)refresh:(BGTask *)task {
    __block BOOL done = NO;
    void (^end)(BOOL) = ^(BOOL well) { if (!done) { done = YES; [task setTaskCompletedWithSuccess:well]; } };
    __block NSURLSessionTask *asking = nil;
    task.expirationHandler = ^{ [asking cancel]; end(NO); };
    [self look:^{
        NSString *server = [kept() stringForKey:kServer], *token = server ? keychainToken(server) : nil;
        if (!self.isOn || !token || done) { end(YES); return; }
        [self askForRefresh];
        asking = [self fetch:token then:end];
    }];
}

- (NSURLSessionTask *)fetch:(NSString *)token then:(void (^)(BOOL))then {
    NSString *server = [kept() stringForKey:kServer];
    NSMutableURLRequest *request = server ? requestTo(server, @"/api/shell/snapshot?active=", token) : nil;
    if (!request) { then(NO); return nil; }
    NSURLSessionTask *task = [_session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        BOOL found = !error && ((NSHTTPURLResponse *)response).statusCode == 200 && [server isEqual:[kept() stringForKey:kServer]];
        if (found) [self heard:data];
        then(found);
    }];
    [task resume];
    return task;
}

/// The server never redirects this, and following one could take the token to another host.
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request completionHandler:(void (^)(NSURLRequest *))follow {
    (void)session; (void)task; (void)response; (void)request;
    follow(nil);
}
@end
