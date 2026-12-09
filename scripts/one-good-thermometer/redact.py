"""Redaction for the public production record. Square brackets mark every change.

The concrete rules are kept with the private sources (film/making-of/redact-rules.json in the film repository),
because a public list of replacements would undo them. The home directory is always replaced. Set OGT_SRC to the
film repository (prepare.py and bundle.py do this from --src)."""
import json, os, re

_SRC = os.path.expanduser(os.environ.get('OGT_SRC', '~/repos/one-good-thermometer'))
_cfg = json.load(open(os.path.join(_SRC, 'film/making-of/redact-rules.json')))
RULES = [(re.escape(os.path.expanduser('~')) + r'[^\s`\'")\]]*', '[private path]')] + [tuple(r) for r in _cfg['rules']]
GUARD = [re.compile(g) for g in _cfg['guard']]


def redact(x):
    if not isinstance(x, str):
        return x
    for a, b in RULES:
        x = re.sub(a, b, x)
    return x


def leaks(text):
    """the first private pattern still present, or None"""
    for g in GUARD:
        m = g.search(text)
        if m:
            return m.group(0)
    return None
