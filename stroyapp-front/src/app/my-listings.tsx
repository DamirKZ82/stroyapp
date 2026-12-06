import { MaterialCommunityIcons as Icon } from '@expo/vector-icons';
import { Stack, useFocusEffect } from 'expo-router';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  type ListRenderItem,
} from 'react-native';
import { useTranslation } from 'react-i18next';

import { ApiError, providersApi, subscriptionApi } from '@/api';
import type { OwnerProviderFull } from '@/api';
import type { ListingKind, PriceItem, SellerPlan } from '@/api/types';
import { Button } from '@/components/Button';
import { Card } from '@/components/Card';
import { Badge, EmptyState, ErrorBanner, Loader } from '@/components/Feedback';
import { LIST_CONTENT_FILL, Screen } from '@/components/Screen';
import { Segment } from '@/components/Segment';
import { Thumb } from '@/components/Thumb';
import { space, text, type ThemeColors } from '@/theme';
import { useColors, useThemedStyles } from '@/theme/scheme';
import { KIND_ICON, KIND_KEY } from '@/utils/category';
import { formatPrice } from '@/utils/format';
import { dictName } from '@/utils/i18nDict';
import { useLang } from '@/utils/lang';
import { pushOnce } from '@/utils/nav';
import { unitLabel } from '@/utils/priceUnit';

type Filter = 'all' | ListingKind;

/**
 * «Мой каталог»: все товары и услуги продавца. Каждая позиция — со своим
 * «Опубликовать»: клиенты видят только опубликованные. Сверху — профиль
 * продавца и его магазины: без магазинов товар не найдут в поиске по городу,
 * без городов услуг — услугу.
 */
