"""Per-space coordinator launch additions, read again at the CLI boundary."""
import fcntl
import json
import os
from pathlib import Path
import re

TELEGRAM = 'plugin:telegram@claude-plugins-official'


def merge(base, extra):
    out = dict(base)
    for key, value in extra.items():
        out[key] = merge(out[key], value) if isinstance(out.get(key), dict) and isinstance(value, dict) else value
    return out


def prepare(argv, terminal, path=None, environ=None):
    env = dict(os.environ if environ is None else environ)
    path = path or Path.home() / '.herdr/shepherdr.json'
    try:
        config = json.loads(Path(path).read_text())
    except FileNotFoundError:
        config = {}
    except (OSError, ValueError):
        raise RuntimeError('Cannot read coordinator launch settings; refusing to start') from None
    labels = terminal.get('labels', {})
    space = labels.get('herdr.coordinator.space') or labels.get('herdr.space')
    opts = config.get('spaces', {}).get(space, {}).get('coordinator_launch', {})
    if not isinstance(opts, dict):
        raise RuntimeError('coordinator_launch must be an object')
    extra_env = opts.get('env', {})
    if not isinstance(extra_env, dict) or any(not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', k) or not isinstance(v, str) or '\0' in v for k, v in extra_env.items()):
        raise RuntimeError('coordinator_launch.env must contain environment names and string values')
    env.update({k: str(Path(v).expanduser()) if v == '~' or v.startswith('~/') else v for k, v in extra_env.items()})
    argv = list(argv)
    if Path(argv[0]).name == 'claude':
        args = opts.get('claude_args', [])
        settings = opts.get('claude_settings', {})
        if not isinstance(args, list) or any(not isinstance(a, str) or '\0' in a for a in args) or not isinstance(settings, dict):
            raise RuntimeError('Claude launch additions must be an argument list and a settings object')
        # Settings have one owner here; callers continue to choose model/effort/resume.
        if any(a.split('=')[0] in ('--settings', '--resume', '-r', '--continue', '-c', '--session-id', '--fork-session') for a in args):
            raise RuntimeError('Use claude_settings for settings; launch arguments cannot choose a conversation')
        # Repeated restarts already retain these flags. Append a configured sequence only once.
        if args and not any(argv[i:i + len(args)] == args for i in range(len(argv))):
            argv += args
        if settings:
            previous, clean = {}, []
            i = 0
            while i < len(argv):
                a = argv[i]
                if a == '--settings' or a.startswith('--settings='):
                    value = a.split('=', 1)[1] if '=' in a else (argv[i + 1] if i + 1 < len(argv) else '')
                    i += 1 if '=' in a else 2
                    try:
                        parsed = json.loads(value)
                        if not isinstance(parsed, dict): raise ValueError()
                        previous = merge(previous, parsed)
                    except ValueError:
                        raise RuntimeError('Launch settings require inline JSON --settings') from None
                else:
                    clean.append(a); i += 1
            argv = clean + ['--settings', json.dumps(merge(previous, settings))]
        for i, a in enumerate(argv):
            if a == '--channels' and (i + 1 == len(argv) or argv[i + 1].startswith('-')):
                raise RuntimeError('--channels requires a value')
        if any(TELEGRAM in a for a in argv):
            state = extra_env.get('TELEGRAM_STATE_DIR')
            main = Path(env.get('CLAUDE_CONFIG_DIR', str(Path.home() / '.claude'))) / 'channels/telegram'
            if not state or not Path(env['TELEGRAM_STATE_DIR']).is_absolute() or Path(env['TELEGRAM_STATE_DIR']).resolve() in {main.resolve(), (Path.home() / '.claude/channels/telegram').resolve()}:
                raise RuntimeError('Telegram coordinator requires an explicit isolated TELEGRAM_STATE_DIR in its space launch settings')
            # The plugin lets a real env token override its directory's .env. The directory owns this bot.
            env.pop('TELEGRAM_BOT_TOKEN', None)
    return argv, env


def poll_lock(argv, env):
    """Hold across exec so a resumed replacement waits for the old bot poller to exit."""
    if Path(argv[0]).name == 'claude' and any(TELEGRAM in a for a in argv):
        path = Path(env['TELEGRAM_STATE_DIR']) / '.coordinator-poll.lock'
        fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        os.set_inheritable(fd, True)
        return fd
    return None
