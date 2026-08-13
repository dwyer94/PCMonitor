"""Alert engine: threshold rules, baseline drift, and delivery."""

from .baseline import DriftResult, evaluate_drift, resolve_idle_key
from .engine import EVENT_KIND, AlertEngine, RuleState
from .notify import NtfyNotifier
from .rules import (
    Comparison,
    Condition,
    Rule,
    RuleKind,
    RuleStore,
    Severity,
    default_rules,
    new_rule_id,
)

__all__ = [
    "AlertEngine",
    "Comparison",
    "Condition",
    "DriftResult",
    "EVENT_KIND",
    "NtfyNotifier",
    "Rule",
    "RuleKind",
    "RuleState",
    "RuleStore",
    "Severity",
    "default_rules",
    "evaluate_drift",
    "new_rule_id",
    "resolve_idle_key",
]
