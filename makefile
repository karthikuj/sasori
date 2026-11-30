# ─────────────────────────────────────────────────────────────
#  Sasori (sasori-crawl) — Makefile
#  Node.js / TypeScript crawler (Puppeteer). Delegates to npm scripts.
# ─────────────────────────────────────────────────────────────

# ─── Load .env (optional: tool paths, CI secrets, etc.) ─────
ifneq (,$(wildcard ./.env))
    include .env
    export
endif

# ─── Project config ─────────────────────────────────────────
APP_NAME   := sasori-crawl
PKG_FILE   := ./package.json
DIST_DIR    := ./dist
CLI_ENTRY   := $(DIST_DIR)/bin/index.js
PACKAGE_DIR := ./release
NPM         := npm
NODE        := node

# Version / build metadata (for banners and release notes)
VERSION    := $(shell git describe --tags --always --dirty 2>/dev/null || node -p "require('./package.json').version" 2>/dev/null || echo "dev")
COMMIT     := $(shell git rev-parse --short HEAD 2>/dev/null || echo "unknown")
BUILD_TIME := $(shell date -u '+%Y-%m-%dT%H:%M:%SZ')

# Defaults for `make run-cli` / `make run-api`
CONFIG     ?= config/config.json
# Where `make run-crawl` writes the crawl inventory (endpoints and DOM states
# reached). It is what nara-core's coverage benchmark scores, so a crawl worth
# measuring should always be run with one.
INVENTORY  ?= inventory.json
# Where `make run-crawl` writes the crawl graph (states + action edges + status).
# Unlike the inventory, it records the edges, so a coverage failure can be
# diagnosed after the fact; .mmd and .dot siblings are written for visualisation.
CRAWL_GRAPH ?= crawl-graph.json
HOST       ?= 0.0.0.0
# The REST API port nara-backend talks to (its config: sasori.base_url =
# http://localhost:3100). It used to default to 8080, which is the backend's own
# port -- a collision waiting to happen when both run on one box.
PORT       ?= 3100

# ─── Phony targets ─────────────────────────────────────────
.PHONY: help check-tools install ci \
        build build-watch clean \
        run run-cli run-api run-crawl \
        package-zip install-app uninstall-app \
        lint type-check format \
        test test-watch test-coverage test-ci \
        bench bench-stripdom bench-crawlmaze bench-crawlmaze-before bench-crawlmaze-after \
        run-profile timings-summary \
        version

.DEFAULT_GOAL := help

# ═════════════════════════════════════════════════════════════
##@ General
# ═════════════════════════════════════════════════════════════

help: ## Display this help screen
	@echo ""
	@echo "  \033[1m$(APP_NAME)\033[0m — Makefile"
	@echo "  version \033[33m$(VERSION)\033[0m  commit \033[33m$(COMMIT)\033[0m"
	@echo ""
	@awk 'BEGIN {FS = ":.*##"; printf ""} /^[a-zA-Z_-]+:.*?##/ { printf "  \033[36m%-22s\033[0m %s\n", $$1, $$2 } /^##@/ { printf "\n\033[1m  %s\033[0m\n", substr($$0, 5) } ' $(MAKEFILE_LIST)
	@echo ""

check-tools: ## Verify Node.js and npm are on PATH
	@command -v node >/dev/null 2>&1 && echo "  ✅ node $$(command -v node)" || (echo "  ❌ node not found — install Node.js 22.12+ (https://nodejs.org/)"; exit 1)
	@command -v npm >/dev/null 2>&1 && echo "  ✅ npm $$(command -v npm)" || (echo "  ❌ npm not found (expected with Node.js)"; exit 1)

version: ## Print package version and git metadata
	@echo "$(APP_NAME) $(VERSION)  commit=$(COMMIT)  built=$(BUILD_TIME)"

install: check-tools ## Install dependencies (npm install)
	@echo "Installing npm dependencies..."
	@$(NPM) install
	@echo "Done."

ci: type-check lint test-ci ## CI pipeline: type-check + lint + test (coverage)

# ═════════════════════════════════════════════════════════════
##@ Build & Run
# ═════════════════════════════════════════════════════════════

