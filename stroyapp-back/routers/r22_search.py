"""
Поиск (публичный, без JWT): продавцы и позиции их каталогов.

Город: товар ищется среди магазинов продавца в этом городе (наличие отмечено
по магазинам), услуга — у продавцов, которые работают в этом городе.

    GET /search/providers   — продавцы с подходящими позициями
        ?kind=material|service   вид (обязателен, если не задана категория)
        &category_id=3           категория позиции
        &q=газоблок              текст: название продавца, описание, позиции
        &city_id=1
        &price_max=50000         самая низкая подходящая цена не выше
        &attr_ids=1,2            нужны ВСЕ признаки
        &sort=rating_desc|price_asc|price_desc
        &page=1&page_size=20

    GET /search/items       — позиции каталогов (сравнить цены)
        ?q=газоблок (от 2 символов; можно без него, если задан вид или категория)
        &kind=…&category_id=…&city_id=…&price_max=…
        &sort=price_asc|price_desc|rating_desc

    GET /search/providers/{guid} — карточка продавца: фото, каталог, магазины,
                                   города услуг, портфолио, соцсети

Тариф продавца (libs/plans.py) влияет на выдачу так:
    - видны только опубликованные позиции в пределах лимита тарифа;
    - при сортировке «по рейтингу» продавцы с оплаченным Pro идут первыми
      (продвижение). Сортировки по цене и сравнение цен — честные, без него;
    - verified — значок «Проверенный».
"""
from typing import Optional

from fastapi import APIRouter, Query

from connections.connect_postgres import query_db
from handlers.h01_errors import WarnException
from libs.common import fit_to_sql
from libs.date import get_timestamp_now
from libs.plans import paid_sql, verified_sql, visible_item_sql
from libs.catalog import city_match_sql, items_of, service_cities_of, stores_of
from libs.showcase import provider_works, socials_of, socials_select


router = APIRouter(prefix='/search')


ALLOWED_SORT = {'rating_desc', 'price_asc', 'price_desc'}
ALLOWED_KINDS = {'material', 'service'}

# Сколько совпавших позиций прайса показать под карточкой в списке.
MATCHED_ITEMS_MAX = 3


def _parse_id_csv(raw: Optional[str], field: str) -> list[int]:
    if not raw:
        return []
    try:
        return [int(x.strip()) for x in raw.split(',') if x.strip()]
    except ValueError:
        raise WarnException(400, f'{field} должны быть целыми числами через запятую')


def _like_pattern(q: str) -> str:
    """Подстрока для ILIKE: служебные символы шаблона экранируются."""
    q = q.strip().lower()
    q = q.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
    return f'%{q}%'


def _clean_q(q: Optional[str]) -> Optional[str]:
    if q is None:
        return None
    q = ' '.join(q.split())
    if not q:
        return None
    if len(q) > 100:
        raise WarnException(400, 'Слишком длинный запрос')
    return q


def _coord(val) -> Optional[float]:
    return float(val) if val is not None else None


async def _check_filters(
    kind: Optional[str],
    category_id: Optional[int],
    city_id: Optional[int],
) -> None:
    if kind is not None and kind not in ALLOWED_KINDS:
        raise WarnException(400, f'kind должен быть одним из: {sorted(ALLOWED_KINDS)}')
    if category_id is not None:
        cat = await query_db(f"SELECT 1 AS x FROM categories WHERE id = {fit_to_sql(category_id)}")
        if not cat:
            raise WarnException(400, 'Категория не найдена в справочнике')
    if city_id is not None:
        rows = await query_db(f"SELECT 1 AS x FROM cities WHERE id = {fit_to_sql(city_id)}")
        if not rows:
            raise WarnException(400, 'Город не найден в справочнике')


def _item_where(
    pi: str,
    kind: Optional[str],
    category_id: Optional[int],
    city_id: Optional[int],
    now: str,
) -> list[str]:
    """
    Позиция каталога видна клиенту и подходит под вид, категорию и город:
    товар — в наличии в магазине этого города, услуга — продавец там работает.
    """
    where = [visible_item_sql(pi, 'p.owner_id', now)]
    if kind is not None:
        where.append(f"{pi}.kind = {fit_to_sql(kind)}")
    if category_id is not None:
        where.append(f"{pi}.category_id = {fit_to_sql(category_id)}")
    if city_id is not None:
        where.append(city_match_sql(pi, fit_to_sql(city_id)))
    return where


