import { MaterialCommunityIcons as Icon } from '@expo/vector-icons';
import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View, type ListRenderItem } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ApiError, providersApi } from '@/api';
import type { SellerStore } from '@/api/types';
import { Button } from '@/components/Button';
import { Card } from '@/components/Card';
import { EmptyState, ErrorBanner, Loader } from '@/components/Feedback';
import { LIST_CONTENT_FILL, Screen } from '@/components/Screen';
import { space, text, type ThemeColors } from '@/theme';
import { useColors, useThemedStyles } from '@/theme/scheme';
import { dictName } from '@/utils/i18nDict';
import { useLang } from '@/utils/lang';
import { pushOnce } from '@/utils/nav';

/**
 * «Мои магазины»: точки продаж продавца. В каждом товаре отмечают, в каких
 * магазинах он есть, — по городу магазина товар и находят в поиске.
 */
export default function MyStoresScreen() {
  const { t } = useTranslation();
  const lang = useLang();
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();
  const { providerGuid } = useLocalSearchParams<{ providerGuid: string }>();

  const [stores, setStores] = useState<SellerStore[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastRequest = useRef(0);

  const load = useCallback(async () => {
    const request = ++lastRequest.current;
    try {
      const res = await providersApi.get(providerGuid);
      if (request !== lastRequest.current) return;
      setStores(res.provider.stores);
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
  }, [providerGuid, t]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const add = useCallback(() => pushOnce({ pathname: '/store-form', params: { providerGuid } }), [providerGuid]);

  const renderItem: ListRenderItem<SellerStore> = useCallback(
    ({ item }) => (
      <Pressable
        onPress={() => pushOnce({ pathname: '/store-form', params: { providerGuid, storeGuid: item.guid } })}
        accessibilityRole="button"
        style={({ pressed }) => pressed && styles.pressed}
      >
        <Card style={styles.card}>
          <Icon name="store-marker-outline" size={26} color={colors.primary} />
          <View style={styles.body}>
            <Text style={styles.name} numberOfLines={1}>
              {[dictName(item.city, lang), item.name].filter(Boolean).join(' · ')}
            </Text>
            <Text style={styles.meta} numberOfLines={2}>{item.address}</Text>
            {item.hours ? <Text style={styles.meta} numberOfLines={1}>{item.hours}</Text> : null}
          </View>
          <Icon
            name="chevron-right"
            size={20}
            color={colors.muted}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          />
        </Card>
      </Pressable>
    ),
    [providerGuid, lang, styles, colors],
  );

  const screenOptions = { headerShown: true, title: t('owner.stores_title') };

  if (loading) {
    return (
      <Screen>
        <Stack.Screen options={screenOptions} />
        <Loader />
      </Screen>
    );
  }

  return (
    <Screen>
      <Stack.Screen options={screenOptions} />
      <FlatList
        data={stores}
        keyExtractor={(s) => s.guid}
        renderItem={renderItem}
        contentContainerStyle={LIST_CONTENT_FILL}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void load();
            }}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
        ListHeaderComponent={
          error || stores.length > 0 ? (
            <View style={styles.header}>
              <ErrorBanner message={error} />
              <Text style={styles.meta}>{t('owner.stores_hint')}</Text>
              {stores.length > 0 ? <Button label={t('owner.store_add')} icon="plus" onPress={add} /> : null}
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          error ? undefined : (
            <EmptyState
              title={t('owner.stores_empty_title')}
              subtitle={t('owner.stores_hint')}
              action={<Button label={t('owner.store_add')} icon="plus" onPress={add} />}
            />
          )
        }
      />
    </Screen>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    header: { gap: space.gap },
    pressed: { opacity: 0.7 },
    card: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12 },
    body: { flex: 1, minWidth: 0, gap: 2 },
    name: { fontSize: text.body, fontWeight: '600', color: colors.text },
    meta: { fontSize: text.caption, color: colors.muted },
  });
