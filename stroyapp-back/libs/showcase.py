"""
Витрина объявления: соцсети, каталог (прайс с описанием и фото) и портфолио.

Общее для карточки клиента (routers/r22_search.py) и экранов владельца
(routers/r23_providers.py, routers/r26_portfolio.py).

Соцсети хранятся готовыми ссылками: человек пишет как привык — «@ник»,
адрес страницы, номер WhatsApp, — а приложению и кабинету остаётся только
открыть ссылку. Чужие адреса под видом соцсети не пропускаем: ссылка с
карточки ведёт туда, куда обещает значок.
"""
import re
from typing import Dict, List, Optional
from urllib.parse import urlparse

from connections.connect_postgres import query_db
from libs.common import fit_to_sql


SOCIAL_FIELDS = ('instagram', 'whatsapp', 'telegram', 'tiktok', 'youtube', 'website')

SOCIAL_MAX = 300

# Работ в портфолио и фото в одной работе — не больше.
WORKS_LIMIT = 50
WORK_PHOTOS_LIMIT = 10


def _host_and_path(raw: str) -> tuple[str, str]:
    """('instagram.com', '/name/') для адреса с протоколом или без."""
    url = raw if re.match(r'^[a-z]+://', raw, re.I) else 'https://' + raw
    parsed = urlparse(url)
    host = (parsed.hostname or '').lower()
    if host.startswith('www.'):
        host = host[4:]
    if host.startswith('m.'):
        host = host[2:]
    return host, parsed.path or ''


def _handle(raw: str, hosts: tuple[str, ...], pattern: str, label: str) -> str:
    """
    Ник из «@ник», «ник» или адреса страницы на одном из hosts. Неверный
    ввод — ValueError с понятным текстом (pydantic покажет его у поля).
    """
    value = raw.strip()
    if '/' in value or any(h in value.lower() for h in hosts):
        host, path = _host_and_path(value)
        if host not in hosts:
            raise ValueError(f'{label}: ссылка должна вести на {hosts[0]}')
        value = path.strip('/').split('/')[0]
    value = value.lstrip('@')
    if not re.fullmatch(pattern, value):
        raise ValueError(f'{label}: укажите ник или ссылку на профиль')
    return value


def _web_url(raw: str, label: str, hosts: Optional[tuple[str, ...]] = None) -> str:
    value = raw.strip()
    if not re.match(r'^https?://', value, re.I):
        value = 'https://' + value
    host, _ = _host_and_path(value)
    if '.' not in host or ' ' in value:
        raise ValueError(f'{label}: некорректная ссылка')
    if hosts and host not in hosts:
        raise ValueError(f'{label}: ссылка должна вести на {hosts[0]}')
    if len(value) > SOCIAL_MAX:
        raise ValueError(f'{label}: ссылка длиннее {SOCIAL_MAX} символов')
    return value


def social_url(field: str, raw: Optional[str]) -> Optional[str]:
    """Готовая ссылка из того, что ввёл продавец. Пусто — None (стереть)."""
    if raw is None:
        return None
    raw = raw.strip()
    if not raw:
        return None
    if len(raw) > SOCIAL_MAX:
        raise ValueError('Ссылка не должна быть длиннее 300 символов')

    if field == 'instagram':
        h = _handle(raw, ('instagram.com',), r'[A-Za-z0-9._]{1,30}', 'Instagram')
        return f'https://instagram.com/{h}'
    if field == 'telegram':
        h = _handle(raw, ('t.me', 'telegram.me'), r'[A-Za-z0-9_]{4,32}', 'Telegram')
        return f'https://t.me/{h}'
    if field == 'tiktok':
        h = _handle(raw, ('tiktok.com',), r'[A-Za-z0-9._]{2,24}', 'TikTok')
        return f'https://www.tiktok.com/@{h}'
    if field == 'whatsapp':
        # Номер, а не ссылка: wa.me открывает переписку по номеру в любом
        # виде записи. Ссылку wa.me/… тоже принимаем — из неё берём номер.
        if 'wa.me' in raw.lower():
            _, path = _host_and_path(raw)
            raw = path
        digits = re.sub(r'\D', '', raw)
        if len(digits) == 11 and digits.startswith('8'):
            digits = '7' + digits[1:]
        if len(digits) == 10 and digits.startswith('7'):
            digits = '7' + digits
        if not (10 <= len(digits) <= 15):
            raise ValueError('WhatsApp: укажите номер телефона')
        return f'https://wa.me/{digits}'
    if field == 'youtube':
        if raw.startswith('@'):
            h = _handle(raw, ('youtube.com',), r'[A-Za-z0-9._-]{3,100}', 'YouTube')
            return f'https://www.youtube.com/@{h}'
        return _web_url(raw, 'YouTube', ('youtube.com', 'youtu.be'))
    if field == 'website':
        return _web_url(raw, 'Сайт')
    raise ValueError(f'Неизвестная соцсеть: {field}')


def socials_of(row: dict) -> Dict[str, Optional[str]]:
    """Соцсети из строки providers (все ключи — null, если не заполнены)."""
    return {f: row.get(f) for f in SOCIAL_FIELDS}


def socials_select(alias: str = 'p') -> str:
    return ', '.join(f'{alias}.{f}' for f in SOCIAL_FIELDS)


def provider_photo_path_ok(provider_id: int, path: Optional[str]) -> bool:
    """
    Путь фото позиции, присланный в прайсе, — из папки этого объявления.
    Иначе через прайс можно было бы показать чужое фото.
    """
    if path is None:
        return True
    prefix = f'/uploads/providers/{int(provider_id)}/'
    rest = path[len(prefix):] if path.startswith(prefix) else None
    return bool(rest) and re.fullmatch(r'[0-9a-f]{32}(_thumb)?\.jpg', rest) is not None


async def provider_works(provider_id: int) -> List[dict]:
    """Портфолио объявления с фото, по порядку."""
    works = await query_db(f"""
        SELECT id, guid, title, description, sort_order, created_at, updated_at
        FROM provider_works
        WHERE provider_id = {fit_to_sql(provider_id)}
        ORDER BY sort_order, id
    """)
    if not works:
        return []
    ids_sql = ', '.join(str(int(w['id'])) for w in works)
    photos = await query_db(f"""
        SELECT id, work_id, file_path, thumb_path, sort_order
        FROM provider_work_photos
        WHERE work_id IN ({ids_sql})
        ORDER BY sort_order, id
    """)
    by_work: Dict[int, List[dict]] = {}
    for p in photos:
        by_work.setdefault(p['work_id'], []).append({
            'id': p['id'],
            'file_path': p['file_path'],
            'thumb_path': p['thumb_path'],
            'sort_order': p['sort_order'],
        })
    return [{
        'guid': w['guid'],
        'title': w['title'],
        'description': w['description'],
        'sort_order': w['sort_order'],
        'created_at': w['created_at'],
        'updated_at': w['updated_at'],
        'photos': by_work.get(w['id'], []),
    } for w in works]
