"""Run the shared protocol and synchronization engines in session-owned processes."""

import asyncio
from importlib import metadata
import os
from pathlib import Path
import shutil
import struct
import subprocess

from .job_wire import BODY_LIMIT, decode_job, encode_job


SCRIPT = Path(__file__).with_suffix(".cjs")
REPLY_HEADER = struct.Struct("<IB")
REQUEST_HEADER = struct.Struct("<I")


class KernelError(ValueError):
    def __init__(self, message, code="backend-kernel"):
        super().__init__(message)
        self.code = code


def node_executable():
    binary = "node.exe" if os.name == "nt" else "node"
    try:
        package = metadata.distribution("nodejs-wheel-binaries")
    except metadata.PackageNotFoundError:
        return shutil.which(binary)
    for location in package.files or ():
        if location.name == binary:
            path = package.locate_file(location)
            if path.is_file():
                return os.fspath(path)
    return shutil.which(binary)


class JavaScriptKernel:
    def __init__(self, lane, executable=None):
        self._lane = lane
        self._executable = executable
        self._process = None
        self._lock = asyncio.Lock()
        self._closed = False

    async def _start(self):
        executable = self._executable or node_executable()
        if not executable:
            raise KernelError("缺少后端计算运行时，请使用 V3 启动脚本安装依赖", "backend-runtime-missing")
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        env = {key: value for key, value in os.environ.items() if key not in {"NODE_OPTIONS", "NODE_PATH"}}
        self._process = await asyncio.create_subprocess_exec(
            executable, str(SCRIPT), self._lane,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, env=env, creationflags=flags)

    async def run(self, task):
        return decode_job(await self.run_wire(encode_job(task)))

    async def run_wire(self, body, timeout=30):
        if not 8 <= len(body) <= BODY_LIMIT:
            raise KernelError("任务数据大小无效")
        async with self._lock:
            if self._closed:
                raise KernelError("后端计算进程已关闭")
            if self._process is None:
                await self._start()
            if self._closed:
                await self._stop()
                raise KernelError("后端计算进程已关闭")
            process = self._process
            try:
                async with asyncio.timeout(timeout):
                    process.stdin.write(REQUEST_HEADER.pack(len(body)))
                    process.stdin.write(body)
                    await process.stdin.drain()
                    length, ok = REPLY_HEADER.unpack(await process.stdout.readexactly(REPLY_HEADER.size))
                    if not 8 <= length <= BODY_LIMIT or ok not in (0, 1):
                        raise OSError("Invalid kernel reply header")
                    result = await process.stdout.readexactly(length)
            except asyncio.CancelledError:
                await self._stop()
                raise
            except (OSError, asyncio.IncompleteReadError, TimeoutError) as error:
                await self._stop()
                raise KernelError("后端计算进程中断", "backend-kernel-reset") from error
            if not ok:
                failure = decode_job(result)
                raise KernelError(failure["message"], failure.get("code") or "backend-kernel-task")
            return result

    async def _stop(self):
        process, self._process = self._process, None
        if process is None:
            return
        self._interrupt(process)
        # Clear pending pipe bytes after a timed-out or rejected transfer.
        await process.communicate()

    @staticmethod
    def _interrupt(process):
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass

    async def close(self):
        self._closed = True
        if self._process is not None:
            self._interrupt(self._process)
        async with self._lock:
            await self._stop()
