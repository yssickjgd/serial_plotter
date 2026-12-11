// The importer only decodes debug declarations and fixed locations. It does not
// execute DWARF expressions or read target registers or memory.
const path = require('node:path');

const TAG = {
  array: 0x01, class: 0x02, enumeration: 0x04, parameter: 0x05, member: 0x0d, pointer: 0x0f, reference: 0x10,
  structure: 0x13, typedef: 0x16, union: 0x17, inheritance: 0x1c, inline: 0x1d, subrange: 0x21, base: 0x24,
  constant: 0x26, subprogram: 0x2e, variable: 0x34, volatile: 0x35, restrict: 0x37,
  namespace: 0x39, rvalueReference: 0x42
};
const AT = {
  location: 0x02, name: 0x03, ordering: 0x09, byteSize: 0x0b, bitOffset: 0x0c, bitSize: 0x0d,
  statementList: 0x10, language: 0x13, compDir: 0x1b, lowerBound: 0x22, bitStride: 0x2e,
  upperBound: 0x2f, origin: 0x31, count: 0x37, memberLocation: 0x38, declFile: 0x3a,
  declaration: 0x3c, encoding: 0x3e, external: 0x3f, specification: 0x47, type: 0x49, virtuality: 0x4c,
  byteStride: 0x51, endianity: 0x65, dataBitOffset: 0x6b, linkageName: 0x6e,
  strOffsetsBase: 0x72, addrBase: 0x73, mipsLinkageName: 0x2007
};
const FORM = {
  addr: 0x01, block2: 0x03, block4: 0x04, data2: 0x05, data4: 0x06, data8: 0x07,
  string: 0x08, block: 0x09, block1: 0x0a, data1: 0x0b, flag: 0x0c, sdata: 0x0d,
  strp: 0x0e, udata: 0x0f, refAddr: 0x10, ref1: 0x11, ref2: 0x12, ref4: 0x13,
  ref8: 0x14, refUdata: 0x15, indirect: 0x16, secOffset: 0x17, exprloc: 0x18,
  flagPresent: 0x19, strx: 0x1a, addrx: 0x1b, refSup4: 0x1c, strpSup: 0x1d,
  data16: 0x1e, lineStrp: 0x1f, refSig8: 0x20, implicitConst: 0x21, loclistx: 0x22,
  rnglistx: 0x23, refSup8: 0x24, strx1: 0x25, strx4: 0x28, addrx1: 0x29, addrx4: 0x2c,
  gnuAddrIndex: 0x1f01, gnuStrIndex: 0x1f02, gnuRefAlt: 0x1f20, gnuStrpAlt: 0x1f21
};

const MAX_DIES = 120000;
const MAX_UNITS = 4096;
const MAX_ABBREVIATIONS = 40000;
const MAX_UNIT_DEPTH = 128;
const MAX_ATTRIBUTES = 128;
const MAX_FIELD_DEPTH = 24;
const MAX_LINE_PATHS = 4096;

class DwarfError extends Error {}

class Reader {
  constructor(buffer, little, position = 0, end = buffer.length) {
    this.buffer = buffer;
    this.little = little;
    this.pos = position;
    this.end = end;
  }

  take(size) {
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(this.pos) ||
      this.pos < 0 || this.pos + size > this.end) throw new DwarfError('truncated DWARF');
    const start = this.pos;
    this.pos += size;
    return this.buffer.subarray(start, this.pos);
  }

  uint(size) {
    const data = this.take(size);
    if (size === 8) return Number(this.little ? data.readBigUInt64LE() : data.readBigUInt64BE());
    return this.little ? data.readUIntLE(0, size) : data.readUIntBE(0, size);
  }

  leb(signed = false) {
    let value = 0;
    let scale = 1;
    for (let index = 0; index < 10; index += 1) {
      const byte = this.uint(1);
      value += (byte & 0x7f) * scale;
      scale *= 128;
      if (byte < 128) return signed && (byte & 0x40) ? value - scale : value;
    }
    throw new DwarfError('invalid DWARF LEB128');
  }

  string() {
    const limit = Math.min(this.pos + 4096, this.end);
    if (this.pos < 0 || this.pos >= limit) throw new DwarfError('invalid DWARF string offset');
    const end = this.buffer.subarray(this.pos, limit).indexOf(0);
    if (end < 0) throw new DwarfError('unterminated DWARF string');
    const start = this.pos;
    this.pos += end + 1;
    return this.buffer.toString('utf8', start, start + end);
  }
}

