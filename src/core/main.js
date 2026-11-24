/* SPDX-License-Identifier: GPL-2.0-or-later WITH GStreamer-exception-2008
 * SPDX-FileCopyrightText: 2011 Red Hat, Inc.
 *
 * Authors: Cosimo Cecchi <cosimoc@redhat.com>
 */

import 'gi://Adw?version=1';
import 'gi://GLib?version=2.0';
import 'gi://GObject?version=2.0';
import 'gi://Gdk?version=4.0';
import 'gi://Gio?version=2.0';
import 'gi://GioUnix?version=2.0';
import 'gi://Gly?version=2';
import 'gi://GlyGtk4?version=2';
import 'gi://Gst?version=1.0';
import 'gi://GstTag?version=1.0';
import 'gi://Gtk?version=4.0';
import 'gi://GtkSource?version=5';
import 'gi://Pango?version=1.0';
import 'gi://PapersDocument?version=4.0';
import 'gi://PapersView?version=4.0';
import 'gi://Sushi?version=1.0';

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Application} from './application.js';

/* Prevent Webkit from stealing SIGUSR1, as GJS uses it for heap dumps */
if (GLib.getenv('GJS_DEBUG_HEAP_OUTPUT'))
    GLib.setenv('JSC_SIGNAL_FOR_GC', /* SIGUSR2 */ '12', /* overwrite */ true);

pkg.initGettext();
GLib.setenv('PULSE_PROP_application.icon_name', pkg.name, /* overwrite */ true);
GLib.set_application_name(_('Sushi'));

export async function main(argv) {
    const application = new Application({
        application_id: pkg.name,
        flags: Gio.ApplicationFlags.IS_SERVICE,
        inactivity_timeout: 12000,
    });
    if (GLib.getenv('SUSHI_PERSIST'))
        application.hold();
    await application.runAsync(argv);
}
