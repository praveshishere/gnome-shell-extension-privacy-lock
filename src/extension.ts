// SPDX-FileCopyrightText: 2026 praveshishere
// SPDX-License-Identifier: GPL-2.0-or-later

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { LockShield, PinPrompt } from './lockUI.js';
import * as PinStore from './pinStore.js';

const FAIL_THRESHOLD = 5;

// org.gnome.SessionManager.Inhibit flag 4 = suspending, 8 = marking the
// session idle. Idle is what drives GNOME's own blank-and-lock, so holding
// both stops the real lock screen from appearing on top of ours.
const INHIBIT_SUSPEND = 4;
const INHIBIT_IDLE = 8;

// How far ahead of the session's own idle threshold we arm our idle watch.
// See _armIdleWatch for why this margin has to exist at all.
const IDLE_MARGIN_MS = 30 * 1000;
const BACKOFF_DELAYS_SEC = [1, 2, 5, 30];

const DBUS_IFACE = `
<node>
  <interface name="org.gnome.Shell.Extensions.PrivacyLock">
    <method name="Lock"/>
  </interface>
</node>`;

export default class PrivacyLockExtension extends Extension {
    private _settings: Gio.Settings | null = null;
    private _sessionSettings: Gio.Settings | null = null;
    private _idleMonitor: Meta.IdleMonitor | null = null;
    private _dbusImpl: Gio.DBusExportedObject | null = null;
    private _settingsChangedId = 0;
    private _sessionIdleChangedId = 0;

    private _locked = false;
    private _overlayGroup: Clutter.Actor | null = null;
    private _shield: LockShield | null = null;
    private _pinPrompt: PinPrompt | null = null;
    private _pinSubmitId = 0;
    private _monitorsChangedId = 0;
    private _grab: Clutter.Grab | null = null;
    private _failCount = 0;
    private _lockoutTimeoutId = 0;
    private _idleWatchId = 0;
    private _inhibitCookie = 0;
    private _inhibitPending = false;

