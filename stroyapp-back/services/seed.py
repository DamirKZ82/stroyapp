"""
Сиды справочников:
- cities   — крупные города Казахстана
- categories — категории материалов и услуг
- provider_attr_types — признаки объявлений (доставка, договор, гарантия…)

Идемпотентно: INSERT ... ON CONFLICT. Категории при каждом старте
обновляют название, иконку и порядок — в админке их не правят, а так
новые подписи и порядок доходят до уже работающей базы.
"""
import pathlib

from connections.connect_postgres import query_db
from libs.common import fit_to_sql
from libs.date import get_timestamp_now


# -------------------------------------------------------------------------
# Миграции
# -------------------------------------------------------------------------

async def apply_migrations():
    """Применить db/migrations.sql. Все CREATE TABLE — IF NOT EXISTS."""
    sql_path = pathlib.Path(__file__).resolve().parent.parent / 'db' / 'migrations.sql'
    sql_text = sql_path.read_text(encoding='utf-8')
    # asyncpg умеет выполнять несколько statement'ов через execute()
    # но наш query_db делает fetch только для SELECT; для DDL-батча
    # используем прямое соединение.
    from connections.connect_postgres import _pool
    if _pool is None:
        raise RuntimeError('DB pool is not initialized')
    async with _pool.acquire() as conn:
        await conn.execute(sql_text)
    print(f"[{get_timestamp_now()}] ✅ Migrations applied")


# -------------------------------------------------------------------------
# Данные
# -------------------------------------------------------------------------

CITIES = [
    # Весь Казахстан: областные центры, крупные города и пригороды.
    ('Астана',       'Астана'),
    ('Алматы',       'Алматы'),
    ('Шымкент',      'Шымкент'),
    ('Караганда',    'Қарағанды'),
    ('Актобе',       'Ақтөбе'),
    ('Тараз',        'Тараз'),
    ('Павлодар',     'Павлодар'),
    ('Усть-Каменогорск', 'Өскемен'),
    ('Семей',        'Семей'),
    ('Атырау',       'Атырау'),
    ('Костанай',     'Қостанай'),
    ('Кызылорда',    'Қызылорда'),
    ('Уральск',      'Орал'),
    ('Петропавловск','Петропавл'),
    ('Актау',        'Ақтау'),
    ('Темиртау',     'Теміртау'),
    ('Туркестан',    'Түркістан'),
    ('Кокшетау',     'Көкшетау'),
    ('Талдыкорган',  'Талдықорған'),
    ('Экибастуз',    'Екібастұз'),
    ('Рудный',       'Рудный'),
    ('Жезказган',    'Жезқазған'),
    ('Балхаш',       'Балқаш'),
    ('Кентау',       'Кентау'),
    ('Жанаозен',     'Жаңаөзен'),
    ('Сатпаев',      'Сәтбаев'),
    ('Риддер',       'Риддер'),
    ('Степногорск',  'Степногорск'),
    ('Щучинск',      'Щучинск'),
    ('Шу',           'Шу'),
    ('Каскелен',     'Қаскелең'),
    ('Капшагай (Қонаев)', 'Қонаев'),
    ('Сарыагаш',     'Сарыағаш'),
    ('Жаркент',      'Жаркент'),
    ('Аягоз',        'Аягөз'),
    ('Байконур',     'Байқоңыр'),
    # Пригороды больших городов и райцентры, где много строят.
    ('Косшы',        'Қосшы'),
    ('Талгар',       'Талғар'),
    ('Есик',         'Есік'),
    ('Аксай',        'Ақсай'),
    ('Кульсары',     'Құлсары'),
    ('Аксу',         'Ақсу'),
    ('Арыс',         'Арыс'),
    ('Лисаковск',    'Лисаков'),
    ('Житикара',     'Жітіқара'),
    ('Шахтинск',     'Шахтинск'),
    ('Сарань',       'Саран'),
    ('Алтай',        'Алтай'),
    ('Жетысай',      'Жетісай'),
    ('Атбасар',      'Атбасар'),
    ('Аральск',      'Арал'),
]

MATERIAL_CATEGORIES = [
    # code, name_ru, name_kz, icon (MaterialCommunityIcons), sort_order
    ('mixes',       'Цемент и сухие смеси',        'Цемент және құрғақ қоспалар',    'sack',                  1),
    ('bricks',      'Кирпич и блоки',              'Кірпіш және блоктар',            'wall',                  2),
    ('lumber',      'Пиломатериалы',               'Ағаш материалдары',              'pine-tree',             3),
    ('roofing',     'Кровля и фасад',              'Шатыр және қасбет',              'home-roof',             4),
    ('plumbing',    'Сантехника',                  'Сантехника',                     'water-pump',            5),
    ('electrical',  'Электрика',                   'Электр жабдықтары',              'flash',                 6),
    ('flooring',    'Плитка и напольные покрытия', 'Плитка және еден жабындары',     'floor-plan',            7),
    ('paints',      'Краски и отделка',            'Бояулар және әрлеу',             'format-paint',          8),
    ('tools',       'Инструмент',                  'Құрал-саймандар',                'hammer-wrench',         9),
]

