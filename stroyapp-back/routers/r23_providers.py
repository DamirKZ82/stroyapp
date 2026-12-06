"""
Профиль продавца (таблица providers — историческое имя: раньше это были
объявления). Один профиль на аккаунт. Что продавец продаёт, задают позиции
каталога: товары и услуги со своими категориями (libs/catalog.py);
магазины и города услуг — routers/r27_seller.py.

Признаки (доставка, договор, гарантия…) — provider_attr_types, прайс —
provider_items: позиции с единицей измерения (libs/units.py) и ценой.

    GET    /providers/my                  — мои объявления (кратко + превью)
    POST   /providers                     — создать
    GET    /providers/{guid}              — детали (с фото и атрибутами) — владельцу
    PATCH  /providers/{guid}              — обновить
    DELETE /providers/{guid}              — удалить (каскад по FK + удаление файлов)

    POST   /providers/{guid}/photos       — загрузить пачку фото (multipart: files[])
    DELETE /providers/photos/{photo_id}   — удалить одно фото
    PATCH  /providers/{guid}/photos/order — переупорядочить фото

    PUT    /providers/{guid}/items        — заменить прайс (каталог) целиком
    POST   /providers/{guid}/items/photo  — загрузить фото позиции каталога (multipart: file)
    POST   /providers/{guid}/verification — прислать БИН/ИИН на проверку («Проверенный»)

Прайс — он же каталог: у позиции есть описание и фото. Соцсети (socials)
приходят в теле создания и изменения. Портфолио — routers/r26_portfolio.py.

Прайс хранится до pro_items позиций при любом тарифе; сколько из них видно
клиентам, решает тариф владельца (libs/plans.py).
"""
import shutil
from typing import List, Optional

from fastapi import APIRouter, Depends, File, UploadFile
from pydantic import BaseModel, field_validator

from config import config
from connections.connect_postgres import query_db, transaction
from handlers.h01_errors import WarnException
from handlers.h03_auth import auth_user
from libs.common import fit_to_sql, new_guid
from libs.date import get_timestamp_now
from libs.ownership import require_provider_owner
from libs.photos import _uploads_root, save_provider_photo, delete_photo_files
from libs.plans import start_trial
from libs.catalog import (
    KINDS, items_of, recompute_ranks, resolve_kind_category, service_cities_of, set_item_stores,
    store_ids_for, stores_of,
)
from libs.showcase import (
    SOCIAL_FIELDS, provider_photo_path_ok, provider_works, social_url, socials_of, socials_select,
)
from libs.text_filter import Clean
from libs.units import UNIT_CODES
from services.moderation import publish_sql, refuse_publish_if_hidden


router = APIRouter(prefix='/providers')


PRICE_UNITS = UNIT_CODES

# Позиций в прайсе одного объявления не больше — при любом тарифе. Сколько
# из них видно клиентам, решает тариф (libs/plans.py).
ITEMS_LIMIT = config['plans']['pro_items']


# -------------------------------------------------------------------------
# Pydantic
# -------------------------------------------------------------------------

class SocialsBody(BaseModel):
    """
    Ник, адрес страницы или номер — сервер сам соберёт ссылку
    (libs/showcase.py). Пустая строка стирает ссылку, поле, которого нет
    в запросе, не меняется.
    """
    instagram: Optional[str] = None
    whatsapp: Optional[str] = None
    telegram: Optional[str] = None
    tiktok: Optional[str] = None
    youtube: Optional[str] = None
    website: Optional[str] = None

    @field_validator(*SOCIAL_FIELDS)
    @classmethod
    def to_url(cls, val, info):
        return social_url(info.field_name, val)


def _socials_sql(socials: Optional[SocialsBody]) -> List[str]:
    """SET-части для присланных полей соцсетей."""
    if socials is None:
        return []
    return [
        f"{f} = {fit_to_sql(getattr(socials, f))}"
        for f in SOCIAL_FIELDS if f in socials.model_fields_set
    ]


