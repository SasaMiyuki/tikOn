import json
import os
from pathlib import Path


PROJECT = Path(__file__).resolve().parents[1]
LEGACY_DATA = ('renders', 'batches', 'audio-renders', 'stories', 'batch-prompts.json',
               'prompt-groups.json', 'hidden-prompt-history.json', 'gallery-pins.json')
COMFY_CATEGORIES = ('diffusion_models', 'text_encoders', 'vae', 'checkpoints')
IMAGE_PROFILES = {mode: (mode,) for mode in ('flux', 'krea2', 'zimage')}
IMAGE_PROFILES['krea2-zimage'] = ('krea2', 'zimage')
DEFAULT_SETTINGS = json.loads((PROJECT / 'workbench.defaults.json').read_text(encoding='utf-8'))


def data_directory():
    configured = os.environ.get('WORKBENCH_DATA_DIR')
    if configured:
        return (PROJECT / Path(configured).expanduser()).resolve()
    for legacy in (Path(__file__).resolve().parent, PROJECT / 'ui'):
        if any((legacy / name).exists() for name in LEGACY_DATA):
            return legacy
    return PROJECT / 'user-data'


DATA_DIR = data_directory()


def load_settings():
    defaults = {profile: fields.copy() for profile, fields in DEFAULT_SETTINGS.items()}
    local = PROJECT / 'workbench.local.json'
    try:
        overrides = json.loads(local.read_text(encoding='utf-8-sig'))
    except FileNotFoundError:
        return defaults
    except ValueError as error:
        raise ValueError(f'{local.name} 不是有效的 JSON：{error}') from error
    if not isinstance(overrides, dict):
        raise ValueError(f'{local.name} 应包含一个 JSON 对象')
    for profile, fields in overrides.items():
        if profile not in defaults or not isinstance(fields, dict):
            raise ValueError(f'{local.name} 中的配置项无效：{profile}')
        for key, value in fields.items():
            if key not in defaults[profile] or not isinstance(value, str) or not value.strip():
                raise ValueError(f'{local.name} 中的配置项无效：{profile}.{key}')
            defaults[profile][key] = value
    return defaults


SETTINGS = load_settings()
MODEL_DIR = (PROJECT / Path(SETTINGS['paths']['model_dir']).expanduser()).resolve()


def has_model_override(profile, key):
    return SETTINGS[profile][key] != DEFAULT_SETTINGS[profile][key]


def default_model_path(profile, key):
    relative = Path(DEFAULT_SETTINGS[profile][key]).relative_to('models')
    target = MODEL_DIR / relative
    if profile in {'krea2', 'zimage'} and MODEL_DIR == (PROJECT / 'models').resolve() and not target.is_file():
        legacy = PROJECT / DEFAULT_SETTINGS['runtime']['comfyui'] / 'models' / relative
        if legacy.is_file():
            return legacy
    return target


def asset_path(profile, key):
    if profile != 'runtime' and not has_model_override(profile, key):
        return default_model_path(profile, key)
    return PROJECT / Path(SETTINGS[profile][key]).expanduser()


def comfy_assets(profile):
    return {category: asset_path(profile, category)
            for category in COMFY_CATEGORIES if category in SETTINGS[profile]}


def write_comfy_paths(destination, *profiles):
    paths = {}
    for profile in profiles:
        paths[profile] = {'is_default': True, **{
            category: str(asset.parent) for category, asset in comfy_assets(profile).items()
        }}
    # JSON is valid YAML and preserves Windows paths without custom escaping.
    destination.write_text(json.dumps(paths, ensure_ascii=False), encoding='utf-8')
