"""Delete Terminal-Bench task images that no container has used for 10 minutes.

All 66 tasks pull about 190 GB of images; Harbor keeps pulled images, so a full run would fill the disk.
`docker rmi` without -f fails on an image a container still uses, so a running task is never touched.
"""

import subprocess
import time

REPO = "harborframework/terminal-bench"
IDLE_SEC = 600


def lines(*cmd: str) -> list[str]:
    return subprocess.run(cmd, capture_output=True, text=True).stdout.split()


first_unused: dict[str, float] = {}
while True:
    containers = lines("docker", "ps", "-aq")
    used = set(lines("docker", "inspect", "--format", "{{.Image}}", *containers)) if containers else set()
    images = [
        ident
        for row in subprocess.run(
            ["docker", "images", "--no-trunc", "--format", "{{.Repository}} {{.ID}}"], capture_output=True, text=True
        ).stdout.splitlines()
        for repo, ident in [row.split(" ", 1)]
        if repo == REPO
    ]
    now = time.time()
    for ident in set(images):
        if ident in used:
            first_unused.pop(ident, None)
        elif now - first_unused.setdefault(ident, now) > IDLE_SEC:
            subprocess.run(["docker", "rmi", ident], capture_output=True)
            first_unused.pop(ident, None)
    time.sleep(60)