function contribution(reader) {
  const start = reader.pos;
  const length32 = reader.uint(4);
  const offsetSize = length32 === 0xffffffff ? 8 : 4;
  if (offsetSize === 4 && length32 >= 0xfffffff0) throw new DwarfError('invalid DWARF length');
  const length = offsetSize === 8 ? reader.uint(8) : length32;
  const end = reader.pos + length;
  if (!Number.isSafeInteger(length) || end > reader.end) throw new DwarfError('truncated DWARF unit');
  const body = new Reader(reader.buffer, reader.little, reader.pos, end);
  reader.pos = end;
  return { start, offsetSize, body };
}

function sectionString(sections, name, offset) {
  const section = sections.get(name);
  if (!section || !Number.isSafeInteger(offset)) throw new DwarfError('missing DWARF string table');
  return new Reader(section, true, offset).string();
}

const FIXED_FORM_SIZES = new Map([
  [FORM.data1, 1], [FORM.data2, 2], [FORM.data4, 4], [FORM.data8, 8], [FORM.flag, 1]
]);
const BLOCK_FORM_SIZES = new Map([[FORM.block1, 1], [FORM.block2, 2], [FORM.block4, 4]]);

function readForm(reader, form, unit, implicit, indirect = false) {
  if (FIXED_FORM_SIZES.has(form)) return reader.uint(FIXED_FORM_SIZES.get(form));
  if (BLOCK_FORM_SIZES.has(form)) return reader.take(reader.uint(BLOCK_FORM_SIZES.get(form)));
  if (form >= FORM.ref1 && form <= FORM.ref8) return unit.start + reader.uint(2 ** (form - FORM.ref1));
  if (form >= FORM.strx1 && form <= FORM.strx4) return { strIndex: reader.uint(form - FORM.strx1 + 1) };
  if (form >= FORM.addrx1 && form <= FORM.addrx4) return { addrIndex: reader.uint(form - FORM.addrx1 + 1) };
  switch (form) {
    case FORM.addr: return reader.uint(unit.addressSize);
    case FORM.block:
    case FORM.exprloc: return reader.take(reader.leb());
    case FORM.string: return reader.string();
    case FORM.sdata: return reader.leb(true);
    case FORM.udata:
    case FORM.loclistx:
    case FORM.rnglistx: return reader.leb();
    case FORM.refUdata: return unit.start + reader.leb();
    case FORM.refAddr: return reader.uint(unit.offsetSize);
    case FORM.secOffset: return reader.uint(unit.offsetSize);
    case FORM.implicitConst: return indirect ? reader.leb(true) : implicit;
    case FORM.flagPresent: return true;
    case FORM.strp: return sectionString(unit.sections, '.debug_str', reader.uint(unit.offsetSize));
    case FORM.lineStrp: return sectionString(unit.sections, '.debug_line_str', reader.uint(unit.offsetSize));
    case FORM.strx:
    case FORM.gnuStrIndex: return { strIndex: reader.leb() };
    case FORM.addrx:
    case FORM.gnuAddrIndex: return { addrIndex: reader.leb() };
    case FORM.data16: return reader.take(16);
    case FORM.refSup4: reader.take(4); return undefined;
    case FORM.refSup8:
    case FORM.refSig8: reader.take(8); return undefined;
    case FORM.strpSup:
    case FORM.gnuRefAlt:
    case FORM.gnuStrpAlt: reader.take(unit.offsetSize); return undefined;
    case FORM.indirect:
      if (!indirect) return readForm(reader, reader.leb(), unit, undefined, true);
      break;
  }
  throw new DwarfError('unsupported DWARF attribute form');
}

