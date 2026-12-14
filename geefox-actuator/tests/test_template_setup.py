import pytest

from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.engine.output_sinks import OutputEmitContext, _resolve_target_runtime_config
from geefox_actuator.models.ir import GFlowWorkflow


def template_workflow(node_type, config, bindings, *, disabled=False):
    return GFlowWorkflow.model_validate({
        "id": "imported", "version": "1.0", "name": "Local copy", "templateSetup": True,
        "nodes": [{"id": "step", "slug": "step", "label": "Target step", "type": node_type,
                   "config": config, "templateSetup": bindings, "disabled": disabled}],
        "edges": [],
    })


def check(workflow):
    runner = ActuatorRunner()
    runner._check_nodes_availability(runner._compile(workflow))


def test_import_preserves_setup_and_demands_an_explicit_local_profile():
    wf = template_workflow("ai.llm", {"prompt": "Summarize this article"},
                           [{"kind": "profile", "key": "profileId"}])
    restored = GFlowWorkflow.model_validate(wf.model_dump(mode="json"))
    with pytest.raises(ValueError, match="Target step"):
        check(restored)
    restored.nodes[0].config["profileId"] = "local-model"
    check(restored)


@pytest.mark.parametrize("config,needs_setup", [
    ({"outputTargets": ["webhook"]}, True),
    ({"outputTargets": ["webhook"], "webhookUrl": {"$kind": "literal", "value": ""}}, True),
    ({"outputTargets": ["webhook"], "webhookUrl": "https://example.org/test"}, False),
    ({"outputTargets": ["webhook"], "webhookTargetId": "chosen-by-recipient"}, False),
    ({"outputTargets": ["local_db"]}, False),
])
def test_webhook_can_be_rebound_or_removed(config, needs_setup):
    wf = template_workflow("output.emit", config, [
        {"kind": "target", "key": "webhookTargetId"}, {"kind": "value", "key": "webhookUrl"},
    ])
    if needs_setup:
        with pytest.raises(ValueError, match="Webhook"):
            check(wf)
    else:
        check(wf)


def test_disabled_nodes_and_inactive_connection_modes_do_not_require_setup():
    check(template_workflow("ai.llm", {}, [{"kind": "profile", "key": "profileId"}], disabled=True))
    check(template_workflow("net.proxy", {"action": "direct"}, [{"kind": "profile", "key": "proxyProfileId"}]))


def test_unknown_template_node_is_editable_but_prevents_execution():
    wf = template_workflow("uninstalled.step", {}, [])
    assert wf.nodes[0].id == "step"
    with pytest.raises(ValueError, match="本机缺少节点"):
        check(wf)


def test_template_inline_webhook_does_not_inherit_credentials_from_a_default_connector():
    def resolve_target(_id, _kind):
        pytest.fail("An inline template destination must not load a default connector")

    url = "https://example.org/incoming"
    profile, options = _resolve_target_runtime_config(
        "webhook", {"webhookUrl": url}, OutputEmitContext(resolve_target=resolve_target),
        lambda value: value, inline_webhook_url=url, allow_default_target=False,
    )
    assert profile is None and options == {"url": url}
