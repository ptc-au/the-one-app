#import "AppDelegate.h"
#import "Alerts.h"
#import "OneIOSController.h"

@implementation AppDelegate
- (BOOL)application:(UIApplication *)app didFinishLaunchingWithOptions:(NSDictionary *)options {
    (void)app; (void)options;
    [Alerts.shared begin];
    return YES;
}
@end

@implementation SceneDelegate
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    (void)session; (void)options;
    if (![scene isKindOfClass:UIWindowScene.class]) return;
    NSURL *folder = [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory inDomain:NSUserDomainMask
                                                appropriateForURL:nil create:YES error:nil];
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    self.window.overrideUserInterfaceStyle = UIUserInterfaceStyleDark;
    OneIOSController *shell = [[OneIOSController alloc] initWithStateURL:[folder URLByAppendingPathComponent:@"shell.json"]];
    UINavigationController *pages = [[UINavigationController alloc] initWithRootViewController:shell];
    pages.view.tintColor = UIColor.whiteColor;
    // Every page draws its own bar, so they all look the same.
    pages.navigationBarHidden = YES;
    self.window.rootViewController = pages;
    [self.window makeKeyAndVisible];
}
@end
