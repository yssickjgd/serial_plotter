"""Exercise the local computation process through its real command pipe."""

import asyncio
import unittest

from backend.js_kernel import JavaScriptKernel, KernelError


class JavaScriptKernelTest(unittest.IsolatedAsyncioTestCase):
    async def test_reuses_process_and_rejects_unknown_commands_without_stopping_it(self):
        kernel = JavaScriptKernel("analysis")
        try:
            first, second = await asyncio.gather(kernel.run({"kind": "ping"}), kernel.run({"kind": "ping"}))
            self.assertGreater(first["pid"], 0)
            self.assertEqual(second, first)
            with self.assertRaisesRegex(KernelError, "后端计算任务类型无效"):
                await kernel.run({"kind": "unlisted"})
            self.assertEqual(await kernel.run({"kind": "ping"}), first)
        finally:
            await kernel.close()
        with self.assertRaisesRegex(KernelError, "已关闭"):
            await kernel.run({"kind": "ping"})
