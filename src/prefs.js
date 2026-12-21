// SPDX-License-Identifier: GPL-2.0-or-later

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class TransparentPanelPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage();
        window.add(page);

        const group = new Adw.PreferencesGroup({
            title: _('Appearance'),
        });
        page.add(group);

        const forceRow = new Adw.SwitchRow({
            title: _('Always Transparent'),
            subtitle: _('Keep the panel transparent even when its text lacks contrast with the wallpaper'),
        });
        group.add(forceRow);

        settings.bind('force-transparency', forceRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);

        const shadowRow = new Adw.SwitchRow({
            title: _('Text Shadow'),
            subtitle: _('Draw a shadow under the text and icons of the transparent panel'),
        });
        group.add(shadowRow);

        settings.bind('text-shadow', shadowRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);

        const trayRow = new Adw.SwitchRow({
            title: _('Recolor Tray Icons'),
            subtitle: _('Draw full-color AppIndicator and legacy tray icons in the panel text color. Their colors, such as unread badges, are lost.'),
        });
        group.add(trayRow);

        settings.bind('tray-icon-silhouettes', trayRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
    }
}