class ProviderCreateBody(BaseModel):
    # Категория у профиля больше не нужна: она у каждой позиции каталога.
    category_id: Optional[int] = None
    city_id: int
    # Города, где продавец оказывает услуги.
    service_city_ids: List[int] = []
    name: Clean
    description: Optional[Clean] = None
    # Clean: в поле телефона помещается двадцать любых знаков.
    phone: Optional[Clean] = None
    address: Optional[Clean] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    price_from: Optional[int] = None
    price_unit: Optional[str] = None
    attr_ids: List[int] = []
    socials: Optional[SocialsBody] = None

    @field_validator('address')
    @classmethod
    def address_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if len(val) > 500:
            raise ValueError('Адрес не должен быть длиннее 500 символов')
        return val or None

    @field_validator('name')
    @classmethod
    def name_ok(cls, val):
        val = (val or '').strip()
        if not val:
            raise ValueError('Имя/название не может быть пустым')
        if len(val) > 200:
            raise ValueError('Название не должно быть длиннее 200 символов')
        return val

    @field_validator('description')
    @classmethod
    def description_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if len(val) > 5000:
            raise ValueError('Описание не должно быть длиннее 5000 символов')
        return val or None

    @field_validator('phone')
    @classmethod
    def phone_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if len(val) > 20:
            raise ValueError('Телефон не должен быть длиннее 20 символов')
        return val or None

    @field_validator('latitude')
    @classmethod
    def lat_ok(cls, val):
        if val is None:
            return None
        if not (-90 <= val <= 90):
            raise ValueError('Широта должна быть в диапазоне [-90, 90]')
        return val

    @field_validator('longitude')
    @classmethod
    def lng_ok(cls, val):
        if val is None:
            return None
        if not (-180 <= val <= 180):
            raise ValueError('Долгота должна быть в диапазоне [-180, 180]')
        return val

    @field_validator('price_from')
    @classmethod
    def price_ok(cls, val):
        if val is None:
            return None
        if val < 0 or val > 1_000_000_000:
            raise ValueError('Некорректная цена')
        return val

    @field_validator('price_unit')
    @classmethod
    def price_unit_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if not val:
            return None
        if val not in PRICE_UNITS:
            raise ValueError(f'price_unit должен быть одним из: {sorted(PRICE_UNITS)}')
        return val


class ProviderPatchBody(BaseModel):
    category_id: Optional[int] = None
    city_id: Optional[int] = None
    name: Optional[Clean] = None
    description: Optional[Clean] = None
    # Clean: в поле телефона помещается двадцать любых знаков.
    phone: Optional[Clean] = None
    address: Optional[Clean] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    price_from: Optional[int] = None
    price_unit: Optional[str] = None
    attr_ids: Optional[List[int]] = None
    is_active: Optional[bool] = None
    socials: Optional[SocialsBody] = None
    service_city_ids: Optional[List[int]] = None

    @field_validator('address')
    @classmethod
    def address_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if len(val) > 500:
            raise ValueError('Адрес не должен быть длиннее 500 символов')
        return val

    @field_validator('name')
    @classmethod
    def name_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if not val:
            raise ValueError('Имя/название не может быть пустым')
        if len(val) > 200:
            raise ValueError('Название не должно быть длиннее 200 символов')
        return val

    @field_validator('description')
    @classmethod
    def description_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if len(val) > 5000:
            raise ValueError('Описание не должно быть длиннее 5000 символов')
        return val

    @field_validator('phone')
    @classmethod
    def phone_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if len(val) > 20:
            raise ValueError('Телефон не должен быть длиннее 20 символов')
        return val

    @field_validator('latitude')
    @classmethod
    def lat_ok(cls, val):
        if val is not None and not (-90 <= val <= 90):
            raise ValueError('Широта должна быть в диапазоне [-90, 90]')
        return val

    @field_validator('longitude')
    @classmethod
    def lng_ok(cls, val):
        if val is not None and not (-180 <= val <= 180):
            raise ValueError('Долгота должна быть в диапазоне [-180, 180]')
        return val

    @field_validator('price_from')
    @classmethod
    def price_ok(cls, val):
        if val is None:
            return None
        if val < 0 or val > 1_000_000_000:
            raise ValueError('Некорректная цена')
        return val

    @field_validator('price_unit')
    @classmethod
    def price_unit_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if not val:
            return None
        if val not in PRICE_UNITS:
            raise ValueError(f'price_unit должен быть одним из: {sorted(PRICE_UNITS)}')
        return val


