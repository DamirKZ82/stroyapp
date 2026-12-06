import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Keyboard, StyleSheet, Text, View, type TextInputInstance } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ApiError, dictsApi, providersApi, subscriptionApi } from '@/api';
import type { OwnerProviderFull, ProviderBody } from '@/api';
import type { City, ProviderVerification, SocialKey } from '@/api/types';
import { Button } from '@/components/Button';
import { Card, RowGroup, SectionLabel, SwitchRow } from '@/components/Card';
import { Chip, ChipWrap } from '@/components/Chip';
import { CityPicker } from '@/components/CityPicker';
import { Badge, ErrorBanner, Loader } from '@/components/Feedback';
import { Field, Input, SelectField } from '@/components/Field';
import { PhotoStrip } from '@/components/PhotoStrip';
import { PhotoViewer } from '@/components/PhotoViewer';
import { Screen } from '@/components/Screen';
import { space, type ThemeColors } from '@/theme';
import { useThemedStyles } from '@/theme/scheme';
import { confirmDestructive, showThen } from '@/utils/alert';
import { dictName } from '@/utils/i18nDict';
import { useLang } from '@/utils/lang';
import { pushOnce, useOnTop } from '@/utils/nav';
import { onlyDigits } from '@/utils/number';
import { photoUrl } from '@/utils/photo';
import { pickPhotos, type PickedPhoto } from '@/utils/pickPhotos';

/** Столько фото на карточку принимает сервер; лишние он отклоняет всей пачкой. */
const PHOTO_LIMIT = 20;

// Пределы сервера (r23_providers.py). Длиннее он отклонит — лучше не дать
// набрать, чем вернуть ошибку после «Сохранить».
const NAME_MAX = 200;
const DESCRIPTION_MAX = 5000;
const PHONE_MAX = 20;
const SOCIAL_MAX = 300;

/** Порядок полей соцсетей в форме и на карточке. */
const SOCIAL_KEYS: SocialKey[] = ['instagram', 'whatsapp', 'telegram', 'tiktok', 'youtube', 'website'];
/** Названия соцсетей — имена собственные, не переводятся; сайт — из перевода. */
const SOCIAL_NAMES: Record<SocialKey, string | null> = {
  instagram: 'Instagram',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  tiktok: 'TikTok',
  youtube: 'YouTube',
  website: null,
};
const SOCIAL_PLACEHOLDER_KEY = {
  instagram: 'owner.social_instagram_placeholder',
  whatsapp: 'owner.social_whatsapp_placeholder',
  telegram: 'owner.social_telegram_placeholder',
  tiktok: 'owner.social_tiktok_placeholder',
  youtube: 'owner.social_youtube_placeholder',
  website: 'owner.social_website_placeholder',
} as const;
const EMPTY_SOCIALS: Record<SocialKey, string> = {
  instagram: '', whatsapp: '', telegram: '', tiktok: '', youtube: '', website: '',
};
/** БИН компании или ИИН предпринимателя — 12 цифр. */
const BIN_DIGITS = 12;

type FieldKey = 'city' | 'name';
type FieldErrors = Partial<Record<FieldKey, string>>;

/** Порядок полей на экране: в полосе у кнопки показываем ошибку верхнего. */
const FIELD_ORDER: FieldKey[] = ['city', 'name'];

/** Фото, выбранное на телефоне и ещё не отправленное на сервер. */
interface PendingPhoto extends PickedPhoto {
  key: string;
}

/**
 * Профиль продавца: один на аккаунт. Имя, домашний город, описание, телефон,
 * города услуг, фото, соцсети, портфолио, «Проверенный» и удаление.
 * Товары и услуги — в «Моём каталоге», адреса магазинов — в «Моих магазинах».
 *
 * Фото можно выбрать ещё до первого сохранения: они уходят на сервер сразу
 * после того, как профиль создан.
 */
