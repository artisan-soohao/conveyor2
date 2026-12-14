#!/usr/bin/env bash
# Deterministic engine tests with a stubbed claude. Usage: bash review/test/run.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; ENGINE="$HERE/../engine.js"; FAKE="$HERE/fake-claude.js"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail=0; check() { if [ "$1" = "$2" ]; then echo "ok   - $3"; else echo "FAIL - $3 (got '$1', want '$2')"; fail=1; fi; }
calls() { grep -c "$1" "$2.json.calls" 2>/dev/null; true; }
status_of() { node -e 'const l=JSON.parse(require("fs").readFileSync(0,"utf8"));const i=l.items.find(x=>x.id===process.argv[1]);console.log(i?i.status:"none")' "$1"; }

cd "$T" && git init -q -b main && git config user.email t@t && git config user.name t
echo 'a' > f.js && git add . && git commit -qm base && git checkout -qb agmo/kb-1
echo 'b' > f.js && git commit -qam one
echo '{"goals":[{"id":"G1","claim":"x is rejected","proof":{"type":"test","detail":"test_x"}}]}' > goals.json
export CONVEYOR_REVIEW_CLAUDE="$FAKE" CONVEYOR_REVIEW_TEST_CMD="node --test" CONVEYOR_REVIEW_TEST_CWD="."
run() { FAKE_CLAUDE_SCRIPT="$T/$1.json" node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-1 --ticket KB-1 --require-goals --state-dir "$T/st" --json "$T/$1.review.json" >"$T/$1.out" 2>/dev/null; echo $?; }
node "$ENGINE" goals --repo . --ticket KB-1 --file goals.json --state-dir "$T/st" 2>/dev/null

PASSING='[{"command":"node --test --test-name-pattern=test_x","output":"# pass 1\n# fail 0"}]'

# 1. Verifier claims proven with a test it never ran -> harness downgrades, auditor not called.
echo '{"verifier":{"bash":[],"out":{"items":[{"id":"G1","status":"proven","evidence":"trust me","test_ref":"test_x"}]}}}' > r1.json
check "$(run r1)" 1 "claimed-but-unrun test blocks"
check "$(node "$ENGINE" status --repo . --key agmo/kb-1 --state-dir "$T/st" | status_of G1)" unproven "G1 unproven after fake claim"
check "$(calls auditor r1)" 0 "auditor skipped when nothing proven"
check "$(calls reviewer r1)" 1 "first round does a code review"
# Lean agents: no MCP servers, the run's plugin settings, no auto memory; CONVEYOR_REVIEW_LEAN=0 undoes it.
lean_n() { grep -c "$1" "$T/r1.json.argv" 2>/dev/null; true; }
check "$(lean_n '"--strict-mcp-config"')" "$(wc -l < "$T/r1.json.argv" | tr -d ' ')" "every review agent starts with --strict-mcp-config"
check "$(lean_n '"auto":"1"')" "$(wc -l < "$T/r1.json.argv" | tr -d ' ')" "every review agent starts with auto memory off"
echo l1 > l.js; git add l.js; git commit -qm l1
check "$(CONVEYOR2_RUN_DIR=/some/run CONVEYOR_REVIEW_SETTINGS=run-settings.json FAKE_CLAUDE_SCRIPT="$T/r1.json" node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-1x --ticket KB-1 --state-dir "$T/st" --json "$T/l.json" >"$T/l.out" 2>&1; tail -1 "$T/r1.json.argv" | node -e 'const l=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(l.argv.includes("--settings")+","+l.argv.includes("run-settings.json")+","+l.env.mem)')" "true,true,null" "the run's plugin settings are passed on and CONVEYOR2_RUN_DIR is cleared"
echo l2 > l.js; git commit -qam l2
CONVEYOR_REVIEW_LEAN=0 FAKE_CLAUDE_SCRIPT="$T/r1.json" node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-1y --ticket KB-1 --state-dir "$T/st" --json "$T/l0.json" >/dev/null 2>&1
check "$(tail -1 "$T/r1.json.argv" | grep -c 'strict-mcp-config')" 0 "CONVEYOR_REVIEW_LEAN=0 starts agents the old way"


# 2. Fix round: test really ran and passed, but auditor rejects the proof -> still blocked, no code review.
echo 'c' > f.js && git commit -qam two
echo "{\"verifier\":{\"bash\":$PASSING,\"out\":{\"items\":[{\"id\":\"G1\",\"status\":\"proven\",\"evidence\":\"ran it\",\"test_ref\":\"test_x\"}]}},\"auditor\":{\"out\":{\"audits\":[{\"id\":\"G1\",\"verdict\":\"reject\",\"reason\":\"asserts no exception class\"}]}}}" > r2.json
check "$(run r2)" 1 "rejected proof blocks"
check "$(node "$ENGINE" status --repo . --key agmo/kb-1 --state-dir "$T/st" | status_of G1)" unproven "G1 reopened by auditor"
check "$(calls auditor r2)" 1 "auditor called on fresh proof"
check "$(calls reviewer r2)" 0 "fix round is not code-reviewed"
check "$(sed -n 2p "$T/r2.out" | grep -c '^G1 GOAL unproven .*needs test: test_x')" 1 "stdout: report path, then one short line per blocker"
check "$(node "$ENGINE" show --json "$T/r2.review.json" --id G1 --repo . --state-dir "$T/st" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).id)')" G1 "show prints one item in full"