export default function MyCatalogScreen() {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();

  const [provider, setProvider] = useState<OwnerProviderFull | null>(null);
  /** Профиля ещё нет: каталог заводить некуда. */
  const [noProfile, setNoProfile] = useState(false);
  const [plan, setPlan] = useState<SellerPlan | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Позиции, у которых сейчас меняется «Опубликовать». */
  const [toggling, setToggling] = useState<Set<string>>(new Set());

  const lastRequest = useRef(0);

  const load = useCallback(async () => {
    const request = ++lastRequest.current;
    try {
      const mine = await providersApi.my();
      const guid = mine.items[0]?.guid;
      const [full, sub] = await Promise.all([
        guid ? providersApi.get(guid) : Promise.resolve(null),
        // Тариф — только подсказка про лимит: без него экран работает.
        subscriptionApi.get().catch(() => null),
      ]);
      if (request !== lastRequest.current) return;
      setProvider(full?.provider ?? null);
      setNoProfile(!full);
      setPlan(sub?.plan ?? null);
      setError(null);
    } catch (e) {
      if (request !== lastRequest.current) return;
      setError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      if (request === lastRequest.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [t]);

  // По фокусу: и при первом открытии, и при возврате из формы позиции.
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void load();
  }, [load]);

  const togglePublished = useCallback(async (item: PriceItem) => {
    const guid = item.guid;
    if (!guid) return;
    setToggling((prev) => new Set(prev).add(guid));
    try {
      const res = await providersApi.patchItem(guid, { is_published: !(item.is_published ?? true) });
      setProvider((prev) =>
        prev ? { ...prev, items: prev.items.map((it) => (it.guid === guid ? res.item : it)) } : prev,
      );
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      setToggling((prev) => {
        const next = new Set(prev);
        next.delete(guid);
        return next;
      });
    }
  }, [t]);

  const providerGuid = provider?.guid;
  const openItem = useCallback((item: PriceItem) => {
    if (!providerGuid || !item.guid) return;
    pushOnce({ pathname: '/item-form', params: { providerGuid, itemGuid: item.guid } });
  }, [providerGuid]);

  const items = useMemo(
    () => (provider?.items ?? []).filter((it) => filter === 'all' || (it.kind ?? 'material') === filter),
    [provider?.items, filter],
  );

  const renderItem: ListRenderItem<PriceItem> = useCallback(
    ({ item }) => (
      <CatalogRow
        item={item}
        stores={provider?.stores.length ?? 0}
        busy={!!item.guid && toggling.has(item.guid)}
        onPress={openItem}
        onToggle={togglePublished}
      />
    ),
    [openItem, togglePublished, toggling, provider?.stores.length],
  );

  const screenOptions = { headerShown: true, title: t('owner.listings_title') };

  if (loading) {
    return (
      <Screen>
        <Stack.Screen options={screenOptions} />
        <Loader />
      </Screen>
    );
  }

  if (noProfile) {
    return (
      <Screen scroll>
        <Stack.Screen options={screenOptions} />
        <ErrorBanner message={error} />
        <EmptyState
          title={t('owner.catalog_need_profile_title')}
          subtitle={t('owner.catalog_need_profile_hint')}
          action={
            <Button label={t('owner.seller_profile_create')} icon="plus" onPress={() => pushOnce('/provider-form')} />
          }
        />
      </Screen>
    );
  }

  if (!provider) {
    return (
      <Screen scroll>
        <Stack.Screen options={screenOptions} />
        <ErrorBanner message={error ?? t('common.error_generic')} />
        <Button label={t('common.retry')} variant="outline" busy={refreshing} onPress={onRefresh} />
      </Screen>
    );
  }

  const guid = provider.guid;
  const addItem = () => pushOnce({ pathname: '/item-form', params: { providerGuid: guid } });
  const all = provider.items;
  const published = all.filter((it) => it.is_published ?? true).length;
  const hasMaterials = all.some((it) => (it.kind ?? 'material') === 'material');
  const hasServices = all.some((it) => it.kind === 'service');
  const materialsNoStore = all.filter(
    (it) => (it.kind ?? 'material') === 'material' && (it.is_published ?? true) && !(it.store_guids?.length),
  ).length;

  const header = (
    <View style={styles.header}>
      <ErrorBanner message={error} />

      <Card style={styles.profile}>
        <Thumb path={provider.photos[0]?.thumb_path ?? null} size={56} icon="storefront-outline" iconSize={28} />
        <View style={styles.profileText}>
          <Text style={styles.profileName} numberOfLines={1}>{provider.name}</Text>
          <Text style={styles.meta} numberOfLines={1}>
            {t('owner.catalog_counts', { count: all.length, published })}
          </Text>
          {!provider.is_active ? <Badge label={t('owner.provider_inactive')} tone="warning" /> : null}
        </View>
      </Card>
      <View style={styles.actions}>
        <Button
          label={t('owner.seller_profile_title')}
          variant="outline"
          small
          icon="account-edit-outline"
          onPress={() => pushOnce({ pathname: '/provider-form', params: { providerGuid: guid } })}
        />
        <Button
          label={t('owner.stores_button', { count: provider.stores.length })}
          variant="outline"
          small
          icon="store-marker-outline"
          onPress={() => pushOnce({ pathname: '/my-stores', params: { providerGuid: guid } })}
        />
      </View>

      {/* Без магазина товар не найдут в поиске по городу, без городов —
          услугу: продавец должен узнать об этом здесь, а не от покупателей. */}
      {hasMaterials && provider.stores.length === 0 ? (
        <Card style={styles.warn}>
          <Text style={styles.warnText}>{t('owner.catalog_no_stores')}</Text>
          <Button
            label={t('owner.store_add')}
            variant="outline"
            small
            onPress={() => pushOnce({ pathname: '/store-form', params: { providerGuid: guid } })}
          />
        </Card>
      ) : materialsNoStore > 0 ? (
        <Card style={styles.warn}>
          <Text style={styles.warnText}>{t('owner.catalog_items_no_store', { count: materialsNoStore })}</Text>
        </Card>
      ) : null}
      {hasServices && provider.service_cities.length === 0 ? (
        <Card style={styles.warn}>
          <Text style={styles.warnText}>{t('owner.catalog_no_service_cities')}</Text>
          <Button
            label={t('owner.seller_profile_title')}
            variant="outline"
            small
            onPress={() => pushOnce({ pathname: '/provider-form', params: { providerGuid: guid } })}
          />
        </Card>
      ) : null}
      {plan && published > plan.items_limit ? (
        <Card style={styles.warn}>
          <Text style={styles.warnText}>{t('owner.items_hidden_by_plan', { count: plan.items_limit })}</Text>
          <Button label={t('subscription.open')} variant="outline" small onPress={() => pushOnce('/subscription')} />
        </Card>
      ) : null}

      {all.length > 0 ? (
        <>
          <Button label={t('owner.catalog_add')} icon="plus" onPress={addItem} />
          {hasMaterials && hasServices ? (
            <Segment<Filter>
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: t('owner.catalog_filter_all') },
                { value: 'material', label: t(KIND_KEY.material) },
                { value: 'service', label: t(KIND_KEY.service) },
              ]}
            />
          ) : null}
        </>
      ) : null}
    </View>
  );

  return (
    <Screen>
      <Stack.Screen options={screenOptions} />
      <FlatList
        data={items}
        keyExtractor={(it, i) => it.guid ?? String(i)}
        renderItem={renderItem}
        contentContainerStyle={LIST_CONTENT_FILL}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
        ListHeaderComponent={header}
        ListEmptyComponent={
          all.length === 0 ? (
            <EmptyState
              title={t('owner.catalog_empty_title')}
              subtitle={t('owner.catalog_empty_hint')}
              action={<Button label={t('owner.catalog_add')} icon="plus" onPress={addItem} />}
            />
          ) : undefined
        }
      />
    </Screen>
  );
}

