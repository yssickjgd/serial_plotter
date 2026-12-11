const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { inspectElf, createElfCatalog } = require('../backend/probe/elf.cjs');
const { ElfCatalog } = require('../backend/probe/elfCatalog.cjs');

const hasGcc = !spawnSync('arm-none-eabi-gcc', ['--version']).error;
const hasGpp = !spawnSync('arm-none-eabi-g++', ['--version']).error;

function compile(t, flags, cpp) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plotter-probe-elf-'));
  t.after(() => {
    for (const file of ['fields.h', 'a.c', 'b.c', 'objects.cpp', 'memory.ld', 'firmware.elf']) {
      fs.rmSync(path.join(dir, file), { force: true });
    }
    fs.rmdirSync(dir);
  });
  fs.writeFileSync(path.join(dir, 'fields.h'), `
    struct Values {
      short signed_value;
      float floats[2][2];
      unsigned bit_field : 1;
      int *ptr;
    };
  `);
  fs.writeFileSync(path.join(dir, 'a.c'), `
    #include "fields.h"
    volatile float measured = 1.0f;
    volatile double measured_double = 3.0;
    volatile long long wide_count;
    const float flash_only = 2.0f;
    volatile struct Values values;
    static volatile unsigned static_value;
    static volatile int huge[4096];
    typedef volatile signed char sample_t;
    sample_t small_value;
    extern void touch_b(void);
    void _start(void) {
      static volatile unsigned short function_value;
      { static volatile int same; same++; }
      { static volatile int same; same++; }
      volatile int on_stack = 9;
      static_value += on_stack;
      function_value++;
      measured = values.floats[0][0];
      small_value++;
      huge[0]++;
      touch_b();
    }
  `);
  fs.writeFileSync(path.join(dir, 'b.c'), `
    static volatile unsigned static_value;
    void touch_b(void) { static_value++; }
  `);
  fs.writeFileSync(path.join(dir, 'memory.ld'), `
    ENTRY(_start)
    MEMORY {
      FLASH (rx) : ORIGIN = 0x08000000, LENGTH = 64K
      RAM (rwx) : ORIGIN = 0x20000000, LENGTH = 32K
    }
    SECTIONS {
      .text : { *(.text*) *(.rodata*) } > FLASH
      .data : { *(.data*) } > RAM AT>FLASH
      .bss (NOLOAD) : { *(.bss*) *(COMMON) } > RAM
    }
  `);
  if (cpp) fs.writeFileSync(path.join(dir, 'objects.cpp'), cpp);
  execFileSync(cpp ? 'arm-none-eabi-g++' : 'arm-none-eabi-gcc', [
    '-mcpu=cortex-m4', '-mthumb', '-nostdlib', '-ffreestanding', '-Og',
    ...flags, '-Tmemory.ld', ...(cpp ? ['objects.cpp'] : ['a.c', 'b.c']), '-o', 'firmware.elf'
  ], { cwd: dir, timeout: 10000 });
  return fs.readFileSync(path.join(dir, 'firmware.elf'));
}

test('ELF search ranks case-insensitive prefixes before same-case substrings', () => {
  const names = ['a_b_c', 'xABC', 'xabc', 'ABC_zulu', 'ABC_alpha', 'abc_extra', 'ABC', 'abc'];
  const roots = names.map((name, index) => ({
    origin: 'dwarf', row: { name, qualifiedName: name, type: 'uint32', size: 4, address: 0x20000000 + 4 * index }
  }));
  const catalog = new ElfCatalog({ ramRanges: [{ start: 0x20000000, end: 0x20000020 }] }, roots,
    (ranges, address, size) => address >= ranges[0].start && address + size <= ranges[0].end);
  const page = catalog.page({ query: 'abc' });
  assert.deepEqual(page.entries.map(entry => entry.name),
    ['abc', 'ABC', 'abc_extra', 'ABC_alpha', 'ABC_zulu', 'xabc', 'xABC', 'a_b_c']);
});

