import ObjectiveC.runtime
import UIKit
import UserNotifications

/// Push notifications, cold-launch deep links/Universal Links, and file opening on iOS without Tauri.
///
/// Installed right after `tao::EventLoopBuilder::build()` (which declares `AppDelegate` and `TaoSceneDelegate`)
/// and before `UIApplicationMain`:
/// - Sets `UNUserNotificationCenter.current().delegate` before launch finishes so cold-launch taps are never missed.
/// - Adds `didRegisterForRemoteNotificationsWithDeviceToken:` and `didFailToRegisterForRemoteNotificationsWithError:`
///   to `AppDelegate` for APNs registration.
/// - Swizzles `TaoSceneDelegate`'s `scene:willConnectToSession:options:` to capture cold-launch URLs, Universal Links,
///   and notification taps that tao's iOS scene delegate doesn't inspect on launch.
@objc(OneNotifications)
final class OneNotifications: NSObject, UNUserNotificationCenterDelegate {
    private static let shared = OneNotifications()
    private static let lock = NSLock()
    private static var installed = false
    private static var pendingTokenIds: [UInt64] = []
    private static var cachedToken: String?
    private static var pendingUrl: String?
    private static var pendingTap: String?

    @objc static func install() {
        lock.lock()
        let first = !installed
        installed = true
        lock.unlock()
        guard first else { return }

        UNUserNotificationCenter.current().delegate = shared
        installAppDelegateHooks()
        installSceneDelegateHooks()
        NotificationCenter.default.addObserver(forName: UIApplication.didFinishLaunchingNotification, object: nil, queue: nil) { note in
            guard let info = note.userInfo else { return }
            if let url = info[UIApplication.LaunchOptionsKey.url] as? URL {
                OneNotifications.deliverUrl(url.absoluteString)
            } else if let activities = info[UIApplication.LaunchOptionsKey.userActivityDictionary] as? [AnyHashable: Any],
                      let activity = activities["UIApplicationLaunchOptionsUserActivityKey"] as? NSUserActivity,
                      activity.activityType == NSUserActivityTypeBrowsingWeb,
                      let url = activity.webpageURL {
                OneNotifications.deliverUrl(url.absoluteString)
            }
        }
    }

    @objc static func takePendingUrl() -> NSString? {
        lock.lock()
        let url = pendingUrl
        pendingUrl = nil
        lock.unlock()
        return url as NSString?
    }

    @objc static func takePendingTap() -> NSString? {
        lock.lock()
        let tap = pendingTap
        pendingTap = nil
        lock.unlock()
        return tap as NSString?
    }