export default function ProviderFormScreen() {
  const { t } = useTranslation();
  const lang = useLang();
  const styles = useThemedStyles(makeStyles);
  const params = useLocalSearchParams<{ providerGuid?: string }>();
  const editingGuid = params.providerGuid || undefined;

  const [cities, setCities] = useState<City[]>([]);
  /** Карточка, как она лежит на сервере; null — ещё не создана. */
  const [provider, setProvider] = useState<OwnerProviderFull | null>(null);
  const [city, setCity] = useState<City | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [phone, setPhone] = useState('');
  const [serviceCities, setServiceCities] = useState<City[]>([]);
  const [socials, setSocials] = useState<Record<SocialKey, string>>(EMPTY_SOCIALS);
  const [isActive, setIsActive] = useState(true);

  const [pendingPhotos, setPendingPhotos] = useState<PendingPhoto[]>([]);
  /** С какого фото открыт просмотр; null — закрыт. */
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);

  /** Шторка городов: домашний город или добавить город услуг. */
  const [cityOpen, setCityOpen] = useState<'home' | 'service' | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /** Сохранено, экран закрывается: форма доживает под сообщением об успехе. */
  const [done, setDone] = useState(false);
  /** Ответ сервера или сбой с фото; ошибки полей лежат отдельно, в errors. */
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});

  const nameRef = useRef<TextInputInstance>(null);

  const loadRequest = useRef(0);

  const load = useCallback(async () => {
    const request = ++loadRequest.current;
    setLoading(true);
    setLoadError(null);
    try {
      // Профиль у аккаунта один: без guid ищем свой, и если он уже есть —
      // форма правит его, а не заводит второй.
      const guid = editingGuid ?? (await providersApi.my()).items[0]?.guid;
      const [cityList, found] = await Promise.all([
        dictsApi.cities(),
        guid ? providersApi.get(guid) : Promise.resolve(null),
      ]);
      if (request !== loadRequest.current) return;
      setCities(cityList.items);

      if (found) {
        const v = found.provider;
        setProvider(v);
        setCity(cityList.items.find((c) => c.id === v.city_id) ?? null);
        setName(v.name);
        setDescription(v.description ?? '');
        setPhone(v.phone ?? '');
        setServiceCities(v.service_cities ?? []);
        setSocials(socialsDraft(v.socials));
        setIsActive(v.is_active);
      }
    } catch (e) {
      if (request !== loadRequest.current) return;
      setLoadError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      if (request === loadRequest.current) setLoading(false);
    }
  }, [editingGuid, t]);

  // Что уже загружено. Без отметки смена языка (новая t) перезапустила бы
  // загрузку и затёрла набранное значениями с сервера.
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    const key = editingGuid ?? '';
    if (loadedFor.current === key) return;
    loadedFor.current = key;
    void load();
  }, [editingGuid, load]);

  // Сверху ли ещё форма. Человек может уйти назад, не дождавшись ответа, или
  // поверх откроется другой экран, а router действует на тот экран, что
  // сейчас сверху: «ОК» в сообщении об успехе закрыл бы уже не форму.
  const onTop = useOnTop();

  const clearErrors = (...keys: FieldKey[]) =>
    setErrors((prev) => {
      if (!keys.some((key) => prev[key])) return prev;
      const next = { ...prev };
      for (const key of keys) delete next[key];
      return next;
    });

  const addServiceCity = (picked: City) =>
    setServiceCities((prev) => (prev.some((c) => c.id === picked.id) ? prev : [...prev, picked]));
  const removeServiceCity = (id: number) =>
    setServiceCities((prev) => prev.filter((c) => c.id !== id));

  /**
   * Подводит человека к первой ошибке. Кнопка «Сохранить» закреплена внизу,
   * а поле с ошибкой может быть прокручено за край. Категория — не поле
   * ввода и стоит в самом верху: о ней говорит полоса над кнопкой.
   */
  const showFirstError = (found: FieldErrors) => {
    if (found.city) {
      Keyboard.dismiss();
      // Без справочника шторка открылась бы с «Город не найден».
      if (cities.length > 0) setCityOpen('home');
    } else if (found.name) nameRef.current?.focus();
  };

  // Замок, а не только состояние: два быстрых нажатия успевают пройти до
  // перерисовки кнопки, и у новой карточки это были бы две одинаковые.
  const saveLock = useRef(false);

  const submit = async () => {
    if (saveLock.current) return;

    const found: FieldErrors = {};
    if (!city) found.city = t('owner.provider_city_required');
    if (!name.trim()) found.name = t('owner.provider_name_required');
    if (!city || Object.keys(found).length > 0) {
      setErrors(found);
      setError(null);
      showFirstError(found);
      return;
    }

    const descriptionText = description.trim();
    const phoneText = phone.trim();
    const body: ProviderBody = {
      city_id: city.id,
      name: name.trim(),
      description: descriptionText || null,
      phone: phoneText || null,
      service_city_ids: serviceCities.map((c) => c.id),
      // Все поля целиком: пустое стирает ссылку. Сервер сам соберёт ссылку
      // из ника или номера и вернёт её — она и встанет в поле.
      socials: Object.fromEntries(SOCIAL_KEYS.map((k) => [k, socials[k].trim()])),
    };

    saveLock.current = true;
    Keyboard.dismiss();
    setSaving(true);
    setError(null);
    setErrors({});

    const fail = (message: string) => {
      setError(message);
      setSaving(false);
      setUploading(false);
      saveLock.current = false;
    };

    // 1) Сама карточка. По карточке, а не по параметру экрана: если она уже
    // создана, а фото в прошлый раз не доехали, повторное «Сохранить» должно
    // править её, а не заводить вторую такую же.
    let saved: OwnerProviderFull;
    try {
      if (provider) {
        const res = await providersApi.patch(provider.guid, {
          ...body,
          // При правке null для сервера значит «не менять», и стёртые описание
          // и телефон возвращались бы после сохранения. Пустая строка их
          // стирает; шлём её, только когда стирать есть что.
          description: descriptionText || (provider.description ? '' : null),
          phone: phoneText || (provider.phone ? '' : null),
          is_active: isActive,
        });
        saved = res.provider;
      } else {
        const res = await providersApi.create(body);
        saved = res.provider;
      }
    } catch (e) {
      fail(e instanceof ApiError ? e.message : t('common.error_generic'));
      return;
    }
    setProvider(saved);
    setIsActive(saved.is_active);
    setSocials(socialsDraft(saved.socials));
    setServiceCities(saved.service_cities ?? []);

    // 3) Фото, выбранные до сохранения.
    if (pendingPhotos.length > 0) {
      setUploading(true);
      try {
        const res = await providersApi.uploadPhotos(
          saved.guid,
          pendingPhotos.map(({ uri, name: fileName, type }) => ({ uri, name: fileName, type })),
        );
        // От текущего состояния: пока шла загрузка, мог завершиться запрос на
        // удаление фото, и карточка из ответа выше вернула бы его в ленту.
        setProvider((prev) => {
          const base = prev ?? saved;
          const have = new Set(base.photos.map((p) => p.id));
          return { ...base, photos: [...base.photos, ...res.items.filter((p) => !have.has(p.id))] };
        });
        setPendingPhotos([]);
      } catch (e) {
        // Карточка уже сохранена — говорим об этом прямо, иначе по одной
        // ошибке сервера человек решит, что пропало всё набранное.
        const reason = e instanceof ApiError ? `\n${e.message}` : '';
        fail(`${t('owner.photos_upload_failed')}${reason}`);
        return;
      }
      setUploading(false);
    }

    // 4) Успех. Форму закрыли или накрыли другим экраном, пока шёл запрос:
    // «Сохранено» поверх чужого экрана ни к чему, а «назад» закрыл бы его.
    // Просто отпускаем кнопку, чтобы после возврата форма не крутила вертушку
    // без конца. Повторное «Сохранить» безопасно: карточка уже есть, и оно
    // её правит, а не заводит вторую.
    if (!onTop.current) {
      saveLock.current = false;
      setSaving(false);
      return;
    }
    // Замок не снимаем: экран закрывается, и повторное сохранение с него не
    // нужно.
    setSaving(false);
    setDone(true);
    // Возвращаться некуда, если форму открыли ссылкой, — тогда к списку.
    showThen(t('common.saved'), undefined, () => {
      if (!onTop.current) return;
      if (router.canGoBack()) router.back();
      else router.replace('/my-listings');
    });
  };

  const serverCount = provider?.photos.length ?? 0;

  // Плитка «добавить» не гаснет, пока открыта галерея: второе нажатие
  // открыло бы её дважды.
  const pickLock = useRef(false);
  // Счётчик, а не адрес файла: одно и то же фото можно выбрать дважды, и
  // ключи в ленте совпали бы.
  const pendingSeq = useRef(0);

  const addPhotos = async () => {
    if (pickLock.current) return;
    const room = PHOTO_LIMIT - serverCount - pendingPhotos.length;
    if (room <= 0) {
      setError(t('owner.photos_limit', { limit: PHOTO_LIMIT }));
      return;
    }

    pickLock.current = true;
    setError(null);
    try {
      const files = await pickPhotos(room);
      if (!files) return;
      const picked = files.map((file): PendingPhoto => ({ ...file, key: `p-${++pendingSeq.current}` }));
      setPendingPhotos((prev) => [...prev, ...picked]);
    } catch {
      setError(t('common.error_generic'));
    } finally {
      pickLock.current = false;
    }
  };

  // Фото, которые уже удаляются. Плитка на время запроса не меняется, и
  // второе нажатие на тот же крестик отправило бы второй запрос — сервер
  // ответил бы на него «Фото не найдено» поверх успешного удаления.
  const removingPhotos = useRef(new Set<number>());
  // Копия размера набора для кнопки «Сохранить»: изменение ref экран не
  // перерисует. Пока удаление идёт, сохранять нельзя — успех закрывает
  // форму, и сбой удаления было бы негде показать, а фото осталось бы в
  // объявлении, хотя человек считает его удалённым.
  const [removingCount, setRemovingCount] = useState(0);

  const deleteServerPhoto = (photoId: number) => {
    if (removingPhotos.current.has(photoId)) return;
    confirmDestructive(t('owner.delete_photo_title'), undefined, async () => {
      if (removingPhotos.current.has(photoId)) return;
      removingPhotos.current.add(photoId);
      setRemovingCount(removingPhotos.current.size);
      setError(null);
      try {
        await providersApi.deletePhoto(photoId);
        setProvider((prev) =>
          prev ? { ...prev, photos: prev.photos.filter((p) => p.id !== photoId) } : prev,
        );
      } catch (e) {
        setError(e instanceof ApiError ? e.message : t('common.error_generic'));
      } finally {
        removingPhotos.current.delete(photoId);
        setRemovingCount(removingPhotos.current.size);
      }
    });
  };

  // Лента и просмотр строятся из одного списка: номер плитки в ленте должен
  // совпадать с номером фото в просмотре.
  const photos = useMemo(() => {
    const list: { key: string; uri: string; full: string; pending?: boolean; id?: number }[] = [];
    for (const p of provider?.photos ?? []) {
      const full = photoUrl(p.file_path);
      const thumb = photoUrl(p.thumb_path) ?? full;
      if (thumb) list.push({ key: `s-${p.id}`, uri: thumb, full: full ?? thumb, id: p.id });
    }
    for (const p of pendingPhotos) {
      list.push({ key: p.key, uri: p.uri, full: p.uri, pending: true });
    }
    return list;
  }, [provider?.photos, pendingPhotos]);
  const fullUris = useMemo(() => photos.map((p) => p.full), [photos]);

  const removePhoto = (key: string) => {
    const photo = photos.find((p) => p.key === key);
    if (!photo) return;
    // Фото с сервера удаляется насовсем — спрашиваем. Невыгруженное просто
    // убираем из очереди: его в любой момент можно выбрать заново.
    if (photo.id != null) deleteServerPhoto(photo.id);
    else setPendingPhotos((prev) => prev.filter((p) => p.key !== key));
  };

  const remove = () => {
    if (!provider || saveLock.current) return;
    const guid = provider.guid;
    const doRemove = async () => {
      setError(null);
      setDeleting(true);
      try {
        await providersApi.remove(guid);
      } catch (e) {
        setError(e instanceof ApiError ? e.message : t('common.error_generic'));
        setDeleting(false);
        return;
      }
      // Форму накрыли другим экраном: router увёл бы уже его. Карточки нет —
      // гасим форму, уйти с неё можно кнопкой «Назад» в шапке.
      if (!onTop.current) {
        setDeleting(false);
        setDone(true);
        return;
      }
      // Именно к списку, а не просто назад: форму могли открыть и не из
      // него, а удалённой карточке больше нигде нет места.
      router.dismissTo('/my-listings');
    };
    confirmDestructive(
      t('owner.delete_provider_confirm_title'),
      t('owner.delete_provider_confirm_text'),
      () => void doRemove(),
    );
  };

  // По карточке, а не только по параметру: после первого сохранения форма
  // уже правит созданную карточку, хотя открыта была как новая. По
  // параметру — чтобы заголовок правки стоял с первого кадра, пока грузится.
  const isEdit = !!provider || !!editingGuid;
  const title = t(isEdit ? 'owner.seller_profile_title' : 'owner.seller_profile_new');
  const header = <Stack.Screen options={{ headerShown: true, title }} />;

  if (loading) {
    return (
      <Screen>
        {header}
        <Loader />
      </Screen>
    );
  }

  // Пустую форму поверх ошибки не показываем: без справочника категорий её
  // не сохранить, а при правке сохранение завело бы вторую карточку вместо
  // изменения этой.
  if (loadError) {
    return (
      <Screen scroll>
        {header}
        <ErrorBanner message={loadError} />
        <Button label={t('common.retry')} variant="outline" onPress={() => void load()} />
      </Screen>
    );
  }

  // Ошибка у кнопки, а не вверху формы: форма длиннее экрана, кнопка
  // закреплена внизу, и полосу над первым полем после нажатия не видно.
  const fieldError = FIELD_ORDER.map((key) => errors[key]).find(Boolean) ?? null;
  const busy = saving || deleting || done;

  return (
    <Screen
      scroll
      footer={
        <View style={styles.footer}>
          {/* Ошибку поля диктору уже проговорили её Field или подпись под
              чипами — полоса лишь показывает её зрячим и второй раз не
              объявляет. */}
          <ErrorBanner message={error ?? fieldError} announce={!!error} />
          <Button
            label={t('common.save')}
            onPress={submit}
            busy={saving}
            disabled={deleting || done || removingCount > 0}
          />
        </View>
      }
    >
      {header}

      <Card>
        <Field label={t('owner.venue_city_label')} error={errors.city}>
          <SelectField
            value={city ? dictName(city, lang) : null}
            placeholder={t('owner.venue_city_placeholder')}
            onPress={() => {
              Keyboard.dismiss();
              setCityOpen('home');
            }}
            invalid={!!errors.city}
          />
        </Field>

        <Field label={t('owner.provider_name_label')} error={errors.name}>
          <Input
            ref={nameRef}
            value={name}
            onChangeText={(value) => {
              setName(value);
              clearErrors('name');
            }}
            placeholder={t('owner.provider_name_placeholder')}
            accessibilityLabel={t('owner.provider_name_label')}
            maxLength={NAME_MAX}
            invalid={!!errors.name}
          />
        </Field>

        <Field label={t('owner.provider_description_label')}>
          <Input
            value={description}
            onChangeText={setDescription}
            placeholder={t('owner.provider_description_placeholder')}
            accessibilityLabel={t('owner.provider_description_label')}
            maxLength={DESCRIPTION_MAX}
            multiline
          />
        </Field>

        {/* Телефон — как введён, без маски мобильного: у магазина бывает
            городской номер, а сервер хранит строку как есть. */}
        <Field label={t('owner.provider_phone_label')}>
          <Input
            value={phone}
            onChangeText={setPhone}
            placeholder={t('owner.venue_phone_placeholder')}
            accessibilityLabel={t('owner.provider_phone_label')}
            maxLength={PHONE_MAX}
            keyboardType="phone-pad"
          />
        </Field>
      </Card>

      <SectionLabel>{t('owner.service_cities_label')}</SectionLabel>
      <Text style={styles.sectionHint}>{t('owner.service_cities_hint')}</Text>
      {serviceCities.length > 0 ? (
        <ChipWrap>
          {serviceCities.map((c) => (
            <Chip
              key={c.id}
              label={`${dictName(c, lang)}  ✕`}
              selected
              onPress={() => removeServiceCity(c.id)}
            />
          ))}
        </ChipWrap>
      ) : null}
      <Button
        label={t('owner.service_city_add')}
        variant="outline"
        icon="plus"
        small
        disabled={busy || cities.length === 0}
        onPress={() => {
          Keyboard.dismiss();
          setCityOpen('service');
        }}
      />

      <SectionLabel>{t('owner.portfolio_label')}</SectionLabel>
      <Text style={styles.sectionHint}>{t('owner.portfolio_hint')}</Text>
      {provider ? (
        <Button
          label={t('owner.portfolio_open')}
          variant="outline"
          icon="image-multiple-outline"
          disabled={busy}
          onPress={() => pushOnce({ pathname: '/portfolio', params: { providerGuid: provider.guid } })}
        />
      ) : (
        <Text style={styles.sectionHint}>{t('owner.portfolio_after_save')}</Text>
      )}

      <SectionLabel>{t('owner.socials_label')}</SectionLabel>
      <Text style={styles.sectionHint}>{t('owner.socials_hint')}</Text>
      <Card>
        {SOCIAL_KEYS.map((key) => {
          const label = SOCIAL_NAMES[key] ?? t('provider.social_website');
          return (
            <Field key={key} label={label}>
              <Input
                value={socials[key]}
                onChangeText={(value) => setSocials((prev) => ({ ...prev, [key]: value }))}
                placeholder={t(SOCIAL_PLACEHOLDER_KEY[key])}
                accessibilityLabel={label}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType={key === 'whatsapp' ? 'phone-pad' : key === 'website' || key === 'youtube' ? 'url' : 'default'}
                maxLength={SOCIAL_MAX}
              />
            </Field>
          );
        })}
      </Card>

      {/* Новую карточку сервер создаёт опубликованной, снять с публикации
          можно только существующую — до сохранения переключатель был бы
          пустышкой. */}
      {provider ? (
        <RowGroup>
          <SwitchRow
            first
            label={t('owner.provider_is_active_label')}
            value={isActive}
            onValueChange={setIsActive}
            disabled={busy}
          />
        </RowGroup>
      ) : null}

      <SectionLabel>{t('owner.provider_photos_label')}</SectionLabel>
      <Card>
        <PhotoStrip
          photos={photos}
          limit={PHOTO_LIMIT}
          onAdd={addPhotos}
          onRemove={removePhoto}
          onOpen={setViewerIndex}
          busy={uploading}
          disabled={busy}
          hint={
            uploading
              ? t('owner.photos_uploading')
              : pendingPhotos.length > 0
                ? t('owner.photos_pending_hint')
                : undefined
          }
        />
      </Card>

      {provider ? (
        <VerificationCard
          providerGuid={provider.guid}
          initial={provider.verification}
          disabled={busy}
        />
      ) : null}

      {provider ? (
        <Button
          label={t('owner.delete_provider')}
          variant="outline"
          tone="danger"
          onPress={remove}
          busy={deleting}
          disabled={saving || done}
          style={styles.remove}
        />
      ) : null}

      <CityPicker
        visible={cityOpen !== null}
        cities={cities}
        selectedId={cityOpen === 'home' ? city?.id : undefined}
        onSelect={(picked) => {
          if (cityOpen === 'service') {
            addServiceCity(picked);
          } else {
            setCity(picked);
            clearErrors('city');
          }
        }}
        onClose={() => setCityOpen(null)}
      />

      <PhotoViewer
        visible={viewerIndex !== null}
        uris={fullUris}
        initialIndex={viewerIndex ?? 0}
        onClose={() => setViewerIndex(null)}
      />
    </Screen>
  );
}

