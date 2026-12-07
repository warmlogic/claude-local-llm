#!/usr/bin/env bash
# Quality pass: one blind judge call per answer (every rep of a main file, rep 1 of a small file, both configurations;
# an answer is named by answer_id in lib.sh: f01-on for rep 1, f01-on-2 for rep 2).
#   judge.sh <run-dir>              mechanical checks for every answer, then a judge call for each answer that
#                                   ran ok, passed them, and has no stored verdict yet
#   judge.sh <run-dir> --mech-only  mechanical checks only; never starts a session
# Writes <run-dir>/judge/<answer id>.mech.json and, per judged answer, .prompt, .out.json and .verdict.json; a verdict
# records the hash of the answer it graded and is reused only while that answer stands.
# The judge sees the full file (the run's hash-verified copy in files/<id>), the task, the usable definition and the
# answer, but never the configuration: the skill's attribution note (a line like "_Summarized by the local model._")
# is dropped from the answer first. A verdict needs array reference, invented and missed, and a boolean usable.
# Env: MEASURE_JUDGE_MODEL (opus), MEASURE_JUDGE_JOBS (4 in parallel), MEASURE_CLAUDE (claude; tests use a fake).
set -uo pipefail

MDIR="$(cd "$(dirname "$0")" && pwd -P)"
RUN_DIR="${1:?usage: judge.sh <run-dir> [--mech-only]}"
RUN_DIR="$(cd "$RUN_DIR" && pwd -P)" || { echo "judge.sh: no run dir $1" >&2; exit 2; }  # absolute: each call runs from a temp cwd
JUDGE_MODEL="${MEASURE_JUDGE_MODEL:-opus}"
JOBS="${MEASURE_JUDGE_JOBS:-4}"
CLAUDE="${MEASURE_CLAUDE:-claude}"
JUDGE_TIMEOUT_SEC=300
# The skill's attribution note ("_Summarized by the local model._", "(Extracted by the local LLM (qwen).)"): a whole
# line that is the attribution and nothing else. A line making any other claim about the local model stays.
ATTRIBUTION_NOTE='^[\s_*(>-]*(summari[sz]ed|classified|extracted|produced|generated|drafted|written|answered|done)\s+(by|with|using)\s+(the\s+)?local\s+(model|llm)(\s*\([^)]{0,60}\))?[\s.!_*)]*$'
# shellcheck source=lib.sh
. "$MDIR/lib.sh"
[ -n "$TIMEOUT" ] || { echo "judge: timeout (or gtimeout) is required" >&2; exit 1; }
die() { echo "judge: $*" >&2; exit 1; }
[ -d "$RUN_DIR/facts" ] && [ -f "$RUN_DIR/corpus.tsv" ] || die "$RUN_DIR has no facts/ or corpus.tsv"
mkdir -p "$RUN_DIR/judge" || die "mkdir judge"

manifest() { manifest_field "$RUN_DIR/corpus.tsv" "$1" "$2"; }

