/** An extensible, scrollable workspace whose widgets own their views independently. */
(function(root) {
    'use strict';

    const { moveWorkspaceRect, resizeWorkspaceRect } = typeof module !== 'undefined' && module.exports
        ? require('./monitorWorkspace') : root.SerialPlotter;
    const STEPS = [10, 20, 40];
    const ZOOM_DURATION = 200;
    const validZoom = zoom => Number.isFinite(zoom) && zoom >= 0.25 && zoom <= 5;
    const normalizeZoom = value => {
        if (!Number.isFinite(value)) throw new RangeError('Workspace zoom must be finite');
        return Math.max(0.25, Math.min(5, Math.round((value + Number.EPSILON) * 100) / 100));
    };
    const clampScroll = (offset, extent, visible) => Math.max(0, Math.min(offset, extent - visible));
    const round = (value, step) => Math.round(value / step) * step;
    const ceil = (value, step) => Math.ceil(value / step) * step;
    const overlaps = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x &&
        a.y < b.y + b.height && a.y + a.height > b.y;
    const validRect = rect => rect && ['x', 'y', 'width', 'height'].every(key =>
        Number.isFinite(rect[key]) && rect[key] >= 0 && rect[key] <= 1e7) && rect.width > 0 && rect.height > 0;
    const validViewOffset = value => Number.isFinite(value) && value >= 0 && value <= 2e8;
    const validViewPoint = point => point && validViewOffset(point.x) && validViewOffset(point.y);
    const validWorkspaceView = view => Boolean(view && !Array.isArray(view) && validViewPoint(view.origin) &&
        (view.centerPoint === null || validViewPoint(view.centerPoint)) && typeof view.fitted === 'boolean' &&
        validViewOffset(view.scrollLeft) && validViewOffset(view.scrollTop));
    const interactive = event => event.target?.closest?.('button,input,select,textarea,a,[contenteditable="true"]');
    const editing = event => event.target?.isContentEditable || event.target?.closest?.(
        'input,select,textarea,[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]');

    class WidgetWorkspace {
        constructor({ viewport, surface, step = 10, zoom = 1, onActivate = () => {}, onResize = () => {}, onZoomChange = () => {},
            onLayoutChange = () => {}, onScrollChange = () => {}, onFocusChange = () => {}, onDelete = () => {},
            onDrop = () => {}, cancelWidgetDrop = () => false,
            document = root.document, window = root.window }) {
            if (!STEPS.includes(step)) throw new RangeError('Workspace step must be 10, 20 or 40');
            if (!validZoom(zoom)) throw new RangeError('Workspace zoom must be between 0.25 and 5');
            Object.assign(this, { viewport, surface, step, zoom, onActivate, onResize, onZoomChange, onLayoutChange,
                onDelete, onDrop, onFocusChange, cancelWidgetDrop, document, window });
            this.entries = new Map();
            this.activeId = null;
            this.selectedIds = new Set();
            this.origin = { x: 0, y: 0 };
            this.centerPoint = null;
            this.focusState = null;
            this.fitted = false;
            this.contextFitNext = false;
            this.activationSequence = 0;
            this.gesture = null;
            this.zoomAnimation = null;
            this.cleanups = [];
            this.disposed = false;
            viewport.style.overflow = 'auto';
            this.scaleLayer = document.createElement('div');
            this.scaleLayer.className = 'workspace-scale-layer';
            Object.assign(this.scaleLayer.style, { position: 'relative', overflow: 'clip' });
            this.zoomLayer = document.createElement('div');
            Object.assign(this.zoomLayer.style, { position: 'absolute', inset: '0', transformOrigin: '0 0' });
            viewport.appendChild(this.scaleLayer);
            this.scaleLayer.appendChild(this.zoomLayer);
            this.zoomLayer.appendChild(surface);
            Object.assign(surface.style, { position: 'absolute', left: '0', top: '0' });
            const clearSelection = event => {
                // Activation can replace a log row before this event finishes bubbling.
                if (event.button !== 0 || this.gesture || this._fromWidget(event) || interactive(event)) return;
                this.activate(null);
                this._select([]);
                const preview = this.document.createElement('div');
                preview.className = 'workspace-selection-box';
                this.surface.appendChild(preview);
                this._start({ marquee: true, preview, handle: surface, start: this._point(event) }, event);
            };
            this._listen(viewport, 'pointerdown', () => this._finishZoomAnimation(), this.cleanups, { capture: true });
            this._listen(surface, 'pointerdown', clearSelection);
            this._listen(viewport, 'pointerdown', clearSelection);
            this._listen(viewport, 'pointerenter', () => { this.pointerInside = true; });
            this._listen(viewport, 'pointerleave', () => { this.pointerInside = false; });
            this._listen(viewport, 'scroll', event => {
                if (this.zoomAnimation && (this.zoomAnimation.scrollLeft !== viewport.scrollLeft ||
                    this.zoomAnimation.scrollTop !== viewport.scrollTop)) this._cancelZoomAnimation();
                onScrollChange.call(viewport, event);
            }, this.cleanups, { passive: true });
            this._listen(viewport, 'wheel', event => {
                if (!event.ctrlKey && !event.metaKey) this._finishZoomAnimation();
                if (!event.shiftKey || event.ctrlKey) this._horizontalWheel(event);
            }, this.cleanups, { capture: true, passive: false });
            // Give coordinate plots first chance to pan the hovered axis.
            this._listen(viewport, 'wheel', event => {
                if (event.shiftKey && !event.ctrlKey && !event.defaultPrevented) this._horizontalWheel(event);
            }, this.cleanups, { passive: false });
            this._listen(viewport, 'contextmenu', event => {
                if (this._fromWidget(event) || interactive(event)) return;
                event.preventDefault();
                const area = viewport.getBoundingClientRect();
                const anchor = { x: event.clientX - area.left, y: event.clientY - area.top };
                const fit = this.contextFitNext;
                this.contextFitNext = !fit;
                if (this._canAnimateZoom()) {
                    const bounds = fit ? this._contentBounds() : null;
                    this._animateZoom(fit ? this.fitZoom(bounds) : 1, anchor,
                        { bounds, centerOnAnchor: !fit, clearFocus: true });
                } else {
                    this._finishZoomAnimation();
                    this._setFocusState(null);
                    if (fit) this._fitBounds(this._contentBounds(), anchor);
                    else {
                        const point = this._point(event);
                        this.setZoom(1);
                        this._centerAt(point);
                    }
                }
            });
            this._listen(document, 'pointermove', event => this._pointerMove(event));
            this._listen(document, 'pointerup', event => this._pointerUp(event));
            this._listen(document, 'pointercancel', event => {
                if (event.pointerId === this.gesture?.pointerId) this._finish(true);
            });
            this._listen(document, 'keydown', event => {
                if (event.isComposing || event.target?.closest?.('dialog[open]')) return;
                if (!editing(event) && !event.ctrlKey && !event.metaKey && !event.altKey && event.key === 'Delete') {
                    if (this.activeId && !event.repeat) {
                        event.preventDefault(); event.stopPropagation?.();
                        this._finish(true);
                        this.onDelete(this.activeId);
                    }
                    return;
                }
                const workspaceContext = this.pointerInside || this._fromWidget(event) ||
                    this.document.activeElement === viewport || this.document.activeElement?.closest?.('.workspace-widget');
                if (workspaceContext && !editing(event) && event.ctrlKey && !event.metaKey && !event.altKey && event.key?.toLowerCase() === 'a') {
                    event.preventDefault(); event.stopPropagation?.();
                    this._finish(true);
                    this._select(this.entries.keys());
                    if (!this.activeId && this.entries.size) this.activate(this.entries.keys().next().value);
                    return;
                }
                if (this.pointerInside && event.ctrlKey && !event.metaKey && !event.altKey) {
                    const direction = ['=', '+'].includes(event.key) || event.code === 'NumpadAdd' ? 1
                        : event.key === '-' || event.code === 'NumpadSubtract' ? -1 : 0;
                    if (direction) {
                        event.preventDefault(); event.stopPropagation?.();
                        this._stepZoom(direction, this._centerAnchor(), this._canAnimateZoom());
                        return;
                    }
                }
                if (event.key === 'Escape' && this.gesture) { event.preventDefault(); this._finish(true); }
            }, this.cleanups, { capture: true });
            this._listen(window, 'blur', () => {
                this.pointerInside = false;
                this._finishZoomAnimation();
                this._finish(true);
            });
            this._listen(window, 'resize', () => this.refresh());
            const Observer = window?.ResizeObserver ?? root.ResizeObserver;
            if (Observer) {
                this.observer = new Observer(() => { if (!this.gesture) this.scheduleRefresh(); });
                this.observer.observe(viewport);
            }
            this._surfaceSize();
            this.onZoomChange(this.zoom);
        }

        _listen(target, name, callback, cleanups = this.cleanups, options) {
            target?.addEventListener(name, callback, options);
            cleanups.push(() => target?.removeEventListener(name, callback, options));
        }

        _viewportWidth() { return Math.max(this.step, Math.floor(this.viewport.clientWidth / this.zoom / this.step) * this.step); }
        _fromWidget(event) {
            return event.composedPath?.().some(node => node.classList?.contains('workspace-widget')) ||
                event.target?.closest?.('.workspace-widget');
        }
        _point(event) {
            const area = this.viewport.getBoundingClientRect();
            return { x: (event.clientX - area.left + this.viewport.scrollLeft - this.origin.x) / this.zoom,
                y: (event.clientY - area.top + this.viewport.scrollTop - this.origin.y) / this.zoom };
        }
        _select(ids) {
            this.selectedIds = new Set(ids);
            for (const entry of this.entries.values())
                entry.element.classList[this.selectedIds.has(entry.id) ? 'add' : 'remove']('workspace-panel-selected');
        }
        _setFocusState(state) {
            if (this.focusState?.id) this.entries.get(this.focusState.id)?.element.classList.remove('workspace-panel-focused');
            this.focusState = state;
            if (state?.id) this.entries.get(state.id)?.element.classList.add('workspace-panel-focused');
            this.onFocusChange(state?.id ?? null);
        }
        _contentBounds() {
            const rects = this._obstacles();
            if (!rects.length) return null;
            const x = Math.min(...rects.map(rect => rect.x)), y = Math.min(...rects.map(rect => rect.y));
            return { x, y, width: Math.max(...rects.map(rect => rect.x + rect.width)) - x,
                height: Math.max(...rects.map(rect => rect.y + rect.height)) - y };
        }
        fitZoom(bounds = this._contentBounds()) {
            return bounds ? Math.max(0.25, Math.min(5, Math.floor(100 * Math.min(
                this.viewport.clientWidth / (bounds.width + 20), this.viewport.clientHeight / (bounds.height + 20)) + 1e-9) / 100)) : 1;
        }
        fitAll(fallbackAnchor) {
            this._cancelZoomAnimation();
            this._setFocusState(null);
            this._fitBounds(this._contentBounds(), fallbackAnchor);
        }
        _fitBounds(bounds, fallbackAnchor) {
            let zoom = this.fitZoom(bounds);
            this.setZoom(zoom, fallbackAnchor);
            // Zooming may make other widgets introduce scrollbars and shrink the viewport.
            const corrected = this.fitZoom(bounds);
            if (corrected < zoom) {
                zoom = corrected;
                this.setZoom(zoom, fallbackAnchor);
            }
            const view = this._fitPlacement(bounds, zoom);
            if (!view) return false;
            this._setViewGeometry(view);
            this._centerAt(view.centerPoint);
            return true;
        }
        _fitPlacement(bounds, zoom) {
            if (!bounds || (bounds.width + 20) * zoom > this.viewport.clientWidth ||
                (bounds.height + 20) * zoom > this.viewport.clientHeight) return null;
            // Only the requested bleed may extend beyond logical zero.
            return { fitted: true, origin: { x: Math.max(0, (10 - bounds.x) * zoom),
                y: Math.max(0, (10 - bounds.y) * zoom) },
            centerPoint: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 } };
        }
        fitWidget(id, animate = false) {
            const entry = this.entries.get(id);
            if (!entry || this.disposed) return false;
            this._finishZoomAnimation();
            this._finish(true);
            this._select([id]);
            if (this.focusState?.id === id) {
                this.activate(id);
                const view = this.focusState.view;
                this._setFocusState(null);
                if (animate) this._animateZoom(view.zoom, this._centerAnchor(), { restoreView: view });
                else this._restoreView(view);
                return true;
            }
            const view = { zoom: this.zoom, ...this._viewPlacement(), contextFitNext: this.contextFitNext };
            this._setFocusState({ id, view });
            this.activate(id);
            const bounds = entry.rect;
            const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
            if (animate) this._animateZoom(this.fitZoom(bounds), this._centerAnchor(),
                { bounds, fallbackCenter: center, clearFocus: false });
            else if (!this._fitBounds(bounds)) this._centerAt(center);
            return true;
        }
        _viewPlacement() {
            return { origin: { ...this.origin }, centerPoint: this.centerPoint ? { ...this.centerPoint } : null,
                fitted: this.fitted, scrollLeft: Math.max(0, this.viewport.scrollLeft),
                scrollTop: Math.max(0, this.viewport.scrollTop) };
        }
        _setViewGeometry(view) {
            this.origin = view ? { ...view.origin } : { x: 0, y: 0 };
            this.centerPoint = view?.centerPoint ? { ...view.centerPoint } : null;
            this.fitted = view?.fitted ?? false;
        }
        _scrollMinimum({ zoom, origin, centerPoint, fitted }, axis, viewportSize) {
            const scale = fitted ? 1 : Math.max(1, zoom), offset = fitted ? 0 : origin[axis];
            const fill = (scale * 100) + '%', baseSize = viewportSize * scale + offset;
            const base = offset ? 'calc(' + fill + ' + ' + offset + 'px)' : fill;
            if (!centerPoint) return { size: baseSize, css: base };
            const center = (centerPoint[axis] + (fitted ? 10 : 0)) * zoom;
            return { size: Math.max(baseSize, viewportSize / 2 + center),
                css: 'max(' + base + ', calc(50% + ' + center + 'px))' };
        }
        _scrollExtent() {
            const { clientWidth, clientHeight } = this.viewport;
            return {
                width: Math.max(parseFloat(this.scaleLayer.style.width), this._scrollMinimum(this, 'x', clientWidth).size),
                height: Math.max(parseFloat(this.scaleLayer.style.height), this._scrollMinimum(this, 'y', clientHeight).size)
            };
        }
        _restoreScroll(view) {
            // The window or widget list may have changed since focus began.
            const { width, height } = this._scrollExtent();
            this.viewport.scrollLeft = clampScroll(view?.scrollLeft ?? 0, width, this.viewport.clientWidth);
            this.viewport.scrollTop = clampScroll(view?.scrollTop ?? 0, height, this.viewport.clientHeight);
        }
        _restoreView(view) {
            this.zoom = view.zoom;
            this._setViewGeometry(view);
            this.contextFitNext = view.contextFitNext;
            this._surfaceSize();
            this._restoreScroll(view);
            this.onZoomChange(this.zoom);
            this.onLayoutChange(this.serialize());
        }
        _centerAt(point) {
            // Near logical zero, alignment to the legal edge takes priority over centering.
            this.centerPoint = { x: Math.max(0, point.x), y: Math.max(0, point.y) };
            this._surfaceSize();
            this.viewport.scrollLeft = Math.max(0, this.origin.x + this.centerPoint.x * this.zoom - this.viewport.clientWidth / 2);
            this.viewport.scrollTop = Math.max(0, this.origin.y + this.centerPoint.y * this.zoom - this.viewport.clientHeight / 2);
            this.onLayoutChange(this.serialize());
        }
        _centerAnchor() {
            return { x: this.viewport.clientWidth / 2, y: this.viewport.clientHeight / 2 };
        }
        _canAnimateZoom() {
            return typeof this.window?.requestAnimationFrame === 'function' &&
                !this.window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        }
        _stepZoom(direction, anchor, animate = false) {
            if (!animate) this._finishZoomAnimation();
            const zoom = this.zoomAnimation?.to.zoom ?? this.zoom;
            const target = Math.max(0.25, Math.min(5, Math.round((zoom + direction * 0.1) * 100) / 100));
            const bounds = this._contentBounds();
            const fit = this.fitZoom(bounds);
            const snap = bounds && (fit - zoom) * direction > 0 && (target - fit) * direction >= 0;
            if (animate) this._animateZoom(snap ? fit : target, anchor, { bounds: snap ? bounds : null });
            else if (snap) this.fitAll(anchor);
            else this.setZoom(target, anchor);
        }
        _animateZoom(zoom, anchor, { bounds, centerOnAnchor, fallbackCenter = null, restoreView, clearFocus = Boolean(bounds) } = {}) {
            const pending = this.zoomAnimation;
            if (!restoreView && !bounds && !clearFocus && !centerOnAnchor &&
                zoom === (pending?.to.zoom ?? this.zoom) && !(pending?.fitted ?? this.fitted) &&
                (pending || (!this.origin.x && !this.origin.y))) return;
            this._finish(true);
            const { scrollLeft, scrollTop, clientWidth, clientHeight } = this.viewport;
            const from = pending?.current ?? { zoom: this.zoom,
                left: this.origin.x - scrollLeft, top: this.origin.y - scrollTop };
            const point = { x: (anchor.x - from.left) / from.zoom, y: (anchor.y - from.top) / from.zoom };
            const centerPoint = centerOnAnchor ? { x: Math.max(0, point.x), y: Math.max(0, point.y) } : fallbackCenter;
            const view = restoreView ?? { zoom, ...this._zoomPlacement(zoom, bounds, centerPoint) };
            const { width, height } = this._surfaceLayout(view);
            const scroll = restoreView ?? this._zoomScroll(view, anchor, point);
            const to = { zoom,
                left: view.origin.x - clampScroll(scroll.scrollLeft, width, clientWidth),
                top: view.origin.y - clampScroll(scroll.scrollTop, height, clientHeight) };
            const start = this.window.performance?.now?.();
            const target = { from, to, start, anchor, point, bounds, centerPoint, restoreView, fitted: view.fitted,
                clearFocus: clearFocus || pending?.clearFocus };
            if (pending) {
                Object.assign(pending, target);
                return;
            }
            this.zoomLayer.style.willChange = 'transform';
            const animation = this.zoomAnimation = { ...target, current: from, scrollLeft, scrollTop };
            animation.frame = this.window.requestAnimationFrame(time => this._zoomFrame(animation, time));
        }
        _zoomFrame(animation, time) {
            if (animation !== this.zoomAnimation) return;
            animation.start ??= time;
            const fraction = Math.max(0, (time - animation.start) / ZOOM_DURATION);
            if (fraction >= 1) {
                this._finishZoomAnimation();
                return;
            }
            const ease = 1 - (1 - fraction) ** 3;
            const { from, to, scrollLeft, scrollTop } = animation;
            const current = animation.current = {
                zoom: from.zoom + (to.zoom - from.zoom) * ease,
                left: from.left + (to.left - from.left) * ease,
                top: from.top + (to.top - from.top) * ease
            };
            // The wrapper transforms in screen pixels independently of the surface's CSS zoom.
            const scale = current.zoom / this.zoom;
            const left = current.left + scrollLeft - this.origin.x * scale;
            const top = current.top + scrollTop - this.origin.y * scale;
            this.zoomLayer.style.transform = `translate(${left}px, ${top}px) scale(${scale})`;
            animation.frame = this.window.requestAnimationFrame(next => this._zoomFrame(animation, next));
        }
        _zoomScroll({ zoom, origin, centerPoint }, anchor, point) {
            if (centerPoint) return { scrollLeft: origin.x + centerPoint.x * zoom - this.viewport.clientWidth / 2,
                scrollTop: origin.y + centerPoint.y * zoom - this.viewport.clientHeight / 2 };
            return { scrollLeft: origin.x + point.x * zoom - anchor.x,
                scrollTop: origin.y + point.y * zoom - anchor.y };
        }
        _cancelZoomAnimation() {
            if (!this.zoomAnimation) return;
            this.window.cancelAnimationFrame?.(this.zoomAnimation.frame);
            this.zoomAnimation = null;
            this.zoomLayer.style.transform = '';
            this.zoomLayer.style.willChange = '';
        }
        _finishZoomAnimation() {
            const animation = this.zoomAnimation;
            if (!animation) return;
            this._cancelZoomAnimation();
            const { to, anchor, point, bounds, centerPoint, restoreView, scrollLeft, scrollTop } = animation;
            if (animation.clearFocus) this._setFocusState(null);
            if (restoreView) { this._restoreView(restoreView); return; }
            if (to.zoom === this.zoom && !bounds && !centerPoint && !this.fitted && !this.origin.x && !this.origin.y &&
                Math.abs(to.left + scrollLeft) < 1e-9 && Math.abs(to.top + scrollTop) < 1e-9) return;
            this._applyZoom(to.zoom, anchor, point, bounds, centerPoint);
        }
        _zoomPlacement(zoom, bounds, centerPoint = null) {
            return this._fitPlacement(bounds, zoom) ?? { fitted: false, origin: { x: 0, y: 0 }, centerPoint };
        }
        _applyZoom(zoom, anchor, point, bounds, centerPoint) {
            this.zoom = zoom;
            this._setViewGeometry(this._zoomPlacement(zoom, bounds, centerPoint));
            this._surfaceSize();
            // Scrollbars can reduce the real fit area after native layout.
            const corrected = bounds ? this.fitZoom(bounds) : zoom;
            if (corrected < zoom) {
                this.zoom = corrected;
                this._setViewGeometry(this._zoomPlacement(corrected, bounds, centerPoint));
                this._surfaceSize();
            }
            this._restoreScroll(this._zoomScroll(this, anchor, point));
            this.onZoomChange(this.zoom);
            this.onLayoutChange(this.serialize());
        }
        _width() { return Math.max(this._viewportWidth(), ceil(Math.max(0,
            ...this._obstacles().map(rect => rect.x + rect.width)), this.step)); }
        _horizontalWheel(event) {
            if (event.ctrlKey && !event.metaKey) {
                event.preventDefault(); event.stopPropagation?.();
                const delta = event.deltaY || event.deltaX || 0;
                if (delta) {
                    const area = this.viewport.getBoundingClientRect();
                    this._stepZoom(-Math.sign(delta),
                        { x: event.clientX - area.left, y: event.clientY - area.top }, this._canAnimateZoom());
                }
                return;
            }
            if (event.ctrlKey || event.metaKey || event.target?.closest?.('select,input,textarea,[contenteditable="true"]')) return;
            if (!event.shiftKey && !(Math.abs(event.deltaX) > Math.abs(event.deltaY || 0))) return;
            const delta = event.deltaX || event.deltaY || 0;
            if (!delta) return;
            const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport.clientWidth : 1;
            const max = Math.max(0, this._scrollExtent().width - this.viewport.clientWidth);
            this.viewport.scrollLeft = Math.max(0, Math.min(max, this.viewport.scrollLeft + delta * scale));
            event.preventDefault();
            event.stopPropagation?.();
        }
        animateZoom(value, anchor = this._centerAnchor()) {
            if (this.disposed) return;
            if (this._canAnimateZoom()) this._animateZoom(normalizeZoom(value), anchor);
            else this.setZoom(value, anchor);
        }
        setZoom(value, anchor = this._centerAnchor()) {
            if (this.disposed) return;
            const zoom = normalizeZoom(value);
            this._cancelZoomAnimation();
            if (zoom === this.zoom && !this.fitted && this.origin.x === 0 && this.origin.y === 0) return;
            this._finish(true);
            this._applyZoom(zoom, anchor, {
                x: (this.viewport.scrollLeft + anchor.x - this.origin.x) / this.zoom,
                y: (this.viewport.scrollTop + anchor.y - this.origin.y) / this.zoom
            });
        }
        _obstacles(exclude) { return [...this.entries.values()].filter(entry => entry.id !== exclude).map(entry => entry.rect); }
        _sizeReference(type) {
            let reference = null;
            for (const entry of this.entries.values()) {
                if (entry.type === type && (!reference || entry.lastActivated >= reference.lastActivated)) reference = entry;
            }
            return reference;
        }
        _minimum(entry) {
            return { width: Math.min(this._viewportWidth(), ceil(entry.minWidth, this.step)),
                height: ceil(entry.minHeight, this.step) };
        }
        _normalize(rect, minimum = { width: 280, height: 180 }, fitViewport = false) {
            const width = Math.max(ceil(minimum.width, this.step), round(rect.width, this.step));
            return { x: Math.max(0, round(rect.x || 0, this.step)),
                y: Math.max(0, round(rect.y || 0, this.step)), width: fitViewport ? Math.min(this._viewportWidth(), width) : width,
                height: Math.max(ceil(minimum.height, this.step), round(rect.height, this.step)) };
        }

        _place(size, obstacles, availableWidth = this._width()) {
            const xs = [...new Set([0, ...obstacles.map(rect => rect.x + rect.width + this.step)])].sort((a, b) => a - b);
            const ys = [...new Set([0, ...obstacles.flatMap(rect => [rect.y, rect.y + rect.height + this.step])])].sort((a, b) => a - b);
            for (const y of ys) for (const x of xs) {
                const rect = { x, y, width: size.width, height: size.height };
                if (x + rect.width <= availableWidth && !obstacles.some(peer => overlaps(rect, peer))) return rect;
            }
            return { x: 0, y: ceil(Math.max(0, ...obstacles.map(rect => rect.y + rect.height)) + this.step, this.step),
                width: size.width, height: size.height };
        }

        findPlacement(size = {}) {
            return this._place(this._normalize({ x: 0, y: 0, width: size.width ?? 640,
                height: size.height ?? 300 }, { width: size.minWidth ?? 280, height: size.minHeight ?? 180 }, true), this._obstacles());
        }

        _surfaceLayout(view, extraBottom = 0, extraRight = 0) {
            const { zoom, origin, centerPoint, fitted } = view;
            const { clientWidth, clientHeight } = this.viewport;
            const centeredRight = centerPoint ? centerPoint.x + (clientWidth / 2 - origin.x) / zoom : 0;
            const centeredBottom = centerPoint ? centerPoint.y + (clientHeight / 2 - origin.y) / zoom : 0;
            const obstacles = this._obstacles();
            const right = Math.max(0, extraRight, ...obstacles.map(rect => rect.x + rect.width));
            const bottom = Math.max(0, extraBottom, ...obstacles.map(rect => rect.y + rect.height));
            // Keep room to pan around the anchor when zooming in; do not round the empty viewport into scrollbars.
            const minimumScale = Math.min(1, zoom);
            const gridWidth = ceil(Math.max(this.step, right), this.step), gridHeight = ceil(bottom, this.step);
            const surfaceWidth = Math.max(clientWidth / minimumScale, gridWidth, ceil(centeredRight, this.step));
            const surfaceHeight = Math.max((clientHeight || 0) / minimumScale, gridHeight, ceil(centeredBottom, this.step));
            const contentWidth = origin.x + (fitted ? right + 10 : gridWidth) * zoom;
            const contentHeight = origin.y + (fitted ? bottom + 10 : gridHeight) * zoom;
            const minimumX = this._scrollMinimum(view, 'x', clientWidth);
            const minimumY = this._scrollMinimum(view, 'y', clientHeight);
            return { surfaceWidth, surfaceHeight, contentWidth, contentHeight,
                width: Math.max(contentWidth, minimumX.size), height: Math.max(contentHeight, minimumY.size),
                minWidth: minimumX.css, minHeight: minimumY.css };
        }
        _surfaceSize(extraBottom = 0, extraRight = 0) {
            const { surfaceWidth, surfaceHeight, contentWidth, contentHeight, minWidth, minHeight } =
                this._surfaceLayout(this, extraBottom, extraRight);
            this.surface.style.width = surfaceWidth + 'px';
            this.surface.style.height = surfaceHeight + 'px';
            this.surface.style.setProperty?.('--workspace-step', this.step + 'px');
            this.surface.dataset.workspaceZoom = String(this.zoom);
            // Native layout zoom rerasterizes text instead of stretching a composited layer.
            this.surface.style.zoom = String(this.zoom);
            // CSS zoom also scales positioning; origin is measured in screen pixels.
            this.surface.style.left = this.origin.x / this.zoom + 'px';
            this.surface.style.top = this.origin.y / this.zoom + 'px';
            // Use CSS to fill the viewport at its true fractional size. Feeding the rounded
            // client dimensions back into the scrollable layer can toggle both scrollbars on every resize.
            Object.assign(this.scaleLayer.style, { width: contentWidth + 'px', height: contentHeight + 'px', minWidth, minHeight });
        }

        _apply(entry, rect) {
            const changedSize = !entry.rect || entry.rect.width !== rect.width || entry.rect.height !== rect.height;
            entry.rect = { ...rect };
            Object.assign(entry.element.style, { position: 'absolute', left: rect.x + 'px', top: rect.y + 'px',
                width: rect.width + 'px', height: rect.height + 'px' });
            if (changedSize) this.onResize(entry.id, { ...rect });
        }

        add({ id, type, title = type, element, handle, minWidth = 280, minHeight = 180, rect }) {
            if (this.disposed) throw new Error('Workspace is disposed');
            if (typeof id !== 'string' || !id || this.entries.has(id)) throw new Error('Widget ID must be unique');
            if (!element || !handle || typeof type !== 'string' || !type) throw new TypeError('Widget view and type are required');
            if (![minWidth, minHeight].every(value => Number.isFinite(value) && value > 0)) throw new RangeError('Invalid widget minimum');
            this._finishZoomAnimation();
            const entry = { id, type, title, element, handle, minWidth, minHeight, cleanups: [], resizeHandles: [], lastActivated: 0 };
            const reference = this._sizeReference(type);
            const initial = validRect(rect) ? rect : { x: 0, y: 0,
                width: reference?.rect.width ?? 640, height: reference?.rect.height ?? 300 };
            const size = this._normalize(initial, this._minimum(entry), !validRect(rect) && !reference);
            const placed = validRect(rect) && !this._obstacles().some(peer => overlaps(size, peer))
                ? size : this._place(size, this._obstacles());
            this.entries.set(id, entry);
            element.dataset.widgetId = id;
            element.dataset.widgetType = type;
            element.classList.add('workspace-widget');
            if (element.parentNode !== this.surface) this.surface.appendChild(element);
            this._bind(entry);
            this._apply(entry, placed);
            this._surfaceSize();
            this.onLayoutChange(this.serialize());
            return entry;
        }

        _bind(entry) {
            const { element, handle, cleanups } = entry;
            const focus = () => { if (!this.selectedIds.has(entry.id)) this._select([entry.id]); this.activate(entry.id); };
            this._listen(element, 'pointerdown', event => {
                if (event.button === 0 && event.ctrlKey && !interactive(event)) {
                    event.preventDefault(); event.stopPropagation?.();
                    const selected = new Set(this.selectedIds);
                    if (selected.has(entry.id)) selected.delete(entry.id);
                    else selected.add(entry.id);
                    this._select([...selected]);
                    if (selected.has(entry.id)) this.activate(entry.id);
                    else if (this.activeId === entry.id) this.activate([...selected].at(-1) ?? null);
                    return;
                }
                focus();
            }, cleanups, { capture: true });
            this._listen(element, 'focusin', focus, cleanups);
            handle.classList.add('workspace-drag-handle');
            handle.dataset.widgetHandle = entry.id;
            handle.tabIndex = 0;
            handle.style.touchAction = 'none';
            handle.setAttribute('aria-label', `${entry.title}: arrow keys move, Shift + arrows resize, Delete removes`);
            const bind = (target, direction) => {
                this._listen(target, 'pointerdown', event => {
                    if (event.button !== 0 || this.gesture || interactive(event)) return;
                    focus();
                    if (direction !== 'move') this._select([entry.id]);
                    const group = direction === 'move' && this.selectedIds.size > 1 ?
                        [...this.selectedIds].map(id => ({ entry: this.entries.get(id), rect: { ...this.entries.get(id).rect } })) : null;
                    this._start({ entry, direction, group, handle: target, rect: { ...entry.rect } }, event);
                    try { target.setPointerCapture?.(event.pointerId); } catch { /* Document listeners still complete the gesture. */ }
                }, cleanups);
                this._listen(target, 'lostpointercapture', event => {
                    if (event.pointerId === this.gesture?.pointerId) this._finish(true);
                }, cleanups);
            };
            bind(handle, 'move');
            this._listen(handle, 'dblclick', event => {
                if (interactive(event)) return;
                event.preventDefault(); event.stopPropagation?.();
                this.fitWidget(entry.id, this._canAnimateZoom());
            }, cleanups);
            for (const direction of ['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw']) {
                const edge = this.document.createElement('div');
                edge.className = 'workspace-resize-handle workspace-resize-' + direction;
                edge.dataset.direction = direction;
                edge.dataset.widgetId = entry.id;
                edge.style.touchAction = 'none';
                edge.setAttribute('aria-hidden', 'true');
                element.appendChild(edge);
                entry.resizeHandles.push(edge);
                bind(edge, direction);
            }
            this._listen(handle, 'keydown', event => {
                if (interactive(event) || event.ctrlKey || event.metaKey || event.altKey) return;
                if (event.key === 'Backspace') {
                    event.preventDefault(); this.onDelete(entry.id); return;
                }
                const offset = { ArrowLeft: [-this.step, 0], ArrowRight: [this.step, 0],
                    ArrowUp: [0, -this.step], ArrowDown: [0, this.step] }[event.key];
                if (!offset) return;
                this._finishZoomAnimation();
                focus();
                this._change(entry, entry.rect, event.shiftKey ? 'se' : 'move', ...offset);
                this.onLayoutChange(this.serialize());
                event.preventDefault();
            }, cleanups);
        }

        _start(details, event) {
            const bodyStyle = this.document.body.style;
            this.gesture = { ...details, pointerId: event.pointerId, x: event.clientX, y: event.clientY,
                scrollLeft: this.viewport.scrollLeft, scrollTop: this.viewport.scrollTop,
                anchor: details.direction === 'move' ? this._point(event) : null,
                cursor: bodyStyle.cursor, userSelect: bodyStyle.userSelect };
            bodyStyle.cursor = details.marquee ? 'crosshair' : details.direction === 'move' || details.library ? 'grabbing' : details.direction + '-resize';
            bodyStyle.userSelect = 'none';
            event.preventDefault();
        }

        _change(entry, start, direction, dx, dy) {
            const bounds = { width: ceil(Math.max(this._width(), start.x + start.width + Math.max(0, dx)), this.step),
                height: ceil(Math.max(parseFloat(this.surface.style.height),
                start.y + start.height + Math.max(0, dy)), this.step) };
            const options = { step: this.step, obstacles: this._obstacles(entry.id) };
            const rect = direction === 'move' ? moveWorkspaceRect(start, dx, dy, bounds, this._minimum(entry), options)
                : resizeWorkspaceRect(start, direction, dx, dy, bounds, this._minimum(entry), options);
            this._apply(entry, rect);
            this._surfaceSize();
        }

        _pointerMove(event) {
            const area = this.viewport.getBoundingClientRect();
            this.pointerInside = event.clientX >= area.left && event.clientX < area.right &&
                event.clientY >= area.top && event.clientY < area.bottom;
            const g = this.gesture;
            if (!g || g.pointerId !== event.pointerId) return;
            if (g.library) { this._libraryPreview(event); return; }
            if (g.marquee) {
                const point = this._point(event);
                const rect = { x: Math.min(g.start.x, point.x), y: Math.min(g.start.y, point.y),
                    width: Math.abs(point.x - g.start.x), height: Math.abs(point.y - g.start.y) };
                Object.assign(g.preview.style, { left: rect.x + 'px', top: rect.y + 'px', width: rect.width + 'px', height: rect.height + 'px' });
                this._select([...this.entries.values()].filter(entry => overlaps(rect, entry.rect)).map(entry => entry.id));
                return;
            }
            g.dx = (event.clientX - g.x + this.viewport.scrollLeft - g.scrollLeft) / this.zoom;
            g.dy = (event.clientY - g.y + this.viewport.scrollTop - g.scrollTop) / this.zoom;
            if (g.group) this._moveGroup(g.group, g.dx, g.dy);
            else this._change(g.entry, g.rect, g.direction, g.dx, g.dy);
        }

        _moveGroup(group, dx, dy) {
            dx = Math.max(-Math.min(...group.map(item => item.rect.x)), round(dx, this.step));
            dy = Math.max(-Math.min(...group.map(item => item.rect.y)), round(dy, this.step));
            const ids = new Set(group.map(item => item.entry.id));
            const peers = [...this.entries.values()].filter(entry => !ids.has(entry.id)).map(entry => entry.rect);
            const valid = (x, y) => group.every(({ rect }) => rect.x + x >= 0 && rect.y + y >= 0 &&
                !peers.some(peer => overlaps({ ...rect, x: rect.x + x, y: rect.y + y }, peer)));
            if (valid(dx, dy)) {
                for (const { entry, rect } of group) this._apply(entry, { ...rect, x: rect.x + dx, y: rect.y + dy });
                this._surfaceSize(); return;
            }
            let best = { x: 0, y: 0 }, distance = Infinity;
            const xs = new Set([0, dx]), ys = new Set([0, dy]);
            for (const { rect } of group) for (const peer of peers) {
                xs.add(Math.floor((peer.x - rect.x - rect.width) / this.step) * this.step);
                xs.add(ceil(peer.x + peer.width - rect.x, this.step));
                ys.add(Math.floor((peer.y - rect.y - rect.height) / this.step) * this.step);
                ys.add(ceil(peer.y + peer.height - rect.y, this.step));
            }
            for (const x of xs) for (const y of ys) {
                const score = (x - dx) ** 2 + (y - dy) ** 2;
                if (score < distance && valid(x, y)) { best = { x, y }; distance = score; }
            }
            for (const { entry, rect } of group) this._apply(entry, { ...rect, x: rect.x + best.x, y: rect.y + best.y });
            this._surfaceSize();
        }

        _pointerUp(event) {
            if (event.pointerId !== this.gesture?.pointerId) return;
            if (this.gesture.library) this._libraryPreview(event);
            this._finish(this.gesture.direction === 'move' && this.cancelWidgetDrop(event));
        }

        _finish(cancelled) {
            const g = this.gesture;
            if (!g) return;
            this.gesture = null;
            Object.assign(this.document.body.style, { cursor: g.cursor, userSelect: g.userSelect });
            if (g.marquee) {
                g.preview.remove();
                if (cancelled) this._select([]);
                else if (this.selectedIds.size) this.activate(this.selectedIds.values().next().value);
            } else if (g.library) {
                g.preview.remove();
                this._surfaceSize();
                if (!cancelled && g.dropRect) this.onDrop({ type: g.type, rect: { ...g.dropRect } });
            } else {
                try { g.handle.releasePointerCapture?.(g.pointerId); } catch { /* Capture may already be released. */ }
                const items = g.group ?? [{ entry: g.entry, rect: g.rect }];
                const changed = items.some(({ entry, rect }) => ['x', 'y', 'width', 'height'].some(key => entry.rect[key] !== rect[key]));
                if (cancelled && changed) {
                    for (const { entry, rect } of items) this._apply(entry, rect);
                    this._surfaceSize();
                } else if (!cancelled && (changed || g.layoutRefreshPending)) this.refresh();
            }
        }

        draggedWidgets(pointerId) {
            const drag = this.gesture;
            if (!drag || drag.pointerId !== pointerId || drag.direction !== 'move') return null;
            const group = drag.group ?? [{ entry: drag.entry, rect: drag.rect }];
            return { activeId: drag.entry.id, anchor: drag.anchor,
                items: group.map(({ entry, rect }) => ({ id: entry.id, title: entry.title, rect,
                    minimum: { width: entry.minWidth, height: entry.minHeight } })) };
        }

        widgetTransferRects(drag, event) {
            const area = this.viewport.getBoundingClientRect();
            if (event.clientX < area.left || event.clientX >= area.right ||
                event.clientY < area.top || event.clientY >= area.bottom) return [];
            const point = this._point(event), ids = new Set(drag.items.map(item => item.id));
            const obstacles = [...this.entries.values()].filter(entry => !ids.has(entry.id)).map(entry => entry.rect);
            return drag.items.map(({ id, rect, minimum }) => {
                const limits = { ...minimum, width: Math.min(minimum.width, this._viewportWidth()) };
                const desired = this._normalize({ ...rect, x: rect.x + point.x - drag.anchor.x,
                    y: rect.y + point.y - drag.anchor.y }, limits);
                let placed = desired;
                if (obstacles.some(peer => overlaps(desired, peer))) {
                    const width = ceil(Math.max(this._width(), desired.x + desired.width), this.step);
                    const fallback = this._place(desired, obstacles, width);
                    const bounds = { width, height: ceil(Math.max(desired.y, fallback.y) + desired.height, this.step) };
                    placed = moveWorkspaceRect(fallback, desired.x - fallback.x, desired.y - fallback.y,
                        bounds, limits, { obstacles, step: this.step });
                }
                obstacles.push(placed);
                return { id, rect: placed };
            });
        }

        selectWidgets(ids, activeId) {
            this._select(ids);
            this.activate(activeId);
        }

        beginLibraryDrag(type, event, size = {}) {
            if (this.disposed || this.gesture || event.button !== 0) return false;
            this._finishZoomAnimation();
            const reference = this._sizeReference(type);
            size = { width: reference?.rect.width ?? 640, height: reference?.rect.height ?? 300, ...size };
            const preview = this.document.createElement('div');
            preview.className = 'widget-drop-preview';
            preview.hidden = true;
            preview.setAttribute('aria-hidden', 'true');
            Object.assign(preview.style, { position: 'absolute', pointerEvents: 'none' });
            this.surface.appendChild(preview);
            this._start({ library: true, type, size, preview, fitViewport: !reference }, event);
            this._libraryPreview(event);
            return true;
        }

        _libraryPreview(event) {
            const g = this.gesture;
            const area = this.viewport.getBoundingClientRect();
            const inside = event.clientX >= area.left && event.clientX < area.right &&
                event.clientY >= area.top && event.clientY < area.bottom;
            g.preview.hidden = !inside;
            g.dropRect = null;
            if (!inside) { this._surfaceSize(); return; }
            const desired = this._normalize({ ...this._point(event),
                width: g.size.width, height: g.size.height }, undefined, g.fitViewport);
            const obstacles = this._obstacles();
            g.dropRect = obstacles.some(rect => overlaps(desired, rect)) ? this._place(desired, obstacles) : desired;
            Object.assign(g.preview.style, { left: g.dropRect.x + 'px', top: g.dropRect.y + 'px',
                width: g.dropRect.width + 'px', height: g.dropRect.height + 'px' });
            this._surfaceSize(g.dropRect.y + g.dropRect.height, g.dropRect.x + g.dropRect.width);
        }

        activate(id) {
            if (id !== null && !this.entries.has(id)) return false;
            if (id === this.activeId) return true;
            for (const entry of this.entries.values()) {
                entry.element.classList[entry.id === id ? 'add' : 'remove']('workspace-panel-active');
            }
            this.activeId = id;
            if (id !== null) this.entries.get(id).lastActivated = ++this.activationSequence;
            if (!this.disposed) this.onActivate(id);
            return true;
        }

        remove(id) {
            const entry = this.entries.get(id);
            if (!entry) return false;
            this._finishZoomAnimation();
            if (this.focusState?.id === id) this._setFocusState(null);
            if (this.gesture?.entry === entry || this.gesture?.group?.some(item => item.entry === entry) || this.gesture?.library || this.gesture?.marquee) this._finish(true);
            for (const cleanup of entry.cleanups) cleanup();
            for (const handle of entry.resizeHandles) handle.remove();
            entry.element.remove();
            this.entries.delete(id);
            this.selectedIds.delete(id);
            if (this.activeId === id) this.activate(this.entries.keys().next().value ?? null);
            this._surfaceSize();
            if (!this.disposed) this.onLayoutChange(this.serialize());
            return true;
        }

        scheduleRefresh() {
            if (this.disposed || this.resizeFrame != null) return;
            if (typeof this.window?.requestAnimationFrame !== 'function') {
                this.refresh();
                return;
            }
            this.resizeFrame = this.window.requestAnimationFrame(() => {
                this.resizeFrame = null;
                this.refresh();
            });
        }

        settleView() {
            this._finishZoomAnimation();
            this._finish(true);
        }

        getRect(id) { const rect = this.entries.get(id)?.rect; return rect ? { ...rect } : null; }
        serialize({ committed = false } = {}) {
            const drag = committed ? this.gesture : null;
            const original = drag?.entry ? new Map((drag.group ?? [{ entry: drag.entry, rect: drag.rect }])
                .map(({ entry, rect }) => [entry.id, rect])) : null;
            const view = this._viewPlacement();
            const positioned = view.scrollLeft || view.scrollTop || view.origin.x || view.origin.y || view.fitted || view.centerPoint;
            return { step: this.step, zoom: this.zoom, ...(positioned ? { view } : {}),
                rects: Object.fromEntries([...this.entries].map(([id, entry]) => [id, { ...(original?.get(id) ?? entry.rect) }])) };
        }

        restore(layout) {
            if (!layout || !STEPS.includes(layout.step) || !layout.rects || typeof layout.rects !== 'object' || Array.isArray(layout.rects)) return false;
            const zoom = layout.zoom === undefined ? 1 : layout.zoom;
            if (!validZoom(zoom) || layout.view !== undefined && !validWorkspaceView(layout.view)) return false;
            const ids = [...this.entries.keys()], rects = ids.map(id => layout.rects[id]);
            if (Object.keys(layout.rects).length !== ids.length || !ids.every(id => Object.hasOwn(layout.rects, id)) || !rects.every(validRect)) return false;
            for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
                if (overlaps(rects[i], rects[j])) return false;
            }
            this._cancelZoomAnimation();
            this._finish(true);
            this.step = layout.step;
            this.zoom = Math.round(zoom * 100) / 100;
            this._setViewGeometry(layout.view);
            this._setFocusState(null);
            this._select([]);
            for (const [id, entry] of this.entries) entry.rect = { ...layout.rects[id] };
            this.refresh({ notifyResize: true, restoredView: layout.view ?? null });
            this.onZoomChange(this.zoom);
            return true;
        }

        refresh({ notifyResize = false, restoredView } = {}) {
            if (this.disposed) return;
            this._finishZoomAnimation();
            const g = this.gesture;
            if (g) {
                // Wrapped widget chrome can change its minimum size mid-drag.
                // Reapply the pointer delta using that limit, without cancelling or moving the opposite edge.
                if (!g.library && !g.marquee) {
                    g.layoutRefreshPending = true;
                    if (g.group) this._moveGroup(g.group, g.dx ?? 0, g.dy ?? 0);
                    else this._change(g.entry, g.rect, g.direction, g.dx ?? 0, g.dy ?? 0);
                }
                return;
            }
            const obstacles = [];
            for (const entry of this.entries.values()) {
                const desired = this._normalize(entry.rect, this._minimum(entry));
                const rect = obstacles.some(peer => overlaps(desired, peer)) ? this._place(desired, obstacles) : desired;
                this._apply(entry, rect);
                if (notifyResize) this.onResize(entry.id, { ...rect });
                obstacles.push(rect);
            }
            this._surfaceSize();
            if (restoredView !== undefined) this._restoreScroll(restoredView);
            this.onLayoutChange(this.serialize());
        }

        setStep(step) {
            if (!STEPS.includes(step)) throw new RangeError('Workspace step must be 10, 20 or 40');
            this._finishZoomAnimation();
            this._finish(true);
            this.step = step;
            this.refresh();
        }

        reset() {
            this._cancelZoomAnimation();
            this._finish(true);
            this._setFocusState(null);
            const obstacles = [];
            for (const entry of this.entries.values()) {
                const rect = this._place(this._normalize({ x: 0, y: 0, width: 640, height: 300 }, this._minimum(entry), true),
                    obstacles, this._viewportWidth());
                this._apply(entry, rect);
                obstacles.push(rect);
            }
            this._surfaceSize();
            this.onLayoutChange(this.serialize());
        }

        dispose() {
            if (this.disposed) return;
            this._cancelZoomAnimation();
            this._finish(true);
            this.disposed = true;
            this.observer?.disconnect();
            if (this.resizeFrame != null) this.window.cancelAnimationFrame(this.resizeFrame);
            for (const cleanup of this.cleanups) cleanup();
            for (const id of [...this.entries.keys()]) this.remove(id);
        }
    }

    root.SerialPlotter ??= {};
    Object.assign(root.SerialPlotter, { WidgetWorkspace, validWorkspaceView });
    if (typeof module !== 'undefined' && module.exports) module.exports = { WidgetWorkspace, validWorkspaceView };
})(typeof globalThis !== 'undefined' ? globalThis : this);