class PriceItemBody(BaseModel):
    name: Clean
    unit: str
    price: Optional[int] = None
    description: Optional[Clean] = None
    # Пути из ответа POST /providers/{guid}/items/photo (или прежние пути
    # позиции): фото загружается отдельно, прайс же сохраняется целиком.
    photo_path: Optional[str] = None
    thumb_path: Optional[str] = None
    # «Опубликовать»: неопубликованная позиция хранится, но клиентам не видна.
    is_published: bool = True
    # Прежняя позиция (её guid) — правится на месте; без guid — новая.
    guid: Optional[str] = None
    # Товар или услуга; без вида берётся вид категории, без обоих — товар.
    kind: Optional[str] = None
    category_id: Optional[int] = None
    # Товар: магазины продавца, где он в наличии. У услуги не нужны.
    store_guids: Optional[List[str]] = None

    @field_validator('kind')
    @classmethod
    def kind_ok(cls, val):
        if val is not None and val not in KINDS:
            raise ValueError(f'kind должен быть одним из: {list(KINDS)}')
        return val

    @field_validator('description')
    @classmethod
    def description_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if len(val) > 1000:
            raise ValueError('Описание позиции не должно быть длиннее 1000 символов')
        return val or None

    @field_validator('name')
    @classmethod
    def name_ok(cls, val):
        val = ' '.join((val or '').split())
        if not val:
            raise ValueError('Название позиции не может быть пустым')
        if len(val) > 200:
            raise ValueError('Название позиции не должно быть длиннее 200 символов')
        return val

    @field_validator('unit')
    @classmethod
    def unit_ok(cls, val):
        val = (val or '').strip()
        if val not in UNIT_CODES:
            raise ValueError(f'unit должен быть одним из: {sorted(UNIT_CODES)}')
        return val

    @field_validator('price')
    @classmethod
    def price_ok(cls, val):
        if val is None:
            return None
        if val < 0 or val > 1_000_000_000:
            raise ValueError('Некорректная цена')
        return val


class PriceItemsBody(BaseModel):
    items: List[PriceItemBody]

    @field_validator('items')
    @classmethod
    def not_too_many(cls, val):
        if len(val) > ITEMS_LIMIT:
            raise ValueError(f'В прайсе не больше {ITEMS_LIMIT} позиций')
        return val


class VerificationBody(BaseModel):
    bin: str

    @field_validator('bin')
    @classmethod
    def bin_ok(cls, val):
        val = ''.join((val or '').split())
        if len(val) != 12 or not val.isdigit():
            raise ValueError('БИН или ИИН — 12 цифр')
        return val


class PhotoOrderBody(BaseModel):
    photo_ids: List[int]

    @field_validator('photo_ids')
    @classmethod
    def not_empty(cls, val):
        if not val:
            raise ValueError('Список photo_ids не может быть пустым')
        return val


# -------------------------------------------------------------------------
# Хелперы
# -------------------------------------------------------------------------

async def _category_exists(category_id: int) -> bool:
    rows = await query_db(f"SELECT 1 AS x FROM categories WHERE id = {fit_to_sql(category_id)}")
    return bool(rows)


async def _city_exists(city_id: int) -> bool:
    rows = await query_db(f"SELECT 1 AS x FROM cities WHERE id = {fit_to_sql(city_id)}")
    return bool(rows)


async def _validate_attrs(attr_ids: List[int], category_id: int) -> None:
    """Атрибуты должны существовать И принадлежать категории объявления."""
    if not attr_ids:
        return
    ids_sql = ', '.join(str(int(i)) for i in attr_ids)
    rows = await query_db(f"""
        SELECT id FROM provider_attr_types
        WHERE id IN ({ids_sql})
          AND category_id = {fit_to_sql(category_id)}
    """)
    found = {r['id'] for r in rows}
    missing = set(attr_ids) - found
    if missing:
        raise WarnException(400, f'Неизвестные атрибуты для этой категории: {sorted(missing)}')


async def _replace_attrs(provider_id: int, attr_ids: List[int]) -> None:
    await query_db(f"DELETE FROM provider_attr_links WHERE provider_id = {fit_to_sql(provider_id)}")
    for aid in attr_ids:
        await query_db(f"""
            INSERT INTO provider_attr_links (provider_id, attr_id)
            VALUES ({fit_to_sql(provider_id)}, {fit_to_sql(aid)})
        """)


