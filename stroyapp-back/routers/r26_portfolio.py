"""
Портфолио объявления: выполненные работы с фото.

Список работ приходит в деталях объявления (GET /providers/{guid} — владельцу,
GET /search/providers/{guid} — всем) полем works. Здесь — правка владельцем.

    POST   /providers/{guid}/works          — добавить работу (заголовок, описание)
    PATCH  /providers/{guid}/works/order    — переупорядочить работы
    PATCH  /portfolio/{work_guid}           — изменить заголовок / описание
    DELETE /portfolio/{work_guid}           — удалить работу вместе с фото
    POST   /portfolio/{work_guid}/photos    — загрузить фото (multipart: files[])
    DELETE /portfolio/photos/{photo_id}     — удалить одно фото

Фото работ лежат в папке объявления (libs/photos.py): при удалении
объявления или аккаунта они уходят вместе с ней.
"""
from typing import List, Optional

from fastapi import APIRouter, Depends, File, UploadFile
from pydantic import BaseModel, field_validator

from connections.connect_postgres import query_db
from handlers.h01_errors import WarnException
from handlers.h03_auth import auth_user
from libs.common import fit_to_sql, new_guid
from libs.date import get_timestamp_now
from libs.ownership import require_provider_owner
from libs.photos import delete_photo_files, save_provider_photo
from libs.showcase import WORK_PHOTOS_LIMIT, WORKS_LIMIT, provider_works
from libs.text_filter import Clean


router = APIRouter()


def _title(val: Optional[str]) -> str:
    val = ' '.join((val or '').split())
    if not val:
        raise ValueError('Название работы не может быть пустым')
    if len(val) > 200:
        raise ValueError('Название работы не должно быть длиннее 200 символов')
    return val


def _description(val: Optional[str]) -> Optional[str]:
    if val is None:
        return None
    val = val.strip()
    if len(val) > 3000:
        raise ValueError('Описание работы не должно быть длиннее 3000 символов')
    return val


class WorkCreateBody(BaseModel):
    title: Clean
    description: Optional[Clean] = None

    @field_validator('title')
    @classmethod
    def title_ok(cls, val):
        return _title(val)

    @field_validator('description')
    @classmethod
    def description_ok(cls, val):
        return _description(val) or None


class WorkPatchBody(BaseModel):
    title: Optional[Clean] = None
    # Пустая строка стирает описание.
    description: Optional[Clean] = None

    @field_validator('title')
    @classmethod
    def title_ok(cls, val):
        return None if val is None else _title(val)

    @field_validator('description')
    @classmethod
    def description_ok(cls, val):
        return _description(val)


class WorkOrderBody(BaseModel):
    work_guids: List[str]


async def _work_of_owner(work_guid: str, user: dict) -> dict:
    rows = await query_db(f"""
        SELECT w.id, w.guid, w.provider_id, p.guid AS provider_guid, p.owner_id
        FROM provider_works w
        JOIN providers p ON p.id = w.provider_id
        WHERE w.guid = {fit_to_sql(work_guid)}
    """)
    if not rows:
        raise WarnException(404, 'Работа не найдена')
    if rows[0]['owner_id'] != user['id']:
        raise WarnException(403, 'Недостаточно прав')
    return rows[0]


async def _one_work(provider_id: int, work_guid: str) -> dict:
    for w in await provider_works(provider_id):
        if w['guid'] == work_guid:
            return w
    raise WarnException(404, 'Работа не найдена')


async def _touch(provider_id: int) -> None:
    await query_db(f"""
        UPDATE providers SET updated_at = {fit_to_sql(get_timestamp_now())}
        WHERE id = {fit_to_sql(provider_id)}
    """)


