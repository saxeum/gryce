# gryce - an Electron app
#
# The app is a WebGL2 canvas that Electron serves from disk (app://gryce/...),
# so there is nothing to serve by hand: `make gryce` (or `npm start`) runs it.

NODE ?= node

.PHONY: help gryce test test-unit test-electron preflight

help:
	@echo "make gryce         run gryce (the Electron app)"
	@echo "make test          unit tests + the Electron integration suite"
	@echo "make test-unit     unit tests of the pure modules only"
	@echo "make preflight     report this checkout's surface generation (refuses the sphere)"

gryce:
	$(NODE) node_modules/.bin/electron .

test: test-unit test-electron

test-unit:
	$(NODE) --test "test/*.test.js"

test-electron: preflight
	$(NODE) test/electron/runner.mjs

preflight:
	$(NODE) test/spike/preflight.mjs
