UUID := transparent-panel@nickbeth.github.io

SRC_DIR := src
BUILD_DIR := build
ZIP := $(BUILD_DIR)/$(UUID).shell-extension.zip
INSTALL_DIR := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)

SOURCES := $(wildcard $(SRC_DIR)/*.js) $(SRC_DIR)/metadata.json $(SRC_DIR)/stylesheet.css \
	$(wildcard $(SRC_DIR)/schemas/*.gschema.xml)

.PHONY: all build install uninstall enable disable nested clean

all: build

build: $(ZIP)

$(ZIP): $(SOURCES) LICENSE
	@mkdir -p $(BUILD_DIR)
	@rm -f $@
	cd $(SRC_DIR) && zip -q -9 ../$@ $(SOURCES:$(SRC_DIR)/%=%)
	zip -q -9 $@ LICENSE
	@echo "Built $@"

install: build
	@if command -v gnome-extensions >/dev/null 2>&1; then \
		gnome-extensions install --force $(ZIP); \
	else \
		rm -rf $(INSTALL_DIR); \
		mkdir -p $(INSTALL_DIR); \
		unzip -q $(ZIP) -d $(INSTALL_DIR); \
	fi
	glib-compile-schemas $(INSTALL_DIR)/schemas
	@echo "Installed $(UUID)."
	@echo "Log out and back in, then run 'make enable' (or use the Extensions app)."

uninstall:
	@if command -v gnome-extensions >/dev/null 2>&1; then \
		gnome-extensions uninstall $(UUID) || true; \
	fi
	rm -rf $(INSTALL_DIR)

enable:
	gnome-extensions enable $(UUID)

disable:
	gnome-extensions disable $(UUID)

# Test in a nested GNOME Shell session (needs mutter's devkit installed)
nested: install
	dbus-run-session -- gnome-shell --devkit --wayland

clean:
	rm -rf $(BUILD_DIR)
