#import "AppDelegate.h"
#import "OneIOSController.h"

@implementation AppDelegate
@end

@implementation SceneDelegate
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    (void)session; (void)options;
    if (![scene isKindOfClass:UIWindowScene.class]) return;
    NSURL *folder = [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory inDomain:NSUserDomainMask
                                                appropriateForURL:nil create:YES error:nil];
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    self.window.overrideUserInterfaceStyle = UIUserInterfaceStyleDark;
    self.window.rootViewController = [[OneIOSController alloc] initWithStateURL:[folder URLByAppendingPathComponent:@"shell.json"]];
    [self.window makeKeyAndVisible];
}
@end
