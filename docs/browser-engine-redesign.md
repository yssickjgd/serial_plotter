# 浏览器采集与绘图引擎重写方案

现有版本已明确了设备和协议类型、通道映射、对齐语义、图表交互及导出格式。新实现可以直接以这些行为和既有回放为验收依据。建议并行开发一套独立的 V2 内核，先验证一条完整数据路径，再迁移其余功能。

## 内核分工

| 模块 | V2 实现 | 首轮对照 |
|---|---|---|
| 采集与解析 | Web Serial、AudioWorklet 与 Bridge 统一交付二进制块。解析 Worker 按来源维护帧和采样序号 | 两路各 25 通道、1 kHz 回放，48 kHz、多麦克风，以及暂停与切换场景 |
| 存储与对齐 | 按通道保存 TypedArray 数据块，使用绝对样点序号、时间段和缺口标记定位。显示、运算和导出从同一份保留历史取数 | 原始字节、已解析帧、跨来源公式、补点标记及配置迁移 |
| 数学运算 | 用现有双精度算法作参照。Worker 中对照 RustFFT 的 Wasm SIMD 路径、现有 JS 和 GPU 批处理。连续小波按频带分块，复用输入频谱和已经稳定的系数 | 双路同步、FFT、幅度比、相位差、相干度和连续小波的端到端耗时与误差 |
| 绘图 | 优先原生 WebGPU，使用一个共享设备按控件视口绘制。热图接收 GPU 系数缓冲，波形缩小时按像素聚合首末与极值。用 uPlot 作为 Canvas 2D 波形对照 | 七控件总览、全尺寸热图、波形尖峰和缺口、长历史缩放，另测 GPU 不可用时的绘制 |
| 交互和导出 | UI 按屏幕刷新节奏提交视口变化，分析结果按版本单独发布。悬浮可索引原始样点，SVG 和 CSV 从已选定的版本产生 | 清空、拖回最新、后台恢复、切换时基、悬浮插值及导出一致性 |

分块计算可从固定长的输入块起步，使用 overlap-save，并按频带选择支持区间。右边缘尚无真实后点时保留参考标志。用整窗算法核对幅度、相位、断点和参考区。时域显示降采样按像素做，可以采用 M4 的首、末、最小、最大四点思路，另保留缺口和补点信息。

## 技术选择

- **WebGPU + OffscreenCanvas** 是绘图原型的首选。前者适合让计算与热图着色共享缓冲区，后者可以把画布的提交移到 Worker。原生 API 让原型直接测量显存、上传、读回和合成成本。设备不可用时分别比较 WebGL2 和 Canvas 2D 路径。[W3C WebGPU](https://www.w3.org/TR/webgpu/) · [OffscreenCanvas](https://developer.mozilla.org/en-US/docs/Web/API/OffscreenCanvas)
- **RustFFT/Wasm SIMD** 是双精度 FFT 原型的首选库，另用 WebFFT 和现有 JS 做对照。比较包含输入整理、跨语言调用和交付的整段路径，并在高分辨率热图场景测试 CPU 与 GPU 的竞争。[RustFFT](https://github.com/ejmahler/RustFFT) · [WebFFT](https://webfft.com/)
- **uPlot** 用于验证时域波形的绘制上限。也可用 deck.gl 的共享图层和二进制属性方式做复杂视图对照。是否引入由相同数据集上的收益、交互支持与维护成本决定。[uPlot](https://github.com/leeoniya/uPlot) · [deck.gl 性能指南](https://deck.gl/docs/developer-guide/performance)
- **分块卷积与像素聚合** 直接限制每次更新的工作量。稳定小波系数、原始样点和显示聚合分别保存在对应的数据层。[Wefers 的分块实时卷积研究](https://publications.rwth-aachen.de/record/466561) · [M4 论文](https://www.vldb.org/pvldb/vol7/p797-jugel.pdf)
- **运行方式** 同时衡量可独立打开的离线分发与本地服务模式。共享内存需要跨来源隔离，先用可转移的 ArrayBuffer 建立通用性能基准，再比较本地服务提供隔离后的收益。串口权限和麦克风授权沿用浏览器机制，Bridge 的串口和网络来源仍可由用户显式选择。[SharedArrayBuffer](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SharedArrayBuffer) · [Web Serial](https://developer.mozilla.org/en-US/docs/Web/API/Web_Serial_API) · [AudioWorklet](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet)

## 迁移与验收

1. 新工程首先串通 48 kHz 音频、双串口确定性回放、时域波形、FFT、小波和现有配置导入。代码以数据块和版本化输出作为各层接口。
2. 在同一台机器、同一数据、尺寸、分辨率上做交错对照。建议首轮目标为 60 Hz 屏幕上的交互帧间隔 P95 ≤20 ms，48 kHz、5 秒、96×469 小波有效更新 ≥30 次/秒，已绘样点滞后 P95 ≤65 ms。这些是原型验收目标，需实测确认。
3. 端到端通过后，再迁移其它协议、通道运算、同步、字节流、统计图、位姿、回放和导出。切换默认入口前，使用现有配置与样本核对公式、源绑定、断点、边缘标志和导出结果。

## 原工作区绘制迁移清单

1. 在原工作区分开计量热图像素着色、Canvas 提交、SVG 坐标轴和边缘标记。记录主线程耗时、最后格点滞后和有效更新率，用单小波与多控件布局区分开销。Canvas API 的调用耗时与浏览器之后的栅格化、合成时间分开看。
2. 优先减少测得的重复工作，例如复用画布、固定频率轴和像素映射。若数据上传与着色仍占主要开销，在原控件内接入 WebGPU 热图，保留可独立验证的 Canvas 2D 路径。
3. 用相同的色标、视口、输入和更新序列，对照两条绘制路径的像素结果、断点、边缘标记、悬浮和缩放。再核对高 DPI、清空、拖回最新、多个控件共存及设备不可用时的回退。
4. 原工作区波形统计区已改用尺寸观察更新布局，时域、幅频和相频复用画布及滚动条尺寸。七控件对照按轨迹、断点、尖峰和 SVG 导出验收，记录在 [V2 性能报告](../v2/README.md#波形统计区与绘制布局)。

## 当前发布边界

V2 已接回原工作区，支持旧配置并保留本地 HTML 启动。同步表采用分块事件存储，密集同步 FFT、实时 PCM 小波和长窗口 Lissajous 轨迹可在 Worker 中执行。较大的 V2 热图可显式启用共享 WebGPU 绘制，默认及故障回退使用 Canvas 2D。

V2 工作区通过模块 Worker 重建自定义协议历史、准备及搜索字节流，并格式化大批量 Hex 和通道 CSV。实时协议解析、原始字节归档、同步公式和各格式的导出范围沿用工作区中的共用实现。模块加载失败时，先尝试经典 Worker，再使用主线程分片。位姿投影、遮挡与栅格化在支持 OffscreenCanvas 的浏览器中由 Worker 执行。

17 控件实采的波形间隔和小波最后格点滞后见 [17 控件集成性能复测](../v2/README.md#17-控件集成性能复测)。