test('ELF catalog pages large arrays and finds C++ siblings beyond the former caps', { skip: !hasGpp }, t => {
  const elf = compile(t, ['-gdwarf-5'], `
    struct Packet {
      unsigned char queue[16000];
      double euler[3];
    };
    volatile Packet packet;
    volatile unsigned PACKET_alias;
    extern "C" void _start(void) { packet.queue[0] = 1; packet.euler[0] = 2; PACKET_alias = 1; }
  `);
  const catalog = createElfCatalog(elf);
  const roots = catalog.page({});
  const packet = roots.entries.find(entry => entry.name === 'packet');
  assert.ok(packet.folder);
  const members = catalog.page({ path: [packet.key] });
  const queue = members.entries.find(entry => entry.name === 'queue');
  const euler = members.entries.find(entry => entry.name === 'euler');
  assert.ok(queue.folder && euler.folder);
  const tail = catalog.page({ path: [packet.key, queue.key], offset: 15980 });
  assert.equal(tail.total, 16000);
  assert.equal(tail.entries.at(-1).variable.qualifiedName, 'packet.queue[15999]');
  function search(query, path = [], after = null, exclude = []) {
    let result;
    do { result = catalog.page({ path, query, after, exclude }); } while (result.pending);
    return result;
  }
  assert.deepEqual(search('PACKET').entries.map(entry => [entry.name, entry.folder]), [['packet', true], ['PACKET_alias', undefined]]);
  assert.equal(search('EuLeR').total, 0);
  assert.equal(search('packet.euler[2]').total, 0);
  const memberSearch = search('EuLeR', [packet.key]);
  assert.deepEqual(memberSearch.entries.map(entry => [entry.name, entry.folder]), [['euler', true]]);
  assert.deepEqual(memberSearch.names, ['packet']);
  const eulerPath = [packet.key, euler.key];
  const value = search('[2]', eulerPath).entries[0].variable;
  assert.equal(value.qualifiedName, 'packet.euler[2]');
  assert.equal(value.type, 'float64');
  assert.equal(value.address - tail.entries.at(-1).variable.address, 17);
  assert.equal(search('[2]', eulerPath, null, [value.id]).total, 0);
  const queuePath = [packet.key, queue.key];
  const firstPage = search('[', queuePath);
  assert.equal(firstPage.total, 16000);
  assert.ok(firstPage.next);
  const secondPage = search('[', queuePath, firstPage.next);
  const ids = new Set(firstPage.entries.map(entry => entry.variable.id));
  assert.ok(secondPage.entries.length);
  assert.ok(secondPage.entries.every(entry => !ids.has(entry.variable.id)));
  assert.deepEqual(catalog.members([packet.key, euler.key], [value.id], 2).variables.map(item => item.qualifiedName),
    ['packet.euler[0]', 'packet.euler[1]']);
  assert.equal(catalog.members([packet.key], [], 2).overflow, true);
});

test('ELF import rejects invalid ELF data', () => {
  assert.throws(() => inspectElf(Buffer.alloc(52)), /ELF/);
});

for (const version of [4, 5]) {
  test(`imports Cortex-M DWARF ${version} globals, scopes and aggregate fields`, { skip: !hasGcc }, (t) => {
    const elf = compile(t, [`-gdwarf-${version}`]);
    const result = inspectElf(elf);
    assert.equal(result.fingerprint, createHash('sha256').update(elf).digest('hex'));
    assert.equal(result.endian, 'little');
    const rows = new Map(result.variables.map((row) => [row.qualifiedName, row]));

    const measured = rows.get('measured');
    assert.equal(measured.address, 0x20000000);
    assert.equal(measured.type, 'float32');
    assert.equal(measured.readable, true);
    assert.equal(rows.get('small_value').type, 'int8');
    assert.equal(rows.get('measured_double').type, 'float64');
    assert.equal(rows.get('wide_count').reason, 'unsupported-type');
    const ambiguous = result.variables.filter((row) => row.qualifiedName === '_start::same');
    assert.equal(ambiguous.length, 2);
    assert.equal(new Set(ambiguous.map((row) => row.id)).size, 2);
    assert.ok(ambiguous.every((row) => row.reason === 'ambiguous' && !row.readable));

    const statics = result.variables.filter((row) => row.name === 'static_value');
    assert.equal(statics.length, 2);
    assert.equal(new Set(statics.map((row) => row.id)).size, 2);
    assert.ok(statics.every((row) => row.type === 'uint32' && row.readable));
    assert.ok(statics.some((row) => /a\.c$/.test(row.compilationUnit)));
    assert.ok(statics.some((row) => /b\.c$/.test(row.compilationUnit)));
    assert.equal(rows.get('_start::function_value').type, 'uint16');

    const firstField = rows.get('values.signed_value');
    const lastFloat = rows.get('values.floats[1][1]');
    assert.equal(firstField.type, 'int16');
    assert.match(firstField.declarationFile, /fields\.h$/);
    assert.equal(lastFloat.type, 'float32');
    assert.equal(lastFloat.address - firstField.address, 16);
    assert.equal(lastFloat.readable, true);
    assert.equal(rows.get('values.ptr').reason, 'pointer');
    assert.equal(rows.get('values.bit_field').reason, 'bit-field');
    assert.equal(rows.get('_start::on_stack').readable, false);
    assert.equal(rows.get('flash_only').readable, false);
    assert.equal(rows.get('a.c::huge[4095]').readable, true);
  });
}

