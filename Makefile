.PHONY: lint fmt typecheck test build checkall checkall-ci pre-commit
.NOTPARALLEL:
checkall: lint typecheck test
checkall-ci: checkall build pre-commit
lint:
	git diff --check
	git diff --cached --check
	bunx biome check src tests
fmt:
	bunx biome check --write src tests
typecheck:
	bunx tsc --noEmit
test:
	bun test tests
build:
	bun build src/index.ts --target browser --outdir dist
pre-commit:
	pre-commit run --all-files