async def _provider_photos(provider_id: int) -> List[dict]:
    return await query_db(f"""
        SELECT id, file_path, thumb_path, sort_order
        FROM provider_photos
        WHERE provider_id = {fit_to_sql(provider_id)}
        ORDER BY sort_order, id
    """)


async def _provider_attrs(provider_id: int) -> List[dict]:
    return await query_db(f"""
        SELECT a.id, a.code, a.name_ru, a.name_kz, a.icon
        FROM provider_attr_links pal
        JOIN provider_attr_types a ON a.id = pal.attr_id
        WHERE pal.provider_id = {fit_to_sql(provider_id)}
        ORDER BY a.sort_order, a.id
    """)


async def _provider_items(provider_id: int) -> List[dict]:
    return await items_of(provider_id)


async def replace_service_cities(provider_id: int, city_ids: List[int]) -> None:
    ids = sorted({int(i) for i in city_ids})
    if ids:
        found = await query_db(f"SELECT id FROM cities WHERE id IN ({', '.join(map(str, ids))})")
        if len(found) != len(ids):
            raise WarnException(400, 'Город не найден в справочнике')
    await query_db(f"DELETE FROM provider_service_cities WHERE provider_id = {fit_to_sql(provider_id)}")
    if ids:
        values = ', '.join(f"({fit_to_sql(provider_id)}, {i})" for i in ids)
        await query_db(f"INSERT INTO provider_service_cities (provider_id, city_id) VALUES {values}")


async def _owner_payload(provider_row: dict) -> dict:
    """Профиль целиком — владельцу: каталог, магазины, города услуг, фото."""
    pid = provider_row['id']
    result = _provider_public(provider_row)
    result['photos'] = await _provider_photos(pid)
    result['attrs'] = await _provider_attrs(pid)
    result['items'] = await _provider_items(pid)
    result['works'] = await provider_works(pid)
    result['stores'] = await stores_of(pid)
    result['service_cities'] = await service_cities_of(pid)
    result['verification'] = await _verification(pid)
    return result


async def _verification(provider_id: int) -> dict:
    rows = await query_db(f"""
        SELECT bin, verify_requested_at, verified_at FROM providers
        WHERE id = {fit_to_sql(provider_id)}
    """)
    r = rows[0] if rows else {}
    return {
        'bin': r.get('bin'),
        'requested_at': r.get('verify_requested_at'),
        'verified_at': r.get('verified_at'),
    }


def _provider_public(row: dict) -> dict:
    return {
        'id': row['id'],
        'guid': row['guid'],
        'category_id': row['category_id'],
        'city_id': row['city_id'],
        'name': row['name'],
        'description': row['description'],
        'phone': row['phone'],
        'address': row['address'],
        'latitude': float(row['latitude']) if row['latitude'] is not None else None,
        'longitude': float(row['longitude']) if row['longitude'] is not None else None,
        'price_from': row['price_from'],
        'price_unit': row['price_unit'],
        'is_active': row['is_active'],
        'socials': socials_of(row),
        'created_at': row['created_at'],
        'updated_at': row['updated_at'],
    }


# -------------------------------------------------------------------------
# Роуты — CRUD
# -------------------------------------------------------------------------

@router.get('/my')
async def my_providers(user=Depends(auth_user)):
    providers = await query_db(f"""
        SELECT p.id, p.guid, p.category_id, p.city_id, p.name, p.description,
               p.phone, p.address, p.latitude, p.longitude, p.price_from, p.price_unit,
               p.is_active, p.created_at, p.updated_at,
               p.verified_at, {socials_select('p')},
               cat.code AS category_code, cat.kind AS category_kind,
               cat.name_ru AS category_name_ru,
               cat.name_kz AS category_name_kz
        FROM providers p
        LEFT JOIN categories cat ON cat.id = p.category_id
        WHERE p.owner_id = {fit_to_sql(user['id'])}
        ORDER BY p.id DESC
    """)
    if not providers:
        return {'items': []}

    ids = [p['id'] for p in providers]
    ids_sql = ', '.join(str(i) for i in ids)
    thumbs = await query_db(f"""
        SELECT DISTINCT ON (provider_id) provider_id, thumb_path
        FROM provider_photos
        WHERE provider_id IN ({ids_sql})
        ORDER BY provider_id, sort_order, id
    """)
    thumb_by_provider = {t['provider_id']: t['thumb_path'] for t in thumbs}
    counts = await query_db(f"""
        SELECT provider_id, COUNT(*)::int AS n,
               COUNT(*) FILTER (WHERE is_published)::int AS published
        FROM provider_items
        WHERE provider_id IN ({ids_sql})
        GROUP BY provider_id
    """)
    count_by_provider = {c['provider_id']: c['n'] for c in counts}
    published_by_provider = {c['provider_id']: c['published'] for c in counts}

    items = []
    for p in providers:
        item = _provider_public(p)
        item['category'] = {
            'id': p['category_id'],
            'code': p['category_code'],
            'kind': p['category_kind'],
            'name_ru': p['category_name_ru'],
            'name_kz': p['category_name_kz'],
        } if p['category_id'] else None
        item['main_thumb'] = thumb_by_provider.get(p['id'])
        item['items_count'] = count_by_provider.get(p['id'], 0)
        item['published_count'] = published_by_provider.get(p['id'], 0)
        item['verified'] = p['verified_at'] is not None
        items.append(item)
    return {'items': items}


