// SPDX-License-Identifier: GPL-2.0-or-later WITH GStreamer-exception-2008
// SPDX-FileCopyrightText: 2026 The Sushi authors

/**
 * Functionality to free widgets with cyclic references, e.g. windows and dialogs.
 *
 * Connecting a child's signal to a closure that captures an ancestor widget forms a
 * cycle (child -> closure -> ancestor wrapper -> child). While the child is kept
 * alive by its parent from C, the garbage collector can't resolve this cycle.
 * Disposing the ancestor unparents its children and breaks it.
 *
 * Note that due to the lifetime of the wrappers themselves, weak callbacks only
 * work on classes declared in JavaScript, not on native GObject classes.
 */

import GLib from 'gi://GLib';
import System from 'system';

let collectPending = false;

/** On idle disposes `obj` and frees it via garbage collection.
 *  `obj` or its widgets must not be used after this call.
 *  @param {GObject.Object} obj */
export function disposeLater(obj) {
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        obj.run_dispose();
        return GLib.SOURCE_REMOVE;
    });
    if (!collectPending) {
        // Lower priority makes this run after all pending disposes finished
        collectPending = true;
        GLib.idle_add(GLib.PRIORITY_LOW, collect);
    }
}

function collect() {
    // Promisified, as GJS frees objects kept alive by a WeakRef only after a promise job.
    Promise.resolve().then(() => {
        GLib.idle_add(GLib.PRIORITY_LOW, () => {
            collectPending = false;
            System.gc();
            return GLib.SOURCE_REMOVE;
        });
    });
    return GLib.SOURCE_REMOVE;
}

/** Calls bound `method` as long as the method's GObject exists, a no-op otherwise.
 *  Only holds a weak reference to `owner`.
 *  @template {GObject.Object} T
 *  @param {T} owner
 *  @param {(this: T, ...args: any[]) => any} method
 *  @return {(...args: any[]) => any} */
export function weakCallback(owner, method) {
    const ref = new WeakRef(owner);
    return (...args) => {
        const obj = ref.deref();
        return obj !== undefined ? method.apply(obj, args) : undefined;
    };
}

/** Connect using `weakCallback`.
 *  @template {GObject.Object} T
 *  @param {GObject.Object} obj
 *  @param {string} signal
 *  @param {T} owner
 *  @param {(this: T, ...args: any[]) => any} method
 *  @return {number} */
export function connectWeak(obj, signal, owner, method) {
    return obj.connect(signal, weakCallback(owner, method));
}
