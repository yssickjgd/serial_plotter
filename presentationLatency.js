/** Tracks real-time progress without retaining sample data or scheduling a draw. */
(function (root) {
    const latencyInterval = 250;
    const eventLimit = 2048;

    class PresentationLatency {
        constructor() {
            this.mode = 'observe';
            this.records = new Map();
            this.log = [];
            this.logHead = 0;
        }

        setMode(mode) {
            if (!['off', 'observe', 'auto'].includes(mode) || mode === this.mode) return;
            this.mode = mode;
            for (const row of this.records.values()) {
                row.promoted = false;
                row.high = row.low = 0;
            }
            if (mode === 'off') this.records.clear();
        }

        remove(widget) { this.records.delete(widget); }

        event(row, kind, now, value) {
            const event = { widgetId: row.widget.id, title: row.widget.title, kind, at: now, value };
            if (this.log.length < eventLimit) this.log.push(event);
            else {
                this.log[this.logHead] = event;
                this.logHead = (this.logHead + 1) % eventLimit;
            }
        }

        events() { return [...this.log.slice(this.logHead), ...this.log.slice(0, this.logHead)]; }

        rowFor(widget, sample, now) {
            let row = this.records.get(widget);
            if (!row || row.epoch !== sample.epoch || row.source !== sample.source || row.mode !== sample.mode ||
                row.binding !== sample.binding) {
                if (row?.promoted) this.event(row, 'priority-down', now, 'generation');
                row = { widget, epoch: sample.epoch, source: sample.source, mode: sample.mode, binding: sample.binding,
                    tracks: new Map(), high: 0, low: 0, promoted: false, updates: 0, samples: [], maxWaitMs: 0 };
                this.records.set(widget, row);
            }
            return row;
        }

        update(row, sample, now, drawCost) {
            const previous = row.tracks;
            row.tracks = new Map();
            let effective = false, delay = -1, queueDelay = -1, endToEnd = -1;
            for (const track of sample.tracks) {
                const old = previous.get(track.id);
                const advanced = Number.isFinite(track.painted) && (!old || !(track.painted <= old.painted));
                const queued = sample.active && sample.queued && Number.isFinite(track.ready) &&
                    !(track.ready <= track.painted);
                const started = old?.waitingSince;
                if (drawCost !== undefined && sample.active && advanced) {
                    effective = true;
                    const resultAt = track.paintedReadyAt ?? (track.painted === track.ready ? track.readyAt : undefined);
                    const queuedAt = drawCost.queuedAt ?? started ?? drawCost.startedAt;
                    const readyAt = resultAt ?? started ?? queuedAt;
                    delay = Math.max(delay, now - readyAt);
                    queueDelay = Math.max(queueDelay, drawCost.startedAt - Math.max(queuedAt, resultAt ?? -Infinity));
                    if (track.paintedAt >= 1e12 && sample.wallNow >= track.paintedAt)
                        endToEnd = Math.max(endToEnd, sample.wallNow - track.paintedAt);
                }
                const earliest = Math.min(now, Math.max(sample.queuedAt ?? now, track.readyAt ?? -Infinity));
                const waitingSince = queued ? advanced ? earliest : started ?? earliest : null;
                row.tracks.set(track.id, { ...track, waitingSince, status: queued ? 'paint-queued' : track.status,
                    endToEndMs: track.paintedAt >= 1e12 && sample.wallNow >= track.paintedAt ? sample.wallNow - track.paintedAt : null });
            }
            if (effective) {
                row.updates++;
                row.drawDelayMs = Math.max(0, delay);
                row.queueDelayMs = Math.max(0, queueDelay);
                row.endToEndMs = endToEnd >= 0 ? endToEnd : null;
                row.lastDrawMs = drawCost.duration;
                row.maxWaitMs = Math.max(row.maxWaitMs, row.drawDelayMs);
            }
            row.waitingSince = Infinity;
            for (const track of row.tracks.values()) {
                if (track.waitingSince != null) row.waitingSince = Math.min(row.waitingSince, track.waitingSince);
            }
            row.active = sample.active;
            row.sourceReadyAt = sample.sourceReadyAt;
            row.deliveredThrough = sample.deliveredThrough;
            row.waitingSources = sample.waitingSources ?? [];
            const state = row.waitingSince < Infinity ? 'paint-queued' : sample.status ?? 'current';
            if (state !== row.status) this.event(row, 'stage', now, state);
            row.status = state;
            if (Number.isFinite(row.waitingSince)) row.maxWaitMs = Math.max(row.maxWaitMs, now - row.waitingSince);
            const stall = Math.max(this.wait(row, now), delay);
            if (!row.stalled && stall >= 1000) this.event(row, 'long-stall', now, stall);
            row.stalled = this.wait(row, now) >= 1000;
        }

        observe(widget, sample, now) {
            if (this.mode === 'off') return;
            const row = this.rowFor(widget, sample, now);
            this.update(row, sample, now);
            const wait = this.wait(row, now);
            row.high = wait >= 200 ? row.high + 1 : 0;
            row.low = wait < 80 ? row.low + 1 : 0;
            if (row.promoted && (!row.active || row.low >= 3)) {
                this.event(row, 'priority-down', now, now - row.promotedAt);
                row.promoted = false;
            } else if (!row.promoted && this.mode === 'auto' && row.high >= 2 && row.active) {
                this.event(row, 'priority-up', now, wait);
                row.promoted = true;
                row.promotedAt = now;
            }
            row.samples.push({ at: now, updates: row.updates });
            if (row.samples.length > 21) row.samples.shift();
        }

        painted(widget, sample, now, duration = 0, queuedAt) {
            if (this.mode === 'off') return;
            const row = this.rowFor(widget, sample, now);
            this.update(row, sample, now, { startedAt: now - duration, duration, queuedAt });
        }

        wait(row, now) { return Number.isFinite(row?.waitingSince) ? Math.max(0, now - row.waitingSince) : 0; }
        waitFor(widget, now) { return this.wait(this.records.get(widget), now); }
        isPromoted(widget) {
            const row = this.records.get(widget);
            return this.mode === 'auto' && Boolean(row?.promoted && row.active && Number.isFinite(row.waitingSince));
        }
        canBorrow(widget) { return (this.records.get(widget)?.lastDrawMs ?? 0) <= 5; }

        summary(now) {
            return Array.from(this.records.values(), row => {
                const first = row.samples[0];
                const elapsed = first ? (now - first.at) / 1000 : 0;
                return { id: row.widget.id, title: row.widget.title, mode: row.mode, status: row.status,
                    waitingMs: this.wait(row, now), maxWaitMs: row.maxWaitMs, drawDelayMs: row.drawDelayMs ?? null,
                    queueDelayMs: row.queueDelayMs ?? null,
                    endToEndMs: row.endToEndMs ?? null, lastDrawMs: row.lastDrawMs ?? null, updates: row.updates,
                    effectiveRate: elapsed > 0 ? (row.updates - first.updates) / elapsed : 0,
                    promoted: this.isPromoted(row.widget), sourceReadyAt: row.sourceReadyAt ?? null,
                    deliveredThrough: row.deliveredThrough ?? null, waitingSources: row.waitingSources,
                    tracks: Array.from(row.tracks.values(), ({ id, ready, eligible, painted, endToEndMs, status, sources, synchronizedThrough }) =>
                        ({ id, ready, eligible, painted, endToEndMs, status, sources, synchronizedThrough })) };
            }).sort((a, b) => b.waitingMs - a.waitingMs || b.maxWaitMs - a.maxWaitMs);
        }
    }

    Object.assign(root.SerialPlotter ??= {}, { PresentationLatency, latencyInterval });
    if (typeof module !== 'undefined') module.exports = { PresentationLatency, latencyInterval };
})(globalThis);
