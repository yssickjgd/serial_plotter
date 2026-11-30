"""Minimal Windows MMDevice and WASAPI bindings, confined to the owning thread."""

from contextlib import ExitStack, contextmanager
import ctypes as ct
from ctypes import wintypes as win
from dataclasses import dataclass
import hashlib
from uuid import UUID


HRESULT = ct.c_long
Pointer = ct.c_void_p
OutPointer = ct.POINTER(Pointer)
ReferenceTime = ct.c_int64
Position = ct.c_uint64

DEVICE_ACTIVE = 1
ROLE_MULTIMEDIA = 1
DATA_FLOW = {"output": 0, "input": 1}
CLSCTX_ALL = 23
COINIT_MULTITHREADED = 0
RPC_E_CHANGED_MODE = 0x80010106
E_NOTFOUND = 0x80070490
WASAPI_ERRORS = {
    0x88890003: "wrong endpoint type",
    0x88890004: "device disconnected or reconfigured",
    0x88890008: "unsupported stream format",
    0x8889000A: "device is in use",
    0x88890010: "Windows Audio service is not running",
    0x88890026: "audio stream resources were invalidated",
    E_NOTFOUND: "endpoint is unavailable",
}
AUDCLNT_SHAREMODE_SHARED = 0
AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000
AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY = 1
AUDCLNT_BUFFERFLAGS_SILENT = 2
AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR = 4
VT_LPWSTR = 31
VT_BLOB = 65
WAIT_OBJECT_0 = 0
WAIT_ABANDONED = 0x80
WAIT_TIMEOUT = 0x102


class GUID(ct.Structure):
    _fields_ = [("data1", ct.c_uint32), ("data2", ct.c_uint16), ("data3", ct.c_uint16), ("data4", ct.c_ubyte * 8)]


class PropertyKey(ct.Structure):
    _fields_ = [("format_id", GUID), ("property_id", win.DWORD)]


class Blob(ct.Structure):
    _fields_ = [("size", win.DWORD), ("data", Pointer)]


class VariantValue(ct.Union):
    _fields_ = [("string", Pointer), ("blob", Blob)]


class PropVariant(ct.Structure):
    _fields_ = [("variant_type", win.WORD), ("reserved", win.WORD * 3), ("value", VariantValue)]


class WaveFormat(ct.Structure):
    _pack_ = 1
    _fields_ = [
        ("tag", win.WORD), ("channels", win.WORD), ("sample_rate", win.DWORD),
        ("bytes_per_second", win.DWORD), ("block_align", win.WORD),
        ("bits_per_sample", win.WORD), ("extra_size", win.WORD),
    ]


class ExtensibleWaveFormat(ct.Structure):
    _pack_ = 1
    _fields_ = [("base", WaveFormat), ("valid_bits", win.WORD), ("channel_mask", win.DWORD), ("subformat", GUID)]


def _guid(value):
    return GUID.from_buffer_copy(UUID(value).bytes_le)


CLSID_MM_DEVICE_ENUMERATOR = _guid("BCDE0395-E52F-467C-8E3D-C4579291692E")
IID_MM_DEVICE_ENUMERATOR = _guid("A95664D2-9614-4F35-A746-DE8DB63617E6")
IID_MM_ENDPOINT = _guid("1BE09788-6894-4089-8586-9A2A6C265AC5")
IID_AUDIO_CLIENT = _guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2")
IID_AUDIO_CAPTURE_CLIENT = _guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317")
SUBFORMAT_PCM = _guid("00000001-0000-0010-8000-00AA00389B71")
SUBFORMAT_FLOAT = _guid("00000003-0000-0010-8000-00AA00389B71")
FRIENDLY_NAME = PropertyKey(_guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), 14)
DEVICE_FORMAT = PropertyKey(_guid("F19F064D-082C-4E27-BC73-6882A1BB8E4C"), 0)


def _function(dll, name, result_type, *arg_types):
    function = getattr(dll, name)
    function.restype = result_type
    function.argtypes = arg_types
    return function


