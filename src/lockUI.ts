// SPDX-FileCopyrightText: 2026 praveshishere
// SPDX-License-Identifier: GPL-2.0-or-later

import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

// Fallback if the stored colour is unparseable. A neutral light grey rather
// than a tinted one: anything saturated reads as a colour cast over the
// desktop, where a near-white wash reads as a film laid on top of it.
const FALLBACK_RGB = '237, 237, 237';

/**
 * Expand a stored #rrggbb colour into the "r, g, b" St wants inside rgba().
 * The colour and its alpha are separate settings, so they have to be
 * recombined here rather than stored as one CSS value.
 */
function rgbTriplet(hex: string | null | undefined): string {
    const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex?.trim() ?? '');
    if (!match)
        return FALLBACK_RGB;
    return [1, 2, 3].map(i => parseInt(match[i], 16)).join(', ');
}

/**
 * A screen-sized actor placed over the desktop while locked.
 *
 * It paints nothing but a low-opacity colour wash, so the real desktop keeps
 * rendering underneath at full framerate and stays legible through it. What
 * shows through is therefore the genuinely live system — windows opened,
 * closed, moved, or switched to another workspace while locked all appear,
 * which the old mirrored backdrop could not do (it cloned the window list
 * once, at lock time, and never updated).
 *
 * The wash is what makes the lock evident at a glance; at tintOpacity 0 the
 * shield is completely invisible and the PIN card is the only indication.
 * Both the colour and its opacity are settings read at lock time, so they
 * can be retuned without reloading the shell.
 *
 * The actor is also reactive, so pointer events land on the modal grab
 * instead of the windows below, and spans the whole stage via a
 * BindConstraint so it keeps covering everything if the monitor layout
 * changes while locked.
 */
export class LockShield extends St.Widget {
    static {
        GObject.registerClass(this);
    }

    constructor(tintColor: string, tintOpacity: number) {
        super({
            reactive: true,
            style: `background-color: rgba(${rgbTriplet(tintColor)}, ${tintOpacity});`,
        });

        this.add_constraint(new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.ALL,
        }));
    }
}

/**
 * The PIN entry card: label, password entry, error/lockout message.
 * Shown once, centered on the primary monitor.
 */
export namespace PinPrompt {
    export interface SignalSignatures extends St.BoxLayout.SignalSignatures {
        'submit': (pin: string) => void;
    }
}

// Adds the custom 'submit' signal to the typed connect()/emit() overloads.
export interface PinPrompt {
    connect<K extends keyof PinPrompt.SignalSignatures>(
        signal: K,
        callback: GObject.SignalCallback<this, PinPrompt.SignalSignatures[K]>,
    ): number;
    emit<K extends keyof PinPrompt.SignalSignatures>(
        signal: K,
        ...args: GObject.GjsParameters<PinPrompt.SignalSignatures[K]>
    ): void;
}

export class PinPrompt extends St.BoxLayout {
    static {
        GObject.registerClass({
            Signals: {
                'submit': { param_types: [GObject.TYPE_STRING] },
            },
        }, this);
    }

    // `declare` so no class-field initialisers are emitted on a GObject
    // subclass; the constructor assigns all three.
    private declare _label: St.Label;
    private declare _entry: St.Entry;
    private declare _message: St.Label;

    constructor() {
        super({
            style_class: 'privacy-lock-pin-box',
            style: 'background-color: rgba(0,0,0,0.75); border: 1px solid rgba(255,255,255,0.15); border-radius: 18px; padding: 32px; spacing: 14px;',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        // GNOME 48 added `orientation` and deprecated `vertical`; GNOME 51
        // removed `vertical`. Feature-detect so the same code runs on 46-51.
        if ('orientation' in this)
            this.orientation = Clutter.Orientation.VERTICAL;
        else
            (this as unknown as { vertical: boolean }).vertical = true; // GNOME 46-47

        this._label = new St.Label({
            text: 'Enter PIN to unlock',
            style: 'color: white; font-size: 18px; font-weight: bold;',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._label);

        this._entry = new St.Entry({
            style: 'min-width: 220px; font-size: 16px; padding: 8px 12px;',
            can_focus: true,
        });
        this._entry.clutter_text.set_password_char('•');
        this._entry.clutter_text.set_input_purpose(Clutter.InputContentPurpose.PASSWORD);
        this._entry.clutter_text.connect('activate', () => this._onSubmit());
        this.add_child(this._entry);

        this._message = new St.Label({
            text: '',
            style: 'color: #ff8080; font-size: 13px;',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._message.hide();
        this.add_child(this._message);
    }

    private _onSubmit(): void {
        if (!this._entry.reactive)
            return;
        this.emit('submit', this._entry.get_text());
    }

    focus(): void {
        global.stage.set_key_focus(this._entry.clutter_text);
    }

    clear(): void {
        this._entry.set_text('');
    }

    shake(): void {
        const startX = this.translation_x;
        const offsets = [-14, 14, -10, 10, -6, 6, 0];
        let i = 0;
        const step = (): void => {
            if (i >= offsets.length) {
                this.translation_x = startX;
                return;
            }
            // Advance first: with animations disabled, ease() calls
            // onComplete before it returns.
            const offset = offsets[i++];
            // Keep the snake_case name. ease() finds the running transition
            // by mapping "_" to "-", so the camelCase spelling the typings
            // suggest would never match and the shake would not animate.
            // Passing a variable rather than a literal skips TypeScript's
            // excess-property check for that one key.
            const params = {
                translation_x: startX + offset,
                duration: 45,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: step,
            };
            this.ease(params);
        };
        step();
    }

    showError(text: string): void {
        this._message.set_text(text);
        this._message.show();
    }

    clearError(): void {
        this._message.set_text('');
        this._message.hide();
    }

    setLocked(locked: boolean): void {
        this._entry.reactive = !locked;
        this._entry.can_focus = !locked;
    }
}