# Услуги: всё, что делают руками или сдают в аренду. Внутри — группы со
# своими признаками (бригаде нужен «бесплатный замер», прокату — «без залога»).
# Группа — только в сидах; в базе у категории есть лишь kind = 'service'.
WORK_CATEGORIES = [
    ('turnkey',     'Ремонт под ключ',             'Кілтке дейін жөндеу',            'home-city',            11),
    ('finishing',   'Отделочные работы',           'Әрлеу жұмыстары',                'brush-variant',        12),
    ('electrician', 'Электрики',                   'Электриктер',                    'lightning-bolt',       13),
    ('plumber',     'Сантехники',                  'Сантехниктер',                   'pipe-wrench',          14),
    ('tiler',       'Плиточники',                  'Плитка қалаушылар',              'grid',                 15),
    ('ceilings',    'Натяжные потолки',            'Керілмелі төбелер',              'ceiling-light',        16),
    ('windows',     'Окна и двери',                'Терезелер мен есіктер',          'window-closed-variant', 17),
    ('hvac',        'Отопление и кондиционеры',    'Жылыту және кондиционерлер',     'radiator',             18),
    ('roofer',      'Кровельщики',                 'Шатыр шеберлері',                'home-roof',            19),
    ('facade',      'Фасадные работы',             'Қасбет жұмыстары',               'office-building',      20),
    ('masonry',     'Фундамент и кладка',          'Іргетас және қалау',             'wall',                 21),
    ('welding',     'Сварка и металлоконструкции', 'Дәнекерлеу және металл құрылымдар', 'fire',              22),
    ('furniture',   'Мебель на заказ',             'Тапсырыспен жиһаз',              'wardrobe-outline',     23),
    ('demolition',  'Демонтаж',                    'Бөлшектеу',                      'hammer',               24),
]

DESIGN_CATEGORIES = [
    ('design',      'Дизайн интерьера',            'Интерьер дизайны',               'palette-swatch-outline', 31),
    ('project',     'Проекты и сметы',             'Жобалар мен сметалар',           'ruler-square-compass', 32),
]

RENTAL_CATEGORIES = [
    ('tool_rental', 'Аренда инструмента',          'Құрал-сайман жалға беру',        'toolbox-outline',      41),
    ('scaffold_rental', 'Аренда лесов и опалубки', 'Ағаш-сатылар мен қалып жалға беру', 'ladder',            42),
    ('machinery',   'Доставка и спецтехника',      'Жеткізу және арнайы техника',    'dump-truck',           43),
]

CLEANING_CATEGORIES = [
    ('cleaning',    'Уборка и вывоз мусора',       'Жинау және қоқыс шығару',        'broom',                51),
]

SERVICE_CATEGORIES = WORK_CATEGORIES + DESIGN_CATEGORIES + RENTAL_CATEGORIES + CLEANING_CATEGORIES

CATEGORIES = (
    [(c, 'material', ru, kz, icon, order) for c, ru, kz, icon, order in MATERIAL_CATEGORIES]
    + [(c, 'service', ru, kz, icon, order) for c, ru, kz, icon, order in SERVICE_CATEGORIES]
)

# Признаки объявления — одинаковые внутри группы категорий:
# (attr_code, name_ru, name_kz, icon, sort_order).
MATERIAL_ATTRS = [
    ('delivery',    'Доставка',           'Жеткізу',             'truck-delivery',  1),
    ('pickup',      'Самовывоз',          'Өзі алып кету',       'store',           2),
    ('cashless',    'Безналичный расчёт', 'Қолма-қолсыз есеп',   'credit-card',     3),
    ('installment', 'Рассрочка',          'Бөліп төлеу',         'calendar-clock',  4),
    ('wholesale',   'Опт',                'Көтерме сауда',       'package-variant', 5),
]

WORK_ATTRS = [
    ('contract',     'Работа по договору',   'Шарт бойынша жұмыс',  'file-sign',        1),
    ('warranty',     'Гарантия на работы',   'Жұмысқа кепілдік',    'shield-check',     2),
    ('own_material', 'Со своим материалом',  'Өз материалымен',     'package-variant',  3),
    ('free_measure', 'Бесплатный замер',     'Тегін өлшеу',         'tape-measure',     4),
    ('estimate',     'Составим смету',       'Смета жасаймыз',      'calculator',       5),
]