def _now_sql() -> str:
    return fit_to_sql(get_timestamp_now())


_RATING_JOIN = """
    LEFT JOIN (
        SELECT provider_id,
               AVG(rating)::float AS avg_rating,
               COUNT(*)::int AS reviews_count
        FROM reviews
        GROUP BY provider_id
    ) r ON r.provider_id = p.id
"""

_MAIN_PHOTO_JOIN = """
    LEFT JOIN LATERAL (
        SELECT thumb_path, file_path
        FROM provider_photos
        WHERE provider_id = p.id
        ORDER BY sort_order, id
        LIMIT 1
    ) ph ON true
"""


def _store_join(city_id: Optional[int], kind: Optional[str]) -> str:
    """
    Первый магазин продавца — в выбранном городе, если город задан. В поиске
    услуг адрес магазина не нужен: услуга привязана к городу, а не к точке.
    """
    if kind == 'service':
        return """
    LEFT JOIN LATERAL (
        SELECT NULL::varchar AS address, NULL::numeric AS latitude,
               NULL::numeric AS longitude, 0 AS n
    ) st ON true
"""
    city_cond = f"AND s.city_id = {fit_to_sql(city_id)}" if city_id is not None else ''
    return f"""
    LEFT JOIN LATERAL (
        SELECT s.address, s.latitude, s.longitude,
               COUNT(*) OVER ()::int AS n
        FROM seller_stores s
        WHERE s.provider_id = p.id {city_cond}
        ORDER BY s.sort_order, s.id
        LIMIT 1
    ) st ON true
"""


def _city_out(r: dict) -> dict:
    return {'id': r['city_id'], 'name_ru': r['city_name_ru'], 'name_kz': r['city_name_kz']}


def _category_out(r: dict) -> Optional[dict]:
    if r.get('category_id') is None:
        return None
    return {
        'id': r['category_id'],
        'code': r['category_code'],
        'kind': r['category_kind'],
        'name_ru': r['category_name_ru'],
        'name_kz': r['category_name_kz'],
    }


# -------------------------------------------------------------------------
# Поиск продавцов
# -------------------------------------------------------------------------

