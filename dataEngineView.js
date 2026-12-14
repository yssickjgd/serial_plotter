/** Global parsing drafts and channel editing remain available in an empty workspace. */
(function(root) {
    const fieldPathIndices = path => path.match(/(?<!\\)\[\d+\]/g) ?? [];
    function fieldPathWithIndices(template, indices) {
        let index = 0;
        return template.replace(/(?<!\\)\[0\]/g, () => indices[index++]);
    }
    function mappingCatalogField(fields, mapping) {
        return fields.find(item => item.messageId === mapping.messageId &&
            (mapping.fieldId ? item.field.id === mapping.fieldId : item.path.test(mapping.path)));
    }
    function mappingDisplayPath(field, mapping) {
        return field ? fieldPathWithIndices(field.displayPath, fieldPathIndices(mapping.path)) : mapping.path;
    }
    function editMapping(mappings, mapping, remove) {
        const index = mappings.findIndex(item => item.channel === mapping.channel && item.messageId === mapping.messageId &&
            (item.protocolId ?? mapping.protocolId) === mapping.protocolId);
        if (index < 0) return remove ? mappings : [...mappings, mapping];
        if (!remove && mappings[index].fieldId === mapping.fieldId && mappings[index].path === mapping.path) return mappings;
        const next = [...mappings];
        next.splice(index, 1, ...(remove ? [] : [mapping]));
        return next;
    }

    class DataEngineView {
        constructor({ document, engine, controller, onChange = () => {}, onApply = () => {}, onTabChange = () => {}, onProtocolOpen, onProtocolClose, onSampleProgress, onSaveProtocolDraft, onSettingsAction, getSourceName, getProtocolReferences = () => [], getPendingSourceSettings = () => [], checkDraftNames }) {
            Object.assign(this, { document, engine, controller, onChange, onApply, getProtocolReferences, getPendingSourceSettings });
            this.listeners = []; this.mappingPage = 0; this.binding = false;
            this.rebuildDrafts = new WeakMap(); this.applications = new WeakMap();
            this.arrayIds = { dataType: 'data-type', endianness: 'endianness', channelsCount: 'channels-count',
                enableHeader: 'chk-header', headerHex: 'frame-header', enableFooter: 'chk-footer', footerHex: 'frame-footer', enableChecksum: 'chk-checksum' };
            this.draft = JSON.parse(JSON.stringify(engine.config.draft ?? engine.serialize())); this.draft.draft = null;
            this.timeoutIds = { idleTimeouts: 'engine-idle-timeout', rawIdleTimeouts: 'engine-raw-idle-timeout' };
            const view = this.el('data-engine'), tabs = [...view.querySelectorAll('.tab-btn')];
            const tabBar = tabs[0].parentNode;
            const desktop = document.defaultView?.matchMedia?.('(min-width: 1680px)');
            tabBar.setAttribute('role', 'tablist');
            const selectTab = button => {
                const overview = Boolean(desktop?.matches);
                view.classList.toggle('engine-overview', overview);
                tabBar.hidden = overview;
                for (const tab of tabs) {
                    const selected = tab === button, panel = this.el(tab.dataset.tab);
                    tab.classList.toggle('active', selected); tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
                    panel.classList.toggle('active', selected); panel.hidden = !overview && !selected;
                    panel.setAttribute('role', overview ? 'region' : 'tabpanel');
                    panel.setAttribute('aria-labelledby', overview ? `${panel.id}-heading` : tab.id);
                }
                onTabChange(button.dataset.tab);
            };
            for (const [index, button] of tabs.entries()) {
                button.id = index === 0 ? 'engine-tab-communication' : `engine-tab-${index - 1}`;
                button.setAttribute('role', 'tab'); button.setAttribute('aria-controls', button.dataset.tab);
                this.listen(button, 'click', () => selectTab(button));
                this.listen(button, 'keydown', event => {
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                    event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                        : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
                    selectTab(tabs[next]); tabs[next].focus?.();
                });
            }
            selectTab(tabs[1]);
            this.listen(desktop, 'change', () => {
                const focused = document.activeElement;
                const focusedPanel = focused?.closest('.tab-content');
                let tab = tabs.find(button => button.classList.contains('active'));
                if (!desktop.matches) {
                    tab = tabs.find(button => button.dataset.tab === focusedPanel?.id) ?? tab;
                }
                selectTab(tab);
                if (desktop.matches && tabBar.contains(focused)) this.el(`${tab.dataset.tab}-heading`).focus({ preventScroll: true });
                if (!desktop.matches && focused?.classList.contains('engine-pane-heading')) tab.focus({ preventScroll: true });
            });
            this.channels = new root.SerialPlotter.EngineChannelView({ document, root: this.el('engine-channel-panel'), controller,
                capture: engine.service, manualMetadata: true, getChannels: capture => this.channelManagementEntries(capture),
                checkDraftNames, onDraft: () => this.status(), onChange: () => this.changedChannels() });
            this.editor = new root.SerialPlotter.ProtocolEditorView({ document, root: this.el('protocol-editor-host'),
                embedded: true, onOpen: onProtocolOpen, onSampleProgress,
                onClose: () => {
                    onProtocolClose?.();
                    if (!this.disposed) this.renderMappings();
                },
                onSaveDraft: onSaveProtocolDraft, getSourceName,
                getProtocol: () => this.currentProtocol(), getProtocols: () => this.draft.protocols,
                getWorkerPool: () => this.engine.service.workerPool,
                onLibraryChange: (schemas, selectedId) => this.updateProtocolLibrary(schemas, selectedId),
                getReferences: id => this.protocolReferences(id),
                getEditorState: () => this.engine.config.editorState ?? {},
                onEditorState: state => {
                    const saved = JSON.parse(JSON.stringify(state));
                    this.engine.config.editorState = saved; this.draft.editorState = JSON.parse(JSON.stringify(saved));
                    if (this.engine.config.draft) this.engine.config.draft.editorState = JSON.parse(JSON.stringify(saved));
                    this.onChange();
                },
                onDraft: schema => {
                    if (!this.disposed && this.draft.protocols.some(item => item.id === schema.id)) {
                        this.replaceProtocol(schema); this.markDraft();
                    }
                },
                onApply: async schema => {
                    if (this.disposed || !this.draft.protocols.some(item => item.id === schema.id)) throw new Error('协议已删除或不存在，请重新选择协议');
                    this.replaceProtocol(schema); this.draft.protocolId = schema.id; await this.apply();
                } });
            this.listen(this.el('serial-config-dialog'), 'close', () => this.mappingPickers?.forEach(picker => picker.close()));
            for (const id of ['engine-mode', 'engine-protocol', 'engine-sync-rate', ...Object.values(this.timeoutIds), ...Object.values(this.arrayIds)])
                this.listen(this.el(id), 'change', () => { if (!this.binding) {
                    if (id === 'engine-mode') {
                        this.collectTimeouts();
                        this.draft.mode = this.el('engine-mode').value;
                        this.renderTimeouts();
                    }
                    this.collect(); this.markDraft(); this.syncVisibility();
                    if (id === 'engine-protocol' || id === 'engine-mode') this.renderMappings();
                } });
            this.listen(this.el('rebuild-history'), 'change', () => {
                this.rebuildDrafts.set(this.engine, this.el('rebuild-history').checked);
                this.status();
            });
            this.listen(this.el('engine-validate'), 'click', () => onSettingsAction(true));
            this.listen(this.el('engine-apply'), 'click', () => onSettingsAction(false));
            this.listen(this.el('engine-protocol-edit'), 'click', () => this.editor.open(this.currentProtocol() ?? this.draft.protocols[0]));
            this.render();
        }
        el(id) { return this.document.getElementById(id); }
        setEngine(engine) {
            if (engine === this.engine) return;
            this.applyRevision = (this.applyRevision ?? 0) + 1;
            this.editor.close();
            this.engine = engine; this.mappingPage = 0;
            this.draft = JSON.parse(JSON.stringify(engine.config.draft ?? engine.serialize()));
            this.draft.draft = null;
            this.channels.setCapture(engine.service);
            this.el('engine-apply').disabled = this.applications.has(engine);
            this.render();
        }
        listen(node, name, callback) { node?.addEventListener(name, callback); this.listeners.push(() => node?.removeEventListener(name, callback)); }
        node(tag, text, className) { const node = this.document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; }
        currentProtocol() { return this.draft.protocols.find(p => p.id === this.draft.protocolId); }
        updateProtocolLibrary(schemas, selectedId) {
            if (this.disposed) return;
            if (!Array.isArray(schemas) || schemas.some(schema => !schema || typeof schema.id !== 'string') ||
                new Set(schemas.map(schema => schema.id)).size !== schemas.length) throw new Error('协议库编号无效或重复');
            this.draft.protocols = JSON.parse(JSON.stringify(schemas));
            this.draft.protocolId = this.draft.protocols.some(schema => schema.id === selectedId) ? selectedId : null;
            this.renderProtocols(); this.renderMappings(); this.markDraft();
        }
        protocolReferences(protocolId) {
            return [...this.draft.mappings.filter(mapping => mapping.protocolId === protocolId ||
                mapping.protocolId === undefined && this.draft.protocols.find(schema => schema.id === protocolId)?.messages.some(message => message.id === mapping.messageId))
                .map(mapping => ({ kind: 'mapping', id: mapping.fieldId ?? mapping.path,
                    label: `${root.SerialPlotter.formatChannelId(mapping.channel)} ← ${mapping.messageId} · ${mapping.path}` })),
            ...this.getProtocolReferences(protocolId)];
        }
        replaceProtocol(schema) {
            const index = this.draft.protocols.findIndex(p => p.id === schema.id);
            if (index < 0) this.draft.protocols.push(schema); else this.draft.protocols[index] = schema;
            this.renderProtocols();
        }
        renderProtocols() {
            const select = this.el('engine-protocol');
            select.replaceChildren(...this.draft.protocols.map(schema => { const option = this.node('option', schema.name ?? schema.id); option.value = schema.id; return option; }));
            if (!this.draft.protocolId) {
                const empty = this.node('option', this.draft.protocols.length ? '请选择协议' : '协议库为空，请新建或添加模板');
                empty.value = ''; select.append(empty);
            }
            select.value = this.draft.protocolId ?? '';
            this.el('engine-protocol-edit').disabled = false;
        }
        render() {
            this.binding = true; this.el('engine-mode').value = this.draft.mode;
            this.renderTimeouts();
            for (const [key, id] of Object.entries(this.arrayIds)) {
                const input = this.el(id); if (input.type === 'checkbox') input.checked = this.draft.array[key]; else input.value = this.draft.array[key];
            }
            this.el('engine-sync-rate').value = this.draft.synchronization.sampleRate;
            this.el('rebuild-history').checked = this.rebuildHistoryDraft();
            this.renderProtocols(); this.syncVisibility(); this.renderMappings(); this.binding = false;
            this.syncInputKind();
        }
        syncInputKind() {
            const audio = Boolean(this.engine.audioInput);
            const probe = this.engine.numericInputKind === 'probe';
            this.el('engine-audio-hint').hidden = !audio || probe;
            this.el('probe-direct-fields').hidden = !probe;
            this.el('probe-acquisition').hidden = !probe;
            this.el('engine-byte-parsing').hidden = audio;
            this.el('engine-raw-idle-settings').hidden = audio;
            this.el('engine-applied-mode').textContent = probe ? '调试探针 · 变量' : audio ? '麦克风 · PCM' : this.engine.mode;
            this.status();
        }
        renderTimeouts() {
            for (const [key, id] of Object.entries(this.timeoutIds)) this.el(id).value = this.draft[key][this.draft.mode];
        }
        collectTimeouts() {
            for (const [key, id] of Object.entries(this.timeoutIds)) this.draft[key][this.draft.mode] = this.el(id).value;
        }
        collect() {
            this.draft.mode = this.el('engine-mode').value;
            this.collectTimeouts();
            for (const [key, id] of Object.entries(this.arrayIds)) {
                const input = this.el(id); this.draft.array[key] = input.type === 'checkbox' ? input.checked : input.value;
            }
            this.draft.protocolId = this.el('engine-protocol').value || null;
            this.draft.synchronization.sampleRate = Number(this.el('engine-sync-rate').value);
            return this.draft;
        }
        syncVisibility() {
            this.el('engine-residual-timeout-settings').hidden = this.draft.mode === 'Raw_Data';
            this.el('engine-raw-mode').textContent = { Raw_Data: '原生数据', Data_Array: '数组', Self_Defined_Frame: '自定义帧' }[this.draft.mode];
            this.el('engine-array-settings').hidden = this.draft.mode !== 'Data_Array';
            this.el('engine-protocol-settings').hidden = this.draft.mode !== 'Self_Defined_Frame';
            this.el('engine-protocol-mappings').hidden = this.draft.mode !== 'Self_Defined_Frame';
            this.el('engine-synchronization').hidden = this.draft.mode !== 'Self_Defined_Frame';
            this.el('header-config').hidden = !this.draft.array.enableHeader;
            this.el('footer-config').hidden = !this.draft.array.enableFooter;
        }
        markDraft() {
            this.draftRevision = (this.draftRevision ?? 0) + 1;
            this.engine.config.draft = JSON.parse(JSON.stringify({ ...this.draft, draft: null }));
            this.status(); this.onChange();
        }
        prepareApply() {
            if (this.draft.mode === 'Self_Defined_Frame' && this.draft.editorState?.navigation?.[this.draft.protocolId]?.unfinishedJson)
                throw new Error('请先在协议编辑器中修正 JSON 草稿');
            const settings = JSON.parse(JSON.stringify({ ...this.collect(), draft: null }));
            let required = Number(this.engine.globals.channelsCount);
            if (settings.mode === 'Data_Array') required = Math.max(required, Number(settings.array.channelsCount));
            for (const mapping of settings.mappings) required = Math.max(required, mapping.channel + 1);
            const expansion = this.controller.prepareRawChannelExpansion(required, this.engine.service);
            return { settings, expansion };
        }
        validate() {
            const { settings, expansion } = this.prepareApply();
            return root.SerialPlotter.preflightDataEngine(settings, expansion?.globals ?? this.engine.globals,
                { memoryLimitBytes: this.engine.service.memory.limitBytes }).normalized;
        }
        pendingParsingFields() {
            const { config } = this.engine, draft = config.draft;
            if (!draft || this.engine.audioInput) return [];
            if (this.pendingParsing?.config === config && this.pendingParsing.draft === draft) return this.pendingParsing.items;
            const items = [];
            if (draft.mode !== config.mode) items.push('解析方式');
            const labels = { dataType: '数据类型', endianness: '字节顺序', channelsCount: '采样通道数',
                enableHeader: '启用帧首匹配', headerHex: '帧首字节序列', enableFooter: '启用帧尾匹配',
                footerHex: '帧尾字节序列', enableChecksum: '启用末尾和校验' };
            for (const [key, label] of Object.entries(labels)) {
                if (String(draft.array[key]) !== String(config.array[key])) items.push(label);
            }
            for (const [key, label] of [['idleTimeouts', '解析残帧超时'], ['rawIdleTimeouts', '原始记录空闲间隔']]) {
                for (const mode of Object.keys(draft[key])) {
                    if (String(draft[key][mode]) !== String(config[key][mode])) items.push(mode + ' ' + label);
                }
            }
            if (draft.protocolId !== config.protocolId) items.push('当前协议');
            if (JSON.stringify(draft.protocols) !== JSON.stringify(config.protocols)) items.push('协议模板');
            if (JSON.stringify(draft.mappings) !== JSON.stringify(config.mappings)) items.push('字段映射');
            if (draft.synchronization.sampleRate !== config.synchronization.sampleRate) items.push('因果同步采样率');
            const expiry = draft.synchronization.expiry, previousExpiry = config.synchronization.expiry;
            for (const index of new Set([...Object.keys(expiry), ...Object.keys(previousExpiry)])) {
                if (expiry[index] !== previousExpiry[index]) items.push(root.SerialPlotter.formatChannelId(Number(index)) + ' 样点有效期');
            }
            this.pendingParsing = { config, draft, items };
            return items;
        }
        status(text = '', error = false) {
            const status = this.el('engine-status'), items = [...this.pendingParsingFields()];
            if (this.rebuildHistoryDraft() !== this.engine.globals.rebuildHistory) items.push('重建历史数据');
            const fields = items.concat(this.channels.pendingMetadataLabels(), this.getPendingSourceSettings(this.engine));
            const pending = fields.length ? '待应用草稿 · ' + fields.join('、') : '';
            const nameError = this.channels.firstMetadataNameError();
            status.textContent = [text || nameError, pending].filter(Boolean).join('。') || '当前设置已应用';
            status.classList.toggle('is-error', error || Boolean(nameError));
        }
        rebuildHistoryDraft() { return this.rebuildDrafts.get(this.engine) ?? this.engine.globals.rebuildHistory; }
        commitRebuildHistory(engine, rebuild) {
            engine.globals.rebuildHistory = engine.service.rebuildHistory = rebuild;
            if (this.rebuildDrafts.get(engine) === rebuild) this.rebuildDrafts.delete(engine);
        }
        queueApply(engine, apply) {
            const previous = this.applications.get(engine);
            const pending = previous ? previous.then(apply, apply) : Promise.resolve(apply());
            const finish = () => {
                if (this.applications.get(engine) !== pending) return;
                this.applications.delete(engine);
                if (!this.disposed && this.engine === engine) this.el('engine-apply').disabled = false;
            };
            this.applications.set(engine, pending);
            void pending.then(finish, finish);
            if (this.engine === engine) this.el('engine-apply').disabled = true;
            return pending;
        }
        withHistoryHandoff(engine, apply) {
            if (this.disposed || engine.service.disposed) return false;
            if (!engine.service.captureBackend) return apply();
            return (async () => {
                if (engine.service.captureBackend.state !== 'bound')
                    throw new Error('本地后端未在线，请恢复绑定后再应用解析规则');
                const releaseHandoff = engine.service.beginHistoryHandoff();
                try {
                    await engine.service.waitForBackendProjections();
                    if (this.disposed || engine.service.disposed) return false;
                    return await apply();
                } finally { releaseHandoff(); }
            })();
        }
        applySettings(engine, settings, expansion, rebuild) {
            const previous = engine.config;
            const ready = engine.apply(settings, { rebuild, channelExpansion: expansion && {
                globals: expansion.globals, numberMap: expansion.numberMap,
                commit: () => this.controller.commitChannelRemap(expansion)
            } });
            if (engine.config !== previous) {
                engine.config.draft = previous.draft;
                this.controller.rebindEngineSources(engine.service);
            }
            const occupied = new Set(previous.mappings.map(mapping => mapping.channel));
            const created = settings.mode === 'Self_Defined_Frame' ? settings.mappings.filter(mapping =>
                (mapping.protocolId ?? settings.protocolId) === settings.protocolId && !occupied.has(mapping.channel)) : [];
            if (!created.length) return ready;
            return ready.then(() => {
                if (this.disposed || engine.service.disposed) return;
                const fields = root.SerialPlotter.protocolMappingCatalog(engine.compiled), names = new Map();
                for (const mapping of created) if (!names.has(mapping.channel))
                    names.set(mapping.channel, mappingDisplayPath(mappingCatalogField(fields, mapping), mapping));
                this.controller.nameNewMappedChannels(engine.service, [...names], this.channels.pendingNames(engine.service));
            });
        }
        apply() {
            const engine = this.engine;
            return this.queueApply(engine, () => !this.disposed && this.engine === engine && this.applyDraft(engine));
        }
        async applyDraft(engine) {
            const revision = this.applyRevision = (this.applyRevision ?? 0) + 1, draftRevision = this.draftRevision ?? 0;
            try {
                const { settings, expansion } = this.prepareApply();
                this.status('');
                const rebuild = this.rebuildHistoryDraft(), prepared = engine.config, submitted = prepared.draft;
                return await this.withHistoryHandoff(engine, async () => {
                    if (this.engine !== engine || engine.config !== prepared) return false;
                    await this.applySettings(engine, settings, expansion, rebuild);
                    if (this.disposed || engine.service.disposed) return false;
                    engine.config.draft ??= prepared.draft;
                    if (engine.config.draft === submitted) engine.config.draft = null;
                    this.commitRebuildHistory(engine, rebuild);
                    this.controller.rebindEngineSources(engine.service); await this.onApply(engine); this.onChange();
                    if (revision !== this.applyRevision) return true;
                    this.channels.refresh();
                    if ((this.draftRevision ?? 0) === draftRevision) {
                        this.draft = this.engine.serialize(); this.render();
                    } else { this.markDraft(); this.el('engine-applied-mode').textContent = this.engine.mode; }
                    this.onChange();
                    return true;
                });
            } catch (error) { if (!this.disposed && revision === this.applyRevision) this.status(error.message, true); throw error; }
        }
        changeMapping(mapping, remove = false) {
            mapping = { protocolId: this.draft.protocolId, ...mapping };
            this.draft.mappings = editMapping(this.draft.mappings, mapping, remove);
            this.renderMappings(); this.markDraft();
            const engine = this.engine;
            this.status('正在应用字段映射…');
            void this.queueApply(engine, () => this.applyMapping(engine, mapping, remove));
        }
        async applyMapping(engine, mapping, remove) {
            if (this.disposed || engine.service.disposed) return;
            const S = root.SerialPlotter, previous = engine.config;
            if (!previous.draft) return;
            if (!remove && (previous.mode !== 'Self_Defined_Frame' || previous.protocolId !== mapping.protocolId ||
                !S.isProtocolMappingField(S.resolveProtocolMappingField(engine.compiled, mapping)))) {
                if (this.engine === engine) this.status('字段映射已保存为草稿');
                return;
            }
            let feedback;
            try {
                const mappings = editMapping(previous.mappings, mapping, remove);
                if (mappings !== previous.mappings) {
                    const applied = await this.withHistoryHandoff(engine, async () => {
                        if (engine.config !== previous) return false;
                        const settings = { ...previous, mappings, draft: null };
                        const expansion = this.controller.prepareRawChannelExpansion(mapping.channel + 1, engine.service);
                        await this.applySettings(engine, settings, expansion, engine.globals.rebuildHistory);
                        if (this.disposed || engine.service.disposed) return false;
                        this.controller.rebindEngineSources(engine.service);
                        await this.onApply(engine);
                        return true;
                    });
                    if (!applied) return;
                }
            } catch (error) {
                feedback = engine.config === previous ? `字段映射应用失败 · ${error.message}`
                    : `字段映射已应用；刷新数据失败 · ${error.message}`;
            }
            if (this.disposed || engine.service.disposed) return;
            if (JSON.stringify({ ...engine.config, draft: null }) === JSON.stringify(engine.config.draft)) engine.config.draft = null;
            if (this.engine === engine) {
                if (!engine.config.draft) this.draft = engine.serialize();
                this.channels.refresh();
                this.status(feedback ?? '字段映射已应用', Boolean(feedback));
            }
            this.onChange();
        }
        disposeMappingPickers() {
            for (const picker of this.mappingPickers ?? []) picker.dispose();
            this.mappingPickers = [];
        }
        channelManagementEntries(capture) {
            if (this.engine.audioInput || this.draft.mode !== 'Self_Defined_Frame')
                return this.controller.channelMeta(null, capture);
            const mapped = new Set(this.draft.mappings.filter(mapping => (mapping.protocolId ?? this.draft.protocolId) === this.draft.protocolId)
                .map(mapping => mapping.channel));
            const entries = this.controller.channelMeta(null, capture, { rawChannelVisible: index => mapped.has(index) });
            const last = Number(this.engine.globals.channelsCount);
            for (const index of mapped) if (index >= last) {
                entries.push({ index, number: index + 1, name: root.SerialPlotter.formatChannelId(index),
                    color: this.controller.channelColor(index, []), signal: true, pending: true });
            }
            return entries.sort((left, right) => left.index - right.index);
        }
        mappingForm(fields) {
            const S = root.SerialPlotter, form = this.node('div', undefined, 'engine-mapping-form');
            const makePicker = (key, title, placeholder, Picker, options = {}) => {
                const group = this.node('div', undefined, 'input-group'), label = this.node('label', title);
                const input = this.node('input'); input.type = 'hidden'; input.id = 'engine-mapping-' + key;
                group.append(label, input); form.append(group);
                const picker = new Picker(this.document, input, {
                    filterId: input.id + '-search', filterLabel: '搜索' + title, placeholder, ...options
                });
                this.mappingPickers.push(picker);
                return picker;
            };
            const label = (field, displayPath) => [displayPath, field.qualifier].filter(Boolean).join(' · ');
            const option = (field, index, displayPath) => [JSON.stringify([index, displayPath]), label(field, displayPath), field];
            const indexedFields = fields.map((field, index) => ({ field, index })).filter(({ field }) => field.depth > 0);
            const path = makePicker('path', '字段路径', '字段名或路径，如 items[0]', S.ChannelPages.PathChoice, {
                pathFor: ([,, field]) => field.displayParts,
                labelAt: ([,, field], segment) => [segment, field.qualifier].filter(Boolean).join(' · '),
                searchFields: ([, title, field]) => [title, field.example, field.messageId],
                customChoices: value => {
                    const indices = fieldPathIndices(value);
                    if (!indices.some(index => index !== '[0]')) return [];
                    return indexedFields.filter(({ field }) => field.path.test(value) || field.displayPattern.test(value))
                        .map(({ field, index }) => option(field, index, fieldPathWithIndices(field.displayPath, indices)));
                },
                customLabel: value => {
                    const [index, displayPath] = JSON.parse(value);
                    return label(fields[index], displayPath);
                }
            });
            path.update(fields.map((field, index) => option(field, index, field.displayPath)), '', { placeholder: '请选择字段路径' });
            path.setDisabled(!fields.length);
            const channel = makePicker('channel', '目标通道', 'CH 编号或名称', S.ChannelPages.Single, { empty: '没有可选已有通道' });
            const refreshChannels = () => {
                const entries = this.channelManagementEntries(this.engine.service).filter(item => !item.definition)
                    .map(item => ({ index: item.index, name: this.channels.displayChannelName(item) }));
                const selected = entries.find(item => String(item.index) === channel.input.value);
                channel.input.value = selected ? String(selected.index) : '';
                channel.update(entries, selected?.index, '新增通道');
            };
            channel.trigger.addEventListener('click', () => { if (!channel.popup.hidden) refreshChannels(); });
            channel.input.addEventListener('change', refreshChannels);
            refreshChannels();
            const action = () => {
                try {
                    if (!path.input.value) throw new Error('请选择字段路径');
                    let index = Number(channel.input.value);
                    if (channel.input.value === '') {
                        const registry = this.controller.getChannelRegistry(this.engine.service);
                        const used = new Set(this.draft.mappings.map(mapping => mapping.channel));
                        while (used.has(index) || index < registry.rawCount &&
                            S.parseChannelId(registry.get(index + 1)?.name) !== index + 1) index++;
                        if (Math.max(index + 1, registry.rawCount) + this.engine.globals.channelDefinitions.length > 65535)
                            throw new Error('通道总数不能超过 65535');
                    } else if (!this.channelManagementEntries(this.engine.service).some(entry => entry.index === index && !entry.definition)) {
                        throw new Error('目标通道已变更，请重新选择');
                    }
                    const [selected, displayPath] = JSON.parse(path.input.value);
                    const { field, messageId, example } = fields[selected];
                    const mapping = { channel: index, protocolId: this.draft.protocolId, messageId,
                        path: fieldPathWithIndices(example, fieldPathIndices(displayPath)), fieldId: field.id };
                    this.changeMapping(mapping);
                } catch (error) { this.status(error.message, true); }
            };
            const button = this.node('button', '映射', 'btn btn-secondary');
            button.id = 'engine-mapping-add'; button.type = 'button';
            button.addEventListener('click', action);
            form.append(button);
            return form;
        }
        renderMappings() {
            this.disposeMappingPickers();
            const host = this.el('engine-mappings');
            this.channels.refresh();
            if (this.draft.mode !== 'Self_Defined_Frame') { host.replaceChildren(); return; }
            const list = this.node('div', undefined, 'engine-mapping-list');
            const title = this.node('div', '字段 → 数值通道', 'section-title');
            title.append(this.node('span', '来源共用', 'scope-badge'));
            const S = root.SerialPlotter;
            let fields = [];
            try { fields = S.protocolMappingCatalog(S.Protocol.compile(this.currentProtocol())); }
            catch { /* Invalid protocol drafts remain editable in the protocol editor. */ }
            const form = this.mappingForm(fields);
            this.mappingPage = S.ChannelPages.clamp(this.mappingPage, Math.ceil(this.draft.mappings.length / 30));
            const first = this.mappingPage * 30, mappings = this.draft.mappings.slice(first, first + 30);
            mappings.forEach(mapping => {
                const row = this.node('div', undefined, 'engine-mapping-row');
                const field = (mapping.protocolId ?? this.draft.protocolId) === this.draft.protocolId &&
                    mappingCatalogField(fields, mapping);
                const path = mappingDisplayPath(field, mapping);
                const label = this.node('span', [S.formatChannelId(mapping.channel) + ' ← ' + path,
                    field ? field.qualifier : mapping.messageId].filter(Boolean).join(' · '));
                label.title = label.textContent;
                const remove = this.node('button', '移除'); remove.type = 'button'; remove.className = 'btn btn-secondary';
                remove.addEventListener('click', () => this.changeMapping(mapping, true));
                row.append(label, remove); list.append(row);
            });
            const previous = this.node('button', '上一页'), next = this.node('button', '下一页');
            previous.className = next.className = 'btn btn-secondary';
            previous.type = next.type = 'button'; previous.disabled = !first; next.disabled = first + 30 >= this.draft.mappings.length;
            previous.addEventListener('click', () => { this.mappingPage--; this.renderMappings(); }); next.addEventListener('click', () => { this.mappingPage++; this.renderMappings(); });
            const pager = this.node('div', undefined, 'sidebar-pager');
            pager.append(previous, this.node('span', `${this.draft.mappings.length} 个映射`), next);
            host.replaceChildren(title, form, list, pager);
            this.renderExpiry();
        }
        renderExpiry() {
            const host = this.el('engine-expiry'); host.replaceChildren();
            for (const channel of new Set(this.draft.mappings.slice(this.mappingPage * 30, this.mappingPage * 30 + 30).map(m => m.channel))) {
                const row = this.node('label', undefined, 'input-group'); row.append(this.node('span', `${root.SerialPlotter.formatChannelId(channel)} 有效期 (s)`));
                const input = this.node('input'); input.type = 'number'; input.min = '0'; input.step = 'any'; input.value = this.draft.synchronization.expiry[channel] ?? 0;
                input.addEventListener('change', () => { this.draft.synchronization.expiry[channel] = Number(input.value); this.markDraft(); }); row.append(input); host.append(row);
            }
        }
        // The channel editor owns row updates; replacing it on every preview
        // removes the input that owns the browser's open native color picker.
        changedChannels() { this.onChange(); }
        dispose() {
            this.disposed = true; this.applyRevision++;
            this.disposeMappingPickers();
            this.listeners.forEach(cleanup => cleanup()); this.channels.dispose(); this.editor.dispose();
        }
    }
    root.SerialPlotter ??= {}; root.SerialPlotter.DataEngineView = DataEngineView;
    if (typeof module !== 'undefined') module.exports = { DataEngineView };
})(globalThis);
