# Device Service

Runs your own signed code and helpers on one of your devices.

**Adds:** `device-service`

| Tool | What it does |
|---|---|
| `device_service_call` | Call one function of a service on its device. |
| `device_service_install` | Sign a service's code and put it on its device. Pass code to change it first. |
| `device_service_update` | Get a service's code from its git source and put it on its device. |
| `device_service_remove` | Take a service off its device. |
| `device_service_logs` | Read a service's latest log lines, oldest first. |

- The code is one module that exports `tools()` and one function per tool.
- Its tools are in the catalog as soon as it has code. Until it's installed they say what to do first.
- Installing signs the code, the device and the helper's hash together. The device refuses anything else.