    enable(): void {
        this._settings = this.getSettings();
        this._locked = false;
        this._overlayGroup = null;
        this._shield = null;
        this._pinPrompt = null;
        this._pinSubmitId = 0;
        this._monitorsChangedId = 0;
        this._grab = null;
        this._failCount = 0;
        this._lockoutTimeoutId = 0;
        this._idleWatchId = 0;
        this._inhibitCookie = 0;
        this._inhibitPending = false;
        this._idleMonitor = global.backend.get_core_idle_monitor();
        this._sessionSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.session',
        });

        this._dbusImpl = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, this);
        this._dbusImpl.export(Gio.DBus.session, '/org/gnome/shell/extensions/PrivacyLock');

        Main.wm.addKeybinding(
            'lock-keybinding', this._settings,
            Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this._lock());

        this._settingsChangedId = this._settings.connect('changed::inactivity-minutes',
            () => this._armIdleWatch());
        // Our threshold is derived from the session's, so re-arm if that moves.
        this._sessionIdleChangedId = this._sessionSettings.connect(
            'changed::idle-delay', () => this._armIdleWatch());

        this._armIdleWatch();
    }

    disable(): void {
        if (this._locked)
            this._unlock();

        Main.wm.removeKeybinding('lock-keybinding');

        if (this._settings && this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        if (this._sessionSettings && this._sessionIdleChangedId) {
            this._sessionSettings.disconnect(this._sessionIdleChangedId);
            this._sessionIdleChangedId = 0;
        }

        this._disarmIdleWatch();

        if (this._dbusImpl) {
            this._dbusImpl.unexport();
            this._dbusImpl = null;
        }

        this._settings = null;
        this._sessionSettings = null;
        this._idleMonitor = null;
    }

    // D-Bus method: org.gnome.Shell.Extensions.PrivacyLock.Lock
    Lock(): void {
        this._lock();
    }

    /**
     * Stop GNOME's own screen shield from blanking and locking on top of our
     * overlay. Without this, our lock and the session's idle timer run
     * independently, so the real lock screen appears over ours after a few
     * minutes and the user has to clear two locks.
     *
     * Note this covers the *idle* path only. An explicit Super+L is already
     * blocked while locked, because our modal grab runs with
     * Shell.ActionMode.NONE and the media-keys shortcut needs NORMAL. A lid
     * close or a manual suspend still locks on resume — that is the session's
     * call, not something an extension can veto.
     */
    private _inhibitIdle(): void {
        if (this._inhibitCookie || this._inhibitPending)
            return;

        this._inhibitPending = true;
        Gio.DBus.session.call(
            'org.gnome.SessionManager',
            '/org/gnome/SessionManager',
            'org.gnome.SessionManager',
            'Inhibit',
            new GLib.Variant('(susu)', [
                this.uuid,
                0, // no toplevel xid to associate with
                'Privacy lock overlay is active',
                INHIBIT_SUSPEND | INHIBIT_IDLE,
            ]),
            new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                this._inhibitPending = false;
                let cookie = 0;
                try {
                    [cookie] = conn!.call_finish(res).deepUnpack() as [number];
                } catch (e) {
                    logError(e as object, 'privacy-lock: could not inhibit idle');
                    return;
                }
                // The reply is async, so we may already have been unlocked
                // by the time it lands. Drop the inhibit immediately if so,
                // otherwise it would leak for the rest of the session.
                if (!this._locked) {
                    this._releaseCookie(cookie);
                    return;
                }
                this._inhibitCookie = cookie;
            });
    }

    private _uninhibitIdle(): void {
        if (this._inhibitCookie) {
            this._releaseCookie(this._inhibitCookie);
            this._inhibitCookie = 0;
        }
    }

    private _releaseCookie(cookie: number): void {
        Gio.DBus.session.call(
            'org.gnome.SessionManager',
            '/org/gnome/SessionManager',
            'org.gnome.SessionManager',
            'Uninhibit',
            new GLib.Variant('(u)', [cookie]),
            null, Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    conn!.call_finish(res);
                } catch (e) {
                    logError(e as object, 'privacy-lock: could not release idle inhibit');
                }
            });
    }

    private _armIdleWatch(): void {
        this._disarmIdleWatch();
        if (!this._settings || !this._sessionSettings || !this._idleMonitor)
            return;

        const minutes = this._settings.get_int('inactivity-minutes');
        if (minutes <= 0)
            return;

        let delayMs = minutes * 60 * 1000;

        // GNOME's own blank-and-lock runs off this same idle monitor. If we
        // armed at or after the session's idle-delay, both would fire at the
        // same instant — and the idle inhibit we take when locking would
        // arrive just as the session went idle, too late to stop the real
        // lock screen appearing over ours. An inhibit prevents the session
        // becoming idle; it does not undo it. So always fire a margin ahead
        // of the session, whatever the user picked.
        const sessionIdleMs = this._sessionSettings.get_uint('idle-delay') * 1000;
        if (sessionIdleMs > 0) {
            const latest = sessionIdleMs - IDLE_MARGIN_MS;
            // A session idle-delay below the margin leaves no room to get
            // ahead of it; fall back to the user's value rather than a
            // nonsensical zero or negative delay.
            if (latest > 0 && delayMs > latest)
                delayMs = latest;
        }

        this._idleWatchId = this._idleMonitor.add_idle_watch(
            delayMs,
            // Keep _idleWatchId: Mutter re-arms an idle watch after it fires,
            // so it stays live until _disarmIdleWatch() removes it.
            () => this._lock());
    }

    private _disarmIdleWatch(): void {
        if (this._idleMonitor && this._idleWatchId) {
            this._idleMonitor.remove_watch(this._idleWatchId);
            this._idleWatchId = 0;
        }
    }

    private _lock(): void {
        if (this._locked)
            return;

        if (!PinStore.hasPin()) {
            Main.notifyError(
                'Privacy Lock',
                'Set a PIN in the extension preferences before locking.');
            return;
        }

        this._locked = true;
        this._failCount = 0;

        // The overlay is transparent, so the live desktop below simply
        // stays visible — there is nothing to capture or mirror.
        const { overlayGroup, pinPrompt } = this._buildOverlay();

        const grab = Main.pushModal(overlayGroup,
            { actionMode: Shell.ActionMode.NONE });
        this._grab = grab;
        // pushModal() returns a grab even when the seat could not be grabbed.
        // GNOME 50 removed get_seat_state() along with X11 sessions, the only
        // place that could happen, so the GNOME 51 typings lack both names.
        const legacyGrab = grab as unknown as { get_seat_state?: () => number };
        const { GrabState } = Clutter as unknown as { GrabState: { KEYBOARD: number } };
        const hasKeyboard = !legacyGrab.get_seat_state ||
            (legacyGrab.get_seat_state() & GrabState.KEYBOARD) !== 0;
        if (!hasKeyboard) {
            // Without a grab the overlay would swallow the screen while
            // refusing input, so tear it down instead of trapping the session.
            logError(new Error('privacy-lock: could not grab input; not locking'));
            this._unlock();
            return;
        }

        this._inhibitIdle();
        pinPrompt.focus();
    }

    private _buildOverlay(): { overlayGroup: Clutter.Actor; pinPrompt: PinPrompt } {
        const settings = this._settings!;

        // Plain container; the shield child is what actually covers the
        // screen and catches pointer events.
        // Record each actor as soon as it exists, so _unlock() can still
        // remove the overlay if a later step here throws.
        const overlayGroup = new Clutter.Actor({ reactive: true });
        this._overlayGroup = overlayGroup;
        Main.layoutManager.uiGroup.add_child(overlayGroup);

        const shield = new LockShield(
            settings.get_string('tint-color'),
            settings.get_double('tint-opacity'));
        this._shield = shield;
        overlayGroup.add_child(shield);

        const pinPrompt = new PinPrompt();
        this._pinPrompt = pinPrompt;
        overlayGroup.add_child(pinPrompt);
        this._centerPinPrompt(pinPrompt);
        // The typings declare this signal but leave it out of connect().
        const layoutManager = Main.layoutManager as unknown as {
            connect(signal: 'monitors-changed', callback: () => void): number;
        };
        this._monitorsChangedId = layoutManager.connect(
            'monitors-changed', () => this._centerPinPrompt(pinPrompt));

        this._pinSubmitId = pinPrompt.connect(
            'submit', (_actor, pin) => this._onPinSubmit(pin));

        return { overlayGroup, pinPrompt };
    }

    private _centerPinPrompt(pinPrompt: PinPrompt): void {
        // With no primary monitor (all outputs off) leave the card where it
        // is; monitors-changed fires again when one comes back.
        const primary = Main.layoutManager.primaryMonitor;
        if (!primary)
            return;

        const [, natWidth] = pinPrompt.get_preferred_width(-1);
        const [, natHeight] = pinPrompt.get_preferred_height(-1);
        pinPrompt.set_position(
            primary.x + Math.floor((primary.width - natWidth) / 2),
            primary.y + Math.floor((primary.height - natHeight) / 2));
    }

    private _unlock(): void {
        if (!this._locked)
            return;

        this._locked = false;
        this._uninhibitIdle();

        if (this._lockoutTimeoutId) {
            GLib.source_remove(this._lockoutTimeoutId);
            this._lockoutTimeoutId = 0;
        }
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }
        if (this._pinPrompt && this._pinSubmitId) {
            this._pinPrompt.disconnect(this._pinSubmitId);
            this._pinSubmitId = 0;
        }

        // popModal must receive the Clutter.Grab that pushModal returned, not
        // the actor. Destroy the overlay even if releasing the grab fails,
        // otherwise a throw here leaves the screen covered and input trapped.
        try {
            if (this._grab) {
                Main.popModal(this._grab);
                this._grab = null;
            }
        } catch (e) {
            logError(e as object, 'privacy-lock: releasing modal grab failed');
        } finally {
            if (this._overlayGroup) {
                this._overlayGroup.destroy();
                this._overlayGroup = null;
            }
        }
        this._shield = null;
        this._pinPrompt = null;
        this._failCount = 0;

        this._armIdleWatch();
    }

    private _onPinSubmit(pin: string): void {
        const pinPrompt = this._pinPrompt;
        if (!pinPrompt)
            return;

        if (PinStore.verify(pin)) {
            this._unlock();
            return;
        }

        this._failCount++;
        pinPrompt.clear();
        pinPrompt.shake();

        if (this._failCount >= FAIL_THRESHOLD) {
            const overIdx = this._failCount - FAIL_THRESHOLD;
            const delaySec = BACKOFF_DELAYS_SEC[
                Math.min(overIdx, BACKOFF_DELAYS_SEC.length - 1)];

            pinPrompt.setLocked(true);
            pinPrompt.showError(`Too many attempts. Try again in ${delaySec}s.`);

            this._lockoutTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, delaySec * 1000,
                () => {
                    this._lockoutTimeoutId = 0;
                    if (!this._pinPrompt)
                        return GLib.SOURCE_REMOVE;
                    this._pinPrompt.setLocked(false);
                    this._pinPrompt.clearError();
                    this._pinPrompt.focus();
                    return GLib.SOURCE_REMOVE;
                });
        } else {
            pinPrompt.showError('Incorrect PIN');
        }
    }
}