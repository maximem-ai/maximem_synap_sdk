"""verify_webhook_signature against requests signed by the server's own code."""

import importlib.util
import json
import pathlib
import types

import pytest

import maximem_synap
from maximem_synap import InvalidInputError, verify_webhook_signature
from maximem_synap import webhooks

SDK = pathlib.Path(__file__).resolve().parents[2]
CORPUS_PATH = SDK / "CONTRACT" / "conformance" / "webhook_signature.json"

# CONTRACT/ exists only in the monorepo; the public mirror does not ship it.
pytestmark = pytest.mark.skipif(
    not (SDK / "CONTRACT").exists(), reason="CONTRACT/ is not in this checkout"
)
CORPUS = json.loads(CORPUS_PATH.read_text()) if CORPUS_PATH.exists() else {"cases": [], "now": 0}
NOW = CORPUS["now"]


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    state = types.SimpleNamespace(now=float(NOW))
    monkeypatch.setattr(webhooks, "time", types.SimpleNamespace(time=lambda: state.now))
    return state


def _case(name="completed event"):
    case = next(c for c in CORPUS["cases"] if c["name"] == name)
    return case["body"].encode("utf-8"), dict(case["headers"]), case["secrets"]


def test_the_corpus_is_what_the_server_signs_today():
    generator = SDK / "scripts" / "gen_webhook_corpus.py"
    if not (SDK.parent / "cloud" / "application" / "status_webhooks").exists():
        pytest.skip("server code is not in this checkout")
    spec = importlib.util.spec_from_file_location("gen_webhook_corpus", generator)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.build() == CORPUS


@pytest.mark.parametrize("case", CORPUS["cases"], ids=lambda c: c["name"])
def test_every_server_signed_request_verifies(case):
    body = case["body"].encode("utf-8")
    for secret in case["secrets"]:
        assert verify_webhook_signature(body=body, headers=case["headers"], secret=secret) is True


def test_a_rotation_carries_two_signatures_and_either_secret_matches():
    body, headers, secrets = _case("during a rotation, both secrets sign")
    assert len(secrets) == 2 and headers["X-Synap-Signature"].count("v1=") == 2
    for secret in secrets:
        assert verify_webhook_signature(body=body, headers=headers, secret=secret)


def test_the_old_secret_stops_matching_once_the_server_stops_signing_with_it():
    body, headers, _ = _case("after a rotation, the new secret alone")
    old = _case("completed event")[2][0]
    assert not verify_webhook_signature(body=body, headers=headers, secret=old)


def test_header_names_are_matched_ignoring_case():
    body, headers, (secret,) = _case()
    for change in (str.lower, str.upper):
        renamed = {change(k): v for k, v in headers.items()}
        assert verify_webhook_signature(body=body, headers=renamed, secret=secret)


def test_the_values_can_be_passed_instead_of_headers():
    body, headers, (secret,) = _case()
    assert verify_webhook_signature(
        body=body, secret=secret,
        signature=headers["X-Synap-Signature"],
        timestamp=headers["X-Synap-Timestamp"],
    )
    assert verify_webhook_signature(
        body=body, secret=secret,
        signature=headers["X-Synap-Signature"], timestamp=NOW,
    )


def test_bytearray_and_memoryview_bodies_verify():
    body, headers, (secret,) = _case()
    for other in (bytearray(body), memoryview(body)):
        assert verify_webhook_signature(body=other, headers=headers, secret=secret)


@pytest.mark.parametrize("offset,accepted", [
    (300, True), (-300, True), (301, False), (-301, False),
])
def test_the_timestamp_must_be_within_five_minutes(clock, offset, accepted):
    body, headers, (secret,) = _case()
    clock.now = NOW + offset
    assert verify_webhook_signature(body=body, headers=headers, secret=secret) is accepted


def test_the_tolerance_is_adjustable(clock):
    body, headers, (secret,) = _case()
    clock.now = NOW + 400
    assert verify_webhook_signature(body=body, headers=headers, secret=secret, tolerance_seconds=600)
    clock.now = NOW + 11
    assert not verify_webhook_signature(body=body, headers=headers, secret=secret, tolerance_seconds=10)


def test_a_changed_body_secret_or_signature_is_refused():
    body, headers, (secret,) = _case()
    assert not verify_webhook_signature(body=body + b" ", headers=headers, secret=secret)
    assert not verify_webhook_signature(body=body, headers=headers, secret=secret[len("whsec_"):])
    for signature in ("", "v1=", "v1=é", headers["X-Synap-Signature"][3:],
                      headers["X-Synap-Signature"].replace("v1=", "v2=")):
        assert not verify_webhook_signature(
            body=body, secret=secret, signature=signature, timestamp=NOW)


def test_a_missing_or_unreadable_value_is_refused():
    body, headers, (secret,) = _case()
    assert not verify_webhook_signature(body=body, secret=secret)
    assert not verify_webhook_signature(body=body, secret=secret, headers={})
    for name in ("X-Synap-Signature", "X-Synap-Timestamp"):
        partial = {k: v for k, v in headers.items() if k != name}
        assert not verify_webhook_signature(body=body, headers=partial, secret=secret)
    for bad in ("", "soon", f"{NOW}.0", f" {NOW}", "9" * 5000):
        assert not verify_webhook_signature(
            body=body, headers={**headers, "X-Synap-Timestamp": bad}, secret=secret)


@pytest.mark.parametrize("kwargs", [
    {"body": "text"}, {"body": {"type": "webhook.ping"}},
    {"secret": ""}, {"secret": None},
    {"tolerance_seconds": -1}, {"tolerance_seconds": float("nan")},
])
def test_a_caller_mistake_raises(kwargs):
    body, headers, (secret,) = _case()
    call = {"body": body, "headers": headers, "secret": secret, **kwargs}
    with pytest.raises(InvalidInputError):
        verify_webhook_signature(**call)


def test_it_is_exported_from_the_package_root():
    assert "verify_webhook_signature" in maximem_synap.__all__