function readAbbreviations(bytes, position, cache, budget) {
  if (cache.has(position)) return cache.get(position);
  const reader = new Reader(bytes, true, position);
  const table = new Map();
  for (let code = reader.leb(); code !== 0; code = reader.leb()) {
    budget.abbreviations += 1;
    if (budget.abbreviations > MAX_ABBREVIATIONS || table.has(code)) {
      throw new DwarfError('invalid DWARF abbreviation table');
    }
    const tag = reader.leb();
    const childFlag = reader.uint(1);
    if (childFlag > 1) throw new DwarfError('invalid DWARF child flag');
    const attributes = [];
    while (true) {
      const name = reader.leb();
      const form = reader.leb();
      if (name === 0 && form === 0) break;
      if (!name || !form || attributes.length >= MAX_ATTRIBUTES) {
        throw new DwarfError('invalid DWARF abbreviation attributes');
      }
      const implicit = form === FORM.implicitConst ? reader.leb(true) : undefined;
      attributes.push({ name, form, implicit });
    }
    table.set(code, { tag, childFlag, attributes });
  }
  cache.set(position, table);
  return table;
}

const KEPT_ATTRIBUTES = new Set(Object.values(AT));
const CONSTANT_ATTRIBUTES = new Set([
  AT.byteSize, AT.count, AT.lowerBound, AT.upperBound, AT.memberLocation
]);
const CONSTANT_FORMS = new Set([
  FORM.data1, FORM.data2, FORM.data4, FORM.data8, FORM.sdata, FORM.udata, FORM.implicitConst
]);
const REFERENCE_ATTRIBUTES = new Set([AT.type, AT.origin, AT.specification]);
const REFERENCE_FORMS = new Set([
  FORM.ref1, FORM.ref2, FORM.ref4, FORM.ref8, FORM.refUdata, FORM.refAddr
]);

function readDieTree(reader, unit, abbrevs, budget) {
  const stack = [];
  const nodes = [];
  while (reader.pos < reader.end) {
    const offset = reader.pos;
    const code = reader.leb();
    if (code === 0) {
      if (!stack.length) throw new DwarfError('invalid DWARF child list');
      stack.pop();
      continue;
    }

    budget.dies += 1;
    if (budget.dies > MAX_DIES || stack.length >= MAX_UNIT_DEPTH || (!stack.length && nodes.length)) {
      throw new DwarfError('DWARF tree limit or invalid unit root');
    }
    const abbrev = abbrevs.get(code);
    if (!abbrev) throw new DwarfError('missing DWARF abbreviation');

    const parent = stack.at(-1);
    const attributes = new Map();
    for (const { name, form, implicit } of abbrev.attributes) {
      const value = readForm(reader, form, unit, implicit);
      if (!KEPT_ATTRIBUTES.has(name)) continue;
      const memberExpression = name === AT.memberLocation && Buffer.isBuffer(value) &&
        (form === FORM.exprloc || form === FORM.block || BLOCK_FORM_SIZES.has(form));
      const constant = !CONSTANT_ATTRIBUTES.has(name) || CONSTANT_FORMS.has(form) || memberExpression;
      const reference = !REFERENCE_ATTRIBUTES.has(name) || REFERENCE_FORMS.has(form);
      attributes.set(name, constant && reference ? value : null);
    }
    const node = { offset, tag: abbrev.tag, parent, attributes, children: [], unit };
    if (parent) parent.children.push(node);
    if (abbrev.childFlag) stack.push(node);
    nodes.push(node);
  }
  if (stack.length || !nodes.length) throw new DwarfError('truncated DWARF tree');
  return nodes;
}

function indexedValue(unit, index, baseAttribute, sectionName, entrySize) {
  const base = unit.root.attributes.get(baseAttribute);
  const section = unit.sections.get(sectionName);
  if (!section || !Number.isSafeInteger(index) || !Number.isSafeInteger(base)) {
    throw new DwarfError('DWARF index has no table');
  }
  const pos = base + index * entrySize;
  return new Reader(section, unit.little, pos).uint(entrySize);
}

function asString(value, unit) {
  if (typeof value === 'string') return value;
  if (value?.strIndex === undefined) return null;
  const offset = indexedValue(unit, value.strIndex, AT.strOffsetsBase, '.debug_str_offsets', unit.offsetSize);
  return sectionString(unit.sections, '.debug_str', offset);
}