/**
 * «Проверенный продавец»: продавец присылает БИН или ИИН, админ сверяет его
 * с реестром. Отдельно от «Сохранить»: это заявка на проверку, а не поле
 * карточки, и уходит она своим запросом.
 */
function VerificationCard({
  providerGuid,
  initial,
  disabled,
}: {
  providerGuid: string;
  initial: ProviderVerification | undefined;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const onTop = useOnTop();
  const [state, setState] = useState<ProviderVerification | undefined>(initial);
  const [bin, setBin] = useState(initial?.bin ?? '');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    if (bin.length !== BIN_DIGITS) {
      setError(t('owner.bin_invalid'));
      return;
    }
    setSending(true);
    setError(null);
    try {
      const res = await subscriptionApi.requestVerification(providerGuid, bin);
      if (onTop.current) setState(res.verification);
    } catch (e) {
      if (onTop.current) setError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      setSending(false);
    }
  };

  const sameBin = !!state?.bin && state.bin === bin;
  let badge: ReactNode = null;
  if (state?.verified_at && sameBin) {
    badge = <Badge label={t('owner.verify_done')} tone="success" />;
  } else if (state?.requested_at && sameBin) {
    badge = <Badge label={t('owner.verify_waiting')} tone="warning" />;
  }

  return (
    // Статус — строкой под заголовком, а не справа от него: рядом с ним
    // длинный заголовок обрезался бы.
    <Card title={t('owner.verify_title')} hint={t('owner.verify_hint')}>
      {badge ? <View style={styles.verifyBadge}>{badge}</View> : null}
      <Field label={t('owner.bin_label')} error={error ?? undefined}>
        <Input
          value={bin}
          onChangeText={(value) => {
            setBin(onlyDigits(value, BIN_DIGITS));
            setError(null);
          }}
          placeholder={t('owner.bin_placeholder')}
          accessibilityLabel={t('owner.bin_label')}
          keyboardType="number-pad"
          invalid={!!error}
        />
      </Field>
      {sameBin && (state?.verified_at || state?.requested_at) ? null : (
        <Button
          label={t('owner.verify_send')}
          variant="outline"
          onPress={() => void send()}
          busy={sending}
          disabled={disabled}
        />
      )}
      <Text style={styles.sectionHint}>{t('owner.verify_pro_note')}</Text>
    </Card>
  );
}

/** Соцсети с сервера — в поля формы (ссылкой, как сервер их хранит). */
function socialsDraft(value: OwnerProviderFull['socials'] | undefined): Record<SocialKey, string> {
  const out = { ...EMPTY_SOCIALS };
  if (!value) return out;
  for (const key of SOCIAL_KEYS) out[key] = value[key] ?? '';
  return out;
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    // Низ у Screen — строка: растягиваемся на всю ширину и ставим ошибку
    // над кнопкой столбиком.
    footer: { flex: 1, gap: 8 },
    sectionHint: { fontSize: 13, color: colors.muted, paddingHorizontal: 4 },
    verifyBadge: { flexDirection: 'row' },
    // Удаление — в самом низу и с отступом от остального: мимо него не
    // промахиваются, целясь в фото.
    remove: { marginTop: space.gap },
  });
