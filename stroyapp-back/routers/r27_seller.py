"""
Магазины продавца и позиции каталога по одной.

    POST   /providers/{guid}/stores     — добавить магазин (точку продаж)
    PATCH  /stores/{store_guid}         — изменить
    DELETE /stores/{store_guid}         — удалить (товары просто перестают в нём числиться)

    POST   /providers/{guid}/catalog    — добавить позицию (товар или услугу)
    PATCH  /catalog/{item_guid}         — изменить позицию
    DELETE /catalog/{item_guid}         — удалить позицию

Весь каталог разом — PUT /providers/{guid}/items (кабинет, вставка из
Excel). Приложение правит по одной позиции: так не нужно гонять весь список
ради одной цены. Города услуг — поле service_city_ids профиля (PATCH /providers/{guid}).
"""
from typing import List, Optional

from fastapi import APIRouter, Depends
from pydantic import BaseModel, field_validator

from config import config
from connections.connect_postgres import query_db
from handlers.h01_errors import WarnException
from handlers.h03_auth import auth_user
from libs.catalog import (
    KINDS, items_of, recompute_ranks, resolve_kind_category, set_item_stores, store_ids_for, stores_of,
)
from libs.common import fit_to_sql, new_guid
from libs.date import get_timestamp_now
from libs.ownership import require_provider_owner
from libs.photos import delete_photo_files
from libs.showcase import provider_photo_path_ok
from libs.text_filter import Clean
from libs.units import UNIT_CODES


router = APIRouter()

STORES_LIMIT = 50
ITEMS_LIMIT = config['plans']['pro_items']


def _opt_text(val: Optional[str], limit: int, label: str) -> Optional[str]:
    if val is None:
        return None
    val = val.strip()
    if len(val) > limit:
        raise ValueError(f'{label} не должно быть длиннее {limit} символов')
    return val


class StoreBody(BaseModel):
    city_id: Optional[int] = None
    name: Optional[Clean] = None
    address: Optional[Clean] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    phone: Optional[Clean] = None
    hours: Optional[Clean] = None

    @field_validator('name')
    @classmethod
    def name_ok(cls, v):
        return _opt_text(v, 200, 'Название')

    @field_validator('address')
    @classmethod
    def address_ok(cls, v):
        return _opt_text(v, 500, 'Адрес')

    @field_validator('phone')
    @classmethod
    def phone_ok(cls, v):
        return _opt_text(v, 20, 'Телефон')

    @field_validator('hours')
    @classmethod
    def hours_ok(cls, v):
        return _opt_text(v, 200, 'Часы работы')

    @field_validator('latitude')
    @classmethod
    def lat_ok(cls, v):
        if v is not None and not (-90 <= v <= 90):
            raise ValueError('Широта должна быть в диапазоне [-90, 90]')
        return v

    @field_validator('longitude')
    @classmethod
    def lng_ok(cls, v):
        if v is not None and not (-180 <= v <= 180):
            raise ValueError('Долгота должна быть в диапазоне [-180, 180]')
        return v


class ItemBody(BaseModel):
    name: Optional[Clean] = None
    unit: Optional[str] = None
    price: Optional[int] = None
    description: Optional[Clean] = None
    photo_path: Optional[str] = None
    thumb_path: Optional[str] = None
    is_published: Optional[bool] = None
    kind: Optional[str] = None
    category_id: Optional[int] = None
    store_guids: Optional[List[str]] = None

    @field_validator('name')
    @classmethod
    def name_ok(cls, v):
        if v is None:
            return None
        v = ' '.join(v.split())
        if not v:
            raise ValueError('Название позиции не может быть пустым')
        if len(v) > 200:
            raise ValueError('Название позиции не должно быть длиннее 200 символов')
        return v

    @field_validator('unit')
    @classmethod
    def unit_ok(cls, v):
        if v is not None and v not in UNIT_CODES:
            raise ValueError(f'unit должен быть одним из: {sorted(UNIT_CODES)}')
        return v

    @field_validator('price')
    @classmethod
    def price_ok(cls, v):
        if v is not None and not (0 <= v <= 1_000_000_000):
            raise ValueError('Некорректная цена')
        return v

    @field_validator('description')
    @classmethod
    def description_ok(cls, v):
        return _opt_text(v, 1000, 'Описание позиции')

    @field_validator('kind')
    @classmethod
    def kind_ok(cls, v):
        if v is not None and v not in KINDS:
            raise ValueError(f'kind должен быть одним из: {list(KINDS)}')
        return v


async def _city_ok(city_id: int) -> None:
    if not await query_db(f"SELECT 1 AS x FROM cities WHERE id = {fit_to_sql(city_id)}"):
        raise WarnException(400, 'Город не найден в справочнике')


