#include "snapshot_fixture.h"

#include <float.h>
#include <stddef.h>
#if !defined(__arm__) && !defined(__thumb__)
#include <stdatomic.h>
#endif

#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error The probe fixture requires a little-endian target.
#endif

_Static_assert(FLT_RADIX == 2 && FLT_MANT_DIG == 24 && FLT_MAX_EXP == 128 && sizeof(float) == 4,
               "Probe records require IEEE binary32");
_Static_assert(sizeof(probe_fixture_header) == 48, "Probe v1 header size");
_Static_assert(offsetof(probe_fixture_header, tick_hz) == 12, "Probe v1 clock offset");
_Static_assert(offsetof(probe_fixture_header, epoch) == 24, "Probe v1 epoch offset");
_Static_assert(offsetof(probe_fixture_header, reserved_end) == 28, "Probe v1 reservation offset");
_Static_assert(offsetof(probe_fixture_header, published_end) == 32, "Probe v1 publication offset");
_Static_assert(offsetof(probe_fixture_header, layout_id) == 40, "Probe v1 layout offset");
_Static_assert(sizeof(probe_fixture_record) == 108, "Probe v1 record size");
_Static_assert(offsetof(probe_fixture_record, values) == 8, "Probe v1 values offset");
_Static_assert(offsetof(probe_fixture_ring, records) == 48, "Probe v1 records offset");
_Static_assert(sizeof(probe_fixture_field) == 16, "Probe fixture scattered value stride");
_Static_assert((PROBE_FIXTURE_CAPACITY & (PROBE_FIXTURE_CAPACITY - 1)) == 0, "Probe v1 ring rollover");

__attribute__((used, section(".probe_fixture_ram"), aligned(32)))
volatile probe_fixture_ring probe_test_snapshot;

__attribute__((used, section(".probe_fixture_ram"), aligned(32)))
volatile float probe_test_values[PROBE_FIXTURE_CHANNELS];

__attribute__((used, section(".probe_fixture_ram"), aligned(32)))
volatile probe_fixture_field probe_test_scattered[PROBE_FIXTURE_CHANNELS];

static inline void publish_barrier(void)
{
#if defined(__arm__) || defined(__thumb__)
    __asm__ volatile("dsb sy" ::: "memory");
#else
    atomic_thread_fence(memory_order_seq_cst);
#endif
}

void probe_fixture_init(uint32_t epoch)
{
    volatile probe_fixture_header *header = &probe_test_snapshot.header;
    header->magic = 0;
    publish_barrier();
    header->version = 1;
    header->header_bytes = sizeof(probe_fixture_header);
    header->record_bytes = sizeof(probe_fixture_record);
    header->channels = PROBE_FIXTURE_CHANNELS;
    header->tick_hz = 1000000;
    header->sample_hz = 1000;
    header->capacity = PROBE_FIXTURE_CAPACITY;
    header->epoch = epoch;
    header->reserved_end = 0;
    header->published_end = 0;
    header->missed_triggers = 0;
    header->layout_id = PROBE_FIXTURE_LAYOUT_ID;
    header->reserved = 0;
    for (unsigned channel = 0; channel < PROBE_FIXTURE_CHANNELS; channel++) {
        probe_test_values[channel] = 0;
        probe_test_scattered[channel].value = 0;
    }
    publish_barrier();
    header->magic = UINT32_C(0x42525053);
}

void probe_fixture_capture(uint32_t reference_cycle, uint32_t captured_ticks)
{
    volatile probe_fixture_header *header = &probe_test_snapshot.header;
    const uint32_t sequence = header->published_end;
    const uint32_t end = sequence + 1;
    const uint32_t test_base = reference_cycle * 32;
    for (unsigned channel = 0; channel < PROBE_FIXTURE_CHANNELS; channel++) {
        const float value = (float)(test_base + channel);
        probe_test_values[channel] = value;
        probe_test_scattered[channel].value = value;
    }

    header->reserved_end = end;
    publish_barrier();
    volatile probe_fixture_record *record = &probe_test_snapshot.records[sequence & (PROBE_FIXTURE_CAPACITY - 1)];
    record->sequence = sequence;
    record->ticks = captured_ticks;
    for (unsigned channel = 0; channel < PROBE_FIXTURE_CHANNELS; channel++) record->values[channel] = probe_test_values[channel];
    publish_barrier();
    header->published_end = end;
}

void probe_fixture_missed(uint32_t count)
{
    probe_test_snapshot.header.missed_triggers += count;
}
