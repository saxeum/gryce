# blue - dev server
#
# blue.html fetches blue.vert / blue.frag at startup, so it has to be
# served over HTTP; opening the file directly (file://) is blocked by the
# same-origin rules. This just runs a static server over the tree.

PORT ?= 8000
HOST ?= 127.0.0.1
PYTHON ?= python3
NODE ?= node

.PHONY: help dev blue green

help:
	@echo "make dev    serve the repo root  -> http://$(HOST):$(PORT)/blue/blue.html"
	@echo "make blue   serve blue/ itself  -> http://$(HOST):$(PORT)/blue.html"
	@echo ""
	@echo "PORT=$(PORT) to pick another port."

# serve the repo root, so both /blue/ and the top-level pages are reachable
dev:
	@echo "blue -> http://$(HOST):$(PORT)/blue/blue.html"
	$(PYTHON) -m http.server $(PORT) --bind $(HOST)

# serve blue/ directly: shorter URL, and ./blue.js still resolves
blue:
	@echo "blue -> http://$(HOST):$(PORT)/blue.html"
	$(PYTHON) -m http.server $(PORT) --bind $(HOST) --directory blue

# green - tests
green-test:
	cd green && npm test

green-test-headless:
	cd green && npm run test:headless

# green with the ":" file API (:e / :w read and write files by name). The plain
# static server has no API, so ":w" would fall back to a browser download.
green:
	@echo "green -> http://$(HOST):$(PORT)/green/green.html   (with the ':' file API)"
	$(NODE) server.mjs --port $(PORT) --root . --dir .
