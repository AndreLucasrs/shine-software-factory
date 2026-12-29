#!/usr/bin/env bash
# Factory gate. The engine runs the copy of this file from the BASE branch
# (git show <base>:factory/checks.sh), and the script also reads factory.conf from the base,
# so no agent in the job can loosen the gate.
#
# Usage: bash factory/checks.sh [base]
#        FACTORY_DRY_RUN=1 bash factory/checks.sh     # only shows what would run
#
# Variables the engine passes (not in factory.conf, so the base conf cannot clear them):
#   FACTORY_REGRESSION=1          requires a regression test (sustentacao factory)
#   FACTORY_REGRESSION_CMD="..."  regression test command ({files} = tests in the diff)
#   FACTORY_EXTRA_GUARDED="a b"   extra guarded paths declared by the factory (only added)
#   FACTORY_REGRESSION_TESTS      the reproducer's tests, one per line; when set, the regression check uses exactly these
set -euo pipefail

# ---------------------------------------------------------------------------
# 0. Base and configuration
# ---------------------------------------------------------------------------
detect_base () {
  local remote="${REMOTE:-origin}" ref b
  ref=$(git symbolic-ref --quiet --short "refs/remotes/$remote/HEAD" 2>/dev/null || true)
  if [ -n "$ref" ]; then echo "${ref#"$remote"/}"; return; fi
  for b in main master trunk develop; do
    if git rev-parse --verify --quiet "$b" >/dev/null || git rev-parse --verify --quiet "$remote/$b" >/dev/null; then
      echo "$b"; return
    fi
  done
  echo main
}

BASE="${1:-}"
conf=""
if [ -n "$BASE" ]; then conf=$(git show "$BASE:factory/factory.conf" 2>/dev/null || true); fi
if [ -z "$conf" ] && [ -f factory/factory.conf ]; then conf=$(cat factory/factory.conf); fi
# eval, not `source <(...)`: macOS bash 3.2 reads the process substitution as empty.
[ -n "$conf" ] && eval "$conf"

BASE="${BASE:-${BASE_BRANCH:-}}"
BASE="${BASE:-$(detect_base)}"
GUARDED_PATHS="${GUARDED_PATHS:-factory}"
GUARDED_PATHS="$GUARDED_PATHS ${FACTORY_EXTRA_GUARDED:-}"
SECRET_SCAN_EXCLUDE="${SECRET_SCAN_EXCLUDE:-*.lock package-lock.json pnpm-lock.yaml yarn.lock go.sum Cargo.lock poetry.lock uv.lock}"
REQUIRE_TESTS="${REQUIRE_TESTS:-1}"
REGRESSION_TEST_PATTERNS="${REGRESSION_TEST_PATTERNS:-*test* *spec* tests/* test/* __tests__/*}"
echo "Base: $BASE"
# Compare against the point where the job left the base (merge-base): if the base moves during the job,
# what landed there (even in factory/) does not count as a job change. The conf still comes from the base tip.
DIFF_BASE=$(git merge-base "$BASE" HEAD 2>/dev/null || true)
DIFF_BASE="${DIFF_BASE:-$BASE}"

# ---------------------------------------------------------------------------
# 1. Guarded paths
# ---------------------------------------------------------------------------
if [ "${FACTORY_DRY_RUN:-0}" = "1" ]; then
  echo "== 1-2. (dry run: skipping guarded paths and secrets)"
else
echo "== 1. Guarded paths"
read -r -a guarded <<< "$GUARDED_PATHS"
protected=$( { git diff --name-only "$DIFF_BASE" -- "${guarded[@]}"; git ls-files --others --exclude-standard -- "${guarded[@]}"; } || true)
if [ -n "$protected" ]; then
  echo "FAILED: the branch changed guarded paths:"
  echo "$protected"
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Secrets (committed diff, uncommitted diff and new files)
# ---------------------------------------------------------------------------
echo "== 2. Secrets in the diff"
excludes=()
read -r -a _ex <<< "$SECRET_SCAN_EXCLUDE"
for p in "${_ex[@]}"; do excludes+=(":(exclude,glob)**/$p" ":(exclude,glob)$p"); done

secret_re='(api[_-]?key|secret|password|passwd|token|client[_-]?secret|connection[_-]?string)["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"'][^"'"'"'[:space:]]{8,}'
secret_re+='|AKIA[0-9A-Z]{16}'                          # AWS
secret_re+='|gh[pousr]_[A-Za-z0-9]{36,}'                # GitHub
secret_re+='|glpat-[A-Za-z0-9_-]{20,}'                  # GitLab
secret_re+='|xox[abprs]-[A-Za-z0-9-]{10,}'              # Slack
secret_re+='|sk-(proj-|ant-)?[A-Za-z0-9_-]{20,}'        # OpenAI / Anthropic
secret_re+='|AIza[0-9A-Za-z_-]{35}'                     # Google
secret_re+='|-----BEGIN [A-Z ]*PRIVATE KEY-----'
secret_re+='|AccountKey=[A-Za-z0-9+/=]{20,}'            # Azure Storage

