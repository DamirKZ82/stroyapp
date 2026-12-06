"""
Каталог продавца: позиции (товары и услуги), магазины, города услуг.

Общее для правки владельцем (routers/r23_providers.py, routers/r27_seller.py)
и для показа клиентам (routers/r22_search.py).

Позиция — товар (kind = 'material') или услуга ('service') со своей
категорией. Товар есть в наличии в отмеченных магазинах продавца
(item_stores); услуга оказывается во всех городах услуг продавца
(provider_service_cities). Цена одна на все магазины.
"""
from typing import Dict, List, Optional

from connections.connect_postgres import query_db
from libs.common import fit_to_sql


KINDS = ('material', 'service')


def city_match_sql(pi: str, city_sql: str) -> str:
    """
    Позиция доступна в городе: товар — есть в магазине этого города,
    услуга — продавец работает в этом городе.
    """
    return f"""(
        ({pi}.kind = 'material' AND EXISTS (
            SELECT 1 FROM item_stores ist JOIN seller_stores ss ON ss.id = ist.store_id
            WHERE ist.item_id = {pi}.id AND ss.city_id = {city_sql}))
        OR ({pi}.kind = 'service' AND EXISTS (
            SELECT 1 FROM provider_service_cities psc
            WHERE psc.provider_id = {pi}.provider_id AND psc.city_id = {city_sql}))
    )"""


async def recompute_ranks(provider_id: int, tx=None) -> None:
    """
    Порядок подряд с нуля и номер среди опубликованных (visible_rank) — по
    нему тариф решает, сколько позиций видно клиентам (libs/plans.py).
    """
    run = tx.query if tx is not None else query_db
    pid = fit_to_sql(provider_id)
    await run(f"""
        UPDATE provider_items pi SET sort_order = x.rn - 1,
               visible_rank = CASE WHEN pi.is_published THEN x.vr - 1 END
          FROM (SELECT id,
                       ROW_NUMBER() OVER (ORDER BY sort_order, id) AS rn,
                       ROW_NUMBER() OVER (PARTITION BY is_published ORDER BY sort_order, id) AS vr
                  FROM provider_items WHERE provider_id = {pid}) x
         WHERE x.id = pi.id
    """)


async def stores_of(provider_id: int) -> List[dict]:
    rows = await query_db(f"""
        SELECT s.guid, s.city_id, c.name_ru AS city_name_ru, c.name_kz AS city_name_kz,
               s.name, s.address, s.latitude, s.longitude, s.phone, s.hours, s.sort_order
        FROM seller_stores s
        JOIN cities c ON c.id = s.city_id
        WHERE s.provider_id = {fit_to_sql(provider_id)}
        ORDER BY s.sort_order, s.id
    """)
    return [{
        'guid': r['guid'],
        'city': {'id': r['city_id'], 'name_ru': r['city_name_ru'], 'name_kz': r['city_name_kz']},
        'name': r['name'],
        'address': r['address'],
        'latitude': float(r['latitude']) if r['latitude'] is not None else None,
        'longitude': float(r['longitude']) if r['longitude'] is not None else None,
        'phone': r['phone'],
        'hours': r['hours'],
    } for r in rows]


async def service_cities_of(provider_id: int) -> List[dict]:
    return await query_db(f"""
        SELECT c.id, c.name_ru, c.name_kz
        FROM provider_service_cities psc
        JOIN cities c ON c.id = psc.city_id
        WHERE psc.provider_id = {fit_to_sql(provider_id)}
        ORDER BY c.name_ru
    """)


async def store_guids_by_item(item_ids: List[int]) -> Dict[int, List[str]]:
    if not item_ids:
        return {}
    ids_sql = ', '.join(str(int(i)) for i in item_ids)
    rows = await query_db(f"""
        SELECT ist.item_id, s.guid
        FROM item_stores ist JOIN seller_stores s ON s.id = ist.store_id
        WHERE ist.item_id IN ({ids_sql})
        ORDER BY s.sort_order, s.id
    """)
    out: Dict[int, List[str]] = {}
    for r in rows:
        out.setdefault(r['item_id'], []).append(r['guid'])
    return out


ITEM_COLUMNS = """pi.id, pi.guid, pi.name, pi.unit, pi.price, pi.description,
               pi.photo_path, pi.thumb_path, pi.is_published, pi.sort_order,
               pi.kind, pi.category_id,
               cat.name_ru AS category_name_ru, cat.name_kz AS category_name_kz"""


def item_public(row: dict, store_guids: Optional[List[str]]) -> dict:
    return {
        'guid': row['guid'],
        'name': row['name'],
        'unit': row['unit'],
        'price': row['price'],
        'description': row['description'],
        'photo_path': row['photo_path'],
        'thumb_path': row['thumb_path'],
        'is_published': row['is_published'],
        'sort_order': row['sort_order'],
        'kind': row['kind'],
        'category_id': row['category_id'],
        'category': ({'id': row['category_id'], 'name_ru': row['category_name_ru'],
                      'name_kz': row['category_name_kz']} if row['category_id'] else None),
        'store_guids': store_guids or [],
    }


async def items_of(provider_id: int, extra_where: str = '') -> List[dict]:
    rows = await query_db(f"""
        SELECT {ITEM_COLUMNS}
        FROM provider_items pi
        JOIN providers p ON p.id = pi.provider_id
        LEFT JOIN categories cat ON cat.id = pi.category_id
        WHERE pi.provider_id = {fit_to_sql(provider_id)} {extra_where}
        ORDER BY pi.sort_order, pi.id
    """)
    stores = await store_guids_by_item([r['id'] for r in rows])
    return [item_public(r, stores.get(r['id'])) for r in rows]


async def resolve_kind_category(kind: Optional[str], category_id: Optional[int]) -> tuple:
    """
    Вид и категория позиции. Категория задаёт вид; вид без категории можно
    (позиция «без категории» ищется только по названию). Без обоих — товар.
    """
    from handlers.h01_errors import WarnException
    if category_id is not None:
        rows = await query_db(f"SELECT kind FROM categories WHERE id = {fit_to_sql(category_id)}")
        if not rows:
            raise WarnException(400, 'Категория не найдена в справочнике')
        cat_kind = rows[0]['kind']
        if kind is not None and kind != cat_kind:
            raise WarnException(400, 'Категория не подходит: товар — в категории товаров, услуга — в категории услуг')
        return cat_kind, category_id
    return kind or 'material', None


async def store_ids_for(provider_id: int, guids: Optional[List[str]]) -> List[int]:
    """id магазинов продавца по guid; чужой или неизвестный магазин — отказ."""
    from handlers.h01_errors import WarnException
    if not guids:
        return []
    wanted = sorted({g.lower() for g in guids})
    rows = await query_db(f"""
        SELECT id, guid FROM seller_stores
        WHERE provider_id = {fit_to_sql(provider_id)} AND guid = ANY({fit_to_sql(wanted)})
    """)
    if len(rows) != len(wanted):
        raise WarnException(400, 'Магазин не найден — обновите страницу')
    return [r['id'] for r in rows]


async def set_item_stores(item_id: int, kind: str, store_ids: List[int], tx=None) -> None:
    run = tx.query if tx is not None else query_db
    await run(f"DELETE FROM item_stores WHERE item_id = {fit_to_sql(item_id)}")
    # Наличие в магазинах — только у товаров: услуга привязана к городам.
    if kind == 'material' and store_ids:
        values = ', '.join(f"({fit_to_sql(item_id)}, {int(s)})" for s in store_ids)
        await run(f"INSERT INTO item_stores (item_id, store_id) VALUES {values} ON CONFLICT DO NOTHING")
