# Node.js V3 后端实施计划

**目标**　使用 Node.js 提供现有 V3 全部后端功能。

**结构**　复用网页所用的二进制编解码及现有 JS 内核。采集、普通工作线程和持有设备资源的原生工作线程独立运行。

**设计**　[JavaScript 后端迁移设计](../specs/2026-12-02-node-backend-design.md)

## 实施与验证

- [x] 在 `backend/node_transport.cjs` 提供 `listDevices(kind)` 和 `openTransport(settings, callbacks)`。运行网络对端替换、UDP 收发、设备独占及 Windows 输入输出的独立测试。
- [x] 在 `backend/node_capture*.cjs` 提供每来源采集、帧投影、缓冲清理、回补与 PCM、数值读取。用真实序号协议覆盖分包、连续写、空闲边界、配置在途修改、丢失和保留区淘汰。
- [x] 在 `backend/node_analysis*.cjs` 接入已支持的各类后端计算，保留同源 STFT 游标、引用读取和小波缓存。核对类型和数值，CUDA 只在计算确实发生于 CUDA 路径时声明。
- [x] 在 `backend/node_service.cjs` 提供现有 V3 HTTP 和 WebSocket 入口。以 `tests/nodeService.test.js` 覆盖鉴权、发布顺序、重连独占、释放和迟完成的设备打开。
- [x] 通过原启动脚本接入新服务并核对界面状态和错误文案。保留版本、配置字段和网页操作。默认启动切换前跑功能验收。
- [x] 用实采录制重放 18 控件配置，对照真实运行设备、CUDA、数值和有效更新。测试套件通过后记录切换和实测结果。

Node.js 回归通过 1,921 项，CUDA 项单独在 RTX 4060 上通过。启动器在 CUDA 设备不可见时成功回退到 CPU。Web 试用版回放确认未绑定时仍可由 Worker 生成连续谱列。实机和同源 A/B 数据见 [回放报告](../../../backend/benchmark/README.md#nodejs-后端迁移对照)。
