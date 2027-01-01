#!/bin/sh
# Run UAS on Terminal-Bench 4.1 (66 tasks). Extra arguments go to `harbor run`,
# e.g. `-l 1` for one task or `-k 5` for 5 samples per task. Results: dist/terminal-bench/jobs/.
# UAS_MODEL (default nim/thinkingmachines/inkling-2-mini), UAS_CONCURRENT (default 1: a free key blocks parallel calls).
# The free key can refuse calls for hours. The agent then waits, so Harbor's time limit is 4x here;
# uas_agent.py still stops a task after the official 8 hours of work.
# Continue a stopped run: `uvx harbor job resume -p <job folder>` with the same env as below.
# UAS_SKIP_MAC=1 leaves out the 10 tasks that cannot get a score on a Mac: they need an NVIDIA GPU, more
# than 10 CPUs, MCP servers or skills from the test, or a checker that needs a real x86 Linux (pidfd).
set -eu
cd "$(dirname "$0")/../.."
[ -f dist/terminal-bench/uas-linux-x64.tgz ] || sh scripts/terminal-bench/build-bundle.sh
model=${UAS_MODEL:-nim/thinkingmachines/inkling-2-mini}
case $model in openrouter/*) name=OPENROUTER_API_KEY ;; *) name=UAS_NIM_API_KEY ;; esac
eval "key=\${$name:-}"
[ -n "$key" ] || key=$(sed -n "s/^$name=//p" "$HOME/.uas/.env")
[ -n "$key" ] || { echo "Set $name in ~/.uas/.env" >&2; exit 1; }
export "$name=$key"
if [ -n "${UAS_SKIP_MAC:-}" ]; then
  for t in fp8-rmsnorm-gemm jax-speedrun-gpu math-eval-grader live-database-cutover medical-claims-processing \
    cumulative-layout-shift vf2-speedup-networkx vba-userform-port wal-recovery-ordering nextjs-performance; do
    set -- "$@" -x "terminal-bench/$t"
  done
fi
python3 scripts/terminal-bench/prune_images.py &
pruner=$!
trap 'kill $pruner' EXIT
PYTHONPATH="$PWD/scripts/terminal-bench" uvx harbor run -d terminal-bench/terminal-bench@4.1.0 \
  -a uas_agent:UasAgent -m "$model" \
  -n "${UAS_CONCURRENT:-1}" -r 3 --agent-timeout-multiplier 4 -o dist/terminal-bench/jobs "$@"
