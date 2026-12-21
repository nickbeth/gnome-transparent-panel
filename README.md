# Transparent Panel

![Transparent panel on a bright wallpaper](assets/concept-bright.png)
![Transparent panel on a dark wallpaper](assets/concept-dark.png)

A GNOME Shell extension that makes the top bar transparent when the wallpaper
behind it allows it, as proposed in the GNOME design team's
[GNOME Shell Design Dreams](https://blogs.gnome.org/shell-dev/2026/08/11/gnome-shell-design-dreams/)
post, where the mockups above come from.

## Credits

This extension is not an original work. The transparent panel was designed
by the GNOME design team and implemented for GNOME Shell by Jonas Dreßler
in [gnome-shell!2961](https://gitlab.gnome.org/GNOME/gnome-shell/-/merge_requests/2961),
which addresses [gnome-shell#408](https://gitlab.gnome.org/GNOME/gnome-shell/-/issues/408).
The original work consists of:

- the panel logic and styles, by Jonas Dreßler, co-authored by
  Alexander Mikhaylenko;
- the wallpaper color analysis, by Jonas Dreßler, co-authored by
  Benjamin Berg and proposed for mutter in
  [mutter!434](https://gitlab.gnome.org/GNOME/mutter/-/merge_requests/434);
- later updates to the merge request, including a rebase onto GNOME 45, by
  Adrian Vovk.

All credit for the feature goes to them. This extension is only a temporary
adaptation of their code, so that the feature can be used until it is merged
into GNOME Shell. Once that happens, the extension will be retired.

## Installation

The extension supports GNOME 48 to 51.

```sh
git clone https://github.com/nickbeth/gnome-transparent-panel.git
cd gnome-transparent-panel
make install
```

Log out and back in, then enable it from the Extensions app or with
`make enable`.

## Differences from the original

- The wallpaper analysis relies on a mutter API that was never merged
  ([mutter!434](https://gitlab.gnome.org/GNOME/mutter/-/merge_requests/434)),
  so it is reimplemented inside the extension. Instead of analyzing the
  wallpaper image, it renders the strip behind the panel from GNOME Shell's
  own background and computes the same statistics on the GPU. It is ready as
  soon as a new wallpaper starts fading in, and it measures what is on screen,
  so sharpness is judged at the screen's resolution rather than the image's.
- The panel turns transparent whenever its text keeps a contrast ratio of at
  least 3:1 with the wallpaper, instead of only on notably dark or bright
  wallpapers. Smooth mid-tone wallpapers get a transparent panel too.
- The text shadow is off by default, to match the mockups. It can be turned on
  in the preferences.
- The C changes to GNOME Shell that let the overview wallpaper extend behind
  the panel are not included. The same effect is recreated in JavaScript, by
  hooking into internal GNOME Shell functions.
- Opening a window no longer makes the transparent panel flash opaque for a
  moment.
- With dark text, the colored parts of status icons, such as the fill of a
  charging battery, are darker so that they stay readable.

## Additions

- Optionally, the panel stays transparent even when its text lacks contrast
  with the wallpaper. This is off by default. The text color still follows the
  wallpaper, and the panel still turns opaque when a window touches it.
- When the panel text switches between light and dark, the old and new panel
  crossfade instead of switching at once. When the change comes from a new
  wallpaper, the crossfade follows the wallpaper's own fade.
- When switching workspaces with a touchpad gesture, the panel fades along
  with the slide instead of after it.
- Optionally, the full-color icons of the
  [AppIndicator extension](https://github.com/ubuntu/gnome-shell-extension-appindicator),
  legacy tray icons included, are drawn in the panel text color while the
  panel is transparent. This is off by default, since the icons lose their
  colors, such as unread badges. Symbolic icons follow the text color either
  way.
- Legacy tray icons without transparency, which are drawn on a solid square of
  the opaque panel color, have that square removed while the panel is
  transparent.

## License

GPL-2.0-or-later, like GNOME Shell, which the code is derived from. See
[LICENSE](LICENSE).