_ole32 = ct.WinDLL("ole32")
_co_initialize = _function(_ole32, "CoInitializeEx", HRESULT, Pointer, win.DWORD)
_co_uninitialize = _function(_ole32, "CoUninitialize", None)
_co_create = _function(
    _ole32, "CoCreateInstance", HRESULT, ct.POINTER(GUID), Pointer, win.DWORD, ct.POINTER(GUID), OutPointer,
)
_free = _function(_ole32, "CoTaskMemFree", None, Pointer)
_clear_variant = _function(_ole32, "PropVariantClear", HRESULT, ct.POINTER(PropVariant))

_kernel = ct.WinDLL("kernel32", use_last_error=True)
_create_mutex = _function(_kernel, "CreateMutexW", win.HANDLE, Pointer, win.BOOL, win.LPCWSTR)
_wait = _function(_kernel, "WaitForSingleObject", win.DWORD, win.HANDLE, win.DWORD)
_release_mutex = _function(_kernel, "ReleaseMutex", win.BOOL, win.HANDLE)
_close_handle = _function(_kernel, "CloseHandle", win.BOOL, win.HANDLE)


class _ComError(OSError):
    def __init__(self, operation, status):
        self.status = status & 0xFFFFFFFF
        description = WASAPI_ERRORS.get(self.status) or ct.FormatError(status).strip()
        super().__init__(f"{operation} (0x{self.status:08X}): {description}")


def _check(operation, status):
    if status < 0:
        raise _ComError(operation, status)


def _method(interface, slot, result, *arg_types):
    vtable = ct.cast(interface, ct.POINTER(ct.POINTER(Pointer)))[0]
    return ct.WINFUNCTYPE(result, Pointer, *arg_types)(vtable[slot])


def _call(interface, slot, name, *typed_args):
    method = _method(interface, slot, HRESULT, *(kind for kind, _ in typed_args))
    _check(name, method(interface, *(value for _, value in typed_args)))


def _interface(stack, owner, slot, name, *typed_args):
    result = Pointer()
    _call(owner, slot, name, *typed_args, (OutPointer, ct.byref(result)))
    stack.callback(_method(result, 2, win.ULONG), result)  # IUnknown::Release
    return result


@contextmanager
def _enumerator():
    initialized = _co_initialize(None, COINIT_MULTITHREADED)
    # The caller may already own an STA on this thread.
    if initialized & 0xFFFFFFFF != RPC_E_CHANGED_MODE:
        _check("CoInitializeEx", initialized)
    with ExitStack() as stack:
        if initialized >= 0:
            stack.callback(_co_uninitialize)
        enumerator = Pointer()
        _check("CoCreateInstance(MMDeviceEnumerator)", _co_create(
            ct.byref(CLSID_MM_DEVICE_ENUMERATOR), None, CLSCTX_ALL,
            ct.byref(IID_MM_DEVICE_ENUMERATOR), ct.byref(enumerator),
        ))
        stack.callback(_method(enumerator, 2, win.ULONG), enumerator)
        yield enumerator


def _device_id(device):
    identifier = Pointer()
    _call(device, 5, "IMMDevice::GetId", (OutPointer, ct.byref(identifier)))
    try:
        return ct.wstring_at(identifier)
    finally:
        _free(identifier)


@contextmanager
def _property(properties, key):
    variant = PropVariant()
    try:
        _call(properties, 5, "IPropertyStore::GetValue", (ct.POINTER(PropertyKey), ct.byref(key)),
              (ct.POINTER(PropVariant), ct.byref(variant)))
        yield variant
    finally:
        _clear_variant(ct.byref(variant))


def _device_properties(device, identifier):
    with ExitStack() as stack:
        properties = _interface(
            stack, device, 4, "IMMDevice::OpenPropertyStore", (win.DWORD, 0),  # STGM_READ
        )
        result = {"name": identifier}
        with _property(properties, FRIENDLY_NAME) as name:
            if name.variant_type == VT_LPWSTR and name.value.string:
                result["name"] = ct.wstring_at(name.value.string)
        with _property(properties, DEVICE_FORMAT) as device_format:
            blob = device_format.value.blob
            if device_format.variant_type == VT_BLOB and blob.data and blob.size >= ct.sizeof(WaveFormat):
                result["deviceSampleRate"] = ct.cast(blob.data, ct.POINTER(WaveFormat)).contents.sample_rate
        return result


