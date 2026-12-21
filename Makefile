UUID = privacy-lock@praveshishere.github.io
INSTALL_DIR = $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
SCHEMA = $(UUID)/schemas/org.gnome.shell.extensions.privacy-lock.gschema.xml
BUILD_DIR = dist
ZIP = $(UUID).shell-extension.zip

.PHONY: all build check schemas pack install uninstall enable disable clean distclean

all: pack

node_modules/.package-lock.json: package.json package-lock.json
	npm ci

# TypeScript sources in src/ compile to plain ES modules in dist/. Always
# start from an empty dist/ so renamed or deleted sources can't leave stale
# modules behind to be packed.
build: node_modules/.package-lock.json
	rm -rf $(BUILD_DIR)
	npx tsc
	cp $(UUID)/metadata.json $(BUILD_DIR)/

# Type-check only. Replaces the old `make lint`: tsc catches syntax errors
# and, with the @girs typings, wrong GJS/GNOME Shell API use as well.
check: node_modules/.package-lock.json
	npx tsc --noEmit

# Compile schemas into dist/ so running from the build dir behaves like the
# packed bundle.
schemas: build
	mkdir -p $(BUILD_DIR)/schemas
	cp $(SCHEMA) $(BUILD_DIR)/schemas/
	glib-compile-schemas $(BUILD_DIR)/schemas

# Produces $(ZIP) from the compiled JS in dist/.
pack: build
	gnome-extensions pack $(BUILD_DIR) \
		--schema=$(CURDIR)/$(SCHEMA) \
		--extra-source=lockUI.js \
		--extra-source=pinStore.js \
		--out-dir=$(CURDIR) \
		--force

install: pack
	gnome-extensions install --force $(ZIP)
	@echo
	@echo "Installed. GNOME Shell caches JS modules for the life of the"
	@echo "process, so on Wayland you must log out and back in before"
	@echo "enabling - disable/enable alone will not load the new code."

uninstall:
	gnome-extensions uninstall $(UUID) || rm -rf $(INSTALL_DIR)

enable:
	gnome-extensions enable $(UUID)

disable:
	gnome-extensions disable $(UUID)

clean:
	rm -rf $(BUILD_DIR) $(ZIP)

distclean: clean
	rm -rf node_modules
