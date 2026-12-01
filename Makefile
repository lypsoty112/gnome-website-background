UUID = website-background@lypsoty112.github.io
ZIP = $(UUID).shell-extension.zip

.PHONY: build install uninstall clean

build:
	gnome-extensions pack src --force --extra-source=renderer --out-dir=.

install: build
	gnome-extensions install --force $(ZIP)
	glib-compile-schemas $(HOME)/.local/share/gnome-shell/extensions/$(UUID)/schemas
	@echo
	@echo "Installed. Restart GNOME Shell (X11: Alt+F2, r, Enter. Wayland: log out and in),"
	@echo "then run: gnome-extensions enable $(UUID)"

uninstall:
	gnome-extensions uninstall $(UUID)

clean:
	rm -f $(ZIP) src/schemas/gschemas.compiled
