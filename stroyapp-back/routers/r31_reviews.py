"""
Отзывы.

    POST /reviews                    — создать отзыв (клиент, по принятой заявке, начиная с её даты)
    GET  /providers/{guid}/reviews   — публичный список отзывов объявления (имя клиента маскируется)
    POST /reviews/{guid}/reply       — ответ владельца (можно перезаписывать)
    GET  /reviews/incoming           — отзывы на все мои объявления (владельцу), новые сверху

По этапу 5 клиент НЕ может редактировать/удалять свой отзыв.
"""
from typing import Optional

from fastapi import APIRouter, Depends
from pydantic import BaseModel, field_validator

from config import config
from connections.connect_postgres import query_db
from handlers.h01_errors import WarnException
from handlers.h03_auth import auth_user
from libs.common import fit_to_sql, new_guid
from libs.date import get_date_today, get_timestamp_now
from libs.ownership import get_provider_by_guid
from libs.text_filter import Clean


router = APIRouter()


# -------------------------------------------------------------------------
# Pydantic
# -------------------------------------------------------------------------

class ReviewCreateBody(BaseModel):
    booking_guid: str
    rating: int
    text: Optional[Clean] = None

    @field_validator('rating')
    @classmethod
    def rating_ok(cls, val):
        if val < 1 or val > 5:
            raise ValueError('Оценка должна быть от 1 до 5')
        return val

    @field_validator('text')
    @classmethod
    def text_ok(cls, val):
        if val is None:
            return None
        val = val.strip()
        if len(val) > 2000:
            raise ValueError('Текст отзыва не должен быть длиннее 2000 символов')
        return val or None


class ReviewReplyBody(BaseModel):
    reply_text: Clean

    @field_validator('reply_text')
    @classmethod
    def reply_ok(cls, val):
        val = (val or '').strip()
        if not val:
            raise ValueError('Текст ответа не может быть пустым')
        if len(val) > 2000:
            raise ValueError('Текст ответа не должен быть длиннее 2000 символов')
        return val


# -------------------------------------------------------------------------
# Хелперы
# -------------------------------------------------------------------------

def _mask_name(full_name: Optional[str]) -> str:
    """'Дамир Иванов' -> 'Дамир И.', 'Дамир' -> 'Дамир', None/'' -> 'Пользователь'."""
    if not full_name:
        return 'Пользователь'
    parts = full_name.strip().split()
    if not parts:
        return 'Пользователь'
    if len(parts) == 1:
        return parts[0]
    return f"{parts[0]} {parts[1][0].upper()}."


# -------------------------------------------------------------------------
# Роуты
# -------------------------------------------------------------------------

@router.post('/reviews')
async def create_review(body: ReviewCreateBody, user=Depends(auth_user)):
    # Найдём бронь и проверим условия
    rows = await query_db(f"""
        SELECT b.id, b.provider_id, b.client_id, b.status, b.event_date,
               b.review_removed_at
        FROM bookings b
        WHERE b.guid = {fit_to_sql(body.booking_guid)}
    """)
    if not rows:
        raise WarnException(404, 'Заявка не найдена')
    booking = rows[0]

    if booking['client_id'] != user['id']:
        raise WarnException(403, 'Недостаточно прав')
    if booking['status'] != 'confirmed':
        raise WarnException(400, 'Отзыв можно оставить только по принятой заявке')
    if booking['event_date'] > get_date_today():
        raise WarnException(400, 'Отзыв можно оставить, когда наступит дата заявки')

    # Не более одного отзыва на бронь
    existing = await query_db(f"""
        SELECT 1 AS x FROM reviews WHERE booking_id = {fit_to_sql(booking['id'])}
    """)
    if existing:
        raise WarnException(400, 'Отзыв уже оставлен')
    if booking['review_removed_at']:
        # Иначе удалённый отзыв можно было бы тут же написать заново.
        raise WarnException(403, f"Отзыв по этой заявке удалён модератором. Вопросы — на {config['support_email']}")

    now = get_timestamp_now()
    guid = new_guid()
    rows = await query_db(f"""
        INSERT INTO reviews (guid, booking_id, provider_id, client_id, rating, text, created_at)
        VALUES (
            {fit_to_sql(guid)},
            {fit_to_sql(booking['id'])},
            {fit_to_sql(booking['provider_id'])},
            {fit_to_sql(user['id'])},
            {fit_to_sql(body.rating)},
            {fit_to_sql(body.text)},
            {fit_to_sql(now)}
        )
        RETURNING id, guid, provider_id, rating, text,
                  owner_reply, owner_reply_at, created_at
    """)
    return {'review': rows[0]}


