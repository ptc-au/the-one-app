//! What a voice's choice of microphone and speakers relies on from Windows, each with the doc that states it. The
//! environment in `voice_devices.rs` keeps to these and nothing more; anything not here is its nondeterministic choice,
//! and the code has to be right without it.

pub struct Assumption {
    pub id: &'static str,
    /// What the doc says, in our words.
    pub says: &'static str,
    pub doc: &'static str,
    /// What Windows may then not do.
    pub rules_out: &'static str,
}

pub const ASSUMPTIONS: &[Assumption] = &[
    Assumption {
        id: "notified",
        says: "IMMNotificationClient is called once a device has been added or removed, its state has changed, or the default device for a role has changed.",
        doc: "https://learn.microsoft.com/en-us/windows/win32/api/mmdeviceapi/nn-mmdeviceapi-immnotificationclient",
        rules_out: "a change with no notification after it, or a notification before the change it tells of; a notification may still come late, after any number of our own steps",
    },
    Assumption {
        id: "roles",
        says: "Each way has a device in each role: eConsole for most apps, eCommunications for voice communications with another person; none where no device can take it.",
        doc: "https://learn.microsoft.com/en-us/windows/win32/coreaudio/device-roles",
        rules_out: "nothing about which device has which role: the person may set any device in either, at any time",
    },
    Assumption {
        id: "no-default",
        says: "GetDefaultAudioEndpoint says E_NOTFOUND where no device is available for a role, as OnDefaultDeviceChanged gives NULL.",
        doc: "https://learn.microsoft.com/en-us/windows/win32/api/mmdeviceapi/nf-mmdeviceapi-immdeviceenumerator-getdefaultaudioendpoint",
        rules_out: "a role's device that isn't active",
    },
    Assumption {
        id: "endpoint-id",
        says: "An endpoint's ID string stays the same across restarts, and a USB device's across unplugging and plugging it back in.",
        doc: "https://learn.microsoft.com/en-us/windows/win32/coreaudio/endpoint-id-strings",
        rules_out: "a device that comes back under another id (a driver reinstalled is a new device)",
    },
    Assumption {
        id: "active",
        says: "A stream opens only on a device in DEVICE_STATE_ACTIVE; disabled, not present and unplugged devices are left out of the list, and disabling one doesn't stop a stream on it.",
        doc: "https://learn.microsoft.com/en-us/windows/win32/coreaudio/device-state-xxx-constants",
        rules_out: "opening a device that isn't active",
    },
    Assumption {
        id: "invalidated",
        says: "A stream says AUDCLNT_E_DEVICE_INVALIDATED where its device was unplugged or reconfigured, and the app recovers by opening a stream again.",
        doc: "https://learn.microsoft.com/en-us/windows/win32/coreaudio/recovering-from-an-invalid-device-error",
        rules_out: "nothing: a stream may stop at any time, on a device that's still there or one that's gone",
    },
];