interface CatalogRowProps {
  item: PriceItem;
  /** Сколько всего магазинов у продавца. */
  stores: number;
  busy: boolean;
  onPress: (item: PriceItem) => void;
  onToggle: (item: PriceItem) => void;
}

/** Строка каталога: фото, название, категория, цена, где есть, «Опубликовать». */
const CatalogRow = memo(function CatalogRow({ item, stores, busy, onPress, onToggle }: CatalogRowProps) {
  const { t } = useTranslation();
  const lang = useLang();
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();
  const kind: ListingKind = item.kind ?? 'material';
  const published = item.is_published ?? true;
  const price = item.price != null
    ? [formatPrice(item.price), unitLabel(t, item.unit)].filter(Boolean).join(' ')
    : t('provider.price_negotiable');
  const where = kind === 'material'
    ? (item.store_guids?.length
      ? t('owner.item_stores_count', { count: item.store_guids.length, total: stores })
      : t('owner.item_no_stores'))
    : null;

  return (
    <Pressable
      onPress={() => onPress(item)}
      accessibilityRole="button"
      style={({ pressed }) => pressed && styles.pressed}
    >
      <Card style={styles.card}>
        <Thumb path={item.thumb_path ?? null} size={56} icon={KIND_ICON[kind]} iconSize={26} />
        <View style={styles.body}>
          <Text style={styles.name} numberOfLines={2}>{item.name}</Text>
          <Text style={styles.meta} numberOfLines={1}>
            {[t(KIND_KEY[kind]), item.category ? dictName(item.category, lang) : null].filter(Boolean).join(' · ')}
          </Text>
          <Text style={styles.price} numberOfLines={1}>{price}</Text>
          {where ? <Text style={styles.meta} numberOfLines={1}>{where}</Text> : null}
        </View>
        {/* Своя кнопка, а не Switch: системный ниже 44 и hitSlop не слушает. */}
        <Pressable
          onPress={() => onToggle(item)}
          disabled={busy}
          accessibilityRole="switch"
          accessibilityLabel={t('owner.item_published')}
          accessibilityState={{ checked: published, disabled: busy }}
          style={({ pressed }) => [styles.publish, (pressed || busy) && styles.pressed]}
        >
          <Icon
            name={published ? 'eye-outline' : 'eye-off-outline'}
            size={22}
            color={published ? colors.primary : colors.muted}
          />
          <Text style={[styles.publishText, published && { color: colors.primary }]}>
            {published ? t('owner.item_published_short') : t('owner.item_hidden_short')}
          </Text>
        </Pressable>
        <Icon
          name="chevron-right"
          size={20}
          color={colors.muted}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        />
      </Card>
    </Pressable>
  );
});

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    header: { gap: space.gap },
    profile: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12 },
    profileText: { flex: 1, minWidth: 0, gap: 2, alignItems: 'flex-start' },
    profileName: { fontSize: text.subtitle, fontWeight: '700', color: colors.text },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    warn: { gap: 8, backgroundColor: `${colors.warning}1F` },
    warnText: { fontSize: text.caption, lineHeight: 20, color: colors.text },
    pressed: { opacity: 0.7 },
    card: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 },
    body: { flex: 1, minWidth: 0, gap: 2 },
    name: { fontSize: text.body, fontWeight: '600', color: colors.text },
    meta: { fontSize: text.caption, color: colors.muted },
    price: { fontSize: text.caption, fontWeight: '600', color: colors.primary },
    publish: { alignItems: 'center', justifyContent: 'center', gap: 2, minWidth: 64, minHeight: 48 },
    publishText: { fontSize: 11, color: colors.muted },
  });