@router.post('')
async def create_provider(body: ProviderCreateBody, user=Depends(auth_user)):
    exists = await query_db(f"SELECT guid FROM providers WHERE owner_id = {fit_to_sql(user['id'])}")
    if exists:
        raise WarnException(400, 'Профиль продавца у вас уже есть — товары и услуги добавляйте в его каталог')
    if body.category_id is not None and not await _category_exists(body.category_id):
        raise WarnException(400, 'Категория не найдена в справочнике')
    if not await _city_exists(body.city_id):
        raise WarnException(400, 'Город не найден в справочнике')
    if body.category_id is not None:
        await _validate_attrs(body.attr_ids, body.category_id)

    now = get_timestamp_now()
    guid = new_guid()
    rows = await query_db(f"""
        INSERT INTO providers (
            guid, owner_id, category_id, city_id, name, description,
            phone, address, latitude, longitude, price_from, price_unit,
            is_active, created_at, updated_at
        )
        VALUES (
            {fit_to_sql(guid)},
            {fit_to_sql(user['id'])},
            {fit_to_sql(body.category_id)},
            {fit_to_sql(body.city_id)},
            {fit_to_sql(body.name)},
            {fit_to_sql(body.description)},
            {fit_to_sql(body.phone)},
            {fit_to_sql(body.address)},
            {fit_to_sql(body.latitude)},
            {fit_to_sql(body.longitude)},
            {fit_to_sql(body.price_from)},
            {fit_to_sql(body.price_unit)},
            true,
            {fit_to_sql(now)},
            {fit_to_sql(now)}
        )
        RETURNING id, guid, category_id, city_id, name, description,
                  phone, address, latitude, longitude, price_from, price_unit,
                  is_active, created_at, updated_at, {socials_select('providers')}
    """)
    provider = rows[0]
    social_sets = _socials_sql(body.socials)
    if social_sets:
        provider = (await query_db(f"""
            UPDATE providers SET {', '.join(social_sets)}
            WHERE id = {fit_to_sql(provider['id'])}
            RETURNING id, guid, category_id, city_id, name, description,
                      phone, address, latitude, longitude, price_from, price_unit,
                      is_active, created_at, updated_at, {socials_select('providers')}
        """))[0]
    if body.category_id is not None:
        await _replace_attrs(provider['id'], body.attr_ids)
    await replace_service_cities(provider['id'], body.service_city_ids)
    # Профиль продавца запускает пробный период.
    await start_trial(user['id'])
    return {'provider': await _owner_payload(provider)}


@router.get('/{guid}')
async def get_provider(guid: str, user=Depends(auth_user)):
    provider = await require_provider_owner(guid, user)
    return {'provider': await _owner_payload(provider)}


