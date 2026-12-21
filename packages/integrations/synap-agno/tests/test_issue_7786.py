"""Regression test for agno-agi/agno#7786 (``asyncio.Event ... bound to a different event loop``).

The scenario itself lives in ``_issue_7786_scenario.py`` and runs offline against
local fakes of Synap and of an OpenAI model, through the real SDK HTTP transport.

Each case runs in a fresh interpreter on purpose: once any test in the session has
applied ``nest_asyncio`` (several do), ``asyncio.run`` reuses one patched loop for
the whole process, which hides exactly the cross-loop bug this test exists to catch.

Against the code before f7c04d2f1 (SDK 0.5.8, integrations-common with per-call
loops) both cases fail with the maintainer's error; see
``integrations/upstream/agno/evidence/``.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys

import pytest

pytest.importorskip("openai")

HERE = os.path.dirname(os.path.abspath(__file__))
SCENARIO = os.path.join(HERE, "_issue_7786_scenario.py")


def _run(mode: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join([
        os.path.join(HERE, ".."),
        os.path.join(HERE, "../../synap-integrations-common"),
        os.path.join(HERE, "../../../synap/sdk/python"),
        env.get("PYTHONPATH", ""),
    ])
    env.pop("SYNAP_API_KEY", None)
    env.pop("SYNAP_BASE_URL", None)
    return subprocess.run(
        [sys.executable, SCENARIO, mode], env=env, capture_output=True, text=True, timeout=120,
    )


@pytest.mark.parametrize(
    "mode",
    [
        # Sync agent.run twice, then arun, with SynapDb (spec 7.2).
        "spec",
        # The cookbook exactly as posted on #7786: async main, aprint_response x3.
        "cookbook",
    ],
)
def test_issue_7786_every_synap_call_succeeds(mode):
    out = _run(mode)
    lines = [ln for ln in out.stdout.splitlines() if ln.startswith("{")]
    assert lines, out.stdout + out.stderr
    result = json.loads(lines[-1])
    assert result["bad_logs"] == [], result["bad_logs"]
    assert result["creates"] == 3, result  # one add_memory per turn reached Synap
    assert result["fetches"] >= 3, result
    assert result["turns_with_fact"] == 3, result  # recall reached the model every turn
    assert out.returncode == 0, out.stdout + out.stderr