# judge_one <aid>: build the prompt, call the judge, keep its structured output
judge_one() {
  local aid="$1" id="${1%%-*}" facts path task out work rc prompt usable ref
  facts=$(answer_facts "$RUN_DIR" "$aid"); path=$(manifest "$id" 8); task=$(manifest "$id" 4)
  prompt=$(task_field "$task" prompt "$path") && usable=$(task_field "$task" usable) && ref=$(task_field "$task" reference) \
    || { echo "  judge $aid: tasks.json lacks the prompt, usable or reference for task '$task'" >&2; return 1; }
  jq -rn --rawfile file "$RUN_DIR/files/$id" --arg prompt "$prompt" --arg usable "$usable" --arg ref "$ref" \
    --slurpfile f "$facts" --arg note "$ATTRIBUTION_NOTE" '
    ($f[0].answer // "" | split("\n") | map(select(test($note; "i") | not)) | join("\n")) as $answer
    | "You are grading one answer that an assistant gave to a task about a file. The full file comes first.\n\n"
      + "<file>\n" + $file + "\n</file>\n\n<task>\n" + $prompt + "\n</task>\n\n"
      + "Usable means: " + $usable + "\n\n"
      + "Step 1: write `reference` from the file alone, before you read the answer: " + $ref + ".\n"
      + "Step 2: read the answer. List in `invented` every claim it makes that the file does not support, and in "
      + "`missed` every reference point it lacks (paraphrase is fine). Set `usable` to true only when both lists are "
      + "empty. Keep `reason` under 300 characters.\n\n<answer>\n" + $answer + "\n</answer>\n"' \
    > "$RUN_DIR/judge/$aid.prompt" || { echo "  judge $aid: could not build the prompt" >&2; return 1; }
  out="$RUN_DIR/judge/$aid.out.json"
  work=$(work_dir) || { echo "  judge $aid: no temp dir outside \$HOME for the cwd" >&2; return 1; }
  (cd "$work" && ENABLE_CLAUDEAI_MCP_SERVERS=false "$TIMEOUT" "$JUDGE_TIMEOUT_SEC" "$CLAUDE" -p --model "$JUDGE_MODEL" \
    --tools "" --setting-sources project --no-session-persistence --output-format json \
    --json-schema "$(cat "$MDIR/judge-schema.json")" < "$RUN_DIR/judge/$aid.prompt" > "$out" 2> "$out.err")
  rc=$?
  rmdir "$work" 2>/dev/null
  if [ "$rc" -eq 0 ] && jq -e '.structured_output | type == "object" and (.reference | type) == "array" and (.invented | type) == "array"
            and (.missed | type) == "array" and (.usable | type) == "boolean"' "$out" >/dev/null 2>&1; then
    jq --arg sha "$(answer_sha "$facts")" '.structured_output + {judge_models: (.modelUsage // {} | keys), answer_sha: $sha}' \
      "$out" > "$RUN_DIR/judge/$aid.verdict.json.new" && mv "$RUN_DIR/judge/$aid.verdict.json.new" "$RUN_DIR/judge/$aid.verdict.json" \
      || { echo "  judge $aid: could not write the verdict" >&2; return 1; }
    echo "  judge $aid: usable=$(jq -r .usable "$RUN_DIR/judge/$aid.verdict.json")"
  else
    echo "  judge $aid: no valid verdict (claude rc=$rc$([ "$rc" -eq 124 ] && echo ", timed out"); see $out.err): $(head -n 1 "$out.err" 2>/dev/null | cut -c1-200)" >&2
    return 1
  fi
}

if [ "${2:-}" = --one ]; then judge_one "$3"; exit $?; fi

labels=$(jq -c .labels "$MDIR/tasks.json")
todo=()
for f in "$RUN_DIR"/facts/f*.json; do
  [ -e "$f" ] || continue
  run=$(basename "$f" .json); id="${run%%-*}"; aid=$(answer_id "$run")
  path=$(manifest "$id" 8); task=$(manifest "$id" 4)
  [ -n "$path" ] || die "$id is not in the run's manifest"
  [ "$run" = "$aid-1" ] || [ "$(manifest "$id" 2)" = main ] || continue   # a small file is judged on rep 1 only
  # Grade only the measured text: run.sh's hash-verified copy in files/<id>, never the live file, which may have
  # changed or vanished since. An answer with no matching copy is marked ok:null (incomplete) and never graded.
  if [ "$(sha256_of "$RUN_DIR/files/$id")" != "$(manifest "$id" 7)" ]; then
    echo '{"ok":null,"reason":"no graded copy","extra_text":false}' > "$RUN_DIR/judge/$aid.mech.json"   # incomplete, not "no"
    continue
  fi
  jq '.answer // ""' "$f" | jq -c -L "$MDIR" --arg task "$task" --rawfile file "$RUN_DIR/files/$id" --argjson labels "$labels" \
    -f "$MDIR/mechanical.jq" > "$RUN_DIR/judge/$aid.mech.json" || die "mechanical check failed to run for $aid"
  [ "${2:-}" = --mech-only ] && continue
  [ "$(jq -r .status "$f")" = ok ] || continue
  jq -e .ok "$RUN_DIR/judge/$aid.mech.json" >/dev/null || continue
  # a stored verdict is reused only for the answer it graded (a redone run has a new answer)
  [ "$(jq -r '.answer_sha // empty' "$RUN_DIR/judge/$aid.verdict.json" 2>/dev/null)" = "$(answer_sha "$f")" ] || todo+=("$aid")
done
[ "${2:-}" = --mech-only ] && exit 0
[ "${#todo[@]}" -gt 0 ] || { echo "  judge: nothing to judge"; exit 0; }
echo "  judge: ${#todo[@]} answers, $JOBS at a time, model $JUDGE_MODEL"
printf '%s\n' "${todo[@]}" | xargs -P "$JOBS" -I{} bash "$0" "$RUN_DIR" --one {} \
  || die "some answers got no verdict; rerun bash measure/judge.sh $RUN_DIR (stored verdicts are kept), then bash measure/run.sh --report $RUN_DIR"
