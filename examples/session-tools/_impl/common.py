"""Shared by the owner's ticket-desk session tools.

A session tool is a small program the owner wrote and vetted, kept outside every repository,
that a desk session may run by name. It is the one gate for something the session is otherwise
refused: the tool decides what is in scope, holds any secret itself, and never takes the
project from its arguments (the wrapper that starts it pins the project).
"""
import json, os, re, sys

HOME = os.path.expanduser('~')
PROJECTS_FILE = os.path.join(HOME, '.config/ticket-desk/projects.json')
SLUG = re.compile(r'^[a-z][a-z0-9-]{0,30}$')


def fail(message, code=2):
    print(f'refused: {message}', file=sys.stderr)
    raise SystemExit(code)


def project(slug):
    if not SLUG.match(slug or ''):
        fail(f'bad project id {slug!r}')
    with open(PROJECTS_FILE) as handle:
        for entry in json.load(handle)['projects']:
            if entry.get('id') == slug:
                return entry
    fail(f'the desk has no project {slug!r}')


def text_argument(args, name='body'):
    """--body TEXT or --body-file PATH (a file is the safe way to pass long or quoted text)."""
    inline, path = getattr(args, name, None), getattr(args, f'{name}_file', None)
    if inline and path:
        fail(f'give --{name} or --{name}-file, not both')
    if path:
        with open(path) as handle:
            return handle.read().strip()
    return (inline or '').strip()
