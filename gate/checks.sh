#!/usr/bin/env bash
# Gate da fábrica. O engine roda a cópia deste arquivo que está no branch BASE
# (git show <base>:factory/checks.sh), e o script lê a factory.conf também do base,
# então nenhum agente do job consegue afrouxar o gate.
#
# Uso: bash factory/checks.sh [base]
#      FACTORY_DRY_RUN=1 bash factory/checks.sh     # só mostra o que seria rodado
#
# Variáveis que o engine passa (não ficam na factory.conf, então a conf do base não as apaga):
#   FACTORY_REGRESSION=1          exige teste de regressão (fábrica sustentacao)
#   FACTORY_REGRESSION_CMD="..."  comando do teste de regressão ({files} = testes do diff)
#   FACTORY_EXTRA_GUARDED="a b"   caminhos protegidos extras declarados na fábrica (só somam)
set -euo pipefail

# ---------------------------------------------------------------------------
# 0. Base e configuração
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
# eval, não `source <(...)`: o bash 3.2 do macOS lê a substituição de processo vazia.
[ -n "$conf" ] && eval "$conf"

BASE="${BASE:-${BASE_BRANCH:-}}"
BASE="${BASE:-$(detect_base)}"
GUARDED_PATHS="${GUARDED_PATHS:-factory}"
GUARDED_PATHS="$GUARDED_PATHS ${FACTORY_EXTRA_GUARDED:-}"
SECRET_SCAN_EXCLUDE="${SECRET_SCAN_EXCLUDE:-*.lock package-lock.json pnpm-lock.yaml yarn.lock go.sum Cargo.lock poetry.lock uv.lock}"
REQUIRE_TESTS="${REQUIRE_TESTS:-1}"
REGRESSION_TEST_PATTERNS="${REGRESSION_TEST_PATTERNS:-*test* *spec* tests/* test/* __tests__/*}"
echo "Base: $BASE"
# Compara com o ponto em que o job saiu do base (merge-base): se o base andar durante o job, o que
# entrou nele (até em factory/) não conta como mudança do job. A conf continua vindo da ponta do base.
DIFF_BASE=$(git merge-base "$BASE" HEAD 2>/dev/null || true)
DIFF_BASE="${DIFF_BASE:-$BASE}"

# ---------------------------------------------------------------------------
# 1. Arquivos protegidos
# ---------------------------------------------------------------------------
if [ "${FACTORY_DRY_RUN:-0}" = "1" ]; then
  echo "== 1-2. (simulação: pulando arquivos protegidos e segredos)"
else
echo "== 1. Arquivos protegidos"
read -r -a guarded <<< "$GUARDED_PATHS"
protected=$( { git diff --name-only "$DIFF_BASE" -- "${guarded[@]}"; git ls-files --others --exclude-standard -- "${guarded[@]}"; } || true)
if [ -n "$protected" ]; then
  echo "FALHOU: o branch alterou arquivos protegidos:"
  echo "$protected"
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Segredos (diff commitado, não commitado e arquivos novos)
# ---------------------------------------------------------------------------
echo "== 2. Segredos no diff"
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

# Só mostra o nome do arquivo, nunca a linha (não vaza o segredo no log do gate).
hits=$( { git diff "$DIFF_BASE" -- . "${excludes[@]}" | awk '/^\+\+\+ b\//{f=substr($0,7)} /^\+[^+]/{print f"\t"$0}'
          git ls-files --others --exclude-standard -z -- . "${excludes[@]}" | while IFS= read -r -d '' f; do
            [ -f "$f" ] && awk -v f="$f" '{print f"\t+"$0}' "$f" 2>/dev/null || true; done
        } | grep -E -i -- "$secret_re" | cut -f1 | sort -u || true)
if [ -n "$hits" ]; then
  echo "FALHOU: parece haver segredo no diff, em:"
  echo "$hits"
  exit 1
fi
fi

# ---------------------------------------------------------------------------
# 3. Checks do projeto: factory.conf manda; vazio = detecção pela stack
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

echo "Stack detectada: ${stack:-nenhuma}"

if [ -z "$c_test" ] && [ "${CHECK_TEST:-}" != "-" ] && [ "$REQUIRE_TESTS" = "1" ]; then
  echo "FALHOU: nenhum comando de teste configurado nem detectado."
  echo "Defina CHECK_TEST em factory/factory.conf, ou REQUIRE_TESTS=0 para aceitar repositório sem testes."
  exit 1
