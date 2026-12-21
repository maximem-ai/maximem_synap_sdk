#!/usr/bin/env bash
# Push the Maximem Synap Make app from git to Make, or pull web-editor edits back.
#
#   ./push.sh init    create the app in Make once (stays private until you publish it)
#   ./push.sh push    upload every component in this folder, then read each one back
#   ./push.sh pull    overwrite the local files with what Make has now
#   ./push.sh check   read back only, and report any section that differs from git
#
# Environment (secrets are read from the environment only, never printed):
#   MAKE_API_KEY       Make API token with sdk-apps:read and sdk-apps:write
#   MAKE_ZONE          Make zone hostname, e.g. eu2.make.com or us1.make.com
#   MAKE_APP_NAME      the app's name in Make (its URL name)
#   MAKE_APP_VERSION   app version, default 1
#   MAKE_APP_AUDIENCE  only for init: the audience value Make asks for (no default)
#   MAKE_CONNECTION_NAME  optional: the connection's name in Make, if it isn't found automatically
#   MAKE_CLI           optional: how to run the CLI, default "make-cli"
#                      (e.g. MAKE_CLI="npx -y @makehq/cli@1.4.0")
#   SYNAP_BASE_URL     optional: https://api-staging.maximem.ai for a private staging copy.
#                      Replaces https://api.maximem.ai in the pushed sections only; git keeps prod.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="${1:-push}"
PROD_URL="https://api.maximem.ai"
BASE_URL="${SYNAP_BASE_URL:-$PROD_URL}"
APP="${MAKE_APP_NAME:-}"
VER="${MAKE_APP_VERSION:-1}"
read -r -a CLI <<<"${MAKE_CLI:-make-cli}"

die() { echo "push.sh: $*" >&2; exit 1; }

