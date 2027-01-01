"""Check the wait-and-continue loop with a fake `uas`: python3 scripts/terminal-bench/test_run_loop.py"""

import ast
import os
import subprocess
import tempfile
from pathlib import Path

# Read RUN_LOOP without importing harbor.
tree = ast.parse((Path(__file__).parent / "uas_agent.py").read_text())
LOOP = next(n.value.value for n in tree.body if isinstance(n, ast.Assign) and n.targets[0].id == "RUN_LOOP")

FAKE = """#!/bin/sh
n=$(cat "$D/n" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$D/n"; echo "$*" >> "$D/calls"
echo "session: s1"
[ $n -le $FAILS ] && echo "error: Provider error: ModelRouter: all providers failed: HTTP $CODE"
exit 0
"""


def case(fails: int, code: int, max_wait: int = 86400) -> tuple[int, list[str]]:
    with tempfile.TemporaryDirectory() as d:
        for name, text in {"uas": FAKE, "sleep": "#!/bin/sh\n"}.items():
            Path(d, name).write_text(text)
            Path(d, name).chmod(0o755)
        loop = LOOP.replace("/logs/agent", d).replace("/tmp/uas-run.txt", f"{d}/out")
        env = {"PATH": f"{d}:{os.environ['PATH']}", "D": d, "FAILS": str(fails), "CODE": str(code)}
        head = f"TASK='do it'; STEPS=9; WORK_SEC=28800; MAX_WAIT_SEC={max_wait}"
        done = subprocess.run(["sh", "-c", head + loop], cwd=d, env=env, capture_output=True, text=True, timeout=60)
        return done.returncode, Path(d, "calls").read_text().splitlines()


code, calls = case(0, 429)
assert (code, len(calls)) == (0, 1) and calls[0].startswith("run do it"), calls
code, calls = case(20, 429)  # a long block: keep waiting, then finish in the same session
assert (code, len(calls)) == (0, 21) and "--session s1" in calls[-1], (code, calls)
code, calls = case(10**6, 429, max_wait=600)  # never opens: an error, not a normal end
assert code == 75, code
code, calls = case(10**6, 504)  # other provider errors: 5 tries, then the verifier grades
assert (code, len(calls)) == (0, 6), (code, calls)
code, calls = case(10**6, 402)  # no money left: an error at once
assert (code, len(calls)) == (76, 1), (code, calls)
print("ok")
