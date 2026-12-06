import { MaterialCommunityIcons as Icon } from '@expo/vector-icons';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Image } from 'expo-image';
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ApiError, chatsApi, providersApi, reviewsApi } from '@/api';
import type {
  ListingKind, PortfolioWork, PriceItem, PublicProviderDetails, Review, ReviewsResponse,
  SellerStore, SocialKey,
} from '@/api/types';
import { Button } from '@/components/Button';
import { Card, RowGroup, SectionLabel } from '@/components/Card';
import { Chip, ChipWrap } from '@/components/Chip';
import { FavoriteHeart } from '@/components/FavoriteHeart';
import { ErrorBanner, Loader } from '@/components/Feedback';
import { PhotoGallery } from '@/components/PhotoGallery';
import { RatingInline } from '@/components/RatingInline';
import { ReviewList } from '@/components/ReviewList';
import { Screen } from '@/components/Screen';
import { PhotoViewer } from '@/components/PhotoViewer';
import { Sheet } from '@/components/Sheet';
import { Thumb } from '@/components/Thumb';
import { useFavoritesStore } from '@/store/favoritesStore';
import { useRequireAuth } from '@/store/useRequireAuth';
import { FILL, radius, space, text, type ThemeColors } from '@/theme';
import { useColors, useThemedStyles } from '@/theme/scheme';
import { formatPrice } from '@/utils/format';
import { dictName } from '@/utils/i18nDict';
import { useLang } from '@/utils/lang';
import { callPhone, openPage, openRouteIn2Gis } from '@/utils/links';
import { photoUrl } from '@/utils/photo';
import { formatKzPhoneDisplay } from '@/utils/phone';
import { pushOnce, useOnTop } from '@/utils/nav';
import { unitLabel } from '@/utils/priceUnit';

/** Столько позиций прайса видно сразу, остальные — по кнопке. */
const ITEMS_PREVIEW = 15;

/** Соцсети на карточке: порядок, значок и название (имена собственные не переводятся). */
const SOCIALS: { key: SocialKey; icon: 'instagram' | 'whatsapp' | 'send' | 'music-note' | 'youtube' | 'web'; name: string | null }[] = [
  { key: 'instagram', icon: 'instagram', name: 'Instagram' },
  { key: 'whatsapp', icon: 'whatsapp', name: 'WhatsApp' },
  { key: 'telegram', icon: 'send', name: 'Telegram' },
  { key: 'tiktok', icon: 'music-note', name: 'TikTok' },
  { key: 'youtube', icon: 'youtube', name: 'YouTube' },
  { key: 'website', icon: 'web', name: null },
];

/** Заголовки разделов каталога по виду позиции. */
const KIND_SECTION_KEY: Record<ListingKind, string> = {
  material: 'provider.items_material',
  service: 'provider.items_service',
};

/**
 * Карточка продавца — то, что видит клиент: каталог товаров и услуг, где они
 * есть (магазины, города услуг), портфолио, описание, контакты, отзывы.
 *
 * Прокрутка своя, а не <Screen scroll>: у того отступы по краям, а фото
 * здесь идут от края до края экрана.
 */
