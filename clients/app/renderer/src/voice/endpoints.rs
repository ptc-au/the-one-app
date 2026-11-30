//! Windows' audio devices as its Core Audio API has them, read as Chrome reads them (`media/audio/win/
//! device_enumeration_win.cc`, `core_audio_util_win.cc`): each active endpoint's friendly name, with a USB device's
//! vendor and product or "(Bluetooth)" after it, and the device in each role, eConsole and eCommunications. cpal opens
//! a device by its id, "wasapi:" and the endpoint's, so that's the id here too. Windows says when any of it changes
//! (IMMNotificationClient), which wakes the voice to read it again.

use std::sync::Arc;

use windows::Win32::Devices::FunctionDiscovery::{PKEY_Device_ContainerId, PKEY_Device_FriendlyName, PKEY_Device_InstanceId};
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::Media::Audio::{
    DEVICE_STATE, DEVICE_STATE_ACTIVE, EDataFlow, ERole, IConnector, IDeviceTopology, IMMDevice, IMMDeviceCollection,
    IMMDeviceEnumerator, IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator, eCapture, eCommunications,
    eConsole, eRender,
};
use windows::Win32::System::Com::StructuredStorage::{PROPVARIANT, PropVariantClear, PropVariantToGUID, PropVariantToStringAlloc};
use windows::Win32::System::Com::{
    CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, STGM_READ,
};
use windows::core::{GUID, PCWSTR, PWSTR, implement};

use super::devices::{Device, System, Way};

/// The devices Windows has, while it's held: COM on the voice's thread, as cpal has it there (apartment-threaded),
/// and the enumerator that reads them and tells of changes.
pub(super) struct Endpoints {
    enumerator: IMMDeviceEnumerator,
    client: IMMNotificationClient,
    /// Last, so it's let go of after them.
    _com: Com,
}

/// COM on this thread, while it's held.
struct Com;

impl Com {
    fn new() -> anyhow::Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
        Ok(Com)
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

impl Endpoints {
    /// Reads Windows' devices on this thread, `changed` called as Windows says they changed, from a thread of its own,
    /// which mustn't block (IMMNotificationClient's rules).
    pub(super) fn new(changed: Arc<dyn Fn() + Send + Sync>) -> anyhow::Result<Self> {
        let com = Com::new()?;
        unsafe {
            let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let client: IMMNotificationClient = Changes { changed }.into();
            enumerator.RegisterEndpointNotificationCallback(&client)?;
            Ok(Self { enumerator, client, _com: com })
        }
    }

    /// What Windows has for a way now.
    pub(super) fn read(&self, way: Way) -> System {
        let flow = match way {
            Way::Input => eCapture,
            Way::Output => eRender,
        };
        let devices = unsafe { self.enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) }
            .map(|collection| self.devices(&collection, flow))
            .unwrap_or_default();
        let role = |role: ERole| -> Option<Device> {
            let endpoint = unsafe { self.enumerator.GetDefaultAudioEndpoint(flow, role) }.ok()?;
            let id = id(&endpoint)?;
            Some(devices.iter().find(|device| device.id == id).cloned().unwrap_or(Device { id, label: String::new() }))
        };
        let (default, communications) = (role(eConsole), role(eCommunications));
        System { devices, default, communications }
    }

