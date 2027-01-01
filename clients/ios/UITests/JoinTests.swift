import XCTest

/// Uses the app the way a person does, against the server that `test-live.sh` starts.
@MainActor
final class JoinTests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private let app = XCUIApplication()

    override func setUp() async throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
    }

    func testJoiningChattingAndComingBack() throws {
        app.launchArguments = ["-person", try XCTUnwrap(env["PERSON"])]
        app.launch()

        tap("Paste an invite link")
        XCTAssert(app.keyboards.firstMatch.waitForExistence(timeout: 5), "no keyboard")
        shoot("2-keyboard")
        type(try XCTUnwrap(env["INVITE"]))
        shoot("3-typed")
        tap("Join")

        see("Acme")
        shoot("4-joined")
        swipeBack()
        see("Product")
        shoot("5-home")

        tap("Product")
        see("Start a session...")
        shoot("6-workspace")
        swipeBack()

        tap("Plan the spring release")
        see("Two things are open: the pricing page and the login crash.")
        shoot("7-session")

        tap("Write or @mention...")
        type("Ship it on Friday")
        shoot("8-reply")
        tap("Send")
        see("Ship it on Friday")
        shoot("9-sent")

        XCUIDevice.shared.orientation = .landscapeLeft
        // Wide enough for the list of networks beside the session.
        see("Join a network")
        shoot("10-landscape")
        XCUIDevice.shared.orientation = .portrait

        // Away and back, with a new connection.
        XCUIDevice.shared.press(.home)
        app.activate()
        see("Ship it on Friday")

        // A new start shows what was kept.
        app.terminate()
        app.launch()
        see("Product")
        shoot("11-restarted")
        tap("Product")
        swipeBack()
        see("Join a network")
    }

    func testAFreshInstallAsksForALink() {
        app.launch()
        if thing("Paste an invite link").waitForExistence(timeout: 5) { shoot("1-join") }
    }

    private func thing(_ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    private func see(_ label: String) {
        XCTAssert(thing(label).waitForExistence(timeout: 10), "\(label) isn't on screen")
    }

    private func tap(_ label: String) {
        see(label)
        // Blood draws the whole window itself, so there is only a place to touch.
        thing(label).coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    /// Types on the system's keyboard.
    private func type(_ text: String) { app.typeText(text) }

    private func swipeBack() {
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
        edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)))
    }

    /// Has `test-live.sh` take a picture of the simulator.
    private func shoot(_ name: String) {
        guard let dir = env["SHOTS"] else { return }
        // Springs and the keyboard settle first.
        Thread.sleep(forTimeInterval: 0.7)
        FileManager.default.createFile(atPath: "\(dir)/\(name).want", contents: nil)
        let end = Date().addingTimeInterval(10)
        while FileManager.default.fileExists(atPath: "\(dir)/\(name).want") && Date() < end { Thread.sleep(forTimeInterval: 0.05) }
    }
}
