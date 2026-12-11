const { createHash } = require('node:crypto');
const { constants } = require('node:fs');
const { open } = require('node:fs/promises');
const { isAbsolute } = require('node:path');
const { readDebugVariables } = require('./elfDwarf.cjs');
const { ElfCatalog } = require('./elfCatalog.cjs');

const MAX_ELF_BYTES = 64 * 1024 * 1024;
const ADDRESS_LIMIT = 2 ** 32;
const SHT_NOBITS = 8;
const SHT_SYMTAB = 2;
const SHT_STRTAB = 3;
const WRITE_ALLOC = 3;
const SHF_COMPRESSED = 0x800;

const MANUAL_TYPES = new Map([
  [1, ['int8', 'uint8']],
  [2, ['int16', 'uint16']],
  [4, ['int32', 'uint32', 'float32']],
  [8, ['float64']]
]);

function fail(message) {
  throw new Error('ELF: ' + message);
}

function checkTable(length, offset, count, entrySize, minimumEntrySize) {
  if (count > 0 && (offset < 52 || entrySize < minimumEntrySize ||
    offset + count * entrySize > length)) {
    fail('invalid or truncated entry table');
  }
}

function readString(bytes, offset) {
  if (offset >= bytes.length) fail('invalid string table offset');
  const limit = Math.min(offset + 4096, bytes.length);
  const end = bytes.subarray(offset, limit).indexOf(0);
  if (end < 0) fail('invalid string table entry');
  return bytes.toString('utf8', offset, offset + end);
}

function loadRanges(buffer, littleEndian) {
  const u16 = littleEndian ? buffer.readUInt16LE.bind(buffer) : buffer.readUInt16BE.bind(buffer);
  const u32 = littleEndian ? buffer.readUInt32LE.bind(buffer) : buffer.readUInt32BE.bind(buffer);
  if (u16(18) !== 40) fail('requires an ARM ELF32 file');
  if (u16(16) !== 2) fail('requires a linked ELF executable');
  if (u32(20) !== 1 || u16(40) !== 52) fail('invalid header');
  const programOffset = u32(28);
  const programSize = u16(42);
  const programCount = u16(44);
  const sectionOffset = u32(32);
  const sectionSize = u16(46);
  const sectionCount = u16(48);
  const sectionNamesIndex = u16(50);
  if (programCount === 0xffff || sectionNamesIndex === 0xffff || (sectionOffset && !sectionCount)) {
    fail('extended header tables are unsupported');
  }
  if (!programCount) fail('executable has no program headers');
  checkTable(buffer.length, programOffset, programCount, programSize, 32);
  checkTable(buffer.length, sectionOffset, sectionCount, sectionSize, 40);

  const segments = [];
  for (let index = 0; index < programCount; index += 1) {
    const offset = programOffset + index * programSize;
    if (u32(offset) !== 1) continue;
    const fileOffset = u32(offset + 4);
    const start = u32(offset + 8);
    const fileSize = u32(offset + 16);
    const memorySize = u32(offset + 20);
    const flags = u32(offset + 24);
    const end = start + memorySize;
    if (fileSize > memorySize || (fileSize && fileOffset + fileSize > buffer.length) || end > ADDRESS_LIMIT) {
      fail('invalid loadable segment');
    }
    if ((flags & 2) && memorySize) segments.push({ start, end });
  }

  const sections = [];
  for (let index = 0; index < sectionCount; index += 1) {
    const offset = sectionOffset + index * sectionSize;
    const nameIndex = u32(offset);
    const type = u32(offset + 4);
    const flags = u32(offset + 8);
    const address = u32(offset + 12);
    const start = u32(offset + 16);
    const size = u32(offset + 20);
    const link = u32(offset + 24);
    const entrySize = u32(offset + 36);
    if (type !== SHT_NOBITS && start + size > buffer.length) fail('invalid section bounds');
    if ((flags & 2) && address + size > ADDRESS_LIMIT) fail('invalid allocated section address');
    const data = type === SHT_NOBITS ? Buffer.alloc(0) : buffer.subarray(start, start + size);
    sections.push({ nameIndex, type, flags, address, size, link, entrySize, data });
  }
  if (sectionNamesIndex) {
    const names = sections[sectionNamesIndex];
    if (names?.type !== SHT_STRTAB) fail('invalid section name table');
    for (const section of sections) section.name = readString(names.data, section.nameIndex);
  }

  return { sections, segments };
}

function normalizeRanges(input) {
  const sorted = [...input].sort((a, b) => a.start - b.start);
  const result = [];
  for (const { start, end } of sorted) {
    const previous = result.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else result.push({ start, end });
  }
  return result;
}

function intersectRanges(first, second) {
  const result = [];
  let i = 0;
  let j = 0;
  while (i < first.length && j < second.length) {
    const start = Math.max(first[i].start, second[j].start);
    const end = Math.min(first[i].end, second[j].end);
    if (start < end) result.push({ start, end });
    if (first[i].end < second[j].end) i += 1;
    else j += 1;
  }
  return result;
}

function containsRange(ranges, address, size) {
  if (!Number.isSafeInteger(address) || !Number.isSafeInteger(size) || size < 1) return false;
  let first = 0;
  let last = ranges.length - 1;
  while (first <= last) {
    const middle = Math.floor((first + last) / 2);
    const { start, end } = ranges[middle];
    if (address < start) last = middle - 1;
    else if (address >= end) first = middle + 1;
    else return address + size <= end;
  }
  return false;
}

