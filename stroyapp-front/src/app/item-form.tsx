import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ApiError, dictsApi, providersApi } from '@/api';
import type { CatalogItemBody } from '@/api/providers';
import type { Category, ListingKind, PriceUnit, SellerStore } from '@/api/types';
import { Button } from '@/components/Button';
import { Card, RowGroup, SectionLabel, SwitchRow } from '@/components/Card';
import { Chip, ChipWrap } from '@/components/Chip';
import { ErrorBanner, Loader } from '@/components/Feedback';
import { Field, Input, SelectField } from '@/components/Field';
import { Screen } from '@/components/Screen';
import { Segment } from '@/components/Segment';
import { Sheet } from '@/components/Sheet';
import { Thumb } from '@/components/Thumb';
import { space, type ThemeColors } from '@/theme';
import { useThemedStyles } from '@/theme/scheme';
import { confirmDestructive, showThen } from '@/utils/alert';
import { defaultUnit, KIND_KEY, KINDS } from '@/utils/category';
import { dictName } from '@/utils/i18nDict';
import { useLang } from '@/utils/lang';
import { pushOnce, useOnTop } from '@/utils/nav';
import { intOrNull, onlyDigits } from '@/utils/number';
import { pickPhotos } from '@/utils/pickPhotos';
import { UNITS, unitName } from '@/utils/priceUnit';

// Пределы сервера (routers/r27_seller.py).
const NAME_MAX = 300;
const DESCRIPTION_MAX = 1000;
/** Девять цифр — это до 999 999 999 ₸; сервер принимает цену до миллиарда. */
const PRICE_DIGITS = 9;

/**
 * Позиция каталога: товар или услуга. Товар отмечают в магазинах, где он
 * есть, — по ним его находят в поиске по городу; услугу находят по городам
 * услуг из профиля. Цена одна на все магазины.
 */
