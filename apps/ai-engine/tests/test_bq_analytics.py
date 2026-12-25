"""BigQuery traces (DUA_ENABLE_BQ_TRACES, DUA_ENABLE_BQ_TRACE_TEXT): the ADK BigQuery Agent Analytics plugin on the
Dua runners. Offline only: fake plugin module and fake runners, no BigQuery client, no network."""
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dua_engine.agent import agent_adk, bq_analytics

ON = {"DUA_ENABLE_BQ_TRACES": "1", "DUA_BQ_DATASET": "dua_traces", "GOOGLE_CLOUD_PROJECT": "proj-1"}


class FakeModule:
    """Stands in for google.adk.plugins.bigquery_agent_analytics_plugin and records what Dua builds."""
    def __init__(self, fail=None):
        self.built, self.fail = [], fail

        module = self

        class BigQueryLoggerConfig:
            def __init__(self, **kwargs):
                self.kwargs = kwargs

        class BigQueryAgentAnalyticsPlugin:
            def __init__(self, **kwargs):
                if module.fail:
                    raise module.fail
                self.kwargs = kwargs
                module.built.append(self)

        self.BigQueryLoggerConfig = BigQueryLoggerConfig
        self.BigQueryAgentAnalyticsPlugin = BigQueryAgentAnalyticsPlugin


@pytest.fixture(autouse=True)
def fresh():
    bq_analytics.reset_for_tests()
    yield
    bq_analytics.reset_for_tests()


def test_off_by_default_builds_nothing():
    module = FakeModule()
    assert bq_analytics.settings({}) is None
    assert bq_analytics.plugins(env={}, module=module) == []
    assert module.built == []


@pytest.mark.parametrize("missing", ["DUA_BQ_DATASET", "GOOGLE_CLOUD_PROJECT"])
def test_on_without_dataset_or_project_stays_off(missing):
    env = {k: v for k, v in ON.items() if k != missing}
    module = FakeModule()
    assert bq_analytics.plugins(env=env, module=module) == []
    assert module.built == []


def test_text_switch_alone_does_nothing():
    env = {"DUA_ENABLE_BQ_TRACE_TEXT": "1", "DUA_BQ_DATASET": "dua_traces", "GOOGLE_CLOUD_PROJECT": "proj-1"}
    assert bq_analytics.settings(env) is None


def test_on_without_text_keeps_metadata_only_and_no_session_state():
    module = FakeModule()
    logs = []
    [plugin] = bq_analytics.plugins(env=ON, log=logs.append, module=module)
    assert plugin.kwargs["project_id"] == "proj-1"
    assert plugin.kwargs["dataset_id"] == "dua_traces"
    assert plugin.kwargs["table_id"] == "agent_events"
    assert plugin.kwargs["location"] == "us-central1"
    config = plugin.kwargs["config"].kwargs
    assert config["payload_column_denylist"] == ["content_parts"]
    assert config["log_session_metadata"] is False
    assert config["log_multi_modal_content"] is False
    assert config["flush_on_run_end"] is False
    assert config["content_formatter"] is bq_analytics.metadata_only
    assert logs == ["[dua-adk] BigQuery traces on (without chat text)"]


@pytest.mark.parametrize("event_type,content,expected", [
    ("TOOL_STARTING", {"tool": "web_search", "args": {"query": "my private search"}, "tool_origin": "LOCAL"},
     {"tool": "web_search", "tool_origin": "LOCAL"}),
    ("TOOL_COMPLETED", {"tool": "read_file", "result": {"text": "file body"}}, {"tool": "read_file"}),
    ("LLM_RESPONSE", {"response": "Dua reply text", "usage": {"prompt": 120, "completion": 30, "total": 150}},
     {"usage": {"prompt": 120, "completion": 30, "total": 150}}),
    ("LLM_REQUEST", {"prompt": [{"role": "user", "content": "hello"}], "system_prompt": "You are Dua"}, None),
    ("USER_MESSAGE_RECEIVED", {"text_summary": "hello Dua"}, None),
    ("AGENT_RESPONSE", "plain reply text", None),
    ("TOOL_ERROR", {"tool": "x" * 500, "args": {"a": 1}}, None),
])
def test_without_text_only_tool_names_and_token_counts_survive(event_type, content, expected):
    out = bq_analytics.metadata_only(content, event_type)
    assert out == expected
    for private in ("my private search", "file body", "Dua reply text", "hello", "You are Dua"):
        assert private not in str(out)


def test_project_table_and_location_overrides():
    env = {**ON, "DUA_BQ_PROJECT": "proj-2", "DUA_BQ_TABLE": "events", "DUA_BQ_LOCATION": "asia-south1"}
    config = bq_analytics.settings(env)
    assert config == {"project": "proj-2", "dataset": "dua_traces", "table": "events",
                      "location": "asia-south1", "text": False}