async def _store_of_owner(store_guid: str, user: dict) -> dict:
    rows = await query_db(f"""
        SELECT s.id, s.provider_id, p.owner_id
        FROM seller_stores s JOIN providers p ON p.id = s.provider_id
        WHERE s.guid = {fit_to_sql(store_guid.lower())}
    """)
    if not rows:
        raise WarnException(404, 'Магазин не найден')
    if rows[0]['owner_id'] != user['id']:
        raise WarnException(403, 'Недостаточно прав')
    return rows[0]


async def _item_of_owner(item_guid: str, user: dict) -> dict:
    rows = await query_db(f"""
        SELECT pi.id, pi.provider_id, pi.kind, pi.category_id, pi.photo_path, pi.thumb_path,
               p.owner_id
        FROM provider_items pi JOIN providers p ON p.id = pi.provider_id
        WHERE pi.guid = {fit_to_sql(item_guid.lower())}
    """)
    if not rows:
        raise WarnException(404, 'Позиция не найдена')
    if rows[0]['owner_id'] != user['id']:
        raise WarnException(403, 'Недостаточно прав')
    return rows[0]


def _check_photo(provider_id: int, body: ItemBody) -> None:
    if 'photo_path' not in body.model_fields_set and 'thumb_path' not in body.model_fields_set:
        return
    if not (provider_photo_path_ok(provider_id, body.photo_path)
            and provider_photo_path_ok(provider_id, body.thumb_path)) \
            or (body.photo_path is None) != (body.thumb_path is None):
        raise WarnException(400, 'Фото позиции не найдено — загрузите его заново')


async def _touch(provider_id: int) -> None:
    await query_db(f"""
        UPDATE providers SET updated_at = {fit_to_sql(get_timestamp_now())}
        WHERE id = {fit_to_sql(provider_id)}
    """)


async def _one_item(provider_id: int, item_id: int) -> dict:
    items = await items_of(provider_id, f"AND pi.id = {fit_to_sql(item_id)}")
    return items[0]


# -------------------------------------------------------------------------
# Магазины
# -------------------------------------------------------------------------

