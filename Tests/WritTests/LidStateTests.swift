import XCTest
@testable import Writ

final class LidStateTests: XCTestCase {
    func testClamshellMessagesDecodeBothLidEdgesIndependentlyOfSleepPolicy() {
        let message = LidState.clamshellStateChange
        XCTAssertEqual(LidState.closedState(for: message, flags: 0b00), false)
        XCTAssertEqual(LidState.closedState(for: message, flags: 0b10), false)
        XCTAssertEqual(LidState.closedState(for: message, flags: 0b01), true)
        XCTAssertEqual(LidState.closedState(for: message, flags: 0b11), true)
    }

    func testUnrelatedPowerMessagesDoNotTriggerALidChange() {
        XCTAssertNil(LidState.closedState(for: LidState.clamshellStateChange + 0x10, flags: 0b01))
    }
}
