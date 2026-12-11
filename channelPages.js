/** Searchable choice menus used by the configuration panels and workspace. */
(function (root) {
    const size = 40;
    const clamp = (page, pages) => Math.max(0, Math.min(page, pages - 1));
    function toolbar(doc, filterId, filterLabel, placeholder = 'CH 编号或名称', empty = '无匹配通道') {
        const bar = doc.createElement('div'); bar.className = 'channel-picker-toolbar channel-menu-toolbar';
        const filter = doc.createElement('input'); filter.type = 'search'; filter.id = filterId;
        filter.placeholder = placeholder; filter.setAttribute?.('aria-label', filterLabel);
        const previous = doc.createElement('button'), next = doc.createElement('button'), summary = doc.createElement('span');
        previous.type = next.type = 'button'; previous.textContent = '上一页'; next.textContent = '下一页';
        summary.setAttribute?.('role', 'status');
        bar.append(filter, previous, summary, next);
        return { toolbar: bar, filter, previous, next, summary, update(total, page, disabled = false) {
            filter.disabled = disabled;
            previous.disabled = disabled || page <= 0; next.disabled = disabled || (page + 1) * size >= total;
            summary.textContent = total ? `${page * size + 1}–${Math.min(total, (page + 1) * size)} / ${total}` : empty;
        } };
    }
    const dictionary = new Intl.Collator('zh-CN');
    function isSubsequence(text, query) {
        let start = 0;
        for (const char of query) {
            const index = text.indexOf(char, start);
            if (index < 0) return false;
            start = index + char.length;
        }
        return true;
    }
    function matchRank(fields, query, lowerQuery) {
        // Same-case prefix and substring, case-insensitive prefix and substring, then subsequence.
        let rank = 4;
        const combined = [];
        for (const value of fields) {
            if (!value) continue;
            const field = value.normalize('NFC');
            if (field.startsWith(query)) return 0;
            if (field.includes(query)) rank = 1;
            if (rank <= 1) continue;
            const lower = field.toLocaleLowerCase();
            if (lower.startsWith(lowerQuery)) rank = 2;
            else if (rank > 3 && lower.includes(lowerQuery)) rank = 3;
            if (rank === 4 && !combined.includes(lower)) combined.push(lower);
        }
        return rank === 4 && !isSubsequence(combined.join(' · '), lowerQuery) ? -1 : rank;
    }
    function searchResults(items, text, fieldsFor, nameFor) {
        const query = text.trim().normalize('NFC');
        if (!query) return items;
        const lowerQuery = query.toLocaleLowerCase(), ranked = [];
        for (const item of items) {
            const fields = fieldsFor(item);
            const rank = matchRank(fields, query, lowerQuery);
            if (rank >= 0) ranked.push({ item, rank, name: nameFor(item, fields) });
        }
        ranked.sort((a, b) => a.rank - b.rank || dictionary.compare(a.name, b.name));
        return ranked.map(entry => entry.item);
    }
    function channelFields(index, name) {
        const code = 'CH' + String(index + 1).padStart(5, '0');
        const defaultName = !name || /^CH0*\d+$/i.test(name) && Number(name.slice(2)) === index + 1;
        return defaultName ? [code] : [code, name];
    }
    const channelName = (index, name) => channelFields(index, name).join(' · ');
    function searchChannels(items, text, indexFor, nameFor) {
        const shorthand = /^ch(\d+)$/i.exec(text.trim());
        const exactIndex = Number(shorthand?.[1]) - 1;
        return searchResults(items, text, item => {
            const index = indexFor(item);
            const fields = channelFields(index, nameFor(item));
            // Keep an explicitly entered CH number discoverable even with omitted zero padding.
            if (index === exactIndex) fields.unshift('CH' + shorthand[1]);
            return fields;
        }, (_, fields) => fields.at(-1));
    }
    class Menu {
        constructor(doc, input, { filterId, filterLabel, placeholder, empty, trigger, popup }) {
            this.doc = doc; this.input = input; this.page = 0;
            this.win = doc.defaultView; this.cleanups = []; this.controlCleanups = [];
            const listen = (node, event, handler) => {
                node.addEventListener(event, handler);
                this.controlCleanups.push(() => node.removeEventListener(event, handler));
            };
            const { update, ...controls } = toolbar(doc, filterId, filterLabel, placeholder, empty);
            Object.assign(this, controls); this.updateToolbar = update;
            const wrap = (trigger ?? input).parentElement, label = wrap.querySelector('label');
            this.trigger = trigger ?? doc.createElement('button');
            this.trigger.type = 'button'; this.trigger.className = 'channel-binding-toggle';
            this.caption = doc.createElement('span'); this.trigger.replaceChildren(this.caption);
            this.popup = popup ?? doc.createElement('div');
            if (input) {
                this.trigger.id = input.id + '-toggle'; this.popup.id = input.id + '-options';
                wrap.append(this.trigger, this.popup); input.hidden = true;
            }
            this.trigger.setAttribute('aria-haspopup', 'dialog'); this.trigger.setAttribute('aria-expanded', 'false');
            this.popup.className = 'search-channel-options binding-channel-options';
            this.popup.hidden = true; this.popup.setAttribute('role', 'dialog');
            if (this.popup.showPopover) this.popup.setAttribute('popover', 'manual');
            this.trigger.setAttribute('aria-controls', this.popup.id);
            if (label) {
                label.id ||= this.trigger.id + '-label'; label.setAttribute('for', this.trigger.id);
                this.trigger.setAttribute('aria-labelledby', label.id + ' ' + this.trigger.id);
                this.popup.setAttribute('aria-labelledby', label.id);
            }
            this.rows = doc.createElement('div'); this.rows.className = 'search-channel-results';
            this.popup.replaceChildren(this.toolbar, this.rows);
            listen(this.rows, 'mousedown', event => {
                // Keep focus inside the popup until the label activates its radio or checkbox.
                if (event.target.tagName !== 'INPUT' && event.target.closest('label')) event.preventDefault();
            });
            listen(this.trigger, 'click', () => this.popup.hidden ? this.open() : this.close(true));
            listen(this.filter, 'input', () => {
                this.page = 0; this.onFilter(); this.rows.scrollTop = 0;
            });
            const step = delta => { this.page += delta; this.render(); this.rows.scrollTop = 0; };
            listen(this.previous, 'click', () => step(-1)); listen(this.next, 'click', () => step(1));
            listen(this.popup, 'keydown', event => {
                if (event.isComposing || event.keyCode === 229) return;
                if (event.key === 'Escape') {
                    event.preventDefault(); event.stopPropagation(); this.close(true);
                } else if (event.target === this.filter && ['ArrowDown', 'Enter'].includes(event.key)) {
                    event.preventDefault();
                    const candidates = this.rows.querySelectorAll('input, [data-choice-folder]');
                    const first = candidates[this.skipFirstChoice ? 1 : 0] ?? candidates[0];
                    first?.focus();
                } else if (event.key === 'Enter' && event.target.type === 'checkbox') {
                    event.preventDefault();
                    event.target.click();
                }
            });
        }
        onFilter() { this.render(); }
        setCaption(title) { this.caption.textContent = title; this.trigger.title = title; }
        setDisabled(disabled) {
            this.trigger.disabled = disabled;
            if (this.input) this.input.disabled = disabled;
            if (disabled) this.close();
        }
        renderOptions(items, selected, title, { folder, labelFor = item => item[1] } = {}) {
            this.setCaption(title);
            if (this.input.tagName === 'SELECT') {
                const values = folder ? items.filter(([value]) => value !== null) : items.slice();
                if (!values.some(([value]) => value === selected)) values.push([selected, title]);
                this.input.replaceChildren(...values.map(([value, text]) => {
                    const option = this.doc.createElement('option');
                    option.value = value; option.textContent = text;
                    return option;
                }));
                this.input.value = selected;
            }
            if (this.popup.hidden) return;
            const rows = items.map(item => {
                const [value, text] = item;
                if (folder && value === null) return folder(text, item);
                const row = this.doc.createElement('label'), radio = this.doc.createElement('input'), name = this.doc.createElement('span');
                radio.type = 'radio'; radio.name = this.input.id + '-choice'; radio.value = value; radio.checked = value === selected;
                name.className = 'search-channel-name'; name.textContent = labelFor(item); row.title = text; row.append(radio, name);
                const choose = () => {
                    if (this.popup.hidden) return;
                    this.close(true);
                    if (value === this.input.value) return;
                    this.input.value = value;
                    this.setCaption(text);
                    const EventClass = this.win?.Event ?? root.Event;
                    this.input.dispatchEvent(EventClass ? new EventClass('change', { bubbles: true }) : { type: 'change', bubbles: true });
                };
                radio.addEventListener('click', choose);
                radio.addEventListener('change', choose);
                radio.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); choose(); } });
                return row;
            });
            this.rows.replaceChildren(...rows);
            this.position();
        }
        position() {
            const rect = this.trigger.getBoundingClientRect(), viewport = this.doc.documentElement;
            const width = viewport?.clientWidth || this.win?.innerWidth, height = viewport?.clientHeight || this.win?.innerHeight;
            if (!width || !height) return;
            const w = Math.min(Math.max(rect.width, 320), width - 12);
            this.popup.style.width = w + 'px';
            this.popup.style.left = Math.max(6, Math.min(rect.left, width - w - 6)) + 'px';
            const popupHeight = this.popup.getBoundingClientRect().height, below = height - rect.bottom - 4;
            const y = below < popupHeight && rect.top > below ? rect.top - popupHeight - 4 : rect.bottom + 4;
            this.popup.style.top = Math.max(4, Math.min(y, height - popupHeight - 4)) + 'px';
        }
        open() {
            if (!this.popup.hidden || this.trigger.disabled) return;
            this.popup.hidden = false; this.popup.showPopover?.(); this.trigger.setAttribute('aria-expanded', 'true');
            this.render(); this.filter.focus({ preventScroll: true });
            const listen = (node, type, fn) => {
                if (!node?.addEventListener) return;
                node.addEventListener(type, fn, true); this.cleanups.push(() => node.removeEventListener(type, fn, true));
            };
            const outside = e => { if (!this.popup.contains(e.target) && !this.trigger.contains(e.target)) this.close(); };
            listen(this.doc, 'pointerdown', outside); listen(this.doc, 'focusin', outside);
            listen(this.win, 'resize', () => this.position());
            listen(this.doc, 'scroll', e => { if (!this.popup.contains(e.target)) this.position(); });
        }
        close(focus = false) {
            if (this.popup.hidden) return;
            for (const remove of this.cleanups.splice(0)) remove();
            this.popup.hidePopover?.(); this.popup.hidden = true; this.trigger.setAttribute('aria-expanded', 'false');
            if (this.input) this.rows.replaceChildren();
            if (focus) this.trigger.focus({ preventScroll: true });
        }
        dispose() {
            this.close();
            for (const remove of this.controlCleanups.splice(0)) remove();
        }
    }
    class Choice extends Menu {
        constructor(doc, input, options) {
            super(doc, input, { empty: '无匹配选项', ...options });
            this.choices = []; this.labels = new Map();
            this.allowCustom = options.allowCustom;
            this.customChoices = options.customChoices;
            this.customLabel = options.customLabel;
            this.searchFields = options.searchFields ?? (([value, label]) => label.includes(value) ? [label] : [label, value]);
            this.includeWhenEmpty = options.includeWhenEmpty;
        }
        update(choices, value, { placeholder, blank } = {}) {
            this.choices = choices; this.labels = new Map(choices);
            this.valuePlaceholder = placeholder ?? '请选择'; this.blank = blank;
            this.input.value = value;
            this.render(value);
        }
        choiceTitle(selected) {
            return this.labels.get(selected) ?? (selected ? this.customLabel?.(selected) ?? selected : this.blank || this.valuePlaceholder);
        }
        render(selected = this.input.value) {
            const value = this.filter.value.trim();
            const filtered = value ? searchResults(this.choices, value, this.searchFields, ([, label]) => label) :
                this.includeWhenEmpty ? this.choices.filter(this.includeWhenEmpty) : this.choices;
            const custom = value && !this.labels.has(value) && (typeof this.allowCustom === 'function' ?
                this.allowCustom(value) : this.allowCustom && !filtered.length);
            const extra = value ? this.customChoices?.(value) : null;
            const matches = extra?.length ? [...extra, ...filtered] : custom ? [[value, '使用「' + value + '」'], ...filtered] : filtered;
            this.skipFirstChoice = Boolean(this.blank && value);
            const total = matches.length;
            this.page = clamp(this.page, Math.ceil(total / size));
            const items = matches.slice(this.page * size, (this.page + 1) * size);
            if (this.blank) items.unshift(['', this.blank]);
            const title = this.choiceTitle(selected);
            this.updateToolbar(total, this.page);
            this.renderOptions(items, selected, title);
        }
    }
    const directoryNode = () => ({ children: new Map(), items: [] });
    class PathChoice extends Choice {
        constructor(doc, input, options) {
            super(doc, input, options);
            this.pathFor = options.pathFor;
            this.root = directoryNode();
            this.labelAt = options.labelAt ?? ((item, segment) => segment || item[1]);
            this.directoryPath = [];
            this.parentPages = [];
            this.directory = doc.createElement('div'); this.directory.className = 'choice-directory';
            this.directory.setAttribute('data-choice-directory', '');
            this.up = doc.createElement('button'); this.up.type = 'button'; this.up.textContent = '上一级';
            const goUp = () => this.browse();
            this.up.addEventListener('click', goUp);
            this.controlCleanups.push(() => this.up.removeEventListener('click', goUp));
            this.breadcrumb = doc.createElement('span'); this.breadcrumb.className = 'search-channel-name';
            this.directory.append(this.up, this.breadcrumb);
            this.popup.replaceChildren(this.toolbar, this.directory, this.rows);
        }
        resetDirectory() {
            this.directoryPath = []; this.parentPages = []; this.page = 0;
        }
        update(choices, value, options) {
            this.root = directoryNode();
            for (const item of choices) {
                if (this.includeWhenEmpty && !this.includeWhenEmpty(item)) continue;
                let owner = this.root;
                for (const name of this.pathFor(item)) {
                    if (!owner.children.has(name)) owner.children.set(name, directoryNode());
                    owner = owner.children.get(name);
                }
                owner.items.push(item);
            }
            super.update(choices, value, options);
        }
        browse(name) {
            if (name === undefined) {
                this.directoryPath.pop(); this.page = this.parentPages.pop() ?? 0;
            } else {
                this.directoryPath.push(name); this.parentPages.push(this.page); this.page = 0;
            }
            this.render(); this.rows.scrollTop = 0; this.filter.focus({ preventScroll: true });
        }
        folderButton(name, navigate = () => this.browse(name)) {
            const button = this.doc.createElement('button'); button.type = 'button'; button.className = 'choice-folder';
            button.setAttribute('data-choice-folder', name); button.setAttribute('aria-label', '打开 ' + name);
            const caption = this.doc.createElement('span'); caption.className = 'search-channel-name'; caption.textContent = name;
            button.title = name; button.append(caption);
            button.addEventListener('click', navigate);
            return button;
        }
        render(selected = this.input.value) {
            if (this.filter.value.trim()) {
                this.directory.hidden = true;
                super.render(selected);
                return;
            }
            let node = this.root, depth = 0;
            for (const name of this.directoryPath) {
                if (!node.children.has(name)) break;
                node = node.children.get(name); depth++;
            }
            if (depth !== this.directoryPath.length) {
                this.directoryPath.length = this.parentPages.length = depth;
                this.page = 0;
            }
            const path = this.directoryPath.join(' / ');
            this.directory.hidden = !path; this.breadcrumb.textContent = this.breadcrumb.title = path;
            const options = node.items.slice(), labels = new Map();
            for (const item of node.items) labels.set(item, this.labelAt(item, this.directoryPath.at(-1)));
            for (const [name, child] of node.children) {
                if (child.children.size) options.push([null, name]);
                else for (const item of child.items) {
                    options.push(item); labels.set(item, this.labelAt(item, name));
                }
            }
            this.skipFirstChoice = Boolean(this.blank);
            this.page = clamp(this.page, Math.ceil(options.length / size));
            const items = options.slice(this.page * size, (this.page + 1) * size);
            if (this.blank) items.unshift(['', this.blank]);
            this.updateToolbar(options.length, this.page);
            this.renderOptions(items, selected, this.choiceTitle(selected), {
                folder: name => this.folderButton(name), labelFor: item => labels.get(item) ?? item[1]
            });
        }
    }
    class PagedPathChoice extends PathChoice {
        constructor(doc, input, options) {
            super(doc, input, options);
            this.loadPage = options.loadPage;
            this.present = options.present;
            this.prepare = options.prepare;
            this.generation = 0;
            this.cursors = [];
        }
        updateCatalog(context) {
            if (this.context === context && this.valuePlaceholder) return false;
            this.close();
            this.resetDirectory();
            this.filter.value = '';
            this.cursors = [];
            this.input.value = '';
            this.context = context;
            this.valuePlaceholder = context ? '请选择变量' : '请先导入 ELF';
            this.setCaption(this.valuePlaceholder);
            return true;
        }
        clearSelection() {
            this.input.value = '';
            this.setCaption(this.valuePlaceholder);
        }
        close(focus = false) {
            this.generation++;
            clearTimeout(this.filterTimer);
            super.close(focus);
        }
        browse(key) {
            if (this.filter.value.trim()) this.page = 0;
            this.filter.value = '';
            this.cursors = [];
            super.browse(key);
        }
        onFilter() {
            this.cursors = [];
            const generation = ++this.generation;
            clearTimeout(this.filterTimer);
            this.showStatus('正在查询变量…');
            this.filterTimer = setTimeout(() => {
                if (generation === this.generation) this.render();
            }, 100);
        }
        showStatus(message) {
            this.updateToolbar(0, this.page);
            this.previous.disabled = this.next.disabled = true;
            this.summary.textContent = message;
            this.rows.replaceChildren();
            this.position();
        }
        render() {
            if (this.popup.hidden || !this.context) return;
            clearTimeout(this.filterTimer);
            const generation = ++this.generation;
            const current = () => generation === this.generation && !this.popup.hidden;
            const query = this.filter.value.trim();
            this.directory.hidden = !this.directoryPath.length;
            this.showStatus('正在查询变量…');
            void this.loadPage(this.context, {
                path: this.directoryPath.slice(), offset: this.page * size, query,
                after: query ? this.cursors[this.page] ?? null : null
            }, current).then(result => {
                if (!current() || !result) return;
                this.cursors[this.page + 1] = result.next;
                const path = result.names?.join(' / ') ?? '';
                this.directory.hidden = !path;
                this.breadcrumb.textContent = this.breadcrumb.title = path;
                this.prepare();
                const items = result.entries.map(entry => entry.folder ? [null, entry.name, entry] : this.present(entry));
                if (result.aggregate) items.unshift(this.present({
                    variable: result.aggregate, name: this.directoryPath.length ? '整个对象' : result.aggregate.qualifiedName,
                    aggregatePath: this.directoryPath.slice()
                }));
                this.updateToolbar(result.total, this.page);
                if (query) this.next.disabled = !result.next;
                this.renderOptions(items, this.input.value, this.caption.textContent, {
                    labelFor: item => item[2]?.label ?? item[1],
                    folder: (name, [, , entry]) => this.folderButton(name, () => this.browse(entry.key))
                });
            }).catch(error => {
                if (current()) this.showStatus(error.message);
            });
        }
    }
    const fieldPathParts = path => path.split('.').flatMap(part => part.split(/(?=\[-?\d+\])/)).filter(Boolean);
    class Single extends Menu {
        constructor(doc, input, options) {
            super(doc, input, options);
            this.channels = [];
            this.skipFirstChoice = true;
        }
        update(channels, selectedIndex, emptyLabel = '未绑定') {
            this.channels = channels; this.index = selectedIndex ?? null; this.emptyLabel = emptyLabel;
            this.render();
        }
        render() {
            const matches = searchChannels(this.channels, this.filter.value, channel => channel.index, channel => channel.name);
            this.page = clamp(this.page, Math.ceil(matches.length / size));
            const visible = matches.slice(this.page * size, (this.page + 1) * size);
            this.updateToolbar(matches.length, this.page);
            const current = this.channels[this.index]?.index === this.index ? this.channels[this.index] :
                this.index == null ? null : this.channels.find(c => c.index === this.index);
            const selected = this.index == null ? '' : String(this.index);
            const title = this.index == null ? this.emptyLabel : channelName(this.index, current?.name);
            this.renderOptions([['', this.emptyLabel], ...visible.map(c => [String(c.index), channelName(c.index, c.name)])], selected, title);
        }
    }
    const sameChannels = (a, b) => a === b || a?.length === b.length &&
        a.every((channel, i) => channel.index === b[i].index && channel.name === b[i].name);
    const ChannelPages = { size, clamp, Menu, Choice, PathChoice, PagedPathChoice, Single, fieldPathParts, sameChannels, matchRank, searchChannels, channelName };
    (root.SerialPlotter ??= {}).ChannelPages = ChannelPages;
    if (typeof module !== 'undefined') module.exports = { ChannelPages };
})(globalThis);