@router.post('/providers/{guid}/stores')
async def create_store(guid: str, body: StoreBody, user=Depends(auth_user)):
    provider = await require_provider_owner(guid, user)
    if body.city_id is None:
        raise WarnException(400, 'Укажите город магазина')
    await _city_ok(body.city_id)
    if not body.address:
        raise WarnException(400, 'Укажите адрес магазина')
    stat = await query_db(f"""
        SELECT COUNT(*)::int AS n, COALESCE(MAX(sort_order), -1)::int AS m
        FROM seller_stores WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    if stat[0]['n'] >= STORES_LIMIT:
        raise WarnException(400, f'Магазинов не больше {STORES_LIMIT}')
    now = get_timestamp_now()
    store_guid = new_guid()
    await query_db(f"""
        INSERT INTO seller_stores (guid, provider_id, city_id, name, address, latitude, longitude,
                                   phone, hours, sort_order, created_at, updated_at)
        VALUES ({fit_to_sql(store_guid)}, {fit_to_sql(provider['id'])}, {fit_to_sql(body.city_id)},
                {fit_to_sql(body.name or None)}, {fit_to_sql(body.address)},
                {fit_to_sql(body.latitude)}, {fit_to_sql(body.longitude)},
                {fit_to_sql(body.phone or None)}, {fit_to_sql(body.hours or None)},
                {stat[0]['m'] + 1}, {fit_to_sql(now)}, {fit_to_sql(now)})
    """)
    await _touch(provider['id'])
    return {'guid': store_guid, 'stores': await stores_of(provider['id'])}


@router.patch('/stores/{store_guid}')
async def patch_store(store_guid: str, body: StoreBody, user=Depends(auth_user)):
    store = await _store_of_owner(store_guid, user)
    sets = []
    for field in ('city_id', 'name', 'address', 'latitude', 'longitude', 'phone', 'hours'):
        if field not in body.model_fields_set:
            continue
        val = getattr(body, field)
        if field == 'city_id':
            if val is None:
                raise WarnException(400, 'Укажите город магазина')
            await _city_ok(val)
        if field == 'address' and not val:
            raise WarnException(400, 'Укажите адрес магазина')
        if isinstance(val, str):
            val = val or None
        sets.append(f"{field} = {fit_to_sql(val)}")
    if not sets:
        raise WarnException(400, 'Нет полей для обновления')
    sets.append(f"updated_at = {fit_to_sql(get_timestamp_now())}")
    await query_db(f"UPDATE seller_stores SET {', '.join(sets)} WHERE id = {fit_to_sql(store['id'])}")
    await _touch(store['provider_id'])
    return {'stores': await stores_of(store['provider_id'])}


@router.delete('/stores/{store_guid}')
async def delete_store(store_guid: str, user=Depends(auth_user)):
    store = await _store_of_owner(store_guid, user)
    await query_db(f"DELETE FROM seller_stores WHERE id = {fit_to_sql(store['id'])}")
    await _touch(store['provider_id'])
    return {'stores': await stores_of(store['provider_id'])}


# -------------------------------------------------------------------------
# Позиции каталога по одной
# -------------------------------------------------------------------------

@router.post('/providers/{guid}/catalog')
async def create_item(guid: str, body: ItemBody, user=Depends(auth_user)):
    provider = await require_provider_owner(guid, user)
    if not body.name:
        raise WarnException(400, 'Название позиции не может быть пустым')
    if not body.unit:
        raise WarnException(400, 'Укажите единицу')
    _check_photo(provider['id'], body)
    kind, category_id = await resolve_kind_category(body.kind, body.category_id)
    store_ids = await store_ids_for(provider['id'], body.store_guids)
    stat = await query_db(f"""
        SELECT COUNT(*)::int AS n FROM provider_items WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    if stat[0]['n'] >= ITEMS_LIMIT:
        raise WarnException(400, f'В каталоге не больше {ITEMS_LIMIT} позиций')
    now = get_timestamp_now()
    published = True if body.is_published is None else body.is_published
    # Новая позиция — в конец каталога.
    rows = await query_db(f"""
        INSERT INTO provider_items (guid, provider_id, name, unit, price, description, photo_path,
                                    thumb_path, is_published, kind, category_id, sort_order,
                                    created_at, updated_at)
        VALUES ({fit_to_sql(new_guid())}, {fit_to_sql(provider['id'])}, {fit_to_sql(body.name)},
                {fit_to_sql(body.unit)}, {fit_to_sql(body.price)}, {fit_to_sql(body.description or None)},
                {fit_to_sql(body.photo_path)}, {fit_to_sql(body.thumb_path)}, {fit_to_sql(published)},
                {fit_to_sql(kind)}, {fit_to_sql(category_id)}, 1000000,
                {fit_to_sql(now)}, {fit_to_sql(now)})
        RETURNING id
    """)
    item_id = rows[0]['id']
    await set_item_stores(item_id, kind, store_ids)
    await recompute_ranks(provider['id'])
    await _touch(provider['id'])
    return {'item': await _one_item(provider['id'], item_id)}


@router.patch('/catalog/{item_guid}')
async def patch_item(item_guid: str, body: ItemBody, user=Depends(auth_user)):
    item = await _item_of_owner(item_guid, user)
    _check_photo(item['provider_id'], body)
    sent = body.model_fields_set
    sets = []
    kind = item['kind'] or 'material'
    if 'kind' in sent or 'category_id' in sent:
        kind, category_id = await resolve_kind_category(
            body.kind if 'kind' in sent else (None if 'category_id' in sent else item['kind']),
            body.category_id if 'category_id' in sent else item['category_id'],
        )
        sets += [f"kind = {fit_to_sql(kind)}", f"category_id = {fit_to_sql(category_id)}"]
    if 'name' in sent:
        if not body.name:
            raise WarnException(400, 'Название позиции не может быть пустым')
        sets.append(f"name = {fit_to_sql(body.name)}")
    if 'unit' in sent and body.unit:
        sets.append(f"unit = {fit_to_sql(body.unit)}")
    if 'price' in sent:
        sets.append(f"price = {fit_to_sql(body.price)}")
    if 'description' in sent:
        sets.append(f"description = {fit_to_sql(body.description or None)}")
    if 'photo_path' in sent or 'thumb_path' in sent:
        sets += [f"photo_path = {fit_to_sql(body.photo_path)}", f"thumb_path = {fit_to_sql(body.thumb_path)}"]
    if 'is_published' in sent and body.is_published is not None:
        sets.append(f"is_published = {fit_to_sql(body.is_published)}")
    if sets:
        sets.append(f"updated_at = {fit_to_sql(get_timestamp_now())}")
        await query_db(f"UPDATE provider_items SET {', '.join(sets)} WHERE id = {fit_to_sql(item['id'])}")
    if 'store_guids' in sent or kind != 'material':
        store_ids = await store_ids_for(item['provider_id'], body.store_guids)
        await set_item_stores(item['id'], kind, store_ids)
    # Старое фото, которое заменили или убрали, больше нигде не показывается.
    if ('photo_path' in sent and item['photo_path'] and item['photo_path'] != body.photo_path):
        gallery = await query_db(f"""
            SELECT 1 AS x FROM provider_photos WHERE file_path = {fit_to_sql(item['photo_path'])}
        """)
        if not gallery:
            delete_photo_files(item['photo_path'], item['thumb_path'])
    await recompute_ranks(item['provider_id'])
    await _touch(item['provider_id'])
    return {'item': await _one_item(item['provider_id'], item['id'])}


@router.delete('/catalog/{item_guid}')
async def delete_item(item_guid: str, user=Depends(auth_user)):
    item = await _item_of_owner(item_guid, user)
    await query_db(f"DELETE FROM provider_items WHERE id = {fit_to_sql(item['id'])}")
    if item['photo_path']:
        delete_photo_files(item['photo_path'], item['thumb_path'])
    await recompute_ranks(item['provider_id'])
    await _touch(item['provider_id'])
    return {'deleted': True}
