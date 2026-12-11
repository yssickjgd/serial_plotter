# Cortex-M 探针采集测试固件组件

将 `snapshot_fixture.c` 加入专用测试固件，保留同一次构建的未剥离 ELF。使用目标板工程原有的启动代码、时钟和下载流程。直接采集的连续变量为 `probe_test_values[0..24]`，以 16 字节间距存放的变量为 `probe_test_scattered[0..24].value`。MCU 快照缓冲为 `probe_test_snapshot`，布局标识为 `0x54534554`，通道顺序与数组下标一致。

在启用定时器前调用 `probe_fixture_init(epoch)`。每次启动或重新初始化使用不同的 `epoch`，例如从备份寄存器读取并递增的启动计数。用 1 MHz 运行计时器，在 1 kHz 硬件事件发生时锁存其计时值。在唯一的生产者上下文调用 `probe_fixture_capture(reference_cycle, captured_ticks)`。`reference_cycle` 从零开始，按参考硬件事件计数，即使丢失软件处理也继续推进。调用 `probe_fixture_missed(count)` 记录计数器发现的漏触发。由同一个定时器事件输出参考 GPIO 边沿，以便用逻辑分析仪核对实际周期。

把 `.probe_fixture_ram` 链接到 SWD 可读、CPU 可访问的 SRAM。可用链接脚本段 `KEEP(*(.probe_fixture_ram))` 保留这些 ELF 符号。STM32H7 等带 D-cache 的目标应在 MPU 中将对应完整区域配置为 Normal、不可缓存的 SRAM。各符号均按 32 字节对齐。在可缓存的内存中运行时，需要维护覆盖头、记录和直接读取变量的缓存行。在写槽前清理并发布预留末端，清理记录后再发布和清理已发布末端。选择不可缓存区后，代码中的 Cortex-M `DSB` 保证发布顺序。

在第 `k` 个参考周期，数组与快照的第 `i` 个输出为 `32 × k + i`。5 分钟、1 kHz 的窗口内可以精确表示这些值。快照内的记录序号只在实际写入时递增，主机可通过时间和通道值识别固件漏触发与读样覆盖。