def _default_endpoint(stack, enumerator, kind):
    return _interface(
        stack, enumerator, 4, "IMMDeviceEnumerator::GetDefaultAudioEndpoint",
        (ct.c_int, DATA_FLOW[kind]), (ct.c_int, ROLE_MULTIMEDIA),
    )


def _default_id(enumerator, kind):
    with ExitStack() as stack:
        try:
            return _device_id(_default_endpoint(stack, enumerator, kind))
        except _ComError as error:
            if error.status == E_NOTFOUND:
                return None
            raise


def endpoints(kind):
    with _enumerator() as enumerator, ExitStack() as stack:
        default_id = _default_id(enumerator, kind)
        collection = _interface(
            stack, enumerator, 3, "IMMDeviceEnumerator::EnumAudioEndpoints",
            (ct.c_int, DATA_FLOW[kind]), (win.DWORD, DEVICE_ACTIVE),
        )
        count = win.UINT()
        _call(collection, 3, "IMMDeviceCollection::GetCount", (ct.POINTER(win.UINT), ct.byref(count)))
        devices = []
        for index in range(count.value):
            with ExitStack() as item_stack:
                device = _interface(item_stack, collection, 4, "IMMDeviceCollection::Item", (win.UINT, index))
                identifier = _device_id(device)
                devices.append({
                    "id": identifier,
                    "kind": kind,
                    "isDefault": identifier == default_id,
                    **_device_properties(device, identifier),
                })
        return devices


@contextmanager
def _claim_endpoint(kind, identifier, name):
    endpoint = hashlib.sha256(identifier.casefold().encode("utf-8")).hexdigest()
    mutex = _create_mutex(None, False, rf"Local\SerialPlotterV3.WASAPI.{kind}.{endpoint}")
    if not mutex:
        raise ct.WinError(ct.get_last_error())
    try:
        status = _wait(mutex, 0)
        if status == WAIT_TIMEOUT:
            raise OSError(f"WASAPI {kind} endpoint is already in use: {name} ({identifier})")
        if status not in (WAIT_OBJECT_0, WAIT_ABANDONED):
            raise ct.WinError(ct.get_last_error())
        try:
            yield
        finally:
            _release_mutex(mutex)
    finally:
        _close_handle(mutex)


def _capture_endpoint(stack, enumerator, kind, identifier):
    if not identifier:
        return _default_endpoint(stack, enumerator, kind)
    device = _interface(stack, enumerator, 5, "IMMDeviceEnumerator::GetDevice", (win.LPCWSTR, identifier))
    endpoint = _interface(stack, device, 0, "IMMDevice::QueryInterface", (ct.POINTER(GUID), ct.byref(IID_MM_ENDPOINT)))
    flow, state = ct.c_int(), win.DWORD()
    _call(endpoint, 3, "IMMEndpoint::GetDataFlow", (ct.POINTER(ct.c_int), ct.byref(flow)))
    _call(device, 6, "IMMDevice::GetState", (ct.POINTER(win.DWORD), ct.byref(state)))
    if flow.value != DATA_FLOW[kind] or state.value != DEVICE_ACTIVE:
        raise OSError(f"Endpoint is not an active {kind} device: {identifier}")
    return device