# Shows only the file name, never the line (the secret does not leak into the gate log).
hits=$( { git diff "$DIFF_BASE" -- . "${excludes[@]}" | awk '/^\+\+\+ b\//{f=substr($0,7)} /^\+[^+]/{print f"\t"$0}'
          git ls-files --others --exclude-standard -z -- . "${excludes[@]}" | while IFS= read -r -d '' f; do
            [ -f "$f" ] && awk -v f="$f" '{print f"\t+"$0}' "$f" 2>/dev/null || true; done
        } | grep -E -i -- "$secret_re" | cut -f1 | sort -u || true)
if [ -n "$hits" ]; then
  echo "FAILED: the diff seems to contain a secret, in:"
  echo "$hits"
  exit 1
fi
fi

# ---------------------------------------------------------------------------
# 3. Project checks: factory.conf wins; empty = detected from the stack
# ---------------------------------------------------------------------------
pkg_script () { [ -f package.json ] && node -e "process.exit(require('./package.json').scripts?.['$1'] ? 0 : 1)" 2>/dev/null; }

d_setup="" d_lint="" d_types="" d_test="" d_build="" stack=""

if [ -f package.json ]; then
  stack="node"
  if   [ -f pnpm-lock.yaml ]; then pm=pnpm; d_setup="pnpm install --frozen-lockfile"
  elif [ -f yarn.lock ];      then pm=yarn; d_setup="yarn install --frozen-lockfile"
  elif [ -f bun.lockb ] || [ -f bun.lock ]; then pm=bun; d_setup="bun install --frozen-lockfile"
  elif [ -f package-lock.json ]; then pm=npm; d_setup="npm ci"
  else pm=npm; d_setup="npm install"; fi
  pkg_script lint      && d_lint="$pm run lint"
  pkg_script typecheck && d_types="$pm run typecheck"
  pkg_script test      && d_test="$pm test"
  pkg_script build     && d_build="$pm run build"
elif [ -f pyproject.toml ] || [ -f requirements.txt ] || [ -f setup.py ]; then
  stack="python"
  if   [ -f uv.lock ];     then run="uv run";     d_setup="uv sync"
  elif [ -f poetry.lock ]; then run="poetry run"; d_setup="poetry install"
  elif [ -f requirements.txt ]; then run="";      d_setup="pip install -r requirements.txt"
  else run=""; d_setup="pip install -e ."; fi
  grep -qs '\[tool.ruff' pyproject.toml && d_lint="$run ruff check ."
  grep -qs '\[tool.mypy' pyproject.toml && d_types="$run mypy ."
  d_test="$run pytest"
elif [ -f go.mod ]; then
  stack="go"; d_setup="go mod download"; d_lint="go vet ./..."; d_test="go test ./..."; d_build="go build ./..."
elif [ -f Cargo.toml ]; then
  stack="rust"; d_lint="cargo clippy --all-targets -- -D warnings"; d_test="cargo test"; d_build="cargo build"
elif [ -f pom.xml ]; then
  stack="maven"; mvn="mvn"; [ -x ./mvnw ] && mvn="./mvnw"; d_test="$mvn -B verify"
elif [ -f build.gradle ] || [ -f build.gradle.kts ]; then
  stack="gradle"; gr="gradle"; [ -x ./gradlew ] && gr="./gradlew"; d_test="$gr check"; d_build="$gr build -x test"
elif compgen -G "*.sln" >/dev/null || compgen -G "*.csproj" >/dev/null; then
  stack="dotnet"; d_setup="dotnet restore"; d_build="dotnet build --no-restore"; d_test="dotnet test --no-restore"
elif [ -f Gemfile ]; then
  stack="ruby"; d_setup="bundle install"; if [ -d spec ]; then d_test="bundle exec rspec"; else d_test="bundle exec rake test"; fi
elif [ -f composer.json ]; then
  stack="php"; d_setup="composer install --no-interaction"; d_test="vendor/bin/phpunit"
elif [ -f mix.exs ]; then
  stack="elixir"; d_setup="mix deps.get"; d_lint="mix format --check-formatted"; d_test="mix test"
fi

if [ -f Makefile ]; then
  mk () { make -n "$1" >/dev/null 2>&1; }
  [ -z "$stack" ] && stack="make"
  if [ -z "$d_lint" ]  && mk lint;  then d_lint="make lint"; fi
  if [ -z "$d_test" ]  && mk test;  then d_test="make test"; fi
  if [ -z "$d_build" ] && mk build; then d_build="make build"; fi
fi

pick () { local v="$1" d="$2"; if [ "$v" = "-" ]; then echo ""; elif [ -n "$v" ]; then echo "$v"; else echo "$d"; fi; }
c_setup=$(pick "${CHECK_SETUP:-}" "$d_setup")
c_lint=$(pick "${CHECK_LINT:-}" "$d_lint")
c_types=$(pick "${CHECK_TYPES:-}" "$d_types")
c_test=$(pick "${CHECK_TEST:-}" "$d_test")
c_build=$(pick "${CHECK_BUILD:-}" "$d_build")