function normalizeSource(directory, file) {
  if (!file) return null;
  const clean = file.replaceAll('\\', '/');
  if (/^(?:[A-Za-z]:\/|\/)/.test(clean) || !directory) return path.posix.normalize(clean);
  return path.posix.normalize(directory.replaceAll('\\', '/') + '/' + clean);
}

function readLineFormats(reader) {
  const count = reader.uint(1);
  if (count > 32) throw new DwarfError('too many DWARF line formats');
  return Array.from({ length: count }, () => [reader.leb(), reader.leb()]);
}

function readLinePaths(reader, unit) {
  const formats = readLineFormats(reader);
  const count = reader.leb();
  if (count > MAX_LINE_PATHS) throw new DwarfError('too many DWARF line paths');
  return Array.from({ length: count }, () => {
    let name;
    let directory = 0;
    for (const [content, form] of formats) {
      const value = readForm(reader, form, unit);
      if (content === 1) name = asString(value, unit);
      if (content === 2) directory = value;
    }
    return { name, directory };
  });
}

function lineFiles(unit) {
  const offset = unit.root.attributes.get(AT.statementList);
  const data = unit.sections.get('.debug_line');
  if (!data || !Number.isSafeInteger(offset)) return [];
  const { body, offsetSize } = contribution(new Reader(data, unit.little, offset));
  const version = body.uint(2);
  if (version < 2 || version > 5) return [];
  if (version === 5) body.take(2); // address and segment selector widths
  const size = body.uint(offsetSize);
  const header = new Reader(body.take(size), unit.little);
  header.take(version >= 4 ? 5 : 4); // instruction widths, statement default, line base and range
  const opcodeBase = header.uint(1);
  header.take(opcodeBase - 1);
  if (version === 5) {
    const lineUnit = { ...unit, offsetSize };
    const directories = readLinePaths(header, lineUnit).map(({ name }) => normalizeSource(unit.compDir, name));
    return readLinePaths(header, lineUnit).map(({ name, directory }) =>
      normalizeSource(directories[directory] ?? unit.compDir, name));
  }
  const directories = [unit.compDir];
  for (let directory = header.string(); directory; directory = header.string()) {
    if (directories.length >= MAX_LINE_PATHS) throw new DwarfError('too many DWARF line paths');
    directories.push(normalizeSource(unit.compDir, directory));
  }
  const files = [null];
  for (let name = header.string(); name; name = header.string()) {
    if (files.length >= MAX_LINE_PATHS) throw new DwarfError('too many DWARF line paths');
    const directory = header.leb();
    header.leb(); // timestamp
    header.leb(); // file size
    files.push(normalizeSource(directories[directory] ?? unit.compDir, name));
  }
  return files;
}

function inherited(node, attribute, byOffset) {
  let current = node;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (current.attributes.has(attribute)) return { value: current.attributes.get(attribute), node: current };
    current = byOffset.get(current.attributes.get(AT.specification) ?? current.attributes.get(AT.origin));
  }
  return { value: undefined, node };
}

function inheritedString(node, attribute, byOffset) {
  const entry = inherited(node, attribute, byOffset);
  return asString(entry.value, entry.node.unit);
}

const SCOPE_TAGS = new Set([TAG.subprogram, TAG.inline, TAG.class, TAG.structure, TAG.union, TAG.namespace]);

function qualifiedName(node, name, byOffset, includeUnit = true) {
  const scope = [];
  const declaration = byOffset.get(node.attributes.get(AT.specification));
  for (let parent = (declaration ?? node).parent; parent; parent = parent.parent) {
    if (SCOPE_TAGS.has(parent.tag)) {
      const scopeName = inheritedString(parent, AT.name, byOffset);
      if (scopeName) scope.unshift(scopeName);
    }
  }
  const external = inherited(node, AT.external, byOffset).value;
  if (includeUnit && !external && !scope.length && node.unit.compilationUnit) {
    scope.push(path.posix.basename(node.unit.compilationUnit));
  }
  scope.push(name);
  return scope.join('::');
}

