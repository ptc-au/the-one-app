# Device Service

Runs your own signed code and helpers on one of your devices.

**Adds:** `device-service`

| Tool | What it does |
|---|---|
| `device_service_call` | Call one function of a service on its device. |
| `device_service_install` | Sign a service's code and put it on its device. Pass code to change it first. Doesn't work yet. |
| `device_service_update` | Get a service's code from its git source and put it on its device. Doesn't work yet. |
| `device_service_remove` | Take a service off its device. Doesn't work yet. |
| `device_service_logs` | Read a service's latest log lines, oldest first. 50 unless you ask for more, up to 200. |

- The code is one module. It can export `tools()` to list its tools, and one function per tool.
- Its tools are in the catalog as soon as it has code. Until it's installed they say why they can't run.
- Installing signs the code, the device and the helper's hash together. The device refuses anything else.
- Only `device_service_install` can mark a service as installed. After its device or helper changes, it has to be installed again.
- A service with a `helper` and a `device`, and no git `source`, works without an install. The device only starts a helper that its owner signed. After `device_service_remove`, or with `lists` set, it has to be installed.
- `device_service_install`, `device_service_update` and `device_service_remove` can't work until Core can ask a device to sign, get code from git, and add or remove code on a device. Until then they say so and change nothing.
