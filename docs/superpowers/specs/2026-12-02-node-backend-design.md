# JavaScript 后端迁移设计

## 目标

让 Node.js 独立提供当前 V3 本地后端。保留现有的通讯方式、设备选项、采集历史、解析与分析功能、图表与导出，以及用户现在的登录和通讯配置操作。

## 实现选择

- **复用 V3 接口和已有 JavaScript 模块。** Node.js 接管本机 HTTP、WebSocket、会话、设备和采集历史。网络连接沿用项目现有的 Node.js 收发逻辑。Worker 复用项目现有的解析、同步表和信号算法。Windows 音频与 NVIDIA CUDA 通过独立 Worker 中的原生接口调用。建议采用此方案。
- **在旧 Bridge 上重做当前交互所需的协议。** 可以复用收发层，但会同时改变会话和历史传输的客户端实现。旧 Bridge 的会话与消息格式和 V3 各自有公共调用方。迁移会保留两个入口的各自协议。
- **改用桌面宿主访问系统资源。** 可以接管音频和图形计算，需要另行打包和启动程序。当前用户可以用 Chrome 打开 HTML 或本机网页，因此桌面宿主超出了这次的操作范围。

原生接口优先评估带预编译包的 Node.js FFI，以 `serialport` 和操作系统接口为主。用户已确认可使用不依赖 Python 的原生绑定。首批目标平台为 Windows x64 和 Linux x64，Windows x64 另外支持 WASAPI。启动脚本优先复用兼容的本机 Node.js 和 npm，缺少时准备项目本地运行时。CPU 档安装 Node 依赖即可，CUDA 档需要兼容的 NVIDIA 驱动，所需计算运行库由脚本检测和准备。开发机已有 Node.js 和 CUDA 12.3，使用哪个 CUDA 版本以锁定运行库和实际验证为准。 [Koffi 平台与预编译包](https://koffi.dev/) · [WASAPI 回环录制](https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording) · [CUDA cuFFT](https://docs.nvidia.com/cuda/cufft/)

## 前端与接口兼容

- 保留标题同行的「登录」「退出」「已绑定后端」「Web 试用版」、访问码窗口、通讯配置、数据源顺序和选择、暂停、导出、进度、拖动缩放。运行时提示如实使用「本地后端」或「Node.js 后端」。配置版本、控件 ID 和连接参数字段继续兼容已保存文件，包含历史字段 `pythonSerialPath` 和既有模式值。
- 兼容 `/api/v3/health`、`/api/v3/session`、`/api/v3/analysis` 和 `/api/v3/release`。沿用命令、二进制消息、类型化数组、能力协商、数据代次与游标合同。局部更新后也要验证连续数据批次和导出格式。
- 多开使用各实例独立端口和访问码。保留资源冲突提示、活动会话独占、旧标签页刷新恢复、掉线后重新接入、保留期内的回补和显式切回 Web 试用版。一个实例的退出或关闭只释放本实例的数据源。
- 无绑定时，继续用 Web Serial 与麦克风。TCP、UDP 和不支持的系统音频输出仍为不可用。已绑定时遵循现有后端能力声明及掉线处理。

## 实施顺序

1. **服务入口与传输。** 实现 Node.js 的 V3 会话、鉴权、数据源启动与释放，在同一接口接入串口、TCP 客户端、TCP 服务端和 UDP。静态文件以及本机监听规则沿用当前边界。以旧后端的回放测试验证会话切换、串口绑定和网络收发。
2. **采集与回补。** 用受预算限制的按来源记录缓冲保留原始 RX/TX 和 Float32 PCM，保留字节、样点、帧、原始记录的各自游标。迁移数组校验与分帧、Raw_Data 历史重建和自定义协议投影，复用现有 JavaScript 内核。验收覆盖保留区前沿淘汰、断接、清理、背景采集、重解析和持续数据交付。
3. **计算。** 使用 `worker_threads` 池处理分析任务。Worker 容量为可用逻辑处理器数减 2，最少为 1，并按任务需求创建。协议、对齐和状态化公式按来源或会话保持顺序。复用现有 FFT、Welch、轨迹、直方图、系统响应、STFT 和小波实现。保留频带裁剪、增量谱列、相位参考、断点、边缘参考掩码、搜索和历史 CSV 等功能。逐项核对 Python 基准输出及已保存设置。 [Node.js Worker threads](https://nodejs.org/api/worker_threads.html)
4. **设备音频与 CUDA。** WASAPI Worker 保留输入与回录的端点 ID、协商采样率、声道、设备位置、时间戳、静音和断点处理。CUDA Worker 保留受支持分析的 GPU 执行与 CPU 回退，并核对实际执行引擎。硬件跨进程占用策略及错误行为对照当前后端。 [WASAPI 采集批次时间与标记](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiocaptureclient-getbuffer)
5. **切换启动与验收。** Windows 和 Linux 继续以原 `start-v3` 脚本启动并打开网页，保留端口、静默启动和 CPU/CUDA 参数。首次启动安装锁定的 Node 依赖。CUDA 档优先使用兼容的本地库，也可以按平台下载 NVIDIA 官方发布的所需运行库并校验摘要，沿用现有 CPU 回退提示。迁移完成前使用独立端口验证 Node.js 实例，最终默认入口在无需 Python 的环境中运行。Python 仅用于迁移期间的对照测试。 [NVIDIA 运行库发布清单说明](https://docs.nvidia.com/cuda/archive/12.6.2/cuda-installation-guide-linux/index.html)

## 验收

- 输入输出使用相同的原有帧格式和配置文件，覆盖真实 COM3、COM518、48 kHz 麦克风、Windows 系统音频输出、TCP 客户端与服务端、UDP，验证保存配置、收发、回补及冲突。系统音频权限或端点实际状态在实机验收中记录。
- 用同一份双串口和 48 kHz 音频的实采录制，采用已导出配置的 18 控件、5 秒呈现窗口。对照 STFT 幅值、相位与缺列，小波历史区间、边缘参考、断点和导出，测有效上屏更新、窗尾与窗中心 P95。对照报告区分执行引擎和通信开销。沿用此前 V3 的验收决定，以功能兼容作为入口切换条件，记录性能变化和可复现的退化。
- 覆盖同一浏览器刷新续接、第二标签页抢占限制、两个后端实例独占同一资源、退出一次、后端掉线与 Web 试用版，以及启动和退出时的资源释放。
- 重新运行现有 Node 全量套件和后端协议回归。设备接入与实际 GPU 能力通过后切换启动入口。