function fixedAddress(node) {
  const value = node.attributes.get(AT.location);
  if (!Buffer.isBuffer(value) || value.length === 0) {
    return { address: null, reason: value === undefined ? 'no-location' : 'dynamic-location' };
  }
  const reader = new Reader(value, node.unit.little);
  const opcode = reader.uint(1);
  if (opcode === 0x03 && value.length === node.unit.addressSize + 1) {
    return { address: reader.uint(node.unit.addressSize), reason: null };
  }
  if (opcode === 0xa1 || opcode === 0xfb) { // DW_OP_addrx and DW_OP_GNU_addr_index
    const index = reader.leb();
    if (reader.pos === reader.end) {
      const address = indexedValue(node.unit, index, AT.addrBase, '.debug_addr', node.unit.addressSize);
      return { address, reason: null };
    }
  }
  return { address: null, reason: 'dynamic-location' };
}

function memberOffset(member) {
  const value = member.attributes.get(AT.memberLocation);
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (!Buffer.isBuffer(value) || value.length < 2 || value[0] !== 0x23) return null;
  try {
    const reader = new Reader(value, member.unit.little, 1);
    const offset = reader.leb();
    return reader.pos === reader.end && Number.isSafeInteger(offset) ? offset : null;
  } catch (error) {
    if (!(error instanceof DwarfError)) throw error;
    return null;
  }
}

const WRAPPER_TAGS = new Set([TAG.typedef, TAG.constant, TAG.volatile, TAG.restrict]);
const POINTER_TAGS = new Set([TAG.pointer, TAG.reference, TAG.rvalueReference]);
const STRUCT_KINDS = new Map([[TAG.class, 'class'], [TAG.structure, 'structure'], [TAG.union, 'union']]);
const INTEGER_ENCODINGS = new Map([[0x02, 'uint'], [0x05, 'int'], [0x06, 'int'], [0x07, 'uint'], [0x08, 'uint']]);
const COLUMN_MAJOR_LANGUAGES = new Set([0x07, 0x08, 0x0e, 0x22, 0x23, 0x2d]);

function scalarType(node, size) {
  const byteOrder = node.attributes.get(AT.endianity);
  if (byteOrder && byteOrder !== (node.unit.little ? 2 : 1)) return null;
  const encoding = node.attributes.get(AT.encoding);
  if (encoding === 0x04 && [4, 8].includes(size)) return 'float' + size * 8;
  const integer = INTEGER_ENCODINGS.get(encoding);
  return integer && [1, 2, 4].includes(size) ? integer + size * 8 : null;
}

function arrayDimensions(node) {
  if (node.attributes.has(AT.byteStride) || node.attributes.has(AT.bitStride) ||
    node.attributes.get(AT.ordering) === 1 || COLUMN_MAJOR_LANGUAGES.has(node.unit.root.attributes.get(AT.language))) {
    return null;
  }
  const dimensions = [];
  for (const child of node.children) {
    if (child.tag !== TAG.subrange || child.attributes.has(AT.byteStride) || child.attributes.has(AT.bitStride)) {
      return null;
    }
    const lower = child.attributes.has(AT.lowerBound) ? child.attributes.get(AT.lowerBound) : 0;
    const upper = child.attributes.get(AT.upperBound);
    const count = child.attributes.has(AT.count) ? child.attributes.get(AT.count) :
      Number.isSafeInteger(upper) ? upper - lower + 1 : null;
    if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(count) || count <= 0 ||
      !Number.isSafeInteger(lower + count - 1)) return null;
    dimensions.push({ lower, count });
  }
  return dimensions.length ? dimensions : null;
}

