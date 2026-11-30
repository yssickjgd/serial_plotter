// One device and one render pipeline shared by all workspace heatmaps.
let sharedDevice;
const shader = `
struct Grid { width: u32, stride: u32 }
@group(0) @binding(0) var<storage, read> axes: array<i32>;
@group(0) @binding(1) var<storage, read> colors: array<u32>;
@group(0) @binding(2) var<uniform> grid: Grid;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let corner = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
    return vec4f(2.0 * corner - 1.0, 0.0, 1.0);
}

@fragment fn fragment(@builtin(position) p: vec4f) -> @location(0) vec4f {
    let x = axes[u32(p.x)];
    let y = axes[grid.width + u32(p.y)];
    if (x < 0 || y < 0) { return vec4f(0.0); }
    return unpack4x8unorm(colors[u32(y) * grid.stride + u32(x)]);
}`;

async function initialize() {
    const gpu = globalThis.navigator?.gpu;
    const adapter = await gpu?.requestAdapter();
    if (!adapter) return null;
    const device = await adapter.requestDevice();
    try {
        const format = gpu.getPreferredCanvasFormat(), module = device.createShaderModule({ code: shader });
        const pipeline = await device.createRenderPipelineAsync({
            layout: 'auto', vertex: { module, entryPoint: 'vertex' }, fragment: { module, entryPoint: 'fragment', targets: [{ format }] }
        });
        const state = { device, pipeline, format, lost: false, listeners: new Set() };
        const fallback = () => {
            if (state.lost) return;
            state.lost = true;
            for (const listener of state.listeners) listener();
            state.listeners.clear();
        };
        device.lost.then(fallback);
        device.addEventListener('uncapturederror', fallback);
        return state;
    } catch (error) {
        device.destroy();
        throw error;
    }
}

export async function createWorkspaceHeatmap(canvas, onLoss) {
    const state = await (sharedDevice ??= initialize().catch(() => null));
    if (!state || state.lost) return null;
    const ctx = canvas.getContext('webgpu');
    if (!ctx) return null;
    const { device, pipeline, format } = state;
    ctx.configure({ device, format, alphaMode: 'premultiplied' });
    const params = device.createBuffer({ size: 8, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    let axes, colors, binding, oldColors, oldGrid, oldStride, disposed = false;
    state.listeners.add(onLoss);
    return {
        canvas,
        paint(grid, values, stride) {
            if (disposed || state.lost || grid.width > device.limits.maxTextureDimension2D ||
                grid.height > device.limits.maxTextureDimension2D || values.byteLength > device.limits.maxStorageBufferBindingSize) return false;
            if (grid === oldGrid && values === oldColors && stride === oldStride) return true;
            if (canvas.width !== grid.width) canvas.width = grid.width;
            if (canvas.height !== grid.height) canvas.height = grid.height;
            const axisBytes = (grid.width + grid.height) * 4;
            if (!axes || axes.size < axisBytes) {
                axes?.destroy();
                axes = device.createBuffer({ size: axisBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
                binding = null;
            }
            if (!colors || colors.size < values.byteLength) {
                colors?.destroy();
                colors = device.createBuffer({ size: values.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
                binding = null;
            }
            binding ??= device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
                entries: [axes, colors, params].map((buffer, binding) => ({ binding, resource: { buffer } })) });
            if (grid !== oldGrid) {
                device.queue.writeBuffer(axes, 0, grid.columns);
                device.queue.writeBuffer(axes, grid.width * 4, grid.rows);
            }
            if (values !== oldColors) device.queue.writeBuffer(colors, 0, values);
            if (grid.width !== oldGrid?.width || stride !== oldStride) device.queue.writeBuffer(params, 0, Uint32Array.of(grid.width, stride));
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(),
                clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }] });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, binding);
            pass.draw(3);
            pass.end();
            device.queue.submit([encoder.finish()]);
            oldGrid = grid; oldColors = values; oldStride = stride;
            return true;
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            state.listeners.delete(onLoss);
            axes?.destroy(); colors?.destroy(); params.destroy();
            ctx.unconfigure();
        }
    };
}
