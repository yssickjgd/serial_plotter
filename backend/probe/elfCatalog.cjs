const { createHash } = require('node:crypto');
const { ChannelPages } = require('../../channelPages.js');

const pageSize = 40;
const scanSize = 2048;
// Reserve ranks 0 and 1 for full names and give both prefix matches priority over substrings.
const partialMatchRanks = [2, 4, 3, 5, 6];
const dictionary = new Intl.Collator('zh-CN');
const compare = (a, b) => a.rank - b.rank || dictionary.compare(a.name, b.name) || a.order - b.order;
const folded = name => name.normalize('NFC').toLocaleLowerCase();

function searchPage(results, total) {
  const page = results.slice(0, pageSize);
  const { rank, name, order } = page.at(-1) ?? {};
  return { entries: page.map(result => result.entry), total,
    next: results.length > pageSize ? { rank, name, order } : null };
}

function directory(name = '') {
  const items = [], scopes = new Map();
  return { name, items, scopes, get count() { return items.length; }, at: index => items[index] };
}

function identity(origin, row) {
  return JSON.stringify([origin, row.compilationUnit, row.qualifiedName]);
}

class ElfCatalog {
  constructor(info, roots, containsRange) {
    this.info = info;
    this.containsRange = containsRange;
    this.roots = roots;
    this.tree = directory();
    const identities = new Map();
    for (const node of roots) {
      const key = identity(node.origin, node.row);
      const duplicates = identities.get(key) ?? [];
      duplicates.push(node);
      identities.set(key, duplicates);
    }
    for (const duplicates of identities.values()) {
      if (duplicates.length === 1) continue;
      duplicates.forEach((node, index) => {
        node.duplicate = index + 1;
        node.row.reason = 'ambiguous';
        node.row.manualTypes = [];
        node.count = 0;
      });
    }
    for (const node of roots) {
      const components = node.row.qualifiedName.split('::'), name = components.pop();
      node.name = name;
      if (!node.count && !this.selectable(node.row)) continue;
      let scope = this.tree;
      for (const component of components) {
        let index = scope.scopes.get(component);
        if (index === undefined) {
          index = scope.items.length;
          scope.scopes.set(component, index);
          scope.items.push(directory(component));
        }
        scope = scope.at(index);
      }
      scope.items.push(node);
    }
    info.rootCount = this.tree.count;
    info.snapshotAddress = roots.find(({ row }) => row.address != null &&
      (row.name === 'serialplot_probe_ring' || row.name === 'probe_test_snapshot'))?.row.address ?? null;
  }

  reason(row) {
    return row.reason ?? (this.containsRange(this.info.ramRanges, row.address, row.size) ? null : 'outside-ram');
  }

  selectable(row) {
    const reason = this.reason(row);
    return reason === null || reason === 'type-required';
  }

  variable(node, origin) {
    const { row, duplicate } = node;
    const base = createHash('sha256').update(identity(origin, row)).digest('hex').slice(0, 32);
    const reason = this.reason(row);
    return { ...row, id: duplicate ? base + '-' + duplicate : base, reason, readable: reason === null,
      manualTypes: row.manualTypes ?? [] };
  }

  resolve(path) {
    let node = this.tree, origin;
    const names = [];
    for (const index of path) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= node.count || !node.at) {
        throw new Error('ELF 变量目录不存在');
      }
      node = node.at(index);
      origin ??= node.origin;
      names.push(node.name);
    }
    return { node, origin, names };
  }

  entry(node, origin, path) {
    const { name } = node, key = path.at(-1);
    if (node.count) return { name, folder: true, key, path };
    return { name, variable: this.variable(node, origin), key };
  }

  *walk(node, origin) {
    const stack = [{ node, origin, index: 0 }];
    while (stack.length) {
      const current = stack.at(-1);
      if (current.index === 0) yield current;
      if (current.index >= (current.node.count ?? 0)) {
        stack.pop();
        continue;
      }
      const child = current.node.at(current.index++);
      stack.push({ node: child, origin: current.origin, index: 0 });
    }
  }

  *leaves() {
    for (const root of this.roots) {
      for (const { node, origin } of this.walk(root, root.origin)) {
        if (!node.count) yield this.variable(node, origin);
      }
    }
  }

  page({ path = [], query = '', offset = 0, after = null, exclude = [] }) {
    if (query) return this.search(path, query, after, exclude);
    this.searchScan = null;
    const { node, names, origin } = this.resolve(path), total = node.count ?? 0;
    const entries = [];
    for (let index = offset; index < Math.min(total, offset + pageSize); index++) {
      const child = node.at(index);
      entries.push(this.entry(child, origin ?? child.origin, [...path, index]));
    }
    const aggregate = node.kind && total ? this.variable(node, origin) : null;
    return { entries, total, names, aggregate };
  }

  search(path, input, after, exclude) {
    const query = input.trim().normalize('NFC'), lower = folded(query);
    const key = JSON.stringify([path, query, after, exclude]);
    if (this.searchScan?.key !== key) {
      this.searchScan = { key, ...this.resolve(path), excluded: new Set(exclude), index: 0, total: 0, best: [] };
    }
    const scan = this.searchScan;
    for (let work = 0; work < scanSize; work++) {
      if (scan.index >= (scan.node.count ?? 0)) {
        this.searchScan = null;
        return { ...searchPage(scan.best, scan.total), names: scan.names };
      }
      const order = scan.index++;
      const child = scan.node.at(order), name = child.name;
      const normalized = name.normalize('NFC');
      const match = ChannelPages.matchRank([normalized], query, lower);
      if (match < 0) continue;
      const rank = normalized === query ? 0 : folded(normalized) === lower ? 1 : partialMatchRanks[match];
      const entry = this.entry(child, scan.origin ?? child.origin, [...path, order]);
      if (scan.excluded.has(entry.variable?.id)) continue;
      scan.total++;
      const candidate = { rank, name, order, entry };
      if (after && compare(candidate, after) <= 0 ||
          scan.best.length > pageSize && compare(candidate, scan.best.at(-1)) >= 0) continue;
      let start = 0, end = scan.best.length;
      while (start < end) {
        const middle = Math.floor((start + end) / 2);
        if (compare(candidate, scan.best[middle]) < 0) end = middle;
        else start = middle + 1;
      }
      scan.best.splice(start, 0, candidate);
      if (scan.best.length > pageSize + 1) scan.best.pop();
    }
    return { pending: true };
  }

  members(path, exclude, limit) {
    const key = JSON.stringify([path, exclude, limit]);
    if (this.memberScan?.key !== key) {
      const { node, origin } = this.resolve(path);
      if (!node.kind) throw new Error('请选择一个 ELF 对象');
      this.memberScan = { key, iterator: this.walk(node, origin), excluded: new Set(exclude), variables: [] };
    }
    const scan = this.memberScan;
    for (let work = 0; work < scanSize; work++) {
      const next = scan.iterator.next();
      if (next.done) {
        this.memberScan = null;
        return { variables: scan.variables };
      }
      const { node, origin } = next.value;
      if (node.count || this.reason(node.row) !== null) continue;
      const variable = this.variable(node, origin);
      if (scan.excluded.has(variable.id)) continue;
      if (scan.variables.length === limit) {
        this.memberScan = null;
        return { overflow: true };
      }
      scan.variables.push(variable);
    }
    return { pending: true };
  }
}

module.exports = { ElfCatalog };
