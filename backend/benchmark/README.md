# V3 17 控件回放基准

从项目根目录运行。每轮启动独立的 Python 后端和 Chrome 实例，结束后关闭这两个进程。请使用已安装 V3 依赖的 Python。若 Chrome 安装在非默认位置，传入 `--chrome PATH` 或设置 `CHROME_PATH`。

```powershell
node backend/benchmark/replay.mjs --check-fixture
node backend/benchmark/replay.mjs --engine cpu --python tmp/v3-cpu/Scripts/python.exe --output tmp/v3-cpu-replay.json
node backend/benchmark/replay.mjs --engine cuda --python tmp/v3-venv/Scripts/python.exe --output tmp/v3-cuda-replay.json
```

默认预热 14 秒并测量 45 秒。快速验证可用 `--warmup 8 --seconds 4`。正式 A/B 比较应交错顺序、各运行至少三轮，使用相同的预热与测量时长并保留每轮 JSON。`--output` 要求目标文件尚不存在。

可通过 `--config FILE` 导入本轮验收的工作区布局，脚本在内存中排除后加的 `wave-33`，并将窗口改为 5 秒、小波网格改为 96×469。两份输入的采样内容仍由同一个回放 Worker 生成。传入 `--cpu-profile FILE` 可保存 Chrome CPU 调用栈。对比帧率时单独运行不带采样选项的回放。

有可用设备时，可采集一份本地记录并把同一个文件传给两种引擎。脚本会打印字节数和样本帧数，不输出原始内容。录制文件含麦克风音频和原始串口数据，请存到本地忽略目录。

```powershell
tmp/v3-cpu/Scripts/python.exe -m backend.benchmark.record --seconds 60 --output tmp/replay.spr
node backend/benchmark/replay.mjs --engine cpu --python tmp/v3-cpu/Scripts/python.exe --config PATH --recording tmp/replay.spr
node backend/benchmark/replay.mjs --engine cuda --python tmp/v3-venv/Scripts/python.exe --config PATH --recording tmp/replay.spr
```

## 输入与测量

- 脚本包含可检入的 17 控件合成工作区。工作区含波形、FFT、字节与引擎监视、位姿、XY 轨迹和 Morlet 小波图。回放包含两路 25 通道、各 1,000 帧/秒的 JustFloat 字节流，以及双声道 48 kHz PCM。独立 Worker 在放行前预生成每个 1,024 样点块，两种引擎使用同一组公式、边界和释放时钟。
- 同步通道表为 48 kHz、容量 600,000 行。受测小波使用 5 秒原生 PCM、频域去直流和 96×469 网格。内置布局采用镜像延拓，导入布局沿用保存的延拓选项。脚本校验 17 控件可见、实际提交的小波图来自 V3、网格规格正确。CUDA 回退到 CPU 会使该轮失败。
- 有效更新只计入实际提交到画面、且最后一列样点序号前进的网格。最后格点滞后按 Worker 放行时钟计算，在浏览器动画帧上取样，所以同一格点停留较久时也计入。JSON 另列 Python 计算、WebSocket 请求往返、浏览器绘制、动画间隔和长任务的样本数、中位数与 P95。
- 回放字节与 PCM 从浏览器采集入口注入，V3 Python 服务通过正常的已配对 WebSocket 路径执行小波变换。回放覆盖绘图、浏览器现有的解析与同步、后端分析和结果传输。实机串口、WASAPI 和网络采集吞吐需另外测量。历史 V2 数据需要在同一布局与指标口径下复测后才可直接比较。

## 2026-12-01 Windows 开发机结果

在 RTX 4060 Laptop GPU 上使用本机 Chrome，导入用户配置的 17 个控件，适配到 1920×1080、37% 工作区缩放。使用 48 kHz 双声道 PCM、5 秒窗口、96×469 复 Morlet 幅度图、频域去直流、保持边缘延拓。CPU 和 CUDA 重放同一组双串口与音频数据。两个模拟串口各提供 1 kHz、25 通道 JustFloat。每轮预热 14 秒后计量 45 秒。

| 路径 | 引擎 | 有效更新/秒 | 最后格点 P50 / P95（ms） | 小波计算 P95（ms） | 后端生成结果到网页收到 P95（ms） |
| --- | --- | ---: | ---: | ---: | ---: |
| 同步样点在主线程展开 | CPU | 5.13 | 306.65 / 519.98 | 39.43 | 244.21 |
| 同步样点在主线程展开 | CUDA | 6.04 | 285.31 / 434.65 | 9.96 | 245.60 |
| 同步样点在 Worker 展开 | CPU | 20.22 | 93.31 / 135.98 | 39.57 | 32.18 |
| 同步样点在 Worker 展开 | CUDA | 38.49 | 50.65 / 114.65 | 9.78 | 35.56 |
| Worker 展开，结果使用原消息的二进制视图 | CPU | 21.67 | 93.31 / 114.65 | 38.18 | 28.56 |
| Worker 展开，结果使用原消息的二进制视图 | CUDA | 41.64 | 50.65 / 93.31 | 9.33 | 28.95 |

最终两轮夹具摘要均为 `0fdcb1056617d9b991bf34c197bcc63368f9e368c2b12021d6345e5622c879db`。两轮均交付 2,831,360 个 PCM 样本帧和每路 58,986 个有效串口帧，串口解析错误为 0。网页实际绘制的 P95 均为 2.1 ms，动画间隔 P95 均约 12.1 ms，未记录超过 50 ms 的浏览器长任务。

基线 Chrome CPU 采样中，双通道频谱的输入准备占约一半的采样时间，主要是对 48 kHz 同步网格逐点执行样点恢复。将准备和计算一起放入 Worker 后，原有频谱值、缺口和补点数通过回归对照。小波数值测试覆盖 CPU、CUDA 和 V2 参考实现，校验频率格点、有效系数、相位、断点和边缘标记。

CUDA 在此次回放达到 30 次/秒目标，持续显示的最后格点 P95 为 93.31 ms，仍高于 65 ms。仅计算新画面提交瞬间时的格点滞后，CUDA P95 为 50.65 ms。正式验收仍需三轮交错对照及实采输入验证。本机 WASAPI 默认输入已读到双声道 48 kHz，COM3 和 COM518 在短测时均返回「拒绝访问」。