@router.patch('/{guid}')
async def patch_provider(guid: str, body: ProviderPatchBody, user=Depends(auth_user)):
    provider = await require_provider_owner(guid, user)

    refuse_publish_if_hidden(provider, body.is_active)

    # Категория, относительно которой валидируем атрибуты (новая или текущая)
    target_category = body.category_id if body.category_id is not None else provider['category_id']

    updates = []
    if body.category_id is not None:
        if not await _category_exists(body.category_id):
            raise WarnException(400, 'Категория не найдена в справочнике')
        updates.append(f"category_id = {fit_to_sql(body.category_id)}")
    if body.city_id is not None:
        if not await _city_exists(body.city_id):
            raise WarnException(400, 'Город не найден в справочнике')
        updates.append(f"city_id = {fit_to_sql(body.city_id)}")
    if body.name is not None:
        updates.append(f"name = {fit_to_sql(body.name)}")
    if body.description is not None:
        updates.append(f"description = {fit_to_sql(body.description)}")
    if body.phone is not None:
        updates.append(f"phone = {fit_to_sql(body.phone)}")
    if body.address is not None:
        updates.append(f"address = {fit_to_sql(body.address or None)}")
    if body.latitude is not None:
        updates.append(f"latitude = {fit_to_sql(body.latitude)}")
    if body.longitude is not None:
        updates.append(f"longitude = {fit_to_sql(body.longitude)}")
    if body.price_from is not None:
        updates.append(f"price_from = {fit_to_sql(body.price_from)}")
    if body.price_unit is not None:
        updates.append(f"price_unit = {fit_to_sql(body.price_unit)}")
    if body.is_active is not None:
        updates.append(publish_sql(body.is_active))
    updates.extend(_socials_sql(body.socials))

    if body.attr_ids is not None and target_category is not None:
        await _validate_attrs(body.attr_ids, target_category)
        await _replace_attrs(provider['id'], body.attr_ids)
    if body.service_city_ids is not None:
        await replace_service_cities(provider['id'], body.service_city_ids)

    if not updates and body.attr_ids is None and body.service_city_ids is None:
        raise WarnException(400, 'Нет полей для обновления')

    if updates:
        updates.append(f"updated_at = {fit_to_sql(get_timestamp_now())}")
        set_clause = ', '.join(updates)
        await query_db(f"""
            UPDATE providers SET {set_clause}
            WHERE id = {fit_to_sql(provider['id'])}
        """)

    fresh = await query_db(f"""
        SELECT id, guid, category_id, city_id, name, description,
               phone, address, latitude, longitude, price_from, price_unit,
               is_active, created_at, updated_at, {socials_select('providers')}
        FROM providers WHERE id = {fit_to_sql(provider['id'])}
    """)
    return {'provider': await _owner_payload(fresh[0])}