def test_text_mode_keeps_content_but_scrubs_secrets():
    module = FakeModule()
    [plugin] = bq_analytics.plugins(env={**ON, "DUA_ENABLE_BQ_TRACE_TEXT": "1"}, log=lambda _: None, module=module)
    config = plugin.kwargs["config"].kwargs
    assert config["payload_column_denylist"] == ["content_parts"]
    assert config["content_formatter"] is not bq_analytics.metadata_only
    assert config["log_session_metadata"] is False
    assert config["log_multi_modal_content"] is False
    assert config["max_content_length"] == bq_analytics.TEXT_LIMIT
    secret = "sk-" + "a1b2c3d4e5f6g7h8i9j0"
    out = config["content_formatter"]({"prompt": [{"text": f"my key is {secret}"}], "n": 3, "ok": True}, "LLM_REQUEST")
    assert secret not in str(out)
    assert out["n"] == 3 and out["ok"] is True
    assert "my key is" in out["prompt"][0]["text"]


def test_plugin_is_built_once_and_shared():
    module = FakeModule()
    first = bq_analytics.plugins(env=ON, log=lambda _: None, module=module)
    second = bq_analytics.plugins(env=ON, log=lambda _: None, module=module)
    assert first == second and len(module.built) == 1


def test_setup_failure_leaves_traces_off_and_logs_class_name_only():
    module = FakeModule(fail=PermissionError("detail that must not be logged"))
    logs = []
    assert bq_analytics.plugins(env=ON, log=logs.append, module=module) == []
    assert logs == ["[dua-adk] BigQuery traces off: setup failed (PermissionError)"]
    assert bq_analytics.plugins(env=ON, log=logs.append, module=module) == []
    assert len(logs) == 1  # not retried on every chat


def test_fake_adk_runner_gets_no_plugins(monkeypatch):
    """Fake ADK (no Runner attribute) never asks for the plugin, even with the switch on."""
    monkeypatch.setattr(bq_analytics, "plugins", lambda *a, **k: pytest.fail("plugins() called for fake ADK"))
    made = []

    class Runner:
        def __init__(self, **kwargs):
            made.append(kwargs)
            self.session_service = SimpleNamespace(create_session=self.session)

        async def session(self, **kwargs):
            return SimpleNamespace(id="ephemeral")

        async def run_async(self, **kwargs):
            yield SimpleNamespace(author="a", content=SimpleNamespace(parts=[SimpleNamespace(text="done")]))

        async def close(self):
            pass

    adk = SimpleNamespace(InMemoryRunner=Runner, RunConfig=lambda **kwargs: kwargs,
                          types=SimpleNamespace(Content=lambda **kwargs: kwargs, Part=lambda **kwargs: kwargs))
    events = agent_adk.run_agent(adk, "agent", "hello", 2)
    assert agent_adk.final_text(events, "a") == "done"
    assert made == [{"agent": "agent", "app_name": "dua-agent"}]


@pytest.mark.parametrize("plugin_list", [[], ["probe-plugin"]])
def test_real_runner_path_adds_plugins_only_when_on(monkeypatch, plugin_list):
    apps = pytest.importorskip("google.adk.apps")
    pytest.importorskip("google.adk.telemetry.context")
    monkeypatch.setattr(bq_analytics, "plugins", lambda *a, **k: list(plugin_list))
    apps_made, runners = [], []

    def App(**kwargs):
        apps_made.append(kwargs)
        return SimpleNamespace(**kwargs)

    monkeypatch.setattr(apps, "App", App)

    class Runner:
        def __init__(self, **kwargs):
            runners.append(kwargs)
            self.session_service = SimpleNamespace(create_session=self.session)

        async def session(self, **kwargs):
            return SimpleNamespace(id="ephemeral")

        async def run_async(self, **kwargs):
            yield SimpleNamespace(author="a", content=SimpleNamespace(parts=[SimpleNamespace(text="done")]))

        async def close(self):
            pass

    adk = SimpleNamespace(Runner=Runner, InMemoryRunner=Runner, RunConfig=lambda **kwargs: kwargs,
                          types=SimpleNamespace(Content=lambda **kwargs: kwargs, Part=lambda **kwargs: kwargs))
    events = agent_adk.run_agent(adk, "agent", "hello", 2)
    assert agent_adk.final_text(events, "a") == "done"
    if plugin_list:
        assert apps_made and apps_made[-1]["plugins"] == plugin_list
    else:
        assert all("plugins" not in made for made in apps_made)


def test_config_kwargs_are_accepted_by_the_real_adk_plugin_config():
    module = pytest.importorskip("google.adk.plugins.bigquery_agent_analytics_plugin")
    for text in (False, True):
        config = module.BigQueryLoggerConfig(table_id="agent_events", **bq_analytics.logger_config_kwargs(text))
        assert config.log_session_metadata is False
        assert config.log_multi_modal_content is False
        assert config.payload_column_denylist == ["content_parts"]
        assert (config.content_formatter is bq_analytics.metadata_only) is (not text)
