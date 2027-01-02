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
        // A new install, which the server has never heard of.
        app.launch()

        see("Paste an invite link")
        shoot("1-join")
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
        see("Start an AI thread...")
        shoot("6-workspace")
        swipeBack()

        tap("Plan the spring release")
        see("Two things are open: the pricing page and the login crash.")
        shoot("7-thread")

        tap("Write or @mention...")
        type("Ship it on Friday")
        shoot("8-reply")
        tap("Send")
        see("Ship it on Friday")
        shoot("9-sent")

        // Behind the notification center the app runs on but takes no events. What it hears there shows afterwards.
        let screen = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        screen.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0))
            .press(forDuration: 0.1, thenDragTo: screen.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.9)))
        Thread.sleep(forTimeInterval: 2)
        try post("The pricing page is done")
        Thread.sleep(forTimeInterval: 3)
        shoot("10-covered")
        XCTAssertFalse(thing("The pricing page is done").exists, "the notification center didn't cover the app")
        app.activate()
        see("The pricing page is done")

        XCUIDevice.shared.orientation = .landscapeLeft
        // Wide enough for the list of networks beside the AI thread.
        see("Join a network")
        shoot("11-landscape")
        XCUIDevice.shared.orientation = .portrait

        // Away and back, with a new connection.
        XCUIDevice.shared.press(.home)
        app.activate()
        see("Ship it on Friday")

        // A new start shows what was kept.
        app.terminate()
        app.launch()
        see("Product")
        shoot("12-restarted")
        tap("Product")
        tap("Start an AI thread...")
        type("Check the login page")
        tap("Send")
        see("Write or @mention...")
        see("Check the login page")
        shoot("13-started")
        swipeBack()
        see("Start an AI thread...")
        swipeBack()
        see("Join a network")
    }

    /// Has the assistant say something in the AI thread.
    private func post(_ text: String) throws {
        let invite = try XCTUnwrap(URL(string: try XCTUnwrap(env["INVITE"])))
        var request = URLRequest(url: try XCTUnwrap(URL(string: "/api/commands", relativeTo: invite)))
        request.httpMethod = "POST"
        let token = URLComponents(url: invite, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "token" }?.value
        request.setValue("Bearer \(try XCTUnwrap(token))", forHTTPHeaderField: "Authorization")
        request.setValue("laptop", forHTTPHeaderField: "X-Device-Id")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["AppendMessage": [
            "id": ["raw": "m-late"], "thread_id": ["raw": "plan"], "author_id": NSNull(), "role": "assistant", "content": text, "parts": [],
        ]])
        let sent = expectation(description: "the server took the message")
        URLSession.shared.dataTask(with: request) { _, reply, _ in
            if (reply as? HTTPURLResponse)?.statusCode == 200 { sent.fulfill() }
        }.resume()
        wait(for: [sent], timeout: 5)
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