export default function ItemFormScreen() {
  const { t } = useTranslation();
  const lang = useLang();
  const styles = useThemedStyles(makeStyles);
  const { providerGuid, itemGuid } = useLocalSearchParams<{ providerGuid: string; itemGuid?: string }>();
  const onTop = useOnTop();

  const [categories, setCategories] = useState<Category[]>([]);
  const [stores, setStores] = useState<SellerStore[]>([]);
  const [serviceCityNames, setServiceCityNames] = useState<string[]>([]);
  /** guid позиции на сервере: после первого сохранения форма правит её. */
  const [savedGuid, setSavedGuid] = useState<string | null>(itemGuid || null);

  const [kind, setKind] = useState<ListingKind>('material');
  const [categoryId, setCategoryId] = useState<number | null>(null);
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [unit, setUnit] = useState<PriceUnit>(defaultUnit('material'));
  const [description, setDescription] = useState('');
  const [photo, setPhoto] = useState<{ photo_path: string; thumb_path: string } | null>(null);
  const [published, setPublished] = useState(true);
  const [storeGuids, setStoreGuids] = useState<string[]>([]);

  const [unitOpen, setUnitOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [categoryError, setCategoryError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [cats, full] = await Promise.all([
        dictsApi.categories(),
        providersApi.get(providerGuid),
      ]);
      setCategories(cats.items);
      const p = full.provider;
      setStores(p.stores);
      setServiceCityNames((p.service_cities ?? []).map((c) => dictName(c, lang)));
      const item = itemGuid ? p.items.find((it) => it.guid === itemGuid) : undefined;
      if (item) {
        const k = item.kind ?? 'material';
        setKind(k);
        setCategoryId(item.category_id ?? null);
        setName(item.name);
        setPrice(item.price != null ? String(item.price) : '');
        setUnit(item.unit);
        setDescription(item.description ?? '');
        setPhoto(item.photo_path && item.thumb_path
          ? { photo_path: item.photo_path, thumb_path: item.thumb_path }
          : null);
        setPublished(item.is_published ?? true);
        setStoreGuids(item.store_guids ?? []);
      } else if (itemGuid) {
        setLoadError(t('owner.item_not_found'));
      } else if (p.stores.length === 1) {
        // Один магазин — новая позиция сразу в нём: отмечать нечего выбирать.
        setStoreGuids([p.stores[0].guid]);
      }
    } catch (e) {
      setLoadError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      setLoading(false);
    }
  }, [providerGuid, itemGuid, lang, t]);

  // Один раз при открытии: повторная загрузка (смена языка) стёрла бы набранное.
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void load();
  }, [load]);

  const selectKind = (next: ListingKind) => {
    if (next === kind) return;
    setKind(next);
    // Категория другого вида к новому не подходит.
    if (categories.find((c) => c.id === categoryId)?.kind !== next) setCategoryId(null);
    if (!savedGuid) setUnit(defaultUnit(next));
  };

  const toggleStore = (guid: string) =>
    setStoreGuids((prev) => (prev.includes(guid) ? prev.filter((g) => g !== guid) : [...prev, guid]));

  const pickPhoto = async () => {
    if (photoBusy) return;
    const picked = await pickPhotos(1);
    if (!picked || picked.length === 0) return;
    setPhotoBusy(true);
    setError(null);
    try {
      setPhoto(await providersApi.uploadItemPhoto(providerGuid, picked[0]));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      setPhotoBusy(false);
    }
  };

  const saveLock = useRef(false);

  const submit = async () => {
    if (saveLock.current) return;
    const nErr = name.trim() ? null : t('owner.item_name_required');
    const cErr = categoryId ? null : t('owner.provider_category_required');
    setNameError(nErr);
    setCategoryError(cErr);
    if (nErr || cErr) {
      setError(null);
      return;
    }
    const body: CatalogItemBody = {
      kind,
      category_id: categoryId,
      name: name.trim(),
      price: intOrNull(price),
      unit,
      description: description.trim() || null,
      photo_path: photo?.photo_path ?? null,
      thumb_path: photo?.thumb_path ?? null,
      is_published: published,
      store_guids: kind === 'material' ? storeGuids : [],
    };
    saveLock.current = true;
    Keyboard.dismiss();
    setSaving(true);
    setError(null);
    try {
      if (savedGuid) {
        await providersApi.patchItem(savedGuid, body);
      } else {
        const res = await providersApi.createItem(providerGuid, body);
        setSavedGuid(res.item.guid ?? null);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('common.error_generic'));
      setSaving(false);
      saveLock.current = false;
      return;
    }
    setSaving(false);
    if (!onTop.current) {
      saveLock.current = false;
      return;
    }
    showThen(t('common.saved'), undefined, () => {
      if (!onTop.current) return;
      if (router.canGoBack()) router.back();
      else router.replace('/my-listings');
    });
  };

  const remove = () => {
    if (!savedGuid || saveLock.current) return;
    const guid = savedGuid;
    confirmDestructive(t('owner.item_delete_title'), undefined, async () => {
      setDeleting(true);
      setError(null);
      try {
        await providersApi.deleteItem(guid);
      } catch (e) {
        setError(e instanceof ApiError ? e.message : t('common.error_generic'));
        setDeleting(false);
        return;
      }
      if (!onTop.current) return;
      router.dismissTo('/my-listings');
    });
  };

  const title = t(savedGuid ? 'owner.item_form_edit' : 'owner.item_form_new');
  const header = <Stack.Screen options={{ headerShown: true, title }} />;

  if (loading) {
    return (
      <Screen>
        {header}
        <Loader />
      </Screen>
    );
  }
  if (loadError) {
    return (
      <Screen scroll>
        {header}
        <ErrorBanner message={loadError} />
        <Button label={t('common.retry')} variant="outline" onPress={() => void load()} />
      </Screen>
    );
  }

  const busy = saving || deleting;

  return (
    <Screen
      scroll
      footer={
        <View style={styles.footer}>
          <ErrorBanner message={error ?? nameError ?? categoryError} announce={!!error} />
          <Button label={t('common.save')} onPress={submit} busy={saving} disabled={deleting || photoBusy} />
        </View>
      }
    >
      {header}

      <Segment
        value={kind}
        options={KINDS.map((k) => ({ value: k, label: t(KIND_KEY[k]) }))}
        onChange={selectKind}
        disabled={busy}
      />

      <SectionLabel>{t('owner.provider_category_label')}</SectionLabel>
      <ChipWrap>
        {categories.filter((c) => c.kind === kind).map((c) => (
          <Chip
            key={c.id}
            label={dictName(c, lang)}
            selected={categoryId === c.id}
            onPress={() => {
              setCategoryId(c.id);
              setCategoryError(null);
              // Новой позиции — единицу, привычную для категории: аренда идёт
              // посуточно, спецтехника — рейсами. У готовой не трогаем выбранное.
              if (!savedGuid) setUnit(defaultUnit(c.kind, c.code));
            }}
          />
        ))}
      </ChipWrap>

      <Card>
        <Field label={t('owner.item_name_label_single')} error={nameError ?? undefined}>
          <Input
            value={name}
            onChangeText={(v) => {
              setName(v);
              setNameError(null);
            }}
            placeholder={
              kind === 'material'
                ? t('owner.item_name_placeholder_material')
                : t('owner.item_name_placeholder_service')
            }
            accessibilityLabel={t('owner.item_name_label_single')}
            maxLength={NAME_MAX}
            invalid={!!nameError}
          />
        </Field>
        <View style={styles.pair}>
          <View style={styles.half}>
            <Field label={t('owner.item_price_label')}>
              <Input
                value={price}
                onChangeText={(v) => setPrice(onlyDigits(v, PRICE_DIGITS))}
                placeholder={t('owner.item_price_placeholder')}
                accessibilityLabel={t('owner.item_price_label')}
                keyboardType="number-pad"
              />
            </Field>
          </View>
          <View style={styles.half}>
            <Field label={t('owner.item_unit_label')}>
              <SelectField
                value={unitName(t, unit)}
                placeholder={t('owner.unit_placeholder')}
                onPress={() => {
                  Keyboard.dismiss();
                  setUnitOpen(true);
                }}
              />
            </Field>
          </View>
        </View>
        <Field label={t('owner.item_description_label')}>
          <Input
            value={description}
            onChangeText={setDescription}
            placeholder={t('owner.item_description_placeholder')}
            accessibilityLabel={t('owner.item_description_label')}
            maxLength={DESCRIPTION_MAX}
            multiline
            style={styles.description}
          />
        </Field>
        <View style={styles.photoRow}>
          {photo ? <Thumb path={photo.thumb_path} size={64} /> : null}
          <Button
            label={
              photoBusy
                ? t('owner.item_photo_uploading')
                : photo ? t('owner.item_photo_change') : t('owner.item_photo_add')
            }
            variant="text"
            icon="camera-plus-outline"
            small
            busy={photoBusy}
            disabled={busy}
            onPress={() => void pickPhoto()}
          />
          {photo ? (
            <Button
              label={t('owner.item_photo_remove')}
              variant="text"
              tone="danger"
              small
              disabled={busy}
              onPress={() => setPhoto(null)}
            />
          ) : null}
        </View>
      </Card>

      <RowGroup>
        <SwitchRow
          first
          label={t('owner.item_published')}
          hint={t('owner.item_published_hint')}
          value={published}
          onValueChange={setPublished}
          disabled={busy}
        />
      </RowGroup>

      {kind === 'material' ? (
        <>
          <SectionLabel>{t('owner.item_stores_label')}</SectionLabel>
          {stores.length > 0 ? (
            <>
              <Text style={styles.hint}>{t('owner.item_stores_hint')}</Text>
              <RowGroup>
                {stores.map((store, index) => (
                  <SwitchRow
                    key={store.guid}
                    first={index === 0}
                    label={[dictName(store.city, lang), store.name].filter(Boolean).join(' · ')}
                    hint={store.address}
                    value={storeGuids.includes(store.guid)}
                    onValueChange={() => toggleStore(store.guid)}
                    disabled={busy}
                  />
                ))}
              </RowGroup>
            </>
          ) : (
            <Text style={styles.hint}>{t('owner.catalog_no_stores')}</Text>
          )}
          <Button
            label={t('owner.store_add')}
            variant="outline"
            small
            icon="plus"
            disabled={busy}
            onPress={() => pushOnce({ pathname: '/store-form', params: { providerGuid } })}
          />
        </>
      ) : (
        <>
          <SectionLabel>{t('owner.service_cities_label')}</SectionLabel>
          <Text style={styles.hint}>
            {serviceCityNames.length > 0
              ? t('owner.item_service_cities', { cities: serviceCityNames.join(', ') })
              : t('owner.catalog_no_service_cities')}
          </Text>
        </>
      )}

      {savedGuid ? (
        <Button
          label={t('owner.item_delete')}
          variant="outline"
          tone="danger"
          onPress={remove}
          busy={deleting}
          disabled={saving}
          style={styles.remove}
        />
      ) : null}

      <Sheet visible={unitOpen} onClose={() => setUnitOpen(false)} title={t('owner.unit_sheet_title')}>
        <ChipWrap>
          {UNITS.map((u) => (
            <Chip
              key={u}
              label={unitName(t, u) ?? u}
              selected={unit === u}
              onPress={() => {
                setUnit(u);
                setUnitOpen(false);
              }}
            />
          ))}
        </ChipWrap>
      </Sheet>
    </Screen>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    footer: { flex: 1, gap: 8 },
    pair: { flexDirection: 'row', gap: space.gap },
    half: { flex: 1, minWidth: 0 },
    description: { minHeight: 64 },
    photoRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
    hint: { fontSize: 13, color: colors.muted, paddingHorizontal: 4 },
    remove: { marginTop: space.gap },
  });
