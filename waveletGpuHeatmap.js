/** WebGPU display for the dense Morlet transform. The upper rows stay on the inverse FFT device. */
(function (root) {
    const instances = new WeakMap();
    function summaryKernel(outputType, scan, extraBindings = '') {
        return `
@group(0) @binding(0) var<storage,read> polar: array<vec2f>;
@group(0) @binding(1) var<storage,read> bounds: array<vec2u>;
@group(0) @binding(2) var<storage,read_write> extremes: array<vec2f>;
@group(0) @binding(3) var<uniform> params: vec4u;
@group(0) @binding(4) var<storage,read_write> samples: array<${outputType}>;
${extraBindings}
var<workgroup> lows: array<f32,128>;
var<workgroup> highs: array<f32,128>;
@compute @workgroup_size(128)
fn summarize(@builtin(local_invocation_index) lane:u32, @builtin(workgroup_id) group:vec3u) {
    let row = group.x;
    let limits = bounds[row];
    var low = 3.4e38;
    var high = 0.0;
    ${scan}
    lows[lane] = low; highs[lane] = high;
    for(var step = 64u; step > 0u; step /= 2u) {
        workgroupBarrier();
        if (lane < step) {
            lows[lane] = min(lows[lane], lows[lane+step]);
            highs[lane] = max(highs[lane], highs[lane+step]);
        }
    }
    if (lane == 0u) { extremes[row] = vec2f(lows[0], highs[0]); }
}`;
    }
    const summaryShader = summaryKernel('f32', `
    for (var col = limits.x + lane; col < limits.y; col += 128u) {
        let value = polar[row * params.x + col].x;
        if (params.z != 0u) { samples[row * params.x + col] = value; }
        low = min(low, value); high = max(high, value);
    }`);
    // GPU angles are Float32. Round each mathematical hue boundary upward to
    // the first representable angle in the next bin, as the Float64 legend does.
    const hueBoundaries = Array.from({ length:64 }, (_, i) => {
        const boundary = (i - 31.5) * (2 * Math.PI / 64);
        const rounded = Float32Array.of(boundary);
        if (rounded[0] < boundary) new Uint32Array(rounded.buffer)[0] += boundary < 0 ? -1 : 1;
        return rounded[0];
    });
    const displayShader = `
const hueBounds = array<f32,64>(${hueBoundaries.join(',')});
struct Params { columns:u32, split:u32, width:u32, phase:u32, factor:f32, low:f32, high:f32, floorMag:f32 }
@group(0) @binding(0) var<storage,read> cpu:array<f32>;
@group(0) @binding(1) var<storage,read> polar:array<vec2f>;
@group(0) @binding(2) var<storage,read> bounds:array<vec2u>;
@group(0) @binding(3) var<storage,read> axes:array<i32>;
@group(0) @binding(4) var<storage,read> palette:array<u32>;
@group(0) @binding(5) var<uniform> p:Params;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
    let xy = vec2f(f32((i<<1u)&2u),f32(i&2u));
    return vec4f(2.0*xy-1.0,0,1);
}
@fragment fn shade(@builtin(position) pos:vec4f)->@location(0) vec4f {
    let col = axes[u32(pos.x)]; let row = axes[p.width+u32(pos.y)];
    if (col < 0 || row < 0) { return vec4f(0); }
    var mag:f32; var hue=0u;
    let column = u32(col);
    if (u32(row) < p.split) {
        let offset = (u32(row)*p.width+u32(pos.x))*(1u+p.phase);
        mag = cpu[offset];
        if(p.phase!=0u) { hue = u32(cpu[offset+1u]); }
    } else {
        let r = u32(row)-p.split;
        if(column < bounds[r].x || column >= bounds[r].y) {return vec4f(0);}
        let value=polar[r*p.columns+column];
        mag=value.x*p.factor;
        if(p.phase!=0u) {
            var bin = clamp(i32(floor(value.y*10.18591636+0.5))+32,0,64);
            if(bin>0 && value.y<hueBounds[bin-1]) { bin--; }
            else if(bin<64 && value.y>=hueBounds[bin]) { bin++; }
            hue=u32(bin+32)%64u;
        }
    }
    if (!(mag>=0.0) || (p.phase!=0u && (mag<p.floorMag || mag==0.0))) {return vec4f(0);}
    var ratio=select(0.0,1.0,mag>0.0);
    if (p.high>p.low) {ratio=clamp((mag-p.low)/(p.high-p.low),0.0,1.0);}
    var index=u32(floor(63.0*ratio+0.5));
    if(p.phase!=0u) {
        index=64u*min(7u,u32(8.0*pow(ratio,0.25)))+hue;
    }
    return unpack4x8unorm(palette[index]);
}`;
    function upload(device, data, usage) {
        const buffer = device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(buffer, 0, data);
        return buffer;
    }
    async function initialize(device) {
        const format = navigator.gpu.getPreferredCanvasFormat();
        const module = device.createShaderModule({ code: displayShader });
        const [summary, display] = await Promise.all([
            device.createComputePipelineAsync({ layout: 'auto', compute: {
                module: device.createShaderModule({ code: summaryShader }), entryPoint: 'summarize' } }),
            device.createRenderPipelineAsync({ layout: 'auto', vertex: { module, entryPoint: 'vertex' },
                fragment: { module, entryPoint: 'shade', targets: [{ format }] }, primitive: { topology: 'triangle-list' } })
        ]);
        const live = [];
        device.lost.then(() => { for (const entry of live.splice(0)) entry.release(); });
        return { summary, display, format, canvases: new WeakMap(), live };
    }
    function binding(device, pipeline, buffers) {
        return device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
            entries: buffers.map((buffer, i) => ({ binding:i, resource:{ buffer } })) });
    }
    // Only the band around the previous threshold can need individual values.
    // Both bounds and the final comparison are in the GPU coefficients' native units.
    const phaseCandidateLimit = 1024;
    const earlyPhaseShader = `
struct Candidates { count:atomic<u32>, minStrong:atomic<u32>, cells:array<vec2u> }
@group(0) @binding(0) var<storage,read> polar:array<vec2f>;
@group(0) @binding(1) var<storage,read> bounds:array<vec2u>;
@group(0) @binding(2) var<storage,read_write> mask:array<u32>;
@group(0) @binding(3) var<uniform> params:vec4u;
@group(0) @binding(4) var<storage,read_write> candidates:Candidates;
@compute @workgroup_size(64)
fn classify(@builtin(global_invocation_id) id:vec3u) {
    let row=id.y; let words=(params.x+31u)/32u;
    if (id.x >= words) { return; }
    let first=id.x*32u; let limits=bounds[row];
    var bits=0u; var smallest=0x7f800000u;
    for (var col=max(first,limits.x); col<min(first+32u,limits.y); col++) {
        let index=row*params.x+col;
        let mag=bitcast<u32>(polar[index].x);
        if (mag==0u || mag<params.y) { continue; }
        if (mag>=params.z) {
            bits |= 1u << (col-first);
            smallest=min(smallest,mag);
        } else {
            let slot=atomicAdd(&candidates.count,1u);
            if (slot<params.w) { candidates.cells[slot]=vec2u(index,mag); }
        }
    }
    mask[row*words+id.x]=bits;
    if (smallest!=0x7f800000u) { atomicMin(&candidates.minStrong,smallest); }
}`;
    function phaseCutoff(threshold, factor) {
        const value = Float32Array.of(threshold/factor), bits = new Uint32Array(value.buffer);
        if (value[0]*factor < threshold) bits[0]++;
        return bits[0];
    }
    async function readEarlyPhase(api, device, polar, bounds, rawRanges, rows, columns, lower, upper, profile) {
        const pipeline = await (api.earlyPhase ??= device.createComputePipelineAsync({ layout:'auto',
            compute:{module:device.createShaderModule({code:earlyPhaseShader}),entryPoint:'classify'} }));
        const words = Math.ceil(columns/32), maskBytes = rows*words*4, rangeBytes = rows*8;
        const candidateBytes = 8 + phaseCandidateLimit*8;
        const params = upload(device, Uint32Array.of(columns, lower, upper, phaseCandidateLimit), GPUBufferUsage.UNIFORM);
        const mask = device.createBuffer({size:maskBytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
        const candidates = device.createBuffer({size:candidateBytes,
            usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
        const bytes = rangeBytes + maskBytes + candidateBytes;
        const staging = device.createBuffer({size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
        try {
            device.queue.writeBuffer(candidates,0,Uint32Array.of(0,0x7f800000));
            const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0,binding(device,pipeline,[polar,bounds,mask,params,candidates]));
            pass.dispatchWorkgroups(Math.ceil(words/64),rows); pass.end();
            if (profile) { device.queue.submit([encoder.finish()]); await device.queue.onSubmittedWorkDone(); }
            const start = performance.now(), copy = profile ? device.createCommandEncoder() : encoder;
            copy.copyBufferToBuffer(rawRanges,0,staging,0,rangeBytes);
            copy.copyBufferToBuffer(mask,0,staging,rangeBytes,maskBytes);
            copy.copyBufferToBuffer(candidates,0,staging,rangeBytes+maskBytes,candidateBytes);
            device.queue.submit([copy.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            const readMs = performance.now()-start;
            const data = staging.getMappedRange().slice(0), offset = rangeBytes+maskBytes;
            return { lower, upper, bytes, readMs, ranges:new Float32Array(data,0,rows*2),
                mask:new Uint32Array(data,rangeBytes,rows*words), integers:new Uint32Array(data,offset),
                values:new Float32Array(data,offset) };
        } finally { params.destroy(); mask.destroy(); candidates.destroy(); staging.destroy(); }
    }
    function publishPhase(result, split, threshold, bits, min) {
        const { columns } = result, words = Math.ceil(columns/32), magnitudes = result.resident.cpuMagnitude;
        for (let i = 0; i < split*columns; i++) {
            const value = magnitudes[i];
            if (value > 0 && value >= threshold && value < min) min = value;
        }
        result.resident.phaseScale = { min:Number.isFinite(min) ? min : 0, max:result.peak };
        result.resident.phaseVisible = index => {
            const row = Math.floor(index/columns);
            if (row < split) return magnitudes[index] > 0 && magnitudes[index] >= threshold;
            const column = index % columns;
            return !!(bits[(row-split)*words+(column>>>5)] & (1 << (column%32)));
        };
    }
    function finishEarlyPhase(packet, result, split, factor) {
        const { ranges, integers, values, mask } = packet;
        const count = integers[0];
        if (count > phaseCandidateLimit) return false;
        let peak = result.peak, low = result.minMagnitude;
        for (let i=0; i<ranges.length; i+=2) if (ranges[i] <= ranges[i+1]) {
            low = Math.min(low,ranges[i]*factor);
            peak = Math.max(peak,ranges[i+1]*factor);
        }
        const threshold = peak*1e-4, cut = phaseCutoff(threshold,factor);
        if (cut < packet.lower || cut > packet.upper) return false;
        const columns = result.columns, words = Math.ceil(columns/32);
        let min = values[1]*factor;
        for (let i=2; i<2+count*2; i+=2) if (integers[i+1]>=cut) {
            const index = integers[i], col = index%columns;
            mask[Math.floor(index/columns)*words+(col>>>5)] |= 1 << (col%32);
            min = Math.min(min,values[i+1]*factor);
        }
        result.peak = peak; result.minMagnitude = low;
        result.resident.pendingRange = false;
        publishPhase(result, split, threshold, mask, min);
        return true;
    }
    // A phase view needs the weakest visible amplitude and one visibility bit
    // per cell for hatching. These depend on the peak of both CPU and GPU rows.
    async function phaseSummary(api, device, polar, bounds, rawRanges, result, split, factor, profile) {
        const shader = summaryKernel('u32', `
    if (lane == 0u) {
        gpuPeak = 0.0;
        for (var r = 0u; r < arrayLength(&rawRanges); r++) { gpuPeak = max(gpuPeak,rawRanges[r].y); }
    }
    workgroupBarrier();
    let words = (params.x + 31u) / 32u;
    for (var word = lane; word < words; word += 128u) {
        let start = word * 32u;
        var bits = 0u;
        for (var col = max(start,limits.x); col < min(start + 32u,limits.y); col++) {
            let value = polar[row * params.x + col].x;
            if (value > 0.0 && value >= bitcast<f32>(params.y) && fma(value,10000.0,-gpuPeak) >= 0.0) {
                bits |= 1u << (col - start);
                low = min(low,value); high = max(high,value);
            }
        }
        samples[row*words+word] = bits;
    }`, `@group(0) @binding(5) var<storage,read> rawRanges:array<vec2f>;
var<workgroup> gpuPeak:f32;`);
        const pipeline = await (api.phaseSummary ??= device.createComputePipelineAsync({ layout:'auto',
            compute:{module:device.createShaderModule({code:shader}),entryPoint:'summarize'} }));
        const columns = result.columns, rows = result.fullRows - split, words = Math.ceil(columns/32);
        const bytes = rows*8, maskBytes = rows*words*4;
        const cpuThreshold = result.peak * 1e-4;
        const params = upload(device,Uint32Array.of(columns,phaseCutoff(cpuThreshold,factor),0,0),GPUBufferUsage.UNIFORM);
        const summary = device.createBuffer({size:bytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
        const mask = device.createBuffer({size:maskBytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
        const staging = device.createBuffer({size:2*bytes+maskBytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
        try {
            const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0,binding(device,pipeline,[polar,bounds,summary,params,mask,rawRanges]));
            pass.dispatchWorkgroups(rows); pass.end();
            if (profile) { device.queue.submit([encoder.finish()]); await device.queue.onSubmittedWorkDone(); }
            const start = performance.now();
            const copy = profile ? device.createCommandEncoder() : encoder;
            copy.copyBufferToBuffer(summary,0,staging,0,bytes);
            copy.copyBufferToBuffer(rawRanges,0,staging,bytes,bytes);
            copy.copyBufferToBuffer(mask,0,staging,2*bytes,maskBytes);
            device.queue.submit([copy.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            if (profile) result.gpuTimings.gpuReadback += performance.now()-start;
            const memory = staging.getMappedRange(), pairs = new Float32Array(memory,0,rows*2);
            const raw = new Float32Array(memory,bytes,rows*2);
            for (let r=0; r<rows; r++) if (raw[2*r] <= raw[2*r+1]) {
                result.minMagnitude = Math.min(result.minMagnitude,raw[2*r]*factor);
                result.peak = Math.max(result.peak,raw[2*r+1]*factor);
            }
            result.resident.pendingRange = false;
            const threshold = result.peak * 1e-4;
            const magnitudes = result.resident.cpuMagnitude;
            let min = Infinity, max = 0;
            for (let i = 0; i < split*columns; i++) {
                const value = magnitudes[i];
                if (value > 0 && value >= threshold) { min = Math.min(min,value); max = Math.max(max,value); }
            }
            for (let r = 0; r < rows; r++) if (pairs[2*r] <= pairs[2*r+1]) {
                min = Math.min(min,pairs[2*r]*factor); max = Math.max(max,pairs[2*r+1]*factor);
            }
            const bits = new Uint32Array(memory,2*bytes).slice();
            staging.unmap();
            result.gpuReadBytes = (result.gpuReadBytes || 0) + maskBytes+2*bytes;
            result.resident.phaseScale = { min:Number.isFinite(min) ? min : 0, max };
            result.resident.phaseVisible = index => {
                const row = Math.floor(index/columns);
                if (row < split) return magnitudes[index] > 0 && magnitudes[index] >= threshold;
                const column = index % columns;
                return !!(bits[(row-split)*words+(column>>>5)] & (1 << (column%32)));
            };
        } finally { params.destroy(); summary.destroy(); mask.destroy(); staging.destroy(); }
    }
    async function capture(device, polar, input, factor, profile, needMagnitudes, phaseRequested, previousPeak) {
        let promise = instances.get(device);
        if (!promise) instances.set(device, promise = initialize(device));
        const api = await promise;
        const { output, run, radii, visibleStart } = input;
        const { columns } = output, rows = radii.length;
        const limits = new Uint32Array(rows * 2);
        for (let r = 0; r < rows; r++) {
            const radius = radii[r];
            const from = Math.min(columns, Math.max(0, radius-run.left-visibleStart));
            const until = Math.max(from, Math.min(columns, run.end+run.right-radius-visibleStart));
            limits.set([from, until], r*2);
            const start = r * columns;
            output.reference.fill(1, start+from, start+Math.min(until, Math.max(from,radius-visibleStart)));
            output.reference.fill(1, start+Math.max(from, Math.min(until,run.end-radius-visibleStart)), start+until);
        }
        const bounds = upload(device, limits, GPUBufferUsage.STORAGE);
        let cpuBuffer, early;
        const handle = {
            active: true, factor, polar, bounds,
            async preparePhase(result) {
                const start = performance.now();
                const packet = early && await early;
                early = null;
                if (packet) {
                    result.gpuReadBytes = (result.gpuReadBytes || 0) + packet.bytes;
                    if (profile) result.gpuTimings.gpuReadback += packet.readMs;
                    this.phaseEarlyHit = finishEarlyPhase(packet,result,output.rowStart,factor);
                }
                if (!this.phaseEarlyHit) await phaseSummary(api,device,polar,bounds,summary,result,output.rowStart,factor,profile);
                this.phaseWaitMs = performance.now()-start;
            },
            release() {
                if (!this.active) return;
                this.active = false;
                polar.destroy(); bounds.destroy(); summary.destroy(); cpuBuffer?.destroy();
            },
            paint(canvas, grid, colors, scale, result, phase, onLoss) {
                if (!this.active) return false;
                const base = result.peak || 1;
                const multiplier = Math.fround(factor / base);
                if (!Number.isFinite(multiplier) || !multiplier) return false;
                const split = output.rowStart;
                const stride = phase ? 2 : 1;
                if (grid.width > device.limits.maxTextureDimension2D || grid.height > device.limits.maxTextureDimension2D ||
                    Math.min(split,grid.height) * grid.width * stride * 4 > device.limits.maxStorageBufferBindingSize) return false;
                const ctx = canvas.getContext?.('webgpu');
                if (!ctx) return false;
                if (canvas.width !== grid.width) canvas.width = grid.width;
                if (canvas.height !== grid.height) canvas.height = grid.height;
                if (api.canvases.get(canvas) !== ctx) {
                    ctx.configure({ device, format: api.format, alphaMode: 'premultiplied' });
                    api.canvases.set(canvas, ctx);
                    if (onLoss && typeof WeakRef === 'function') {
                        const callback = new WeakRef(onLoss);
                        device.lost.then(() => callback.deref()?.());
                    }
                }
                if (!cpuBuffer || this.phaseBuffer !== phase || this.grid !== grid) {
                    cpuBuffer?.destroy();
                    const sourceRows = [];
                    const rowMap = new Int32Array(split).fill(-1);
                    this.screenRows = grid.rows.map(row => {
                        if (row < 0 || row >= split) return row;
                        if (rowMap[row] < 0) {
                            rowMap[row] = sourceRows.length;
                            sourceRows.push(row);
                        }
                        return rowMap[row];
                    });
                    const values = new Float32Array(Math.max(1,sourceRows.length * grid.width * stride));
                    let dest = 0;
                    // Only screen columns are consumed by the fragment shader. Keep
                    // the unthinned arrays for hover and numerical export.
                    for (const row of sourceRows) {
                        const offset = row * columns;
                        for (let x = 0; x < grid.width; x++) {
                            const column = grid.columns[x];
                            const magnitude = column >= 0 ? this.cpuMagnitude[offset+column] : NaN;
                            values[dest++] = Number.isFinite(magnitude) ? magnitude / base : -1;
                            if (phase) values[dest++] = Math.round((this.cpuPhase[offset+column]/(2*Math.PI)+1)*64)%64;
                        }
                    }
                    cpuBuffer = upload(device, values, GPUBufferUsage.STORAGE);
                    this.phaseBuffer = phase;
                    this.grid = grid;
                }
                const axes = new Int32Array(grid.width+grid.height);
                axes.set(grid.columns); axes.set(this.screenRows,grid.width);
                const params = new Uint32Array(8);
                params.set([columns,output.rowStart,grid.width,Number(phase)]);
                new Float32Array(params.buffer).set([multiplier,scale.min/base,scale.max/base,1e-4],4);
                const temporary = [upload(device,axes,GPUBufferUsage.STORAGE), upload(device,colors,GPUBufferUsage.STORAGE),
                    upload(device,params,GPUBufferUsage.UNIFORM)];
                try {
                    const encoder = device.createCommandEncoder();
                    const timing = profile && this.onPaintTiming && device.features.has('timestamp-query')
                        ? device.createQuerySet({ type:'timestamp', count:2 }) : null;
                    const pass = encoder.beginRenderPass({ ...(timing && { timestampWrites:{ querySet:timing,
                        beginningOfPassWriteIndex:0, endOfPassWriteIndex:1 } }), colorAttachments:[{ view:ctx.getCurrentTexture().createView(),
                        loadOp:'clear', clearValue:{r:0,g:0,b:0,a:0}, storeOp:'store' }] });
                    pass.setPipeline(api.display);
                    pass.setBindGroup(0,binding(device,api.display,[cpuBuffer,polar,bounds,...temporary]));
                    pass.draw(3); pass.end();
                    if (timing) {
                        const resolved = device.createBuffer({size:16, usage:GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC});
                        const read = device.createBuffer({size:16, usage:GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
                        encoder.resolveQuerySet(timing,0,2,resolved,0);
                        encoder.copyBufferToBuffer(resolved,0,read,0,16);
                        device.queue.submit([encoder.finish()]);
                        read.mapAsync(GPUMapMode.READ).then(() => {
                            const ticks = new BigUint64Array(read.getMappedRange());
                            if (ticks[1] >= ticks[0]) this.onPaintTiming(Number(ticks[1]-ticks[0])/1e6);
                        }).catch(() => {}).finally(() => { read.destroy(); resolved.destroy(); timing.destroy(); });
                    } else device.queue.submit([encoder.finish()]);
                } finally { temporary.forEach(buffer => buffer.destroy()); }
                return true;
            }
        };
        const bytes = rows * 8;
        const amplitudeBytes = needMagnitudes ? rows * columns * 4 : 0;
        const summary = device.createBuffer({ size:bytes, usage:GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const amplitudes = device.createBuffer({ size:amplitudeBytes || 4, usage:GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const staging = device.createBuffer({ size:bytes + amplitudeBytes, usage:GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const params = upload(device,Uint32Array.of(columns,0,Number(!!needMagnitudes),0),GPUBufferUsage.UNIFORM);
        const publish = () => {
            while (api.live.length >= 3) api.live.shift().release();
            api.live.push(handle);
            return handle;
        };
        try {
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(api.summary);
            pass.setBindGroup(0,binding(device,api.summary,[polar,bounds,summary,params,amplitudes]));
            pass.dispatchWorkgroups(rows); pass.end();
            if (phaseRequested && !needMagnitudes) {
                // Raw ranges stay available for the exact pass if the candidate
                // band misses. Start the optional early read before joining CPU rows.
                device.queue.submit([encoder.finish()]);
                handle.pendingRange = true;
                if (previousPeak > 0 && Number.isFinite(previousPeak)) {
                    const threshold = previousPeak * 1e-4;
                    early = readEarlyPhase(api,device,polar,bounds,summary,rows,columns,
                        phaseCutoff(threshold*.98,factor),phaseCutoff(threshold*1.02,factor),profile).catch(() => null);
                }
                if (profile) output.gpuTimings = { gpuReadback:0 };
                return publish();
            }
            if (profile) {
                device.queue.submit([encoder.finish()]);
                await device.queue.onSubmittedWorkDone();
            }
            const readStart = performance.now();
            const copy = profile ? device.createCommandEncoder() : encoder;
            copy.copyBufferToBuffer(summary,0,staging,0,bytes);
            if (amplitudeBytes) copy.copyBufferToBuffer(amplitudes,0,staging,bytes,amplitudeBytes);
            device.queue.submit([copy.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            const elapsed = performance.now()-readStart;
            const memory = staging.getMappedRange();
            const pairs = new Float32Array(memory,0,rows*2);
            if (needMagnitudes) {
                const values = new Float32Array(memory,bytes);
                output.magnitude = new Float64Array(rows*columns).fill(NaN);
                const blocks = output.blockWidth && Math.ceil(columns/output.blockWidth);
                for (let row = 0; row < rows; row++) {
                    for (let col = limits[2*row]; col < limits[2*row+1]; col++) {
                        const index = row*columns+col, value = values[index]*factor;
                        output.magnitude[index] = value;
                        if (blocks) {
                            const block = row*blocks + Math.floor(col/output.blockWidth);
                            output.blockMin[block] = Math.min(output.blockMin[block],value);
                            output.blockMax[block] = Math.max(output.blockMax[block],value);
                        }
                    }
                }
                handle.magnitudesReady = true;
            }
            for (let r = 0; r < rows; r++) {
                if (pairs[2*r] <= pairs[2*r+1])
                    output.minMagnitude = Math.min(output.minMagnitude,pairs[2*r]*factor);
                output.peak = Math.max(output.peak,pairs[2*r+1]*factor);
            }
            staging.unmap();
            output.gpuReadBytes = bytes + amplitudeBytes;
            if (profile) output.gpuTimings = { gpuReadback: elapsed };
            return publish();
        } catch (error) {
            handle.release();
            throw error;
        } finally { amplitudes.destroy(); staging.destroy(); params.destroy(); }
    }
    (root.SerialPlotter ??= {}).WaveletGpuHeatmap = { capture };
    if (typeof module !== 'undefined') module.exports = { finishEarlyPhase, phaseCutoff };
})(globalThis);
