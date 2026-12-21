# Shared make targets for puddle repos. Copy this file into the repo and put
# `include puddle.mk` in the Makefile. The targets run the checks and the
# publish script from a git checkout of the tagged puddle-tooling release named
# by TOOLING_REF (a tag, or a commit SHA before a release is tagged), so every
# repo runs the same code. Nothing downloaded is piped
# into a shell (ADR 0001): the tag is fetched once into TOOLING_CACHE and must
# point at TOOLING_COMMIT, or the target stops before running anything.
#
#   make contracts-check                    workflow data reads match schemas
#   make guardrails-check                   every workflow declares its limits
#   make publish VISIBILITY=public|private  push the extension (DRY_RUN=1 to
#                                           stop after the dry run)
#
# Set PUDDLE_TOOLING_DIR to a local puddle-tooling checkout to use it instead
# of the tagged release. Set PUBLISH_TESTS to what publish runs before pushing
# (default: make test). Set ACCEPTED_WARNINGS to the ruleIds of dry-run warnings
# the repo accepts on purpose, separated by spaces (default: none).

TOOLING_REF ?= 74f69e32e79bf305b694dc22d6c44399af11574c
TOOLING_COMMIT ?= 74f69e32e79bf305b694dc22d6c44399af11574c
TOOLING_REPO ?= https://github.com/puddle-works/puddle-tooling
TOOLING_CACHE ?= $(HOME)/.cache/puddle-tooling
DENO ?= $(shell swamp doctor extensions --json 2>/dev/null | jq -r '.denoPath')
PUBLISH_TESTS ?= $(MAKE) test

ifdef PUDDLE_TOOLING_DIR
tooling_src = $(PUDDLE_TOOLING_DIR)
else
tooling_src = $(TOOLING_CACHE)/$(TOOLING_COMMIT)
endif

.PHONY: contracts-check guardrails-check publish puddle-tooling

# Fetch TOOLING_REF into the cache unless it is already there, and stop unless
# the checkout is exactly TOOLING_COMMIT with no local changes.
puddle-tooling:
ifndef PUDDLE_TOOLING_DIR
	@set -eu; dir="$(tooling_src)"; \
	if [ ! -d "$$dir/.git" ]; then \
	  rm -rf "$$dir.tmp"; mkdir -p "$$dir.tmp"; git -C "$$dir.tmp" init -q; \
	  git -C "$$dir.tmp" fetch -q --depth 1 "$(TOOLING_REPO)" "$(TOOLING_REF)"; \
	  git -C "$$dir.tmp" -c advice.detachedHead=false checkout -q FETCH_HEAD; \
	  mv "$$dir.tmp" "$$dir"; \
	fi; \
	got=$$(git -C "$$dir" rev-parse HEAD); \
	[ "$$got" = "$(TOOLING_COMMIT)" ] || { echo "puddle.mk: $(TOOLING_REF) is $$got, not TOOLING_COMMIT $(TOOLING_COMMIT); nothing was run" >&2; rm -rf "$$dir"; exit 1; }; \
	[ -z "$$(git -C "$$dir" status --porcelain)" ] || { echo "puddle.mk: $$dir has local changes; nothing was run" >&2; exit 1; }
endif

contracts-check: puddle-tooling ## Check workflow data reads against extension schemas
	$(DENO) run --allow-read --allow-env $(tooling_src)/contracts/check.ts

guardrails-check: puddle-tooling ## Check every workflow declares maxReruns and maxWallClock
	$(DENO) run --allow-read $(tooling_src)/guardrails/check.ts

publish: puddle-tooling ## Publish the extension (VISIBILITY=public|private, DRY_RUN=1 to stop early)
	env DENO="$(DENO)" VISIBILITY="$(VISIBILITY)" DRY_RUN="$(DRY_RUN)" \
	  PUBLISH_TESTS="$(PUBLISH_TESTS)" ACCEPTED_WARNINGS="$(ACCEPTED_WARNINGS)" \
	  sh $(tooling_src)/scripts/publish.sh
