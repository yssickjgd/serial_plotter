"""Zero-state discrete system response from a validated channel-expression tree."""
import math
import operator

import numpy as np
from scipy.fft import rfft


_operators = {"+": operator.add, "-": operator.sub, "*": operator.mul, "/": operator.truediv}


def _linear(node):
    kind = node["type"]
    if kind == "literal":
        return node["value"], {}
    if kind == "reference":
        return 0, {(node["number"], -(node.get("index") or 0)): 1}
    if kind == "unary":
        value, terms = _linear(node["value"])
        return (-value, {key: -item for key, item in terms.items()}) if node["operator"] == "-" else (value, terms)
    left, left_terms = _linear(node["left"])
    right, right_terms = _linear(node["right"])
    operation = node["operator"]
    if operation in ("+", "-"):
        sign = 1 if operation == "+" else -1
        for key, val in right_terms.items():
            left_terms[key] = left_terms.get(key, 0) + sign * val
        return left + sign * right, left_terms
    if operation == "*":
        if left_terms and right_terms:
            raise ValueError("非线性差分方程不能显示标准频率响应")
        terms, factor = (left_terms, right) if left_terms else (right_terms, left)
        return left * right, {key: val * factor for key, val in terms.items()}
    if right_terms or right == 0:
        raise ValueError("频率响应要求除数为非零常量")
    scale = 1 / right
    return left * scale, {key: val * scale for key, val in left_terms.items()}


def _compile(node):
    kind = node["type"]
    if kind == "literal":
        value = float(node["value"])
        return lambda row, samples: value
    if kind == "reference":
        shift = node.get("index") or 0
        if node["number"] == "X":
            return lambda row, samples: float(row + shift == 0)
        if shift >= 0:
            raise ValueError("系统不允许当前输出反馈")
        return lambda row, samples: float(samples[row + shift]) if row + shift >= 0 else 0.
    if kind == "unary":
        operation = _compile(node["value"])
        factor = -1 if node["operator"] == "-" else 1
        return lambda row, samples: factor * operation(row, samples)
    left, right = _compile(node["left"]), _compile(node["right"])
    operation = _operators[node["operator"]]

    def evaluate(row, samples):
        a, b = left(row, samples), right(row, samples)
        result = operation(a, b) if operation is not operator.truediv or b else math.nan
        return result if math.isfinite(result) else math.nan

    return evaluate


def system_response(task):
    count, grid = task.get("count"), task.get("gridSize")
    if type(count) is not int or not 2 <= count <= 65536 or type(grid) is not int or not 1 <= grid <= 8388608:
        raise ValueError("系统响应采样点数无效")
    kernel, system = task.get("kernel"), task.get("system")
    if kernel is not None:
        b = samples = np.asarray(kernel, dtype=np.float64)
        a = np.array([1.])
    else:
        ast = system["ast"]
        evaluate = _compile(ast)
        samples = np.empty(count)
        for row in range(count):
            samples[row] = evaluate(row, samples)
        try:
            constant, terms = _linear(ast)
            if constant != 0:
                raise ValueError("含独立偏置的差分方程不能显示标准频率响应")
            b, a = np.zeros(system["inputSize"] + 1), np.zeros(system["outputSize"] + 1)
            a[0] = 1
            for (kind, lag), value in terms.items():
                if not math.isfinite(value):
                    raise ValueError("系统系数必须为有限数值")
                if kind == "X":
                    b[lag] += value
                else:
                    a[lag] -= value
        except ValueError as error:
            return dict(samples=samples, mags=[], phases=[], fftSize=0, error=str(error))
    size = 1 << (max(len(a), len(b), 2, grid) - 1).bit_length()
    numerator, denominator = rfft(b, size), rfft(a, size)
    nb, na = np.abs(numerator), np.abs(denominator)
    valid = na > np.sum(np.abs(a)) * np.finfo(float).eps * 16
    mags = np.divide(nb, na, out=np.full(len(nb), np.nan), where=valid)
    candidates = np.where(np.isfinite(mags), mags, 0.)
    peak = float(candidates.max())
    dominant = int(np.flatnonzero(candidates >= peak - 8 * np.finfo(float).eps * peak)[0]) if peak > 0 else None
    phases = np.where(mags > peak * 1e-12, (np.rad2deg(np.angle(numerator) - np.angle(denominator)) + 180) % 360 - 180,
                      np.nan)
    return dict(samples=samples, mags=mags, phases=phases, fftSize=size, dominantBin=dominant, error="")
