/** Dense analytic Morlet inverse transforms. Runs inside the history Worker. */
(function (root) {
    function createBackend() {
        let ready, cached;
        async function initialize() {
            const adapter = await globalThis.navigator?.gpu?.requestAdapter({ powerPreference: 'high-performance' });
            if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Hardware WebGPU adapter unavailable');
            const device = await adapter.requestDevice({
                requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : []
            });
            const layout = device.createBindGroupLayout({ entries:
                ['uniform', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'storage', 'storage']
                    .map((type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })) });
            const shader = device.createShaderModule({ code: `
struct Params { n:u32, logR:u32, columns:u32, first:u32 }
@group(0) @binding(0) var<uniform> p:Params;
@group(0) @binding(1) var<storage,read> signal:array<vec2f>;
@group(0) @binding(2) var<storage,read> roots:array<vec2f>;
@group(0) @binding(3) var<storage,read> ratios:array<f32>;
@group(0) @binding(4) var<storage,read_write> temp:array<vec2f>;
@group(0) @binding(5) var<storage,read_write> result:array<vec2f>;
var<workgroup> tile:array<vec2f,256>;
override fixedSize:u32=0u;
override finalLanes:u32=128u;
fn fftSize()->u32 { if (fixedSize!=0u) { return fixedSize; } return p.n; }
fn workspaceIndex(n1:u32,k2:u32,r:u32)->u32 {
    if (fixedSize==0u) { return n1*r+k2; }
    // Consecutive lanes in the two passes traverse opposite axes.
    // A tiled transpose keeps both passes within nearby cache lines.
    let width=min(8u,r);
    return (n1/8u*r+k2/width*width)*8u+(k2%width)*8u+n1%8u;
}
fn multiply(a:vec2f,b:vec2f)->vec2f {return vec2f(a.x*b.x-a.y*b.y,a.x*b.y+a.y*b.x);}
fn filtered(bin:u32,row:u32)->vec2f {
    if(bin==0u || bin>fftSize()/2u){return vec2f(0);}
    let ratio=f32(bin)*ratios[row];
    if(ratio>2.25){return vec2f(0);}
    let d=ratio-1.0;
    let weight=exp(-18.0*d*d)*(1.0-exp(-36.0*ratio));
    if(weight<1e-12){return vec2f(0);}
    return signal[bin]*(weight*select(2.0,1.0,bin==fftSize()/2u));
}
fn butterflies(t:u32,length:u32,start:u32,end:u32){
    for(var half=start;half<end;half*=2u){
        workgroupBarrier();
        if(t<length/2u){
            let j=t%half; let a=(t/half)*(2u*half)+j; let b=a+half;
            let u=tile[a]; let v=multiply(tile[b],roots[j*(fftSize()/(2u*half))]);
            tile[a]=u+v; tile[b]=u-v;
        }
    }
    workgroupBarrier();
}
// N = 256 * R. First transform bins k2 + R*k1, then rotate by k2*n1/N.
@compute @workgroup_size(128) fn first(@builtin(local_invocation_index) t:u32,@builtin(workgroup_id) g:vec3u){
    let r=fftSize()/256u;
    if (fixedSize!=0u) {
        // In bit-reversed order only the Nyquist bin can contribute to an odd input.
        let bin=g.x+r*(reverseBits(2u*t)>>24u);
        let low=filtered(bin,g.y);
        var high=vec2f(0);
        if (bin==0u) { high=multiply(filtered(fftSize()/2u,g.y),roots[0]); }
        tile[2u*t]=low+high;
        tile[2u*t+1u]=low-high;
        butterflies(t,256u,2u,128u);
        let u=tile[t]; let v=multiply(tile[t+128u],roots[t*r]);
        let base=g.y*fftSize();
        temp[base+workspaceIndex(t,g.x,r)]=multiply(u+v,roots[t*g.x]);
        temp[base+workspaceIndex(t+128u,g.x,r)]=multiply(u-v,roots[(t+128u)*g.x]);
        return;
    }
    for(var i=t;i<256u;i+=128u){tile[reverseBits(i)>>24u]=filtered(g.x+r*i,g.y);}
    butterflies(t,256u,1u,256u);
    for(var i=t;i<256u;i+=128u){
        temp[g.y*fftSize()+workspaceIndex(i,g.x,r)]=multiply(tile[i],roots[i*g.x]);
    }
}
// The second transform yields samples n1 + 256*n2 in natural time order.
@compute @workgroup_size(finalLanes) fn second(@builtin(local_invocation_index) t:u32,@builtin(workgroup_id) g:vec3u){
    let r=fftSize()/256u;
    for(var i=t;i<r;i+=finalLanes){tile[reverseBits(i)>>(32u-p.logR)]=temp[g.y*fftSize()+workspaceIndex(g.x,i,r)];}
    if (fixedSize!=0u) {
        // Keep the final pair in registers and write both time samples from one lane.
        let half=r/2u;
        butterflies(t,r,1u,half);
        let sample=g.x+256u*t;
        let other=sample+fftSize()/2u;
        let visible=sample>=p.first && sample-p.first<p.columns;
        let otherVisible=other>=p.first && other-p.first<p.columns;
        if (visible || otherVisible) {
            let u=tile[t]; let v=multiply(tile[t+half],roots[t*256u]);
            if(visible){
                let z=u+v; result[g.y*p.columns+sample-p.first]=vec2f(length(z),atan2(z.y,z.x));
            }
            if(otherVisible){
                let z=u-v; result[g.y*p.columns+other-p.first]=vec2f(length(z),atan2(z.y,z.x));
            }
        }
        return;
    }
    butterflies(t,r,1u,r);
    for(var i=t;i<r;i+=128u){
        let sample=g.x+256u*i;
        if(sample>=p.first && sample-p.first<p.columns){
            let z=tile[i];
            result[g.y*p.columns+sample-p.first]=vec2f(length(z),atan2(z.y,z.x));
        }
    }
}` });
            const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
            const [first, second] = await Promise.all(['first','second'].map(entryPoint =>
                device.createComputePipelineAsync({ layout: pipelineLayout, compute: { module: shader, entryPoint } })));
            device.lost.then(() => { cached = null; ready = null; });
            return { device, layout, first, second, shader, pipelineLayout };
        }

        function resources(api, size, rows, columns, resident) {
            const key = [size, rows, columns, resident].join('/');
            if (cached?.key === key) return cached;
            if (cached) for (const buffer of cached.buffers) buffer.destroy();
            const { device } = api, usage = GPUBufferUsage;
            const outputBytes = rows * columns * 8;
            const buffers = [
                [16, usage.UNIFORM | usage.COPY_DST], [(size / 2 + 1) * 8, usage.STORAGE | usage.COPY_DST],
                [size * 8, usage.STORAGE | usage.COPY_DST], [rows * 4, usage.STORAGE | usage.COPY_DST],
                [size * rows * 8, usage.STORAGE], [resident ? 8 : outputBytes, usage.STORAGE | usage.COPY_SRC],
                [resident ? 16 : outputBytes + 16, usage.COPY_DST | usage.MAP_READ]
            ].map(([bytes, flags]) => device.createBuffer({ size: bytes, usage: flags }));
            const roots = new Float32Array(size * 2);
            for (let i = 0; i < size; i++) {
                const angle = 2 * Math.PI * i / size;
                roots[i*2] = Math.cos(angle); roots[i*2+1] = Math.sin(angle);
            }
            device.queue.writeBuffer(buffers[2], 0, roots);
            const group = device.createBindGroup({ layout: api.layout, entries: buffers.slice(0, 6)
                .map((buffer, binding) => ({ binding, resource: { buffer } })) });
            return cached = { key, buffers, group, outputBytes };
        }

        const compute = async function(processor, profile, capture, viewOptions) {
            const started = performance.now();
            const input = processor.denseInput();
            if (!input) throw Object.assign(Error('Unsupported GPU wavelet window'), { code: 'gpu-window' });
            const { run, output, visibleStart, rate, radii } = input;
            const { size, signalRe, signalIm } = run, { frequencies, columns } = output, rows = frequencies.length;
            if (size < 512 || size > 65536 || rows * size * 8 > 64 * 1048576)
                throw Object.assign(Error('GPU wavelet workspace limit'), { code: 'gpu-window' });
            const api = await (ready ??= initialize());
            const { device } = api;
            device.pushErrorScope('validation');
            device.pushErrorScope('out-of-memory');
            try {
                const { buffers, group, outputBytes } = resources(api, size, rows, columns, !!capture);
                const spectrum = new Float32Array(size + 2);
                // Normalise in Float64 before conversion so large/small scientific units
                // share the same GPU precision. DC is rejected by the Morlet filter.
                let peak = 0;
                for (let i = 1; i <= size/2; i++) peak = Math.max(peak, Math.abs(signalRe[i]), Math.abs(signalIm[i]));
                if (!Number.isFinite(peak) || (peak > 0 && peak / size === 0))
                    throw Object.assign(Error('Unsupported input dynamic range'), { code: 'gpu-window' });
                const norm = peak || 1;
                for (let i = 1; i <= size/2; i++) {
                    spectrum[2*i] = signalRe[i]/norm; spectrum[2*i+1] = signalIm[i]/norm;
                }
                const ratios = Float32Array.from(frequencies, hz => rate / (size * hz));
                const start = performance.now();
                device.queue.writeBuffer(buffers[0], 0, Uint32Array.of(size, Math.log2(size/256), columns, run.offset+visibleStart));
                device.queue.writeBuffer(buffers[1], 0, spectrum);
                device.queue.writeBuffer(buffers[3], 0, ratios);
                if (profile) await device.queue.onSubmittedWorkDone();
                const uploaded = performance.now();
                // Canvas and compute share a device. Each published window owns its polar buffer.
                const resident = capture && device.createBuffer({ size: outputBytes, usage: GPUBufferUsage.STORAGE });
                const inverseGroup = resident ? device.createBindGroup({ layout: api.layout,
                    entries: [...buffers.slice(0, 5), resident].map((buffer, binding) => ({ binding, resource: { buffer } }))
                }) : group;
                const encoder = device.createCommandEncoder();
                let timer;
                if (!capture && profile && device.features.has('timestamp-query')) {
                    timer = api.timer ??= {
                        queries: device.createQuerySet({ type: 'timestamp', count: 2 }),
                        buffer: device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
                    };
                }
                let first = api.first, second = api.second;
                if (capture && viewOptions.phaseSummary && viewOptions.previousPhasePeak > 0) {
                    if (api.phaseSize !== size) {
                        api.phaseSize = size;
                        api.phasePipelines = Promise.all(['first','second'].map(entryPoint => device.createComputePipelineAsync({
                            layout:api.pipelineLayout, compute:{module:api.shader,entryPoint,constants:entryPoint === 'second'
                                ? {fixedSize:size,finalLanes:size/512} : {fixedSize:size}} }))).catch(() => null);
                    }
                    const specialized = await api.phasePipelines;
                    if (specialized) [first, second] = specialized;
                }
                for (const [pipeline, groups] of [[first, size/256], [second, 256]]) {
                    const descriptor = timer ? { timestampWrites: { querySet: timer.queries,
                        ...(pipeline === api.first ? { beginningOfPassWriteIndex: 0 } : { endOfPassWriteIndex: 1 })
                    } } : {};
                    const pass = encoder.beginComputePass(descriptor);
                    pass.setPipeline(pipeline); pass.setBindGroup(0, inverseGroup);
                    pass.dispatchWorkgroups(groups, rows); pass.end();
                }
                if (timer) encoder.resolveQuerySet(timer.queries, 0, 2, timer.buffer, 0);
                device.queue.submit([encoder.finish()]);
                if (profile) await device.queue.onSubmittedWorkDone();
                const computed = performance.now();
                if (resident) {
                    try {
                        output.resident = await capture(device, resident, input, norm / size, profile,
                            viewOptions.needMagnitudes, viewOptions.phaseSummary, viewOptions.previousPhasePeak);
                    } catch (error) {
                        resident.destroy();
                        throw error;
                    }
                    output.gpuRows = rows;
                    return output;
                }
                const copy = device.createCommandEncoder();
                copy.copyBufferToBuffer(buffers[5], 0, buffers[6], 0, outputBytes);
                if (timer) copy.copyBufferToBuffer(timer.buffer, 0, buffers[6], outputBytes, 16);
                device.queue.submit([copy.finish()]);
                await buffers[6].mapAsync(GPUMapMode.READ);
                const mapped = performance.now();
                let kernelMs;
                try {
                    const memory = buffers[6].getMappedRange();
                    const polar = new Float32Array(memory, 0, rows * columns * 2);
                    if (timer) {
                        const ticks = new BigUint64Array(memory, outputBytes, 2);
                        if (ticks[1] >= ticks[0]) kernelMs = Number(ticks[1] - ticks[0]) / 1e6;
                    }
                    for (let row=0; row<rows; row++) {
                        const radius = radii[row], from = Math.max(0, radius-run.left-visibleStart);
                        const until = Math.min(columns, run.end+run.right-radius-visibleStart);
                        const interior = radius-visibleStart, lastInterior = run.end-1-radius-visibleStart;
                        let low = Infinity, high = -Infinity;
                        for (let col=from; col<until; col++) {
                            const i=row*columns+col, mag=polar[2*i]*(norm/size);
                            if (!Number.isFinite(mag)) continue;
                            output.magnitude[i]=mag;
                            if (mag>0) output.phase[i]=polar[2*i+1];
                            output.reference[i]=Number(col<interior || col>lastInterior);
                            low=Math.min(low,mag); high=Math.max(high,mag);
                            if (output.blockWidth) {
                                const block=row*Math.ceil(columns/output.blockWidth)+Math.floor(col/output.blockWidth);
                                output.blockMin[block]=Math.min(output.blockMin[block],mag);
                                output.blockMax[block]=Math.max(output.blockMax[block],mag);
                            }
                        }
                        output.minMagnitude=Math.min(output.minMagnitude,low); output.peak=Math.max(output.peak,high);
                    }
                } finally { buffers[6].unmap(); }
                output.gpuRows = rows;
                output.gpuReadBytes = outputBytes;
                if (profile) output.gpuTimings = { ...(kernelMs !== undefined && { gpuKernel: kernelMs }),
                    gpuPrepare: start-started, gpuUpload: uploaded-start,
                    gpuCompute: computed-uploaded, gpuReadback: mapped-computed, gpuUnpack: performance.now()-mapped };
                return output;
            } finally {
                const errors = await Promise.all([device.popErrorScope(), device.popErrorScope()]);
                if (errors.some(Boolean)) throw Error(errors.find(Boolean).message);
            }
        };
        compute.dispose = () => { ready?.then(api => api.device.destroy(), () => {}); };
        return compute;
    }

    function rowCount(pool, task, grid, lanes) {
        if (!globalThis.navigator?.gpu || pool.gpuUnavailable || lanes < 2 || task.basis !== 'morlet' || task.cuts?.length ||
            grid.hop !== 1 || grid.columns !== task.visibleLength || task.first !== 0 || task.last !== task.visibleLength-1 ||
            grid.rows * grid.columns < 524288 || task.values.length > 16000) return 0;
        // With a full phase view the GPU also classifies the weak cells. Leave
        // some of its inverse-transform work to the already concurrent CPU lanes.
        const share = task.residentColors && task.phaseSummary && task.previousPhasePeak > 0 && lanes >= 4 ? 5/12 : .5;
        return Math.min(Math.floor(grid.rows * share), Math.floor(1600000 / grid.columns));
    }

    const api = { rowCount, createBackend };
    (root.SerialPlotter ??= {}).WaveletGpu = api;
    if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