@router.delete('/{guid}')
async def delete_provider(guid: str, user=Depends(auth_user)):
    """Жёсткий DELETE. Каскад по FK; файлы фото удаляем с диска вручную."""
    provider = await require_provider_owner(guid, user)

    # Заявки и отзывы ссылаются на объявление: их история нужна и клиентам.
    # Раньше удаление такого объявления падало с ошибкой сервера.
    has_bookings = await query_db(f"""
        SELECT 1 AS x FROM bookings WHERE provider_id = {fit_to_sql(provider['id'])} LIMIT 1
    """)
    if has_bookings:
        raise WarnException(400, 'У профиля уже есть заявки, поэтому удалить его нельзя. '
                                 'Скройте его от клиентов — они перестанут его видеть')

    photos = await query_db(f"""
        SELECT file_path, thumb_path FROM provider_photos
        WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    await query_db(f"DELETE FROM providers WHERE id = {fit_to_sql(provider['id'])}")

    for p in photos:
        delete_photo_files(p['file_path'], p['thumb_path'])
    # Фото каталога и портфолио лежат в той же папке: убираем её целиком.
    shutil.rmtree(_uploads_root() / 'providers' / str(provider['id']), ignore_errors=True)
    return {'deleted': True}


# -------------------------------------------------------------------------
# Роуты — фото
# -------------------------------------------------------------------------

@router.post('/{guid}/photos')
async def upload_photos(
    guid: str,
    files: List[UploadFile] = File(...),
    user=Depends(auth_user),
):
    provider = await require_provider_owner(guid, user)

    if not files:
        raise WarnException(400, 'Нет файлов для загрузки')

    existing = await query_db(f"""
        SELECT COUNT(*)::int AS n,
               COALESCE(MAX(sort_order), -1)::int AS max_order
        FROM provider_photos WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    existing_count = existing[0]['n']
    next_order = existing[0]['max_order'] + 1

    limit = 20
    if existing_count + len(files) > limit:
        raise WarnException(
            400,
            f'Превышен лимит фото: {limit}. Уже загружено {existing_count}, '
            f'в запросе {len(files)}'
        )

    now = get_timestamp_now()
    created = []
    for upload in files:
        content = await upload.read()
        file_path, thumb_path = await save_provider_photo(
            provider_id=provider['id'],
            filename=upload.filename or 'photo',
            content=content,
        )
        rows = await query_db(f"""
            INSERT INTO provider_photos (provider_id, file_path, thumb_path, sort_order, created_at)
            VALUES (
                {fit_to_sql(provider['id'])},
                {fit_to_sql(file_path)},
                {fit_to_sql(thumb_path)},
                {fit_to_sql(next_order)},
                {fit_to_sql(now)}
            )
            RETURNING id, file_path, thumb_path, sort_order
        """)
        created.append(rows[0])
        next_order += 1

    return {'items': created}


@router.delete('/photos/{photo_id}')
async def delete_photo(photo_id: int, user=Depends(auth_user)):
    rows = await query_db(f"""
        SELECT pp.id, pp.provider_id, pp.file_path, pp.thumb_path,
               p.owner_id
        FROM provider_photos pp
        JOIN providers p ON p.id = pp.provider_id
        WHERE pp.id = {fit_to_sql(photo_id)}
    """)
    if not rows:
        raise WarnException(404, 'Фото не найдено')
    photo = rows[0]
    if photo['owner_id'] != user['id']:
        raise WarnException(403, 'Недостаточно прав')

    await query_db(f"DELETE FROM provider_photos WHERE id = {fit_to_sql(photo_id)}")
    delete_photo_files(photo['file_path'], photo['thumb_path'])
    return {'deleted': True}


@router.patch('/{guid}/photos/order')
async def reorder_photos(guid: str, body: PhotoOrderBody, user=Depends(auth_user)):
    provider = await require_provider_owner(guid, user)

    existing = await query_db(f"""
        SELECT id FROM provider_photos WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    existing_ids = {r['id'] for r in existing}
    requested_ids = set(body.photo_ids)

    if requested_ids != existing_ids:
        raise WarnException(400, 'Список photo_ids должен содержать ВСЕ id текущих фото')

    for order, pid in enumerate(body.photo_ids):
        await query_db(f"""
            UPDATE provider_photos SET sort_order = {fit_to_sql(order)}
            WHERE id = {fit_to_sql(pid)}
        """)

    photos = await _provider_photos(provider['id'])
    return {'items': photos}


# -------------------------------------------------------------------------
# Роуты — прайс
# -------------------------------------------------------------------------

@router.post('/{guid}/items/photo')
async def upload_item_photo(guid: str, file: UploadFile = File(...), user=Depends(auth_user)):
    """
    Фото позиции каталога. Ответ — пути, которые приложение кладёт в позицию
    и присылает с прайсом (PUT /providers/{guid}/items). Фото, которое так и
    не попало в сохранённый прайс, удалится вместе с объявлением.
    """
    provider = await require_provider_owner(guid, user)
    content = await file.read()
    file_path, thumb_path = await save_provider_photo(
        provider_id=provider['id'],
        filename=file.filename or 'photo',
        content=content,
    )
    return {'photo_path': file_path, 'thumb_path': thumb_path}


@router.put('/{guid}/items')
async def replace_items(guid: str, body: PriceItemsBody, user=Depends(auth_user)):
    """
    Прайс сохраняется целиком: приложение редактирует список у себя и
    присылает его весь. Порядок в списке — порядок показа.
    """
    provider = await require_provider_owner(guid, user)
    for it in body.items:
        if not (provider_photo_path_ok(provider['id'], it.photo_path)
                and provider_photo_path_ok(provider['id'], it.thumb_path)):
            raise WarnException(400, 'Фото позиции не найдено — загрузите его заново')
        # Фото без превью (или наоборот) показать нечем: оба или ничего.
        if (it.photo_path is None) != (it.thumb_path is None):
            raise WarnException(400, 'Фото позиции не найдено — загрузите его заново')

    # Вид, категория и магазины — до записи: ошибка в одной позиции не
    # должна оставить каталог сохранённым наполовину.
    resolved = []
    for it in body.items:
        kind, category_id = await resolve_kind_category(it.kind, it.category_id)
        store_ids = await store_ids_for(provider['id'], it.store_guids)
        resolved.append((it, kind, category_id, store_ids))

    existing = await query_db(f"""
        SELECT id, guid, photo_path, thumb_path FROM provider_items
        WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    by_guid = {r['guid']: r for r in existing}
    old_photos = [r for r in existing if r['photo_path']]
    now = get_timestamp_now()
    kept_ids = set()
    # Позиции с guid правятся на месте, а не пересоздаются: так у них
    # остаются наличие в магазинах, ссылки в заявках и guid в приложении.
    async with transaction() as tx:
        for order, (it, kind, category_id, store_ids) in enumerate(resolved):
            fields = (
                f"name = {fit_to_sql(it.name)}, unit = {fit_to_sql(it.unit)}, "
                f"price = {fit_to_sql(it.price)}, description = {fit_to_sql(it.description)}, "
                f"photo_path = {fit_to_sql(it.photo_path)}, thumb_path = {fit_to_sql(it.thumb_path)}, "
                f"is_published = {fit_to_sql(it.is_published)}, kind = {fit_to_sql(kind)}, "
                f"category_id = {fit_to_sql(category_id)}, sort_order = {fit_to_sql(order)}, "
                f"updated_at = {fit_to_sql(now)}"
            )
            old = by_guid.get((it.guid or '').lower())
            if old and old['id'] not in kept_ids:
                await tx.query(f"UPDATE provider_items SET {fields} WHERE id = {fit_to_sql(old['id'])}")
                item_id = old['id']
            else:
                rows = await tx.query(f"""
                    INSERT INTO provider_items
                        (guid, provider_id, name, unit, price, description, photo_path, thumb_path,
                         is_published, kind, category_id, sort_order, created_at, updated_at)
                    VALUES ({fit_to_sql(new_guid())}, {fit_to_sql(provider['id'])}, {fit_to_sql(it.name)},
                            {fit_to_sql(it.unit)}, {fit_to_sql(it.price)}, {fit_to_sql(it.description)},
                            {fit_to_sql(it.photo_path)}, {fit_to_sql(it.thumb_path)},
                            {fit_to_sql(it.is_published)}, {fit_to_sql(kind)}, {fit_to_sql(category_id)},
                            {fit_to_sql(order)}, {fit_to_sql(now)}, {fit_to_sql(now)})
                    RETURNING id
                """)
                item_id = rows[0]['id']
            kept_ids.add(item_id)
            # Список магазинов не прислали (старый клиент) — наличие не трогаем.
            if it.store_guids is not None or kind != 'material':
                await set_item_stores(item_id, kind, store_ids, tx)
        gone = [r['id'] for r in existing if r['id'] not in kept_ids]
        if gone:
            await tx.query(f"DELETE FROM provider_items WHERE id = ANY({fit_to_sql(gone)})")
        await recompute_ranks(provider['id'], tx)
        await tx.query(f"""
            UPDATE providers SET updated_at = {fit_to_sql(now)}
            WHERE id = {fit_to_sql(provider['id'])}
        """)

    # Фото, которые ушли из прайса, больше нигде не показываются. Путь из
    # галереи объявления тоже проходит проверку папки — его не трогаем.
    kept = {it.photo_path for it in body.items if it.photo_path}
    gallery = await query_db(f"""
        SELECT file_path FROM provider_photos WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    kept |= {g['file_path'] for g in gallery}
    for p in old_photos:
        if p['photo_path'] not in kept:
            delete_photo_files(p['photo_path'], p['thumb_path'])
    return {'items': await _provider_items(provider['id'])}


@router.post('/{guid}/verification')
async def request_verification(guid: str, body: VerificationBody, user=Depends(auth_user)):
    """
    Продавец присылает БИН (компания) или ИИН (ИП, самозанятый) на проверку.
    Админ сверяет его с реестром и ставит «Проверенный». Новый номер снимает
    прежнюю проверку: сверяли другой.
    """
    provider = await require_provider_owner(guid, user)
    now = get_timestamp_now()
    await query_db(f"""
        UPDATE providers
           SET verified_at = CASE WHEN bin IS NOT DISTINCT FROM {fit_to_sql(body.bin)}
                                  THEN verified_at ELSE null END,
               bin = {fit_to_sql(body.bin)},
               verify_requested_at = {fit_to_sql(now)},
               updated_at = {fit_to_sql(now)}
         WHERE id = {fit_to_sql(provider['id'])}
    """)
    return {'verification': await _verification(provider['id'])}
