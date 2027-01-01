"""Harbor adapter: run UAS on Terminal-Bench (https://www.tbench.ai).

Each task container gets the prebuilt UAS bundle (see build-bundle.sh), a config with only
the provider of the chosen model, and `uas run "<task>" --yes`. `--yes` works only inside a container.

    sh scripts/terminal-bench/run.sh        # all tasks; add `-l 1` for one task

Env: UAS_BUNDLE (default dist/terminal-bench/uas-linux-x64.tgz), UAS_MAX_ITERATIONS (default 500).
"""

import json
import os
import re
import shlex
from pathlib import Path

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

REPO = Path(__file__).resolve().parents[2]
BUNDLE = Path(os.environ.get("UAS_BUNDLE", REPO / "dist" / "terminal-bench" / "uas-linux-x64.tgz"))
# Model prefix -> provider settings: `-m nim/<model id>` (free) or `-m openrouter/<model id>` (paid).
PROVIDERS = {
    "nim": {"baseUrl": "https://integrate.api.nvidia.com/v1", "apiKeyEnv": "UAS_NIM_API_KEY"},
    "openrouter": {"baseUrl": "https://openrouter.ai/api/v1", "apiKeyEnv": "OPENROUTER_API_KEY"},
}
USAGE = re.compile(r"in \d+ iteration\(s\), (\d+)→(\d+) tokens")

# Terminal-Bench 4.1 gives every task 8 hours. run.sh raises Harbor's own limit, so that waiting
# for a rate-limited key does not use that time; this script then keeps the 8 hours itself.
WORK_SEC = 28800
MAX_WAIT_SEC = 86400

RUN_LOOP = r"""
log=/logs/agent/uas.txt; out=/tmp/uas-run.txt
had=0; [ -e .uas ] && had=1
used=0; waited=0; limited=0; other=0; code=0
go() {
  t0=$(date +%s)
  uas run "$@" --max-iterations "$STEPS" --yes > "$out" 2>&1 < /dev/null
  cat "$out" >> "$log"
  took=$(( $(date +%s) - t0 )); used=$((used + took))
}
go "$TASK"
while grep -q '^error: Provider error' "$out"; do
  # The money of a paid key is gone: waiting does not help, and it is not a fail of UAS.
  if grep -qiE '^error: Provider error.*(HTTP 402|key limit|credits)' "$out"; then code=76; break; fi
  sid=$(sed -n 's/^session: //p' "$out" | tail -1)
  [ -n "$sid" ] && [ "$used" -lt "$WORK_SEC" ] || break
  if grep -q '^error: Provider error.*429' "$out"; then
    # The free key refuses for hours at a time. Wait; never end the task as a fail because of it.
    [ "$took" -gt 60 ] && limited=0
    limited=$((limited + 1)); nap=$((limited * 60)); [ "$nap" -gt 600 ] && nap=600
    if [ "$waited" -ge "$MAX_WAIT_SEC" ]; then code=75; break; fi
    waited=$((waited + nap))
  else
    [ "$took" -gt 60 ] && other=0
    other=$((other + 1)); [ "$other" -gt 5 ] && break
    nap=$((other * 30))
  fi
  echo "--- provider error: wait ${nap}s, worked ${used}s, waited ${waited}s" >> "$log"
  sleep "$nap"
  go 'Continue the task from where you stopped.' --session "$sid"
done
[ "$had" = 0 ] && [ -d .uas ] && mv .uas /logs/agent/uas-data
grep -h 'iteration(s),' "$log"; tail -3 "$log"
exit $code
"""


def run_command(instruction: str, steps: int) -> str:
    """The shell command for one task. Exit 75 = the key stayed blocked, 76 = no money left: errors, not a score of 0."""
    head = f"TASK={shlex.quote(instruction)}; STEPS={steps}; WORK_SEC={WORK_SEC}; MAX_WAIT_SEC={MAX_WAIT_SEC}"
    return head + RUN_LOOP


class UasAgent(BaseInstalledAgent):
    @staticmethod
    def name() -> str:
        return "uas"

    def get_version_command(self) -> str | None:
        return "uas --version"

    def _model(self) -> tuple[str, str]:
        provider, _, model = (self.model_name or "").partition("/")
        if provider not in PROVIDERS or not model:
            raise ValueError(f"Pass a model: -m <{'|'.join(PROVIDERS)}>/<model id>")
        return provider, model

    async def install(self, environment: BaseEnvironment) -> None:
        await environment.upload_file(BUNDLE, "/tmp/uas.tgz")
        await self.exec_as_root(
            environment,
            command=(
                "set -e; mkdir -p /opt/uas && tar -xzf /tmp/uas.tgz -C /opt/uas && rm /tmp/uas.tgz; "
                "printf '#!/bin/sh\\nexec /opt/uas/bin/node /opt/uas/dist/src/control/cli/main.js \"$@\"\\n' "
                "> /usr/local/bin/uas && chmod 755 /usr/local/bin/uas"
            ),
        )

    async def configure(self, environment: BaseEnvironment) -> None:
        provider, model = self._model()
        config = {
            "defaultModel": model,
            # Docker with 8 GB looks like a weak computer: UAS would then cut its context to 8192 tokens.
            "lowEnd": "off",
            # GLM can think for 10+ minutes on one answer. UAS then stops waiting, and the paid answer is lost.
            # Of 1562 answers in a run, 8 were longer than this.
            "maxAnswerTokens": 32000,
            "routes": [{"match": model, "provider": provider}],
            "providers": {provider: {**PROVIDERS[provider], "models": [model], "enabled": True}},
        }
        await self.exec_as_agent(
            environment,
            command=f"mkdir -p ~/.uas && printf '%s' {shlex.quote(json.dumps(config))} > ~/.uas/config.json",
        )

    def populate_context_post_run(self, context: AgentContext) -> None:
        pass

    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        steps = int(os.environ.get("UAS_MAX_ITERATIONS", "500"))
        key = PROVIDERS[self._model()[0]]["apiKeyEnv"]
        result = await self.exec_as_agent(
            environment,
            command=run_command(instruction, steps),
            env={key: os.environ[key]},
        )
        usage = USAGE.findall(getattr(result, "stdout", "") or "")
        if usage:
            context.n_input_tokens = sum(int(i) for i, _ in usage)
            context.n_output_tokens = sum(int(o) for _, o in usage)
