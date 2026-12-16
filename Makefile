# blue - dev server
#
# blue.html fetches blue.vert / blue.frag at startup, so it has to be
# served over HTTP; opening the file directly (file://) is blocked by the
# same-origin rules. This just runs a static server over the tree.

PORT ?= 8000
HOST ?= 127.0.0.1
PYTHON ?= python3

.PHONY: help dev blue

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