async def _reviews_payload(subject_col: str, subject_id: int) -> dict:
    """Публичный список отзывов по subject + агрегаты. Имя клиента маскируется."""
    rows = await query_db(f"""
        SELECT r.id, r.guid, r.rating, r.text,
               r.owner_reply, r.owner_reply_at, r.created_at,
               u.full_name AS client_name
        FROM reviews r
        LEFT JOIN users u ON u.id = r.client_id
        WHERE r.{subject_col} = {fit_to_sql(subject_id)}
        ORDER BY r.id DESC
    """)
    items = [{
        'id': r['id'],
        'guid': r['guid'],
        'rating': r['rating'],
        'text': r['text'],
        'owner_reply': r['owner_reply'],
        'owner_reply_at': r['owner_reply_at'],
        'created_at': r['created_at'],
        'client_name': _mask_name(r['client_name']),
    } for r in rows]

    agg = await query_db(f"""
        SELECT
            COALESCE(AVG(rating), 0)::float AS avg_rating,
            COUNT(*)::int AS reviews_count
        FROM reviews
        WHERE {subject_col} = {fit_to_sql(subject_id)}
    """)
    # Сколько отзывов на каждую оценку — для полосок «5 ★ ▇▇▇ 12» на карточке.
    dist = await query_db(f"""
        SELECT rating, COUNT(*)::int AS n
        FROM reviews
        WHERE {subject_col} = {fit_to_sql(subject_id)}
        GROUP BY rating
    """)
    distribution = {str(i): 0 for i in range(1, 6)}
    for d in dist:
        distribution[str(d['rating'])] = d['n']
    return {
        'items': items,
        'avg_rating': round(agg[0]['avg_rating'], 2),
        'reviews_count': agg[0]['reviews_count'],
        'distribution': distribution,
    }


@router.get('/reviews/incoming')
async def incoming_reviews(unanswered: bool = False, user=Depends(auth_user)):
    """
    Отзывы на объявления владельца — чтобы ответить, не открывая каждое.
    unanswered=true — только те, на которые ответа ещё нет.
    """
    where = f"p.owner_id = {fit_to_sql(user['id'])}"
    if unanswered:
        where += " AND r.owner_reply IS NULL"
    rows = await query_db(f"""
        SELECT r.guid, r.rating, r.text, r.owner_reply, r.owner_reply_at, r.created_at,
               u.full_name AS client_name,
               p.guid AS provider_guid, p.name AS provider_name
        FROM reviews r
        JOIN providers p ON p.id = r.provider_id
        LEFT JOIN users u ON u.id = r.client_id
        WHERE {where}
        ORDER BY r.id DESC
        LIMIT 500
    """)
    agg = await query_db(f"""
        SELECT COALESCE(AVG(r.rating), 0)::float AS avg_rating,
               COUNT(*)::int AS reviews_count,
               COUNT(*) FILTER (WHERE r.owner_reply IS NULL)::int AS unanswered
        FROM reviews r
        JOIN providers p ON p.id = r.provider_id
        WHERE p.owner_id = {fit_to_sql(user['id'])}
    """)
    return {
        'items': [{
            'guid': r['guid'],
            'rating': r['rating'],
            'text': r['text'],
            'owner_reply': r['owner_reply'],
            'owner_reply_at': r['owner_reply_at'],
            'created_at': r['created_at'],
            'client_name': _mask_name(r['client_name']),
            'provider': {'guid': r['provider_guid'], 'name': r['provider_name']},
        } for r in rows],
        'avg_rating': round(agg[0]['avg_rating'], 2),
        'reviews_count': agg[0]['reviews_count'],
        'unanswered': agg[0]['unanswered'],
    }


@router.get('/providers/{guid}/reviews')
async def provider_reviews(guid: str):
    """Публичный список отзывов объявления."""
    provider = await get_provider_by_guid(guid)
    if provider is None:
        raise WarnException(404, 'Объявление не найдено')
    return await _reviews_payload('provider_id', provider['id'])


@router.post('/reviews/{guid}/reply')
async def reply_to_review(guid: str, body: ReviewReplyBody, user=Depends(auth_user)):
    rows = await query_db(f"""
        SELECT r.id, p.owner_id
        FROM reviews r
        JOIN providers p ON p.id = r.provider_id
        WHERE r.guid = {fit_to_sql(guid)}
    """)
    if not rows:
        raise WarnException(404, 'Отзыв не найден')
    review = rows[0]

    if review['owner_id'] != user['id']:
        raise WarnException(403, 'Недостаточно прав')

    now = get_timestamp_now()
    updated = await query_db(f"""
        UPDATE reviews
           SET owner_reply = {fit_to_sql(body.reply_text)},
               owner_reply_at = {fit_to_sql(now)}
         WHERE id = {fit_to_sql(review['id'])}
        RETURNING id, guid, rating, text, owner_reply, owner_reply_at, created_at
    """)
    return {'review': updated[0]}
