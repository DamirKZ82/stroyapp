import { Stack, useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { FlatList, Keyboard, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ApiError, reviewsApi } from '@/api';
import type { IncomingReview, IncomingReviewsResponse } from '@/api/types';
import { Button } from '@/components/Button';
import { Card } from '@/components/Card';
import { EmptyState, ErrorBanner, Loader } from '@/components/Feedback';
import { Field, Input } from '@/components/Field';
import { LIST_CONTENT_FILL, Screen } from '@/components/Screen';
import { Segment } from '@/components/Segment';
import { Sheet } from '@/components/Sheet';
import { StarRating } from '@/components/StarRating';
import { space, text, type ThemeColors } from '@/theme';
import { useColors, useThemedStyles } from '@/theme/scheme';
import { formatDateHuman } from '@/utils/format';
import { useLang } from '@/utils/lang';
import { pushOnce } from '@/utils/nav';

const REPLY_MAX = 2000;

type Filter = 'all' | 'unanswered';

/**
 * Отзывы клиентов на все объявления владельца: прочитать и ответить, не
 * открывая каждую карточку. Ответ виден всем под отзывом; его можно
 * переписать.
 */
export default function OwnerReviewsScreen() {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();
  const lang = useLang();

  const [filter, setFilter] = useState<Filter>('all');
  const [data, setData] = useState<IncomingReviewsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replyFor, setReplyFor] = useState<IncomingReview | null>(null);
  const [replyText, setReplyText] = useState('');
  const [replyError, setReplyError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const requestId = useRef(0);

  const load = useCallback(
    async (mode: 'initial' | 'refresh') => {
      const id = ++requestId.current;
      if (mode === 'refresh') setRefreshing(true);
      try {
        const res = await reviewsApi.incoming(filter === 'unanswered');
        if (id !== requestId.current) return;
        setData(res);
        setError(null);
      } catch (e) {
        if (id !== requestId.current) return;
        setError(e instanceof ApiError ? e.message : t('common.error_generic'));
      } finally {
        if (id === requestId.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [filter, t],
  );

  useFocusEffect(
    useCallback(() => {
      void load('initial');
    }, [load]),
  );

  const openReply = (review: IncomingReview) => {
    setReplyFor(review);
    setReplyText(review.owner_reply ?? '');
    setReplyError(null);
  };

  const sendReply = async () => {
    if (!replyFor || sending) return;
    const value = replyText.trim();
    if (!value) return;
    Keyboard.dismiss();
    setSending(true);
    setReplyError(null);
    try {
      const res = await reviewsApi.reply(replyFor.guid, value);
      setData((prev) =>
        prev
          ? {
              ...prev,
              // В «Без ответа» отвеченный отзыв уходит из списка.
              items:
                filter === 'unanswered'
                  ? prev.items.filter((r) => r.guid !== replyFor.guid)
                  : prev.items.map((r) =>
                      r.guid === replyFor.guid
                        ? { ...r, owner_reply: res.review.owner_reply, owner_reply_at: res.review.owner_reply_at }
                        : r,
                    ),
              unanswered: replyFor.owner_reply ? prev.unanswered : Math.max(0, prev.unanswered - 1),
            }
          : prev,
      );
      setReplyFor(null);
    } catch (e) {
      setReplyError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      setSending(false);
    }
  };

  const renderItem = useCallback(
    ({ item }: { item: IncomingReview }) => (
      <Card style={styles.item}>
        <Button
          label={item.provider.name}
          variant="text"
          small
          accessibilityRole="link"
          onPress={() => pushOnce({ pathname: '/provider', params: { providerGuid: item.provider.guid } })}
          style={styles.providerLink}
        />
        <View style={styles.head}>
          <Text style={styles.author} numberOfLines={1}>{item.client_name}</Text>
          <Text style={styles.date}>{formatDateHuman(item.created_at.slice(0, 10), lang)}</Text>
        </View>
        <StarRating value={item.rating} size={18} />
        {item.text ? <Text style={styles.body}>{item.text}</Text> : null}
        {item.owner_reply ? (
          <View style={styles.reply}>
            <Text style={styles.replyLabel}>{t('provider.owner_reply_label')}</Text>
            <Text style={styles.body}>{item.owner_reply}</Text>
          </View>
        ) : null}
        <Button
          label={item.owner_reply ? t('owner.review_reply_edit') : t('owner.review_reply')}
          variant={item.owner_reply ? 'text' : 'outline'}
          icon="reply-outline"
          small
          onPress={() => openReply(item)}
        />
      </Card>
    ),
    [lang, styles, t],
  );

  const keyExtractor = useCallback((item: IncomingReview) => item.guid, []);

  const header = <Stack.Screen options={{ headerShown: true, title: t('owner.reviews_title') }} />;

  if (loading && !data) {
    return (
      <Screen>
        {header}
        <Loader />
      </Screen>
    );
  }

  return (
    <Screen>
      {header}
      <FlatList
        data={data?.items ?? []}
        renderItem={renderItem}
        keyExtractor={keyExtractor}
        contentContainerStyle={LIST_CONTENT_FILL}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void load('refresh')}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
        ListHeaderComponent={
          <View style={styles.listHeader}>
            <ErrorBanner message={error} />
            {data && data.reviews_count > 0 ? (
              <Text style={styles.summary}>
                {t('owner.reviews_summary', { avg: data.avg_rating.toFixed(1), count: data.reviews_count })}
              </Text>
            ) : null}
            <Segment
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: t('owner.reviews_filter_all') },
                {
                  value: 'unanswered',
                  label: data && data.unanswered > 0
                    ? `${t('owner.reviews_filter_unanswered')} · ${data.unanswered}`
                    : t('owner.reviews_filter_unanswered'),
                },
              ]}
            />
          </View>
        }
        ListEmptyComponent={
          <EmptyState
            title={filter === 'unanswered' ? t('owner.reviews_unanswered_empty') : t('owner.reviews_empty')}
          />
        }
      />

      <Sheet
        visible={replyFor !== null}
        onClose={() => (sending ? undefined : setReplyFor(null))}
        title={t('owner.review_reply_title')}
      >
        <View style={styles.sheet}>
          {replyFor?.text ? (
            <Text style={styles.quote} numberOfLines={4}>{replyFor.text}</Text>
          ) : null}
          <Field error={replyError ?? undefined}>
            <Input
              value={replyText}
              onChangeText={setReplyText}
              placeholder={t('owner.review_reply_placeholder')}
              accessibilityLabel={t('owner.review_reply_title')}
              maxLength={REPLY_MAX}
              multiline
              invalid={!!replyError}
            />
          </Field>
          <Button
            label={t('owner.review_reply_send')}
            busy={sending}
            disabled={!replyText.trim()}
            onPress={() => void sendReply()}
          />
        </View>
      </Sheet>
    </Screen>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    listHeader: { gap: space.gap },
    summary: { fontSize: text.body, fontWeight: '600', color: colors.text },
    item: { gap: 6 },
    providerLink: { alignSelf: 'flex-start' },
    head: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    author: { flex: 1, minWidth: 0, fontSize: text.body, fontWeight: '600', color: colors.text },
    date: { flexShrink: 0, fontSize: text.caption, color: colors.muted },
    body: { fontSize: text.body, lineHeight: 22, color: colors.text },
    reply: { gap: 2, paddingLeft: 12, borderLeftWidth: 2, borderLeftColor: colors.border },
    replyLabel: { fontSize: text.caption, fontWeight: '600', color: colors.muted },
    sheet: { gap: space.gap },
    quote: { fontSize: text.caption, color: colors.muted, fontStyle: 'italic' },
  });