@router.post('/providers/{guid}/works')
async def create_work(guid: str, body: WorkCreateBody, user=Depends(auth_user)):
    provider = await require_provider_owner(guid, user)
    stat = await query_db(f"""
        SELECT COUNT(*)::int AS n, COALESCE(MAX(sort_order), -1)::int AS max_order
        FROM provider_works WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    if stat[0]['n'] >= WORKS_LIMIT:
        raise WarnException(400, f'В портфолио не больше {WORKS_LIMIT} работ')

    now = get_timestamp_now()
    work_guid = new_guid()
    # Новая работа — первой: свежий объект обычно и хотят показать.
    await query_db(f"""
        UPDATE provider_works SET sort_order = sort_order + 1
        WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    await query_db(f"""
        INSERT INTO provider_works (guid, provider_id, title, description, sort_order, created_at, updated_at)
        VALUES ({fit_to_sql(work_guid)}, {fit_to_sql(provider['id'])}, {fit_to_sql(body.title)},
                {fit_to_sql(body.description)}, 0, {fit_to_sql(now)}, {fit_to_sql(now)})
    """)
    await _touch(provider['id'])
    return {'work': await _one_work(provider['id'], work_guid)}


@router.patch('/providers/{guid}/works/order')
async def reorder_works(guid: str, body: WorkOrderBody, user=Depends(auth_user)):
    provider = await require_provider_owner(guid, user)
    existing = await query_db(f"""
        SELECT guid FROM provider_works WHERE provider_id = {fit_to_sql(provider['id'])}
    """)
    if {r['guid'] for r in existing} != set(body.work_guids) or len(body.work_guids) != len(existing):
        raise WarnException(400, 'Список должен содержать все работы портфолио')
    for order, wg in enumerate(body.work_guids):
        await query_db(f"""
            UPDATE provider_works SET sort_order = {fit_to_sql(order)}
            WHERE guid = {fit_to_sql(wg)} AND provider_id = {fit_to_sql(provider['id'])}
        """)
    return {'works': await provider_works(provider['id'])}


@router.patch('/portfolio/{work_guid}')
async def patch_work(work_guid: str, body: WorkPatchBody, user=Depends(auth_user)):
    work = await _work_of_owner(work_guid, user)
    updates = []
    if body.title is not None:
        updates.append(f"title = {fit_to_sql(body.title)}")
    if 'description' in body.model_fields_set:
        updates.append(f"description = {fit_to_sql(body.description or None)}")
    if not updates:
        raise WarnException(400, 'Нет полей для обновления')
    updates.append(f"updated_at = {fit_to_sql(get_timestamp_now())}")
    await query_db(f"""
        UPDATE provider_works SET {', '.join(updates)}
        WHERE id = {fit_to_sql(work['id'])}
    """)
    await _touch(work['provider_id'])
    return {'work': await _one_work(work['provider_id'], work_guid)}


@router.delete('/portfolio/{work_guid}')
async def delete_work(work_guid: str, user=Depends(auth_user)):
    work = await _work_of_owner(work_guid, user)
    photos = await query_db(f"""
        SELECT file_path, thumb_path FROM provider_work_photos
        WHERE work_id = {fit_to_sql(work['id'])}
    """)
    await query_db(f"DELETE FROM provider_works WHERE id = {fit_to_sql(work['id'])}")
    for p in photos:
        delete_photo_files(p['file_path'], p['thumb_path'])
    await _touch(work['provider_id'])
    return {'deleted': True}


@router.post('/portfolio/{work_guid}/photos')
async def upload_work_photos(
    work_guid: str,
    files: List[UploadFile] = File(...),
    user=Depends(auth_user),
):
    work = await _work_of_owner(work_guid, user)
    if not files:
        raise WarnException(400, 'Нет файлов для загрузки')
    stat = await query_db(f"""
        SELECT COUNT(*)::int AS n, COALESCE(MAX(sort_order), -1)::int AS max_order
        FROM provider_work_photos WHERE work_id = {fit_to_sql(work['id'])}
    """)
    if stat[0]['n'] + len(files) > WORK_PHOTOS_LIMIT:
        raise WarnException(
            400,
            f"В одной работе не больше {WORK_PHOTOS_LIMIT} фото. Уже загружено {stat[0]['n']}",
        )

    next_order = stat[0]['max_order'] + 1
    now = get_timestamp_now()
    for upload in files:
        content = await upload.read()
        file_path, thumb_path = await save_provider_photo(
            provider_id=work['provider_id'],
            filename=upload.filename or 'photo',
            content=content,
        )
        await query_db(f"""
            INSERT INTO provider_work_photos (work_id, file_path, thumb_path, sort_order, created_at)
            VALUES ({fit_to_sql(work['id'])}, {fit_to_sql(file_path)}, {fit_to_sql(thumb_path)},
                    {fit_to_sql(next_order)}, {fit_to_sql(now)})
        """)
        next_order += 1
    await _touch(work['provider_id'])
    return {'work': await _one_work(work['provider_id'], work_guid)}


@router.delete('/portfolio/photos/{photo_id}')
async def delete_work_photo(photo_id: int, user=Depends(auth_user)):
    rows = await query_db(f"""
        SELECT wp.id, wp.file_path, wp.thumb_path, w.guid AS work_guid, w.provider_id, p.owner_id
        FROM provider_work_photos wp
        JOIN provider_works w ON w.id = wp.work_id
        JOIN providers p ON p.id = w.provider_id
        WHERE wp.id = {fit_to_sql(photo_id)}
    """)
    if not rows:
        raise WarnException(404, 'Фото не найдено')
    photo = rows[0]
    if photo['owner_id'] != user['id']:
        raise WarnException(403, 'Недостаточно прав')
    await query_db(f"DELETE FROM provider_work_photos WHERE id = {fit_to_sql(photo_id)}")
    delete_photo_files(photo['file_path'], photo['thumb_path'])
    return {'work': await _one_work(photo['provider_id'], photo['work_guid'])}