for (const version of [4, 5]) {
  test(`imports DWARF ${version} C++ objects, base members, enums, boolean and class statics`, { skip: !hasGpp }, t => {
    const result = inspectElf(compile(t, [`-gdwarf-${version}`], `
      namespace demo {
        enum class Mode : unsigned short { ready = 1 };
        struct Base { int count; };
        class Sensor : public Base {
          public:
            bool ready;
            Mode mode;
            float values[2];
            static volatile unsigned ticks;
        };
        volatile Sensor sample;
        volatile unsigned Sensor::ticks;
      }
      extern "C" void _start() {
        demo::sample.count = 7;
        demo::sample.ready = true;
        demo::sample.mode = demo::Mode::ready;
        demo::sample.values[1] = 1.5f;
        demo::Sensor::ticks++;
      }
    `));
    const rows = new Map(result.variables.map(row => [row.qualifiedName, row]));
    const expected = [
      ['demo::sample.demo::Base.count', 'int32', 0],
      ['demo::sample.ready', 'uint8', 4],
      ['demo::sample.mode', 'uint16', 6],
      ['demo::sample.values[1]', 'float32', 12]
    ];
    for (const [name, type, offset] of expected) {
      const row = rows.get(name);
      assert.equal(row?.type, type, name);
      assert.equal(row.readable, true);
      assert.equal(row.objectKind, 'class');
      assert.equal(row.address - row.objectAddress, offset);
    }
    assert.equal(rows.get('demo::Sensor::ticks')?.type, 'uint32');
    assert.equal(rows.get('demo::Sensor::ticks')?.readable, true);
  });
}

test('ELF objects without DWARF require an explicit type', { skip: !hasGcc }, (t) => {
  const result = inspectElf(compile(t, []));
  const row = result.variables.find((item) => item.name === 'measured');
  assert.equal(row.address, 0x20000000);
  assert.equal(row.readable, false);
  assert.equal(row.type, null);
  assert.equal(row.reason, 'type-required');
  assert.deepEqual(row.manualTypes, ['int32', 'uint32', 'float32']);
  assert.ok(!result.variables.some((item) => item.name === 'flash_only'));
});

test('ELF import intersects the executable ranges with declared target RAM', { skip: !hasGcc }, (t) => {
  const result = inspectElf(compile(t, ['-gdwarf-5']), {
    ramRanges: [{ start: 0x20000000, end: 0x20000002 }]
  });
  const row = result.variables.find((item) => item.name === 'measured');
  assert.equal(row.reason, 'outside-ram');
  assert.equal(row.readable, false);
});

test('ELF import rejects non-ARM, relocatable and truncated executables', { skip: !hasGcc }, (t) => {
  const original = compile(t, []);
  const nonArm = Buffer.from(original);
  nonArm.writeUInt16LE(62, 18);
  assert.throws(() => inspectElf(nonArm), /ARM/);
  const relocatable = Buffer.from(original);
  relocatable.writeUInt16LE(1, 16);
  assert.throws(() => inspectElf(relocatable), /executable/);
  assert.throws(() => inspectElf(original.subarray(0, 128)), /ELF/);
});


test('ELF importer reports big-endian ARM data with the same scalar type', { skip: !hasGcc }, (t) => {
  const result = inspectElf(compile(t, ['-gdwarf-4', '-mbig-endian']));
  const row = result.variables.find((item) => item.qualifiedName === 'measured');
  assert.equal(result.endian, 'big');
  assert.equal(row.address, 0x20000000);
  assert.equal(row.type, 'float32');
});

test('fully stripped ARM executables still expose writable load ranges', { skip: !hasGcc }, (t) => {
  const result = inspectElf(compile(t, ['-Wl,--strip-all']));
  assert.equal(result.variables.length, 0);
  assert.ok(result.diagnostics.includes('symbols-unavailable'));
  assert.ok(result.ramRanges.some((range) => range.start === 0x20000000 && range.end > 0x20000004));
});
