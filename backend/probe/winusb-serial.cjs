const { promisify } = require('node:util');

let api;
function winUsb() {
    const koffi = require('koffi');
    const kernel = koffi.load('kernel32.dll'), usb = koffi.load('winusb.dll');
    return {
        createFile: kernel.func('void * __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)'),
        closeFile: kernel.func('int __stdcall CloseHandle(void *)'),
        initialize: promisify(usb.func('int __stdcall WinUsb_Initialize(void *, _Out_ void **)').async),
        free: usb.func('int __stdcall WinUsb_Free(void *)'),
        getDescriptor: promisify(usb.func('int __stdcall WinUsb_GetDescriptor(void *, uint8_t, uint8_t, uint16_t, _Out_ uint8_t *, uint32_t, _Out_ uint32_t *)').async),
        isValid: handle => handle && koffi.address(handle) !== (1n << BigInt(koffi.sizeof('void *') * 8)) - 1n
    };
}

function decodeStLinkSerial(descriptor) {
    const length = descriptor?.[0];
    if (!length || descriptor[1] !== 3 || length < 4 || length % 2 || length > descriptor.length) return '';
    const data = descriptor.subarray(2, length);
    if (data.length === 24) {
        // OpenOCD takes the low byte of each code unit from the legacy 12-byte serial.
        const binary = Buffer.alloc(12);
        for (let index = 0; index < binary.length; index++) binary[index] = data[index * 2];
        return binary.toString('hex').toUpperCase();
    }
    const serial = data.toString('utf16le');
    return /^[\w.:-]{1,128}$/.test(serial) ? serial : '';
}

async function readWindowsSerial(paths, signal) {
    let usb;
    try { usb = api ??= winUsb(); } catch { return ''; }
    for (const path of paths) {
        signal?.throwIfAborted();
        // GENERIC_READ | GENERIC_WRITE, shared read/write, OPEN_EXISTING, FILE_FLAG_OVERLAPPED.
        const file = usb.createFile(path, 0xC0000000, 3, null, 3, 0x40000000, null);
        if (!usb.isValid(file)) continue;
        const handle = [null];
        try {
            if (!await usb.initialize(file, handle)) continue;
            const readDescriptor = async (type, index = 0, language = 0) => {
                signal?.throwIfAborted();
                const data = Buffer.alloc(255), count = [0];
                const ok = await usb.getDescriptor(handle[0], type, index, language, data, data.length, count);
                return ok ? data.subarray(0, count[0]) : null;
            };
            const index = (await readDescriptor(1))?.[16];
            if (!index) continue;
            const languages = await readDescriptor(3);
            const language = languages?.length >= 4 ? languages.readUInt16LE(2) : 0x0409;
            const serial = decodeStLinkSerial(await readDescriptor(3, index, language));
            if (serial) return serial;
        } finally {
            if (handle[0]) usb.free(handle[0]);
            usb.closeFile(file);
        }
    }
    return '';
}

module.exports = { readWindowsSerial, decodeStLinkSerial };
