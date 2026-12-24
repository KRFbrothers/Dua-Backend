"""Calculator and IST clock helpers for Dua AI tools."""
import ast
import datetime
import math
import operator

from dua_engine.agent.tool_schemas import IST

_OPS = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod, ast.Pow: operator.pow,
    ast.USub: operator.neg, ast.UAdd: operator.pos,
}
_FUNCS = {
    name: getattr(math, name) for name in (
        "sqrt", "sin", "cos", "tan", "log", "log10", "log2", "exp",
        "floor", "ceil", "factorial", "radians", "degrees",
    )
}
_FUNCS.update(abs=abs, round=round, min=min, max=max)
_CONSTS = {"pi": math.pi, "e": math.e}


def calculate(expression):
    text = str(expression or "").replace("^", "**").replace("\u00d7", "*").replace("\u00f7", "/")
    if not text.strip() or len(text) > 300:
        raise ValueError("Give a short math expression.")
    tree = ast.parse(text, mode="eval")

    def ev(node):
        if isinstance(node, ast.Expression):
            return ev(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
            return node.value
        if isinstance(node, ast.Name) and node.id in _CONSTS:
            return _CONSTS[node.id]
        if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
            left, right = ev(node.left), ev(node.right)
            if isinstance(node.op, ast.Pow) and (abs(right) > 100 or abs(left) > 1e6):
                raise ValueError("Number too large.")
            return _OPS[type(node.op)](left, right)
        if isinstance(node, ast.UnaryOp) and type(node.op) in _OPS:
            return _OPS[type(node.op)](ev(node.operand))
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in _FUNCS and not node.keywords:
            args = [ev(a) for a in node.args]
            if node.func.id == "factorial" and (not args or args[0] > 170):
                raise ValueError("Number too large.")
            return _FUNCS[node.func.id](*args)
        raise ValueError("Only numbers, + - * / // % ** and simple math functions are allowed.")

    value = ev(tree)
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        raise ValueError("The result is not a finite number.")
    return value


def now_ist(clock=None):
    current = (clock or (lambda: datetime.datetime.now(datetime.UTC)))().astimezone(IST)
    return {
        "iso": current.isoformat(timespec="seconds"),
        "readable": current.strftime("%A, %d %B %Y, %I:%M %p IST"),
        "timezone": "Asia/Kolkata (UTC+05:30)",
    }
