#ifndef PROBE_SNAPSHOT_FIXTURE_H
#define PROBE_SNAPSHOT_FIXTURE_H

#include <stdint.h>

enum { PROBE_FIXTURE_CHANNELS = 25, PROBE_FIXTURE_CAPACITY = 256 };
#define PROBE_FIXTURE_LAYOUT_ID UINT32_C(0x54534554)

typedef struct {
    uint32_t magic;
    uint16_t version, header_bytes, record_bytes, channels;
    uint32_t tick_hz, sample_hz, capacity, epoch;
    uint32_t reserved_end, published_end, missed_triggers, layout_id, reserved;
} probe_fixture_header;

typedef struct {
    uint32_t sequence, ticks;
    float values[PROBE_FIXTURE_CHANNELS];
} probe_fixture_record;

typedef struct {
    probe_fixture_header header;
    probe_fixture_record records[PROBE_FIXTURE_CAPACITY];
} probe_fixture_ring;

typedef struct {
    float value;
    uint32_t spacing[3];
} probe_fixture_field;

extern volatile probe_fixture_ring probe_test_snapshot;
extern volatile float probe_test_values[PROBE_FIXTURE_CHANNELS];
extern volatile probe_fixture_field probe_test_scattered[PROBE_FIXTURE_CHANNELS];

void probe_fixture_init(uint32_t epoch);
void probe_fixture_capture(uint32_t reference_cycle, uint32_t captured_ticks);
void probe_fixture_missed(uint32_t count);

#endif
