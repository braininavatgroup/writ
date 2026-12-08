import Foundation
import IOKit
import IOKit.pwr_mgt
import OSLog

enum LidState {
    // kIOPMMessageClamshellStateChange in IOPM.h. Swift can't import this
    // function-like macro expansion: sys_iokit | err_sub(13) | 0x100.
    static let clamshellStateChange: UInt32 = 0xe003_4100
    private static let log = Logger(subsystem: "dance.braininavat.writ", category: "lid")

    /// True when the laptop lid is shut (clamshell). On Apple silicon the
    /// built-in mic is HARDWARE-disconnected in this state, so it still
    /// enumerates as a device but can never capture audio — selecting it hands
    /// you silence. That's what the "only when lid open" rule exists to avoid.
    static var isClosed: Bool {
        let entry = IOServiceGetMatchingService(
            kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
        guard entry != 0 else { return false }
        defer { IOObjectRelease(entry) }

        guard let raw = IORegistryEntryCreateCFProperty(
            entry, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)?
            .takeRetainedValue() else { return false }

        // Desktops have no clamshell key at all; absence means "lid open".
        return (raw as? Bool) ?? false
    }

    static func closedState(for message: UInt32, flags: UInt) -> Bool? {
        guard message == clamshellStateChange else { return nil }
        return flags & UInt(kClamshellStateBit) != 0
    }

    private final class Callback: Sendable {
        let onChange: @Sendable @MainActor () -> Void

        init(_ onChange: @escaping @Sendable @MainActor () -> Void) {
            self.onChange = onChange
        }
    }

    final class Observation {
        // Only the main queue drains or destroys this registration. Keep the
        // callback's refcon alive until the notification source is torn down.
        private struct Registration: @unchecked Sendable {
            let port: IONotificationPortRef
            let interest: io_object_t
            let callback: Unmanaged<Callback>

            func stop() {
                IONotificationPortSetDispatchQueue(port, nil)
                IOObjectRelease(interest)
                IONotificationPortDestroy(port)
                callback.release()
            }
        }

        private let registration: Registration

        @MainActor
        init?(_ onChange: @escaping @Sendable @MainActor () -> Void) {
            let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
            guard service != 0 else { return nil }
            defer { IOObjectRelease(service) }
            guard let port = IONotificationPortCreate(kIOMainPortDefault) else { return nil }
            let callback = Unmanaged.passRetained(Callback(onChange))
            var interest: io_object_t = 0
            let result = IOServiceAddInterestNotification(port, service, kIOGeneralInterest, { refcon, _, message, argument in
                guard let refcon, let closed = closedState(for: message, flags: UInt(bitPattern: argument)) else { return }
                let callback = Unmanaged<Callback>.fromOpaque(refcon).takeUnretainedValue()
                log.info("Clamshell notification: closed=\(closed, privacy: .public)")
                MainActor.assumeIsolated { callback.onChange() }
            }, callback.toOpaque(), &interest)
            guard result == KERN_SUCCESS else {
                IONotificationPortDestroy(port)
                callback.release()
                return nil
            }
            registration = Registration(port: port, interest: interest, callback: callback)
            IONotificationPortSetDispatchQueue(port, .main)
        }

        deinit {
            let registration = registration
            DispatchQueue.main.async { registration.stop() }
        }
    }
}