    @objc static func permissionState(_ id: UInt64) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let state: Int32
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                state = 2
            case .denied:
                state = 1
            case .notDetermined:
                state = 0
            @unknown default:
                state = 0
            }
            sendPermissionResult(id: id, state: state)
        }
    }

    @objc static func requestPermission(_ id: UInt64) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            if error != nil {
                sendPermissionResult(id: id, state: -1)
            } else {
                sendPermissionResult(id: id, state: granted ? 2 : 1)
            }
        }
    }

    @objc static func registerForPush(_ id: UInt64) {
        lock.lock()
        let cached = cachedToken
        if cached == nil {
            pendingTokenIds.append(id)
        }
        lock.unlock()
        if let token = cached {
            sendTokenResult(id: id, token: token, error: nil)
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    @objc static func openFile(_ path: NSString) -> Bool {
        let url = URL(fileURLWithPath: path as String)
        let present = {
            guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
                  let window = scene.windows.first(where: { $0.isKeyWindow }) ?? scene.windows.first,
                  var top = window.rootViewController
            else { return }
            while let presented = top.presentedViewController {
                top = presented
            }
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            sheet.popoverPresentationController?.sourceView = top.view
            top.present(sheet, animated: true)
        }
        if Thread.isMainThread {
            present()
        } else {
            DispatchQueue.main.async(execute: present)
        }
        return true
    }

    // MARK: - UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .badge, .list])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        if let app = userInfo["app"] as? String, !app.isEmpty {
            OneNotifications.deliverTap(app)
        }
        completionHandler()
    }

    // MARK: - Swizzling tao's AppDelegate and TaoSceneDelegate

    private static func installAppDelegateHooks() {
        guard let cls: AnyClass = NSClassFromString("AppDelegate") else { return }

        let tokenBlock: @convention(block) (AnyObject, UIApplication, Data) -> Void = { _, _, deviceToken in
            let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
            OneNotifications.handleToken(hex)
        }
        let tokenSel = #selector(UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:))
        class_addMethod(cls, tokenSel, imp_implementationWithBlock(tokenBlock), "v@:@@")

        let failBlock: @convention(block) (AnyObject, UIApplication, NSError) -> Void = { _, _, error in
            OneNotifications.handleTokenError(error.localizedDescription)
        }
        let failSel = #selector(UIApplicationDelegate.application(_:didFailToRegisterForRemoteNotificationsWithError:))
        class_addMethod(cls, failSel, imp_implementationWithBlock(failBlock), "v@:@@")
    }

    private static func installSceneDelegateHooks() {
        guard let cls: AnyClass = NSClassFromString("TaoSceneDelegate") else { return }
        let sel = #selector(UISceneDelegate.scene(_:willConnectTo:options:))
        guard let method = class_getInstanceMethod(cls, sel) else { return }
        let original = method_getImplementation(method)
        typealias OrigFn = @convention(c) (AnyObject, Selector, UIScene, UISceneSession, UIScene.ConnectionOptions) -> Void
        let callOriginal = unsafeBitCast(original, to: OrigFn.self)

        let replacement: @convention(block) (AnyObject, UIScene, UISceneSession, UIScene.ConnectionOptions) -> Void = {
            this, scene, session, options in
            if let url = options.urlContexts.first?.url.absoluteString {
                OneNotifications.deliverUrl(url)
            } else if let activity = options.userActivities.first(where: { $0.activityType == NSUserActivityTypeBrowsingWeb }),
                      let url = activity.webpageURL?.absoluteString {
                OneNotifications.deliverUrl(url)
            }
            if let app = options.notificationResponse?.notification.request.content.userInfo["app"] as? String, !app.isEmpty {
                OneNotifications.deliverTap(app)
            }
            callOriginal(this, sel, scene, session, options)
        }
        method_setImplementation(method, imp_implementationWithBlock(replacement))
    }

    // MARK: - Callbacks into Rust (`OneNotificationsBridge`)

    private static func handleToken(_ hex: String) {
        lock.lock()
        cachedToken = hex
        let waiting = pendingTokenIds
        pendingTokenIds.removeAll()
        lock.unlock()
        for id in waiting {
            sendTokenResult(id: id, token: hex, error: nil)
        }
        sendToken(hex)
    }

    private static func handleTokenError(_ message: String) {
        lock.lock()
        let waiting = pendingTokenIds
        pendingTokenIds.removeAll()
        lock.unlock()
        for id in waiting {
            sendTokenResult(id: id, token: nil, error: message)
        }
    }

    private static func deliverUrl(_ url: String) {
        guard let host: AnyClass = NSClassFromString("OnePhoneBridge") else {
            lock.lock()
            pendingUrl = url
            lock.unlock()
            return
        }
        let sel = NSSelectorFromString("openedUrl:")
        typealias Fn = @convention(c) (AnyClass, Selector, NSString) -> Void
        guard let method = class_getClassMethod(host, sel) else {
            lock.lock()
            pendingUrl = url
            lock.unlock()
            return
        }
        unsafeBitCast(method_getImplementation(method), to: Fn.self)(host, sel, url as NSString)
    }

    private static func deliverTap(_ app: String) {
        guard let bridge: AnyClass = NSClassFromString("OneNotificationsBridge") else {
            lock.lock()
            pendingTap = app
            lock.unlock()
            return
        }
        let sel = NSSelectorFromString("tapped:")
        typealias Fn = @convention(c) (AnyClass, Selector, NSString) -> Void
        guard let method = class_getClassMethod(bridge, sel) else { return }
        unsafeBitCast(method_getImplementation(method), to: Fn.self)(bridge, sel, app as NSString)
    }

    private static func sendToken(_ hex: String) {
        guard let bridge: AnyClass = NSClassFromString("OneNotificationsBridge") else { return }
        let sel = NSSelectorFromString("token:")
        typealias Fn = @convention(c) (AnyClass, Selector, NSString) -> Void
        guard let method = class_getClassMethod(bridge, sel) else { return }
        unsafeBitCast(method_getImplementation(method), to: Fn.self)(bridge, sel, hex as NSString)
    }

    private static func sendPermissionResult(id: UInt64, state: Int32) {
        guard let bridge: AnyClass = NSClassFromString("OneNotificationsBridge") else { return }
        let sel = NSSelectorFromString("permissionResult:state:")
        typealias Fn = @convention(c) (AnyClass, Selector, UInt64, Int32) -> Void
        guard let method = class_getClassMethod(bridge, sel) else { return }
        unsafeBitCast(method_getImplementation(method), to: Fn.self)(bridge, sel, id, state)
    }

    private static func sendTokenResult(id: UInt64, token: String?, error: String?) {
        guard let bridge: AnyClass = NSClassFromString("OneNotificationsBridge") else { return }
        let sel = NSSelectorFromString("tokenResult:token:error:")
        typealias Fn = @convention(c) (AnyClass, Selector, UInt64, NSString?, NSString?) -> Void
        guard let method = class_getClassMethod(bridge, sel) else { return }
        unsafeBitCast(method_getImplementation(method), to: Fn.self)(bridge, sel, id, token as NSString?, error as NSString?)
    }
}