def _sample_format(format_pointer):
    mix = ct.cast(format_pointer, ct.POINTER(WaveFormat)).contents
    tag = mix.tag
    if tag == 0xFFFE and mix.extra_size >= 22:
        subtype = ct.cast(format_pointer, ct.POINTER(ExtensibleWaveFormat)).contents.subformat
        tag = {bytes(SUBFORMAT_PCM): 1, bytes(SUBFORMAT_FLOAT): 3}.get(bytes(subtype), tag)
    bits = mix.bits_per_sample
    if (tag == 1 and bits in (8, 16, 24, 32)) or (tag == 3 and bits in (32, 64)):
        if mix.channels and mix.sample_rate and mix.block_align == mix.channels * (bits // 8):
            return mix, f"{'pcm' if tag == 1 else 'float'}{bits}"
    raise OSError(f"Unsupported WASAPI mix format (tag 0x{tag:04X}, {bits} bits)")


@dataclass(frozen=True)
class _Packet:
    position: int | None
    timestamp: float | None
    frames: int
    data: bytes | None
    discontinuity: bool


class _Stream:
    def __init__(self, client, endpoint, mix, sample_format, poll_interval):
        self.endpoint = endpoint
        self.sample_rate = mix.sample_rate
        self.channel_count = mix.channels
        self.sample_format = sample_format
        self.poll_interval = poll_interval
        self._client = client
        self._block_align = mix.block_align
        # IAudioCaptureClient has three methods after IUnknown.
        self._get_buffer = _method(
            client, 3, HRESULT, OutPointer, ct.POINTER(win.UINT), ct.POINTER(win.DWORD),
            ct.POINTER(Position), ct.POINTER(Position),
        )
        self._release_buffer = _method(client, 4, HRESULT, win.UINT)

    def read(self):
        data = Pointer()
        frames, flags = win.UINT(), win.DWORD()
        position, qpc_time = Position(), Position()
        _check("IAudioCaptureClient::GetBuffer", self._get_buffer(
            self._client, ct.byref(data), ct.byref(frames), ct.byref(flags), ct.byref(position), ct.byref(qpc_time),
        ))
        if not frames.value:
            return None

        try:
            silent = flags.value & AUDCLNT_BUFFERFLAGS_SILENT
            if not silent and not data:
                raise OSError("WASAPI returned an empty pointer for a non-silent packet")
            payload = None if silent else ct.string_at(data, frames.value * self._block_align)
        finally:
            _check("IAudioCaptureClient::ReleaseBuffer", self._release_buffer(self._client, frames.value))
        timestamp_failed = flags.value & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR
        return _Packet(
            None if timestamp_failed else position.value,
            None if timestamp_failed else qpc_time.value / 10_000_000,
            frames.value, payload, bool(flags.value & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY),
        )


@contextmanager
def capture(kind, identifier):
    with _enumerator() as enumerator, ExitStack() as endpoint_stack:
        device = _capture_endpoint(endpoint_stack, enumerator, kind, identifier)
        endpoint_id = _device_id(device)
        endpoint = {
            "id": endpoint_id,
            "kind": kind,
            "isDefault": not identifier or endpoint_id == _default_id(enumerator, kind),
            **_device_properties(device, endpoint_id),
        }
        with _claim_endpoint(kind, endpoint_id, endpoint["name"]), ExitStack() as stream_stack:
            client = _interface(
                stream_stack, device, 3, "IMMDevice::Activate(IAudioClient)",
                (ct.POINTER(GUID), ct.byref(IID_AUDIO_CLIENT)), (win.DWORD, CLSCTX_ALL), (Pointer, None),
            )
            format_pointer = Pointer()
            _call(client, 8, "IAudioClient::GetMixFormat", (OutPointer, ct.byref(format_pointer)))
            stream_stack.callback(_free, format_pointer)
            mix, sample_format = _sample_format(format_pointer)

            default_period = ReferenceTime()
            _call(client, 9, "IAudioClient::GetDevicePeriod", (ct.POINTER(ReferenceTime), ct.byref(default_period)),
                  (ct.POINTER(ReferenceTime), None))
            flags = AUDCLNT_STREAMFLAGS_LOOPBACK if kind == "output" else 0
            _call(client, 3, "IAudioClient::Initialize", (ct.c_int, AUDCLNT_SHAREMODE_SHARED), (win.DWORD, flags),
                  (ReferenceTime, 1_000_000), (ReferenceTime, 0), (Pointer, format_pointer), (Pointer, None))

            capture_client = _interface(
                stream_stack, client, 14, "IAudioClient::GetService(IAudioCaptureClient)",
                (ct.POINTER(GUID), ct.byref(IID_AUDIO_CAPTURE_CLIENT)),
            )
            stream = _Stream(capture_client, endpoint, mix, sample_format, max(default_period.value / 10_000_000, 0.001))
            _call(client, 10, "IAudioClient::Start")
            # A disconnected endpoint can already have stopped by the time it is released.
            stream_stack.callback(_method(client, 11, HRESULT), client)  # IAudioClient::Stop
            yield stream
