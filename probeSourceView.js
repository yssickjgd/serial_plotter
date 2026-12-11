(function(root) {
    const connectionFields = {
        probeAdapter: 'probe-adapter', probeTarget: 'probe-target', probeSerial: 'probe-serial',
        probeSpeed: 'probe-speed'
    };
    const fields = { ...connectionFields, probeRate: 'probe-rate' };
    const S = root.SerialPlotter ??= {};
    const locationReason = {
        'type-required': '缺少变量的类型信息',
        'outside-ram': '位置超出可读 RAM 区间',
        'dynamic-location': '需要暂停目标并读取调试上下文',
        pointer: '指针解引用暂不可用',
        'bit-field': '位域暂不可用',
        ambiguous: '有多个同名位置'
    };
    const objectLabels = { structure: '结构体', class: 'C++ 类对象', array: '数组', union: '联合体' };
    const isSelectable = variable => variable.readable || variable.manualTypes?.length;
    class ProbeSourceView {
        constructor({ el, listen, selected, backend, save }) {
            Object.assign(this, { el, selected, backend, save });
            this.imports = new WeakMap();
            this.messages = new WeakMap();
            this.connectionMessages = new WeakMap();
            this.elfMessages = new WeakMap();
            this.pending = new WeakSet();
            this.restoreAttempts = new WeakMap();
            const choice = (id, options, Picker = S.ChannelPages.Choice) => {
                const input = el(id);
                return new Picker(input.ownerDocument, input, options);
            };
            this.targetPicker = choice('probe-target', {
                filterId: 'probe-target-search', filterLabel: '筛选 OpenOCD 目标', placeholder: '搜索或输入目标型号', allowCustom: true
            });
            this.serialPicker = choice('probe-serial', {
                filterId: 'probe-serial-search', filterLabel: '筛选探针序列号', placeholder: '搜索或输入探针序列号', allowCustom: true
            });
            this.available = new Map();
            this.variablePicker = choice('probe-variable', {
                filterId: 'probe-search', filterLabel: '筛选 ELF 变量', placeholder: '搜索当前目录的名称',
                loadPage: (catalog, page, current) => this.query(catalog, 'probe-variables', page, current),
                prepare: () => {
                    const selected = this.available.get(el('probe-variable').value);
                    this.available = new Map(selected ? [[selected.id, selected]] : []);
                },
                present: entry => this.variableChoice(entry)
            }, S.ChannelPages.PagedPathChoice);
            this.pickers = [this.targetPicker, this.serialPicker, this.variablePicker];
            listen(el('serial-config-dialog'), 'close', () => this.closeChoices());
            for (const [key, id] of Object.entries(fields)) {
                const report = Object.hasOwn(connectionFields, key) ? this.connectionMessage : this.message;
                listen(el(id), 'change', () => this.apply({ [key]: el(id).value }, this.selected(), report));
            }
            listen(el('probe-elf-browse'), 'click', () => el('probe-elf').click());
            listen(el('probe-elf-import'), 'click', () => this.importPath());
            listen(el('probe-elf-path'), 'keydown', event => {
                if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                this.importPath();
            });
            listen(el('probe-elf'), 'change', () => {
                const file = el('probe-elf').files[0];
                el('probe-elf').value = '';
                if (file) void this.inspect({ file });
            });
            listen(el('probe-refresh'), 'click', () => { void this.detect(); });
            listen(el('probe-variable'), 'change', () => this.renderType());
            listen(el('probe-add-variable'), 'click', () => this.add());
            listen(el('probe-add-address'), 'click', () => this.addAddress());
            el('probe-manual-type').replaceChildren(...Object.keys(S.WidgetConfig.probeScalarSizes).map(type => this.option(type, type)));
            listen(el('probe-channels'), 'click', event => {
                const button = event.target.closest?.('button[data-probe-channel]');
                const source = this.selected();
                if (button && source) this.apply({ probeVariables: source.settings.probeVariables.filter(
                    (_, index) => index !== Number(button.dataset.probeChannel)) });
            });
        }
        closeChoices() {
            for (const picker of this.pickers) picker.close();
        }
        editable(source) {
            return source?.settings.mode === 'probe' && this.backend()?.state === 'bound' &&
                !source.connected && !source.pending && !source.controlsLocked;
        }
        option(value, label) {
            const option = this.el('probe-variable').ownerDocument.createElement('option');
            option.value = value;
            option.textContent = label;
            return option;
        }
        message(source, text) {
            this.messages.set(source, text);
            this.sync(true);
        }
        connectionMessage(source, text) {
            this.connectionMessages.set(source, text);
            this.sync(true);
        }
        apply(changes, source = this.selected(), report = this.message) {
            if (!this.editable(source)) return false;
            try {
                this.save(source, { ...source.settings, ...S.WidgetConfig.normalizeProbeSettings({ ...source.settings, ...changes }) });
                this.sync(true);
                return true;
            } catch (error) {
                report.call(this, source, error.message);
                return false;
            }
        }
        elfMessage(source, text) {
            this.elfMessages.set(source, text);
            this.sync(true);
        }
        importPath() {
            const path = this.el('probe-elf-path').value.trim().replace(/^"(.*)"$/, '$1');
            if (path) void this.inspect({ path });
            else if (this.editable(this.selected())) this.elfMessage(this.selected(), '请输入 ELF 文件路径。');
        }
        async readCatalog(client, path, file) {
            const { payload } = await client.request({ cmd: 'probe-inspect', ...(path && { path }) },
                file ? new Uint8Array(await file.arrayBuffer()) : undefined, { timeout: 30000 });
            return JSON.parse(new TextDecoder().decode(payload));
        }
        activeCatalog() {
            const source = this.selected(), catalog = this.imports.get(source);
            return catalog?.fingerprint === source?.settings.probeFingerprint &&
                catalog?.session === this.backend()?.session ? catalog : null;
        }
        async query(catalog, cmd, fields, current) {
            const source = this.selected(), client = this.backend();
            const valid = () => current() && this.activeCatalog() === catalog && this.editable(source);
            const exclude = source.settings.probeVariables.map(variable => variable.id);
            let restored = false;
            while (valid()) {
                let packet;
                try {
                    packet = await client.request({ cmd, fingerprint: catalog.fingerprint, exclude, ...fields });
                } catch (error) {
                    if (!valid()) return;
                    if (restored || error.code !== 'probe-catalog-expired') throw error;
                    const { probeElfPath: path } = source.settings;
                    if (!path && !catalog.file) throw new Error('ELF 目录已失效，请重新导入。');
                    restored = true;
                    catalog.reload ??= this.readCatalog(client, path, path ? null : catalog.file)
                        .finally(() => { catalog.reload = null; });
                    const result = await catalog.reload;
                    if (result.fingerprint !== catalog.fingerprint) {
                        throw new Error('路径对应的 ELF 已变更。请核对固件后点击「导入」。');
                    }
                    continue;
                }
                if (!valid()) return;
                const result = JSON.parse(new TextDecoder().decode(packet.payload));
                if (!result.pending) return result;
                await new Promise(resolve => setTimeout(resolve, 0));
            }
        }
        async inspect({ file, path = '', restoring = false }) {
            const source = this.selected(), client = this.backend();
            if (!this.editable(source) || this.pending.has(source)) return;
            if (file && (!file.size || file.size > 16 * 1048576)) {
                this.elfMessage(source, '浏览导入的 ELF 文件须非空且不超过 16 MiB。');
                return;
            }
            const { settings } = source, session = client.session;
            const current = () => this.selected() === source && source.settings === settings &&
                this.editable(source) && client.session === session;
            this.pending.add(source);
            this.elfMessage(source, '正在读取 ELF…');
            try {
                const result = await this.readCatalog(client, path, file);
                if (!current()) return;
                if (restoring) {
                    if (result.fingerprint !== settings.probeFingerprint) {
                        this.elfMessage(source, '路径对应的 ELF 已变更。请核对固件后点击「导入」。');
                        return;
                    }
                } else {
                    const changed = settings.probeFingerprint !== result.fingerprint;
                    if (!this.apply({ probeElfPath: path, probeEndian: result.endian, probeRamRanges: result.ramRanges,
                        probeFingerprint: result.fingerprint, ...(changed && { probeVariables: [] }) }, source, this.elfMessage)) return;
                    this.el('probe-elf-path').value = path;
                }
                this.imports.set(source, { ...result, file, session });
                const name = file?.name || path.split(/[\\/]/).at(-1) || 'ELF';
                const incomplete = result.diagnostics?.some(code => code.startsWith('unsupported-dwarf') || code === 'dwarf-limit');
                this.elfMessage(source, name + (result.rootCount ? ' · 可按目录浏览或搜索' : ' · 无可浏览的变量') +
                    (incomplete ? ' · 部分 DWARF 调试信息无法解析' : ''));
            } catch (error) {
                if (current()) this.elfMessage(source, error.message);
            } finally { this.pending.delete(source); this.sync(true); }
        }
        restoreCatalog(source) {
            const { probeElfPath: path, probeFingerprint: fingerprint } = source.settings;
            if (!fingerprint || this.activeCatalog()) return;
            const previous = this.imports.get(source);
            const file = !path && previous?.fingerprint === fingerprint ? previous.file : null;
            if (!path && !file) return;
            const key = JSON.stringify([this.backend()?.session, path, fingerprint]);
            if (this.restoreAttempts.get(source) === key) return;
            this.restoreAttempts.set(source, key);
            void this.inspect({ path, file, restoring: true });
        }
        renderLists(source) {
            const { targets = [], devices = [] } = this.inventory ?? {};
            const probes = devices.filter(device => device.adapter === source.settings.probeAdapter);
            const serials = new Map(probes.filter(device => device.serial).map(device => [device.serial, device.label]));
            const unnumbered = [...new Set(probes.filter(device => !device.serial).map(device => device.label))];
            const status = this.el('probe-serial-status');
            status.textContent = unnumbered.length ? `已检测到 ${unnumbered.join('、')}，未读到可选序列号。` :
                this.inventory && !probes.length ? '未检测到当前类型的探针。' : '';
            status.hidden = !status.textContent;
            this.targetPicker.update(targets.map(target => [target, target]), source.settings.probeTarget,
                { blank: '请选择或输入目标' });
            this.serialPicker.update(Array.from(serials, ([serial, label]) => [serial, label ? serial + ' · ' + label : serial]),
                source.settings.probeSerial, { blank: '自动选择（单探针）' });
        }
        renderStatus(source) {
            this.el('probe-refresh').disabled = !this.editable(source) || this.pending.has(source) || Boolean(this.probeScan?.running);
            const detection = this.el('probe-detection-status');
            detection.textContent = this.connectionMessages.get(source) ?? '';
            detection.hidden = !detection.textContent;
            this.el('probe-status').textContent = this.backend()?.state !== 'bound' ? '登录本地后端后可使用调试探针。' :
                this.messages.get(source) || '变量按添加顺序进入 CH00001、CH00002 等通道。直接读取采用主机观测时间。';
        }
        async detect(announce = true) {
            const source = this.selected(), client = this.backend();
            if (!this.editable(source) || this.pending.has(source) || this.probeScan?.running) return;
            const session = client.session;
            const scan = this.probeScan = { running: true };
            const current = () => this.probeScan === scan && client.session === session && client.state === 'bound';
            if (announce) this.connectionMessages.set(source, '正在检测…');
            this.renderStatus(source);
            try {
                const { header } = await client.request({ cmd: 'probe-list', settings: source.settings });
                if (!current()) return;
                this.inventory = header;
                const selected = this.selected();
                if (selected?.settings.mode === 'probe') this.renderLists(selected);
                const { runtime, devices = [] } = header;
                if (announce) this.connectionMessages.set(source, [runtime ? `OpenOCD ${runtime.version}` : '首次连接时准备 OpenOCD',
                    devices.length ? devices.map(device => device.label).join('、') : '未检测到 USB 探针'].join(' · '));
            } catch (error) {
                if (announce && current()) this.connectionMessages.set(source, error.message);
            } finally {
                scan.running = false;
                const selected = this.selected();
                if (current() && selected?.settings.mode === 'probe') this.renderStatus(selected);
            }
        }
        async add() {
            const source = this.selected(), variable = this.available.get(this.el('probe-variable').value);
            if (!variable || !this.editable(source) || this.pending.has(source)) return;
            const { settings } = source;
            const remaining = S.WidgetConfig.probeVariableLimit - settings.probeVariables.length;
            if (!remaining || settings.probeVariables.some(item => item.id === variable.id)) return;
            const fallbackType = this.el('probe-type').value;
            let members = [variable];
            if (variable.aggregatePath) {
                const catalog = this.activeCatalog();
                const current = () => this.selected() === source && source.settings === settings && this.editable(source);
                this.pending.add(source);
                this.message(source, '正在查找对象的可读成员…');
                try {
                    const result = await this.query(catalog, 'probe-members', { path: variable.aggregatePath, limit: remaining }, current);
                    if (!result) return;
                    if (result.overflow) {
                        this.message(source, `剩余 ${remaining} 个采集通道，请展开对象并选择部分成员。`);
                        return;
                    }
                    members = result.variables;
                    if (!members.length) {
                        this.message(source, '该对象没有尚未添加的可读成员。');
                        return;
                    }
                } catch (error) {
                    if (current()) this.message(source, error.message);
                    return;
                } finally {
                    this.pending.delete(source);
                    this.sync(true);
                }
                if (!current()) return;
                this.messages.delete(source);
            }
            if (!members.every(item => item.type || fallbackType)) return;
            const channels = members.map(({ id, address, type, qualifiedName, name, compilationUnit, fieldPath }) =>
                ({ id, address, type: type ?? fallbackType, name: qualifiedName ?? name, compilationUnit, fieldPath }));
            if (this.apply({ probeVariables: [...settings.probeVariables, ...channels] })) {
                this.variablePicker.clearSelection();
                this.renderType();
            }
        }
        addAddress() {
            const source = this.selected();
            if (!this.editable(source)) return;
            const input = this.el('probe-manual-address').value.trim();
            const address = /^(?:0x[\da-f]+|\d+)$/i.test(input) ? Number(input) : NaN;
            const type = this.el('probe-manual-type').value, width = S.WidgetConfig.probeScalarSizes[type];
            const ranges = source.settings.probeRamRanges;
            const usable = ranges.length ? ranges : [{ start: 0x20000000, end: 0x40000000 }];
            if (!Number.isSafeInteger(address) || !width || !usable.some(range => address >= range.start && address + width <= range.end)) {
                this.message(source, '变量地址或宽度超出 RAM 区间');
                return;
            }
            const hex = '0x' + address.toString(16), name = this.el('probe-manual-name').value.trim() || hex;
            if (this.apply({ probeVariables: [...source.settings.probeVariables, { id: 'manual:' + hex + ':' + type, name, type, address }] })) {
                this.el('probe-manual-address').value = this.el('probe-manual-name').value = '';
            }
        }
        renderType() {
            const source = this.selected(), variable = this.available?.get(this.el('probe-variable').value);
            const options = variable?.type ? [] : variable?.manualTypes ?? [];
            const remaining = S.WidgetConfig.probeVariableLimit - source.settings.probeVariables.length;
            const assigned = source.settings.probeVariables.some(item => item.id === variable?.id);
            this.el('probe-type-wrap').hidden = !options.length;
            this.el('probe-type').replaceChildren(...options.map(type => this.option(type, type)));
            const detail = this.el('probe-variable-detail');
            detail.textContent = [variable?.declarationFile, variable?.size && `${variable.size} B`,
                assigned && '已添加到采集通道',
                variable?.reason && (locationReason[variable.reason] ?? '没有可持续读取的定址标量')].filter(Boolean).join(' · ');
            detail.hidden = !detail.textContent;
            const add = this.el('probe-add-variable');
            add.textContent = variable?.aggregatePath ? '添加全部可读成员' : '添加到采集通道';
            add.disabled = !this.editable(source) || this.pending.has(source) || !remaining ||
                assigned || !(variable?.aggregatePath || variable && isSelectable(variable));
        }
        variableChoice({ name, variable, aggregatePath }) {
            const id = aggregatePath ? 'object:' + JSON.stringify(aggregatePath) : variable.id;
            this.available.set(id, aggregatePath ? { ...variable, id, aggregatePath } : variable);
            const fullName = variable.qualifiedName ?? variable.name;
            const suffix = aggregatePath ? ' · ' + objectLabels[variable.objectKind] :
                (variable.address == null ? '' : ' · 0x' + variable.address.toString(16)) +
                (variable.type ? ' · ' + variable.type : '');
            const assigned = this.selected().settings.probeVariables.some(item => item.id === id);
            const marker = assigned ? ' · 已添加' : '';
            return [id, fullName + suffix + marker, { label: name + suffix + marker }];
        }
        renderVariables() {
            const catalog = this.activeCatalog();
            if (this.variablePicker.updateCatalog(catalog)) this.available = new Map();
            this.variablePicker.setDisabled(!catalog || !this.canEdit || this.busy);
            this.renderType();
        }
        sync(force = false) {
            const source = this.selected();
            if (source?.settings.mode !== 'probe') { this.closeChoices(); return; }
            const client = this.backend(), session = client?.state === 'bound' ? client.session : null;
            if (session !== this.inventorySession) {
                this.inventorySession = session;
                this.inventory = null;
                this.probeScan = null;
                force = true;
            }
            const { settings } = source, editable = this.editable(source), busy = this.pending.has(source);
            if (!force && this.source === source && this.settings === settings && this.canEdit === editable && this.busy === busy) return;
            if (this.source !== source) {
                this.closeChoices();
                for (const picker of this.pickers) { picker.filter.value = ''; picker.page = 0; }
                this.variablePicker.resetDirectory();
                this.el('probe-variable').value = '';
            } else if (this.settings.probeAdapter !== settings.probeAdapter) {
                this.serialPicker.close();
                this.serialPicker.filter.value = ''; this.serialPicker.page = 0;
            }
            if (this.source !== source || this.settings?.probeElfPath !== settings.probeElfPath)
                this.el('probe-elf-path').value = settings.probeElfPath;
            Object.assign(this, { source, settings, canEdit: editable, busy });
            for (const [key, id] of Object.entries(fields)) {
                const field = this.el(id);
                field.value = settings[key] ?? '';
                field.disabled = !editable;
            }
            this.targetPicker.setDisabled(!editable);
            this.serialPicker.setDisabled(!editable);
            for (const id of ['probe-elf', 'probe-elf-path', 'probe-elf-browse', 'probe-elf-import', 'probe-type',
                'probe-manual-name', 'probe-manual-address', 'probe-manual-type', 'probe-add-address'])
                this.el(id).disabled = !editable || busy;
            const { ownerDocument } = this.el('probe-channels');
            this.el('probe-channels').replaceChildren(...settings.probeVariables.map((variable, index) => {
                const row = ownerDocument.createElement('div'), label = ownerDocument.createElement('span'),
                    button = ownerDocument.createElement('button');
                row.className = 'connection-config-fields';
                label.textContent = S.formatChannelId(index) + ' · ' + variable.name;
                label.title = variable.type + ' · 0x' + variable.address.toString(16);
                button.type = 'button';
                button.className = 'btn btn-secondary';
                button.dataset.probeChannel = String(index);
                button.disabled = !editable;
                button.textContent = '移除';
                button.setAttribute('aria-label', '移除 ' + variable.name);
                row.append(label, button);
                return row;
            }));
            const elfStatus = this.el('probe-elf-status');
            elfStatus.textContent = this.elfMessages.get(source) ?? '';
            elfStatus.hidden = !elfStatus.textContent;
            this.renderStatus(source);
            this.renderLists(source);
            this.renderVariables();
            if (editable && !this.probeScan) void this.detect(false);
            if (editable && !busy && this.el('serial-config-dialog').open) this.restoreCatalog(source);
        }
    }
    S.ProbeSourceView = ProbeSourceView;
})(globalThis);