# 3. Fix round: proof ran, passed, auditor accepts -> PASS + tree pass cache.
echo 'd' > f.js && git commit -qam three
echo "{\"verifier\":{\"bash\":$PASSING,\"out\":{\"items\":[{\"id\":\"G1\",\"status\":\"proven\",\"evidence\":\"ran it\",\"test_ref\":\"test_x\"}]}},\"auditor\":{\"out\":{\"audits\":[{\"id\":\"G1\",\"verdict\":\"accept\",\"reason\":\"exercises scenario\"}]}}}" > r3.json
check "$(run r3)" 0 "accepted proof passes"
check "$(calls reviewer r3)" 0 "still no code review on fix round"
FAKE_CLAUDE_SCRIPT=x node "$ENGINE" pass-cached --repo . --head HEAD --state-dir "$T/st"; check "$?" 0 "tree pass cache written"

# 4. New work after a PASS -> code review runs again.
echo 'e' > g.js && git add g.js && git commit -qm four
cp r3.json r4.json   # goals are re-proven on any new work
check "$(run r4)" 0 "new work after pass: goal re-proven, review clean"
check "$(calls reviewer r4)" 1 "code review runs on new work after a PASS"

# 5. Test-evidence parsing: ANSI-coloured summaries, ";"-joined multi-test refs, re-runs.
#    Each case gets fresh state and a fresh commit, so only the verifier's evidence decides.
n=0
proof() { # $1 = verifier bash runs (JSON), $2 = test_ref  -> prints G1's status
  local st="$T/st5-$n"
  node "$ENGINE" goals --repo . --ticket KB-1 --file goals.json --state-dir "$st" 2>/dev/null
  printf '{"verifier":{"bash":%s,"out":{"items":[{"id":"G1","status":"proven","evidence":"ran it","test_ref":"%s"}]}},"auditor":{"out":{"audits":[{"id":"G1","verdict":"accept","reason":"ok"}]}}}' "$1" "$2" > "r5-$n.json"
  FAKE_CLAUDE_SCRIPT="$T/r5-$n.json" node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-1 --ticket KB-1 --require-goals --state-dir "$st" >/dev/null 2>&1
  node "$ENGINE" status --repo . --key agmo/kb-1 --state-dir "$st" | status_of G1
}
next() { n=$((n+1)); echo "p$n" > f.js && git commit -qam "proof $n"; }
A_OK='{"command":"php artisan test --filter=A::t1","output":"Tests: 1 passed"}'
B_OK='{"command":"php artisan test --filter=B::t2","output":"Tests: 1 passed"}'
B_BAD='{"command":"php artisan test --filter=B::t2","output":"Tests: 1 failed, 1 passed"}'
A_FUMBLED='{"command":"php artisan test --filter=A::t1","output":"No tests found"}'
A_ANSI='{"command":"php artisan test --filter=A::t1","output":"Tests:  \u001b[32;1m2 passed\u001b[0m"}'
next; check "$(proof "[$A_ANSI]" 'A::t1')" proven "ANSI-coloured pass summary counts as passed"
next; check "$(proof "[$A_OK,$B_OK]" 'A::t1 ; B::t2')" proven "multi-test ref: all run and passed"
next; check "$(proof "[$A_OK]" 'A::t1 ; B::t2')" unproven "multi-test ref: one never run"
next; check "$(proof "[$A_OK,$B_BAD]" 'A::t1 ; B::t2')" unproven "multi-test ref: one failed"
next; check "$(proof "[$A_FUMBLED,$A_OK]" 'A::t1')" proven "fumbled run then passing re-run counts"
next; check "$(proof "[$A_OK]" 'A::t1')" proven "single test ref unchanged"
F_OK='{"command":"flutter test test/cart_test.dart --plain-name \"adds item\"","output":"00:04 +3 ~1: All tests passed!"}'
F_BAD='{"command":"flutter test test/cart_test.dart --plain-name \"adds item\"","output":"00:03 +2 -1: Some tests failed."}'
F_NONE='{"command":"flutter test test/cart_test.dart --plain-name \"adds item\"","output":"No tests ran."}'
next; check "$(proof "[$F_OK]" 'test/cart_test.dart::adds item')" proven "Flutter: All tests passed! counts as passed"
next; check "$(proof "[$F_BAD]" 'test/cart_test.dart::adds item')" unproven "Flutter: Some tests failed. does not"
next; check "$(proof "[$F_NONE]" 'test/cart_test.dart::adds item')" unproven "Flutter: No tests ran. does not"