@router.get('/providers')
async def search_providers(
    kind: Optional[str] = Query(None, description="'material' | 'service'"),
    category_id: Optional[int] = Query(None),
    q: Optional[str] = Query(None, description='Текст: название продавца, описание, позиции каталога'),
    city_id: Optional[int] = Query(None),
    price_max: Optional[int] = Query(None, ge=0),
    attr_ids: Optional[str] = Query(None, description='CSV: "1,2,3" — нужны ВСЕ'),
    sort: str = Query('rating_desc'),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=50),
):
    """
    Продавцы, у которых есть подходящие позиции каталога. Цена «от» — самая
    низкая среди подходящих позиций, категория — категория этой позиции.
    """
    if sort not in ALLOWED_SORT:
        raise WarnException(400, f'sort должен быть одним из: {sorted(ALLOWED_SORT)}')
    if kind is None and category_id is None:
        raise WarnException(400, 'Укажите kind или category_id')
    await _check_filters(kind, category_id, city_id)
    now = _now_sql()
    q = _clean_q(q)
    attr_list = _parse_id_csv(attr_ids, 'attr_ids')

    item_where = _item_where('pi', kind, category_id, city_id, now)
    pattern = None
    if q is not None:
        pattern = fit_to_sql(_like_pattern(q))
        # Совпало имя продавца или описание — подходит весь его каталог в
        # разделе; иначе только позиции с совпавшим названием.
        item_where.append(f"""(
            lower(pi.name) LIKE {pattern}
            OR lower(p.name) LIKE {pattern}
            OR lower(COALESCE(p.description, '')) LIKE {pattern}
        )""")
    item_where_sql = ' AND '.join(item_where)

    where = ['p.is_active = true', 'mp.n > 0']
    if price_max is not None:
        where.append(f"(mp.price IS NOT NULL AND mp.price <= {fit_to_sql(price_max)})")
    if attr_list:
        ids_sql = ', '.join(str(int(i)) for i in attr_list)
        where.append(f"""p.id IN (
            SELECT provider_id FROM provider_attr_links
            WHERE attr_id IN ({ids_sql})
            GROUP BY provider_id
            HAVING COUNT(DISTINCT attr_id) = {len(attr_list)}
        )""")
    where_sql = ' AND '.join(where)

    # Самая дешёвая подходящая позиция и сколько их всего.
    match_join = f"""
    JOIN LATERAL (
        SELECT pi.price, pi.unit, pi.category_id, COUNT(*) OVER ()::int AS n
        FROM provider_items pi
        WHERE pi.provider_id = p.id AND {item_where_sql}
        ORDER BY pi.price ASC NULLS LAST, pi.sort_order, pi.id
        LIMIT 1
    ) mp ON true
"""

    if sort == 'price_asc':
        order_by = 'mp.price ASC NULLS LAST, p.id DESC'
    elif sort == 'price_desc':
        order_by = 'mp.price DESC NULLS LAST, p.id DESC'
    else:
        # Продвижение: оплаченный Pro — выше, внутри групп — по рейтингу.
        order_by = 'promoted DESC, avg_rating DESC NULLS LAST, reviews_count DESC, p.id DESC'

    offset = (page - 1) * page_size
    city_expr = fit_to_sql(city_id) if city_id is not None else 'p.city_id'

    rows = await query_db(f"""
        SELECT
            p.id AS provider_id,
            p.guid AS provider_guid,
            p.name AS provider_name,
            p.description AS provider_description,
            st.address, st.latitude, st.longitude,
            COALESCE(st.n, 0) AS stores_in_city,
            mp.price AS price_from,
            mp.unit AS price_unit,
            mp.n AS matched_count,
            cat.id AS category_id,
            cat.code AS category_code,
            cat.kind AS category_kind,
            cat.name_ru AS category_name_ru,
            cat.name_kz AS category_name_kz,
            c.id AS city_id,
            c.name_ru AS city_name_ru,
            c.name_kz AS city_name_kz,
            ph.thumb_path AS main_thumb,
            ph.file_path AS main_photo,
            COALESCE(r.avg_rating, 0)::float AS avg_rating,
            COALESCE(r.reviews_count, 0)::int AS reviews_count,
            {paid_sql('p.owner_id', now)} AS promoted,
            {verified_sql('p', now)} AS verified
        FROM providers p
        {match_join}
        LEFT JOIN categories cat ON cat.id = mp.category_id
        JOIN cities c ON c.id = {city_expr}
        {_store_join(city_id, kind)}
        {_MAIN_PHOTO_JOIN}
        {_RATING_JOIN}
        WHERE {where_sql}
        ORDER BY {order_by}
        LIMIT {fit_to_sql(page_size)} OFFSET {fit_to_sql(offset)}
    """)

    cnt = await query_db(f"""
        SELECT COUNT(*)::int AS n
        FROM providers p
        {match_join}
        WHERE {where_sql}
    """)
    total = cnt[0]['n']

    # Совпавшие по названию позиции — одним запросом на всю страницу.
    matched: dict[int, list[dict]] = {}
    if pattern is not None and rows:
        ids_sql = ', '.join(str(int(r['provider_id'])) for r in rows)
        item_rows = await query_db(f"""
            SELECT provider_id, guid, name, unit, price
            FROM (
                SELECT pi.provider_id, pi.guid, pi.name, pi.unit, pi.price,
                       ROW_NUMBER() OVER (
                           PARTITION BY pi.provider_id
                           ORDER BY pi.price ASC NULLS LAST, pi.sort_order, pi.id
                       ) AS rn
                FROM provider_items pi
                JOIN providers p ON p.id = pi.provider_id
                WHERE pi.provider_id IN ({ids_sql})
                  AND lower(pi.name) LIKE {pattern}
                  AND {' AND '.join(_item_where('pi', kind, category_id, city_id, now))}
            ) t
            WHERE rn <= {MATCHED_ITEMS_MAX}
            ORDER BY provider_id, rn
        """)
        for it in item_rows:
            pid = it.pop('provider_id')
            matched.setdefault(pid, []).append(it)

    items = []
    for r in rows:
        items.append({
            'provider': {
                'id': r['provider_id'],
                'guid': r['provider_guid'],
                'name': r['provider_name'],
                'description': r['provider_description'],
                'address': r['address'],
                'price_from': r['price_from'],
                'price_unit': r['price_unit'],
                'latitude': _coord(r['latitude']),
                'longitude': _coord(r['longitude']),
                'verified': r['verified'],
                'stores_in_city': r['stores_in_city'],
                'matched_count': r['matched_count'],
            },
            'category': _category_out(r),
            'city': _city_out(r),
            'main_photo': r['main_photo'],
            'main_thumb': r['main_thumb'],
            'rating': {
                'avg': round(r['avg_rating'], 2),
                'count': r['reviews_count'],
            },
            'matched_items': matched.get(r['provider_id'], []),
        })

    return {
        'items': items,
        'total': total,
        'page': page,
        'page_size': page_size,
    }


