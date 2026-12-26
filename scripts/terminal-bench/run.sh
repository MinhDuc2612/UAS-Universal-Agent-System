#!/bin/sh
# Run UAS on Terminal-Bench 4.1 (66 tasks). Extra arguments go to `harbor run`,
# e.g. `-l 1` for one task or `-k 5` for 5 samples per task. Results: dist/terminal-bench/jobs/.
# UAS_MODEL (needed: nim/<model id>, a model of NVIDIA), UAS_CONCURRENT (default 2: 4 GB per task).
set -eu
cd "$(dirname "$0")/../.."
[ -f dist/terminal-bench/uas-linux-x64.tgz ] || sh scripts/terminal-bench/build-bundle.sh
UAS_NIM_API_KEY=$(sed -n 's/^UAS_NIM_API_KEY=//p' "$HOME/.uas/.env")
: "${UAS_NIM_API_KEY:?Set UAS_NIM_API_KEY in ~/.uas/.env}"
export UAS_NIM_API_KEY
python3 scripts/terminal-bench/prune_images.py &
pruner=$!
trap 'kill $pruner' EXIT
PYTHONPATH="$PWD/scripts/terminal-bench" uvx harbor run -d terminal-bench/terminal-bench@4.1.0 \
  -a uas_agent:UasAgent -m "${UAS_MODEL:?Set UAS_MODEL=nim/<model id>}" \
  -n "${UAS_CONCURRENT:-2}" -r 1 -o dist/terminal-bench/jobs "$@"