function makeLayoutResolver(byOffset) {
  const cache = new Map();
  const resolving = new Set();
  function resolve(offset) {
    const node = byOffset.get(offset);
    if (!node || resolving.has(offset) || resolving.size >= MAX_FIELD_DEPTH) {
      return { size: null, reason: 'unsupported-type' };
    }
    if (cache.has(offset)) return cache.get(offset);
    const attributes = node.attributes;
    const targetType = attributes.get(AT.type);
    const byteSize = attributes.get(AT.byteSize);
    const size = Number.isSafeInteger(byteSize) && byteSize > 0 ? byteSize : null;
    resolving.add(offset);
    let layout = { size, reason: 'unsupported-type' };
    if (WRAPPER_TAGS.has(node.tag)) {
      layout = resolve(targetType);
    } else if (node.tag === TAG.base) {
      const type = scalarType(node, size);
      if (type) layout = { type, size };
    } else if (node.tag === TAG.enumeration) {
      const underlying = resolve(targetType), enumSize = size ?? underlying.size;
      const type = underlying.type && /^(?:int|uint)/.test(underlying.type) && underlying.size === enumSize
        ? underlying.type : scalarType(node, enumSize);
      if (type && /^(?:int|uint)/.test(type)) layout = { type, size: enumSize };
    } else if (POINTER_TAGS.has(node.tag)) {
      layout = { size: size ?? node.unit.addressSize, reason: 'pointer' };
    } else if (STRUCT_KINDS.has(node.tag) && size !== null) {
      const name = asString(attributes.get(AT.name), node.unit);
      const members = node.children.filter(child => (child.tag === TAG.member || child.tag === TAG.inheritance) &&
        !child.attributes.get(AT.declaration)).map(member => ({ member, base: member.tag === TAG.inheritance }));
      layout = { size, members, kind: STRUCT_KINDS.get(node.tag),
        name: name && qualifiedName(node, name, byOffset, false) };
    } else if (node.tag === TAG.array) {
      const dimensions = arrayDimensions(node);
      const element = resolve(targetType);
      if (dimensions && element.size) {
        const packedSize = dimensions.reduce((total, { count }) => total * count, element.size);
        if (Number.isSafeInteger(packedSize) && (size === null || packedSize === size)) {
          layout = { size: packedSize, dimensions, element, kind: 'array' };
        }
      }
      if (!layout.dimensions) layout.reason = 'unsupported-array';
    }
    resolving.delete(offset);
    cache.set(offset, layout);
    return layout;
  }
  return resolve;
}

// A node stores its direct layout. Array elements are synthesized by index.
function variableNode(layout, row, resolve, ancestors = []) {
  const variable = { ...row, type: layout.type ?? null, size: layout.size, reason: layout.reason ?? null };
  const node = { row: variable };
  if (!layout.dimensions && !layout.members) return node;
  if (ancestors.includes(layout)) {
    variable.reason = 'unsupported-type';
    return node;
  }
  node.kind = layout.kind;
  if (!row.fieldPath) {
    variable.objectKind = layout.kind;
    variable.objectAddress = row.address;
  }
  const parents = [...ancestors, layout];
  if (layout.dimensions) {
    const [dimension, ...tail] = layout.dimensions;
    const stride = layout.size / dimension.count;
    const child = tail.length ? { ...layout, dimensions: tail, size: stride } : layout.element;
    node.count = dimension.count;
    node.at = index => {
      const name = '[' + (dimension.lower + index) + ']';
      return { ...variableNode(child, childRow(variable, name, index * stride), resolve, parents), name };
    };
    return node;
  }

  const members = layout.members;
  node.count = members.length;
  node.at = index => {
    const { member, base } = members[index];
    const child = resolve(member.attributes.get(AT.type));
    const name = base ? child.name : asString(member.attributes.get(AT.name), member.unit);
    const offset = layout.kind === 'union' ? 0 : memberOffset(member);
    const data = childRow(variable, name ? '.' + name : '', offset);
    const declarationFile = member.unit.files?.[member.attributes.get(AT.declFile)];
    if (declarationFile) data.declarationFile = declarationFile;
    let reason;
    if (member.attributes.has(AT.bitSize) || member.attributes.has(AT.bitOffset) ||
      member.attributes.has(AT.dataBitOffset)) reason = 'bit-field';
    else if (base && (offset === null || member.attributes.get(AT.virtuality))) reason = 'dynamic-location';
    else if (offset === null || offset >= layout.size || (child.size && offset + child.size > layout.size)) {
      reason = 'invalid-member-offset';
    }
    const field = reason ? { row: { ...data, address: null, type: child.type ?? null, size: child.size, reason } }
      : variableNode(child, data, resolve, parents);
    return { ...field, name: name || '匿名成员' };
  };
  if (!node.count) variable.reason = 'unsupported-type';
  return node;
}

function childRow(parent, suffix, offset) {
  return {
    ...parent,
    qualifiedName: parent.qualifiedName + suffix,
    fieldPath: parent.fieldPath + suffix,
    address: offset === null ? null : parent.address + offset
  };
}