[[ -n "${MAKE_API_KEY:-}" ]] || die "set MAKE_API_KEY"
[[ -n "${MAKE_ZONE:-}" ]] || die "set MAKE_ZONE (e.g. eu2.make.com)"
[[ "$MAKE_ZONE" =~ ^[a-z0-9.-]+\.make\.(com|celonis\.com)$ ]] || die "MAKE_ZONE must be a bare Make hostname such as eu2.make.com"
[[ -n "$APP" ]] || die "set MAKE_APP_NAME"
[[ "$VER" =~ ^[0-9]+$ ]] || die "MAKE_APP_VERSION must be a number"
[[ "$BASE_URL" =~ ^https://api(-staging)?\.maximem\.ai$ ]] || die "SYNAP_BASE_URL must be https://api.maximem.ai or https://api-staging.maximem.ai"
command -v node >/dev/null || die "node is required"
export MAKE_API_KEY MAKE_ZONE

# Mask the API key in anything the CLI prints (read from the environment, not argv).
mask() { awk '{k=ENVIRON["MAKE_API_KEY"]; if (k != "") while ((i = index($0, k)) > 0) $0 = substr($0, 1, i-1) "***" substr($0, i+length(k)); print}'; }

# Run the CLI with JSON output. On failure, print its masked error and fail.
cli() {
    local out
    if ! out="$("${CLI[@]}" --output=json "$@" 2>&1)"; then
        printf '%s\n' "$out" | mask >&2
        return 1
    fi
    printf '%s' "$out"
}

# Read a local component file, swapping in the staging URL when asked.
body_of() { node -e '
    const fs = require("fs");
    let t = fs.readFileSync(process.argv[1], "utf8");
    if (process.argv[2] !== process.argv[3]) t = t.split(process.argv[2]).join(process.argv[3]);
    process.stdout.write(t);' "$1" "$PROD_URL" "$BASE_URL"; }

# Print the names found in a CLI list response, one per line.
names() { node -e '
    let d = ""; process.stdin.on("data", c => d += c).on("end", () => {
        let v; try { v = JSON.parse(d); } catch { v = []; }
        if (!Array.isArray(v)) v = Object.values(v || {}).find(Array.isArray) || [];
        for (const x of v) if (x && x.name) console.log(x.name);
    });'; }

# Normalise a get-section response to the text Make holds (JSON pretty-printed with 4 spaces).
normalise() { node -e '
    let d = ""; process.stdin.on("data", c => d += c).on("end", () => {
        let v = d;
        for (let i = 0; i < 2 && typeof v === "string"; i++) { try { v = JSON.parse(v); } catch { break; } }
        process.stdout.write(typeof v === "string" ? v : JSON.stringify(v, null, 4) + "\n");
    });'; }

# Compare two section texts as JSON when both parse, else as trimmed text. Exit 1 if different.
same() { node -e '
    const fs = require("fs");
    const [a, b] = process.argv.slice(1).map(f => fs.readFileSync(f, "utf8"));
    const p = t => { try { return JSON.stringify(JSON.parse(t)); } catch { return t.trim(); } };
    process.exit(p(a) === p(b) ? 0 : 1);' "$1" "$2"; }

# Lines from app.json: kind<TAB>name<TAB>typeId<TAB>label<TAB>description
manifest() { node -e '
    const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    for (const f of a.functions) console.log(["function", f].join("\t"));
    for (const r of a.rpcs) console.log(["rpc", r.name, "", r.label].join("\t"));
    for (const m of a.modules) console.log(["module", m.name, m.typeId, m.label, m.description].join("\t"));' "$HERE/app.json"; }

appfield() { node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const v = process.argv[2].split(".").reduce((o, k) => o[k], a); process.stdout.write(String(v));' "$HERE/app.json" "$1"; }

module_sections() { # module dir -> section names present locally
    local f; for f in "$HERE/modules/$1"/*.json; do basename "$f" .json; done; }

connection_name() {
    if [[ -n "${MAKE_CONNECTION_NAME:-}" ]]; then printf '%s' "$MAKE_CONNECTION_NAME"; return; fi
    local list; list="$(cli sdk-connections list --app-name="$APP" | names)"
    if [[ -n "$list" ]]; then
        [[ "$(printf '%s\n' "$list" | wc -l | tr -d ' ')" == "1" ]] || die "several connections found; set MAKE_CONNECTION_NAME to one of: $(printf '%s ' $list)"
        printf '%s' "$list"; return
    fi
    [[ "$MODE" == "push" ]] || die "the app has no connection yet; run ./push.sh push first"
    cli sdk-connections create --app-name="$APP" --type="$(appfield connection.type)" --label="$(appfield connection.label)" \
        | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const v=JSON.parse(d);process.stdout.write((v.appConnection||v).name)})'
}

FAILED=0
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# readback <label> <local file> -- <get-section command...>
readback() {
    local label="$1" file="$2"; shift 3
    cli "$@" | normalise >"$TMP/remote"
    body_of "$file" >"$TMP/local"
    if same "$TMP/local" "$TMP/remote"; then echo "  ok      $label"; else echo "  DIFFERS $label"; FAILED=1; fi
}

# pull_to <local file> -- <get-section command...>
pull_to() {
    local file="$1"; shift 2
    cli "$@" | normalise >"$TMP/remote"
    if [[ "$BASE_URL" != "$PROD_URL" ]]; then
        node -e 'const fs=require("fs");const t=fs.readFileSync(process.argv[1],"utf8");fs.writeFileSync(process.argv[1],t.split(process.argv[2]).join(process.argv[3]))' "$TMP/remote" "$BASE_URL" "$PROD_URL"
    fi
    mkdir -p "$(dirname "$file")"; cp "$TMP/remote" "$file"; echo "  pulled  ${file#$HERE/}"
}

do_init() {
    [[ -n "${MAKE_APP_AUDIENCE:-}" ]] || die "set MAKE_APP_AUDIENCE to the audience value Make should record (check 'make-cli sdk-apps create --help')"
    if cli sdk-apps get --name="$APP" --version="$VER" >/dev/null 2>&1; then die "app $APP v$VER already exists"; fi
    cli sdk-apps create --name="$APP" --label="$(appfield label)" --description="$(appfield description)" \
        --theme="$(appfield theme)" --language="$(appfield language)" --audience="$MAKE_APP_AUDIENCE" >/dev/null
    local pub; pub="$(cli sdk-apps get --name="$APP" --version="$VER" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const v=JSON.parse(d);process.stdout.write(String((v.app||v).public))})')"
    [[ "$pub" == "false" ]] || die "created, but Make reports public=$pub; check the app in Make before pushing"
    echo "created $APP v$VER (private). Next: ./push.sh push"
}

do_push() {
    cli sdk-apps get --name="$APP" --version="$VER" >/dev/null || die "app $APP v$VER not found in zone $MAKE_ZONE (run ./push.sh init)"
    echo "Pushing to $APP v$VER in $MAKE_ZONE (API host $BASE_URL)"
    cli sdk-apps update --name="$APP" --version="$VER" --label="$(appfield label)" --description="$(appfield description)" >/dev/null
    cli sdk-apps set-section --name="$APP" --version="$VER" --section=base --body="$(body_of "$HERE/base.json")" >/dev/null

    local conn; conn="$(connection_name)"
    for s in api parameters; do
        cli sdk-connections set-section --connection-name="$conn" --section="$s" --body="$(body_of "$HERE/connection/$s.json")" >/dev/null
    done

    local have_fn have_rpc have_mod
    have_fn="$(cli sdk-functions list --app-name="$APP" --app-version="$VER" | names)"
    have_rpc="$(cli sdk-rpcs list --app-name="$APP" --app-version="$VER" | names)"
    have_mod="$(cli sdk-modules list --app-name="$APP" --app-version="$VER" | names)"

    while IFS=$'\t' read -r kind name type label desc; do
        case "$kind" in
        function)
            grep -qx "$name" <<<"$have_fn" || cli sdk-functions create --app-name="$APP" --app-version="$VER" --name="$name" >/dev/null
            cli sdk-functions set-code --app-name="$APP" --app-version="$VER" --function-name="$name" --code="$(cat "$HERE/functions/$name/code.js")" >/dev/null
            cli sdk-functions set-test --app-name="$APP" --app-version="$VER" --function-name="$name" --test="$(cat "$HERE/functions/$name/test.js")" >/dev/null
            ;;
        rpc)
            grep -qx "$name" <<<"$have_rpc" || cli sdk-rpcs create --app-name="$APP" --app-version="$VER" --name="$name" --label="$label" >/dev/null
            cli sdk-rpcs update --app-name="$APP" --app-version="$VER" --rpc-name="$name" --label="$label" --connection="$conn" >/dev/null
            for s in api parameters; do
                cli sdk-rpcs set-section --app-name="$APP" --app-version="$VER" --rpc-name="$name" --section="$s" --body="$(body_of "$HERE/rpcs/$name/$s.json")" >/dev/null
            done
            ;;
        module)
            grep -qx "$name" <<<"$have_mod" || cli sdk-modules create --app-name="$APP" --app-version="$VER" --name="$name" --type-id="$type" --label="$label" --description="$desc" >/dev/null
            cli sdk-modules update --app-name="$APP" --app-version="$VER" --module-name="$name" --label="$label" --description="$desc" --connection="$conn" >/dev/null
            for s in $(module_sections "$name"); do
                cli sdk-modules set-section --app-name="$APP" --app-version="$VER" --module-name="$name" --section="$s" --body="$(body_of "$HERE/modules/$name/$s.json")" >/dev/null
            done
            ;;
        esac
        echo "  pushed  $kind $name"
    done < <(manifest)
    echo "Reading back"
    do_check "$conn"
}

do_check() {
    local conn="${1:-}"; [[ -n "$conn" ]] || conn="$(connection_name)"
    readback base "$HERE/base.json" -- sdk-apps get-section --name="$APP" --version="$VER" --section=base
    for s in api parameters; do
        readback "connection/$s" "$HERE/connection/$s.json" -- sdk-connections get-section --connection-name="$conn" --section="$s"
    done
    while IFS=$'\t' read -r kind name _; do
        case "$kind" in
        function)
            readback "functions/$name/code" "$HERE/functions/$name/code.js" -- sdk-functions get-code --app-name="$APP" --app-version="$VER" --function-name="$name"
            readback "functions/$name/test" "$HERE/functions/$name/test.js" -- sdk-functions get-test --app-name="$APP" --app-version="$VER" --function-name="$name" ;;
        rpc)
            for s in api parameters; do
                readback "rpcs/$name/$s" "$HERE/rpcs/$name/$s.json" -- sdk-rpcs get-section --app-name="$APP" --app-version="$VER" --rpc-name="$name" --section="$s"
            done ;;
        module)
            for s in $(module_sections "$name"); do
                readback "modules/$name/$s" "$HERE/modules/$name/$s.json" -- sdk-modules get-section --app-name="$APP" --app-version="$VER" --module-name="$name" --section="$s"
            done ;;
        esac
    done < <(manifest)
    local extra; extra="$(comm -13 <(manifest | awk -F'\t' '$1=="module"{print $2}' | sort) <(cli sdk-modules list --app-name="$APP" --app-version="$VER" | names | sort))"
    [[ -z "$extra" ]] || { echo "  EXTRA   modules in Make but not in git: $extra"; FAILED=1; }
    [[ "$FAILED" == 0 ]] && echo "All sections match git." || { echo "Some sections differ from git (see above)."; exit 1; }
}

do_pull() {
    local conn; conn="$(connection_name)"
    echo "Pulling $APP v$VER from $MAKE_ZONE into $HERE"
    pull_to "$HERE/base.json" -- sdk-apps get-section --name="$APP" --version="$VER" --section=base
    for s in api parameters; do pull_to "$HERE/connection/$s.json" -- sdk-connections get-section --connection-name="$conn" --section="$s"; done
    while IFS=$'\t' read -r kind name _; do
        case "$kind" in
        function)
            cli sdk-functions get-code --app-name="$APP" --app-version="$VER" --function-name="$name" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let v=d;try{v=JSON.parse(d)}catch{};const t=typeof v==="string"?v:d;process.stdout.write(t.endsWith("\n")?t:t+"\n")})' >"$HERE/functions/$name/code.js"
            cli sdk-functions get-test --app-name="$APP" --app-version="$VER" --function-name="$name" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{let v=d;try{v=JSON.parse(d)}catch{};const t=typeof v==="string"?v:d;process.stdout.write(t.endsWith("\n")?t:t+"\n")})' >"$HERE/functions/$name/test.js"
            echo "  pulled  functions/$name" ;;
        rpc)
            for s in api parameters; do pull_to "$HERE/rpcs/$name/$s.json" -- sdk-rpcs get-section --app-name="$APP" --app-version="$VER" --rpc-name="$name" --section="$s"; done ;;
        module)
            for s in $(module_sections "$name"); do
                pull_to "$HERE/modules/$name/$s.json" -- sdk-modules get-section --app-name="$APP" --app-version="$VER" --module-name="$name" --section="$s"
            done ;;
        esac
    done < <(manifest)
    echo "Done. Review with git diff, then run: node --test integrations/synap-make/test/*.test.mjs"
    echo "Components added in the web editor aren't pulled: add them to app.json first, then pull again."
}

case "$MODE" in
    init) do_init ;;
    push) do_push ;;
    pull) do_pull ;;
    check) do_check ;;
    *) die "usage: ./push.sh [init|push|pull|check]" ;;
esac