echo "Detected stack: ${stack:-none}"

if [ -z "$c_test" ] && [ "${CHECK_TEST:-}" != "-" ] && [ "$REQUIRE_TESTS" = "1" ]; then
  echo "FAILED: no test command configured or detected."
  echo "Set CHECK_TEST in factory/factory.conf, or REQUIRE_TESTS=0 to accept a repository without tests."
  exit 1
fi

step () {
  local n="$1" label="$2" cmd="$3"
  if [ -z "$cmd" ]; then echo "== $n. $label (skipped)"; return; fi
  echo "== $n. $label: $cmd"
  [ "${FACTORY_DRY_RUN:-0}" = "1" ] && return
  bash -c "$cmd" </dev/null
}

step 3 "Dependencies" "$c_setup"
step 4 "Lint"         "$c_lint"
step 5 "Types"        "$c_types"
step 6 "Tests"        "$c_test"
step 7 "Build"        "$c_build"

# ---------------------------------------------------------------------------
# 8. Regression test (bugfix): fails on the base, passes on the job branch
# ---------------------------------------------------------------------------
regression="${REQUIRE_REGRESSION_TEST:-0}"
[ "${FACTORY_REGRESSION:-0}" = "1" ] && regression=1
if [ "$regression" != "1" ]; then
  echo "== 8. Regression test (not required)"
  echo "GATE OK"
  exit 0
fi

r_cmd="${REGRESSION_TEST_CMD:-}"
r_cmd="${r_cmd:-${FACTORY_REGRESSION_CMD:-}}"
r_cmd="${r_cmd:-$c_test}"
echo "== 8. Regression test: ${r_cmd:-(no command)}"
if [ -z "$r_cmd" ]; then
  echo "FAILED: a regression test is required, but there is no command (REGRESSION_TEST_CMD or CHECK_TEST)."
  exit 1
fi
[ "${FACTORY_DRY_RUN:-0}" = "1" ] && { echo "GATE OK (dry run)"; exit 0; }

# The reproducer's tests when the engine passes them; otherwise the tests the job added or changed (committed or not).
read -r -a pats <<< "$REGRESSION_TEST_PATTERNS"
tests=()
if [ -n "${FACTORY_REGRESSION_TESTS:-}" ]; then
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    if [ ! -f "$f" ]; then echo "FAILED: the reproducer's regression test is missing: $f"; exit 1; fi
    tests+=("$f")
  done <<< "$FACTORY_REGRESSION_TESTS"
else
while IFS= read -r f; do
  [ -z "$f" ] && continue
  [ -f "$f" ] || continue
  for p in "${pats[@]}"; do
    # shellcheck disable=SC2053
    if [[ "$f" == $p ]] || [[ "$(basename "$f")" == $p ]]; then tests+=("$f"); break; fi
  done
done < <( { git diff --name-only "$DIFF_BASE"; git ls-files --others --exclude-standard; } | sort -u)
fi

if [ "${#tests[@]}" -eq 0 ]; then
  echo "FAILED: no new or changed test in the diff (patterns: $REGRESSION_TEST_PATTERNS)."
  echo "The bugfix flow requires a regression test that reproduces the bug."
  exit 1
fi
echo "Regression tests: ${tests[*]}"
files="${tests[*]}"
cmd="${r_cmd//\{files\}/$files}"

# 8a. On the base code, with the job's tests copied over it: must FAIL.
tmp=$(mktemp -d "${TMPDIR:-/tmp}/factory-regress.XXXXXX")
cleanup () { git worktree remove --force "$tmp/base" >/dev/null 2>&1 || true; rm -rf "$tmp"; }
trap cleanup EXIT
git worktree add --detach --quiet "$tmp/base" "$DIFF_BASE" >/dev/null 2>&1
for f in "${tests[@]}"; do mkdir -p "$tmp/base/$(dirname "$f")"; cp "$f" "$tmp/base/$f"; done
if [ -n "${REGRESSION_SETUP_CMD:-$c_setup}" ]; then
  ( cd "$tmp/base" && bash -c "${REGRESSION_SETUP_CMD:-$c_setup}" </dev/null >/dev/null 2>&1 ) || true
fi
echo "-- 8a. on the base ($BASE), must fail"
if ( cd "$tmp/base" && bash -c "$cmd" </dev/null ); then
  echo "FAILED: the regression test PASSES on the base; it does not reproduce the bug."
  exit 1
fi
echo "ok: failed on the base"

# 8b. On the job branch: must PASS.
echo "-- 8b. on the job branch, must pass"
if ! bash -c "$cmd" </dev/null; then
  echo "FAILED: the regression test does not pass on the job branch."
  exit 1
fi
echo "ok: passed on the job branch"
echo "GATE OK"
