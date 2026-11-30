/** Aircraft mesh and coordinate axes rendered with an orthographic camera. */
(function (root) {
    const M = typeof module !== 'undefined' ? require('./poseMath').PoseMath : root.SerialPlotter.PoseMath;
    const model = typeof module !== 'undefined' ? require('./poseModelData').PoseModelData : root.SerialPlotter.PoseModelData;
    const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
    const scale = (v, factor) => v.map(x => x * factor);
    // Prepare mesh normals once, shared by all pose widgets; transform only when a view draws.
    const normals = model.triangles.map(indices => {
        const [a, b, c] = indices.map(index => model.vertices[index]);
        const u = b.map((value, i) => value - a[i]), v = c.map((value, i) => value - a[i]);
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        return scale(n, 1 / (Math.hypot(...n) || 1));
    });
    function buildScene(settings, pose) {
        const matrix = pose?.valid && pose.matrix?.length === 9 && pose.matrix.every(Number.isFinite) ? pose.matrix : null;
        const faces = [], axes = [];
        if (matrix && settings.cubeVisible) {
            const vertices = model.vertices.map(vertex => M.apply(matrix, vertex));
            model.triangles.forEach((indices, i) => faces.push({ normal: M.apply(matrix, normals[i]),
                vertices: indices.map(index => vertices[index]) }));
        }
        for (const frame of ['odom', 'body']) {
            if (!settings.axes[frame].visible || frame === 'body' && !matrix) continue;
            let basis = M.displayBasis(settings.axes[frame]);
            if (frame === 'body') basis = M.multiply(matrix, basis);
            for (let i = 0; i < 3; i++) {
                const direction = [basis[i], basis[i + 3], basis[i + 6]];
                axes.push({ frame, label: 'XYZ'[i], showLabel: settings.axes[frame].showLabels === true,
                    color: frame === 'odom' ? ['#800000', '#008000', '#008080'][i] : ['#ff0000', '#00ff00', '#00ffff'][i],
                    end: scale(direction, frame === 'odom' ? 2.4 : 2) });
            }
        }
        return { faces, axes };
    }
    function markOccludedSegments(midpoints, segments, faces) {
        if (!faces.length) return;
        const first = midpoints[0].point, last = midpoints.at(-1).point;
        const dimension = Math.abs(last[0] - first[0]) >= Math.abs(last[1] - first[1]) ? 0 : 1;
        const ordered = [...midpoints].sort((a, b) => a.point[dimension] - b.point[dimension]);
        const min = ordered[0].point[dimension], max = ordered.at(-1).point[dimension];
        const other = 1 - dimension;
        const otherValues = midpoints.map(sample => sample.point[other]);
        const otherMin = Math.min(...otherValues), otherMax = Math.max(...otherValues);
        const bound = 2 * dimension, otherBound = 2 * other;
        // Screen-space bounds reduce the triangle tests without changing the sampled axis mask.
        let remaining = ordered.length;
        for (const face of faces) {
            const { bounds, denominator } = face;
            if (bounds[bound] > max || bounds[bound + 1] < min || bounds[otherBound] > otherMax ||
                bounds[otherBound + 1] < otherMin || Math.abs(denominator) < 1e-10) continue;
            let low = 0, high = ordered.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (ordered[mid].point[dimension] < bounds[bound]) low = mid + 1;
                else high = mid;
            }
            const { points: [a, b, c], depths } = face;
            for (let i = low; i < ordered.length; i++) {
                const sample = ordered[i];
                if (sample.point[dimension] > bounds[bound + 1]) break;
                const segment = segments[sample.index];
                if (segment.hidden || sample.point[other] < bounds[otherBound] || sample.point[other] > bounds[otherBound + 1]) continue;
                const [x, y] = sample.point;
                const u = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / denominator;
                const v = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / denominator;
                if (u >= 0 && v >= 0 && u + v <= 1 && u * depths[0] + v * depths[1] + (1 - u - v) * depths[2] > sample.depth + 1e-6) {
                    segment.hidden = true;
                    if (--remaining === 0) return;
                }
            }
        }
    }
    function projectScene(scene, camera, width, height) {
        const { azimuth: a, elevation: e } = M.cameraAngles(camera.direction);
        const direction = M.cameraDirection(a, e);
        const right = [-Math.sin(a), Math.cos(a), 0], up = [-Math.sin(e) * Math.cos(a), -Math.sin(e) * Math.sin(a), Math.cos(e)];
        const factor = Math.max(1, Math.min(width, height)) * 0.18 * camera.scale;
        const point = v => [width / 2 + dot(v, right) * factor, height / 2 - dot(v, up) * factor];
        const vertices = new Map(), faces = [];
        const projectVertex = vertex => {
            let projection = vertices.get(vertex);
            if (!projection) {
                projection = { point: point(vertex), depth: dot(vertex, direction) };
                vertices.set(vertex, projection);
            }
            return projection;
        };
        for (const face of scene.faces) {
            const facing = dot(face.normal, direction);
            if (!(facing > 1e-10)) continue;
            const [u, v, w] = face.vertices.map(projectVertex);
            const a = u.point, b = v.point, c = w.point, intensity = 0.5 + 0.5 * facing;
            faces.push({ ...face, points: [a, b, c], depths: [u.depth, v.depth, w.depth],
                depth: (0 + u.depth + v.depth + w.depth) / 3,
                color: face.color ?? `rgb(${Math.round(195 * intensity)},${Math.round(209 * intensity)},${Math.round(223 * intensity)})`,
                bounds: [Math.min(a[0], b[0], c[0]), Math.max(a[0], b[0], c[0]),
                    Math.min(a[1], b[1], c[1]), Math.max(a[1], b[1], c[1])],
                denominator: (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]) });
        }
        faces.sort((a, b) => a.depth - b.depth);
        const axes = scene.axes.map(axis => {
            const segments = [], midpoints = [];
            let start = point(scale(axis.end, 0));
            for (let i = 0; i < 40; i++) {
                const middle = scale(axis.end, (i + 0.5) / 40);
                const end = point(scale(axis.end, (i + 1) / 40));
                segments.push({ points: [start, end], hidden: false });
                midpoints.push({ index: i, point: point(middle), depth: dot(middle, direction) });
                start = end;
            }
            markOccludedSegments(midpoints, segments, faces);
            return { ...axis, points: [point([0, 0, 0]), point(axis.end)], segments,
                labelPoint: point(scale(axis.end, 1.1)), depth: dot(axis.end, direction) };
        }).sort((a, b) => a.depth - b.depth);
        return { faces, axes };
    }
    function draw(ctx, scene, camera, width, height) {
        ctx.clearRect(0, 0, width, height); ctx.fillStyle = '#101010'; ctx.fillRect(0, 0, width, height);
        const projected = projectScene(scene, camera, width, height);
        for (const face of projected.faces) {
            ctx.beginPath(); face.points.forEach((p, i) => i ? ctx.lineTo(...p) : ctx.moveTo(...p)); ctx.closePath();
            ctx.fillStyle = face.color; ctx.fill();
        }
        ctx.font = '12px Consolas, monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        for (const axis of projected.axes) {
            ctx.strokeStyle = axis.color; ctx.lineWidth = axis.frame === 'body' ? 2.5 : 2;
            let hidden = null;
            for (const segment of axis.segments) {
                if (segment.hidden !== hidden) {
                    if (hidden !== null) ctx.stroke();
                    hidden = segment.hidden;
                    ctx.setLineDash(hidden ? [3, 3] : []);
                    ctx.beginPath(); ctx.moveTo(...segment.points[0]);
                }
                ctx.lineTo(...segment.points[1]);
            }
            if (hidden !== null) ctx.stroke();
            ctx.setLineDash([]);
            if (axis.showLabel) {
                const label = `${axis.frame} ${axis.label}`;
                ctx.strokeStyle = '#e0e0e0'; ctx.lineWidth = 3; ctx.strokeText(label, ...axis.labelPoint);
                ctx.fillStyle = axis.color; ctx.fillText(label, ...axis.labelPoint);
            }
        }
        return projected;
    }
    const PoseRenderer = { buildScene, projectScene, draw };
    root.SerialPlotter ??= {}; root.SerialPlotter.PoseRenderer = PoseRenderer;
    if (typeof module !== 'undefined') module.exports = { PoseRenderer };
})(globalThis);