DESIGN_ATTRS = [
    ('contract',     'Работа по договору',   'Шарт бойынша жұмыс',  'file-sign',          1),
    ('render_3d',    '3D-визуализация',      '3D-визуализация',     'cube-outline',       2),
    ('supervision',  'Авторский надзор',     'Авторлық қадағалау',  'eye-check-outline',  3),
    ('free_measure', 'Бесплатный замер',     'Тегін өлшеу',         'tape-measure',       4),
    ('estimate',     'Составим смету',       'Смета жасаймыз',      'calculator',         5),
]

RENTAL_ATTRS = [
    ('delivery',     'Доставка',             'Жеткізу',             'truck-delivery',   1),
    ('no_deposit',   'Без залога',           'Кепілсіз',            'cash-remove',      2),
    ('with_operator', 'С оператором',        'Операторымен',        'account-hard-hat', 3),
    ('cashless',     'Безналичный расчёт',   'Қолма-қолсыз есеп',   'credit-card',      4),
    ('contract',     'По договору',          'Шарт бойынша',        'file-sign',        5),
]

CLEANING_ATTRS = [
    ('contract',     'Работа по договору',   'Шарт бойынша жұмыс',  'file-sign',        1),
    ('own_material', 'Со своими средствами', 'Өз құралдарымен',     'spray-bottle',     2),
    ('urgent',       'Срочный выезд',        'Шұғыл шығу',          'clock-fast',       3),
    ('cashless',     'Безналичный расчёт',   'Қолма-қолсыз есеп',   'credit-card',      4),
]

# Спецтехника появилась раньше аренды, и у неё в базах уже есть признаки
# бригады: оставляем их, чтобы не было двух наборов в одной категории.
_CREW_ATTR_CATEGORIES = WORK_CATEGORIES + [c for c in RENTAL_CATEGORIES if c[0] == 'machinery']
_RENTAL_ATTR_CATEGORIES = [c for c in RENTAL_CATEGORIES if c[0] != 'machinery']

PROVIDER_ATTR_TYPES = (
    [(c[0], *a) for c in MATERIAL_CATEGORIES for a in MATERIAL_ATTRS]
    + [(c[0], *a) for c in _CREW_ATTR_CATEGORIES for a in WORK_ATTRS]
    + [(c[0], *a) for c in DESIGN_CATEGORIES for a in DESIGN_ATTRS]
    + [(c[0], *a) for c in _RENTAL_ATTR_CATEGORIES for a in RENTAL_ATTRS]
    + [(c[0], *a) for c in CLEANING_CATEGORIES for a in CLEANING_ATTRS]
)


async def seed_cities():
    rows = await query_db("SELECT COUNT(*)::int AS n FROM cities")
    if rows and rows[0]['n'] >= len(CITIES):
        return
    for name_ru, name_kz in CITIES:
        await query_db(f"""
            INSERT INTO cities (name_ru, name_kz)
            SELECT {fit_to_sql(name_ru)}, {fit_to_sql(name_kz)}
            WHERE NOT EXISTS (SELECT 1 FROM cities WHERE name_ru = {fit_to_sql(name_ru)})
        """)
    print(f"[{get_timestamp_now()}] 🌱 Cities seeded")


async def seed_categories():
    for code, kind, ru, kz, icon, order in CATEGORIES:
        await query_db(f"""
            INSERT INTO categories (code, kind, name_ru, name_kz, icon, sort_order)
            VALUES ({fit_to_sql(code)}, {fit_to_sql(kind)}, {fit_to_sql(ru)}, {fit_to_sql(kz)},
                    {fit_to_sql(icon)}, {fit_to_sql(order)})
            ON CONFLICT (code) DO UPDATE
               SET name_ru = EXCLUDED.name_ru, name_kz = EXCLUDED.name_kz,
                   icon = EXCLUDED.icon, sort_order = EXCLUDED.sort_order
        """)
    print(f"[{get_timestamp_now()}] 🌱 Categories seeded")


async def seed_provider_attr_types():
    for cat_code, code, ru, kz, icon, order in PROVIDER_ATTR_TYPES:
        await query_db(f"""
            INSERT INTO provider_attr_types
                (category_id, code, name_ru, name_kz, icon, sort_order)
            SELECT c.id, {fit_to_sql(code)}, {fit_to_sql(ru)}, {fit_to_sql(kz)},
                   {fit_to_sql(icon)}, {fit_to_sql(order)}
            FROM categories c
            WHERE c.code = {fit_to_sql(cat_code)}
              AND NOT EXISTS (
                  SELECT 1 FROM provider_attr_types pat
                  WHERE pat.category_id = c.id
                    AND pat.code = {fit_to_sql(code)}
              )
        """)
    print(f"[{get_timestamp_now()}] 🌱 Provider attribute types seeded")


async def seed_all():
    await seed_cities()
    await seed_categories()
    await seed_provider_attr_types()
