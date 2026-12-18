/* SPDX-License-Identifier: GPL-2.0-or-later WITH GStreamer-exception-2008
 * SPDX-FileCopyrightText: 2011 Red Hat, Inc.
 *
 * Authors: Cosimo Cecchi <cosimoc@redhat.com>
 */

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {FallbackRenderer} from '../viewers/fallback.js';
import {HoverManager} from '../util/hoverManager.js';
import {RendererWrapper} from '../widgets/rendererWrapper.js';
import {selectRenderer} from './rendererSelector.js';
import {METADATA_KEY_CUSTOM_ICON, METADATA_KEY_CUSTOM_ICON_NAME} from '../util/customIcon.js';
import {Renderer, isRendererReady, stopRenderer} from './renderer.js';
import {setupActions} from '../util/action.js';
import {Connection} from '../util/connection.js';
import {isCancelledError, isGLibError, WrappedError} from '../util/error.js';
import {disposeLater, weakCallback} from '../util/lifetime.js';
import {SourceId} from '../util/source.js';
import {ShyBin} from '../widgets/shyBin.js';

Gio._promisify(Gtk.FileLauncher.prototype, 'launch', 'launch_finish');

const MIN_WIDTH = 340;
const MIN_HEIGHT = 294;
const ACCEPTABLE_USER_ACTION_DELAY_IN_MS = 200;
const MAXIMUM_RENDERER_LOAD_DELAY_IN_MS = 10000;

export class MainWindow extends Adw.ApplicationWindow {
    static {
        GObject.registerClass({
            Template: 'resource:///org/gnome/NautilusPreviewer/ui/mainWindow.ui',
            InternalChildren: [
                'toolbar_view', 'titlebar', 'fullscreen_button', 'mainStack', 'spinner', 'toast_overlay',
            ],
            Properties: {
                file: GObject.ParamSpec.object(
                    'file',
                    'Current File',
                    null,
                    GObject.ParamFlags.READWRITE | GObject.ParamFlags.STATIC_NAME,
                    Gio.File
                ),
                'subtitle': GObject.ParamSpec.string(
                    'subtitle',
                    null,
                    null,
                    GObject.ParamFlags.READABLE,
                    null
                ),
                'subtitle-visible': GObject.ParamSpec.boolean(
                    'subtitle-visible',
                    null,
                    null,
                    GObject.ParamFlags.READABLE,
                    false
                ),
            },
        }, this);
    }

    #renderer = null;
    #rendererSignals = new GObject.SignalGroup({targetType: Renderer});
    #fileInfo = null;
    #surfaceScaleNotifyHandleId = new Connection('notify::scale', () => this.#onScaleChanged());
    #requestedDefaultWidth = MIN_WIDTH;
    #requestedDefaultHeight = MIN_HEIGHT;
    #scaledByUser = false;
    #spinnerDelayId = new SourceId(GLib.PRIORITY_DEFAULT_IDLE);
    #loadingTimeoutId = new SourceId(GLib.PRIORITY_DEFAULT_IDLE);
    #presentTimeoutId = new SourceId(GLib.PRIORITY_HIGH);
    #retrySetDefaultSizeTimeoutId = new SourceId();
    #recentlyReceivedFocus = false;

