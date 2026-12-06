//! What the app's loop for what servers say changed relies on from outside it, each with the doc that states it. The
//! world in `settle.rs` keeps to these and nothing more; anything not here is the environment's nondeterministic
//! choice, and the code has to be right without it.

pub struct Assumption {
    pub id: &'static str,
    /// What the doc says, in our words.
    pub says: &'static str,
    pub doc: &'static str,
    /// What the environment may then not do.
    pub rules_out: &'static str,
}

pub const ASSUMPTIONS: &[Assumption] = &[
    Assumption {
        id: "monotonic",
        says: "An Instant never goes back: a later one is never earlier than one before it.",
        doc: "https://doc.rust-lang.org/std/time/struct.Instant.html#monotonicity",
        rules_out: "a time lower than one the loop was already handed",
    },
    Assumption {
        id: "sleep-until",
        says: "A sleep until a deadline completes no earlier than it, and may be late, as the runtime has other work to do.",
        doc: "https://docs.rs/tokio/latest/tokio/time/fn.sleep_until.html",
        rules_out: "waking before the time it asked for; waking late is free, after any number of messages",
    },
    Assumption {
        id: "broadcast",
        says: "A message sent to a broadcast channel is received once by each receiver that was there, unless the channel was full, which a receiver is told of (Lagged).",
        doc: "https://docs.rs/tokio/latest/tokio/sync/broadcast/index.html",
        rules_out: "a message lost with no Lagged; a message heard twice",
    },
    Assumption {
        id: "mac-local-network",
        says: "A Mac asks its user once for each program, to send to a local network's address; command-line tools run from Terminal or over SSH, and their child processes, are allowed. Any other process is tied to its responsible code (the app that started it, or a launchd agent's AssociatedBundleIdentifiers), or has an Info.plist embedded in its binary. It knows a program by its main executable's UUID, which must be unique to it: with none, or one shared with other programs, it may behave unpredictably.",
        doc: "https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy",
        rules_out: "a Mac's local network privacy needing more than the one permission given to the app; a shim's copy of the program (`shortcuts.rs`) with the app's UUID",
    },
    Assumption {
        id: "macos-sleep-wake",
        says: "macOS posts NSWorkspaceWillSleepNotification before the machine sleeps and NSWorkspaceDidWakeNotification when it wakes, on NSWorkspace.sharedWorkspace.notificationCenter.",
        doc: "https://developer.apple.com/documentation/appkit/nsworkspace/willsleepnotification",
        rules_out: "the machine sleeping and waking without NSWorkspace posting will-sleep and did-wake notices (`suspended.rs`)",
    },
    Assumption {
        id: "ios-background-foreground",
        says: "iOS posts UIApplicationDidEnterBackgroundNotification when the app enters the background (where iOS suspends it) and UIApplicationWillEnterForegroundNotification when it returns to the foreground, not on initial launch.",
        doc: "https://developer.apple.com/documentation/uikit/uiapplication/didenterbackgroundnotification",
        rules_out: "iOS suspending the app in the background without posting background/foreground lifecycle notices (`suspended.rs`)",
    },
    Assumption {
        id: "windows-power-broadcast",
        says: "Windows sends WM_POWERBROADCAST with PBT_APMSUSPEND when suspending and PBT_APMRESUMEAUTOMATIC whenever the system resumes from sleep, to all top-level windows (not HWND_MESSAGE windows).",
        doc: "https://learn.microsoft.com/en-us/windows/win32/power/wm-powerbroadcast",
        rules_out: "Windows suspending and resuming without sending WM_POWERBROADCAST to a top-level window (`suspended.rs`)",
    },
    Assumption {
        id: "linux-logind-sleep",
        says: "systemd-logind emits org.freedesktop.login1.Manager.PrepareForSleep(true) on the system D-Bus before suspending and PrepareForSleep(false) after resuming.",
        doc: "https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.login1.html",
        rules_out: "a systemd Linux host suspending and resuming without logind emitting PrepareForSleep (`suspended.rs`)",
    },
    Assumption {
        id: "android-activity-lifecycle",
        says: "Android calls Activity.onStop when the activity is no longer visible (where the system may freeze or suspend the process) and Activity.onStart when it returns to the foreground.",
        doc: "https://developer.android.com/guide/components/activities/activity-lifecycle",
        rules_out: "Android backgrounding and resuming the activity without onStop/onStart (`suspended.rs`, `MainActivity.kt`)",
    },
];
