import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceHeatmap } from '../workspaceHeatmap.mjs';

test('a live WebGPU device reporting an asynchronous error invalidates all active heatmaps', async t => {
    const device = Object.assign(new EventTarget(), {
        lost: new Promise(() => {}),
        createShaderModule: () => ({}),
        createRenderPipelineAsync: async () => ({}),
        createBuffer: () => ({ destroy() {} })
    });
    const gpu = { requestAdapter: async () => ({ requestDevice: async () => device }),
        getPreferredCanvasFormat: () => 'bgra8unorm' };
    Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true });
    Object.defineProperty(globalThis, 'GPUBufferUsage', { value: { UNIFORM: 1, COPY_DST: 2 }, configurable: true });
    t.after(() => { delete globalThis.navigator.gpu; delete globalThis.GPUBufferUsage; });
    const canvas = { getContext: () => ({ configure() {}, unconfigure() {} }) };
    let fallbacks = 0;
    const first = await createWorkspaceHeatmap(canvas, () => fallbacks++);
    const second = await createWorkspaceHeatmap(canvas, () => fallbacks++);
    second.dispose();
    device.dispatchEvent(new Event('uncapturederror'));
    assert.equal(fallbacks, 1);
    assert.equal(first.paint({}, new Uint32Array(1), 1), false);
    assert.equal(await createWorkspaceHeatmap(canvas, () => fallbacks++), null);
    first.dispose();
});
