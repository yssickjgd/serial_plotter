const background = [0.035, .063, .085, 1];
const shared = `
struct Settings { range: vec4f, color: vec4f }
@group(0) @binding(0) var<uniform> s: Settings;
`;
const lineShader = shared + `
@vertex fn vertex(@location(0) point: vec2f) -> @builtin(position) vec4f {
    return vec4f(2.*(point.x-s.range.x)/s.range.y-1., 2.*point.y-1., 0., 1.);
}
@fragment fn fragment() -> @location(0) vec4f { return s.color; }
`;
const heatShader = shared + `
@group(0) @binding(1) var coefficients: texture_2d<f32>;
struct Vertex { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vertex(@builtin(vertex_index) index: u32) -> Vertex {
    let p = array<vec2f,3>(vec2f(0.,0.),vec2f(2.,0.),vec2f(0.,2.))[index];
    return Vertex(vec4f(p.x*2.-1.,1.-p.y*2.,0.,1.),p);
}
@fragment fn fragment(in: Vertex) -> @location(0) vec4f {
    let size = vec2f(textureDimensions(coefficients));
    let position = vec2f(s.range.x+in.uv.x*s.range.y,1.-in.uv.y);
    let sample = textureLoad(coefficients, vec2i(clamp(position*size,vec2f(0.),size-1.)),0).rg;
    let bg = vec3f(.035,.063,.085);
    if(sample.x < 0.) { return vec4f(bg,1.); }
    let level = pow(clamp(sample.x*s.range.z,0.,1.),.62);
    var color = mix(mix(bg,vec3f(.05,.34,.48),clamp(level*2.,0.,1.)),s.color.rgb,clamp(level*2.-1.,0.,1.));
    if(sample.y > .5 && (u32(in.pos.x)+u32(in.pos.y))%8u < 2u) { color = mix(color,vec3f(.75,.82,.89),.31); }
    return vec4f(color,1.);
}
`;

export const traceColors = [[.25,.89,.81,1], [.99,.65,.29,1], [.60,.78,1,1]];

function geometry(trace, first, end, min, max) {
    const { ordinals, values, breakBefore } = trace;
    const data = new Float32Array(Math.max(0, values.length - 1) * 4);
    let count = 0;
    const span = Math.max(1, end - first - 1);
    for (let i = 1; i < values.length; i++) {
        if (breakBefore[i]) continue;
        data[count++] = (ordinals[i - 1] - first) / span;
        data[count++] = (values[i - 1] - min) / (max - min);
        data[count++] = (ordinals[i] - first) / span;
        data[count++] = (values[i] - min) / (max - min);
    }
    return data.subarray(0, count);
}