build: check-tools ## Compile TypeScript and copy config/ → dist/
	@echo "Building $(APP_NAME)..."
	@$(NPM) run build
	@echo "Built → $(CLI_ENTRY)"

build-watch: check-tools ## TypeScript watch mode (same as npm run dev)
	@$(NPM) run dev

clean: ## Remove dist/ (npm run clean)
	@echo "Cleaning..."
	@$(NPM) run clean
	@echo "Done."

run: build ## Start the REST API server (what nara-backend talks to) on $(PORT)
	@echo "Sasori API on http://$(HOST):$(PORT)  (nara-backend expects http://localhost:3100)"
	@$(NODE) $(CLI_ENTRY) api --host "$(HOST)" --port "$(PORT)"

run-cli: build ## Run a crawl: CONFIG=path/to/config.json (default: config/config.json)
	@test -f "$(CONFIG)" || (echo "Config not found: $(CONFIG)  (set CONFIG=...)"; exit 1)
	@$(NODE) $(CLI_ENTRY) start --config "$(CONFIG)"

run-crawl: build ## Run a crawl, write inventory + crawl graph: CONFIG=... INVENTORY=... CRAWL_GRAPH=...
	@test -f "$(CONFIG)" || (echo "Config not found: $(CONFIG)  (set CONFIG=...)"; exit 1)
	@$(NODE) $(CLI_ENTRY) start --config "$(CONFIG)" --inventory "$(INVENTORY)" --crawl-graph "$(CRAWL_GRAPH)"
	@echo "Crawl inventory: $(INVENTORY)"
	@echo "Crawl graph:     $(CRAWL_GRAPH) (+ .mmd, .dot)"

# A crawl with the per-action timing profile on (SCAN-257). For profiling only:
# the API server never writes one.
run-profile: build ## Profile a crawl: CONFIG=... TIMINGS=out.jsonl [INVENTORY=...] (see timings-summary)
	@test -f "$(CONFIG)" || (echo "Config not found: $(CONFIG)  (set CONFIG=...)"; exit 1)
	@test -n "$(TIMINGS)" || (echo "Set TIMINGS=path/to/profile.jsonl"; exit 1)
	@$(NODE) $(CLI_ENTRY) start --config "$(CONFIG)" --timings "$(TIMINGS)" $(if $(INVENTORY),--inventory "$(INVENTORY)")

run-api: build ## Start REST API server (override HOST= PORT= on the command line)
	@$(NODE) $(CLI_ENTRY) api --host "$(HOST)" --port "$(PORT)"

install-app: build ## Install the `sasori` command globally from this checkout (npm install -g of a packed copy)
	@tmp=$$(mktemp -d) && \
	echo "Packing $(APP_NAME) into $$tmp ..." && \
	$(NPM) pack --silent --pack-destination "$$tmp" >/dev/null && \
	echo "Installing globally (npm prefix: $$($(NPM) prefix -g)) ..." && \
	$(NPM) install -g "$$tmp"/$(APP_NAME)-*.tgz; \
	status=$$?; rm -rf "$$tmp"; \
	if [ $$status -ne 0 ]; then echo "  ❌ npm install -g failed. If the prefix needs root, use a Node version manager or set a user prefix (npm config set prefix ~/.local)."; exit $$status; fi
	@echo "Installed: $$(command -v sasori || echo 'sasori is not on PATH; add $$(npm prefix -g)/bin')"
	@echo "Run \`sasori --help\`. Re-run \`make install-app\` after pulling changes; \`make uninstall-app\` removes it."

uninstall-app: check-tools ## Remove the globally installed `sasori` command
	@$(NPM) uninstall -g $(APP_NAME)
	@echo "Removed $(APP_NAME)."