# 6. Harness-run tests (--test-filter): targeted run, base check, audit reuse, stop at first failure.
H="$T/h6"; mkdir -p "$H" && cd "$H" && git init -q -b main && git config user.email t@t && git config user.name t
echo 'module.exports = 1;' > lib.js && git add . && git commit -qm base && git checkout -qb agmo/kb-6
echo 'module.exports = 2;' > lib.js && mkdir tests
printf "const test=require('node:test');const assert=require('node:assert');\ntest('test_y',()=>assert.equal(require('../lib'),2));\ntest('test_z',()=>assert.ok(true));\n" > tests/y.test.js
git add . && git commit -qm change
echo '{"goals":[{"id":"G1","claim":"lib is 2","proof":{"type":"test","detail":"test_y"}}]}' > "$T/g6.json"
node "$ENGINE" goals --repo . --ticket KB-6 --file "$T/g6.json" --state-dir "$T/st6" 2>/dev/null
h6() { FAKE_CLAUDE_SCRIPT="$T/$1.json" CONVEYOR_REVIEW_TEST_CMD="node --test" CONVEYOR_REVIEW_TEST_FILTER="--test-name-pattern={name}" \
  node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-6 --ticket KB-6 --require-goals --state-dir "$T/st6" --json "$T/$1.review.json" >/dev/null 2>"$T/$1.err"; echo $?; }
g6() { node "$ENGINE" status --repo . --key agmo/kb-6 --state-dir "$T/st6" | status_of G1; }
Y_OK='[{"command":"node --test --test-name-pattern=test_y tests/","output":"# pass 1\n# fail 0"}]'
echo "{\"verifier\":{\"bash\":$Y_OK,\"out\":{\"items\":[{\"id\":\"G1\",\"status\":\"proven\",\"evidence\":\"ran\",\"test_ref\":\"test_y\"}]}},\"auditor\":{\"out\":{\"audits\":[{\"id\":\"G1\",\"verdict\":\"accept\",\"reason\":\"ok\"}]}}}" > "$T/h1.json"
check "$(h6 h1)" 0 "first round: verifier maps the test, base check red, audit accepts"
check "$(node -e 'const r=require(process.argv[1]);console.log(r.items.find(i=>i.id==="G1").base_check.status)' "$T/h1.review.json")" red "base check: test fails with the source change undone"
check "$(git status --porcelain | wc -l | tr -d ' ')" 0 "base check leaves the tree as it was"
echo '// touch' >> lib.js && git commit -qam touch
echo '{}' > "$T/h2.json"
check "$(h6 h2)" 0 "named test re-run by the harness"
check "$(grep -cE 'verifier|auditor' "$T/h2.json.calls" 2>/dev/null; true)" 0 "no verifier, audit reused (claim and test unchanged)"
echo 'module.exports = 3;' > lib.js && git commit -qam break
echo '{}' > "$T/h3.json"
check "$(h6 h3)" 1 "targeted test red blocks"
check "$(g6)" regressed "a red named test regresses the goal"
check "$(cat "$T/h3.json.calls" 2>/dev/null | wc -l | tr -d ' ')" 0 "red round: no agent at all"
# A proof that also passes on base is rejected without an auditor.
cd "$T" && rm -rf h7 && mkdir h7 && cd h7 && git init -q -b main && git config user.email t@t && git config user.name t
echo 'module.exports = 1;' > lib.js && git add . && git commit -qm base && git checkout -qb agmo/kb-7
echo 'module.exports = 2;' > lib.js && mkdir tests && cp "$H/tests/y.test.js" tests/ && git add . && git commit -qm change
node "$ENGINE" goals --repo . --ticket KB-6 --file "$T/g6.json" --state-dir "$T/st7" 2>/dev/null
Z_OK='[{"command":"node --test --test-name-pattern=test_z tests/","output":"# pass 1\n# fail 0"}]'
echo "{\"verifier\":{\"bash\":$Z_OK,\"out\":{\"items\":[{\"id\":\"G1\",\"status\":\"proven\",\"evidence\":\"ran\",\"test_ref\":\"test_z\"}]}}}" > "$T/h7.json"
FAKE_CLAUDE_SCRIPT="$T/h7.json" CONVEYOR_REVIEW_TEST_CMD="node --test" CONVEYOR_REVIEW_TEST_FILTER="--test-name-pattern={name}" \
  node "$ENGINE" run --repo . --base main --head HEAD --key agmo/kb-7 --ticket KB-6 --require-goals --state-dir "$T/st7" >/dev/null 2>&1
check "$(node "$ENGINE" status --repo . --key agmo/kb-7 --state-dir "$T/st7" | status_of G1)" unproven "a test that passes on base proves nothing"
check "$(calls auditor "$T/h7")" 0 "rejected by the base check, not the auditor"

exit $fail