export async function createRenderer(canvas) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return canvasRenderer(canvas);
    const device = await adapter.requestDevice();
    const context = canvas.getContext('webgpu');
    if (!context) { device.destroy(); return canvasRenderer(canvas); }
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: 'opaque' });
    const resource = entries => device.createBindGroupLayout({ entries });
    const uniform = { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } };
    const lineLayout = resource([uniform]), heatLayout = resource([uniform,
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }]);
    const create = (code, layout, topology, buffers = []) => {
        const module = device.createShaderModule({ code });
        return device.createRenderPipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            vertex: { module, entryPoint: 'vertex', buffers },
            fragment: { module, entryPoint: 'fragment', targets: [{ format }] }, primitive: { topology } });
    };
    const [lines, heat] = await Promise.all([create(lineShader, lineLayout, 'line-list',
        [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }]),
        create(heatShader, heatLayout, 'triangle-list')]);
    const layer = layout => {
        const settings = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        return { settings, layout };
    };
    const graphs = traceColors.map(() => layer(lineLayout)), scalogram = layer(heatLayout);
    for (const graph of graphs) graph.group = device.createBindGroup({ layout: graph.layout,
        entries: [{ binding: 0, resource: { buffer: graph.settings } }] });
    const status = { backend: 'WebGPU', adapter: adapter.info, lost: null };
    device.lost.then(info => { status.lost = info.message || info.reason; });
    device.addEventListener('uncapturederror', event => { status.error = event.error.message; });
    function drawLine(pass, graph, data, zoom, color, panel) {
        if (!data) return;
        if (graph.data !== data) {
            graph.data = data;
            const coords = geometry(data.trace, data.first, data.end, data.min, data.max);
            graph.count = coords.length / 2;
            if (coords.byteLength > (graph.buffer?.size ?? 0)) {
                graph.buffer?.destroy();
                graph.buffer = device.createBuffer({ size: coords.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
            }
            if (coords.byteLength) device.queue.writeBuffer(graph.buffer, 0, coords);
        }
        if (!graph.count) return;
        device.queue.writeBuffer(graph.settings, 0, Float32Array.of(zoom[0], zoom[1] - zoom[0], 0, 0, ...color));
        pass.setViewport(panel.x, panel.y, panel.width, panel.height, 0, 1);
        pass.setScissorRect(panel.x, panel.y, panel.width, panel.height);
        pass.setPipeline(lines); pass.setBindGroup(0, graph.group); pass.setVertexBuffer(0, graph.buffer); pass.draw(graph.count);
    }
    function drawHeatmap(pass, value, zoom, panel) {
        if (!value?.columns || !value.frequencies.length) return;
        if (scalogram.data !== value) {
            const width = value.columns, height = value.frequencies.length;
            if (scalogram.texture?.width !== width || scalogram.texture.height !== height) {
                scalogram.texture?.destroy();
                scalogram.texture = device.createTexture({ size: { width, height }, format: 'rg32float',
                    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
                scalogram.group = device.createBindGroup({ layout: heatLayout, entries: [
                    { binding: 0, resource: { buffer: scalogram.settings } }, { binding: 1, resource: scalogram.texture.createView() }] });
            }
            const cells = new Float32Array(width * height * 2);
            for (let i = 0; i < value.magnitude.length; i++) {
                cells[2 * i] = Number.isFinite(value.magnitude[i]) ? (value.peak ? value.magnitude[i] / value.peak : 0) : -1;
                cells[2 * i + 1] = value.reference[i];
            }
            device.queue.writeTexture({ texture: scalogram.texture }, cells, { bytesPerRow: width * 8 }, { width, height });
            scalogram.data = value;
        }
        device.queue.writeBuffer(scalogram.settings, 0, Float32Array.of(zoom[0], zoom[1]-zoom[0], 1, 0, .68, .99, .92, 1));
        pass.setViewport(panel.x, panel.y, panel.width, panel.height, 0, 1);
        pass.setScissorRect(panel.x, panel.y, panel.width, panel.height);
        pass.setPipeline(heat); pass.setBindGroup(0, scalogram.group); pass.draw(3);
    }
    return { status, draw({ panels, traces, spectrum, wavelet, zoom }) {
        if (status.lost || !panels.length) return false;
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(),
            clearValue: background, loadOp: 'clear', storeOp: 'store' }] });
        if (panels[0]) for (let i = 0; i < 2; i++) drawLine(pass, graphs[i], traces[i], zoom[0], traceColors[i], panels[0]);
        if (panels[1]) drawLine(pass, graphs[2], spectrum, zoom[1], traceColors[2], panels[1]);
        if (panels[2]) drawHeatmap(pass, wavelet, zoom[2], panels[2]);
        pass.end(); device.queue.submit([encoder.finish()]);
        return true;
    }, close() { context.unconfigure(); device.destroy(); } };
}

function canvasRenderer(canvas) {
    const ctx = canvas.getContext('2d');
    return { status: { backend: 'Canvas 2D' }, draw({ panels, traces, spectrum, wavelet, zoom }) {
        ctx.fillStyle = '#091016'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        const draw = (panel, data, color, bounds) => {
            if (!panel || !data) return;
            const { x, y, width, height } = panel, g = geometry(data.trace, data.first, data.end, data.min, data.max);
            ctx.save(); ctx.beginPath(); ctx.rect(x, y, width, height); ctx.clip();
            ctx.strokeStyle = color; ctx.beginPath();
            for (let i = 0; i < g.length; i += 4) {
                ctx.moveTo(x + (g[i]-bounds[0])/(bounds[1]-bounds[0])*width, y + (1-g[i+1])*height);
                ctx.lineTo(x + (g[i+2]-bounds[0])/(bounds[1]-bounds[0])*width, y + (1-g[i+3])*height);
            }
            ctx.stroke(); ctx.restore();
        };
        traces.forEach((trace, i) => draw(panels[0], trace, i ? '#f9a54a' : '#40e2cf', zoom[0]));
        draw(panels[1], spectrum, '#9bc8ff', zoom[1]);
        if (panels[2] && wavelet?.columns && wavelet.frequencies.length) {
            const { x, y, width, height } = panels[2], { columns, frequencies, magnitude, peak, reference } = wavelet;
            const rows = frequencies.length, offset = zoom[2][0]*columns, span = (zoom[2][1]-zoom[2][0])*columns;
            const image = ctx.createImageData(width,height);
            for (let i = 0; i < height; i++) for (let j = 0; j < width; j++) {
                const row = rows - 1 - Math.floor(i*rows/height), col = Math.min(columns-1,Math.floor(offset+j*span/width));
                const cell = row*columns+col, value = magnitude[cell], finite = Number.isFinite(value);
                const level = finite && peak ? Math.pow(value/peak,.62) : 0;
                const k = 4*(i*width+j), hatch = finite && reference[cell] && (i+j)%8<2;
                image.data[k] = 9+165*level; image.data[k+1] = 16+235*level; image.data[k+2] = 22+213*level;
                if (hatch) for (let component = 0; component < 3; component++)
                    image.data[k+component] = Math.round(.69*image.data[k+component]+62);
                image.data[k+3] = 255;
            }
            ctx.putImageData(image,x,y);
        }
        return true;
    }, close() {} };
}
