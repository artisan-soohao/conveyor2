#!/usr/bin/env bash
# Deterministic engine tests with a stubbed claude. Usage: bash review/test/run.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; ENGINE="$HERE/../engine.js"; FAKE="$HERE/fake-claude.js"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail=0; check() { if [ "$1" = "$2" ]; then echo "ok   - $3"; else echo "FAIL - $3 (got '$1', want '$2')"; fail=1; fi; }
calls() { grep -c "$1" "$2.json.calls" 2>/dev/null; true; }
status_of() { node -e 'const l=JSON.parse(require("fs").readFileSync(0,"utf8"));const i=l.items.find(x=>x.id===process.argv[1]);console.log(i?i.status:"none")' "$1"; }
st() { node "$ENGINE" status --repo . --key agmo/kb-1 --state-dir "$T/st" | status_of "$1"; }

cd "$T" && git init -q -b main && git config user.email t@t && git config user.name t
echo 'a' > f.js && git add . && git commit -qm base && git checkout -qb agmo/kb-1
echo 'b' > f.js && git commit -qam one
echo '{"goals":[{"id":"G1","claim":"x is rejected"}]}' > goals.json
export CONVEYOR_REVIEW_CLAUDE="$FAKE"
run() { FAKE_CLAUDE_SCRIPT="$T/$1.json" node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-1 --ticket KB-1 --require-goals --state-dir "$T/st" --json "$T/$1.review.json" >"$T/$1.out" 2>/dev/null; echo $?; }
node "$ENGINE" goals --repo . --ticket KB-1 --file goals.json --state-dir "$T/st" 2>/dev/null

# 1. First round: goal not delivered, plus a new blocking finding -> BLOCK, one reviewer call.
cat > r1.json <<'J'
{"reviewer":{"out":{"least_confident":[],"resolved":[{"id":"G1","status":"unproven","reason":"x is accepted at f.js:1"}],
 "findings":[{"severity":"BLOCKING","file":"f.js","line":1,"claim":"crash on empty","failure_scenario":"'' -> throws","fix":"guard it"},
             {"severity":"NIT","file":"f.js","claim":"naming","failure_scenario":"-"}]}}}
J
check "$(run r1)" 1 "undelivered goal and a blocking finding block"
check "$(calls reviewer r1)" 1 "one reviewer call per round"
check "$(st G1)" unproven "reviewer's verdict sets the goal"
check "$(st F1)" open "blocking finding tracked as F1"
check "$(st F2)" none "nits are not tracked"
check "$(sed -n 2,3p "$T/r1.out" | grep -c '^F1 BLOCKING open f.js:1 .* | fix: guard it')" 1 "stdout: report path, then one short line per blocker"
check "$(node "$ENGINE" show --json "$T/r1.review.json" --id G1 --repo . --state-dir "$T/st" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).id)')" G1 "show prints one item in full"
check "$(grep -c 'proof' "$T/r1.review.json")" 0 "no proof fields in the review JSON"
# Lean agents: no MCP servers, the run's plugin settings, no auto memory; CONVEYOR_REVIEW_LEAN=0 undoes it.
lean_n() { grep -c "$1" "$T/r1.json.argv" 2>/dev/null; true; }
check "$(lean_n '"--strict-mcp-config"')" "$(wc -l < "$T/r1.json.argv" | tr -d ' ')" "every review agent starts with --strict-mcp-config"
check "$(lean_n '"auto":"1"')" "$(wc -l < "$T/r1.json.argv" | tr -d ' ')" "every review agent starts with auto memory off"
check "$(CONVEYOR2_RUN_DIR=/some/run CONVEYOR_REVIEW_SETTINGS=run-settings.json FAKE_CLAUDE_SCRIPT="$T/r1.json" node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-1x --ticket KB-1 --state-dir "$T/st" --json "$T/l.json" >"$T/l.out" 2>&1; tail -1 "$T/r1.json.argv" | node -e 'const l=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(l.argv.includes("--settings")+","+l.argv.includes("run-settings.json")+","+l.env.mem)')" "true,true,null" "the run's plugin settings are passed on and CONVEYOR2_RUN_DIR is cleared"
CONVEYOR_REVIEW_LEAN=0 FAKE_CLAUDE_SCRIPT="$T/r1.json" node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-1y --ticket KB-1 --state-dir "$T/st" --json "$T/l0.json" >/dev/null 2>&1
check "$(tail -1 "$T/r1.json.argv" | grep -c 'strict-mcp-config')" 0 "CONVEYOR_REVIEW_LEAN=0 starts agents the old way"

# 2. Fix round: goal delivered, finding still there -> still blocked, reviewed again.
echo 'c' > f.js && git commit -qam two
echo '{"reviewer":{"out":{"least_confident":[],"findings":[],"resolved":[{"id":"G1","status":"proven","reason":"rejects x"},{"id":"F1","status":"unproven","reason":"still throws"}]}}}' > r2.json
check "$(run r2)" 1 "an unresolved finding still blocks"
check "$(calls reviewer r2)" 1 "fix rounds are code-reviewed too"
check "$(st G1)" proven "goal resolved by the reviewer"

# 3. Everything resolved -> PASS + tree pass cache.
echo 'd' > f.js && git commit -qam three
echo '{"reviewer":{"out":{"least_confident":[],"findings":[],"resolved":[{"id":"G1","status":"proven","reason":"ok"},{"id":"F1","status":"proven","reason":"guarded"}]}}}' > r3.json
check "$(run r3)" 0 "all resolved passes"
FAKE_CLAUDE_SCRIPT=x node "$ENGINE" pass-cached --repo . --head HEAD --state-dir "$T/st"; check "$?" 0 "tree pass cache written"

# 4. New work after a PASS: reviewer reopens a goal -> BLOCK.
echo 'e' > g.js && git add g.js && git commit -qm four
echo '{"reviewer":{"out":{"least_confident":[],"findings":[],"reopen":[{"id":"G1","reason":"g.js accepts x again"}]}}}' > r4.json
check "$(run r4)" 1 "reopened goal blocks"
check "$(st G1)" regressed "reopened goal is regressed"

# 5. Waived items are left alone by the reviewer's verdicts.
node "$ENGINE" waive --repo . --key agmo/kb-1 --id G1 --reason "out of scope" --state-dir "$T/st" >/dev/null 2>&1
echo 'f' > g.js && git commit -qam five
echo '{"reviewer":{"out":{"least_confident":[],"findings":[],"resolved":[{"id":"G1","status":"unproven","reason":"nope"}]}}}' > r5.json
check "$(run r5)" 0 "waived goal does not block"
check "$(st G1)" waived "reviewer cannot unwaive"

# 6. No goals with --require-goals -> BLOCK.
FAKE_CLAUDE_SCRIPT="$T/r3.json" node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-2 --ticket KB-2 --require-goals --state-dir "$T/st" >/dev/null 2>&1
check "$?" 1 "no goals with --require-goals blocks"

exit $fail
