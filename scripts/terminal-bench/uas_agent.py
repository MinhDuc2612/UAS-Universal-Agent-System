"""Harbor adapter: run UAS on Terminal-Bench (https://www.tbench.ai).

Each task container gets the prebuilt UAS bundle (see build-bundle.sh), a config with only
the NVIDIA NIM provider, and `uas run "<task>" --yes`. `--yes` works only inside a container.

    sh scripts/terminal-bench/run.sh        # all tasks; add `-l 1` for one task

Env: UAS_BUNDLE (default dist/terminal-bench/uas-linux-x64.tgz), UAS_MAX_ITERATIONS (default 100).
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
NIM_URL = "https://integrate.api.nvidia.com/v1"
USAGE = re.compile(r"in \d+ iteration\(s\), (\d+)→(\d+) tokens")


class UasAgent(BaseInstalledAgent):
    @staticmethod
    def name() -> str:
        return "uas"

    def get_version_command(self) -> str | None:
        return "uas --version"

    def _model(self) -> str:
        if not self.model_name:
            raise ValueError("Pass a model: -m nim/<model id>")
        return self.model_name.removeprefix("nim/")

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
        model = self._model()
        config = {
            "defaultModel": model,
            "routes": [{"match": model, "provider": "nim"}],
            "providers": {
                "nim": {"baseUrl": NIM_URL, "models": [model], "apiKeyEnv": "UAS_NIM_API_KEY", "enabled": True}
            },
        }
        await self.exec_as_agent(
            environment,
            command=f"mkdir -p ~/.uas && printf '%s' {shlex.quote(json.dumps(config))} > ~/.uas/config.json",
        )

    def populate_context_post_run(self, context: AgentContext) -> None:
        pass

    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        steps = int(os.environ.get("UAS_MAX_ITERATIONS", "100"))
        flags = f"--max-iterations {steps} --yes > /tmp/uas-run.txt 2>&1; cat /tmp/uas-run.txt >> $log"
        # A free endpoint can time out (HTTP 504) after UAS's own retry. Then resume the same
        # session after a pause, up to 5 times. A failed run still ends normally, so the verifier
        # grades what UAS left. UAS keeps its data in ./.uas; move a new one to the logs.
        result = await self.exec_as_agent(
            environment,
            command=(
                "log=/logs/agent/uas.txt; had=0; [ -e .uas ] && had=1; "
                f"uas run {shlex.quote(instruction)} {flags}; "
                "for i in 1 2 3 4 5; do "
                "grep -q '^error: Provider error' /tmp/uas-run.txt || break; "
                "sid=$(sed -n 's/^session: //p' /tmp/uas-run.txt | tail -1); [ -n \"$sid\" ] || break; "
                "echo \"--- provider error: resume $i\" >> $log; sleep $((i * 30)); "
                f"uas run 'Continue the task from where you stopped.' --session \"$sid\" {flags}; "
                "done; "
                "[ $had = 0 ] && [ -d .uas ] && mv .uas /logs/agent/uas-data; "
                "grep -h 'iteration(s),' $log; tail -3 $log"
            ),
            env={"UAS_NIM_API_KEY": os.environ["UAS_NIM_API_KEY"]},
        )
        usage = USAGE.findall(getattr(result, "stdout", "") or "")
        if usage:
            context.n_input_tokens = sum(int(i) for i, _ in usage)
            context.n_output_tokens = sum(int(o) for _, o in usage)