    fn devices(&self, collection: &IMMDeviceCollection, flow: EDataFlow) -> Vec<Device> {
        let count = unsafe { collection.GetCount() }.unwrap_or(0);
        // Only a microphone's name looks to the speakers for "(Bluetooth)", as Chrome's does.
        let opposite = (flow == eCapture).then(|| unsafe { self.enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) }.ok()).flatten();
        (0..count)
            .filter_map(|i| {
                let endpoint = unsafe { collection.Item(i) }.ok()?;
                let id = id(&endpoint)?;
                let name = string(&endpoint, &PKEY_Device_FriendlyName)?;
                let suffix = self.suffix(&endpoint, opposite.as_ref());
                Some(Device { id, label: format!("{name}{suffix}") })
            })
            .collect()
    }

    /// What Chrome puts after a device's name (`GetDeviceSuffixWithFallback`): a USB device's vendor and product, as
    /// " (045e:0810)", " (Bluetooth)" for a Bluetooth one, and for a microphone that says neither but shares its
    /// container with speakers that say Bluetooth (a headset behind Intel's audio DSP), " (Bluetooth)".
    fn suffix(&self, endpoint: &IMMDevice, opposite: Option<&IMMDeviceCollection>) -> String {
        let suffix = suffix(&self.instance(endpoint).unwrap_or_default());
        if !suffix.is_empty() {
            return suffix;
        }
        // Every device inside the computer shares this container, which a Bluetooth headset never is.
        const COMPUTER: GUID = GUID::from_u128(0x00000000_0000_0000_ffff_ffffffffffff);
        let (Some(opposite), Some(own)) = (opposite, container(endpoint)) else { return suffix };
        if own == COMPUTER {
            return suffix;
        }
        let count = unsafe { opposite.GetCount() }.unwrap_or(0);
        let bluetooth = (0..count).filter_map(|i| unsafe { opposite.Item(i) }.ok()).any(|speakers| {
            container(&speakers) == Some(own) && self.instance(&speakers).is_some_and(|id| bluetooth(&id))
        });
        if bluetooth { " (Bluetooth)".into() } else { suffix }
    }

    /// The instance id of the device an endpoint's first connector leads to (`GetDeviceInstanceId`).
    fn instance(&self, endpoint: &IMMDevice) -> Option<String> {
        unsafe {
            let topology: IDeviceTopology = endpoint.Activate(CLSCTX_ALL, None).ok()?;
            let connector: IConnector = topology.GetConnector(0).ok()?;
            let filter = take(connector.GetDeviceIdConnectedTo().ok()?)?;
            let node = self.enumerator.GetDevice(&windows::core::HSTRING::from(filter)).ok()?;
            string(&node, &PKEY_Device_InstanceId)
        }
    }
}

impl Drop for Endpoints {
    fn drop(&mut self) {
        let _ = unsafe { self.enumerator.UnregisterEndpointNotificationCallback(&self.client) };
    }
}

/// Chrome's `GetDeviceSuffixWin`.
fn suffix(instance: &str) -> String {
    if instance.len() >= 21 && instance.starts_with("USB\\VID_") && instance.get(12..17) == Some("&PID_") {
        return format!(" ({}:{})", instance[8..12].to_ascii_lowercase(), instance[17..21].to_ascii_lowercase());
    }
    if bluetooth(instance) { " (Bluetooth)".into() } else { String::new() }
}

fn bluetooth(instance: &str) -> bool {
    instance.starts_with("BTHHFENUM\\BthHFPAudio\\") || instance.starts_with("BTHENUM\\")
}

/// An endpoint's id as cpal knows it.
fn id(endpoint: &IMMDevice) -> Option<String> {
    Some(format!("wasapi:{}", take(unsafe { endpoint.GetId() }.ok()?)?))
}

/// A string Windows allocated for us, freed.
fn take(text: PWSTR) -> Option<String> {
    let string = unsafe { text.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(text.0 as *const _)) };
    string
}

fn value<T>(device: &IMMDevice, key: &PROPERTYKEY, read: impl FnOnce(&PROPVARIANT) -> Option<T>) -> Option<T> {
    unsafe {
        let mut value = device.OpenPropertyStore(STGM_READ).ok()?.GetValue(key).ok()?;
        let read = read(&value);
        let _ = PropVariantClear(&mut value);
        read
    }
}

fn string(device: &IMMDevice, key: &PROPERTYKEY) -> Option<String> {
    value(device, key, |value| take(unsafe { PropVariantToStringAlloc(value) }.ok()?)).filter(|text| !text.is_empty())
}

fn container(device: &IMMDevice) -> Option<GUID> {
    value(device, &PKEY_Device_ContainerId, |value| unsafe { PropVariantToGUID(value) }.ok())
}

/// What Windows calls as its devices change: each, but a property other than a device's name, wakes the voice to read
/// them again.
#[implement(IMMNotificationClient)]
struct Changes {
    changed: Arc<dyn Fn() + Send + Sync>,
}

impl IMMNotificationClient_Impl for Changes_Impl {
    fn OnDeviceStateChanged(&self, _id: &PCWSTR, _state: DEVICE_STATE) -> windows::core::Result<()> {
        (self.changed)();
        Ok(())
    }
    fn OnDeviceAdded(&self, _id: &PCWSTR) -> windows::core::Result<()> {
        (self.changed)();
        Ok(())
    }
    fn OnDeviceRemoved(&self, _id: &PCWSTR) -> windows::core::Result<()> {
        (self.changed)();
        Ok(())
    }
    fn OnDefaultDeviceChanged(&self, _flow: EDataFlow, _role: ERole, _id: &PCWSTR) -> windows::core::Result<()> {
        (self.changed)();
        Ok(())
    }
    fn OnPropertyValueChanged(&self, _id: &PCWSTR, key: &PROPERTYKEY) -> windows::core::Result<()> {
        if *key == PKEY_Device_FriendlyName {
            (self.changed)();
        }
        Ok(())
    }
}
