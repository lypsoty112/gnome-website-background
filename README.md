# Website Background

A GNOME Shell extension that shows a live website as your desktop background.

The page is rendered behind your windows, on the desktop, in the overview and
in the workspace thumbnails. When you are offline, or the page fails to load,
your normal wallpaper is shown instead.

## Features

- **Landing URL**: any `https://`, `http://` or `file://` address.
- **On/off switch**: go back to your normal wallpaper at any time.
- **Keyboard shortcut** to flip that switch (default `Super+Alt+W`). It can be
  changed or disabled.
- **Auto start**: turn the website background on when you log in.
- **Auto retry**: retry after a failed load, and reload as soon as the network
  is back. The retry interval is configurable.
- **Periodic reload**: optionally reload the page every N minutes.
- **Mute audio**: on by default.
- **Reload now** button in the preferences.
- **Sign in**: opens the page in a normal window so you can log in. Cookies
  and site data are stored in `~/.local/share/website-background`, so the
  background stays logged in.

The background itself is visual only. Clicks, scrolling and key presses never reach it, so
the desktop keeps behaving like a desktop.

## Requirements

- GNOME Shell 46 (developed and tested on Ubuntu 24.04, X11 session)
- WebKitGTK 6.0 with its GObject introspection data, and `gjs`

On Ubuntu / Debian:

```sh
sudo apt install gjs gir1.2-webkit-6.0 gir1.2-gtk-4.0 gnome-shell-extension-prefs make
```

On Fedora:

```sh
sudo dnf install gjs webkitgtk6.0 make
```

## Installation

```sh
git clone https://github.com/lypsoty112/gnome-website-background.git
cd gnome-website-background
make install
```

Then restart GNOME Shell so it picks up the new extension:

- **X11**: press `Alt+F2`, type `r`, press `Enter`
- **Wayland**: log out and log back in

And enable it:

```sh
gnome-extensions enable website-background@lypsoty112.github.io
```

## Configuration

Open the preferences from the Extensions app, or run:

```sh
gnome-extensions prefs website-background@lypsoty112.github.io
```

| Setting | What it does | Default |
| --- | --- | --- |
| Landing URL | The page to show | `https://example.com` |
| Show website background | The on/off switch | on |
| Auto start | Turn the background on at login | on |
| Auto retry | Retry failed loads and reload when the network returns | on |
| Retry interval | Seconds between retries | 15 |
| Reload every | Minutes between automatic reloads, 0 for never | 0 |
| Mute audio | Silence the page | on |
| Toggle shortcut | Keyboard shortcut for the on/off switch | `Super+Alt+W` |

Everything can also be set from a terminal, for example:

```sh
SCHEMAS=~/.local/share/gnome-shell/extensions/website-background@lypsoty112.github.io/schemas
gsettings --schemadir $SCHEMAS set org.gnome.shell.extensions.website-background url 'https://example.org'
```

## How it works

GNOME Shell cannot embed a browser engine itself, so the extension has two
parts:

- `src/renderer/renderer.js` is a small GTK4 + WebKit program that runs as its
  own process. It loads the page and only shows its window once the page has
  loaded successfully. It hides the window again when a load fails or the
  network goes away, and it handles retries.
- `src/extension.js` starts and stops that program, keeps its window invisible
  and out of the overview, Alt+Tab and the dock, and paints a live copy of the
  window on top of every wallpaper actor in the shell.

If the renderer has no window, you simply see your normal wallpaper.

## Limitations

- Tested on X11 with GNOME 46 only. Wayland sessions are untested; the renderer
  window may show up in the dock there.
- With several monitors, the page is rendered once at the size of the primary
  monitor and scaled to cover the others.
- A website that animates constantly uses CPU/GPU the whole time, like an open
  browser tab would.

## Uninstall

```sh
make uninstall
```

## License

MIT, see [LICENSE](LICENSE).