# -------------------------------------------------------------------------
# Поиск позиций каталога: «где дешевле газоблок» / «сколько стоит штукатурка».
# -------------------------------------------------------------------------

@router.get('/items')
async def search_items(
    q: Optional[str] = Query(None, description='Что ищем, от 2 символов'),
    kind: Optional[str] = Query(None, description="'material' | 'service'"),
    category_id: Optional[int] = Query(None),
    city_id: Optional[int] = Query(None),
    price_max: Optional[int] = Query(None, ge=0),
    sort: str = Query('price_asc'),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=50),
):
    """
    Товары и услуги из каталогов продавцов. С городом: товары — из магазинов
    этого города (в ответе — эти магазины), услуги — от тех, кто там работает.
    """
    if sort not in ALLOWED_SORT:
        raise WarnException(400, f'sort должен быть одним из: {sorted(ALLOWED_SORT)}')
    q = _clean_q(q)
    if q is not None and len(q) < 2:
        raise WarnException(400, 'Введите хотя бы 2 символа')
    if q is None and kind is None and category_id is None:
        raise WarnException(400, 'Укажите запрос, kind или category_id')
    await _check_filters(kind, category_id, city_id)
    now = _now_sql()

    where = ['p.is_active = true'] + _item_where('pi', kind, category_id, city_id, now)
    if q is not None:
        where.append(f"lower(pi.name) LIKE {fit_to_sql(_like_pattern(q))}")
    if price_max is not None:
        where.append(f"(pi.price IS NOT NULL AND pi.price <= {fit_to_sql(price_max)})")
    where_sql = ' AND '.join(where)

    if sort == 'price_desc':
        order_by = 'pi.price DESC NULLS LAST, pi.id DESC'
    elif sort == 'rating_desc':
        order_by = 'avg_rating DESC NULLS LAST, pi.price ASC NULLS LAST, pi.id DESC'
    else:
        order_by = 'pi.price ASC NULLS LAST, pi.id DESC'

    offset = (page - 1) * page_size
    city_expr = fit_to_sql(city_id) if city_id is not None else 'p.city_id'
    rows = await query_db(f"""
        SELECT
            pi.id AS item_id, pi.guid AS item_guid, pi.name AS item_name, pi.unit, pi.price,
            pi.description AS item_description, pi.photo_path, pi.thumb_path, pi.kind,
            p.guid AS provider_guid, p.name AS provider_name,
            cat.id AS category_id, cat.code AS category_code, cat.kind AS category_kind,
            cat.name_ru AS category_name_ru, cat.name_kz AS category_name_kz,
            c.id AS city_id, c.name_ru AS city_name_ru, c.name_kz AS city_name_kz,
            ph.thumb_path AS main_thumb,
            COALESCE(r.avg_rating, 0)::float AS avg_rating,
            COALESCE(r.reviews_count, 0)::int AS reviews_count,
            {verified_sql('p', now)} AS verified
        FROM provider_items pi
        JOIN providers p ON p.id = pi.provider_id
        LEFT JOIN categories cat ON cat.id = pi.category_id
        JOIN cities c ON c.id = {city_expr}
        {_MAIN_PHOTO_JOIN}
        {_RATING_JOIN}
        WHERE {where_sql}
        ORDER BY {order_by}
        LIMIT {fit_to_sql(page_size)} OFFSET {fit_to_sql(offset)}
    """)
    cnt = await query_db(f"""
        SELECT COUNT(*)::int AS n
        FROM provider_items pi
        JOIN providers p ON p.id = pi.provider_id
        WHERE {where_sql}
    """)

    # Магазины, где товар есть (в выбранном городе, если он задан).
    stores: dict[int, list[dict]] = {}
    material_ids = [r['item_id'] for r in rows if r['kind'] == 'material']
    if material_ids:
        city_cond = f"AND s.city_id = {fit_to_sql(city_id)}" if city_id is not None else ''
        store_rows = await query_db(f"""
            SELECT ist.item_id, s.guid, s.name, s.address, s.latitude, s.longitude,
                   s.phone, s.hours, s.city_id
            FROM item_stores ist JOIN seller_stores s ON s.id = ist.store_id
            WHERE ist.item_id IN ({', '.join(str(int(i)) for i in material_ids)}) {city_cond}
            ORDER BY s.sort_order, s.id
        """)
        for s in store_rows:
            iid = s.pop('item_id')
            s['latitude'] = _coord(s['latitude'])
            s['longitude'] = _coord(s['longitude'])
            stores.setdefault(iid, []).append(s)

    items = []
    for r in rows:
        item_stores = stores.get(r['item_id'], [])
        items.append({
            'item': {
                'guid': r['item_guid'],
                'name': r['item_name'],
                'unit': r['unit'],
                'price': r['price'],
                'description': r['item_description'],
                'photo_path': r['photo_path'],
                'thumb_path': r['thumb_path'],
                'kind': r['kind'],
            },
            'provider': {
                'guid': r['provider_guid'],
                'name': r['provider_name'],
                'address': item_stores[0]['address'] if item_stores else None,
                'verified': r['verified'],
            },
            'stores': item_stores,
            'category': _category_out(r),
            'city': _city_out(r),
            'main_thumb': r['main_thumb'],
            'rating': {
                'avg': round(r['avg_rating'], 2),
                'count': r['reviews_count'],
            },
        })

    return {
        'items': items,
        'total': cnt[0]['n'],
        'page': page,
        'page_size': page_size,
    }