export default function ProviderScreen() {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();
  const lang = useLang();
  const { providerGuid, fromChat } = useLocalSearchParams<{ providerGuid?: string; fromChat?: string }>();

  const [provider, setProvider] = useState<PublicProviderDetails | null>(null);
  const [reviews, setReviews] = useState<ReviewsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  // Храним не готовый текст, а только сообщение сервера (null — причина
  // неизвестна): общий текст подставляется при отрисовке. Иначе t попадает в
  // зависимости загрузки, а язык меняется при входе (шторка входа ставит язык
  // из профиля) — и карточка перезапрашивалась бы с вертушкой прямо под ней.
  const [failure, setFailure] = useState<{ message: string | null } | null>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const [allItems, setAllItems] = useState(false);
  // Позиция каталога, открытая подробно (фото во весь размер, описание).
  const [itemDetails, setItemDetails] = useState<PriceItem | null>(null);
  const [viewer, setViewer] = useState<{ uris: string[]; index: number } | null>(null);

  const isFav = useFavoritesStore((s) => (providerGuid ? s.guids.has(providerGuid) : false));
  const toggleProviderFav = useFavoritesStore((s) => s.toggleProvider);
  const requireAuth = useRequireAuth();

  // Номер последнего запроса: ответ более раннего (потянули обновить дважды,
  // сменился guid) не должен затирать более свежие данные.
  const requestId = useRef(0);
  // Замок, а не только chatBusy: состояние доходит до кнопки со следующей
  // отрисовкой, и быстрое двойное нажатие открыло бы чат дважды.
  const chatLock = useRef(false);
  // Перед глазами ли экран. Чат открывается запросом, и пока он идёт, человек
  // может уйти назад или нажать «Забронировать»: без этой проверки чат (или
  // окно с ошибкой) выскочил бы уже поверх другого экрана. Шторка входа и
  // просмотр фото — не экраны, с ними фокус остаётся здесь.
  const onTop = useOnTop();

  const load = useCallback(
    async (mode: 'initial' | 'refresh') => {
      const id = ++requestId.current;
      if (!providerGuid) {
        setFailure({ message: null });
        setLoading(false);
        return;
      }
      if (mode === 'refresh') {
        setRefreshing(true);
      } else {
        setLoading(true);
        setProvider(null);
        setReviews(null);
      }
      setFailure(null);
      try {
        const [providerAnswer, reviewsAnswer] = await Promise.all([
          providersApi.getPublic(providerGuid),
          reviewsApi.listProvider(providerGuid),
        ]);
        if (id !== requestId.current) return;
        setProvider(providerAnswer.provider);
        setReviews(reviewsAnswer);
      } catch (e) {
        if (id !== requestId.current) return;
        setFailure({ message: e instanceof ApiError ? e.message : null });
      } finally {
        if (id === requestId.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [providerGuid],
  );

  useEffect(() => {
    void load('initial');
    // Экран закрыли раньше ответа: сдвигаем номер, и ответ отбрасывается как
    // устаревший.
    return () => {
      requestId.current += 1;
    };
  }, [load]);

  const error = failure ? (failure.message ?? t('common.error_generic')) : null;

  if (loading) {
    return (
      <Screen>
        <Stack.Screen options={{ headerShown: true, title: '' }} />
        <Loader />
      </Screen>
    );
  }

  if (!provider) {
    return (
      <Screen scroll>
        <Stack.Screen options={{ headerShown: true, title: '' }} />
        <ErrorBanner message={error ?? t('common.error_generic')} />
        {/* Без guid повторять нечего: экран открыли по неполному адресу. */}
        {providerGuid ? (
          <Button label={t('common.retry')} variant="outline" onPress={() => void load('initial')} />
        ) : null}
      </Screen>
    );
  }

  const guid = provider.guid;

  // !isFav берём в момент нажатия, а не после входа: гость нажал пустое
  // сердце, чтобы добавить, — и после входа объявление должно добавиться,
  // даже если избранное аккаунта к этому мигу уже подгрузилось.
  const toggleFavorite = () =>
    requireAuth('favorite', () => {
      void toggleProviderFav(guid, !isFav);
    });

  const openChat = () =>
    requireAuth('message', async () => {
      if (chatLock.current) return;
      chatLock.current = true;
      setChatBusy(true);
      try {
        const answer = await chatsApi.openWithProvider(guid);
        if (!onTop.current) return;
        // Карточку открыли из этого же чата: класть его второй копией поверх
        // не нужно — он уже лежит под карточкой, достаточно вернуться.
        if (fromChat && answer.chat_guid === fromChat) {
          router.back();
        } else {
          pushOnce({ pathname: '/chat', params: { chatGuid: answer.chat_guid } });
        }
      } catch (e) {
        // Раньше ошибка глоталась, и кнопка «Написать» просто ничего не делала.
        if (onTop.current) Alert.alert(e instanceof ApiError ? e.message : t('common.error_generic'));
      } finally {
        chatLock.current = false;
        setChatBusy(false);
      }
    });

  // С позиции прайса — заявка уже с её названием: остаётся дописать количество.
  const book = (item?: PriceItem) =>
    requireAuth('book', () => {
      pushOnce({
        pathname: '/booking-form',
        params: item ? { providerGuid: guid, initialComment: `${item.name} — ` } : { providerGuid: guid },
      });
    });

  // Жалоба — только от вошедшего: у неё должен быть автор. Название идёт
  // параметром, чтобы форма показала, на что она.
  const report = () =>
    requireAuth('generic', () => {
      pushOnce({
        pathname: '/report',
        params: { targetType: 'provider', targetGuid: guid, subjectName: provider.name },
      });
    });
  const reportReview = (review: Review) =>
    requireAuth('generic', () => {
      pushOnce({
        pathname: '/report',
        params: { targetType: 'review', targetGuid: review.guid, subjectName: review.client_name },
      });
    });

  // «Цена от» — как в поиске: самая дешёвая позиция прайса, а без прайса —
  // цена, которую продавец указал сам. Иначе карточка с ценами в прайсе
  // писала бы «Цена договорная», а поиск — «от 120 ₸».
  const cheapest = provider.items.reduce<PriceItem | null>(
    (best, it) => (it.price != null && (best?.price == null || it.price < best.price) ? it : best),
    null,
  );
  const priceFrom = cheapest?.price ?? provider.price_from;
  const unit = unitLabel(t, cheapest ? cheapest.unit : provider.price_unit);
  // Товары и услуги — отдельными разделами. Длинный каталог целиком растянул
  // бы карточку на десятки экранов: сначала начало, остальное по кнопке.
  const itemGroups = (['material', 'service'] as ListingKind[])
    .map((kind) => ({ kind, items: provider.items.filter((it) => (it.kind ?? 'material') === kind) }))
    .filter((group) => group.items.length > 0);
  const stores = provider.stores ?? [];
  const serviceCities = provider.service_cities ?? [];
  const storesOf = (item: PriceItem): SellerStore[] =>
    item.kind === 'service' ? [] : stores.filter((st) => item.store_guids?.includes(st.guid));
  // Превью-колонку держим у всех строк, если фото есть хоть у одной: так
  // названия стоят ровно одно под другим.
  const hasItemPhotos = provider.items.some((it) => !!it.thumb_path);
  const works = provider.works ?? [];
  const socials = SOCIALS.filter((s) => !!provider.socials?.[s.key]);
  const openWork = (work: PortfolioWork) => {
    if (work.photos.length === 0) return;
    setViewer({ uris: work.photos.map((p) => photoUrl(p.file_path) ?? ''), index: 0 });
  };
  const { phone, latitude, longitude } = provider;
  // Проверка на истинность, а не на null: ноль тоже считаем «координат
  // нет» — точки 0,0 в Казахстане не бывает, а маршрут в океан не нужен.
  const coords = latitude && longitude ? { latitude, longitude } : null;

  return (
    <Screen
      footer={
        <>
          <Button
            label={t('listing.chat_button')}
            variant="outline"
            busy={chatBusy}
            onPress={openChat}
            style={styles.chatButton}
          />
          <Button label={t('listing.book_button')} onPress={() => book()} style={styles.bookButton} />
        </>
      }
    >
      <Stack.Screen options={{ headerShown: true, title: provider.name }} />
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void load('refresh')}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
      >
        <View>
          <PhotoGallery photos={provider.photos} />
          {/* Сердце — сосед галереи, а не её ребёнок: нажатие на него не
              должно открывать фото на весь экран. */}
          <FavoriteHeart isFavorite={isFav} onPress={toggleFavorite} />
        </View>

        <View style={styles.body}>
          {/* Обновление не удалось, но старые данные есть — показываем их,
              а не пустой экран с ошибкой. */}
          <ErrorBanner message={error} />

          <View style={styles.head}>
            <Text style={styles.name}>{provider.name}</Text>
            {provider.verified ? (
              // Значок скрыт от диктора: подпись рядом говорит то же словами.
              <View style={styles.verified}>
                <Icon
                  name="check-decagram"
                  size={18}
                  color={colors.success}
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                />
                <Text style={styles.verifiedText}>{t('provider.verified_long')}</Text>
              </View>
            ) : null}
            <Text style={styles.sub}>
              {[provider.category ? dictName(provider.category, lang) : null, dictName(provider.city, lang)]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            {provider.address ? (
              <Text style={styles.sub} selectable>
                {provider.address}
              </Text>
            ) : null}
            {reviews && reviews.reviews_count > 0 ? (
              <RatingInline
                avg={reviews.avg_rating}
                count={reviews.reviews_count}
                style={styles.rating}
              />
            ) : null}
          </View>

          <Card style={styles.priceCard}>
            {priceFrom != null ? (
              <>
                <Text style={styles.price}>{formatPrice(priceFrom)}</Text>
                {/* «от» стоит под ценой, а не перед ней: в казахском оно идёт
                    после числа («50 000 ₸ бастап»), и одной строкой на оба
                    языка это не склеить. */}
                <Text style={styles.priceHint}>
                  {[t('provider.price_from_prefix'), unit].filter(Boolean).join(' · ')}
                </Text>
              </>
            ) : (
              <Text style={styles.noPrice}>
                {[t('provider.price_negotiable'), unit].filter(Boolean).join(' · ')}
              </Text>
            )}
          </Card>

          {itemGroups.map((group) => {
            const shown = allItems ? group.items : group.items.slice(0, ITEMS_PREVIEW);
            return (
              <View key={group.kind} style={styles.section}>
                <SectionLabel>{t(KIND_SECTION_KEY[group.kind])}</SectionLabel>
                <RowGroup>
                  {shown.map((item, index) => {
                    const price =
                      item.price != null
                        ? [formatPrice(item.price), unitLabel(t, item.unit)].filter(Boolean).join(' ')
                        : t('provider.price_negotiable');
                    const inStores = storesOf(item);
                    const where = inStores.length > 0
                      ? t('provider.item_in_stores', { count: inStores.length })
                      : null;
                    return (
                      <Pressable
                        key={item.guid ?? `${index}`}
                        // Позиция открывается подробно: фото, описание, где есть.
                        onPress={() => setItemDetails(item)}
                        accessibilityRole="button"
                        accessibilityLabel={[item.name, item.description, where, price].filter(Boolean).join(', ')}
                        style={({ pressed }) => [
                          styles.itemRow,
                          index > 0 && styles.itemDivided,
                          pressed && styles.itemPressed,
                        ]}
                      >
                        {hasItemPhotos ? <Thumb path={item.thumb_path} size={52} /> : null}
                        <View style={styles.itemText}>
                          <Text style={styles.itemName} numberOfLines={2}>{item.name}</Text>
                          {item.description ? (
                            <Text style={styles.itemDescription} numberOfLines={2}>{item.description}</Text>
                          ) : null}
                          {where ? <Text style={styles.itemDescription} numberOfLines={1}>{where}</Text> : null}
                        </View>
                        <Text style={styles.itemPrice} numberOfLines={1}>{price}</Text>
                      </Pressable>
                    );
                  })}
                </RowGroup>
                {group.items.length > shown.length ? (
                  <Button
                    label={t('provider.items_show_all', { count: group.items.length })}
                    variant="text"
                    small
                    onPress={() => setAllItems(true)}
                  />
                ) : null}
              </View>
            );
          })}

          {stores.length > 0 ? (
            <View style={styles.section}>
              <SectionLabel>{t('provider.stores_label')}</SectionLabel>
              {stores.map((store) => (
                <StoreCard key={store.guid} store={store} />
              ))}
            </View>
          ) : null}

          {serviceCities.length > 0 ? (
            <View style={styles.section}>
              <SectionLabel>{t('provider.service_cities_label')}</SectionLabel>
              <ChipWrap>
                {serviceCities.map((c) => (
                  <Chip key={c.id} label={dictName(c, lang)} />
                ))}
              </ChipWrap>
            </View>
          ) : null}

          {works.length > 0 ? (
            <View style={styles.section}>
              <SectionLabel>{t('provider.portfolio_label')}</SectionLabel>
              {/* Отступ ленты — у края экрана, а не у карточек: так видно,
                  что её листают вбок. */}
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.worksScroll}
                contentContainerStyle={styles.worksContent}
              >
                {works.map((work) => (
                  <Pressable
                    key={work.guid}
                    onPress={() => openWork(work)}
                    disabled={work.photos.length === 0}
                    accessibilityRole="button"
                    accessibilityLabel={[work.title, work.description].filter(Boolean).join(', ')}
                    style={({ pressed }) => [styles.work, pressed && styles.workPressed]}
                  >
                    <View style={styles.workCover}>
                      {work.photos[0] ? (
                        <Image
                          source={{ uri: photoUrl(work.photos[0].thumb_path) ?? undefined }}
                          style={FILL}
                          contentFit="cover"
                          transition={150}
                        />
                      ) : (
                        <Icon name="image-outline" size={28} color={colors.muted} />
                      )}
                      {work.photos.length > 1 ? (
                        <View style={styles.workCount}>
                          <Text style={styles.workCountText}>{work.photos.length}</Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={styles.workTitle} numberOfLines={2}>{work.title}</Text>
                    {work.description ? (
                      <Text style={styles.workDescription} numberOfLines={3}>{work.description}</Text>
                    ) : null}
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          ) : null}

          {provider.description ? (
            <View style={styles.section}>
              <SectionLabel>{t('listing.description')}</SectionLabel>
              <Card>
                <Text style={styles.paragraph}>{provider.description}</Text>
              </Card>
            </View>
          ) : null}

          {provider.attrs.length > 0 ? (
            <View style={styles.section}>
              <SectionLabel>{t('provider.attrs_label')}</SectionLabel>
              <ChipWrap>
                {provider.attrs.map((attr) => (
                  <Chip key={attr.id} label={dictName(attr, lang)} />
                ))}
              </ChipWrap>
            </View>
          ) : null}

          {phone || coords || socials.length > 0 ? (
            <View style={styles.section}>
              <SectionLabel>{t('provider.contact_label')}</SectionLabel>
              {phone ? (
                <Button
                  label={formatKzPhoneDisplay(phone)}
                  variant="outline"
                  icon="phone"
                  accessibilityRole="link"
                  // Подпись — одни цифры: диктор не сказал бы, что это телефон.
                  accessibilityLabel={`${t('owner.booking_phone')}: ${formatKzPhoneDisplay(phone)}`}
                  onPress={() => callPhone(phone)}
                />
              ) : null}
              {coords ? (
                <Button
                  label={t('listing.open_in_2gis')}
                  variant="outline"
                  icon="map"
                  accessibilityRole="link"
                  onPress={() => openRouteIn2Gis(coords.latitude, coords.longitude)}
                />
              ) : null}
              {socials.length > 0 ? (
                <View style={styles.socials}>
                  {socials.map((social) => (
                    <Button
                      key={social.key}
                      label={social.name ?? t('provider.social_website')}
                      variant="outline"
                      small
                      icon={social.icon}
                      accessibilityRole="link"
                      onPress={() => void openPage(provider.socials[social.key] ?? '')}
                      style={styles.social}
                    />
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}

          <View style={styles.section}>
            <SectionLabel>{t('listing.reviews')}</SectionLabel>
            {reviews && reviews.reviews_count > 0 && reviews.distribution ? (
              <Card style={styles.dist}>
                {[5, 4, 3, 2, 1].map((stars) => {
                  const n = reviews.distribution?.[String(stars)] ?? 0;
                  return (
                    <View
                      key={stars}
                      style={styles.distRow}
                      accessible
                      accessibilityLabel={t('provider.rating_bar', { stars, count: n })}
                    >
                      <Text style={styles.distStars}>{stars}</Text>
                      <Icon name="star" size={14} color={colors.primary} />
                      <View style={styles.distTrack}>
                        <View
                          style={[
                            styles.distFill,
                            { width: `${Math.round((n / reviews.reviews_count) * 100)}%` },
                          ]}
                        />
                      </View>
                      <Text style={styles.distCount}>{n}</Text>
                    </View>
                  );
                })}
              </Card>
            ) : null}
            <ReviewList
              reviews={reviews?.items ?? []}
              replyLabel={t('provider.owner_reply_label')}
              emptyText={t('listing.no_reviews')}
              onReport={reportReview}
            />
          </View>

          {/* Последней строкой: действие редкое, а закреплённый низ занят главным. */}
          <Button
            label={t('report.link_listing')}
            variant="text"
            icon="flag-outline"
            small
            onPress={report}
            style={styles.report}
          />
        </View>
      </ScrollView>

      <Sheet
        visible={itemDetails !== null}
        onClose={() => setItemDetails(null)}
        title={itemDetails?.name}
      >
        {itemDetails ? (
          <View style={styles.details}>
            {itemDetails.photo_path ? (
              <Pressable
                onPress={() => setViewer({ uris: [photoUrl(itemDetails.photo_path) ?? ''], index: 0 })}
                accessibilityRole="imagebutton"
                accessibilityLabel={itemDetails.name}
                style={styles.detailsPhoto}
              >
                <Image
                  source={{ uri: photoUrl(itemDetails.photo_path) ?? undefined }}
                  style={FILL}
                  contentFit="cover"
                  transition={150}
                />
              </Pressable>
            ) : null}
            <Text style={styles.detailsPrice}>
              {itemDetails.price != null
                ? [formatPrice(itemDetails.price), unitLabel(t, itemDetails.unit)].filter(Boolean).join(' ')
                : t('provider.price_negotiable')}
            </Text>
            {itemDetails.description ? (
              <Text style={styles.paragraph}>{itemDetails.description}</Text>
            ) : null}
            {itemDetails.kind === 'service' ? (
              serviceCities.length > 0 ? (
                <Text style={styles.sub}>
                  {`${t('provider.service_cities_label')}: ${serviceCities.map((c) => dictName(c, lang)).join(', ')}`}
                </Text>
              ) : null
            ) : storesOf(itemDetails).length > 0 ? (
              <View style={styles.availability}>
                <Text style={styles.availabilityTitle}>{t('provider.item_available_in')}</Text>
                {storesOf(itemDetails).map((store) => (
                  <Text key={store.guid} style={styles.sub}>
                    {[dictName(store.city, lang), store.name, store.address].filter(Boolean).join(' · ')}
                  </Text>
                ))}
              </View>
            ) : (
              <Text style={styles.sub}>{t('provider.item_ask_availability')}</Text>
            )}
            <Button
              label={t('listing.book_button')}
              onPress={() => {
                const item = itemDetails;
                setItemDetails(null);
                book(item);
              }}
            />
          </View>
        ) : null}
      </Sheet>

      <PhotoViewer
        visible={viewer !== null}
        uris={viewer?.uris ?? []}
        initialIndex={viewer?.index ?? 0}
        onClose={() => setViewer(null)}
      />
    </Screen>
  );
}

/** Магазин продавца: адрес, часы, телефон и маршрут в 2GIS. */
function StoreCard({ store }: { store: SellerStore }) {
  const { t } = useTranslation();
  const lang = useLang();
  const styles = useThemedStyles(makeStyles);
  const coords = store.latitude && store.longitude
    ? { latitude: store.latitude, longitude: store.longitude }
    : null;
  return (
    <Card style={styles.store}>
      <Text style={styles.storeName}>
        {[store.name, dictName(store.city, lang)].filter(Boolean).join(' · ')}
      </Text>
      <Text style={styles.paragraph} selectable>{store.address}</Text>
      {store.hours ? <Text style={styles.sub}>{store.hours}</Text> : null}
      <View style={styles.storeActions}>
        {store.phone ? (
          <Button
            label={formatKzPhoneDisplay(store.phone)}
            variant="outline"
            small
            icon="phone"
            accessibilityRole="link"
            accessibilityLabel={`${t('owner.booking_phone')}: ${formatKzPhoneDisplay(store.phone)}`}
            onPress={() => callPhone(store.phone ?? '')}
          />
        ) : null}
        {coords ? (
          <Button
            label={t('listing.open_in_2gis')}
            variant="outline"
            small
            icon="map"
            accessibilityRole="link"
            onPress={() => openRouteIn2Gis(coords.latitude, coords.longitude)}
          />
        ) : null}
      </View>
    </Card>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    store: { gap: 4 },
    storeName: { fontSize: text.body, fontWeight: '600', color: colors.text },
    storeActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
    availability: { gap: 2 },
    availabilityTitle: { fontSize: text.caption, fontWeight: '600', color: colors.text },
    scroll: { flex: 1 },
    content: { paddingBottom: 32 },
    body: { padding: space.page, gap: space.gap },
    head: { gap: 4 },
    name:{ fontSize: text.title, fontWeight: '700', color: colors.text },
    sub: { fontSize: text.caption, color: colors.muted },
    verified: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    verifiedText: { flexShrink: 1, fontSize: text.caption, fontWeight: '600', color: colors.success },
    rating: { alignSelf: 'flex-start' },
    priceCard: { gap: 2 },
    price: { fontSize: text.metric, fontWeight: '700', color: colors.primary },
    priceHint: { fontSize: text.caption, color: colors.muted },
    noPrice: { fontSize: text.subtitle, fontWeight: '600', color: colors.text },
    section: { gap: 8, marginTop: 4 },
    paragraph: { fontSize: text.body, lineHeight: 22, color: colors.text },
    // «Написать» без flex сжималась бы до вертушки на время запроса, и
    // «Забронировать» прыгала; доли 2:3 — обе подписи целиком на 320 pt.
    chatButton: { flex: 2 },
    bookButton: { flex: 3 },
    report: { alignSelf: 'center' },
    itemRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.gap,
      minHeight: 56,
      paddingHorizontal: space.card,
      paddingVertical: 10,
    },
    itemDivided: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
    itemPressed: { backgroundColor: colors.background },
    workPressed: { opacity: 0.6 },
    itemText: { flex: 1, minWidth: 0, gap: 2 },
    itemName: { fontSize: text.body, color: colors.text },
    itemDescription: { fontSize: text.caption, color: colors.muted },
    itemPrice: { flexShrink: 0, maxWidth: '45%', fontSize: text.body, fontWeight: '600', color: colors.text },
    worksScroll: { marginHorizontal: -space.page },
    worksContent: { paddingHorizontal: space.page, gap: space.gap },
    work: { width: 180, gap: 6 },
    workCover: {
      width: 180,
      height: 135,
      borderRadius: radius.inner,
      overflow: 'hidden',
      backgroundColor: colors.card,
      alignItems: 'center',
      justifyContent: 'center',
    },
    workCount: {
      position: 'absolute',
      right: 6,
      bottom: 6,
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: radius.pill,
      backgroundColor: '#000000AA',
    },
    workCountText: { fontSize: 12, fontWeight: '600', color: '#FFFFFF' },
    workTitle: { fontSize: text.caption, fontWeight: '600', color: colors.text },
    workDescription: { fontSize: 13, color: colors.muted },
    socials: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    social: { flexGrow: 1 },
    dist: { gap: 4 },
    distRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    distStars: { width: 12, fontSize: text.caption, color: colors.text, textAlign: 'right' },
    distTrack: {
      flex: 1,
      height: 8,
      borderRadius: radius.pill,
      backgroundColor: colors.border,
      overflow: 'hidden',
    },
    distFill: { height: '100%', backgroundColor: colors.primary },
    distCount: { minWidth: 24, fontSize: text.caption, color: colors.muted, textAlign: 'right' },
    details: { gap: space.gap },
    detailsPhoto: { width: '100%', aspectRatio: 4 / 3, borderRadius: radius.inner, overflow: 'hidden' },
    detailsPrice: { fontSize: text.subtitle, fontWeight: '700', color: colors.primary },
  });