function readDebugVariables(sections, little, { emit, onStorage, diagnostics }) {
  const bytes = sections.get('.debug_info');
  const abbrevBytes = sections.get('.debug_abbrev');
  if (!bytes?.length || !abbrevBytes?.length) return false;

  const reader = new Reader(bytes, little);
  const byOffset = new Map();
  const units = [];
  const abbrevCache = new Map();
  const budget = { abbreviations: 0, dies: 0 };
  function diagnose(code) {
    if (!diagnostics.includes(code)) diagnostics.push(code);
  }
  let unitCount = 0;
  while (reader.pos < reader.end) {
    unitCount += 1;
    if (unitCount > MAX_UNITS || budget.dies >= MAX_DIES || budget.abbreviations >= MAX_ABBREVIATIONS) {
      diagnose('dwarf-limit');
      break;
    }
    const offset = reader.pos;
    try {
      const { start, offsetSize, body } = contribution(reader);
      if (body.pos === body.end) continue;
      const version = body.uint(2);
      let addressSize;
      let abbreviationOffset;
      if (version === 4) {
        abbreviationOffset = body.uint(offsetSize);
        addressSize = body.uint(1);
      } else if (version === 5) {
        const unitType = body.uint(1);
        addressSize = body.uint(1);
        abbreviationOffset = body.uint(offsetSize);
        if (unitType !== 1 && unitType !== 3) {
          diagnose('unsupported-dwarf-unit');
          continue;
        }
      } else {
        diagnose('unsupported-dwarf-version');
        continue;
      }
      if (addressSize !== 4) {
        diagnose('unsupported-dwarf-address-width');
        continue;
      }
      const unit = { start, offsetSize, addressSize, sections, little };
      const abbreviations = readAbbreviations(abbrevBytes, abbreviationOffset, abbrevCache, budget);
      unit.nodes = readDieTree(body, unit, abbreviations, budget);
      unit.root = unit.nodes[0];
      unit.compDir = asString(unit.root.attributes.get(AT.compDir), unit);
      unit.compilationUnit = normalizeSource(unit.compDir, asString(unit.root.attributes.get(AT.name), unit));
      for (const node of unit.nodes) byOffset.set(node.offset, node);
      units.push(unit);
    } catch (error) {
      if (!(error instanceof DwarfError)) throw error;
      diagnose('unsupported-dwarf-unit');
      if (!(reader.pos > offset && reader.pos <= reader.end) || reader.pos - offset <= 12) break;
    }
  }

  const resolve = makeLayoutResolver(byOffset);
  for (const unit of units) {
    try {
      unit.files = lineFiles(unit);
    } catch (error) {
      if (!(error instanceof DwarfError)) throw error;
      unit.files = [];
      diagnose('unsupported-dwarf-line-table');
    }
  }
  for (const unit of units) {
    for (const node of unit.nodes) {
      if ((node.tag !== TAG.variable && node.tag !== TAG.parameter) || node.attributes.get(AT.declaration)) continue;
      try {
        const name = inheritedString(node, AT.name, byOffset);
        if (!name) continue;
        const linkage = inheritedString(node, AT.linkageName, byOffset) ??
          inheritedString(node, AT.mipsLinkageName, byOffset);
        const location = fixedAddress(node);
        onStorage(location.address, [name, linkage]);
        const file = inherited(node, AT.declFile, byOffset);
        const row = {
          name,
          qualifiedName: qualifiedName(node, name, byOffset),
          compilationUnit: unit.compilationUnit,
          declarationFile: file.node.unit.files?.[file.value] ?? file.node.unit.compilationUnit,
          fieldPath: '',
          address: location.address
        };
        const layout = resolve(inherited(node, AT.type, byOffset).value);
        emit(location.reason
          ? { row: { ...row, size: layout.size, type: layout.type ?? null, reason: location.reason } }
          : variableNode(layout, row, resolve));
      } catch (error) {
        if (!(error instanceof DwarfError)) throw error;
        diagnose('unsupported-dwarf-variable');
      }
    }
  }
  return units.length > 0;
}

module.exports = { readDebugVariables };
