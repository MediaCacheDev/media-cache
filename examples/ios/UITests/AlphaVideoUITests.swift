import XCTest

/// alpha-video and alpha-video-gpu reading through MediaCache on the Alpha tab, against the test
/// server's clips (`make fixtures start-test-server`).
final class AlphaVideoUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launch()
        openAlphaTab()
    }

    /// The tab bar shows four tabs and puts the rest under More.
    private func openAlphaTab() {
        let tab = app.tabBars.buttons["Alpha"]
        if tab.exists {
            tab.tap()
            return
        }
        app.tabBars.buttons["More"].tap()
        app.tables.staticTexts["Alpha"].tap()
    }

    func testBothPlayersLoadThroughTheCache() {
        for clip in ["webm", "ktx2"] {
            let status = app.staticTexts["alpha-\(clip)-status"]
            XCTAssertTrue(waitFor(status, toContain: "frames", timeout: 60), "\(clip): \(status.label)")
        }
    }

    // A new player opens the file while the old one is still downloading it, then the old one
    // goes, as when a screen is reloaded. The new one must still play to the end.
    func testARemountedPlayerFinishesAfterTheOldOneGoes() {
        let start = app.buttons["alpha-remount"]
        scrollTo(start)
        start.tap()
        for clip in ["webm", "ktx2"] {
            let result = app.staticTexts["alpha-remount-\(clip)"]
            XCTAssertTrue(waitFor(result, toContain: "finished", timeout: 120), "\(clip): \(result.label)")
        }
    }

    private func waitFor(_ element: XCUIElement, toContain text: String, timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if element.exists {
                if element.label.contains(text) { return true }
                if element.label.contains("error") { return false }
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }
        return false
    }

    private func scrollTo(_ element: XCUIElement) {
        var swipes = 0
        while !element.isHittable && swipes < 10 {
            app.swipeUp()
            swipes += 1
        }
    }
}