# -------------------------------------------------------------------------
# Карточка продавца
# -------------------------------------------------------------------------

@router.get('/providers/{guid}')
async def public_provider_details(guid: str):
    now = _now_sql()
    rows = await query_db(f"""
        SELECT p.id, p.guid, p.name, p.description, p.phone, p.address,
               p.latitude, p.longitude, p.price_from, p.price_unit,
               p.is_active, p.created_at, p.updated_at, {socials_select('p')},
               {verified_sql('p', now)} AS verified,
               cat.id AS category_id, cat.code AS category_code, cat.kind AS category_kind,
               cat.name_ru AS category_name_ru, cat.name_kz AS category_name_kz,
               c.id AS city_id, c.name_ru AS city_name_ru, c.name_kz AS city_name_kz
        FROM providers p
        LEFT JOIN categories cat ON cat.id = p.category_id
        JOIN cities c ON c.id = p.city_id
        WHERE p.guid = {fit_to_sql(guid)}
    """)
    if not rows:
        raise WarnException(404, 'Продавец не найден')
    r = rows[0]
    if not r['is_active']:
        raise WarnException(404, 'Продавец не найден')

    photos = await query_db(f"""
        SELECT id, file_path, thumb_path, sort_order
        FROM provider_photos
        WHERE provider_id = {fit_to_sql(r['id'])}
        ORDER BY sort_order, id
    """)
    attrs = await query_db(f"""
        SELECT a.id, a.code, a.name_ru, a.name_kz, a.icon
        FROM provider_attr_links pal
        JOIN provider_attr_types a ON a.id = pal.attr_id
        WHERE pal.provider_id = {fit_to_sql(r['id'])}
        ORDER BY a.sort_order, a.id
    """)
    price_items = await items_of(r['id'], f"AND {visible_item_sql('pi', 'p.owner_id', now)}")
    for it in price_items:
        it.pop('is_published', None)

    return {
        'provider': {
            'id': r['id'],
            'guid': r['guid'],
            'name': r['name'],
            'description': r['description'],
            'phone': r['phone'],
            'address': r['address'],
            'latitude': _coord(r['latitude']),
            'longitude': _coord(r['longitude']),
            'price_from': r['price_from'],
            'price_unit': r['price_unit'],
            'is_active': r['is_active'],
            'verified': r['verified'],
            'created_at': r['created_at'],
            'updated_at': r['updated_at'],
            'photos': photos,
            'attrs': attrs,
            'items': price_items,
            'works': await provider_works(r['id']),
            'socials': socials_of(r),
            'stores': await stores_of(r['id']),
            'service_cities': await service_cities_of(r['id']),
            'category': _category_out(r),
            'city': _city_out(r),
        },
    }
