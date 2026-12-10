"""Fake ADK 2.0 Workflow pieces for the fake-ADK tests (no SDK needed).

agent_adk.workflow_root builds one Workflow chain: START, helper waves (a tuple = one parallel wave), handoff
FunctionNodes, JoinNodes, then the tail (merger [, reviewer, reviser]). FakeWorkflow parses that chain and
exposes the shape the fake runners read: .sub_agents == [helpers group, *tail], .waves and .parallel.
"""
from types import SimpleNamespace


class FakeNode:
    def __init__(self, **kw):
        self.__dict__.update(kw)


class FakeWorkflow:
    def __init__(self, name, edges, retry_config=None):
        self.name, self.edges, self.retry_config = name, edges, retry_config
        assert len(edges) == 1 and edges[0][0] == "START", "one chain from START"
        self.waves, tail, self.parallel = [], [], False
        for element in edges[0][1:]:
            if isinstance(element, tuple):
                self.parallel = True
                self.waves.append(list(element))
            elif isinstance(element, FakeNode):
                continue
            elif str(getattr(element, "output_key", "")).endswith("_result"):
                self.waves.append([element])
            else:
                tail.append(element)
        helpers = [agent for wave in self.waves for agent in wave]
        self.sub_agents = [SimpleNamespace(name="helpers", sub_agents=helpers), *tail]


WORKFLOW = {"Workflow": FakeWorkflow, "JoinNode": FakeNode, "FunctionNode": FakeNode,
            "RetryConfig": lambda **kw: SimpleNamespace(**kw)}