    constructor(application) {
        GObject.type_ensure(ShyBin);

        super({
            application,
            widthRequest: MIN_WIDTH,
            heightRequest: MIN_HEIGHT,
            defaultWidth: MIN_WIDTH,
            defaultHeight: MIN_HEIGHT,
        });

        setupActions(this, 'win', [
            ['fullscreen', () => this.#toggleFullscreen()],
            ['open-file', () => this.#openFile()],
        ]);

        this._fileQueryCancellable = null;
        this._file = null;

        this._animating = 0;
        /* Avoid reference cycle by using weak callbacks */
        this.#rendererSignals.connect_closure(
            'ready', weakCallback(this, this.#embedRenderer), false);
        this.#rendererSignals.connect_closure(
            'failed', weakCallback(this, this.#onRendererFailed), false);
        this.#rendererSignals.connect_closure(
            'toast', weakCallback(this, this.#onRendererToast), false);

        this._hoverManager = new HoverManager(this._toolbar_view, this._titlebar);

        this.connect('notify::default-width', this.#checkScaledByUser);
        this.connect('notify::default-height', this.#checkScaledByUser);
        this.connect('notify::is-active', this.#onIsActiveChanged);
        this.connect('realize', this.#onRealize);
        this.connect('unrealize', this.#onUnrealize);
    }

    vfunc_close_request() {
        this.#cleanupRenderer();
        this.#spinnerDelayId.remove();
        this.#loadingTimeoutId.remove();
        this.#presentTimeoutId.remove();
        this.#retrySetDefaultSizeTimeoutId.remove();
        this._fileQueryCancellable?.cancel();
        disposeLater(this);

        return super.vfunc_close_request();
    }

    get file() {
        return this._file;
    }

    set file(newFile) {
        this._file = newFile;
        this.#fileInfo = null;
        this._createRenderer();
        this.notify('file');
    }

    get subtitle() {
        const parent = this._file?.get_parent();

        if (parent) {
            if (this._file.is_native())
                return parent.get_path();

            const uri = parent.get_parse_name();

            if (uri) {
                switch (parent.get_uri_scheme()) {
                case 'trash':
                    return _('Trash');

                case 'recent':
                    return _('Recent');

                default:
                    return uri;
                }
            }
        }

        return null;
    }

    get subtitle_visible() {
        return Boolean(this._file?.get_parent());
    }

    presentWhenReady() {
        if (this.visible) {
            this.#recentlyReceivedFocus = true;
            this.present();
        } else {
            // Window is shown for the first time
            this.#presentTimeoutId.ensureTimeout(
                ACCEPTABLE_USER_ACTION_DELAY_IN_MS,
                () => this.present());
        }
    }

    #onRendererFailed(_renderer, error) {
        this._reportError(error);
    }

    #onRendererToast(_renderer, title) {
        this.showToast(title);
    }

    #onIsActiveChanged = () => {
        if (this.isActive)
            this.#presentTimeoutId.remove();
    };

    #onRealize = () => {
        const surface = this.get_native()?.get_surface();
        if (surface != null)
            this.#surfaceScaleNotifyHandleId.connect(surface);
    };

    #onUnrealize = () => {
        this.#surfaceScaleNotifyHandleId.disconnect();
    };

    #onScaleChanged = () => {
        this.#renderer?.queue_resize();
        this._resizeWindow();
    };

    _getDecorationLayout() {
        const layout_groups = Gtk.Settings.get_default().gtk_decoration_layout.split(':');
        const has_close = layout_groups.map(group => group.split(',').includes('close'));

        // We only support a close button
        if (has_close[0])
            return 'close:';
        else if (has_close[1])
            return ':close';
        else
            return '';
    }

    /** @param {WrappedError} error */
    _reportError(error) {
        if (this.#renderer instanceof FallbackRenderer) {
            // ignore errors in fallback handler to avoid recursion
            return;
        }
        this.#loadRenderer(new FallbackRenderer(this._getActivationFile(), this.#fileInfo, error));
    }

    /**
     * Returns the file the current one points to via `standard::target-uri`
     *
     * @returns {Gio.File}
     */
    _getActivationFile() {
        const targetUri = this.#fileInfo?.get_attribute_string(Gio.FILE_ATTRIBUTE_STANDARD_TARGET_URI);
        return targetUri ? Gio.File.new_for_uri(targetUri) : this._file;
    }

    _resizeWindow() {
        if (this.#scaledByUser)
            return;

        const [_, nat] = this.get_preferred_size();
        this.#setDefaultSize(nat.width, nat.height);
    }

    #checkScaledByUser = () => {
        const sizeMatchesRequested =
            this.defaultWidth === this.#requestedDefaultWidth &&
            this.defaultHeight === this.#requestedDefaultHeight;
        if (!sizeMatchesRequested && this._animating === 0) {
            console.debug('Window scaled by user, keeping size');
            this.#scaledByUser = true;
        }
    };

    _animationDone() {
        this._animating -= 1;
    }

    /** @param {number} width
     *  @param {number} height */
    #setDefaultSize(width, height) {
        if ((width === 0 || width === this.#requestedDefaultWidth) &&
            (height === 0 || height === this.#requestedDefaultHeight))
            return;

        this.#requestedDefaultWidth = width;
        this.#requestedDefaultHeight = height;

        if (!this.get_settings().gtk_interface_reduced_motion) {
            const width_target = Adw.PropertyAnimationTarget.new(this, 'default-width');
            const height_target = Adw.PropertyAnimationTarget.new(this, 'default-height');
            const width_animation = Adw.TimedAnimation.new(
                this, this.defaultWidth, this.#requestedDefaultWidth, 150, width_target);
            const height_animation = Adw.TimedAnimation.new(
                this, this.defaultHeight, this.#requestedDefaultHeight, 150, height_target);
            this._animating += 2;
            [width_animation, height_animation].map(animation => animation.connect_object(
                'done',
                () => this._animationDone(),
                this, GObject.ConnectFlags.DEFAULT
            ));
            width_animation.play();
            height_animation.play();
        } else {
            this.set_default_size(this.#requestedDefaultWidth, this.#requestedDefaultHeight);
            this.#retrySetDefaultSizeTimeoutId.remove();
            // When Sushi re-gains focus, window size changes are
            // sometimes not applied until the user hovers the window.
            // Setting the size again after a short delay fixes that.
            if (this.#recentlyReceivedFocus) {
                this.#retrySetDefaultSizeTimeoutId.addTimeout(
                    50,
                    () => this.set_default_size(this.#requestedDefaultWidth, this.#requestedDefaultHeight));
            }
        }

        this.#recentlyReceivedFocus = false;
    }

    _createRenderer() {
        this._fileQueryCancellable?.cancel();
        this._fileQueryCancellable = new Gio.Cancellable();
        this._file.query_info_async(
            [Gio.FILE_ATTRIBUTE_STANDARD_CONTENT_TYPE,
                Gio.FILE_ATTRIBUTE_STANDARD_FAST_CONTENT_TYPE,
                Gio.FILE_ATTRIBUTE_STANDARD_DISPLAY_NAME,
                Gio.FILE_ATTRIBUTE_STANDARD_ICON,
                Gio.FILE_ATTRIBUTE_STANDARD_SIZE,
                Gio.FILE_ATTRIBUTE_STANDARD_TYPE,
                Gio.FILE_ATTRIBUTE_STANDARD_TARGET_URI,
                Gio.FILE_ATTRIBUTE_TIME_MODIFIED,
                METADATA_KEY_CUSTOM_ICON,
                METADATA_KEY_CUSTOM_ICON_NAME].join(','),
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT,
            this._fileQueryCancellable,
            (obj, res) => {
                this._fileQueryCancellable = null;
                try {
                    this.#fileInfo = obj.query_info_finish(res);
                    this._createView();
                } catch (e) {
                    if (isCancelledError(e))
                        return;
                    this.#fileInfo = createFallbackFileInfo(this._file);
                    this._reportError(new WrappedError(e));
                }
            });
    }

    #setDisplayedWidget(widget) {
        const previousWidget = this._mainStack.get_visible_child();
        this._mainStack.set_visible_child(widget);
        if (previousWidget && previousWidget !== this._spinner)
            this._mainStack.remove(previousWidget);
    }

    #embedRenderer() {
        this.#spinnerDelayId.remove();
        this.#loadingTimeoutId.remove();

        const stackWidget = new RendererWrapper(this.#renderer, this._hoverManager);
        this._mainStack.add_child(stackWidget);
        this.#setDisplayedWidget(stackWidget);

        this._resizeWindow();
        this._toolbar_view.set_top_bar_style(this.#renderer.topBarStyle);
        this.present();
    }

    #cleanupRenderer() {
        this._hoverManager.cleanup();
        this.#rendererSignals.set_target(null);
        stopRenderer(this.#renderer);
    }

    /** @param {import('./renderer.js').Renderer} renderer */
    #loadRenderer(renderer) {
        this.#cleanupRenderer();
        this.#renderer = renderer;

        const title = this.#fileInfo?.get_display_name() ??
            this._file.get_basename() ??
            this._file.get_uri();
        this.set_title(title);
        this.notify('subtitle');
        this.notify('subtitle-visible');

        this.#rendererSignals.set_target(this.#renderer);

        if (isRendererReady(renderer)) {
            this.#embedRenderer();
        } else {
            this.#spinnerDelayId.ensureTimeout(
                ACCEPTABLE_USER_ACTION_DELAY_IN_MS,
                () => this.#setDisplayedWidget(this._spinner));
            this.#loadingTimeoutId.ensureTimeout(
                MAXIMUM_RENDERER_LOAD_DELAY_IN_MS,
                () => this._reportError(new WrappedError(null)));
        }
    }

    /** @param {Gio.FileInfo} fileInfo */
    _createView() {
        const content_type = this.#fileInfo.has_attribute(Gio.FILE_ATTRIBUTE_STANDARD_CONTENT_TYPE)
            ? this.#fileInfo.get_content_type()
            : this.#fileInfo.get_attribute_as_string(Gio.FILE_ATTRIBUTE_STANDARD_FAST_CONTENT_TYPE);
        const file = this._getActivationFile();
        const renderer = content_type
            ? new (selectRenderer(content_type, file))(file, this.#fileInfo)
            : new FallbackRenderer(file, this.#fileInfo);
        this.#loadRenderer(renderer);
    }

    #openFile() {
        if (this.#fileInfo?.get_file_type() === Gio.FileType.DIRECTORY) {
            this.get_application().activate_action('navigate', null);
            return;
        }

        const fileLauncher = new Gtk.FileLauncher({file: this._getActivationFile()});
        fileLauncher.launch(this, null)
            .then(() => this.close())
            .catch(error => {
                if (!isGLibError(error, Gtk.DialogError, Gtk.DialogError.DISMISSED) &&
                    !isGLibError(error, Gtk.DialogError, Gtk.DialogError.CANCELLED))
                    console.warn('Failed to open file', error);
            });
    }

    showToast(title) {
        this._toast_overlay.dismiss_all();
        this._toast_overlay.add_toast(new Adw.Toast({title}));
    }

    #toggleFullscreen() {
        const fullscreened = this.is_fullscreen();
        if (!fullscreened) {
            this.fullscreen();
            this._fullscreen_button.set_icon_name('view-restore-symbolic');
        } else {
            this.unfullscreen();
            this._fullscreen_button.set_icon_name('view-fullscreen-symbolic');
        }
        this._hoverManager.setFullscreened(!fullscreened);
    }
}

const XDG_MIME_TYPE_UNKNOWN = 'application/octet-stream';

/** @param {Gio.File} file
 *  @returns {Gio.FileInfo} */
const createFallbackFileInfo = file => {
    const fileInfo = new Gio.FileInfo();

    fileInfo.set_display_name(file.get_basename() ?? file.get_uri());
    fileInfo.set_file_type(Gio.FileType.UNKNOWN);
    fileInfo.set_attribute_string(Gio.FILE_ATTRIBUTE_STANDARD_CONTENT_TYPE, XDG_MIME_TYPE_UNKNOWN);

    const icon = Gio.content_type_get_icon(XDG_MIME_TYPE_UNKNOWN);
    if (icon != null)
        fileInfo.set_icon(icon);

    return fileInfo;
};