package-zip: ## Zip minimal prod bundle for `npm ci` + `npm start` (requires `make build` first)
	@command -v zip >/dev/null 2>&1 || { echo "  ❌ zip NOT found. Install with: sudo apt install zip"; exit 1; }
	@test -f $(CLI_ENTRY) || { echo "  ❌ $(CLI_ENTRY) missing. Run: make build"; exit 1; }
	@test -d $(DIST_DIR)/config || { echo "  ❌ $(DIST_DIR)/config missing (postbuild copy). Run: make build"; exit 1; }
	@test -f package.json || { echo "  ❌ package.json missing"; exit 1; }
	@test -f package-lock.json || { echo "  ❌ package-lock.json missing"; exit 1; }
	@test -f makefile || { echo "  ❌ makefile missing"; exit 1; }
	@mkdir -p $(PACKAGE_DIR)
	@archive="$(PACKAGE_DIR)/$(APP_NAME).zip"; \
	echo "Creating $$archive (dist/, package.json, package-lock.json, makefile) ..."; \
	zip -rq "$$archive" dist package.json package-lock.json makefile; \
	echo "Done → $$archive"; \
	echo "  On server: unzip, then \`npm ci\` (installs node_modules; not in zip)."; \
	echo "  CLI: \`npm start\` or \`node dist/bin/index.js …\`. API e.g. \`npm start -- api --host 0.0.0.0 --port 8080\`."

# ═════════════════════════════════════════════════════════════
##@ Code quality
# ═════════════════════════════════════════════════════════════

lint: check-tools ## ESLint (with --fix per package.json)
	@$(NPM) run lint

type-check: check-tools ## TypeScript --noEmit
	@$(NPM) run type-check

format: lint ## Alias: eslint with fix (project uses eslint for TS)

# ═════════════════════════════════════════════════════════════
##@ Tests
# ═════════════════════════════════════════════════════════════

# tests/browser/anchorSnapshot.chrome.test.ts launches real headless Chrome
# (link URL resolution, SCAN-258). Set SASORI_SKIP_REAL_BROWSER=1 where there
# is no Chrome.
test: check-tools ## Run Jest test suite (SASORI_SKIP_REAL_BROWSER=1 skips the real-Chrome test)
	@$(NPM) test

test-watch: check-tools ## Jest watch mode
	@$(NPM) run test:watch

test-coverage: check-tools ## Jest with coverage report
	@$(NPM) run test:coverage

test-ci: check-tools ## Jest CI mode with coverage (non-interactive)
	@$(NPM) run test:ci

# ═════════════════════════════════════════════════════════════
##@ Benchmarks
# ═════════════════════════════════════════════════════════════
#
# Two levels, because they answer different questions.
#
# `bench-stripdom` measures the crawler's hottest pure-CPU function against a
# fixed fixture corpus. It is fast, deterministic, and the right tool for
# judging a change to DOM stripping — end-to-end crawl time is dominated by the
# browser and the network, which drowns that signal out.
#
# `bench-crawlmaze` crawls Google's Security Crawl Maze, a public testbed built
# to link resources in every way a valid HTML document can. It is the
# end-to-end gate: a change may make the crawl faster, but it must not make it
# find less. Run BEFORE=... and AFTER=... around a change and compare.
# BENCH_CONFIG=bench/crawlmaze.sitemap.config.json crawls with robots.txt /
# sitemap seed discovery on (SCAN-229); compare it against a plain run.

bench: bench-stripdom ## Run the fast micro-benchmarks

bench-stripdom: build ## Micro-benchmark DomStripper over the fixture corpus (FILTER= to narrow)
	@$(NODE) $(DIST_DIR)/bench/stripdom.bench.js $(FILTER)

bench-crawlmaze: build ## Timed crawl of security-crawl-maze.app: LABEL=before|after [BENCH_CONFIG=path]
	@BENCH_CONFIG="$(BENCH_CONFIG)" bench/crawlmaze.sh "$(LABEL)"

bench-crawlmaze-before: build ## Record the pre-change crawlmaze baseline
	@bench/crawlmaze.sh before

bench-crawlmaze-after: build ## Record the post-change crawlmaze result and diff it
	@bench/crawlmaze.sh after
	@bench/crawlmaze-compare.sh

timings-summary: build ## Compare timing profiles: BEFORE=a.jsonl [AFTER=b.jsonl] (Markdown table)
	@test -f "$(BEFORE)" || (echo "Set BEFORE=path/to/profile.jsonl"; exit 1)
	@$(NODE) $(DIST_DIR)/bench/timings-summary.js "$(BEFORE)" $(AFTER)