function readSymbols(sections, ramRanges, occupied, littleEndian, onSymbol) {
  for (const table of sections) {
    if (table.type !== SHT_SYMTAB) continue;
    const strings = sections[table.link];
    if (strings?.type !== SHT_STRTAB || table.entrySize < 16 || table.size % table.entrySize) {
      fail('invalid symbol table');
    }
    const u16 = littleEndian ? table.data.readUInt16LE.bind(table.data) : table.data.readUInt16BE.bind(table.data);
    const u32 = littleEndian ? table.data.readUInt32LE.bind(table.data) : table.data.readUInt32BE.bind(table.data);
    let compilationUnit = null;
    for (let pos = 0; pos < table.data.length; pos += table.entrySize) {
      const info = table.data[pos + 12];
      const type = info & 0xf;
      if (type === 4) compilationUnit = readString(strings.data, u32(pos));
      if (type !== 1) continue;
      const section = sections[u16(pos + 14)];
      if (!section || (section.flags & WRITE_ALLOC) !== WRITE_ALLOC) continue;
      const address = u32(pos + 4);
      const size = u32(pos + 8);
      if (!containsRange(ramRanges, address, size) || address < section.address ||
        address + size > section.address + section.size) continue;
      const name = readString(strings.data, u32(pos));
      const debugNames = occupied.get(address);
      if (!name || debugNames?.has(name) || debugNames?.has(name.replace(/\.\d+$/, ''))) continue;

      const local = (info >> 4) === 0;
      const unit = local ? compilationUnit : null;
      const manualTypes = MANUAL_TYPES.get(size) ?? [];
      if (!onSymbol({
        name,
        qualifiedName: unit ? unit + '::' + name : name,
        compilationUnit: unit,
        declarationFile: null,
        fieldPath: '',
        address,
        type: null,
        size,
        reason: manualTypes.length ? 'type-required' : 'unsupported-size',
        manualTypes
      })) return;
    }
  }
}

function createElfCatalog(buffer, { ramRanges: targetRanges } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 52 || buffer.length > MAX_ELF_BYTES ||
    buffer.readUInt32BE(0) !== 0x7f454c46) {
    fail('invalid file or unsupported file size');
  }
  if (buffer[4] !== 1 || ![1, 2].includes(buffer[5]) || buffer[6] !== 1) {
    fail('requires ELF32 with a recognized byte order');
  }
  if (targetRanges !== undefined && (!Array.isArray(targetRanges) || targetRanges.length > 1024 ||
    targetRanges.some((range) => !range || !Number.isInteger(range.start) ||
      !Number.isInteger(range.end) || range.start < 0 || range.start >= range.end ||
      range.end > ADDRESS_LIMIT))) {
    fail('invalid target RAM ranges');
  }

  const littleEndian = buffer[5] === 1;
  const { sections, segments } = loadRanges(buffer, littleEndian);
  let ramRanges = normalizeRanges(segments);
  if (targetRanges !== undefined) ramRanges = intersectRanges(ramRanges, normalizeRanges(targetRanges));
  const diagnostics = [];
  const debugSections = new Map();
  for (const section of sections) {
    if (section.name?.startsWith('.zdebug_') || (section.name?.startsWith('.debug_') &&
      section.flags & SHF_COMPRESSED)) {
      if (!diagnostics.includes('compressed-dwarf')) diagnostics.push('compressed-dwarf');
    } else if (section.name?.startsWith('.debug_')) {
      debugSections.set(section.name, section.data);
    }
  }

  const roots = [];
  const occupied = new Map();
  const dwarf = readDebugVariables(debugSections, littleEndian, {
    emit(node) { roots.push({ ...node, origin: 'dwarf' }); },
    onStorage(address, names) {
      if (address === null) return;
      const known = occupied.get(address) ?? new Set();
      for (const name of names) if (name) known.add(name);
      occupied.set(address, known);
    },
    diagnostics
  });
  if (!dwarf && !diagnostics.includes('compressed-dwarf')) diagnostics.push('dwarf-unavailable');
  readSymbols(sections, ramRanges, occupied, littleEndian, row => roots.push({ row, origin: 'symbol' }));
  if (!sections.some(section => section.type === SHT_SYMTAB)) diagnostics.push('symbols-unavailable');
  return new ElfCatalog({
    fingerprint: createHash('sha256').update(buffer).digest('hex'),
    endian: littleEndian ? 'little' : 'big',
    ramRanges,
    diagnostics
  }, roots, containsRange);
}

function inspectElf(buffer, options) {
  const catalog = createElfCatalog(buffer, options);
  return { ...catalog.info, variables: [...catalog.leaves()] };
}

async function readElfPath(path) {
  if (typeof path !== 'string' || path.length > 4096 || /[\x00-\x1f]/.test(path) || !isAbsolute(path) ||
    (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) {
    throw new Error('请输入 ELF 文件的本机绝对路径');
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat(), { size } = info;
    if (!info.isFile() || size < 52 || size > MAX_ELF_BYTES) throw new Error('请选择不超过 64 MiB 的 ELF 文件');
    const bytes = Buffer.allocUnsafe(size);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
      if (!bytesRead) throw new Error('读取时 ELF 文件大小发生变化，请重试');
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

module.exports = { createElfCatalog, inspectElf, readElfPath, MAX_ELF_BYTES };