fi

step () {
  local n="$1" label="$2" cmd="$3"
  if [ -z "$cmd" ]; then echo "== $n. $label (pulado)"; return; fi
  echo "== $n. $label: $cmd"
  [ "${FACTORY_DRY_RUN:-0}" = "1" ] && return
  bash -c "$cmd" </dev/null
}

step 3 "Dependências" "$c_setup"
step 4 "Lint"         "$c_lint"
step 5 "Tipos"        "$c_types"
step 6 "Testes"       "$c_test"
step 7 "Build"        "$c_build"

# ---------------------------------------------------------------------------
# 8. Teste de regressão (sustentação): falha no base, passa no branch do job
# ---------------------------------------------------------------------------
regression="${REQUIRE_REGRESSION_TEST:-0}"
[ "${FACTORY_REGRESSION:-0}" = "1" ] && regression=1
if [ "$regression" != "1" ]; then
  echo "== 8. Teste de regressão (não exigido)"
  echo "GATE OK"
  exit 0
fi

r_cmd="${REGRESSION_TEST_CMD:-}"
r_cmd="${r_cmd:-${FACTORY_REGRESSION_CMD:-}}"
r_cmd="${r_cmd:-$c_test}"
echo "== 8. Teste de regressão: ${r_cmd:-(sem comando)}"
if [ -z "$r_cmd" ]; then
  echo "FALHOU: teste de regressão exigido, mas não há comando (REGRESSION_TEST_CMD ou CHECK_TEST)."
  exit 1
fi
[ "${FACTORY_DRY_RUN:-0}" = "1" ] && { echo "GATE OK (simulação)"; exit 0; }

# Testes que o job adicionou ou mudou (commitados ou não).
read -r -a pats <<< "$REGRESSION_TEST_PATTERNS"
tests=()
while IFS= read -r f; do
  [ -z "$f" ] && continue
  [ -f "$f" ] || continue
  for p in "${pats[@]}"; do
    # shellcheck disable=SC2053
    if [[ "$f" == $p ]] || [[ "$(basename "$f")" == $p ]]; then tests+=("$f"); break; fi
  done
done < <( { git diff --name-only "$DIFF_BASE"; git ls-files --others --exclude-standard; } | sort -u)

if [ "${#tests[@]}" -eq 0 ]; then
  echo "FALHOU: nenhum teste novo ou alterado no diff (padrões: $REGRESSION_TEST_PATTERNS)."
  echo "A sustentação exige um teste de regressão que reproduz o bug."
  exit 1
fi
echo "Testes de regressão: ${tests[*]}"
files="${tests[*]}"
cmd="${r_cmd//\{files\}/$files}"

# 8a. No código do base, com os testes do job copiados por cima: tem que FALHAR.
tmp=$(mktemp -d "${TMPDIR:-/tmp}/factory-regress.XXXXXX")
cleanup () { git worktree remove --force "$tmp/base" >/dev/null 2>&1 || true; rm -rf "$tmp"; }
trap cleanup EXIT
git worktree add --detach --quiet "$tmp/base" "$DIFF_BASE" >/dev/null 2>&1
for f in "${tests[@]}"; do mkdir -p "$tmp/base/$(dirname "$f")"; cp "$f" "$tmp/base/$f"; done
if [ -n "${REGRESSION_SETUP_CMD:-$c_setup}" ]; then
  ( cd "$tmp/base" && bash -c "${REGRESSION_SETUP_CMD:-$c_setup}" </dev/null >/dev/null 2>&1 ) || true
fi
echo "-- 8a. no base ($BASE), deve falhar"
if ( cd "$tmp/base" && bash -c "$cmd" </dev/null ); then
  echo "FALHOU: o teste de regressão PASSA no base; ele não reproduz o bug."
  exit 1
fi
echo "ok: falhou no base"

# 8b. No branch do job: tem que PASSAR.
echo "-- 8b. no branch do job, deve passar"
if ! bash -c "$cmd" </dev/null; then
  echo "FALHOU: o teste de regressão não passa no branch do job."
  exit 1
fi
echo "ok: passou no branch do job"
echo "GATE OK"
