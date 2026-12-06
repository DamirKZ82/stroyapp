import { Stack, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { ApiError, providersApi } from '@/api';
import type { PortfolioWork } from '@/api/types';
import { Button } from '@/components/Button';
import { Card } from '@/components/Card';
import { EmptyState, ErrorBanner, Loader } from '@/components/Feedback';
import { Field, Input } from '@/components/Field';
import { PhotoStrip } from '@/components/PhotoStrip';
import { PhotoViewer } from '@/components/PhotoViewer';
import { Screen } from '@/components/Screen';
import { Sheet } from '@/components/Sheet';
import { space, text, type ThemeColors } from '@/theme';
import { useThemedStyles } from '@/theme/scheme';
import { confirmDestructive } from '@/utils/alert';
import { photoUrl } from '@/utils/photo';
import { pickPhotos } from '@/utils/pickPhotos';

// Пределы сервера (libs/showcase.py, routers/r26_portfolio.py).
const WORKS_LIMIT = 50;
const WORK_PHOTOS_LIMIT = 10;
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 3000;

/** Что правят в шторке: новую работу или существующую. */
type Editing = { guid: string | null; title: string; description: string };

/**
 * Портфолио объявления: выполненные работы с фото. Каждое действие уходит
 * на сервер сразу, без общего «Сохранить»: работ бывает много, и терять
 * набранное из-за одной ошибки в чужой работе не хочется.
 */
export default function PortfolioScreen() {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { providerGuid } = useLocalSearchParams<{ providerGuid?: string }>();

  const [works, setWorks] = useState<PortfolioWork[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Работа, в которую сейчас грузятся фото или из которой удаляется фото.
  const [busyWork, setBusyWork] = useState<string | null>(null);
  const [viewer, setViewer] = useState<{ uris: string[]; index: number } | null>(null);
  const lock = useRef(false);

  const load = useCallback(async () => {
    if (!providerGuid) {
      setError(t('common.error_generic'));
      setLoading(false);
      return;
    }
    try {
      const res = await providersApi.get(providerGuid);
      setWorks(res.provider.works ?? []);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      setLoading(false);
    }
  }, [providerGuid, t]);

  // Один раз при открытии: перезагрузка по фокусу стёрла бы открытую шторку.
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void load();
  }, [load]);

  const replaceWork = (work: PortfolioWork) =>
    setWorks((prev) => prev.map((w) => (w.guid === work.guid ? work : w)));

  const saveEditing = async () => {
    if (!editing || !providerGuid || lock.current) return;
    const title = editing.title.trim();
    if (!title) {
      setEditError(t('owner.work_title_required'));
      return;
    }
    lock.current = true;
    Keyboard.dismiss();
    setSaving(true);
    setEditError(null);
    try {
      if (editing.guid) {
        const res = await providersApi.patchWork(editing.guid, {
          title,
          description: editing.description.trim(),
        });
        replaceWork(res.work);
      } else {
        const res = await providersApi.createWork(providerGuid, {
          title,
          description: editing.description.trim() || null,
        });
        // Сервер ставит новую работу первой — так же и здесь.
        setWorks((prev) => [res.work, ...prev]);
      }
      setEditing(null);
    } catch (e) {
      setEditError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };

  const removeWork = (work: PortfolioWork) =>
    confirmDestructive(t('owner.work_delete_confirm'), work.title, async () => {
      try {
        await providersApi.deleteWork(work.guid);
        setWorks((prev) => prev.filter((w) => w.guid !== work.guid));
      } catch (e) {
        setError(e instanceof ApiError ? e.message : t('common.error_generic'));
      }
    }, t('owner.work_delete'));

  const addPhotos = async (work: PortfolioWork) => {
    if (busyWork) return;
    const room = WORK_PHOTOS_LIMIT - work.photos.length;
    if (room <= 0) return;
    const picked = await pickPhotos(room);
    if (!picked || picked.length === 0) return;
    setBusyWork(work.guid);
    setError(null);
    try {
      const res = await providersApi.uploadWorkPhotos(work.guid, picked);
      replaceWork(res.work);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('common.error_generic'));
    } finally {
      setBusyWork(null);
    }
  };

  const removePhoto = (work: PortfolioWork, key: string) => {
    const photoId = Number(key);
    if (Number.isNaN(photoId)) return;
    confirmDestructive(t('owner.delete_photo_title'), undefined, async () => {
      setBusyWork(work.guid);
      try {
        const res = await providersApi.deleteWorkPhoto(photoId);
        replaceWork(res.work);
      } catch (e) {
        setError(e instanceof ApiError ? e.message : t('common.error_generic'));
      } finally {
        setBusyWork(null);
      }
    });
  };

  const header = <Stack.Screen options={{ headerShown: true, title: t('owner.portfolio_title') }} />;

  if (loading) {
    return (
      <Screen>
        {header}
        <Loader />
      </Screen>
    );
  }

  return (
    <Screen
      scroll
      footer={
        <Button
          label={t('owner.work_add')}
          icon="plus"
          disabled={works.length >= WORKS_LIMIT || !providerGuid}
          onPress={() => {
            setEditError(null);
            setEditing({ guid: null, title: '', description: '' });
          }}
          style={styles.footerButton}
        />
      }
    >
      {header}
      <ErrorBanner message={error} />
      <Text style={styles.hint}>{t('owner.portfolio_hint')}</Text>

      {works.length === 0 ? <EmptyState title={t('owner.portfolio_empty')} /> : null}

      {works.map((work) => (
        <Card key={work.guid} style={styles.work}>
          <Text style={styles.title}>{work.title}</Text>
          {work.description ? <Text style={styles.description}>{work.description}</Text> : null}
          <PhotoStrip
            photos={work.photos.map((p) => ({ key: String(p.id), uri: photoUrl(p.thumb_path) ?? '' }))}
            limit={WORK_PHOTOS_LIMIT}
            onAdd={() => void addPhotos(work)}
            onRemove={(key) => removePhoto(work, key)}
            onOpen={(index) =>
              setViewer({ uris: work.photos.map((p) => photoUrl(p.file_path) ?? ''), index })
            }
            busy={busyWork === work.guid}
            disabled={busyWork !== null && busyWork !== work.guid}
            hint={t('owner.work_photos_count', { count: work.photos.length })}
          />
          <View style={styles.actions}>
            <Button
              label={t('common.edit')}
              variant="text"
              icon="pencil-outline"
              small
              onPress={() => {
                setEditError(null);
                setEditing({ guid: work.guid, title: work.title, description: work.description ?? '' });
              }}
            />
            <Button
              label={t('owner.work_delete')}
              variant="text"
              tone="danger"
              small
              onPress={() => removeWork(work)}
            />
          </View>
        </Card>
      ))}

      <Sheet
        visible={editing !== null}
        onClose={() => (saving ? undefined : setEditing(null))}
        title={editing?.guid ? t('owner.work_edit') : t('owner.work_new')}
      >
        <View style={styles.sheet}>
          <Field label={t('owner.work_title_label')} error={editError ?? undefined}>
            <Input
              value={editing?.title ?? ''}
              onChangeText={(value) => setEditing((prev) => (prev ? { ...prev, title: value } : prev))}
              placeholder={t('owner.work_title_placeholder')}
              accessibilityLabel={t('owner.work_title_label')}
              maxLength={TITLE_MAX}
              invalid={!!editError}
            />
          </Field>
          <Field label={t('owner.work_description_label')}>
            <Input
              value={editing?.description ?? ''}
              onChangeText={(value) =>
                setEditing((prev) => (prev ? { ...prev, description: value } : prev))
              }
              placeholder={t('owner.work_description_placeholder')}
              accessibilityLabel={t('owner.work_description_label')}
              maxLength={DESCRIPTION_MAX}
              multiline
            />
          </Field>
          {!editing?.guid ? <Text style={styles.hint}>{t('owner.work_photos_after_save')}</Text> : null}
          <Button label={t('common.save')} busy={saving} onPress={() => void saveEditing()} />
        </View>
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

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    footerButton: { flex: 1 },
    hint: { fontSize: 13, color: colors.muted, paddingHorizontal: 4 },
    work: { gap: 8 },
    title: { fontSize: text.subtitle, fontWeight: '600', color: colors.text },
    description: { fontSize: text.body, lineHeight: 22, color: colors.text },
    actions: { flexDirection: 'row', justifyContent: 'space-between' },
    sheet: { gap: space.gap },
  });
