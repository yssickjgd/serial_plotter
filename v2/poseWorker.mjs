import '../poseMath.js';
import '../poseModelData.js';
import '../poseRenderer.js';

const { PoseRenderer } = globalThis.SerialPlotter;
let surface;
self.onmessage = ({ data }) => {
    const { pixelWidth, pixelHeight, width, height, density, settings, pose, stale } = data;
    surface ??= new OffscreenCanvas(pixelWidth, pixelHeight);
    if (surface.width !== pixelWidth || surface.height !== pixelHeight) {
        surface.width = pixelWidth;
        surface.height = pixelHeight;
    }
    const ctx = surface.getContext('2d');
    ctx.setTransform(density, 0, 0, density, 0, 0);
    ctx.globalAlpha = stale ? 0.35 : 1;
    PoseRenderer.draw(ctx, PoseRenderer.buildScene(settings, pose), settings.camera, width, height);
    const bitmap = surface.transferToImageBitmap();
    self.postMessage(bitmap, [bitmap]);
};
